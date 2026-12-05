// 1min.ai NATIVE asset + chat API — used only for multimodal (image) requests.
//
// Why this exists: 1min.ai's OpenAI-compatible /chat/completions endpoint rejects image/PDF
// content parts (HTTP 400 "Invalid input"). Image input instead goes through the native API:
//   1. POST {root}/api/assets      (multipart, header "API-KEY") -> returns fileContent.path
//   2. POST {root}/api/chat-with-ai (JSON,     header "API-KEY") with
//        { type:'UNIFY_CHAT_WITH_AI', model, promptObject:{ prompt, attachments:{ images:[path] } } }
//   3. result text = response.aiRecord.aiRecordDetail.resultObject[0]
// The key never leaves the server; it is read from config only.

import { randomUUID } from 'node:crypto';
import { ProviderError } from '../fallback';
import type { ChatCompletionResponse, ChatMessage, FetchLike } from '../types';

/** One image to upload. Either raw bytes (from a data: URL) or a remote URL fetched at upload time. */
export interface NativeImage {
  bytes?: Buffer;
  url?: string;
  mime: string;
  name: string;
}

export interface ExtractedMultimodal {
  /** Flattened prompt text built from the message turns. */
  prompt: string;
  /** Images found in the messages. */
  images: NativeImage[];
  /** True when a part we cannot handle via the native image flow is present (PDF / file / unknown). */
  hasUnsupported: boolean;
}

// data:<mime>[;base64],<data>
const DATA_URL = /^data:([^;,]+)?(;base64)?,([\s\S]*)$/;

function isAbortError(e: unknown): boolean {
  return e instanceof Error && (e.name === 'AbortError' || e.name === 'TimeoutError');
}

function extOfMime(mime: string): string {
  const m = mime.toLowerCase();
  if (m.includes('png')) return 'png';
  if (m.includes('jpeg') || m.includes('jpg')) return 'jpg';
  if (m.includes('webp')) return 'webp';
  if (m.includes('gif')) return 'gif';
  if (m.includes('bmp')) return 'bmp';
  if (m.includes('svg')) return 'svg';
  return 'png';
}

