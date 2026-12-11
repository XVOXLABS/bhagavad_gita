import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { isAbortError, throwIfAborted } from './cancellation';
import { llmProviderId, modelName, type LlmProviderId } from './llm-config';
import { LLM_CHAT_TIMEOUT_MS } from './llm-errors';
import { currentReservationId, noteReservationCancelled, recordTokenUsage, settleReservation } from './token-budget';

export { LLM_CHAT_TIMEOUT_MS, isLlmAuthError, isLlmRateLimited, isLlmTimeout, llmFailureReason } from './llm-errors';

export type { LlmProviderId };
export { llmProviderId, modelName };

export type LlmTurn = { role: 'user' | 'assistant'; content: string };

const GROQ_BASE_URL = 'https://api.groq.com/openai/v1';

let anthropicClient: Anthropic | null = null;
let groqClient: OpenAI | null = null;

function getAnthropic(): Anthropic {
  const apiKey = process.env.ANTHROPIC_API_KEY?.trim();
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY is not set');
  anthropicClient ??= new Anthropic({
    apiKey,
    maxRetries: 0,
    timeout: LLM_CHAT_TIMEOUT_MS,
  });
  return anthropicClient;
}

function getGroq(): OpenAI {
  const apiKey = process.env.GROQ_API_KEY?.trim();
  if (!apiKey) throw new Error('GROQ_API_KEY is not set');
  groqClient ??= new OpenAI({
    apiKey,
    baseURL: GROQ_BASE_URL,
    maxRetries: 0,
    timeout: LLM_CHAT_TIMEOUT_MS,
  });
  return groqClient;
}

export function resetLlmClientsForTests(): void {
  anthropicClient = null;
  groqClient = null;
}

function noteUsage(
  step: string,
  model: string,
  provider: LlmProviderId,
  promptTokens: number | undefined,
  completionTokens: number | undefined,
  extra: Record<string, unknown> = {},
): void {
  if (typeof promptTokens === 'number') {
    recordTokenUsage(promptTokens, completionTokens ?? 0);
    console.info(
      JSON.stringify({
        event: 'llm_usage',
        step,
        provider,
        model,
        promptTokens,
        completionTokens,
        ...extra,
      }),
    );
    return;
  }
  if (currentReservationId()) settleReservation(currentReservationId()!, null);
}

function logLatency(
  step: string,
  provider: LlmProviderId,
  model: string,
  started: number,
  firstTokenAt: number | null,
  streamed: boolean,
): void {
  console.info(
    JSON.stringify({
      event: 'llm_latency',
      step,
      provider,
      model,
      streamed,
      firstTokenMs: firstTokenAt == null ? null : firstTokenAt - started,
      totalMs: Date.now() - started,
    }),
  );
}

function haiku55(model: string): boolean {
  return /haiku-5-5/.test(model);
}

function anthropicBody(
  model: string,
  system: string,
  turns: LlmTurn[],
  maxTokens: number,
): Anthropic.MessageCreateParamsNonStreaming {
  const body: Anthropic.MessageCreateParamsNonStreaming = {
    model,
    max_tokens: maxTokens,
    system,
    messages: turns.map((turn) => ({ role: turn.role, content: turn.content })),
  };
  if (haiku55(model)) {
    // Haiku 5.5 adaptive thinking: omit temperature/top_p/top_k; keep effort low for voice latency.
    body.output_config = { effort: 'low' };
  }
  return body;
}

async function completeAnthropic(
  step: string,
  system: string,
  turns: LlmTurn[],
  options: { temperature: number; maxTokens: number; signal?: AbortSignal },
): Promise<string> {
  const model = modelName();
  const started = Date.now();
  let response;
  try {
    response = await getAnthropic().messages.create(anthropicBody(model, system, turns, options.maxTokens), {
      signal: options.signal,
    });
  } catch (error) {
    if (isAbortError(error)) {
      noteReservationCancelled();
      console.info(JSON.stringify({ event: 'llm_request_cancelled', provider: 'anthropic', step }));
    }
    throw error;
  }
  const text = response.content
    .map((block) => (block.type === 'text' ? block.text : ''))
    .join('')
    .trim();
  if (!text) throw new Error(`The model returned an empty reply (${step})`);
  noteUsage(step, model, 'anthropic', response.usage.input_tokens, response.usage.output_tokens);
  logLatency(step, 'anthropic', model, started, null, false);
  return text;
}

