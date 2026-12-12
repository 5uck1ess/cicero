import { expect, test } from "bun:test";
import type { LatencyRecord } from "../../src/latency";
import { startWebVoiceServer } from "../../src/web-voice/server";
import { encodeStreamPcmFrame, encodeTurnAudioFrame } from "../../src/web-voice/protocol";
import type { LivePcmSession } from "../../src/backends/stt/live-client";
import { liveSttFailure, type LiveSttFailure } from "../../src/backends/stt/live-failure";
import { streamWebTurn } from "../../src/web-voice/turn";

function wav(): ArrayBuffer {
  const bytes = new Uint8Array(46);
  const view = new DataView(bytes.buffer);
  const tag = (at: number, value: string) => { for (let i = 0; i < value.length; i++) bytes[at + i] = value.charCodeAt(i); };
  tag(0, "RIFF"); view.setUint32(4, 38, true); tag(8, "WAVE"); tag(12, "fmt ");
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, 16_000, true); view.setUint32(28, 32_000, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  tag(36, "data"); view.setUint32(40, 2, true);
  return bytes.buffer;
}

function fakeStream() {
  let resolve!: (text: string) => void;
  let reject!: (error: Error) => void;
  const final = new Promise<string>((yes, no) => { resolve = yes; reject = no; });
  const pushed: number[] = [];
  let ended = false;
  let aborted = 0;
  let settled = false;
  const session: LivePcmSession = {
    push(pcm) { pushed.push(pcm[0]!); },
    end() { ended = true; return final; },
    abort() { aborted++; if (!settled) { settled = true; reject(new Error("aborted")); } },
    final,
    partials: { async *[Symbol.asyncIterator]() {} },
    get released() { return settled; },
  };
  return { session, pushed, get ended() { return ended; }, get aborted() { return aborted; },
    finish(text: string) { if (!settled) { settled = true; resolve(text); } } };
}

