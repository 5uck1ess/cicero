import { audioCppSelection, audioCppUsable, createAudioCppInspector } from "../audiocpp-models";
import { existsSync } from "node:fs";
import { unlink } from "node:fs/promises";
import { basename } from "node:path";
import {
  STT_DEFAULT_PORTS,
  sttVocabularyPrompt,
  type STTProvider,
  type STTProviderConfig,
  type STTTranscriptionResult,
} from "./provider";
import { startManagedServer, stopManagedServer, type ManagedProcess } from "../managed-server";
import { SerializedLifecycle } from "../serialized-lifecycle";
import { audioCppLocalRuntimePaths } from "../tts/audiocpp";
import { httpBase, isLocalHost } from "../net";
import { log } from "../../logger";
import {
  decodeWav, encodeSilentWav, encodeWav, inspectWavMetadata, resampleTo16k,
  MAX_DECODED_WAV_BYTES, MAX_DECODED_WAV_DURATION_MS,
} from "../../platform/wav";
import { writeSecureTempAudio } from "../../platform/secure-temp-audio";
import { openLivePcm, type LivePcmSession, type LiveStreamConnect } from "./live-client";
import {
  PROVIDER_TIMEOUT_MS,
  discardResponseBody,
  providerSignal,
  readBoundedJson,
  requestTimeout,
} from "../http-transfer";

/** Streaming Nemotron also requires 16 kHz mono on its batch fallback route. */
async function nemotronWav(file: Blob, signal: AbortSignal): Promise<Blob> {
  if (file.size > MAX_DECODED_WAV_BYTES) throw new Error("Nemotron WAV exceeds the input limit");
  const bytes = await file.slice(0, MAX_DECODED_WAV_BYTES + 1).arrayBuffer();
  signal.throwIfAborted();
  if (bytes.byteLength > MAX_DECODED_WAV_BYTES) throw new Error("Nemotron WAV exceeds the input limit");
  const meta = inspectWavMetadata(bytes, { maxDurationMs: MAX_DECODED_WAV_DURATION_MS });
  if (meta.sampleRate === 16000 && meta.channels === 1 && meta.bitsPerSample === 16) {
    return new Blob([bytes], { type: "audio/wav" });
  }
  const { samples, sampleRate } = decodeWav(bytes);
  const wav = encodeWav(resampleTo16k(samples, sampleRate));
  return new Blob([wav as Uint8Array<ArrayBuffer>], { type: "audio/wav" });
}

/**
 * audio.cpp (ggml) ASR — STT on the SAME native CUDA runtime that already
 * serves TTS, instead of the Python faster-whisper venv. The audio.cpp server
 * loads several models at once and exposes the OpenAI-compatible
 * `/v1/audio/transcriptions` endpoint (multipart, identical wire shape to
 * faster-whisper), so this provider is the faster-whisper transcribe path
 * pointed at the audiocpp server; add an ASR model (e.g. `qwen3-asr`) to the
 * `models` array in servers/audiocpp_server.local.json alongside the TTS entry.
 *
 * This does NOT replace faster-whisper — it is an additional, opt-in backend
 * (`stt.backend: "audiocpp"`). faster-whisper stays the Python default; pick
 * audiocpp when you want the whole voice stack on one runtime and no venv.
 *
 * Shared-server ownership: when TTS is ALSO audiocpp, both seats point at the
 * same server (port 8092). ServerManager always starts TTS before STT, so TTS
 * brings the server up (managed) and STT reuses the healthy port — its handle
 * is `managed:false`, so STT.stop() never kills a server the TTS seat is using
 * (see startManagedServer's already-running reuse). STT only owns the server
 * when TTS is a different backend, in which case it is the sole user.
 */
export class AudioCppSTTProvider implements STTProvider {
  readonly name = "audiocpp";
  private host?: string;
  private port: number;
  private model: string;
  private readonly timeoutMs: number;
  private readonly language?: string;
  private readonly prompt?: string;
  /** Injectable raw connector for port-free regressions. */
  liveConnect?: LiveStreamConnect;
  private activeStream: LivePcmSession | null = null;
  private cleanupBlocked: LivePcmSession | null = null;
  /** Fresh cancellation scope for one startup; replaces any settled predecessor. */
  private beginStartup(): AbortSignal {
    const abort = new AbortController();
    this.startAbort = abort;
    return abort.signal;
  }

