import { createRealtimeScribeToken, ElevenError, elevenConfig } from '@/lib/elevenlabs';
import { safeErrorMessage } from '@/lib/llm';
import { serverStreamingSttEnabled } from '@/lib/voice-config';
import { clientKey, limits } from '@/lib/rate-limit';

export const runtime = 'nodejs';
export const maxDuration = 15;

function fail(status: number, error: string): Response {
  return Response.json({ error }, { status });
}

export async function POST(request: Request): Promise<Response> {
  if (!serverStreamingSttEnabled()) return fail(404, 'disabled');
  if (!elevenConfig().sttEnabled) return fail(503, 'disabled');
  if (!limits.sttToken(clientKey(request))) return fail(429, 'rate_limited');

  const origin = request.headers.get('origin');
  const host = request.headers.get('host');
  if (origin && host) {
    try {
      const originHost = new URL(origin).host;
      if (originHost !== host) return fail(403, 'forbidden');
    } catch {
      return fail(403, 'forbidden');
    }
  }

  let body: { sessionId?: unknown };
  try {
    body = (await request.json()) as { sessionId?: unknown };
  } catch {
    return fail(400, 'bad_request');
  }
  const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
  if (!sessionId || sessionId.length > 80) return fail(400, 'bad_request');

  try {
    const token = await createRealtimeScribeToken({ maxSessionDurationSeconds: 600 });
    console.info(JSON.stringify({ event: 'stt_token_issued', sessionId: sessionId.slice(0, 12) }));
    return Response.json({ token });
  } catch (error) {
    const kind = error instanceof ElevenError ? error.kind : 'failed';
    console.info(JSON.stringify({ event: 'stt_token_failed', kind, detail: safeErrorMessage(error) }));
    return fail(kind === 'rate_limited' ? 429 : 503, kind);
  }
}