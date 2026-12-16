export { KRISHNA_GREETING } from './greeting';

const API = 'https://api.liveavatar.com/v1';
const TOKEN_URL = `${API}/sessions/token`;

export type AvatarConfig = {
  apiKey: string;
  avatarId: string;
  /** Hard cap on one live session (seconds). */
  maxSeconds: number;
  maxSessionsPerDay: number;
  /** Use LiveAvatar sandbox avatar (no credits). */
  sandbox: boolean;
  enabled: boolean;
};

function positive(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

export function avatarConfig(env: Record<string, string | undefined> = process.env): AvatarConfig {
  const apiKey = env.LIVEAVATAR_API_KEY?.trim() ?? '';
  const avatarId = env.LIVEAVATAR_AVATAR_ID?.trim() ?? '';
  const sandbox = env.LIVEAVATAR_SANDBOX?.trim().toLowerCase() === 'true';
  const maxSeconds = positive(env.AVATAR_MAX_SESSION_SECONDS, sandbox ? 60 : 180);
  return {
    apiKey,
    avatarId,
    // Sandbox / lower tiers often cap at 60s; never ask LiveAvatar for more than they allow when sandboxing.
    maxSeconds: sandbox ? Math.min(maxSeconds, 60) : maxSeconds,
    maxSessionsPerDay: positive(env.AVATAR_MAX_SESSIONS_PER_DAY, 50),
    sandbox,
    enabled: Boolean(apiKey && avatarId),
  };
}

export type AvatarErrorKind = 'disabled' | 'quota' | 'rate_limited' | 'failed';

export class AvatarError extends Error {
  constructor(
    readonly kind: AvatarErrorKind,
    message: string,
  ) {
    super(message);
  }
}

export function redactAvatar(message: string, apiKey = process.env.LIVEAVATAR_API_KEY?.trim() ?? ''): string {
  return apiKey.length >= 8 ? message.split(apiKey).join('[redacted]') : message;
}

export type AvatarSession = { sessionToken: string; maxSeconds: number };

type SessionList = {
  code?: number;
  data?: { results?: Array<{ id?: string; is_sandbox?: boolean }> };
};

/**
 * Sandbox plans allow one live session. A failed browser connect can leave that slot
 * occupied, so the next start returns 403 and the SDK's stop call 404s. Close leftovers first.
 */
export async function releaseActiveSessions(
  config: AvatarConfig,
  fetcher: typeof fetch = fetch,
): Promise<number> {
  if (!config.apiKey) return 0;
  const list = await fetcher(`${API}/sessions?type=active&page_size=20`, {
    headers: { 'X-API-KEY': config.apiKey },
    signal: AbortSignal.timeout(10_000),
  });
  if (!list.ok) return 0;
  const body = (await list.json().catch(() => ({}))) as SessionList;
  const ids = (body.data?.results ?? [])
    .filter((row) => row.id && (!config.sandbox || row.is_sandbox !== false))
    .map((row) => row.id as string);
  let stopped = 0;
  for (const sessionId of ids) {
    const stop = await fetcher(`${API}/sessions/stop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-KEY': config.apiKey },
      body: JSON.stringify({ session_id: sessionId, reason: 'USER_CLOSED' }),
      signal: AbortSignal.timeout(10_000),
    });
    if (stop.ok) stopped += 1;
  }
  return stopped;
}

/**
 * LITE session token: HeyGen LiveAvatar draws the face for PCM audio we stream over its WebSocket.
 * Krishna's words and voice stay on our ElevenLabs pipeline.
 */
export async function createAvatarSession(
  config: AvatarConfig = avatarConfig(),
  fetcher: typeof fetch = fetch,
): Promise<AvatarSession> {
  if (!config.enabled) throw new AvatarError('disabled', 'The avatar is not configured');
  if (config.sandbox) {
    await releaseActiveSessions(config, fetcher).catch(() => 0);
  }
  let maxSeconds = config.maxSeconds;
  const requestToken = (seconds: number) =>
    fetcher(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-KEY': config.apiKey },
      body: JSON.stringify({
        mode: 'LITE',
        avatar_id: config.avatarId,
        is_sandbox: config.sandbox,
        max_session_duration: seconds,
        video_settings: { quality: 'high', encoding: 'H264' },
      }),
      signal: AbortSignal.timeout(15_000),
    });
  let response = await requestToken(maxSeconds);
  let body = await response.text().catch(() => '');
  const allowed = body.match(/maximum allowed \((\d+)s\)/i);
  if (!response.ok && allowed) {
    maxSeconds = Number(allowed[1]);
    response = await requestToken(maxSeconds);
    body = await response.text().catch(() => '');
  }
  if (!response.ok) {
    const detail = redactAvatar(`LiveAvatar ${response.status}: ${body.slice(0, 800)}`, config.apiKey);
    if (response.status === 402 || /quota|credit|limit|usage|insufficient|concurren/i.test(body)) {
      throw new AvatarError(response.status === 429 ? 'rate_limited' : 'quota', detail);
    }
    if (response.status === 429) throw new AvatarError('rate_limited', detail);
    throw new AvatarError('failed', detail);
  }
  let parsed: { code?: number; data?: { session_token?: unknown }; session_token?: unknown } = {};
  try {
    parsed = JSON.parse(body) as typeof parsed;
  } catch {
    throw new AvatarError(
      'failed',
      redactAvatar(
        `LiveAvatar returned invalid JSON (${response.status}, ${body.length} bytes): ${body.slice(0, 120)}`,
        config.apiKey,
      ),
    );
  }
  const sessionToken = parsed.data?.session_token ?? parsed.session_token;
  if (typeof sessionToken === 'string' && sessionToken) {
    return { sessionToken, maxSeconds };
  }
  const code = typeof parsed.code === 'number' ? parsed.code : Number(parsed.code);
  if (Number.isFinite(code) && code >= 4000) {
    throw new AvatarError('failed', redactAvatar(`LiveAvatar code ${code}: ${body.slice(0, 800)}`, config.apiKey));
  }
  throw new AvatarError('failed', 'LiveAvatar returned no session token');
}

/** Counts sessions per UTC day so a busy day cannot run up an unbounded bill. Best effort per server. */
export function createDailyCap(limit: number) {
  let day = '';
  let used = 0;
  return function take(now = new Date()): boolean {
    const today = now.toISOString().slice(0, 10);
    if (today !== day) {
      day = today;
      used = 0;
    }
    if (used >= limit) return false;
    used += 1;
    return true;
  };
}