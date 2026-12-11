export type PipelineMetricEvent =
  | 'intent_routed'
  | 'llm_call_started'
  | 'llm_call_completed'
  | 'llm_call_skipped'
  | 'memory_extraction_skipped'
  | 'token_budget_exceeded'
  | 'retrieval_duration_ms'
  | 'retrieval_shortlist_size'
  | 'turn_llm_call_count'
  | 'turn_total_tokens';

export function logPipelineMetric(
  name: PipelineMetricEvent,
  fields: Record<string, string | number | boolean | undefined>,
): void {
  console.info(JSON.stringify({ event: 'pipeline_metric', name, t: Date.now(), ...fields }));
}