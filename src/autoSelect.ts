// Pure, provider-neutral automatic model selection for the virtual "auto" alias.
// Given the already-ordered resolved catalog (included > verified_price > preference, per modelResolver),
// pick a concrete allowlisted model for a request. A task hint (X-Router-Task) wins; otherwise a cheap/complex
// heuristic classifies the request. No pricing claim is ever invented here: the chosen model keeps the rank
// reason the resolver already assigned, or 'task_preference' when an admin task list decided it.
import type { TaskType } from './config';
import type { ResolvedModels, SelectionReason } from './types';

/** Default heuristic thresholds for classifying a request as 'complex'. Admin-overridable via config. */
export const DEFAULT_COMPLEX_CHAR_THRESHOLD = 6_000;
export const DEFAULT_COMPLEX_MESSAGE_COUNT = 10;

export interface AutoSelectInput {
  /** The resolved catalog: ordered models plus the configured/derived default. */
  resolved: Pick<ResolvedModels, 'models' | 'defaultModel' | 'defaultReason'>;
  /** Ordered candidate models per task type (subsets of the allowlist). */
  taskPreferences: Record<TaskType, string[]>;
  /** Explicit task from the X-Router-Task header, if the client sent one. */
  taskHint?: TaskType;
  totalChars: number;
  messageCount: number;
  complexCharThreshold?: number;
  complexMessageCount?: number;
}

export interface AutoSelection {
  /** A concrete, allowlisted upstream model id (never the alias). */
  model: string;
  reason: SelectionReason;
  task: TaskType;
  /** How the task was decided: from the client header or from the local heuristic. */
  classifiedBy: 'client_hint' | 'heuristic';
}

/** Classifies a request as 'simple' or 'complex' from size only. Deterministic; no model call. */
export function classifyTask(
  totalChars: number,
  messageCount: number,
  charThreshold: number = DEFAULT_COMPLEX_CHAR_THRESHOLD,
  messageThreshold: number = DEFAULT_COMPLEX_MESSAGE_COUNT,
): TaskType {
  return totalChars >= charThreshold || messageCount >= messageThreshold ? 'complex' : 'simple';
}

/**
 * Resolves the "auto" alias to a real model using server config only.
 * Priority: admin task-preference list for the (hinted or classified) task → configured/derived default → top of catalog.
 * Returns undefined when no allowlisted model is currently available (caller maps that to 503).
 */
export function autoSelectModel(input: AutoSelectInput): AutoSelection | undefined {
  const models = input.resolved.models ?? [];
  if (models.length === 0) return undefined;

  const task = input.taskHint ?? classifyTask(input.totalChars, input.messageCount, input.complexCharThreshold, input.complexMessageCount);
  const classifiedBy: AutoSelection['classifiedBy'] = input.taskHint ? 'client_hint' : 'heuristic';

  const availIds = models.map((m) => m.id);
  const taskPref = (input.taskPreferences[task] ?? []).find((id) => availIds.includes(id));
  if (taskPref) return { model: taskPref, reason: 'task_preference', task, classifiedBy };

  const dm = input.resolved.defaultModel;
  if (dm && availIds.includes(dm)) {
    const reason = input.resolved.defaultReason ?? models.find((m) => m.id === dm)?.rankReason ?? 'admin_preference';
    return { model: dm, reason, task, classifiedBy };
  }

  const top = models[0];
  if (!top) return undefined;
  return { model: top.id, reason: top.rankReason, task, classifiedBy };
}
