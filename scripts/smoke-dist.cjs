// Smoke test of the compiled build (fallback when Docker is unavailable):
// starts dist/index.js on a random free port with fake secrets, network blocked, and checks GET /health.
// Run after `npm run build`: `npm run smoke:dist`.
const { spawn } = require('node:child_process');
const net = require('node:net');
const path = require('node:path');

const root = path.resolve(__dirname, '..');

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

async function main() {
  const port = await freePort();
  const child = spawn(process.execPath, ['-r', path.join(__dirname, 'block-network.cjs'), 'dist/index.js'], {
    cwd: root,
    env: {
      PATH: process.env.PATH ?? '',
      ONEMIN_API_KEY: 'smoke-test-fake-key-not-real-0000000000',
      PROXY_AUTH_TOKEN: 'smoke-test-proxy-token-0123456789abcdef',
      MODEL_ALLOWLIST: 'glm-5.3-flash,deepseek-flash,qwen3.8-flash',
      PORT: String(port),
      HOST: '127.0.0.1',
      LOG_LEVEL: 'warn',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (d) => (output += d));
  child.stderr.on('data', (d) => (output += d));

  const deadline = Date.now() + 15_000;
  let result;
  while (Date.now() < deadline && child.exitCode === null) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      result = { status: res.status, body: await res.json() };
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  child.kill('SIGTERM');
  if (!result || result.status !== 200 || result.body.status !== 'ok') {
    console.error(`SMOKE FAIL port=${port}`, result ?? 'geen antwoord', output.slice(-2000));
    process.exit(1);
  }
  console.log(`SMOKE OK port=${port} /health ->`, result.status, JSON.stringify(result.body));
}

main().catch((e) => {
  console.error('SMOKE FAIL', e.message);
  process.exit(1);
});
