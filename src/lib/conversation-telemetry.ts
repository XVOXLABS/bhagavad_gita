import { nowMs } from './voice-telemetry';

export type ConversationMetricName =
  | 'stitch_detected'
  | 'stitch_rejected'
  | 'chat_started'
  | 'chat_aborted'
  | 'chat_completed'
  | 'chat_rate_limited'
  | 'chat_unavailable'
  | 'audio_chunk_buffered'
  | 'audio_chunk_discarded'
  | 'audio_playback_started'
  | 'conversation_state_changed'
  | 'generation_started'
  | 'generation_cancel_requested'
  | 'generation_cancelled'
  | 'generation_superseded'
  | 'generation_completed'
  | 'stale_response_discarded'
  | 'tts_request_cancelled';

export type ConversationContext = {
  sessionId: string;
  turnId?: number;
  generationId?: number;
  reason?: string;
  buffered?: number;
};

export function logConversationMetric(name: ConversationMetricName, ctx: ConversationContext, extra?: Record<string, unknown>): void {
  console.info(
    JSON.stringify({
      event: 'conversation_metric',
      name,
      sessionId: ctx.sessionId,
      turnId: ctx.turnId,
      generationId: ctx.generationId,
      reason: ctx.reason,
      buffered: ctx.buffered,
      t: Math.round(nowMs()),
      ...extra,
    }),
  );
}