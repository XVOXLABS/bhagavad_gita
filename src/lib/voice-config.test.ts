import assert from 'node:assert/strict';
import test from 'node:test';
import { clientStreamingSttEnabled, serverStreamingSttEnabled } from './voice-config';

test('the browser flag is the direct public variable, not a dynamic env bag', () => {
  const previous = process.env.NEXT_PUBLIC_GITA_STREAMING_STT;
  process.env.NEXT_PUBLIC_GITA_STREAMING_STT = 'true';
  assert.equal(clientStreamingSttEnabled(), true);
  process.env.NEXT_PUBLIC_GITA_STREAMING_STT = 'false';
  assert.equal(clientStreamingSttEnabled(), false);
  if (previous === undefined) delete process.env.NEXT_PUBLIC_GITA_STREAMING_STT;
  else process.env.NEXT_PUBLIC_GITA_STREAMING_STT = previous;
});

test('the server accepts either streaming flag', () => {
  assert.equal(serverStreamingSttEnabled({ GITA_STREAMING_STT: 'true' }), true);
  assert.equal(serverStreamingSttEnabled({}), false);
});