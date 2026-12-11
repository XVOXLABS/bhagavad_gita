import assert from 'node:assert/strict';
import test from 'node:test';
import { buildRealtimeSttUrl, StreamingSttClient } from './streaming-stt-client';

class MockSocket {
  static OPEN = 1;
  readyState = MockSocket.OPEN;
  sent: string[] = [];
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  constructor(public readonly url: string) {
    queueMicrotask(() => {
      this.readyState = MockSocket.OPEN;
      this.onopen?.(new Event('open'));
    });
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.readyState = 3;
    this.onclose?.({} as CloseEvent);
  }
  emit(raw: string): void {
    this.onmessage?.({ data: raw } as MessageEvent);
  }
}

function payloads(socket: MockSocket): Array<Record<string, unknown>> {
  return socket.sent.map((line) => JSON.parse(line) as Record<string, unknown>);
}

function makeClient(): { client: StreamingSttClient; socket: MockSocket } {
  let socket!: MockSocket;
  const client = new StreamingSttClient(
    () => undefined,
    () => 1_000,
    (url) => {
      socket = new MockSocket(url);
      return socket as unknown as import('./streaming-stt-client').WebSocketLike;
    },
  );
  client.connect('token');
  return { client, socket };
}

test('buildRealtimeSttUrl uses scribe_v2_realtime and token auth', () => {
  const url = buildRealtimeSttUrl('sutkn_test', 'ta');
  assert.match(url, /model_id=scribe_v2_realtime/);
  assert.match(url, /audio_format=pcm_16000/);
  assert.match(url, /commit_strategy=manual/);
  assert.match(url, /token=sutkn_test/);
  assert.match(url, /language_code=ta/);
});

test('client handles partial and committed transcripts', async () => {
  let socket!: MockSocket;
  const events: string[] = [];
  let clock = 1_000;
  const client = new StreamingSttClient(
    (event) => {
      events.push(event.type);
    },
    () => clock,
    (url) => {
      socket = new MockSocket(url);
      return socket as unknown as import('./streaming-stt-client').WebSocketLike;
    },
  );

  client.connect('token');
  socket.emit(JSON.stringify({ message_type: 'session_started' }));
  assert.equal(client.isReady, true);

  socket.emit(JSON.stringify({ message_type: 'partial_transcript', text: 'hello' }));
  assert.equal(client.transcript.partial, 'hello');

  client.sendFrame(new Float32Array(320), 16_000);
  client.commitSegment();
  const commit = payloads(socket).find((row) => row.commit === true);
  assert.ok(commit);
  assert.equal(commit.message_type, 'input_audio_chunk');
  assert.equal(commit.audio_base_64, '');
  assert.equal(commit.sample_rate, 16_000);
  assert.equal(
    payloads(socket).some((row) => row.message_type === 'commit'),
    false,
  );

  socket.emit(JSON.stringify({ message_type: 'committed_transcript', text: 'hello world' }));
  const result = await client.waitForCommit(50);
  assert.equal(result.text, 'hello world');
  assert.equal(result.source, 'committed');
  assert.ok(events.includes('first_partial'));
  assert.ok(events.includes('segment_committed'));
});

test('PCM frames are buffered until session_started then flushed', () => {
  const { client, socket } = makeClient();
  client.sendFrame(new Float32Array(320), 16_000);
  assert.equal(socket.sent.length, 0);
  socket.emit(JSON.stringify({ message_type: 'session_started' }));
  assert.ok(socket.sent.length >= 1);
  assert.equal(payloads(socket)[0]?.message_type, 'input_audio_chunk');
  assert.equal(payloads(socket)[0]?.commit, false);
  assert.ok(String(payloads(socket)[0]?.audio_base_64).length > 0);
});

test('commit before session_started is sent after the session is ready', () => {
  const { client, socket } = makeClient();
  client.sendFrame(new Float32Array(320), 16_000);
  client.commitSegment();
  assert.equal(
    payloads(socket).some((row) => row.commit === true),
    false,
  );
  socket.emit(JSON.stringify({ message_type: 'session_started' }));
  assert.ok(payloads(socket).some((row) => row.commit === true && row.audio_base_64 === ''));
});

test('timeout uses a stable partial instead of empty committed text', async () => {
  const { client, socket } = makeClient();
  socket.emit(JSON.stringify({ message_type: 'session_started' }));
  client.sendFrame(new Float32Array(320), 16_000);
  socket.emit(JSON.stringify({ message_type: 'partial_transcript', text: 'namaste' }));
  client.commitSegment();
  const result = await client.waitForCommit(20);
  assert.equal(result.text, 'namaste');
  assert.equal(result.source, 'partial');
  assert.equal(result.hadPartial, true);
});

test('late committed transcripts after resetTranscript do not contaminate the next utterance', async () => {
  const { client, socket } = makeClient();
  socket.emit(JSON.stringify({ message_type: 'session_started' }));
  client.sendFrame(new Float32Array(160), 16_000);
  client.commitSegment();
  client.resetTranscript(3_000);
  socket.emit(JSON.stringify({ message_type: 'committed_transcript', text: 'previous turn leftover' }));
  assert.equal(client.transcript.committed.includes('previous turn leftover'), false);
  assert.equal(client.transcript.partial, '');
});

test('resetTranscript does not keep a prior utterance committed text', async () => {
  const { client, socket } = makeClient();
  socket.emit(JSON.stringify({ message_type: 'session_started' }));
  socket.emit(JSON.stringify({ message_type: 'committed_transcript', text: 'first turn' }));
  client.resetTranscript(2_000);
  client.sendFrame(new Float32Array(160), 16_000);
  client.commitSegment();
  const waiting = client.waitForCommit(40);
  socket.emit(JSON.stringify({ message_type: 'committed_transcript', text: 'second turn' }));
  const result = await waiting;
  assert.equal(result.text, 'second turn');
  assert.equal(client.transcript.committed.includes('first turn'), false);
});
