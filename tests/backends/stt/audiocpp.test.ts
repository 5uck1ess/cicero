import { rmSync } from "node:fs";
import { writeWavFixture } from "../../helpers/wav";
import { inspectWavMetadata } from "../../../src/platform/wav";
import { test, expect, afterEach, beforeAll } from "bun:test";
import { AudioCppSTTProvider } from "../../../src/backends/stt/audiocpp";
import { tmpdir } from "os";
import { join } from "path";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

// transcribe() reads the file via Bun.file(), so we need a real path on disk.
const wavPath = join(tmpdir(), `cicero-acpp-stt-test-${process.pid}.wav`);
beforeAll(async () => { await Bun.write(wavPath, new Uint8Array([0x52, 0x49, 0x46, 0x46])); });

function captureFetch(payload: unknown, status = 200) {
  const calls: { url: string; init: RequestInit }[] = [];
  globalThis.fetch = (async (url: unknown, init: unknown) => {
    calls.push({ url: String(url), init: init as RequestInit });
    return new Response(JSON.stringify(payload), { status, headers: { "Content-Type": "application/json" } });
  }) as unknown as typeof fetch;
  return calls;
}

test("live capability is absent by default and present with the audio.cpp opt-in", () => {
  expect(new AudioCppSTTProvider({ backend: "audiocpp" }).openStream).toBeUndefined();
  expect(typeof new AudioCppSTTProvider({ backend: "audiocpp", streaming: true }).openStream).toBe("function");
});

test("posts the WAV to the audiocpp seat's /v1/audio/transcriptions with the default ASR model", async () => {
  const calls = captureFetch({ text: "  hello world  " });
  const p = new AudioCppSTTProvider({ backend: "audiocpp" });
  const text = await p.transcribe(wavPath);

  expect(text).toBe("hello world");
  expect(calls[0].url).toBe("http://localhost:8092/v1/audio/transcriptions"); // shares the TTS port
  const fd = calls[0].init.body as FormData;
  expect(fd.get("model")).toBe("qwen3-asr"); // default ASR family
  expect(fd.get("response_format")).toBe("json");
});

test("uses the configured model id and port", async () => {
  const calls = captureFetch({ text: "hi there" });
  const p = new AudioCppSTTProvider({ backend: "audiocpp", model: "whisper", port: 8095 });
  await p.transcribe(wavPath);
  expect(calls[0].url).toBe("http://localhost:8095/v1/audio/transcriptions");
  expect((calls[0].init.body as FormData).get("model")).toBe("whisper");
});

test("targets a remote host when configured", async () => {
  const calls = captureFetch({ text: "remote ok" });
  const p = new AudioCppSTTProvider({ backend: "audiocpp", host: "192.168.1.50", port: 8092 });
  await p.transcribe(wavPath);
  expect(calls[0].url).toBe("http://192.168.1.50:8092/v1/audio/transcriptions");
});

test("returns null on a non-OK response", async () => {
  captureFetch({ error: "boom" }, 500);
  const p = new AudioCppSTTProvider({ backend: "audiocpp" });
  expect(await p.transcribe(wavPath)).toBeNull();
});

test("returns null when the transcript is empty or too short", async () => {
  captureFetch({ text: " " });
  const p = new AudioCppSTTProvider({ backend: "audiocpp" });
  expect(await p.transcribe(wavPath)).toBeNull();
});

test("health probes /v1/models (the shared audiocpp seat), false when unreachable", async () => {
  const calls = captureFetch({ data: [{ id: "qwen3-asr" }] });
  const p = new AudioCppSTTProvider({ backend: "audiocpp", port: 8092 });
  expect(await p.health()).toBe(true);
  expect(calls[0].url).toBe("http://localhost:8092/v1/models");

  globalThis.fetch = (async () => { throw new Error("ECONNREFUSED"); }) as unknown as typeof fetch;
  expect(await p.health()).toBe(false);
});

test("warmup rejects when the configured model cannot transcribe", async () => {
  captureFetch({ error: "unknown model" }, 400);
  const p = new AudioCppSTTProvider({ backend: "audiocpp", model: "does-not-exist" });

  await expect(p.warmup?.()).rejects.toThrow("audiocpp STT returned 400");
});

test("health checks the selected ASR model and live mode on a shared server", async () => {
  const live = new AudioCppSTTProvider({ backend: "audiocpp", streaming: true });
  const batch = new AudioCppSTTProvider({ backend: "audiocpp", model: "nemotron" });
  captureFetch({ data: [{ id: "pocket-tts", task: "tts" }] });
  expect(await live.health()).toBe(false);
  captureFetch({ data: [{ id: "nemotron", task: "tts", mode: "streaming" }] });
  expect(await live.health()).toBe(false);
  captureFetch({ data: [{ id: "nemotron", task: "asr", mode: "offline" }] });
  expect(await live.health()).toBe(false);
  expect(await batch.health()).toBe(true);
  // Lazy models are available for the first request, even before warmup.
  captureFetch({ data: [{ id: "nemotron", task: "asr", mode: "streaming", loaded: false }] });
  expect(await live.health()).toBe(true);
  captureFetch({ data: "bad" });
  expect(await live.health()).toBe(false);
});

test("malformed successful responses fail warmup instead of looking like silence", async () => {
  const p = new AudioCppSTTProvider({ backend: "audiocpp" });
  captureFetch({ error: "synthetic-private-response" });
  await expect(p.warmup()).rejects.toThrow("invalid transcript");
  captureFetch({ text: "" });
  expect(await p.transcribeResult(wavPath)).toEqual({ kind: "empty" });
});

test("Nemotron receives 16 kHz mono even for Pocket TTS WAVs, other models retain the source rate", async () => {
  const wav = writeWavFixture(0.25, 24000);
  try {
    const calls = captureFetch({ text: "synthetic speech" });
    for (const model of ["nemotron", "other"]) {
      const p = new AudioCppSTTProvider({ backend: "audiocpp", model, streaming: true });
      expect(await p.transcribe(wav.path)).toBe("synthetic speech");
      const file = (calls.at(-1)!.init.body as FormData).get("file") as File;
      const metadata = inspectWavMetadata(await file.arrayBuffer());
      expect(metadata.sampleRate).toBe(model === "nemotron" ? 16000 : 24000);
      expect(metadata.channels).toBe(1);
      expect(metadata.durationMs).toBe(250);
    }
  } finally {
    rmSync(wav.dir, { recursive: true, force: true });
  }
});
