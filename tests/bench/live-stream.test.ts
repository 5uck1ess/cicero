import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { createServer, type Socket as NodeSocket } from "node:net";
import { liveStreamTimeoutMs, transcribeLive } from "../../bench/stt/live-stream";
import { MAX_DECODED_WAV_DURATION_MS } from "../../src/platform/wav";
import { portOpen } from "../../bench/stt-bench";
import type { StreamCandidate } from "../../bench/stt/types";
import { writeWavFixture } from "../helpers/wav";

const encoder = new TextEncoder();

function candidate(port: number): StreamCandidate {
  return {
    name: "local test stream",
    kind: "stream",
    model: "test-model",
    host: "127.0.0.1",
    port,
    pace: "fast",
  };
}

function listenAfterCompleteRequest(
  respond: (socket: Bun.Socket) => void,
): Bun.TCPSocketListener<undefined> {
  let request = "";
  let responded = false;
  return Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data(socket, data) {
        request += data.toString("latin1");
        if (!responded && request.includes("0\r\n\r\n")) {
          responded = true;
          respond(socket);
        }
      },
    },
  });
}

async function withGuard<T>(promise: Promise<T>, ms = 500): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`test guard expired after ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function writeChunk(socket: Bun.Socket, text: string): void {
  const bytes = encoder.encode(text);
  socket.write(`${bytes.byteLength.toString(16)}\r\n`);
  socket.write(bytes);
  socket.write("\r\n");
}

test("live stream realtime pacing waits for each chunk's final sample", async () => {
  const arrivals: number[] = [];
  let buffered = Buffer.alloc(0);
  let headersRead = false;
  let responded = false;
  const server = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data(socket, data) {
        buffered = Buffer.concat([buffered, data]);
        if (!headersRead) {
          const headerEnd = buffered.indexOf("\r\n\r\n");
          if (headerEnd < 0) return;
          headersRead = true;
          buffered = buffered.subarray(headerEnd + 4);
        }
        for (;;) {
          const lineEnd = buffered.indexOf("\r\n");
          if (lineEnd < 0) return;
          const size = Number.parseInt(buffered.subarray(0, lineEnd).toString("ascii"), 16);
          const frameEnd = lineEnd + 2 + size + 2;
          if (buffered.length < frameEnd) return;
          buffered = buffered.subarray(frameEnd);
          if (size > 0) {
            arrivals.push(performance.now());
            continue;
          }
          if (!responded) {
            responded = true;
            socket.write(
              "HTTP/1.1 200 OK\r\n" +
              "Content-Type: text/event-stream\r\n" +
              "Transfer-Encoding: chunked\r\n\r\n",
            );
            writeChunk(socket, 'data: {"type":"transcript.text.delta","delta":"ok"}\n\n');
            writeChunk(socket, 'data: {"type":"transcript.text.done","text":"ok"}\n\n');
            socket.write("0\r\n\r\n");
            socket.end();
          }
          return;
        }
      },
    },
  });
  const chunkMs = 40;
  // 8 kHz is the lowest rate decodeWav accepts, and 80 ms of it is two 40 ms
  // chunks — enough to check pacing without the test itself taking real time.
  const wav = writeWavFixture(0.08, 8_000);
  const realtimeCandidate: StreamCandidate = {
    name: "local realtime test stream",
    kind: "stream",
    model: "test-model",
    host: "127.0.0.1",
    port: server.port,
    chunkMs,
  };
  let captureStartedAt: number | undefined;
  try {
    const result = await withGuard(
      transcribeLive(wav.path, realtimeCandidate, {
        timeoutMs: 250,
        now: () => {
          const at = performance.now();
          captureStartedAt ??= at;
          return at;
        },
      }),
    );
    expect(result.text).toBe("ok");
    expect(arrivals).toHaveLength(2);
    if (captureStartedAt === undefined) throw new Error("capture clock was not read");
    for (const [index, arrival] of arrivals.entries()) {
      expect(arrival - captureStartedAt).toBeGreaterThanOrEqual(
        (index + 1) * chunkMs - 3,
      );
    }
  } finally {
    server.stop(true);
    rmSync(wav.dir, { recursive: true, force: true });
  }
}, 1_000);

test("first-delta latency starts when the first PCM bytes are written", async () => {
  const server = listenAfterCompleteRequest((socket) => {
    socket.write(
      "HTTP/1.1 200 OK\r\n" +
      "Content-Type: text/event-stream\r\n" +
      "Transfer-Encoding: chunked\r\n\r\n",
    );
    writeChunk(socket, 'data: {"type":"transcript.text.delta","delta":"ok"}\n\n');
    writeChunk(socket, 'data: {"type":"transcript.text.done","text":"ok"}\n\n');
    socket.write("0\r\n\r\n");
    socket.end();
  });
  const wav = writeWavFixture(0.01);
  const clock = [0, 100, 105, 105];
  try {
    const result = await withGuard(
      transcribeLive(wav.path, candidate(server.port), {
        timeoutMs: 250,
        now: () => clock.shift() ?? 105,
      }),
    );
    expect(result.firstDeltaMs).toBe(5);
  } finally {
    server.stop(true);
    rmSync(wav.dir, { recursive: true, force: true });
  }
}, 1_000);

/**
 * A peer that consumes the whole request and then neither answers nor closes —
 * and, crucially, tolerates the client's half-close. This has to be `node:net`
 * with `allowHalfOpen`: a `Bun.listen` server closes the connection as soon as
 * it sees the client's FIN, which resolves the client's `closed` promise for it
 * and makes a write-side-only `end()` look like a working deadline. Keeping the
 * response side open is what a real streaming HTTP server does while the
 * request body is already finished, and it is the case the deadline must
 * survive without hanging.
 */
async function listenIgnoringHalfClose(): Promise<{
  port: number;
  sawCompleteRequest: () => boolean;
  stop: () => Promise<void>;
}> {
  const sockets = new Set<NodeSocket>();
  let request = "";
  let complete = false;
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket);
    socket.on("data", (data: Buffer) => {
      request += data.toString("latin1");
      if (request.includes("0\r\n\r\n")) complete = true;
    });
    // Deliberately no `socket.end()` here: the client's FIN must not be echoed.
    socket.on("end", () => {});
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("test peer did not report a numeric port");
  }
  return {
    port: address.port,
    sawCompleteRequest: () => complete,
    stop: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => { server.close(() => resolve()); });
    },
  };
}

/*
 * This test is a behavioural guard, NOT a pre-fix reproducer, and the
 * distinction is worth recording because the original review claimed otherwise.
 * The claim was that the old write-side-only `socket.end()` left `closed`
 * pending until the peer closed, so a silent peer hung the request forever.
 * That is Node's half-close behaviour, not Bun's: measured on Bun 1.3.14, a
 * client `end()` fires the client's own `close` handler immediately even when
 * the peer holds its side open (`allowHalfOpen`), so `closed` resolved and the
 * old code raised this same error. The write path does not hang either — Bun
 * fires `drain` after a close, so a parked `writeAll` is released.
 *
 * The deadline rework is therefore hardening rather than a bug fix: it stops
 * depending on Bun choosing to fire `drain` on a closing socket, which is not
 * documented behaviour. What this test locks in is the error text and that the
 * request terminates; no mutation of the release path makes it fail.
 */
test("live stream deadline releases a peer that never responds or closes", async () => {
  const server = await listenIgnoringHalfClose();
  const wav = writeWavFixture(0.01);
  try {
    await expect(withGuard(
      transcribeLive(wav.path, candidate(server.port), { timeoutMs: 50 }),
    )).rejects.toThrow("no response within 50 ms");
    expect(server.sawCompleteRequest()).toBe(true);
  } finally {
    await server.stop();
    rmSync(wav.dir, { recursive: true, force: true });
  }
}, 1_000);

test("live stream deadline includes connection establishment", async () => {
  const wav = writeWavFixture(0.01);
  let connectCalls = 0;
  const startedAt = performance.now();
  try {
    await expect(withGuard(
      transcribeLive(wav.path, candidate(0), {
        timeoutMs: 30,
        connect: () => {
          connectCalls++;
          return new Promise<Bun.Socket<undefined>>(() => {});
        },
      }),
      250,
    )).rejects.toThrow("no response within 30 ms");
    expect(connectCalls).toBe(1);
    expect(performance.now() - startedAt).toBeLessThan(200);
  } finally {
    rmSync(wav.dir, { recursive: true, force: true });
  }
}, 1_000);

test("live stream rejects a response chunk above the configured limit", async () => {
  const server = listenAfterCompleteRequest((socket) => {
    socket.write(
      "HTTP/1.1 200 OK\r\n" +
      "Content-Type: text/event-stream\r\n" +
      "Transfer-Encoding: chunked\r\n\r\n" +
      "9\r\n",
    );
  });
  const wav = writeWavFixture(0.01);
  try {
    await expect(withGuard(
      transcribeLive(wav.path, candidate(server.port), {
        timeoutMs: 250,
        limits: { maxChunkBytes: 8 },
      }),
    )).rejects.toThrow("response chunk exceeds 8-byte limit");
  } finally {
    server.stop(true);
    rmSync(wav.dir, { recursive: true, force: true });
  }
}, 1_000);

test("live stream rejects a response truncated before its zero chunk", async () => {
  const server = listenAfterCompleteRequest((socket) => {
    socket.write(
      "HTTP/1.1 200 OK\r\n" +
      "Content-Type: text/event-stream\r\n" +
      "Transfer-Encoding: chunked\r\n\r\n",
    );
    writeChunk(socket, 'data: {"type":"transcript.text.delta","delta":"partial"}\n\n');
    socket.end();
  });
  const wav = writeWavFixture(0.01);
  try {
    await expect(withGuard(
      transcribeLive(wav.path, candidate(server.port), { timeoutMs: 250 }),
    )).rejects.toThrow("connection closed before response completed");
  } finally {
    server.stop(true);
    rmSync(wav.dir, { recursive: true, force: true });
  }
}, 1_000);

test("live stream completes and releases a persistent HTTP connection", async () => {
  const sockets = new Set<NodeSocket>();
  let resolveReleased!: () => void;
  const released = new Promise<void>((resolve) => { resolveReleased = resolve; });
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket);
    let request = "";
    socket.on("data", (data: Buffer) => {
      request += data.toString("latin1");
      if (!request.includes("0\r\n\r\n")) return;
      socket.write(
        "HTTP/1.1 200 OK\r\n" +
        "Content-Type: text/event-stream\r\n" +
        "Transfer-Encoding: chunked\r\n\r\n",
      );
      const event = 'data: {"type":"transcript.text.done","text":"kept alive"}\n\n';
      socket.write(`${Buffer.byteLength(event).toString(16)}\r\n${event}\r\n0\r\n\r\n`);
      request = "";
    });
    // A conformant persistent server leaves its write side open after the
    // message terminator; the client must finish from framing and release it.
    socket.on("end", () => {});
    socket.on("error", () => {});
    socket.on("close", () => {
      sockets.delete(socket);
      resolveReleased();
    });
  });
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("test peer did not report a numeric port");
  }
  const wav = writeWavFixture(0.01);
  try {
    const result = await withGuard(
      transcribeLive(wav.path, candidate(address.port), { timeoutMs: 250 }),
    );
    expect(result.text).toBe("kept alive");
    await withGuard(released, 250);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => { server.close(() => resolve()); });
    rmSync(wav.dir, { recursive: true, force: true });
  }
}, 1_000);

test("live stream rejects a cleanly framed response without a terminal event", async () => {
  // A delta-only response has no time-to-final measurement: using its last
  // partial would timestamp it earlier than a conforming server's terminal
  // event and silently reward an incomplete application-level sequence.
  const server = listenAfterCompleteRequest((socket) => {
    socket.write(
      "HTTP/1.1 200 OK\r\n" +
      "Content-Type: text/event-stream\r\n" +
      "Transfer-Encoding: chunked\r\n\r\n",
    );
    writeChunk(socket, 'data: {"type":"transcript.text.delta","delta":"hello "}\n\n');
    writeChunk(socket, 'data: {"type":"transcript.text.delta","delta":"world"}\n\n');
    socket.write("0\r\n\r\n");
    socket.end();
  });
  const wav = writeWavFixture(10);
  try {
    await expect(withGuard(
      transcribeLive(wav.path, candidate(server.port), { timeoutMs: 250 }),
    )).rejects.toThrow("stream ended without a transcript.text.done terminal event");
  } finally {
    server.stop(true);
    rmSync(wav.dir, { recursive: true, force: true });
  }
}, 1_000);

test("a terminal event remains the source of time-to-final", async () => {
  const server = listenAfterCompleteRequest((socket) => {
    socket.write(
      "HTTP/1.1 200 OK\r\n" +
      "Content-Type: text/event-stream\r\n" +
      "Transfer-Encoding: chunked\r\n\r\n",
    );
    writeChunk(socket, 'data: {"type":"transcript.text.delta","delta":"hello"}\n\n');
    writeChunk(socket, "data: [DONE]\n\n");
    writeChunk(socket, 'data: {"type":"transcript.text.done","text":"hello world"}\n\n');
    socket.write("0\r\n\r\n");
    socket.end();
  });
  const incompleteServer = listenAfterCompleteRequest((socket) => {
    socket.write(
      "HTTP/1.1 200 OK\r\n" +
      "Content-Type: text/event-stream\r\n" +
      "Transfer-Encoding: chunked\r\n\r\n",
    );
    writeChunk(socket, "data: [DONE]\n\n");
    socket.write("0\r\n\r\n");
    socket.end();
  });
  const wav = writeWavFixture(0.01);
  const clock = [0, 0, 0, 100, 800];
  try {
    const result = await withGuard(
      transcribeLive(wav.path, candidate(server.port), {
        timeoutMs: 250,
        now: () => clock.shift() ?? 800,
      }),
    );
    expect(result.text).toBe("hello world");
    expect(result.finalAfterAudioMs).toBeCloseTo(800, 5);
    await expect(withGuard(
      transcribeLive(wav.path, candidate(incompleteServer.port), { timeoutMs: 250 }),
    )).rejects.toThrow("stream ended without a transcript.text.done terminal event");
  } finally {
    server.stop(true);
    incompleteServer.stop(true);
    rmSync(wav.dir, { recursive: true, force: true });
  }
}, 1_000);

test("an empty terminal transcript is not backfilled from the partials", async () => {
  // audio.cpp emits partials and the terminal `text_output` independently, so a
  // clip the model ultimately heard nothing in arrives as deltas followed by an
  // empty `transcript.text.done`. Scoring the retracted partial as the answer
  // would silently credit a model for words it withdrew.
  const server = listenAfterCompleteRequest((socket) => {
    socket.write(
      "HTTP/1.1 200 OK\r\n" +
      "Content-Type: text/event-stream\r\n" +
      "Transfer-Encoding: chunked\r\n\r\n",
    );
    writeChunk(socket, 'data: {"type":"transcript.text.delta","delta":"stale partial"}\n\n');
    writeChunk(socket, 'data: {"type":"transcript.text.done","text":""}\n\n');
    socket.write("0\r\n\r\n");
    socket.end();
  });
  const wav = writeWavFixture(0.08, 8_000);
  try {
    await expect(withGuard(
      transcribeLive(wav.path, candidate(server.port), { timeoutMs: 250 }),
    )).resolves.toMatchObject({ text: "" });
  } finally {
    server.stop(true);
    rmSync(wav.dir, { recursive: true, force: true });
  }
}, 1_000);

test("a non-empty terminal transcript still wins over the partials", async () => {
  // The other side of that boundary: the terminal event replaces the deltas, it
  // does not merely get preferred when non-empty by accident of `||`.
  const server = listenAfterCompleteRequest((socket) => {
    socket.write(
      "HTTP/1.1 200 OK\r\n" +
      "Content-Type: text/event-stream\r\n" +
      "Transfer-Encoding: chunked\r\n\r\n",
    );
    writeChunk(socket, 'data: {"type":"transcript.text.delta","delta":"stale partial"}\n\n');
    writeChunk(socket, 'data: {"type":"transcript.text.done","text":"corrected final"}\n\n');
    socket.write("0\r\n\r\n");
    socket.end();
  });
  const wav = writeWavFixture(0.08, 8_000);
  try {
    const result = await withGuard(
      transcribeLive(wav.path, candidate(server.port), { timeoutMs: 250 }),
    );
    expect(result.text).toBe("corrected final");
  } finally {
    server.stop(true);
    rmSync(wav.dir, { recursive: true, force: true });
  }
}, 1_000);

test("the last terminal transcript keeps the last terminal timestamp", async () => {
  const server = listenAfterCompleteRequest((socket) => {
    socket.write(
      "HTTP/1.1 200 OK\r\n" +
      "Content-Type: text/event-stream\r\n" +
      "Transfer-Encoding: chunked\r\n\r\n",
    );
    writeChunk(socket, 'data: {"type":"transcript.text.done","text":"draft"}\n\n');
    writeChunk(socket, 'data: {"type":"transcript.text.done","text":"corrected"}\n\n');
    socket.write("0\r\n\r\n");
    socket.end();
  });
  const wav = writeWavFixture(0.01);
  const clock = [0, 0, 0, 100, 800];
  try {
    const result = await withGuard(
      transcribeLive(wav.path, candidate(server.port), {
        timeoutMs: 250,
        now: () => clock.shift() ?? 800,
      }),
    );
    expect(result.text).toBe("corrected");
    expect(result.finalAfterAudioMs).toBeCloseTo(800, 5);
  } finally {
    server.stop(true);
    rmSync(wav.dir, { recursive: true, force: true });
  }
}, 1_000);

test("the default deadline outlasts the longest clip decodeWav will accept", () => {
  // The feed is paced in real time, so a run cannot finish sooner than the clip
  // itself. A fixed 180s deadline failed every legal clip over three minutes
  // however healthy the server was — decodeWav accepts up to five.
  expect(liveStreamTimeoutMs(MAX_DECODED_WAV_DURATION_MS)).toBeGreaterThan(MAX_DECODED_WAV_DURATION_MS);
  expect(liveStreamTimeoutMs(10_000)).toBeGreaterThan(10_000);
  // Still bounded: the grace is a constant, not a multiple.
  expect(liveStreamTimeoutMs(10_000)).toBeLessThan(10_000 + 5 * 60_000);
});

test("a final SSE event missing its blank line is still consumed", async () => {
  // The HTTP body can frame correctly while the last event lacks its "\n\n".
  // Dropping that residual silently rewrote the answer to the previous delta.
  const server = listenAfterCompleteRequest((socket) => {
    socket.write(
      "HTTP/1.1 200 OK\r\n" +
      "Content-Type: text/event-stream\r\n" +
      "Transfer-Encoding: chunked\r\n\r\n",
    );
    writeChunk(socket, 'data: {"type":"transcript.text.delta","delta":"hello"}\n\n');
    writeChunk(socket, 'data: {"type":"transcript.text.done","text":"hello world"}\n');
    socket.write("0\r\n\r\n");
    socket.end();
  });
  const wav = writeWavFixture(0.08, 8_000);
  try {
    const result = await withGuard(
      transcribeLive(wav.path, candidate(server.port), { timeoutMs: 250 }),
    );
    expect(result.text).toBe("hello world");
  } finally {
    server.stop(true);
    rmSync(wav.dir, { recursive: true, force: true });
  }
}, 1_000);

test("CRLF-framed SSE events are parsed separately", async () => {
  const server = listenAfterCompleteRequest((socket) => {
    socket.write(
      "HTTP/1.1 200 OK\r\n" +
      "Content-Type: text/event-stream\r\n" +
      "Transfer-Encoding: chunked\r\n\r\n",
    );
    writeChunk(socket, 'data: {"type":"transcript.text.delta","delta":"hello "}\r\n\r\n');
    writeChunk(socket, 'data: {"type":"transcript.text.done","text":"hello world"}\r\n\r\n');
    socket.write("0\r\n\r\n");
    socket.end();
  });
  const wav = writeWavFixture(0.01);
  try {
    const result = await withGuard(
      transcribeLive(wav.path, candidate(server.port), { timeoutMs: 250 }),
    );
    expect(result.text).toBe("hello world");
    expect(result.deltas).toBe(1);
  } finally {
    server.stop(true);
    rmSync(wav.dir, { recursive: true, force: true });
  }
}, 1_000);

test("a malformed but properly delimited SSE event fails the run", async () => {
  // The residual path is not the only way an unparseable event arrives. A
  // server can emit a whole "\n\n"-terminated event whose payload is not JSON;
  // discarding it left the run scored on the previous delta with that delta's
  // timing recorded as the final.
  const server = listenAfterCompleteRequest((socket) => {
    socket.write(
      "HTTP/1.1 200 OK\r\n" +
      "Content-Type: text/event-stream\r\n" +
      "Transfer-Encoding: chunked\r\n\r\n",
    );
    writeChunk(socket, 'data: {"type":"transcript.text.delta","delta":"hello"}\n\n');
    writeChunk(socket, 'data: {"type":"transcript.text.done","text":"hello wor\n\n');
    socket.write("0\r\n\r\n");
    socket.end();
  });
  const wav = writeWavFixture(0.08, 8_000);
  try {
    await expect(withGuard(
      transcribeLive(wav.path, candidate(server.port), { timeoutMs: 250 }),
    )).rejects.toThrow("malformed SSE event");
  } finally {
    server.stop(true);
    rmSync(wav.dir, { recursive: true, force: true });
  }
}, 1_000);

test("non-JSON bookkeeping lines are not mistaken for malformed events", async () => {
  // The other side of that boundary: SSE comments, an unrelated event type and
  // the conventional [DONE] sentinel carry no JSON payload and must not fail a
  // run that otherwise completed.
  const server = listenAfterCompleteRequest((socket) => {
    socket.write(
      "HTTP/1.1 200 OK\r\n" +
      "Content-Type: text/event-stream\r\n" +
      "Transfer-Encoding: chunked\r\n\r\n",
    );
    writeChunk(socket, ": keep-alive\n\n");
    writeChunk(socket, "event: ping\n\n");
    writeChunk(socket, 'data: {"type":"transcript.text.done","text":"hello world"}\n\n');
    writeChunk(socket, "data: [DONE]\n\n");
    socket.write("0\r\n\r\n");
    socket.end();
  });
  const wav = writeWavFixture(0.08, 8_000);
  try {
    const result = await withGuard(
      transcribeLive(wav.path, candidate(server.port), { timeoutMs: 250 }),
    );
    expect(result.text).toBe("hello world");
  } finally {
    server.stop(true);
    rmSync(wav.dir, { recursive: true, force: true });
  }
}, 1_000);

test("a response cut off inside its final SSE event fails the run", async () => {
  // The other side of that boundary: a residual that is not a whole event means
  // the stream was truncated, and the earlier delta is not the model's answer.
  const server = listenAfterCompleteRequest((socket) => {
    socket.write(
      "HTTP/1.1 200 OK\r\n" +
      "Content-Type: text/event-stream\r\n" +
      "Transfer-Encoding: chunked\r\n\r\n",
    );
    writeChunk(socket, 'data: {"type":"transcript.text.delta","delta":"hello"}\n\n');
    writeChunk(socket, 'data: {"type":"transcript.text.done","text":"hello wor');
    socket.write("0\r\n\r\n");
    socket.end();
  });
  const wav = writeWavFixture(0.08, 8_000);
  try {
    await expect(withGuard(
      transcribeLive(wav.path, candidate(server.port), { timeoutMs: 250 }),
    )).rejects.toThrow("response ended mid-event");
  } finally {
    server.stop(true);
    rmSync(wav.dir, { recursive: true, force: true });
  }
}, 1_000);

test("the bench liveness probe gives up on a host that never connects", async () => {
  // The probe runs before transcribeLive, so an unbounded connect here would
  // hold the whole bench for the OS TCP timeout on a host that drops SYNs.
  // Injected rather than pointed at a blackhole address, which is not portable.
  let released = false;
  const started = performance.now();
  const open = await portOpen("192.0.2.1", 9, {
    timeoutMs: 30,
    connect: () => new Promise<Bun.Socket<undefined>>((resolve) => {
      setTimeout(() => {
        resolve({
          terminate: () => { released = true; },
          end: () => {},
        } as unknown as Bun.Socket<undefined>);
      }, 120);
    }),
  });
  expect(open).toBe(false);
  expect(performance.now() - started).toBeLessThan(100);
  // The late socket must still be released rather than leaked.
  await new Promise<void>((resolve) => { setTimeout(resolve, 150); });
  expect(released).toBe(true);
}, 1_000);

test("live stream rejects a response cut off inside the trailer section", async () => {
  // RFC 9112 §7.1: a chunked body ends with the zero chunk, optional trailer
  // fields, and a final empty line. A peer that sends `0\r\n` and then FIN has
  // NOT finished, and treating it as finished silently records a truncated
  // stream as a successful measurement.
  const server = listenAfterCompleteRequest((socket) => {
    socket.write(
      "HTTP/1.1 200 OK\r\n" +
      "Content-Type: text/event-stream\r\n" +
      "Transfer-Encoding: chunked\r\n\r\n",
    );
    writeChunk(socket, 'data: {"type":"transcript.text.delta","delta":"partial accepted"}\n\n');
    socket.write("0\r\n");   // zero chunk, but no terminating CRLF
    socket.end();
  });
  const wav = writeWavFixture(0.01);
  try {
    await expect(withGuard(
      transcribeLive(wav.path, candidate(server.port), { timeoutMs: 250 }),
    )).rejects.toThrow("connection closed before response completed");
  } finally {
    server.stop(true);
    rmSync(wav.dir, { recursive: true, force: true });
  }
}, 1_000);

test("live stream accepts a response whose zero chunk carries trailer fields", async () => {
  // The converse of the truncation case: trailers are legal, so consuming the
  // trailer section must not turn a well-formed response into a failure.
  const server = listenAfterCompleteRequest((socket) => {
    socket.write(
      "HTTP/1.1 200 OK\r\n" +
      "Content-Type: text/event-stream\r\n" +
      "Transfer-Encoding: chunked\r\n\r\n",
    );
    writeChunk(socket, 'data: {"type":"transcript.text.done","text":"all done"}\n\n');
    socket.write("0\r\nX-Bench-Trailer: ok\r\n\r\n");
    socket.end();
  });
  const wav = writeWavFixture(0.01);
  try {
    const result = await withGuard(
      transcribeLive(wav.path, candidate(server.port), { timeoutMs: 250 }),
    );
    expect(result.text).toBe("all done");
  } finally {
    server.stop(true);
    rmSync(wav.dir, { recursive: true, force: true });
  }
}, 1_000);

test("Nemotron replay sends 16 kHz PCM at the original duration", async () => {
  const wav = writeWavFixture(0.1, 24_000);
  let request = "";
  const server = Bun.listen({
    hostname: "127.0.0.1", port: 0,
    socket: {
      data(socket, bytes) {
        request += bytes.toString("latin1");
        if (!request.endsWith("\r\n0\r\n\r\n")) return;
        socket.write("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n");
        writeChunk(socket, 'data: {"type":"transcript.text.done","text":"ok"}\n\n');
        socket.end("0\r\n\r\n");
      },
    },
  });
  try {
    const result = await transcribeLive(wav.path, {
      ...candidate(server.port), model: "nemotron", chunkMs: 100,
    }, { timeoutMs: 1000 });
    expect(result.audioMs).toBe(100);
    expect(request.split("\r\n")[0]).toContain("sample_rate=16000");
    expect(request.split("\r\n\r\n")[1]?.split("\r\n")[0]).toBe((1600 * 2).toString(16));
  } finally {
    server.stop(true);
    rmSync(wav.dir, { recursive: true, force: true });
  }
});