async function completeStreamAnthropic(
  step: string,
  system: string,
  turns: LlmTurn[],
  options: { temperature: number; maxTokens: number; signal?: AbortSignal },
  onText: (soFar: string) => void,
): Promise<string> {
  const model = modelName();
  const started = Date.now();
  let firstTokenAt: number | null = null;
  const stream = getAnthropic().messages.stream(anthropicBody(model, system, turns, options.maxTokens), {
    signal: options.signal,
  });
  let text = '';
  try {
    for await (const event of stream) {
      throwIfAborted(options.signal, step);
      if (event.type === 'content_block_delta' && event.delta.type === 'text_delta' && event.delta.text) {
        if (firstTokenAt == null) firstTokenAt = Date.now();
        text += event.delta.text;
        onText(text);
      }
    }
  } catch (error) {
    if (isAbortError(error)) {
      noteReservationCancelled();
      console.info(JSON.stringify({ event: 'llm_request_cancelled', provider: 'anthropic', step, streamed: true }));
    }
    throw error;
  }
  const final = await stream.finalMessage();
  text = (text || final.content.map((block) => (block.type === 'text' ? block.text : '')).join('')).trim();
  if (!text) throw new Error(`The model returned an empty reply (${step})`);
  noteUsage(step, model, 'anthropic', final.usage.input_tokens, final.usage.output_tokens, { streamed: true });
  logLatency(step, 'anthropic', model, started, firstTokenAt, true);
  return text;
}

async function completeGroq(
  step: string,
  system: string,
  turns: LlmTurn[],
  options: { temperature: number; maxTokens: number; signal?: AbortSignal },
): Promise<string> {
  const model = modelName();
  const started = Date.now();
  let response;
  try {
    response = await getGroq().chat.completions.create(
      {
        model,
        temperature: options.temperature,
        max_completion_tokens: options.maxTokens,
        response_format: { type: 'json_object' },
        ...(model.startsWith('openai/gpt-oss') ? { reasoning_effort: 'low' as const } : {}),
        messages: [{ role: 'system', content: system }, ...turns],
      },
      { signal: options.signal },
    );
  } catch (error) {
    if (isAbortError(error)) {
      noteReservationCancelled();
      console.info(JSON.stringify({ event: 'llm_request_cancelled', provider: 'groq', step }));
    }
    throw error;
  }
  const text = response.choices[0]?.message?.content?.trim();
  if (!text) throw new Error(`The model returned an empty reply (${step})`);
  noteUsage(step, model, 'groq', response.usage?.prompt_tokens, response.usage?.completion_tokens);
  logLatency(step, 'groq', model, started, null, false);
  return text;
}

type GroqChunkUsage = { x_groq?: { usage?: { prompt_tokens?: number; completion_tokens?: number } } };

async function completeStreamGroq(
  step: string,
  system: string,
  turns: LlmTurn[],
  options: { temperature: number; maxTokens: number; signal?: AbortSignal },
  onText: (soFar: string) => void,
): Promise<string> {
  const model = modelName();
  const started = Date.now();
  const request = (json: boolean) =>
    getGroq().chat.completions.create(
      {
        model,
        stream: true,
        temperature: options.temperature,
        max_completion_tokens: options.maxTokens,
        ...(json ? { response_format: { type: 'json_object' as const } } : {}),
        ...(model.startsWith('openai/gpt-oss') ? { reasoning_effort: 'low' as const } : {}),
        messages: [{ role: 'system', content: system }, ...turns],
      },
      { signal: options.signal },
    );

  let stream;
  try {
    stream = await request(true);
  } catch (error) {
    if (isAbortError(error)) throw error;
    if ((error as { status?: number }).status !== 400) throw error;
    stream = await request(false);
  }

  let text = '';
  let firstTokenAt: number | null = null;
  let usage: { prompt_tokens?: number; completion_tokens?: number } | undefined;
  try {
    for await (const chunk of stream) {
      throwIfAborted(options.signal, step);
      const piece = chunk.choices[0]?.delta?.content;
      if (piece) {
        if (firstTokenAt == null) firstTokenAt = Date.now();
        text += piece;
        onText(text);
      }
      usage = (chunk as GroqChunkUsage).x_groq?.usage ?? chunk.usage ?? usage;
    }
  } catch (error) {
    if (isAbortError(error)) noteReservationCancelled();
    throw error;
  }
  text = text.trim();
  if (!text) throw new Error(`The model returned an empty reply (${step})`);
  noteUsage(step, model, 'groq', usage?.prompt_tokens, usage?.completion_tokens, { streamed: true });
  logLatency(step, 'groq', model, started, firstTokenAt, true);
  return text;
}

export async function complete(
  step: string,
  system: string,
  turns: LlmTurn[],
  options: { temperature: number; maxTokens: number; signal?: AbortSignal },
): Promise<string> {
  throwIfAborted(options.signal, step);
  return llmProviderId() === 'anthropic'
    ? completeAnthropic(step, system, turns, options)
    : completeGroq(step, system, turns, options);
}

export async function completeStream(
  step: string,
  system: string,
  turns: LlmTurn[],
  options: { temperature: number; maxTokens: number; signal?: AbortSignal },
  onText: (soFar: string) => void,
): Promise<string> {
  throwIfAborted(options.signal, step);
  return llmProviderId() === 'anthropic'
    ? completeStreamAnthropic(step, system, turns, options, onText)
    : completeStreamGroq(step, system, turns, options, onText);
}