function harness(config: { openError?: Error; pushError?: Error; realTurn?: boolean; playReply?: boolean } = {}) {
  let handlers: any;
  let socket: any;
  let server: any;
  const sockets: any[] = [];
  const sent: Array<Record<string, unknown>> = [];
  const streams: ReturnType<typeof fakeStream>[] = [];
  const finals: string[] = [];
  const failureStages: LiveSttFailure[] = [];
  const streamFinalSupplied: boolean[] = [];
  let batchRetries = 0;
  const serve = ((options: any) => {
    handlers = options;
    server = {
      port: 0,
      upgrade(_req: Request, upgrade: { data: unknown }) {
        let closed = false;
        const connected: any = {
          data: upgrade.data,
          getBufferedAmount: () => 0,
          send(value: string | ArrayBuffer) { if (typeof value === "string") sent.push(JSON.parse(value)); return 1; },
          close() { if (!closed) { closed = true; handlers.websocket.close(connected); } },
          terminate() { connected.close(); },
        };
        socket = connected;
        sockets.push(connected);
        return true;
      },
      stop() { for (const connected of sockets) connected.close(); },
    };
    return server;
  }) as unknown as typeof Bun.serve;
  const typed: string[] = [];
  const records: LatencyRecord[] = [];
  let accept!: (text: string) => void;
  const recognition = new Promise<string>(resolve => { accept = resolve; });
  const handle = startWebVoiceServer({ port: 0, token: "synthetic-token", serve,
    onTextTurn: async (text, sink) => { typed.push(text); sink.done(); },
    onBargeTranscribe: async () => recognition,
    latencyStore: {
      read: async () => [],
      appendLazy: async (snapshot) => { records.push(snapshot()); },
    },
    onTurn: async () => ({ transcript: "", reply: "", audio: new ArrayBuffer(0) }),
    onStreamTurn: async (_wav, sink, turnOptions) => {
      streamFinalSupplied.push(turnOptions?.streamFinal !== undefined);
      if (config.realTurn) {
        await streamWebTurn(_wav, {
          stt: { transcribe: async () => { batchRetries++; return ""; } },
          brain: { send: async () => "" },
          tts: { generateAudio: async () => new ArrayBuffer(0) },
          streamFinal: turnOptions?.streamFinal,
          signal: turnOptions?.signal,
          timingMark: turnOptions?.timingMark,
        }, sink);
        return;
      }
      if (!turnOptions?.streamFinal) { batchRetries++; sink.done(); return; }
      const text = await turnOptions.streamFinal.catch((error: unknown) => { failureStages.push(liveSttFailure(error)); batchRetries++; return "batch result"; });
      finals.push(text);
      if (config.playReply && !sink.aborted()) await sink.audio(wav());
      if (!sink.aborted()) sink.transcript(text);
      sink.done();
    },
    resolveSttStream: () => () => {
      if (config.openError) throw config.openError;
      const stream = fakeStream();
      if (config.pushError) stream.session.push = () => { throw config.pushError; };
      streams.push(stream);
      return stream.session;
    },
  })!;
  const connect = async () => {
    await handlers.fetch(new Request("http://localhost/ws?token=synthetic-token&protocol=2"), server);
    handlers.websocket.open(socket);
    return (sent.filter((item) => item.type === "hello").at(-1) as { sessionId: string }).sessionId;
  };
  const connectV1 = async () => {
    await handlers.fetch(new Request("http://localhost/ws?token=synthetic-token"), server);
    handlers.websocket.open(socket);
  };
  const send = (sessionId: string, turnId: string, payload: ArrayBuffer) =>
    handlers.websocket.message(socket, new Uint8Array(encodeTurnAudioFrame(sessionId, turnId, payload)));
  const sendV1 = (payload: ArrayBuffer) => handlers.websocket.message(socket, new Uint8Array(payload));
  const pcmBytes = (sessionId: string, turnId: string, sequence: number, bytes: Uint8Array) =>
    send(sessionId, turnId, encodeStreamPcmFrame(sequence, 16_000, bytes).slice().buffer);
  const pcm = (sessionId: string, turnId: string, sequence: number, marker: number) =>
    pcmBytes(sessionId, turnId, sequence, new Uint8Array([marker, 0]));
  const abortCapture = (sessionId: string, turnId: string) =>
    handlers.websocket.message(socket, JSON.stringify({ type: "capture_abort", sessionId, turnId }));
  const abortTurn = (sessionId: string, turnId: string) =>
    handlers.websocket.message(socket, JSON.stringify({ type: "abort", sessionId, turnId }));
  const control = (msg: Record<string, unknown>) => handlers.websocket.message(socket, JSON.stringify(msg));
  return { typed, control, records, accept, handle, connect, connectV1, send, sendV1, pcm, pcmBytes, abortCapture, abortTurn, disconnect: () => socket.close(),
    streams, finals, failureStages, streamFinalSupplied, sent, get batchRetries() { return batchRetries; } };
}

test("a v1 raw WAV uses batch directly with streaming configured and logs no live failure", async () => {
  const h = harness({ realTurn: true });
  const originalLog = console.log;
  const lines: string[] = [];
  try {
    await h.connectV1();
    console.log = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
    await h.sendV1(wav());
    expect(h.batchRetries).toBe(1);
    expect(h.streamFinalSupplied).toEqual([false]);
    expect(h.failureStages).toEqual([]);
    expect(lines.some((line) => line.includes("live STT"))).toBe(false);
  } finally {
    console.log = originalLog;
    await h.handle.stop();
  }
});

test("a v2 final WAV with no negotiated live PCM uses batch directly", async () => {
  const h = harness();
  try {
    const id = await h.connect();
    await h.send(id, "short", wav());
    expect(h.streamFinalSupplied).toEqual([false]);
    expect(h.failureStages).toEqual([]);
    expect(h.batchRetries).toBe(1);
  } finally { await h.handle.stop(); }
});

