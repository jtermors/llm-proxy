// GET /api/health — Liveness-probe, geen authenticatie vereist.

export const dynamic = 'force-dynamic';

const startedAt = Date.now();

export async function GET(): Promise<Response> {
  return new Response(
    JSON.stringify({
      status: 'ok',
      uptime_seconds: Math.floor((Date.now() - startedAt) / 1000),
    }),
    {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      },
    },
  );
}