  /**
   * Latch synchronously, BEFORE any await, so a launch in flight sees it and
   * reaps the child it already spawned. Public because an owner holding a
   * candidate (see ProviderSlot) must be able to cancel a minutes-long startup
   * without waiting it out first. Safe to call at any time, including twice.
   */
  cancelStartup(): void {
    this.startAbort?.abort(new Error("audiocpp STT" + " is stopping"));
    this.startAbort = null;
  }

  private managed: ManagedProcess | null = null;
  /** Cancels a startup still in flight, so stop() can reach a child that
   *  start() has not published yet. Set synchronously by stop(). */
  private startAbort: AbortController | null = null;
  private active = false;
  private cleanupFailure: Error | null = null;
  private readonly lifecycle = new SerializedLifecycle();
  private readonly streaming: boolean;

  constructor(config: STTProviderConfig) {
    this.streaming = config.streaming === true;
    this.host = config.host;
    this.port = config.port ?? STT_DEFAULT_PORTS.audiocpp!; // beside the audio.cpp TTS seat
    this.model = audioCppSelection("stt", config).model;
    this.timeoutMs = requestTimeout(config.timeout_ms, PROVIDER_TIMEOUT_MS.stt);
    this.language = config.language;
    this.prompt = sttVocabularyPrompt(config.vocabulary);
  }

  get openStream(): STTProvider["openStream"] {
    return this.streaming ? (options) => this.openLiveStream(options) : undefined;
  }

  private openLiveStream(options: { signal?: AbortSignal; sampleRate: number; onPartial?: (text: string, at: number) => void }): LivePcmSession {
    if (this.cleanupBlocked?.released) this.cleanupBlocked = null;
    if (this.cleanupBlocked) throw new Error("prior live STT socket cleanup is unconfirmed");
    // One live ASR seat per provider. A newer speech capture supersedes the
    // previous socket immediately instead of contending for the same model.
    const previous = this.activeStream;
    previous?.abort();
    if (previous && !previous.released) {
      this.cleanupBlocked = previous;
      throw new Error("prior live STT socket cleanup is unconfirmed");
    }
    const session = openLivePcm({
      host: this.host ?? "127.0.0.1", port: this.port, model: this.model,
      sampleRate: options.sampleRate, language: this.language,
      signal: options.signal, onPartial: options.onPartial,
      connect: this.liveConnect,
    });
    this.activeStream = session;
    void session.final.finally(() => {
      if (this.activeStream === session) this.activeStream = null;
      if (!session.released) this.cleanupBlocked = session;
    }).catch(() => {});
    return session;
  }

  transcribe(audioFile: string, signal?: AbortSignal): Promise<string | null> {
    return this.transcribeResult(audioFile, signal).then((result) => {
      if (result.kind === "failure") {
        log("warn", result.reason);
        return null;
      }
      return result.kind === "transcript" ? result.text : null;
    }).catch((err: unknown) => {
      if (signal?.aborted) throw new DOMException("audio.cpp STT request aborted", "AbortError");
      const message = `audiocpp STT transcription failed: ${err instanceof Error ? err.message : String(err)}`;
      log("warn", message);
      return null;
    });
  }

  async transcribeResult(audioFile: string, signal?: AbortSignal): Promise<STTTranscriptionResult> {
    if (signal?.aborted) throw new DOMException("audio.cpp STT request aborted", "AbortError");
    try {
      const deadline = providerSignal(this.timeoutMs, signal);
      const file = Bun.file(audioFile);
      const upload = this.model === "nemotron" && /\.wav$/i.test(audioFile)
        ? await nemotronWav(file, deadline) : file;
      const formData = new FormData();
      // Keep the real extension — the server may pick a decoder by filename.
      formData.append("file", upload, basename(audioFile) || "audio.wav");
      formData.append("model", this.model);
      formData.append("response_format", "json");
      if (this.language) formData.append("language", this.language);
      if (this.prompt) formData.append("prompt", this.prompt);

      const res = await fetch(`${httpBase(this.host, this.port)}/v1/audio/transcriptions`, {
        method: "POST",
        body: formData,
        signal: deadline,
      });
      if (!res.ok) {
        await discardResponseBody(res);
        return { kind: "failure", reason: `audiocpp STT returned ${res.status}` };
      }

      const data = await readBoundedJson<{ text?: string }>(res);
      if (signal?.aborted) throw new DOMException("audio.cpp STT request aborted", "AbortError");
      if (typeof data?.text !== "string") {
        return { kind: "failure", reason: "audiocpp STT returned an invalid transcript" };
      }
      const text = data.text.trim();
      if (!text || text.length < 2) return { kind: "empty" };
      return { kind: "transcript", text };
    } catch (err: unknown) {
      if (signal?.aborted) throw new DOMException("audio.cpp STT request aborted", "AbortError");
      const msg = err instanceof Error ? err.message : String(err);
      return { kind: "failure", reason: `audiocpp STT transcription failed: ${msg}` };
    }
  }