for (const stage of ["open_failed", "push_rejected"] as const) {
  test(`${stage} retains its stage through the final WAV`, async () => {
    const h = harness(stage === "open_failed" ? { openError: new Error("synthetic open") } : { pushError: new Error("synthetic push") });
    try {
      const id = await h.connect();
      await h.pcm(id, stage, 1, 1);
      await h.send(id, stage, wav());
      expect(h.failureStages).toEqual([stage]);
      expect(h.batchRetries).toBe(1);
    } finally { await h.handle.stop(); }
  });
}

test("a stray new tap cannot abort a pending live final or trigger batch retry", async () => {
  const h = harness();
  try {
    const id = await h.connect();
    await h.pcm(id, "old", 1, 1);
    const olderWav = h.send(id, "old", wav());
    await Bun.sleep(0);
    expect(h.streams[0]!.ended).toBe(true);
    await h.abortCapture(id, "stray");
    expect(h.streams[0]!.aborted).toBe(0);
    expect(h.streams).toHaveLength(1);
    h.streams[0]!.finish("old final");
    await olderWav;
    await Bun.sleep(0);
    expect(h.finals).toEqual(["old final"]);
    expect(h.sent.some((message) => message.type === "transcript" && message.turnId === "old")).toBe(true);
    expect(h.batchRetries).toBe(0);
  } finally { await h.handle.stop(); }
});

test("a committed capture buffers PCM until the preceding live final settles", async () => {
  const h = harness();
  try {
    const id = await h.connect();
    await h.pcm(id, "old", 1, 1);
    const olderWav = h.send(id, "old", wav());
    await Bun.sleep(0);
    await h.abortTurn(id, "old"); // committed barge-in may cancel its reply, never its pending final
    await h.pcm(id, "new", 1, 2);
    await h.pcm(id, "new", 2, 3);
    expect(h.streams).toHaveLength(1);
    expect(h.streams[0]!.aborted).toBe(0);
    const newerWav = h.send(id, "new", wav());
    h.streams[0]!.finish("old final");
    await Bun.sleep(0);
    expect(h.finals).toContain("old final");
    expect(h.sent.some((message) => message.type === "transcript" && message.turnId === "old")).toBe(true);
    expect(h.streams).toHaveLength(2);
    expect(h.streams[1]!.pushed).toEqual([2, 3]);
    expect(h.streams[1]!.ended).toBe(true);
    h.streams[1]!.finish("new final");
    await Promise.all([olderWav, newerWav]);
    await Bun.sleep(0);
    expect(h.finals).toContain("new final");
    expect(h.batchRetries).toBe(0);
  } finally { await h.handle.stop(); }
});

test("a committed capture still supersedes a stream receiving audio", async () => {
  const h = harness();
  try {
    const id = await h.connect();
    await h.pcm(id, "old", 1, 1);
    await h.pcm(id, "new", 1, 2);
    expect(h.streams).toHaveLength(2);
    expect(h.streams[0]!.aborted).toBeGreaterThan(0);
    expect(h.streams[1]!.pushed).toEqual([2]);
  } finally { await h.handle.stop(); }
});

test("a second browser waits for the same ended audio.cpp seat", async () => {
  const h = harness();
  try {
    const firstId = await h.connect();
    await h.pcm(firstId, "old", 1, 1);
    const olderWav = h.send(firstId, "old", wav());
    await Bun.sleep(0);
    const secondId = await h.connect();
    await h.pcm(secondId, "new", 1, 2);
    expect(h.streams).toHaveLength(1);
    expect(h.streams[0]!.aborted).toBe(0);
    h.streams[0]!.finish("old final");
    await olderWav;
    await Bun.sleep(0);
    expect(h.streams).toHaveLength(2);
    expect(h.streams[1]!.pushed).toEqual([2]);
  } finally { await h.handle.stop(); }
});

