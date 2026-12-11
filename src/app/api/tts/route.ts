import { KRISHNA_GREETING } from '@/lib/greeting';
import { ElevenError, elevenConfig, streamSpeech, type SpeechFormat } from '@/lib/elevenlabs';
import { safeErrorMessage } from '@/lib/llm';
import { clientKey, limits } from '@/lib/rate-limit';
import { findReply, findReplyChunk } from '@/lib/session';

export const runtime = 'nodejs';
export const maxDuration = 60;

const CONTENT_TYPES: Record<SpeechFormat, string> = { mp3: 'audio/mpeg', pcm: 'audio/L16; rate=16000; channels=1' };

function fail(status: number, error: string): Response {
  return Response.json({ error }, { status, headers: { 'Cache-Control': 'no-store' } });
}

/**
 * Speaks a reply the server already wrote, looked up by id, or the fixed greeting.
 * It never accepts text from the browser. `format=pcm` is raw 16 kHz audio for the talking avatar.
 */
export async function GET(request: Request): Promise<Response> {
  if (!elevenConfig().ttsEnabled) return fail(503, 'disabled');
  const url = new URL(request.url);
  const format: SpeechFormat = url.searchParams.get('format') === 'pcm' ? 'pcm' : 'mp3';
  const greeting = url.searchParams.get('greeting') === '1';

  let speech: string;
  let language = 'en';
  if (greeting) {
    speech = KRISHNA_GREETING;
  } else {
    const sessionId = url.searchParams.get('sessionId')?.trim() ?? '';
    const replyId = url.searchParams.get('replyId')?.trim() ?? '';
    if (!sessionId || sessionId.length > 80 || !replyId || replyId.length > 80) return fail(400, 'bad_request');

    const chunkParam = url.searchParams.get('chunk');
    if (chunkParam !== null) {
      const chunkIndex = parseInt(chunkParam, 10);
      if (isNaN(chunkIndex) || chunkIndex < 0) return fail(400, 'bad_request');
      const chunkReply = findReplyChunk(sessionId, replyId, chunkIndex);
      if (!chunkReply) return fail(404, 'chunk_not_found');
      speech = chunkReply.speech;
      language = chunkReply.language;
    } else {
      const reply = findReply(sessionId, replyId);
      if (!reply) return fail(404, 'unknown_reply');
      speech = reply.speech;
      language = reply.language;
    }
  }
  if (!limits.tts(clientKey(request))) return fail(429, 'rate_limited');

  try {
    const started = Date.now();
    const audio = await streamSpeech(speech, undefined, undefined, format, request.signal);
    console.info(
      JSON.stringify({
        event: 'tts_upstream_ready',
        ms: Date.now() - started,
        chars: speech.length,
        language,
        format,
        greeting,
      }),
    );
    let firstByte = false;
    const timed = audio.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          if (!firstByte && chunk.byteLength > 0) {
            firstByte = true;
            console.info(
              JSON.stringify({
                event: 'tts_first_byte',
                ms: Date.now() - started,
                chars: speech.length,
                language,
                format,
              }),
            );
          }
          controller.enqueue(chunk);
        },
      }),
    );
    console.info(JSON.stringify({ event: 'tts', chars: speech.length, language, format, greeting }));
    return new Response(timed, {
      headers: {
        'Content-Type': CONTENT_TYPES[format],
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'X-Accel-Buffering': 'no',
      },
    });
  } catch (error) {
    const kind = error instanceof ElevenError ? error.kind : 'failed';
    console.info(JSON.stringify({ event: 'tts_failed', kind, detail: safeErrorMessage(error) }));
    return fail(kind === 'rate_limited' ? 429 : 503, kind);
  }
}