  async health(): Promise<boolean> {
    const inspect = createAudioCppInspector(PROVIDER_TIMEOUT_MS.health);
    return audioCppUsable(await inspect(httpBase(this.host, this.port),
      audioCppSelection("stt", { model: this.model, streaming: this.streaming })));
  }

  /** Exercise the selected model; the shared server can be healthy without that model. */
  async warmup(): Promise<void> {
    const tmp = await writeSecureTempAudio(encodeSilentWav(), { prefix: "cicero-stt-warm" });
    try {
      const result = await this.transcribeResult(tmp);
      if (result.kind === "failure") throw new Error(result.reason);
      log("ok", "STT model warmed");
    } finally {
      await unlink(tmp).catch(() => { /* best-effort cleanup */ });
    }
  }

  start(): Promise<void> {
    // Idempotent: a live handle means we're already up (a second start() must
    // not overwrite it and orphan the managed process). Concurrent starts
    // coalesce onto one launch, so two callers can't both spawn/reuse; the
    // in-flight promise clears once settled, after which `managed` guards.
    return this.lifecycle.run("start", () => {
      if (this.cleanupFailure) {
        throw new Error(
          `audiocpp STT restart is blocked because prior cleanup failed: ${this.cleanupFailure.message.slice(0, 120)}`,
          { cause: this.cleanupFailure },
        );
      }
      if (this.active) return Promise.resolve();
      return this.doStart();
    });
  }

  private async doStart(): Promise<void> {
    try {
      if (!isLocalHost(this.host)) {
        log("info", `audiocpp STT: using remote server at ${httpBase(this.host, this.port)}`);
        this.active = true;
        return;
      }
      const { binary, serverConfig } = audioCppLocalRuntimePaths();
      // Both are machine-local (vendor build + model paths) — fail with a pointer, not a spawn error.
      if (!existsSync(binary)) {
        throw new Error(`audiocpp binary not found at ${binary} — build vendor/audio.cpp (cmake preset linux-cuda-release)`);
      }
      if (!existsSync(serverConfig)) {
        throw new Error(`audiocpp server config not found at ${serverConfig} — add a task:"asr" model to servers/audiocpp_server.local.json`);
      }

      this.managed = await startManagedServer({
        signal: this.beginStartup(),
        name: "audiocpp-stt",
        port: this.port,
        command: [binary, "--config", serverConfig, "--host", "127.0.0.1", "--port", this.port.toString()],
        // Reuses the seat if TTS already brought it up healthy on this port.
        healthUrl: `${httpBase(this.host, this.port)}/v1/models`,
        timeoutMs: 90000,
        supervise: true,
      });
      this.active = this.managed !== null;
    } catch (error: unknown) {
      throw error;
    }
  }

  stop(): Promise<void> {
    // Synchronous, before any await: a startup still in flight must see this.
    this.cancelStartup();
    this.activeStream?.abort();
    // A stop() racing an in-flight start() must let the launch settle first,
    // else it returns before `managed` is assigned and orphans the server.
    return this.lifecycle.run("stop", async () => {
      try {
        await this.doStop();
        this.cleanupFailure = null;
      } catch (error: unknown) {
        this.cleanupFailure = error instanceof Error ? error : new Error(String(error));
        throw this.cleanupFailure;
      }
    });
  }

  private async doStop(): Promise<void> {
    try {
      const managed = this.managed;
      if (!managed) return;
      await stopManagedServer(managed);
      if (this.managed === managed) this.managed = null;
    } catch (error: unknown) {
      throw error;
    } finally {
      this.active = false;
    }
  }
}