test("a newer batch-only WAV also leaves the preceding live final intact", async () => {
  const h = harness();
  try {
    const id = await h.connect();
    await h.pcm(id, "old", 1, 1);
    const olderWav = h.send(id, "old", wav());
    await Bun.sleep(0);
    const newerWav = h.send(id, "batch", wav());
    expect(h.batchRetries).toBe(0);
    expect(h.streams[0]!.aborted).toBe(0);
    h.streams[0]!.finish("old final");
    await Promise.all([olderWav, newerWav]);
    expect(h.finals).toContain("old final");
    expect(h.batchRetries).toBe(1);
  } finally { await h.handle.stop(); }
});

test("ended captures keep their order when a third turn asks for the seat", async () => {
  const h = harness();
  try {
    const id = await h.connect();
    await h.pcm(id, "first", 1, 1);
    const firstWav = h.send(id, "first", wav());
    await Bun.sleep(0);
    await h.pcm(id, "second", 1, 2);
    const secondWav = h.send(id, "second", wav());
    await Bun.sleep(0);
    await h.pcm(id, "third", 1, 3);
    expect(h.streams).toHaveLength(1);
    h.streams[0]!.finish("first final");
    await Bun.sleep(0);
    expect(h.streams).toHaveLength(2);
    expect(h.streams[1]!.ended).toBe(true);
    h.streams[1]!.finish("second final");
    await Bun.sleep(0);
    expect(h.streams).toHaveLength(3);
    expect(h.streams[2]!.pushed).toEqual([3]);
    await Promise.all([firstWav, secondWav]);
  } finally { await h.handle.stop(); }
});

test("shutdown closes the ended owner and discards a newer buffered capture", async () => {
  const h = harness();
  const id = await h.connect();
  await h.pcm(id, "old", 1, 1);
  const olderWav = h.send(id, "old", wav());
  await Bun.sleep(0);
  await h.pcm(id, "new", 1, 2);
  expect(h.streams).toHaveLength(1);
  await h.handle.stop();
  await olderWav;
  expect(h.streams[0]!.aborted).toBe(1);
  expect(h.streams).toHaveLength(1);
});

test("disconnect closes its ended stream before a buffered capture can open", async () => {
  const h = harness();
  try {
    const id = await h.connect();
    await h.pcm(id, "old", 1, 1);
    const olderWav = h.send(id, "old", wav());
    await Bun.sleep(0);
    await h.pcm(id, "new", 1, 2);
    h.disconnect();
    await olderWav;
    await Bun.sleep(0);
    expect(h.streams[0]!.aborted).toBe(1);
    expect(h.streams).toHaveLength(1);
  } finally { await h.handle.stop(); }
});

test("PCM queued behind a final obeys the existing four MiB turn bound", async () => {
  const h = harness();
  try {
    const id = await h.connect();
    await h.pcm(id, "old", 1, 1);
    const olderWav = h.send(id, "old", wav());
    await Bun.sleep(0);
    const block = new Uint8Array(64 * 1024);
    for (let sequence = 1; sequence <= 65; sequence++) {
      await h.pcmBytes(id, "new", sequence, block);
    }
    expect(h.streams).toHaveLength(1);
    expect(h.streams[0]!.aborted).toBe(0);
    h.streams[0]!.finish("old final");
    await olderWav;
    await Bun.sleep(0);
    expect(h.streams).toHaveLength(1);
  } finally { await h.handle.stop(); }
});

test("a batch WAV waiting behind a live final cannot displace a newer typed request", async () => {
  const h = harness();
  try {
    const sessionId = await h.connect();
    await h.pcm(sessionId, "first", 1, 1);
    const first = h.send(sessionId, "first", wav());
    expect(h.streams[0]!.ended).toBe(true);
    const older = h.send(sessionId, "second", wav());
    const latest = h.control({ type: "text", sessionId, turnId: "third", text: "newer request" });
    h.streams[0]!.finish("first final");
    await Promise.all([first, older, latest]);
    expect(h.typed).toEqual(["newer request"]);
    expect(h.batchRetries).toBe(0);
  } finally { await h.handle.stop(); }
});