/** Turns a single OpenAI content part into a NativeImage, 'unsupported', or null (not an image part). */
function partToImage(p: Record<string, unknown>): NativeImage | 'unsupported' | null {
  // Explicit non-image attachments (PDF / arbitrary file) cannot go through the image flow.
  if (p.type === 'file' || p.file !== undefined || p.input_file !== undefined) return 'unsupported';

  const iu = p.image_url ?? p.input_image;
  let url: string | undefined;
  if (typeof iu === 'string') url = iu;
  else if (iu && typeof iu === 'object' && typeof (iu as { url?: unknown }).url === 'string') url = (iu as { url: string }).url;
  else if (typeof p.url === 'string') url = p.url;
  if (!url) return null;

  const m = DATA_URL.exec(url);
  if (m) {
    const mime = (m[1] || 'image/png').trim();
    if (!/^image\//i.test(mime)) return 'unsupported'; // e.g. data:application/pdf
    if (!m[2]) return 'unsupported'; // non-base64 data URL: not usable as an upload
    let bytes: Buffer;
    try {
      bytes = Buffer.from(m[3], 'base64');
    } catch {
      return 'unsupported';
    }
    if (bytes.length === 0) return 'unsupported';
    return { bytes, mime, name: `image.${extOfMime(mime)}` };
  }
  if (/^https?:\/\//i.test(url)) return { url, mime: 'image/png', name: 'image.png' };
  return 'unsupported';
}

function roleLabel(role: ChatMessage['role']): string {
  switch (role) {
    case 'user':
      return 'User';
    case 'assistant':
      return 'Assistant';
    case 'system':
    case 'developer':
      return 'System';
    case 'tool':
      return 'Tool';
    default:
      return 'User';
  }
}

/** Splits validated messages into a flat prompt + the images, flagging anything we cannot handle. */
export function extractMultimodal(messages: ChatMessage[]): ExtractedMultimodal {
  const images: NativeImage[] = [];
  const lines: string[] = [];
  let hasUnsupported = false;

  for (const m of messages) {
    const label = roleLabel(m.role);
    if (typeof m.content === 'string') {
      if (m.content.trim() !== '') lines.push(`${label}: ${m.content}`);
      continue;
    }
    if (!Array.isArray(m.content)) continue;
    const texts: string[] = [];
    for (const part of m.content) {
      if (!part || typeof part !== 'object') continue;
      const p = part as Record<string, unknown>;
      if (p.type === 'text' || typeof p.text === 'string') {
        if (typeof p.text === 'string' && p.text !== '') texts.push(p.text);
        continue;
      }
      const img = partToImage(p);
      if (img === 'unsupported') hasUnsupported = true;
      else if (img) images.push(img);
      else hasUnsupported = true; // unknown non-text part
    }
    if (texts.length > 0) lines.push(`${label}: ${texts.join('\n')}`);
  }

  return { prompt: lines.join('\n\n'), images, hasUnsupported };
}

/** Reads the assistant text out of a native chat-with-ai response. */
function extractResult(j: unknown): string | undefined {
  const detail = (j as { aiRecord?: { aiRecordDetail?: { resultObject?: unknown } } })?.aiRecord?.aiRecordDetail?.resultObject;
  if (typeof detail === 'string') return detail;
  if (Array.isArray(detail)) {
    const parts = detail.filter((x): x is string => typeof x === 'string');
    if (parts.length > 0) return parts.join('');
  }
  return undefined;
}

function nativeRoot(baseUrl: string): string {
  // baseUrl is the OpenAI-compatible base, e.g. https://api.1min.ai/openai/v1 -> https://api.1min.ai/api
  let origin: string;
  try {
    origin = new URL(baseUrl).origin;
  } catch {
    origin = 'https://api.1min.ai';
  }
  return `${origin}/api`;
}

async function uploadAsset(
  root: string,
  apiKey: string,
  img: NativeImage,
  signal: AbortSignal,
  fetchImpl: FetchLike,
): Promise<string> {
  let bytes = img.bytes;
  let mime = img.mime;
  let name = img.name;

  if (!bytes && img.url) {
    let r: Response;
    try {
      r = await fetchImpl(img.url, { method: 'GET', signal, redirect: 'follow' });
    } catch (e) {
      throw new ProviderError('onemin', isAbortError(e) ? 'timeout' : 'network');
    }
    if (!r.ok) throw new ProviderError('onemin', 'http', r.status, `beeld-URL gaf HTTP ${r.status}`);
    const ct = r.headers.get('content-type') ?? '';
    if (ct && !/^image\//i.test(ct)) throw new ProviderError('onemin', 'http', 400, 'beeld-URL is geen afbeelding');
    if (ct) {
      mime = ct.split(';')[0].trim();
      name = `image.${extOfMime(mime)}`;
    }
    bytes = Buffer.from(await r.arrayBuffer());
  }
  if (!bytes || bytes.length === 0) throw new ProviderError('onemin', 'invalid_response', undefined, 'leeg beeld');

  const form = new FormData();
  form.append('asset', new Blob([new Uint8Array(bytes)], { type: mime }), name);

  let res: Response;
  try {
    // Do NOT set Content-Type: fetch adds the multipart boundary. 1min.ai native API uses "API-KEY", not Bearer.
    res = await fetchImpl(`${root}/assets`, {
      method: 'POST',
      headers: { 'API-KEY': apiKey },
      body: form as unknown as BodyInit,
      signal,
      redirect: 'error',
    });
  } catch (e) {
    throw new ProviderError('onemin', isAbortError(e) ? 'timeout' : 'network');
  }
  const text = await res.text().catch(() => '');
  if (!res.ok) throw new ProviderError('onemin', 'http', res.status, text.slice(0, 2000));
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    throw new ProviderError('onemin', 'invalid_response', res.status);
  }
  const path = (j as { fileContent?: { path?: unknown } })?.fileContent?.path;
  if (typeof path !== 'string' || path === '') throw new ProviderError('onemin', 'invalid_response', res.status);
  return path;
}

export interface NativeChatOptions {
  apiKey: string;
  baseUrl: string;
  timeoutMs: number;
  model: string;
  prompt: string;
  images: NativeImage[];
  /** When set, enables native 1min.ai web-search grounding (real-time search) for this request. */
  webSearch?: { numOfSite: number; maxWord: number };
  fetchImpl?: FetchLike;
}

/**
 * Runs a native 1min.ai chat (image input and/or web-search grounding) and maps the result to an
 * OpenAI ChatCompletion response shape. Used because 1min.ai's OpenAI-compatible /chat/completions
 * endpoint supports neither image content parts nor web search. Single attempt, no retries. Throws
 * ProviderError on failure (same shape the OpenAI-compatible path throws, so the caller classifies
 * errors uniformly). May be called with zero images (text + web search only).
 */
export async function oneMinNativeChat(opts: NativeChatOptions): Promise<ChatCompletionResponse> {
  const fetchImpl = opts.fetchImpl ?? (globalThis.fetch as FetchLike);
  const root = nativeRoot(opts.baseUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs);
  try {
    const paths: string[] = [];
    for (const img of opts.images) {
      paths.push(await uploadAsset(root, opts.apiKey, img, controller.signal, fetchImpl));
    }

    const promptObject: Record<string, unknown> = { prompt: opts.prompt };
    if (paths.length > 0) promptObject.attachments = { images: paths };
    if (opts.webSearch) {
      // 1min.ai accepts both the flat promptObject flags and the nested settings.webSearchSettings
      // form (SDK >= 0.4.0); we send both for maximum compatibility.
      promptObject.webSearch = true;
      promptObject.numOfSite = opts.webSearch.numOfSite;
      promptObject.maxWord = opts.webSearch.maxWord;
      promptObject.settings = {
        webSearchSettings: { webSearch: true, numOfSite: opts.webSearch.numOfSite, maxWord: opts.webSearch.maxWord },
      };
    }
    const body = {
      type: 'UNIFY_CHAT_WITH_AI',
      model: opts.model,
      promptObject,
    };

    let res: Response;
    try {
      res = await fetchImpl(`${root}/chat-with-ai`, {
        method: 'POST',
        headers: { 'API-KEY': opts.apiKey, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
        redirect: 'error',
      });
    } catch (e) {
      throw new ProviderError('onemin', isAbortError(e) ? 'timeout' : 'network');
    }
    const text = await res.text().catch(() => '');
    if (!res.ok) throw new ProviderError('onemin', 'http', res.status, text.slice(0, 2000));
    let j: unknown;
    try {
      j = JSON.parse(text);
    } catch {
      throw new ProviderError('onemin', 'invalid_response', res.status);
    }
    const content = extractResult(j);
    if (typeof content !== 'string') throw new ProviderError('onemin', 'invalid_response', res.status);

    return {
      id: `chatcmpl-${randomUUID()}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: opts.model,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content },
          finish_reason: 'stop',
        },
      ],
    } as ChatCompletionResponse;
  } finally {
    clearTimeout(timer);
  }
}
