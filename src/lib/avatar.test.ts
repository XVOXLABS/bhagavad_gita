import assert from 'node:assert/strict';
import test from 'node:test';
import { AvatarError, avatarConfig, createAvatarSession, createDailyCap, redactAvatar } from './avatar';

const KEY = 'liveavatar_test_key_123456';
const config = avatarConfig({ LIVEAVATAR_API_KEY: KEY, LIVEAVATAR_AVATAR_ID: 'face-42' });

test('the avatar is on only with both a key and an avatar id', () => {
  assert.equal(config.enabled, true);
  assert.equal(config.sandbox, false);
  assert.equal(config.maxSeconds, 180);
  assert.equal(avatarConfig({ LIVEAVATAR_API_KEY: KEY }).enabled, false);
  assert.equal(avatarConfig({ LIVEAVATAR_AVATAR_ID: 'face-42' }).enabled, false);
  assert.equal(
    avatarConfig({ LIVEAVATAR_API_KEY: KEY, LIVEAVATAR_AVATAR_ID: 'f', AVATAR_MAX_SESSION_SECONDS: '90' }).maxSeconds,
    90,
  );
  assert.equal(
    avatarConfig({ LIVEAVATAR_API_KEY: KEY, LIVEAVATAR_AVATAR_ID: 'f', LIVEAVATAR_SANDBOX: 'true' }).sandbox,
    true,
  );
  assert.equal(
    avatarConfig({ LIVEAVATAR_API_KEY: KEY, LIVEAVATAR_AVATAR_ID: 'f', LIVEAVATAR_SANDBOX: 'true' }).maxSeconds,
    60,
  );
});

test('the session request uses LITE mode and the LiveAvatar API key header', async () => {
  let seen: { url: string; init: RequestInit } | null = null;
  const fake = (async (url: string, init: RequestInit) => {
    seen = { url, init };
    return Response.json({ code: 1000, data: { session_token: 'tok_abc', session_id: 'sid' } });
  }) as unknown as typeof fetch;
  const session = await createAvatarSession(config, fake);
  assert.deepEqual(session, { sessionToken: 'tok_abc', maxSeconds: 180 });
  const { url, init } = seen as unknown as { url: string; init: RequestInit };
  assert.equal(url, 'https://api.liveavatar.com/v1/sessions/token');
  assert.equal((init.headers as Record<string, string>)['X-API-KEY'], KEY);
  const body = JSON.parse(String(init.body));
  assert.equal(body.mode, 'LITE');
  assert.equal(body.avatar_id, 'face-42');
  assert.equal(body.is_sandbox, false);
  assert.equal(body.max_session_duration, 180);
  assert.equal(body.video_settings.encoding, 'H264');
  assert.ok(!JSON.stringify(session).includes(KEY));
});

test('errors are classified and never contain the key', async () => {
  const status = (code: number, text: string) => (async () => new Response(text, { status: code })) as unknown as typeof fetch;
  await assert.rejects(createAvatarSession(config, status(402, 'payment required')), (error: AvatarError) => error.kind === 'quota');
  await assert.rejects(createAvatarSession(config, status(429, 'slow down')), (error: AvatarError) => error.kind === 'rate_limited');
  await assert.rejects(
    createAvatarSession(config, status(500, `bad key ${KEY}`)),
    (error: AvatarError) => error.kind === 'failed' && !error.message.includes(KEY),
  );
  await assert.rejects(createAvatarSession(avatarConfig({})), (error: AvatarError) => error.kind === 'disabled');
  await assert.rejects(
    createAvatarSession(config, (async () => Response.json({ code: 100, data: {} })) as unknown as typeof fetch),
    (error: AvatarError) => error.kind === 'failed',
  );
  assert.equal(redactAvatar(`x ${KEY} y`, KEY), 'x [redacted] y');
});

test('a plan cap retries with the allowed session length', async () => {
  const seen: number[] = [];
  const fake = (async (_url: string, init?: RequestInit) => {
    const seconds = JSON.parse(String(init?.body)).max_session_duration as number;
    seen.push(seconds);
    if (seconds > 120) {
      return new Response(
        JSON.stringify({
          code: 4000,
          message: 'max_session_duration (180s) exceeds the maximum allowed (120s)',
        }),
        { status: 400 },
      );
    }
    return Response.json({ code: 1000, data: { session_token: 'tok_paid' } });
  }) as unknown as typeof fetch;
  const session = await createAvatarSession(config, fake);
  assert.deepEqual(seen, [180, 120]);
  assert.deepEqual(session, { sessionToken: 'tok_paid', maxSeconds: 120 });
});

test('sandbox closes an active session before minting a new token', async () => {
  const calls: string[] = [];
  const fake = (async (url: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? 'GET'} ${url}`);
    if (String(url).includes('type=active')) {
      return Response.json({ code: 1000, data: { results: [{ id: 'sess-1', is_sandbox: true }] } });
    }
    if (String(url).endsWith('/sessions/stop')) return new Response('{}', { status: 200 });
    return Response.json({ code: 1000, data: { session_token: 'tok_abc' } });
  }) as unknown as typeof fetch;
  const session = await createAvatarSession(
    avatarConfig({ LIVEAVATAR_API_KEY: KEY, LIVEAVATAR_AVATAR_ID: 'face-42', LIVEAVATAR_SANDBOX: 'true' }),
    fake,
  );
  assert.equal(session.sessionToken, 'tok_abc');
  assert.equal(session.maxSeconds, 60);
  assert.match(calls[0], /type=active/);
  assert.match(calls[1], /\/sessions\/stop/);
  assert.match(calls[2], /\/sessions\/token/);
});

test('a long JSON body still parses; tokens are not truncated before parse', async () => {
  const longToken = `tok_${'a'.repeat(900)}`;
  const fake = (async () =>
    Response.json({ code: 100, data: { session_token: longToken, session_id: 'sid' } })) as unknown as typeof fetch;
  const session = await createAvatarSession(config, fake);
  assert.equal(session.sessionToken, longToken);
});

test('the daily cap blocks after the limit and resets the next day', () => {
  const take = createDailyCap(2);
  const day1 = new Date('2026-10-13T10:00:00Z');
  assert.equal(take(day1), true);
  assert.equal(take(day1), true);
  assert.equal(take(day1), false);
  assert.equal(take(new Date('2026-10-14T00:01:00Z')), true);
});