for (const metric of ["reply time", "STT source"]) {
  test(`a retained interruption reports its ${metric} after batch STT`, async () => {
    const h = harness({ playReply: true });
    try {
      const sessionId = await h.connect();
      const turnId = "interruption";
      await h.control({ type: "barge_in", sessionId, captureId: turnId });
      const sent = h.send(sessionId, turnId, wav());
      await h.control({ type: "client_metric", sessionId, turnId, event: "speech_end", sinceSpeechEndMs: 0 });
      h.accept("change that");
      await sent;
      await h.control({ type: "client_metric", sessionId, turnId, event: "audio_started", sequence: 1, sinceSpeechEndMs: 987 });
      await h.control({ type: "audio_ack", sessionId, turnId, sequence: 1, status: "played" });
      const record = h.records.find(row => row.turnId === turnId)!;
      expect(record).toBeDefined();
      if (metric === "reply time") expect(record.speechEndToReplyMs).toBe(987);
      else {
        expect(record.sttSource).toBe("barge_batch");
        expect(record.sttMs).toBeGreaterThanOrEqual(0);
      }
    } finally { await h.handle.stop(); }
  });
}

test("an aborted WAV waiting for the previous final never becomes a turn", async () => {
  const h = harness();
  try {
    const id = await h.connect();
    await h.pcm(id, "first", 1, 1);
    const first = h.send(id, "first", wav());
    const waiting = h.send(id, "waiting", wav());
    await h.abortTurn(id, "waiting");
    h.streams[0]!.finish("first final");
    await Promise.all([first, waiting]);
    expect(h.batchRetries).toBe(0);
    expect(h.records.some(row => row.turnId === "waiting")).toBe(false);
  } finally { await h.handle.stop(); }
});

test("a newer typed request prevents a buffered live capture from opening", async () => {
  const h = harness();
  try {
    const id = await h.connect();
    await h.pcm(id, "first", 1, 1);
    const first = h.send(id, "first", wav());
    await h.pcm(id, "second", 1, 2);
    const second = h.send(id, "second", wav());
    const correction = h.control({ type: "text", sessionId: id, turnId: "third", text: "correction" });
    h.streams[0]!.finish("first final");
    await Bun.sleep(0);
    h.streams[1]?.finish("stale");
    await Promise.all([first, second, correction]);
    expect(h.streams).toHaveLength(1);
    expect(h.typed).toEqual(["correction"]);
    expect(h.batchRetries).toBe(0);
  } finally { await h.handle.stop(); }
});

test("a correction retires an unfinished capture even if its WAV arrives late", async () => {
  const h = harness();
  try {
    const id = await h.connect();
    await h.pcm(id, "old", 1, 1);
    await h.control({ type: "text", sessionId: id, turnId: "typed", text: "cancel" });
    await h.send(id, "old", wav());
    expect(h.typed).toEqual(["cancel"]);
    expect(h.batchRetries).toBe(0);
    expect(h.streams[0]!.aborted).toBeGreaterThan(0);
  } finally { await h.handle.stop(); }
});

test("a rejected duplicate text request cannot displace a waiting WAV", async () => {
  const h = harness();
  try {
    const id = await h.connect();
    await h.pcm(id, "first", 1, 1);
    const first = h.send(id, "first", wav());
    const waiting = h.send(id, "waiting", wav());
    await h.control({ type: "text", sessionId: id, turnId: "waiting", text: "duplicate" });
    h.streams[0]!.finish("first final");
    await Promise.all([first, waiting]);
    expect(h.typed).toEqual([]);
    expect(h.batchRetries).toBe(1);
  } finally { await h.handle.stop(); }
});
