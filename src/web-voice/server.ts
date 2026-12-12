import type { IncompleteTurnFilter } from "./incomplete";
import { log } from "../logger";
import { dashBus } from "../dashboard/bus";
import { admitLatencyOwner, dropPendingLatencyOwner, LatencyTurn, LatencyRecordOwner, type LatencyStore, summarizeLatency } from "../latency";
import { isConfirmationNonce } from "../brain/approval";
import type { Brain } from "../types";
import { presentedToken, tokenMatches } from "../http-auth";
import { PAGE } from "./page";
import { CAPTURE_WORKLET } from "./capture-worklet";
import { AudioPlaybackGate } from "./audio-pacing";
import { MANIFEST, ICON_SVG } from "./pwa";
import { VAD_ASSET_BY_NAME } from "./vad-assets";
import { join } from "node:path";
import { coordinatedWebSink, type WebTurnResult, type WebReplySink } from "./turn";
import { TurnCoordinator, type TurnEvent, type TurnLease } from "../turn-coordinator";
import { redactSecrets } from "../redact";
import type { TlsMaterial } from "./tls";
import type { SpeculativeTurn, Speculator } from "./speculative";
import type { LivePcmSession } from "../backends/stt/live-client";
import { LiveSttError } from "../backends/stt/live-failure";
import { isProbeFrame, decodeProbeFrame } from "./probe";
import { snapshotSynthesizedWav } from "../platform/wav";
import { isBackchannel } from "../listener/backchannel";
import {
  RequestBodyAbortedError,
  RequestBodyTimeoutError,
  RequestBodyTooLargeError,
  readRequestBodyLimited,
  readRequestJsonLimited,
} from "../http-request-body";
import {
  MAX_TURN_AUDIO_BYTES,
  MAX_TURN_AUDIO_MS,
  MAX_WS_PAYLOAD_BYTES,
  MAX_WS_TEXT_BYTES,
  MAX_WEB_VOICE_CLIENTS,
  MAX_CONCURRENT_WEB_JOBS,
  MAX_NOTIFY_JSON_BYTES,
  MAX_CHAT_JSON_BYTES,
  MAX_HEALTH_JSON_BYTES,
  MAX_NOTIFY_TEXT_CHARS,
  MAX_CHAT_TEXT_CHARS,
  MAX_CONFIRM_SUMMARY_CHARS,
  MAX_HEALTH_ROWS,
  decodeTurnAudioFrame,
  encodeTurnAudioFrame,
  encodeReplyAudioFrame,
  decodeAudioAck,
  decodeClientMetric,
  type ClientMetric,
  inspectTurnAudio,
  isProtocolId,
  isStreamPcmFrame,
  decodeStreamPcmFrame,
  admitStreamPcmChunk,
} from "./protocol";

interface LiveCapture {
  turnId: string;
  order: number;
  nextSequence: number;
  sampleRate: number;
  bytes: number;
  startedAt: number;
  firstPartialMs?: number;
  lastCaptionAt: number;
  latestPartial: string;
  session: LivePcmSession | null;
  failed: boolean;
  failure?: Error;
  abort: AbortController;
  finalizing: boolean;
  /** PCM retained while the preceding ended stream owns the live seat. */
  pendingPcm: Uint8Array[];
  waitingForSeat: Promise<void> | null;
}

// A waiting seat retains copies of incoming frames. Byte admission already caps
// them at 4 MiB; this also caps object overhead from tiny hostile frames.
const MAX_PENDING_PCM_FRAMES = 16_384;
const MAX_WAITING_LIVE_FINALS = 4;

/** A validated WAV can wait for an STT seat or an interruption verdict before
 * it owns the foreground. Only its own speech-end marker may arrive early. */
interface WaitingUpload {
  order: number;
  cancelled: boolean;
  speechEnd?: ClientMetric;
  bargeSttMs?: number;
}

interface TurnState {
  turnId: string;
  lease: TurnLease;
  aborted: boolean;
  controller: AbortController;
  signal: AbortSignal;
  nextSequence: number;
  delivered: Map<number, string>;
  played: string[];
  pacing: AudioPlaybackGate;
  latency?: LatencyRecordOwner;
  nextAudioKind?: "reply" | "filler";
  doneRequested?: boolean;
  outputDone?: boolean;
  handlerSettled?: boolean;
  streamSession?: LivePcmSession;
  deferredClientAbort?: boolean;
}

interface PendingTurn {
  turnId: string;
  input: ArrayBuffer | string;
  lease: TurnLease;
  latency?: LatencyRecordOwner;
  setSink: (sink: WebReplySink) => void;
  streamFinal?: Promise<string>;
  streamSession?: LivePcmSession;
}

interface SpecState {
  /** null is the protocol-v1 compatibility path, whose probe had no turn id. */
  turnId: string | null;
  turn: SpeculativeTurn;
}

/** Per-connection state for a streaming voice WebSocket. */
interface WsData {
  incomplete?: IncompleteTurnFilter;
  pendingClientSlot: boolean;
  callClient: boolean;
  sessionId: string;
  protocol: 1 | 2;
  /** The page says this connection continues a conversation rather than starting one. */
  resume: boolean;
  departed: boolean;
  departureCloseTimer: ReturnType<typeof setTimeout> | null;
  busy: boolean;               // a turn is being processed right now
  // Latest input waiting to be processed (barge-in wins): a captured
  // utterance WAV, or a typed message ({type:"text"} control frame).
  pending: PendingTurn | null;
  current: TurnState | null;
  lastCompleted: TurnState | null;
  /** Unfinalized v2 records survive replacement turns and post-done playback. */
  latencyTurns: Map<string, LatencyRecordOwner>;
  waitingUploads: Map<string, WaitingUpload>;
  lastAdmittedOrder: number;
  /** Recently accepted final turn ids, bounded to reject replay/duplicates. */
  recentTurnIds: string[];
  /** Latest v2 probe; invalidated when its final WAV arrives or a newer probe wins. */
  latestProbeTurnId: string | null;
  /** false = test-harness socket (?record=0); turns are not persisted to history. */
  record: boolean;
  /** In-flight speculative turn from the last confident "complete" probe (see speculative.ts). */
  spec: SpecState | null;
  liveCapture: LiveCapture | null;
  /** Ended uploads retain ownership until their final settles or transport closes. */
  finalizingSessions: Set<LivePcmSession>;
}

export interface WebVoiceServerOptions {
  /** One unfinished voice turn per socket, never shared between clients. */
  createIncompleteFilter?: () => IncompleteTurnFilter;
  /** Injectable server factory for transport tests without binding a port. */
  serve?: typeof Bun.serve;
  /** Shared single-operator owner supplied by the daemon. */
  coordinator?: TurnCoordinator;
  /** Bind address. Default "0.0.0.0" so a headless box is reachable from a LAN browser. */
  host?: string;
  port: number;
  /** Shared secret required on every request (Authorization: Bearer, or ?token=). */
  token: string;
  /** TLS material for HTTPS; null serves plain HTTP (browser mic then works only from localhost). */
  tls?: TlsMaterial | null;
  /** Process one captured utterance (WAV) into a spoken reply (Phase 1 POST path). */
  onTurn: (wav: ArrayBuffer, options?: { signal?: AbortSignal; trackBackground?: (task: Promise<void>) => boolean }) => Promise<WebTurnResult>;
  /** Stream a captured utterance's reply over the WebSocket (Phase 2). Optional. */
  onStreamTurn?: (wav: ArrayBuffer, sink: WebReplySink, opts?: { incomplete?: IncompleteTurnFilter; record?: boolean; spec?: SpeculativeTurn | null; streamFinal?: Promise<string>; signal?: AbortSignal; trackBackground?: (task: Promise<void>) => boolean; timingMark?: (name: string, offsetMs: number) => void }) => Promise<void>;
  /** Transcribe tentative interruptions without acquiring/replacing a brain turn. */
  onBargeTranscribe?: (wav: ArrayBuffer, signal: AbortSignal) => Promise<string>;
  falseInterruptionMs?: number;
  /** Treat a backchannel ("mm-hmm", "yeah") over a reply as a false interruption so it resumes (default true). */
  ignoreBackchannels?: boolean;
  /** Resolve the current wrapped STT provider's live capability for each capture. */
  resolveSttStream?: () => ((options: { signal: AbortSignal; sampleRate: number; onPartial: (text: string, at: number) => void }) => LivePcmSession) | undefined;
  /** Stream a TYPED message's reply (same pipeline, no STT). Optional. */
  onTextTurn?: (text: string, sink: WebReplySink, opts?: { record?: boolean; signal?: AbortSignal; trackBackground?: (task: Promise<void>) => boolean; timingMark?: (name: string, offsetMs: number) => void }) => Promise<void>;
  /** Optional private latency record store; omitted in standalone/test servers. */
  latencyStore?: Pick<LatencyStore, "read" | "appendLazy">;
  /**
   * Render notification text to speech (proactive voice-back). When set, POST
   * /api/notify {text} renders the clip and pushes {type:"notify", text,
   * audioBase64} to every connected voice client — Cicero speaks up unprompted
   * ("PR #142 is up") instead of only answering. Optional.
   */
  /**
   * This voice conversation is over — the LAST voice socket closed, or the
   * server is shutting down. Every browser shares one brain and active lane, so
   * this fires once for the shared conversation, not once per socket. The
   * daemon uses it to tell the brain to drop work it was holding for the
   * conversation, which the turn's abort reason cannot convey: the page sends
   * `abort` and then closes, and the first abort fixes the reason, so the close
   * is invisible to anything reading it. A definitive ending means a new
   * conversation has arrived and the old work must be dropped even while its
   * earlier job is still draining. Fire-and-forget.
   */
  onConversationEnded?: (ending?: { definitive?: boolean }) => void;
  /**
   * How long to wait, after the last voice socket goes away, before deciding
   * the conversation is over. The PWA reconnects automatically (1s → 2s → 5s
   * backoff) whenever the operator has not stopped it, so treating every drop
   * as an ending discarded work across an ordinary network blip. An explicit
   * goodbye skips this wait entirely. Default 30s; tests inject something small.
   */
  conversationEndGraceMs?: number;
  /**
   * Toggle native dictation on the daemon. Separate from onNotify because it
   * neither renders nor fans out — it starts or ends a local capture.
   */
  onDictate?: () => Promise<{ state: string }>;
  onNotify?: (text: string, voice?: string, opts?: { urgent?: boolean; telegramMirror?: boolean; signal?: AbortSignal; skipRender?: boolean }) => Promise<ArrayBuffer | null>;
  /**
   * Render a notification clip with no fan-out — the lazy half of onNotify.
   * When nobody is connected, dispatchNotify asks onNotify to skip synthesis
   * (skipRender) and parks the TEXT; this hook renders at flush time, when a
   * client actually shows up to hear it. A notification that only ever gets
   * parked and expires must not cost a synthesis. Optional: without it,
   * onNotify always renders and the park stores audio, as before.
   */
  onNotifyRender?: (text: string, voice?: string, opts?: { signal?: AbortSignal }) => Promise<ArrayBuffer>;
  /**
   * A notification actually went out (broadcast to clients, or parked for the
   * next one — not deferred by quiet hours). The daemon uses this to hand the
   * text to the brain as one-shot turn context, so a follow-up that names no
   * topic ("call me", "what should we do about that?") lands on the right
   * subject. Fire-and-forget: a throw here must not fail the delivery.
   */
  onNotified?: (text: string, outcome: { delivered: number; parked: boolean }) => void | Promise<void>;
  /**
   * Render text to WAV with NO side effects (no broadcast, no Telegram, no
   * parking) — backs POST /api/say for callers that carry their own audio
   * channel. Deliberately separate from onNotify, which may fan out.
   */
  onSay?: (text: string, options?: { signal?: AbortSignal }) => Promise<ArrayBuffer>;
  /** Directory holding the speech-gate assets (Silero VAD + ort wasm); the
   * /vad/<name> routes 404 until ensureVadAssets has populated it. */
  vadDir?: string;
  /**
   * Plain text chat turn: full brain reply as text — no TTS, no TLDR gate, no
   * fillers. Backs POST /api/chat for text surfaces (the Telegram sidecar).
   */
  onChat?: (text: string, options?: { signal?: AbortSignal }) => Promise<string>;
  /**
   * Recent conversation turns to replay into a freshly connected client
   * ({type:"history", items}) so a page refresh doesn't wipe the chat log. Optional.
   */
  onHistory?: (options?: { signal?: AbortSignal }) => Promise<Array<{ t: number; user: string; reply: string }>>;
  /**
   * The brain-owned confirmation gate. The server reads this capability for
   * late joins and routes exact nonce decisions back through it; it never
   * retains a parallel pending-confirmation store.
   */
  confirmations?: Pick<Brain, "hasPendingConfirmation" | "pendingConfirmations" | "resolvePendingConfirmation">;
  /**
   * Health-record ingest (the phone bridge's door): rows are appended to
   * the health record. Returns how many were logged. Absent = 501.
   */
  onHealth?: (rows: Array<{ metric: string; value?: number; unit?: string; note?: string }>, options?: { signal?: AbortSignal }) => Promise<number>;
  /**
   * Semantic end-of-turn check for a mid-pause probe (see probe.ts). Returns
   * the model's verdict, or null when no detector is running — the client then
   * falls back to its plain silence hangover. When set, connected clients are
   * told {type:"probe_on"} so they start probing at all.
   */
  onTurnProbe?: (samples: Float32Array, sampleRate: number, options?: { signal?: AbortSignal }) => Promise<{ complete: boolean; probability: number } | null>;
  /**
   * Speculative turn factory (see speculative.ts): called after a confident
   * "complete" probe verdict with the probe's tail audio and the client's
   * reported utterance duration. Returns the in-flight speculation (handed to
   * onStreamTurn with the final WAV) or null when it declines. Optional.
   */
  onSpeculate?: Speculator;
  /**
   * Readiness of the complete daemon behind this transport. `/health` remains
   * process liveness; `/ready` returns 503 until this callback says it can take
   * turns. Omitted means the standalone server is ready once it is listening.
   */
  readiness?: (options?: { signal?: AbortSignal }) => boolean | { ready: boolean; reason?: string } | Promise<boolean | { ready: boolean; reason?: string }>;
  /** Test/embedder override for bounded active-job drain during stop. */
  shutdownDrainTimeoutMs?: number;
}

export interface WebVoiceHandle {
  scheme: "http" | "https";
  port: number;
  /** Connected voice clients right now (for status/logging). */
  clientCount: () => number;
  /**
   * Foreground web request or turn jobs currently holding an admission lease.
   * This excludes speculative and detached background work.
   */
  activeJobCount: () => number;
  /**
   * A voice conversation is still in progress — either a socket is attached, or
   * the last one dropped recently enough that the page is expected back.
   */
  conversationLive: () => boolean;
  /**
   * Speak a notification through the same path as POST /api/notify (render,
   * broadcast, park when nobody's connected) — for in-process callers like the
   * kanban watcher. Resolves null when unavailable, saturated, or quiescing.
   */
  notify: (text: string, voice?: string, opts?: { urgent?: boolean; telegramMirror?: boolean; textOnly?: boolean; parkForCall?: boolean; signal?: AbortSignal }) => Promise<{ delivered: number; parked: boolean; deferred?: boolean } | null>;
  /** Broadcast a newly pending brain-owned confirmation to live clients. */
  confirmPending: (summary: string, nonce: string) => number;
  /** Reconcile connected browser handshakes after a provider cutover. */
  refreshStreamingCapability: () => void;
  /** Quiesce ingress, cancel owned work, close sockets, and drain handlers. */
  stop: () => Promise<void>;
}

function sendJson(ws: import("bun").ServerWebSocket<WsData>, value: unknown): boolean {
  const json = JSON.stringify(value);
  const audioNotify = typeof value === "object" && value !== null
    && (value as { type?: unknown; audioBase64?: unknown }).type === "notify"
    && typeof (value as { audioBase64?: unknown }).audioBase64 === "string"
    && (value as { audioBase64: string }).audioBase64.length > 0;
  const limit = audioNotify ? MAX_OUTBOUND_AUDIO_BUFFER_BYTES - CONTROL_FRAME_RESERVE_BYTES : MAX_OUTBOUND_AUDIO_BUFFER_BYTES;
  try {
    if (ws.getBufferedAmount() + Buffer.byteLength(json) <= limit
      && ws.send(json) !== 0 && ws.getBufferedAmount() <= limit) return true;
  } catch { /* closing below for controls */ }
  if (!audioNotify) {
    // A terminal/control frame must never disappear while the page waits for it.
    try { ws.close(1011, "Outbound control delivery failed"); } catch { /* already closed */ }
  }
  return false;
}

function withSession(ws: import("bun").ServerWebSocket<WsData>, value: Record<string, unknown>): Record<string, unknown> {
  return ws.data.protocol === 2
    ? { ...value, sessionId: ws.data.sessionId, turnId: null }
    : value;
}

function withTurn(ws: import("bun").ServerWebSocket<WsData>, turnId: string, value: Record<string, unknown>): Record<string, unknown> {
  return ws.data.protocol === 2
    ? { ...value, sessionId: ws.data.sessionId, turnId }
    : value;
}

/** One transition per socket; a fresh non-streaming handshake stays quiet. */
export function streamCapabilityEvent(previous: boolean, available: boolean): "stream_on" | "stream_off" | null {
  return previous === available ? null : available ? "stream_on" : "stream_off";
}

function protocolError(ws: import("bun").ServerWebSocket<WsData>, message: string, turnId?: string): void {
  sendJson(ws, turnId
    ? withTurn(ws, turnId, { type: "error", message })
    : withSession(ws, { type: "error", message }));
}

/** A {@link WebReplySink} scoped to exactly one connection and one turn. */
export function makeSink(ws: import("bun").ServerWebSocket<WsData>, turn: TurnState): WebReplySink {
  const live = () => ws.data.current === turn && !turn.aborted && !turn.signal.aborted;
  const sendTurnJson = (o: Record<string, unknown>) => { if (live()) sendJson(ws, withTurn(ws, turn.turnId, o)); };
  let pendingAudio: Promise<void> | null = null;
  let pendingCalls = 0;
  const trackPending = (work: Promise<void>): Promise<void> => {
    pendingCalls++;
    const tracked = work.finally(() => {
      pendingCalls--;
      if (pendingAudio === tracked) pendingAudio = null;
    });
    pendingAudio = tracked;
    return tracked;
  };
  const deliver = (audio: ArrayBuffer, durationMs: number, text: string, kind: "reply" | "filler"): void => {
    if (!live()) return;
    const sequence = ++turn.nextSequence;
    const frame = ws.data.protocol === 2
      ? encodeReplyAudioFrame(ws.data.sessionId, turn.turnId, sequence, audio)
      : audio;
    sendAudioBounded(ws, frame);
    if (ws.data.protocol === 2) {
      turn.latency?.delivered(sequence, kind);
      turn.delivered.set(sequence, text.slice(0, 16_384));
      turn.pacing.track(sequence, durationMs);
    }
  };
  const sendSnapshot = (audio: ArrayBuffer, durationMs: number, text: string, kind: "reply" | "filler"): void | Promise<void> => {
    if (!live()) return;
    if (ws.data.protocol === 2 && !turn.pacing.canSend(durationMs)) {
      return turn.pacing.waitForCapacity(durationMs, turn.signal).then(() => deliver(audio, durationMs, text, kind));
    }
    deliver(audio, durationMs, text, kind);
  };
  const sendAudio = (buf: ArrayBuffer, text: string): void | Promise<void> => {
    if (!live()) return;
    const kind = turn.nextAudioKind ?? "reply";
    turn.nextAudioKind = undefined;
    // Admission and its error frame remain synchronous for existing callers.
    let snapshot: ReturnType<typeof snapshotSynthesizedWav>;
    try {
      snapshot = snapshotSynthesizedWav(buf, {
        maxBytes: MAX_TURN_AUDIO_BYTES,
        allowEmpty: true,
      });
    } catch (error: unknown) {
      const detail = error instanceof Error ? error.message : String(error);
      sendTurnJson({ type: "error", message: `invalid synthesized audio: ${detail}` });
      return;
    }
    const { audio, metadata } = snapshot;
    if (audio.byteLength === 0) return;
    const durationMs = metadata!.durationMs;
    if (pendingAudio) {
      if (pendingCalls >= 2) throw new Error("too many pending web voice audio clips");
      return trackPending(pendingAudio.then(() => sendSnapshot(audio, durationMs, text, kind)));
    }
    const result = sendSnapshot(audio, durationMs, text, kind);
    if (result) return trackPending(result);
  };
  return {
    transcript: (t) => sendTurnJson({ type: "transcript", text: t }),
    sentence: (t) => sendTurnJson({ type: "sentence", text: t }),
    audio: (buf, text = "") => sendAudio(buf, text),
    control: (m) => sendTurnJson(m),
    done: () => {
      turn.doneRequested = true;
      const completeOutput = () => { turn.outputDone = true; if (turn.handlerSettled) turn.latency?.serverSettled(); };
      if (pendingAudio) void pendingAudio.then(
        () => { sendTurnJson({ type: "done" }); completeOutput(); },
        (error: unknown) => { sendTurnJson({ type: "error", message: error instanceof Error ? error.message : String(error) }); completeOutput(); },
      );
      else { sendTurnJson({ type: "done" }); completeOutput(); }
    },
    error: (m) => { sendTurnJson({ type: "error", message: m }); turn.outputDone = true; if (turn.handlerSettled) turn.latency?.serverSettled(); },
    aborted: () => !live(),
    playedText: () => ws.data.protocol === 2 ? turn.played.slice() : null,
  };
}

export const MAX_OUTBOUND_AUDIO_BUFFER_BYTES = 8 * 1024 * 1024;
export const CONTROL_FRAME_RESERVE_BYTES = 64 * 1024;
export function sendAudioBounded(socket: Pick<import("bun").ServerWebSocket, "send" | "getBufferedAmount">, frame: ArrayBuffer): void {
  const audioLimit = MAX_OUTBOUND_AUDIO_BUFFER_BYTES - CONTROL_FRAME_RESERVE_BYTES;
  if (frame.byteLength > audioLimit
    || socket.getBufferedAmount() + frame.byteLength > audioLimit) {
    throw new Error("web voice audio backpressure limit exceeded");
  }
  const status = socket.send(frame);
  if (status === 0 || socket.getBufferedAmount() > audioLimit) {
    throw new Error("web voice audio delivery failed");
  }
}

function abortTurn(turn: TurnState | null, reason: string): void {
  if (!turn) return;
  turn.latency?.abort();
  turn.aborted = true;
  turn.lease.abort(new Error(reason));
  if (!turn.controller.signal.aborted) turn.controller.abort(new Error(reason));
}

const BODY_READ_TIMEOUT_MS = 5_000;
/** Long enough to cover the page's 1s → 2s → 5s reconnect backoff several times over. */
const DEFAULT_CONVERSATION_END_GRACE_MS = 30_000;
const DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS = 95_000;
const GOODBYE_CLOSE_TIMEOUT_MS = 1_000;
const MAX_BACKGROUND_WEB_JOBS = MAX_CONCURRENT_WEB_JOBS;
const MAX_VOICE_NAME_CHARS = 128;
const MAX_HEALTH_METRIC_CHARS = 128;
const MAX_HEALTH_UNIT_CHARS = 64;
const MAX_HEALTH_NOTE_CHARS = 4_096;

const PAGE_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; media-src 'self' blob:; connect-src 'self' ws: wss:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
} as const;

async function withinShutdownDeadline<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`web-voice active jobs did not drain within ${timeoutMs}ms`)),
          timeoutMs,
        );
      }),
    ]);
  } catch (error) {
    if (error instanceof Error) throw error;
    throw new Error("web-voice shutdown drain failed", { cause: error });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function jsonReadError(err: unknown, shuttingDown: boolean): Response {
  // The body reader is deliberately cancelled at these boundaries. Closing
  // the HTTP/1.1 connection keeps unread chunk bytes from contaminating a
  // keep-alive request on runtimes that do not fully drain a cancelled body.
  if (err instanceof RequestBodyTooLargeError) {
    return Response.json({ error: "JSON body too large" }, { status: 413, headers: { Connection: "close" } });
  }
  if (err instanceof RequestBodyTimeoutError) {
    return Response.json({ error: "request body timed out" }, { status: 408, headers: { Connection: "close" } });
  }
  if (err instanceof RequestBodyAbortedError) {
    return shuttingDown
      ? Response.json({ error: "server shutting down" }, { status: 503, headers: { Connection: "close", "Retry-After": "1" } })
      : Response.json({ error: "request aborted" }, { status: 499, headers: { Connection: "close" } });
  }
  return Response.json({ error: "invalid JSON body" }, { status: 400 });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requestedId(req: Request, url: URL, header: string, query: string): string | null | undefined {
  const value = req.headers.get(header) ?? url.searchParams.get(query);
  if (value === null) return undefined;
  return isProtocolId(value) ? value : null;
}

/**
 * The browser audio client server: serves the voice page and accepts captured
 * utterances at POST /api/turn, returning the spoken reply. Separate from the
 * loopback-only monitor dashboard — this one binds the LAN and gates on a token,
 * because a headless box is driven from another machine's browser.
 */
export function startWebVoiceServer(opts: WebVoiceServerOptions): WebVoiceHandle | null {
  const coordinator = opts.coordinator ?? new TurnCoordinator();
  const { host = "0.0.0.0", port, token, tls, onTurn, onStreamTurn, onTextTurn, onNotify, onNotifyRender, onNotified, onDictate, onSay, onChat, onHistory, onHealth, onTurnProbe, onSpeculate, resolveSttStream, readiness, confirmations, latencyStore } = opts;
  const scheme: "http" | "https" = tls ? "https" : "http";
  const configuredDrainTimeout = opts.shutdownDrainTimeoutMs;
  const shutdownDrainTimeoutMs = typeof configuredDrainTimeout === "number" && Number.isFinite(configuredDrainTimeout) && configuredDrainTimeout >= 1
    ? Math.floor(configuredDrainTimeout)
    : DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS;
  const shutdownController = new AbortController();
  let accepting = true;
  let stopPromise: Promise<void> | null = null;
  // Attached voice clients — notify broadcasts go to every one still in the conversation.
  const clients = new Set<import("bun").ServerWebSocket<WsData>>();
  // Transport ownership outlives conversation attachment for the brief span
  // between a goodbye frame and that socket's eventual close callback.
  const sockets = new Set<import("bun").ServerWebSocket<WsData>>();
  /** The audio.cpp live seat is shared across browser sockets. */
  const finalizingStreams = new Set<LivePcmSession>();
  /** Includes ended captures still waiting to open after an earlier final. */
  const endedCaptureFinals = new Set<Promise<string>>();
  let nextCaptureOrder = 0;
  const streamAvailability = new WeakMap<import("bun").ServerWebSocket<WsData>, boolean>();
  const refreshSocketStream = (ws: import("bun").ServerWebSocket<WsData>): void => {
    if (ws.data.protocol !== 2) return;
    const available = typeof resolveSttStream?.() === "function";
    const previous = streamAvailability.get(ws) ?? false;
    const event = streamCapabilityEvent(previous, available);
    if (event) sendJson(ws, withSession(ws, { type: event }));
    streamAvailability.set(ws, available);
  };
  const refreshStreamingCapability = (): void => {
    for (const ws of clients) refreshSocketStream(ws);
  };

  /*
   * Deciding the conversation is over.
   *
   * A dropped socket and a deliberate Stop look identical at this end, and they
   * mean opposite things to a brain holding deferred work: the PWA reconnects
   * by itself after an unplanned close, so ending the conversation on every
   * disconnect threw that work away across an ordinary network blip. The page
   * says goodbye when the operator stops; anything else gets a grace period
   * that a reconnecting client cancels just by arriving.
   *
   * The timer is owned here: replaced when another wait starts, cleared when
   * the ending fires, and cleared on shutdown, so it can never outlive the
   * server.
   */
  const conversationEndGraceMs = Number.isFinite(opts.conversationEndGraceMs)
    && (opts.conversationEndGraceMs ?? -1) >= 0
    ? Math.floor(opts.conversationEndGraceMs!)
    : DEFAULT_CONVERSATION_END_GRACE_MS;
  let conversationEndTimer: ReturnType<typeof setTimeout> | null = null;

  const cancelConversationEnd = (): void => {
    if (conversationEndTimer === null) return;
    clearTimeout(conversationEndTimer);
    conversationEndTimer = null;
  };

  // An ending reported while a foreground job is running is one the daemon
  // will decline to act on, because that job is itself a live surface. Nothing
  // would deliver it again once the job finished, so it is remembered and
  // re-reported at the release instead.
  let endReportedDuringJob = false;
  const endConversationNow = (definitive = false): void => {
    cancelConversationEnd();
    if (definitive) {
      endReportedDuringJob = false;
    } else if (activeJobs > 0) {
      endReportedDuringJob = true;
    }
    try {
      opts.onConversationEnded?.(definitive ? { definitive: true } : undefined);
    } catch { /* fire-and-forget */ }
  };

  const scheduleConversationEnd = (): void => {
    cancelConversationEnd();
    // Shutdown already ended the conversation before closing its sockets, and
    // each of those closes lands here. Re-arming would leave a timer running
    // past the server's own teardown and report a second ending nobody is
    // there for.
    if (!accepting) return;
    if (conversationEndGraceMs === 0) { endConversationNow(); return; }
    conversationEndTimer = setTimeout(() => {
      conversationEndTimer = null;
      // Re-checked rather than cancelled on connect: this is the single place
      // that decides, so a client that arrived during the wait (a reconnect) or
      // arrived and left again is handled by the same question either way.
      if (clients.size === 0) endConversationNow();
    }, conversationEndGraceMs);
    conversationEndTimer.unref?.();
  };
  const debugConfirmation = (reason: string, nonce?: string, approved?: boolean): void => {
    // The project logger intentionally has no debug level. Keep rejected
    // controls out of the operator event stream while retaining a debug trace.
    console.debug(
      `web-voice confirmation ${reason}`
      + (nonce ? ` nonce=${nonce}` : "")
      + (approved === undefined ? "" : ` approved=${approved}`),
    );
  };
  const boundedConfirmation = (nonce: string, summary: string): { type: "confirm_request"; nonce: string; summary: string } | null => {
    if (!isConfirmationNonce(nonce) || typeof summary !== "string") return null;
    return { type: "confirm_request", nonce, summary: summary.slice(0, MAX_CONFIRM_SUMMARY_CHARS) };
  };
  const pendingConfirmation = (nonce: string): { nonce: string; summary: string } | null => {
    if (!confirmations?.pendingConfirmations || !isConfirmationNonce(nonce)) return null;
    try {
      const matches = confirmations.pendingConfirmations().filter((item) => item.nonce === nonce);
      return matches.length === 1 ? matches[0]! : null;
    } catch {
      debugConfirmation("pending lookup failed", nonce);
      return null;
    }
  };
  const confirmPending = (summary: string, nonce: string): number => {
    if (!accepting) return 0;
    const pending = pendingConfirmation(nonce);
    if (!pending) return 0;
    // The callback and capability normally carry the same title. If they ever
    // diverge, prefer the current brain snapshot over potentially stale text.
    const request = boundedConfirmation(nonce, summary === pending.summary ? summary : pending.summary);
    if (!request) return 0;
    let delivered = 0;
    for (const ws of clients) {
      if (sendJson(ws, withSession(ws, request))) delivered += 1;
    }
    return delivered;
  };
  const sendPendingConfirmations = (ws: import("bun").ServerWebSocket<WsData>): void => {
    if (!confirmations?.pendingConfirmations) return;
    let pending: readonly { nonce: string; summary: string }[];
    try {
      pending = confirmations.pendingConfirmations();
    } catch {
      debugConfirmation("late-join lookup failed");
      return;
    }
    for (const item of pending) {
      // Re-read at the point of send: pendingConfirmations() also expires ACP
      // gates, so a stale item from the first snapshot is skipped.
      const current = pendingConfirmation(item.nonce);
      if (!current) continue;
      const request = boundedConfirmation(current.nonce, current.summary);
      if (request) sendJson(ws, withSession(ws, request));
    }
  };
  const broadcastConfirmationResolved = (nonce: string): void => {
    for (const client of clients) sendJson(client, withSession(client, { type: "confirm_resolved", nonce }));
  };
  const liveSpecs = new Set<SpeculativeTurn>();
  const specAbortTasks = new Map<SpeculativeTurn, Promise<void>>();
  const uncertainSpecs = new Set<SpeculativeTurn>();
  const seenSpecs = new WeakSet<SpeculativeTurn>();
  const trackSpec = (spec: SpeculativeTurn): SpeculativeTurn => {
    if (seenSpecs.has(spec)) {
      throw new Error("speculator returned a speculative turn that was already owned");
    }
    seenSpecs.add(spec);
    liveSpecs.add(spec);
    if (spec.closed) {
      void spec.closed.then(
        () => {
          if (!specAbortTasks.has(spec)) {
            liveSpecs.delete(spec);
            uncertainSpecs.delete(spec);
            resolveIfDrained();
          }
        },
        (error: unknown) => {
          // A failed autonomous cleanup remains charged and is retried by
          // stop(), just like an explicitly failed abortSpec() call.
          liveSpecs.add(spec);
          uncertainSpecs.add(spec);
          resolveIfDrained();
          log("warn", `speculative lifecycle cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
        },
      );
    }
    return spec;
  };
  const releaseSpec = async (spec: SpeculativeTurn | null): Promise<void> => {
    if (!spec) return;
    try {
      // A successful consumer can still leave provider work that was not part
      // of its token stream (for example the probe-tail tone classifier on a
      // local fast path). `abort()` is the SpeculativeTurn cleanup barrier for
      // both adopted and rejected turns; never infer cleanup from handler return.
      await abortSpec(spec);
    } catch (error: unknown) {
      // abortSpec deliberately retains uncertain ownership for stop() retry.
      log("warn", `completed speculative turn cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const abortSpec = (spec: SpeculativeTurn): Promise<void> => {
    const existing = specAbortTasks.get(spec);
    if (existing) return existing;
    let task: Promise<void>;
    try {
      task = Promise.resolve(spec.abort());
    } catch (error) {
      task = Promise.reject(error);
    }
    liveSpecs.add(spec);
    specAbortTasks.set(spec, task);
    void task.then(
      () => {
        liveSpecs.delete(spec);
        specAbortTasks.delete(spec);
        uncertainSpecs.delete(spec);
        resolveIfDrained();
      },
      () => {
        // Unknown abort outcome: retain ownership so stop() can retry rather
        // than silently forgetting potentially live speculative work.
        specAbortTasks.delete(spec);
        uncertainSpecs.add(spec);
        resolveIfDrained();
      },
    );
    return task;
  };
  const serverOwnedSpec = (spec: SpeculativeTurn): SpeculativeTurn => ({
    claim: () => spec.claim(),
    adopt: () => spec.adopt?.() ?? true,
    attachNotices: (listener) => spec.attachNotices?.(listener),
    coverageOk: (finalMs) => spec.coverageOk(finalMs),
    transcript: () => spec.transcript(),
    tokens: () => spec.tokens(),
    abort: () => abortSpec(spec),
  });
  let pendingClients = 0;
  let activeJobs = 0;
  let activeSocketCallbacks = 0;
  const backgroundTasks = new Set<Promise<void>>();
  const latencyWrites = new Set<Promise<void>>();
  let resolveDrain: (() => void) | null = null;
  let drainPromise: Promise<void> | null = null;
  const ownedWorkCount = (): number => activeJobs + backgroundTasks.size + liveSpecs.size;
  const isDrained = (): boolean =>
    activeJobs === 0 &&
    activeSocketCallbacks === 0 &&
    backgroundTasks.size === 0 &&
    latencyWrites.size === 0 &&
    liveSpecs.size === 0;
  const resolveIfDrained = (): void => {
    if (!isDrained() || !resolveDrain) return;
    const resolve = resolveDrain;
    resolveDrain = null;
    drainPromise = null;
    resolve();
  };
  const waitForDrain = (): Promise<void> => {
    if (isDrained()) return Promise.resolve();
    if (!drainPromise) {
      drainPromise = new Promise<void>((resolve) => { resolveDrain = resolve; });
    }
    return drainPromise;
  };
  const acquireJob = (transferredSpecSlots = 0): boolean => {
    const charged = Math.max(0, ownedWorkCount() - transferredSpecSlots);
    if (!accepting || charged >= MAX_CONCURRENT_WEB_JOBS) return false;
    activeJobs += 1;
    return true;
  };
  const releaseJob = (): void => {
    activeJobs = Math.max(0, activeJobs - 1);
    // Re-report only an ending that actually arrived while a job held the
    // daemon back. Firing on every release would end conversations that never
    // ended, and on a box driven entirely through the HTTP API that would drop
    // a transfer parked by the turn that just finished. The latch is consumed
    // before the fire-and-forget hook so this release path cannot report it
    // twice even if the hook fails.
    if (
      activeJobs === 0 &&
      endReportedDuringJob &&
      clients.size === 0 &&
      conversationEndTimer === null
    ) {
      endReportedDuringJob = false;
      endConversationNow();
    }
    resolveIfDrained();
  };
  const releaseSocketCallback = (): void => {
    activeSocketCallbacks = Math.max(0, activeSocketCallbacks - 1);
    resolveIfDrained();
  };
  const trackBackground = (task: Promise<void>): boolean => {
    // Once quiescence begins, the active foreground lease must retain any late
    // continuation itself. Otherwise stop() could observe an empty set and
    // return just before a handler registers new work behind its back.
    if (!accepting || backgroundTasks.size >= MAX_BACKGROUND_WEB_JOBS) return false;
    backgroundTasks.add(task);
    void task.then(
      () => { backgroundTasks.delete(task); resolveIfDrained(); },
      (error: unknown) => {
        backgroundTasks.delete(task);
        resolveIfDrained();
        log("error", `web-voice background task failed: ${error instanceof Error ? error.message : String(error)}`);
      },
    );
    return true;
  };
  let nextBackgroundId = 0;
  const ownBackground = (
    task: Promise<void>, sessionId: string, turnId: string, source: "web" | "text",
  ): boolean => {
    if (!trackBackground(task)) return false;
    const lease = coordinator.start({
      sessionId, turnId: `${turnId}:background:${++nextBackgroundId}`,
      source, text: "background turn work", lane: "background",
      signal: shutdownController.signal,
    });
    void task.then(() => lease.settle(), () => lease.fail("background turn failed"));
    return true;
  };
  const unavailableMessage = (): string => accepting ? "server busy; retry later" : "server shutting down";
  const unavailableResponse = (): Response => accepting
    ? Response.json({ error: "server busy; retry later" }, { status: 429, headers: { "Retry-After": "1" } })
    : Response.json({ error: "server shutting down" }, { status: 503, headers: { Connection: "close", "Retry-After": "1" } });
  const requestSignal = (req: Request): AbortSignal =>
    AbortSignal.any([shutdownController.signal, req.signal]);
  const requestAbortedResponse = (signal: AbortSignal): Response =>
    shutdownController.signal.aborted
      ? Response.json({ error: "server shutting down" }, { status: 503, headers: { Connection: "close", "Retry-After": "1" } })
      : Response.json({ error: "request aborted" }, { status: 499, headers: { Connection: "close" } });
  const withRequestLease = async (
    req: Request,
    action: (signal: AbortSignal) => Promise<Response>,
    busyResponse: () => Response = unavailableResponse,
  ): Promise<Response> => {
    if (!acquireJob()) {
      const response = busyResponse();
      // The handler deliberately did not consume this request's upload.
      response.headers.set("Connection", "close");
      return response;
    }
    const signal = requestSignal(req);
    try {
      return await action(signal);
    } catch (error) {
      if (error instanceof Error) throw error;
      throw new Error("web request handler failed", { cause: error });
    } finally {
      releaseJob();
    }
  };
  // Notifications that arrived with no client connected are parked for the
  // next connection. A P0 callback may reserve its clip for the call client,
  // even if a browser already heard the announcement. Bounded and time-limited.
  // audioBase64: null marks a lazily-parked item — the clip is synthesized at
  // flush time via onNotifyRender, so news nobody ever hears (parked clips die
  // of TTL more often than they get heard) never costs a GPU synthesis.
  const parked: Array<{ text: string; voice?: string; audioBase64: string | null; at: number; callOnly?: boolean }> = [];
  const PARK_MAX = 10;
  const PARK_TTL_MS = 4 * 60 * 60 * 1000;
  // Ordering note: a live notify dispatched while an old parked item is mid-
  // render can reach clients first. Arrival order across the park boundary was
  // never guaranteed (parked news already waited for a connect); each item's
  // own text carries its context.
  let flushingParked = false;
  let flushRequested = false;
  const drainParkedPass = async (): Promise<void> => {
    while (parked.length) {
      if (shutdownController.signal.aborted) return;
      if (clients.size === 0) return;
      const callConnected = [...clients].some((ws) => ws.data.callClient);
      const urgentCallIndex = callConnected ? parked.findIndex((item) => item.callOnly) : -1;
      const index = urgentCallIndex >= 0 ? urgentCallIndex : parked.findIndex((item) => !item.callOnly);
      if (index < 0) return;
      const [p] = parked.splice(index, 1);
      if (!p || Date.now() - p.at > PARK_TTL_MS) continue;
      let audioBase64 = p.audioBase64;
      if (audioBase64 === null) {
        if (!onNotifyRender) continue;
        try {
          const rendered = await onNotifyRender(p.text, p.voice, { signal: shutdownController.signal });
          const audio = snapshotSynthesizedWav(rendered, { maxBytes: MAX_TURN_AUDIO_BYTES, allowEmpty: true }).audio;
          audioBase64 = audio.byteLength > 0 ? Buffer.from(audio).toString("base64") : "";
        } catch (error) {
          // A transient TTS failure must not eat the news: put the item
          // back and let the next connect retry. TTL still bounds its life.
          parked.unshift(p);
          if (!shutdownController.signal.aborted) {
            log("warn", `parked notify render failed, retrying on next connect: ${error instanceof Error ? error.message : String(error)}`);
          }
          return;
        }
        if (shutdownController.signal.aborted) {
          // Shutdown raced the render: keep the item (with its clip) for
          // the next daemon lifetime rather than publishing into teardown.
          parked.unshift({ ...p, audioBase64 });
          return;
        }
      }
      // Deliver to the first live client; a socket that died between connect
      // and now must not eat the item — or strand it while others listen.
      let sent = false;
      for (const ws of clients) {
        if (p.callOnly && !ws.data.callClient) continue;
        try {
          if (sendJson(ws, withSession(ws, { type: "notify", text: p.text, audioBase64 }))) {
            sent = true;
            break;
          }
        } catch { /* try the next client */ }
      }
      if (!sent) {
        parked.unshift({ ...p, audioBase64 }); // keep the rendered clip
        return;
      }
    }
  };
  const flushParked = async (): Promise<void> => {
    if (flushingParked) {
      // A drain is active. Latch the new listener: the running pass may
      // re-park an item (render failure, dead socket) after this early
      // return, and without the latch that item would strand until yet
      // another connect. Each latched request grants at most one re-pass,
      // so a permanently failing render cannot hot-loop.
      flushRequested = true;
      return;
    }
    flushingParked = true;
    try {
      do {
        flushRequested = false;
        await drainParkedPass();
      } while (flushRequested && parked.length > 0 && clients.size > 0 && !shutdownController.signal.aborted);
    } finally {
      flushingParked = false;
    }
  };
  const startParkedFlush = (): void => {
    // An active drain needs no new task (and holds a background slot that
    // could read as a full cap) — latch the request so it re-passes.
    if (flushingParked) {
      flushRequested = true;
      return;
    }
    // Begin only when stop() can own the flush — an untracked render could
    // outlive shutdown. The admission check mirrors trackBackground's, so
    // registration below cannot fail; the microtask defer means no flush
    // code runs before ownership is registered. When declined (shutting
    // down or at the background cap) the items stay parked and the next
    // connect retries.
    if (!accepting || backgroundTasks.size >= MAX_BACKGROUND_WEB_JOBS) return;
    trackBackground(Promise.resolve().then(flushParked));
  };

  // Render a notification and deliver it: broadcast to every connected client,
  // or park it for the next one. Shared by POST /api/notify and handle.notify().
  const dispatchNotify = async (
    text: string,
    voice?: string,
    notifyOpts?: { urgent?: boolean; telegramMirror?: boolean; textOnly?: boolean; parkForCall?: boolean; signal?: AbortSignal },
  ): Promise<{ delivered: number; parked: boolean; deferred?: boolean } | null> => {
    if (!onNotify) return null;
    const signal = notifyOpts?.signal ?? shutdownController.signal;
    if (signal.aborted) return null;
    if (notifyOpts?.textOnly) {
      let delivered = 0;
      for (const ws of clients) {
        if (sendJson(ws, withSession(ws, { type: "notify", text, audioBase64: "" }))) delivered++;
      }
      if (delivered === 0) {
        parked.push({ text, voice, audioBase64: "", at: Date.now() });
        if (parked.length > PARK_MAX) parked.shift();
      }
      reportNotified(text, { delivered, parked: delivered === 0 });
      return { delivered, parked: delivered === 0 };
    }
    // With a lazy renderer wired and nobody connected, tell the daemon to skip
    // the synthesis: quiet hours and the Telegram mirror still apply, but the
    // clip is rendered only when a client shows up to hear it.
    const lazy = clients.size === 0 && typeof onNotifyRender === "function";
    // Full text goes down — the daemon strips URLs from the audio only, so
    // the Telegram mirror and the voice-page notice card keep the link.
    let providerAudio: ArrayBuffer | null;
    try {
      providerAudio = await onNotify(text, voice, {
        urgent: notifyOpts?.urgent,
        telegramMirror: notifyOpts?.telegramMirror,
        signal,
        skipRender: lazy,
      });
    } catch (error) {
      throw new Error(`notification render failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    if (signal.aborted) return null;
    // null = the daemon deferred it (quiet hours) — no broadcast, no parking.
    // `deferred` distinguishes this from an ordinary zero-delivery: the text is
    // queued for the morning briefing, NOT dropped and NOT parked. Callers that
    // report delivery to a human must be able to tell those apart.
    if (providerAudio === null) {
      log("info", `notify: "${text.substring(0, 60)}" deferred (quiet hours)`);
      return { delivered: 0, parked: false, deferred: true };
    }
    const audio = snapshotSynthesizedWav(providerAudio, {
      maxBytes: MAX_TURN_AUDIO_BYTES,
      allowEmpty: true,
    }).audio;
    let audioBase64 = audio.byteLength > 0 ? Buffer.from(audio).toString("base64") : "";
    if (lazy && audioBase64 === "" && clients.size > 0) {
      // Race: a client connected while the daemon was told to skip the render.
      // Render inline rather than hand them a silent notice card; on failure,
      // deliver text-only rather than fail a notification that's already
      // mirrored to Telegram.
      try {
        const rendered = await onNotifyRender!(text, voice, { signal });
        const a = snapshotSynthesizedWav(rendered, { maxBytes: MAX_TURN_AUDIO_BYTES, allowEmpty: true }).audio;
        audioBase64 = a.byteLength > 0 ? Buffer.from(a).toString("base64") : "";
      } catch (error) {
        // Cancellation is not a TTS failure — an aborted turn must not
        // publish, not even text-only.
        if (signal.aborted) return null;
        log("warn", `late notify render failed, delivering text-only: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (signal.aborted) return null;
    }
    let delivered = 0;
    for (const ws of clients) {
      if (sendJson(ws, withSession(ws, { type: "notify", text, audioBase64 }))) delivered++;
    }
    const callAlreadyListening = [...clients].some((ws) => ws.data.callClient);
    if (delivered === 0 || (notifyOpts?.parkForCall && !callAlreadyListening)) {
      // The daemon may render even when told it could skip (a Telegram voice
      // note needs the clip now) — an audio-bearing park keeps that work.
      parked.push({ text, voice, audioBase64: lazy && audioBase64 === "" ? null : audioBase64,
        at: Date.now(), ...(notifyOpts?.parkForCall ? { callOnly: true } : {}) });
      if (parked.length > PARK_MAX) parked.shift();
      log("info", `notify: "${text.substring(0, 60)}" — parked for the next client`);
      reportNotified(text, { delivered, parked: true });
      return { delivered, parked: true };
    }
    log("info", `notify: "${text.substring(0, 60)}" → ${delivered} client(s)`);
    reportNotified(text, { delivered, parked: false });
    return { delivered, parked: false };
  };
  const reportNotified = (text: string, outcome: { delivered: number; parked: boolean }) => {
    if (!onNotified) return;
    const warn = (error: unknown) =>
      log("warn", `onNotified hook failed: ${error instanceof Error ? error.message : String(error)}`);
    // Both a synchronous throw and an async rejection must stay contained —
    // the notification is already delivered; the hook is fire-and-forget.
    try {
      Promise.resolve(onNotified(text, outcome)).catch(warn);
    } catch (error) {
      warn(error);
    }
  };

  const notify = async (
    text: string,
    voice?: string,
    notifyOpts?: { urgent?: boolean; telegramMirror?: boolean; textOnly?: boolean; parkForCall?: boolean; signal?: AbortSignal },
  ): Promise<{ delivered: number; parked: boolean; deferred?: boolean } | null> => {
    const normalizedText = text.trim();
    const normalizedVoice = voice?.trim() || undefined;
    if (
      !onNotify || !normalizedText || normalizedText.length > MAX_NOTIFY_TEXT_CHARS ||
      (normalizedVoice?.length ?? 0) > MAX_VOICE_NAME_CHARS || !acquireJob()
    ) return null;
    try {
      return await dispatchNotify(normalizedText, normalizedVoice, {
        ...notifyOpts,
        signal: notifyOpts?.signal
          ? AbortSignal.any([shutdownController.signal, notifyOpts.signal])
          : shutdownController.signal,
      });
    } catch (error) {
      if (error instanceof Error) throw error;
      throw new Error("notification dispatch failed", { cause: error });
    } finally {
      releaseJob();
    }
  };

  const persistLatency = (snapshot: () => import("../latency").LatencyRecord): Promise<void> => {
    if (!latencyStore) return Promise.resolve();
    const task = latencyStore.appendLazy(snapshot).then(async () => {
      dashBus.setLatency(summarizeLatency(await latencyStore.read(256)).web_voice.speechEndToReplyMs);
    }).catch(() => { log("warn", "latency record unavailable"); });
    latencyWrites.add(task);
    void task.finally(() => { latencyWrites.delete(task); resolveIfDrained(); });
    return task;
  };

  const rememberTurn = (data: WsData, id: string): void => {
    if (!data.recentTurnIds.includes(id)) {
      data.recentTurnIds.push(id);
      if (data.recentTurnIds.length > 128) data.recentTurnIds.shift();
    }
    if (data.latestProbeTurnId === id) data.latestProbeTurnId = null;
  };
  const retireCapture = (data: WsData, capture: LiveCapture): void => {
    // A delayed final WAV must not re-enter as a fresh batch-only request.
    rememberTurn(data, capture.turnId);
    capture.abort.abort();
    capture.session?.abort();
    capture.pendingPcm = [];
    if (data.liveCapture === capture) data.liveCapture = null;
  };

  const barges = new Map<import("bun").ServerWebSocket<WsData>, {
    id: string; abort: AbortController; timer: ReturnType<typeof setTimeout>; consumed: boolean;
  }>();
  const cancelBarge = (ws: import("bun").ServerWebSocket<WsData>, retainUpload = false): void => {
    const candidate = barges.get(ws);
    if (!candidate) return;
    if (retainUpload && ws.data.protocol === 2) rememberTurn(ws.data, candidate.id);
    if (!retainUpload || candidate.consumed) barges.delete(ws);
    clearTimeout(candidate.timer);
    candidate.abort.abort();
  };

  // The latest input wins (spoken WAV or typed text): stash it as pending and
  // signal any in-flight turn to abort (barge-in). A single drain loop
  // processes pending turns so a mid-turn input is never dropped.
  const queueTurn = async (
    ws: import("bun").ServerWebSocket<WsData>, input: ArrayBuffer | string, turnId: string,
    upload?: WaitingUpload, streamFinal?: Promise<string>, capture?: LiveCapture | null,
  ): Promise<void> => {
    const inputOrder = upload?.order ?? ++nextCaptureOrder;
    const streamSession = capture?.session ?? undefined;
    // An older upload may have resumed after a newer request was admitted.
    // Never let it cancel that request or claim its foreground lease.
    if (upload?.cancelled || inputOrder <= ws.data.lastAdmittedOrder || ws.data.departed) return;
    if (!accepting) {
      streamSession?.abort();
      protocolError(ws, "server shutting down", turnId);
      return;
    }
    if ((!upload && ws.data.waitingUploads.has(turnId)) || ws.data.recentTurnIds.includes(turnId) || ws.data.pending?.turnId === turnId || ws.data.current?.turnId === turnId) {
      streamSession?.abort();
      protocolError(ws, "duplicate or replayed turn id", turnId);
      return;
    }
    // A final/typed turn consumes or aborts this socket's current speculation,
    // so transfer that charged slot instead of rejecting the confirming turn.
    const transferableSpecSlots = ws.data.spec && liveSpecs.has(ws.data.spec.turn) ? 1 : 0;
    if (!ws.data.busy && !acquireJob(transferableSpecSlots)) {
      streamSession?.abort();
      protocolError(ws, unavailableMessage(), turnId);
      return;
    }
    // Admit at ingress so a newer turn on this socket supersedes its previous
    // handler, even while that handler winds down.
    let outputSink: WebReplySink | null = null;
    let lease: TurnLease;
    try {
      lease = coordinator.start({
        sessionId: ws.data.sessionId, turnId,
        source: typeof input === "string" ? "text" : "web",
        ...(typeof input === "string" ? { text: input } : { audio: input }),
        signal: shutdownController.signal,
      }, (event: TurnEvent) => {
        if (!outputSink) return;
        switch (event.type) {
          case "transcript": outputSink.transcript(event.text); break;
          case "sentence": case "notice": outputSink.sentence(event.text); break;
          case "audio": return outputSink.audio(event.audio, event.text);
          case "control": outputSink.control(event.message as Parameters<WebReplySink["control"]>[0]); break;
          case "done": outputSink.done(); break;
          case "error": outputSink.error(event.message); break;
          case "aborted": break;
        }
      });
    } catch (error) {
      streamSession?.abort();
      if (!ws.data.busy) releaseJob();
      throw error;
    }
    ws.data.lastAdmittedOrder = inputOrder;
    ws.data.lastCompleted = null;
    rememberTurn(ws.data, turnId);
    if (ws.data.liveCapture && ws.data.liveCapture.turnId !== turnId
        && !ws.data.liveCapture.finalizing && ws.data.liveCapture.order < inputOrder) {
      retireCapture(ws.data, ws.data.liveCapture);
    }
    // Only an admitted replacement invalidates this session's candidate.
    // Other sockets have independent foreground ownership.
    const candidate = barges.get(ws);
    if (candidate) {
      sendJson(ws, withSession(ws, { type: "barge_result", captureId: candidate.id, accepted: false, discarded: true }));
      cancelBarge(ws, true);
    }
    // Its current sink is immediately invalidated; late results are dropped.
    abortTurn(ws.data.current, "superseded by a newer turn");
    if (ws.data.pending) {
      ws.data.pending.lease.abort(new Error("superseded before dispatch"));
      dropPendingLatencyOwner(ws.data.latencyTurns, ws.data.pending.turnId, ws.data.pending.latency);
    }
    const latency = latencyStore && ws.data.protocol === 2
      ? admitLatencyOwner(ws.data.latencyTurns,
        new LatencyTurn(ws.data.sessionId, turnId, typeof input === "string" ? "web_text" : "web_voice", Date.now(), () => performance.now(), typeof input === "string" ? input.length : input.byteLength),
        persistLatency)
      : undefined;
    if (upload?.speechEnd) latency?.client(upload.speechEnd);
    if (upload?.bargeSttMs !== undefined) latency?.turn.setBargeStt(upload.bargeSttMs);
    else if (streamFinal) latency?.turn.setStreamingStt("streaming", capture?.firstPartialMs);
    ws.data.pending = { input, turnId, lease, latency, streamFinal, streamSession, setSink: (sink) => { outputSink = sink; } };
    if (ws.data.busy) return; // the running drain loop will pick it up
    ws.data.busy = true;
    try {
      while (ws.data.pending !== null) {
        const next = ws.data.pending;
        ws.data.pending = null;
        const controller = new AbortController();
        const state: TurnState = {
          turnId: next.turnId,
          lease: next.lease,
          aborted: false,
          controller,
          signal: AbortSignal.any([controller.signal, shutdownController.signal, next.lease.signal]),
          nextSequence: 0,
          delivered: new Map(),
          played: [],
          pacing: new AudioPlaybackGate(),
          latency: next.latency,
          streamSession: next.streamSession,
        };
        const timingMark = (name: string, offsetMs: number): void => {
          state.latency?.mark(name, offsetMs);
          if (name === "filler_queued" || name === "reassurance_queued") state.nextAudioKind = "filler";
          else if (name === "first_audio") state.nextAudioKind = "reply";
        };
        if (shutdownController.signal.aborted) abortTurn(state, "web voice server shutting down");
        ws.data.current = state;
        const rawSink = makeSink(ws, state);
        next.setSink(rawSink);
        // Any in-flight speculation belongs to exactly one turn: a WAV turn
        // gets to adopt it; a typed turn (different input entirely) kills it.
        const specState = ws.data.spec;
        ws.data.spec = null;
        let spec: SpeculativeTurn | null = null;
        if (specState) {
          if (typeof next.input !== "string" && (ws.data.protocol === 1 || specState.turnId === next.turnId)) {
            spec = specState.turn;
          } else {
            await abortSpec(specState.turn).catch((error: unknown) => {
              log("warn", `superseded speculative turn cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
            });
          }
        }
        const handlerSpec = spec ? serverOwnedSpec(spec) : null;
        try {
          if (typeof next.input === "string") {
            ws.data.incomplete?.reset();
            await onTextTurn?.(next.input, coordinatedWebSink(next.lease, rawSink), {
              record: ws.data.record,
              signal: state.signal,
              trackBackground: (task) => ownBackground(task, ws.data.sessionId, next.turnId, "text"),
              timingMark,
            });
          } else {
            ws.data.incomplete ??= opts.createIncompleteFilter?.();
            await onStreamTurn?.(next.input, coordinatedWebSink(next.lease, rawSink), {
              incomplete: ws.data.incomplete,
              record: ws.data.record,
              spec: handlerSpec,
              signal: state.signal,
              trackBackground: (task) => ownBackground(task, ws.data.sessionId, next.turnId, "web"),
              timingMark,
              streamFinal: next.streamFinal,
            });
          }
        } catch (err: unknown) {
          const m = err instanceof Error ? err.message : String(err);
          log("error", `web-voice ws turn failed: ${m}`);
          if (!state.aborted) next.lease.fail(m);
        } finally {
          next.lease.settle();
          await releaseSpec(spec);
          state.handlerSettled = true;
          state.latency?.turn.settle();
          if (state.outputDone || state.aborted || !state.doneRequested) state.latency?.serverSettled();
          if (ws.data.current === state) {
            ws.data.current = null;
            ws.data.lastCompleted = state;
          }
        }
      }
    } finally {
      ws.data.busy = false;
      releaseJob();
    }
  };

  try {
    const server = (opts.serve ?? Bun.serve)<WsData>({
      hostname: host,
      port,
      ...(tls ? { tls: { cert: tls.cert, key: tls.key } } : {}),
      async fetch(req, srv) {
        const url = new URL(req.url);

        if (!accepting) {
          return Response.json(
            { error: "server shutting down" },
            { status: 503, headers: { Connection: "close", "Retry-After": "1" } },
          );
        }

        // Unauthenticated liveness probe (no secret leaked).
        if (req.method === "GET" && url.pathname === "/health") {
          return new Response("ok", { status: 200 });
        }

        // Readiness is distinct from liveness: orchestration should stop
        // routing turns while the daemon is still starting or shutting down.
        if (req.method === "GET" && url.pathname === "/ready") {
          if (!acquireJob()) return unavailableResponse();
          const signal = requestSignal(req);
          try {
            const raw = readiness ? await readiness({ signal }) : true;
            if (signal.aborted) {
              return Response.json(
                { status: "not_ready", reason: shutdownController.signal.aborted ? "server shutting down" : "request aborted" },
                { status: 503, headers: { Connection: "close" } },
              );
            }
            const result = typeof raw === "boolean" ? { ready: raw } : raw;
            return Response.json(
              result.ready
                ? { status: "ready" }
                : { status: "not_ready", ...(result.reason ? { reason: result.reason } : {}) },
              { status: result.ready ? 200 : 503, headers: { "Cache-Control": "no-store" } },
            );
          } catch {
            return Response.json(
              { status: "not_ready", reason: "readiness check failed" },
              { status: 503, headers: { "Cache-Control": "no-store" } },
            );
          } finally {
            releaseJob();
          }
        }

        // PWA assets — unauthenticated like /health (the browser fetches the
        // manifest without the page's query string; neither leaks anything).
        if (req.method === "GET" && url.pathname === "/manifest.webmanifest") {
          return new Response(MANIFEST, { headers: { "Content-Type": "application/manifest+json", "Cache-Control": "no-store" } });
        }
        if (req.method === "GET" && url.pathname === "/icon.svg") {
          return new Response(ICON_SVG, { headers: { "Content-Type": "image/svg+xml", "Cache-Control": "no-store" } });
        }

        // Speech-gate assets (Silero VAD + onnxruntime wasm) — unauthenticated
        // like the PWA assets (subresource fetches carry no query token; the
        // files are public MIT artifacts). Exact-name whitelist: no traversal,
        // no directory reads. Pinned versions, so immutable caching is safe.
        if (req.method === "GET" && url.pathname.startsWith("/vad/")) {
          const asset = VAD_ASSET_BY_NAME.get(url.pathname.slice("/vad/".length));
          if (!asset || !opts.vadDir) return new Response("not found", { status: 404 });
          const file = Bun.file(join(opts.vadDir, asset.name));
          if (!(await file.exists()) || file.size !== asset.bytes) return new Response("not found", { status: 404 });
          return new Response(file, {
            headers: { "Content-Type": asset.contentType, "Cache-Control": "public, max-age=31536000, immutable" },
          });
        }
        if (req.method === "GET" && url.pathname === "/capture-worklet-v1.js") {
          return new Response(CAPTURE_WORKLET, {
            headers: { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "public, max-age=31536000, immutable", "X-Content-Type-Options": "nosniff" },
          });
        }

        // An installed PWA starts without its original query string. This
        // public shell has no authority by itself: APIs and /ws still require
        // the token, which the first tokened visit persisted in localStorage.
        if (req.method === "GET" && url.pathname === "/app") {
          return new Response(PAGE, { headers: PAGE_HEADERS });
        }

        if (!tokenMatches(presentedToken(req, url), token)) {
          // Never keep an unread authenticated-operation body on a reusable
          // connection. Closing also bounds work from repeated bad credentials.
          return new Response("forbidden", { status: 403, headers: { Connection: "close" } });
        }

        // Streaming voice WebSocket (Phase 2): hands-free turns + sentence-streamed reply.
        if (url.pathname === "/ws") {
          if (req.method !== "GET") {
            return new Response("Method Not Allowed", { status: 405, headers: { Connection: "close" } });
          }
          if (!accepting) return unavailableResponse();
          if (clients.size + pendingClients >= MAX_WEB_VOICE_CLIENTS) {
            return new Response("too many voice clients", { status: 429, headers: { "Retry-After": "5" } });
          }
          // ?record=0 marks this socket as a test harness: turns run the full
          // pipeline but stay out of the persisted chat history.
          const record = url.searchParams.get("record") !== "0";
          const protocol = url.searchParams.get("protocol") === "2" ? 2 : 1;
          // Set by the page's automatic reconnect paths only; see the `open`
          // handler for what the difference decides.
          const resume = url.searchParams.get("resume") === "1";
          pendingClients += 1;
          let upgraded = false;
          try {
            upgraded = srv.upgrade(req, {
              data: {
                pendingClientSlot: true,
                callClient: url.searchParams.get("client") === "call",
                sessionId: crypto.randomUUID(),
                protocol,
                resume,
                departed: false,
                departureCloseTimer: null,
                busy: false,
                pending: null,
                current: null,
                lastCompleted: null,
                latencyTurns: new Map(),
                waitingUploads: new Map(),
                lastAdmittedOrder: 0,
                recentTurnIds: [],
                latestProbeTurnId: null,
                record,
                spec: null,
                liveCapture: null,
                finalizingSessions: new Set(),
              },
            });
          } finally {
            if (!upgraded) pendingClients = Math.max(0, pendingClients - 1);
          }
          if (upgraded) return undefined;
          return new Response("WebSocket upgrade failed", { status: 400 });
        }

        if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
          return new Response(PAGE, { headers: PAGE_HEADERS });
        }

        // Proactive voice-back: render text to speech and push it to every
        // connected voice client. Anything can call this — kanban hooks, cron,
        // CI, `cicero notify` — and Cicero speaks up in the browser.
        // Toggle dictation: press-to-start / press-again-to-stop, driven from
        // the CLI so an operator can bind it to any OS-level keyboard shortcut
        // rather than Cicero shipping a global-hotkey helper per platform.
        if (req.method === "POST" && url.pathname === "/api/dictate") {
          if (!onDictate) {
            return Response.json({ error: "dictation not available" }, { status: 501, headers: { Connection: "close" } });
          }
          return withRequestLease(req, async () => {
            try {
              const result = await onDictate();
              return Response.json({ ok: true, state: result.state });
            } catch (error) {
              return Response.json(
                { error: error instanceof Error ? error.message : String(error) },
                { status: 500 },
              );
            }
          });
        }

        if (req.method === "POST" && url.pathname === "/api/notify") {
          if (!onNotify) {
            return Response.json({ error: "notify not available" }, { status: 501, headers: { Connection: "close" } });
          }
          return withRequestLease(req, async (signal) => {
            let text = "";
            let voice: string | undefined;
            let urgent = false;
            try {
              const body = await readRequestJsonLimited(req, {
                maxBytes: MAX_NOTIFY_JSON_BYTES,
                timeoutMs: BODY_READ_TIMEOUT_MS,
                signal,
              });
              if (!isRecord(body) || typeof body.text !== "string") {
                return Response.json({ error: "text must be a string" }, { status: 400 });
              }
              if (body.voice !== undefined && typeof body.voice !== "string") {
                return Response.json({ error: "voice must be a string" }, { status: 400 });
              }
              if (body.urgent !== undefined && typeof body.urgent !== "boolean") {
                return Response.json({ error: "urgent must be a boolean" }, { status: 400 });
              }
              text = body.text.trim();
              voice = body.voice?.trim() || undefined;
              // Opt-in only: an urgent notification skips the quiet-hours defer
              // so an alert that needs a human tonight is not queued until the
              // morning briefing. Everything else keeps the quiet-hours default.
              urgent = body.urgent === true;
            } catch (error) {
              return jsonReadError(error, shutdownController.signal.aborted);
            }
            if (!text) return Response.json({ error: "missing text" }, { status: 400 });
            if (text.length > MAX_NOTIFY_TEXT_CHARS || (voice?.length ?? 0) > MAX_VOICE_NAME_CHARS) {
              return Response.json({ error: "notification text or voice is too long" }, { status: 413 });
            }
            try {
              const result = await dispatchNotify(text, voice, { urgent, signal });
              if (signal.aborted) return requestAbortedResponse(signal);
              if (!result) return Response.json({ error: "notify not available" }, { status: 501 });
              if (result.deferred) {
                return Response.json({ delivered: result.delivered, deferred: true });
              }
              return result.parked
                ? Response.json({ delivered: result.delivered, parked: true })
                : Response.json({ delivered: result.delivered });
            } catch (error) {
              if (signal.aborted) return requestAbortedResponse(signal);
              const message = error instanceof Error ? error.message : String(error);
              log("error", `web-voice notify failed: ${message}`);
              return Response.json({ error: message }, { status: 500 });
            }
          });
        }

        // Render text to speech and return the WAV — no broadcast, no parking.
        // For callers that carry their own audio channel (the Telegram call
        // bridge greeting, external integrations).
        if (req.method === "POST" && url.pathname === "/api/say") {
          if (!onSay) {
            return Response.json({ error: "tts not available" }, { status: 501, headers: { Connection: "close" } });
          }
          return withRequestLease(req, async (signal) => {
            let text = "";
            try {
              const body = await readRequestJsonLimited(req, {
                maxBytes: MAX_NOTIFY_JSON_BYTES,
                timeoutMs: BODY_READ_TIMEOUT_MS,
                signal,
              });
              if (!isRecord(body) || typeof body.text !== "string") {
                return Response.json({ error: "text must be a string" }, { status: 400 });
              }
              text = body.text.trim();
            } catch (error) {
              return jsonReadError(error, shutdownController.signal.aborted);
            }
            if (!text) return Response.json({ error: "missing text" }, { status: 400 });
            if (text.length > MAX_NOTIFY_TEXT_CHARS) return Response.json({ error: "text is too long" }, { status: 413 });
            try {
              const providerAudio = await onSay(text, { signal });
              if (signal.aborted) return requestAbortedResponse(signal);
              const audio = snapshotSynthesizedWav(providerAudio, {
                maxBytes: MAX_TURN_AUDIO_BYTES,
                allowEmpty: true,
              }).audio;
              return new Response(audio, { headers: { "Content-Type": "audio/wav" } });
            } catch (error) {
              if (signal.aborted) return requestAbortedResponse(signal);
              const message = error instanceof Error ? error.message : String(error);
              log("error", `web-voice say failed: ${message}`);
              return Response.json({ error: message }, { status: 500 });
            }
          });
        }

        // Text chat for surfaces with their own display (Telegram): the reply
        // comes back whole, unsummarized — it's read, not spoken.
        if (req.method === "POST" && url.pathname === "/api/chat") {
          if (!onChat) {
            return Response.json({ error: "chat not available" }, { status: 501, headers: { Connection: "close" } });
          }
          return withRequestLease(req, async (signal) => {
            let text = "";
            try {
              const body = await readRequestJsonLimited(req, {
                maxBytes: MAX_CHAT_JSON_BYTES,
                timeoutMs: BODY_READ_TIMEOUT_MS,
                signal,
              });
              if (!isRecord(body) || typeof body.text !== "string") {
                return Response.json({ error: "text must be a string" }, { status: 400 });
              }
              text = body.text.trim();
            } catch (error) {
              return jsonReadError(error, shutdownController.signal.aborted);
            }
            if (!text) return Response.json({ error: "missing text" }, { status: 400 });
            if (text.length > MAX_CHAT_TEXT_CHARS) return Response.json({ error: "text is too long" }, { status: 413 });
            let lease: TurnLease;
            try {
              lease = coordinator.start({
                // HTTP chat requests have independent ownership even when a
                // caller reuses a protocol session ID.
                sessionId: crypto.randomUUID(),
                turnId: requestedId(req, url, "x-cicero-turn-id", "turnId") ?? crypto.randomUUID(),
                source: "text", text, signal,
              });
            } catch {
              return Response.json({ error: "duplicate or invalid turn id" }, { status: 409 });
            }
            try {
              if (!lease.active) return requestAbortedResponse(lease.signal);
              lease.emit({ type: "transcript", text });
              const reply = await onChat(text, { signal: lease.signal });
              if (!lease.active) return requestAbortedResponse(lease.signal);
              lease.emit({ type: "sentence", text: reply });
              if (!lease.active) return requestAbortedResponse(lease.signal);
              lease.complete();
              return Response.json({ reply });
            } catch (error) {
              if (lease.signal.aborted && lease.outcome !== "error") return requestAbortedResponse(lease.signal);
              const detail = error instanceof Error ? error.message : String(error);
              const message = detail.length > 4_096 ? "chat failed" : redactSecrets(detail);
              lease.fail(message);
              log("error", `web-voice chat failed: ${message}`);
              return Response.json({ error: message }, { status: 500 });
            } finally {
              lease.settle();
            }
          }, unavailableResponse);
        }

        // Health-record ingest: one row or an array of rows, appended to
        // the health record. Built for the phase-2 phone bridge (Health Connect
        // → HA/Tasker → here) but anything token-bearing on the LAN can log.
        if (req.method === "POST" && url.pathname === "/api/health") {
          if (!onHealth) {
            return Response.json({ error: "health record not available" }, { status: 501, headers: { Connection: "close" } });
          }
          return withRequestLease(req, async (signal) => {
            let rows: unknown;
            try {
              rows = await readRequestJsonLimited(req, {
                maxBytes: MAX_HEALTH_JSON_BYTES,
                timeoutMs: BODY_READ_TIMEOUT_MS,
                signal,
              });
            } catch (error) {
              return jsonReadError(error, shutdownController.signal.aborted);
            }
            const list = Array.isArray(rows) ? rows : [rows];
            if (list.length > MAX_HEALTH_ROWS) {
              return Response.json({ error: `at most ${MAX_HEALTH_ROWS} health rows are accepted per request` }, { status: 413 });
            }
            const valid = list.filter(
              (row) =>
                isRecord(row) &&
                typeof row.metric === "string" && row.metric.trim().length > 0 && row.metric.length <= MAX_HEALTH_METRIC_CHARS &&
                (row.value === undefined || (typeof row.value === "number" && Number.isFinite(row.value))) &&
                (row.unit === undefined || (typeof row.unit === "string" && row.unit.length <= MAX_HEALTH_UNIT_CHARS)) &&
                (row.note === undefined || (typeof row.note === "string" && row.note.length <= MAX_HEALTH_NOTE_CHARS)) &&
                (row.value !== undefined || typeof row.note === "string"),
            );
            if (valid.length === 0) {
              return Response.json({ error: "no valid rows — each needs a metric plus a value or note" }, { status: 400 });
            }
            try {
              const logged = await onHealth(
                valid.map((row) => ({
                  metric: row.metric.trim().toLowerCase(),
                  value: typeof row.value === "number" ? row.value : undefined,
                  unit: typeof row.unit === "string" ? row.unit : undefined,
                  note: typeof row.note === "string" ? row.note : undefined,
                })),
                { signal },
              );
              if (signal.aborted) return requestAbortedResponse(signal);
              return Response.json({ logged, skipped: list.length - valid.length });
            } catch (error) {
              if (signal.aborted) return requestAbortedResponse(signal);
              const message = error instanceof Error ? error.message : String(error);
              log("error", `web-voice health ingest failed: ${message}`);
              return Response.json({ error: message }, { status: 500 });
            }
          });
        }

        if (req.method === "POST" && url.pathname === "/api/turn") {
          const requestedSessionId = requestedId(req, url, "x-cicero-session-id", "sessionId");
          const requestedTurnId = requestedId(req, url, "x-cicero-turn-id", "turnId");
          if (requestedSessionId === null || requestedTurnId === null) {
            // Validation precedes the body lease, so force-close the unread
            // upload instead of leaving it on a reusable connection.
            return Response.json(
              { error: "invalid session or turn id" },
              { status: 400, headers: { Connection: "close" } },
            );
          }
          const sessionId = requestedSessionId ?? crypto.randomUUID();
          const turnId = requestedTurnId ?? crypto.randomUUID();
          const headers = { "X-Cicero-Session-Id": sessionId, "X-Cicero-Turn-Id": turnId };
          return withRequestLease(
            req,
            async (signal) => {
              let wav: ArrayBuffer;
              try {
                wav = await readRequestBodyLimited(req, {
                  maxBytes: MAX_TURN_AUDIO_BYTES,
                  timeoutMs: BODY_READ_TIMEOUT_MS,
                  signal,
                });
              } catch (error) {
                if (error instanceof RequestBodyTooLargeError) {
                  return Response.json(
                    { error: "audio body too large", sessionId, turnId },
                    { status: 413, headers: { ...headers, Connection: "close" } },
                  );
                }
                if (error instanceof RequestBodyTimeoutError) {
                  return Response.json(
                    { error: "audio body timed out", sessionId, turnId },
                    { status: 408, headers: { ...headers, Connection: "close" } },
                  );
                }
                if (error instanceof RequestBodyAbortedError) {
                  const response = requestAbortedResponse(signal);
                  response.headers.set("X-Cicero-Session-Id", sessionId);
                  response.headers.set("X-Cicero-Turn-Id", turnId);
                  return response;
                }
                log("warn", `web-voice request body read failed: ${error instanceof Error ? error.message : String(error)}`);
                return Response.json({ error: "failed to read audio body", sessionId, turnId }, { status: 400, headers });
              }
              if (wav.byteLength === 0) {
                return Response.json({ error: "empty audio body", sessionId, turnId }, { status: 400, headers });
              }
              if (!inspectTurnAudio(wav)) {
                return Response.json(
                  { error: `audio must be an uncompressed PCM WAV no longer than ${MAX_TURN_AUDIO_MS / 1_000} seconds`, sessionId, turnId },
                  { status: 415, headers },
                );
              }
              let lease: TurnLease;
              try {
                lease = coordinator.start({ sessionId: crypto.randomUUID(), turnId, source: "web", audio: wav, signal });
              } catch {
                return Response.json({ error: "duplicate or invalid turn id", sessionId, turnId }, { status: 409, headers });
              }
              try {
                if (!lease.active) return requestAbortedResponse(lease.signal);
                const result = await onTurn(wav, {
                  signal: lease.signal,
                  trackBackground: (task) => ownBackground(task, sessionId, turnId, "web"),
                });
                if (!lease.active) {
                  return Response.json(
                    { error: shutdownController.signal.aborted ? "server shutting down" : "request aborted", sessionId, turnId },
                    { status: shutdownController.signal.aborted ? 503 : 499, headers: { ...headers, Connection: "close" } },
                  );
                }
                // Admission happens before base64, whose 4/3 expansion otherwise
                // turns a provider-sized reply into an unexpectedly large JSON body.
                const audio = snapshotSynthesizedWav(result.audio, {
                  maxBytes: MAX_TURN_AUDIO_BYTES,
                  allowEmpty: true,
                }).audio;
                lease.emit({ type: "transcript", text: result.transcript });
                lease.emit({ type: "sentence", text: result.reply });
                lease.emit({ type: "audio", audio });
                if (!lease.active) throw new Error("turn output limit exceeded");
                lease.complete();
                return Response.json({
                  sessionId,
                  turnId,
                  transcript: result.transcript,
                  reply: result.reply,
                  audioBase64: audio.byteLength > 0 ? Buffer.from(audio).toString("base64") : "",
                }, { headers });
              } catch (error) {
                if (lease.signal.aborted && lease.outcome !== "error") {
                  return Response.json(
                    { error: shutdownController.signal.aborted ? "server shutting down" : "request aborted", sessionId, turnId },
                    { status: shutdownController.signal.aborted ? 503 : 499, headers: { ...headers, Connection: "close" } },
                  );
                }
                const detail = error instanceof Error ? error.message : String(error);
                const message = detail.length > 4_096 ? "turn failed" : redactSecrets(detail);
                lease.fail(message);
                log("error", `web-voice turn failed: ${message}`);
                return Response.json({ error: message, sessionId, turnId }, { status: 500, headers });
              } finally {
                lease.settle();
              }
            },
            () => accepting
              ? Response.json(
                  { error: "server busy; retry later", sessionId, turnId },
                  { status: 429, headers: { ...headers, "Retry-After": "1" } },
                )
              : Response.json(
                  { error: "server shutting down", sessionId, turnId },
                  { status: 503, headers: { ...headers, Connection: "close", "Retry-After": "1" } },
                ),
          );
        }

        return new Response(
          "Not Found",
          { status: 404, headers: req.method === "GET" || req.method === "HEAD" ? undefined : { Connection: "close" } },
        );
      },
      websocket: {
        // Bun rejects larger frames before allocating them to application code.
        // The small envelope allowance lets v2 still carry a full 4 MiB WAV.
        maxPayloadLength: MAX_WS_PAYLOAD_BYTES,
        open(ws) {
          if (ws.data.pendingClientSlot) {
            pendingClients = Math.max(0, pendingClients - 1);
            ws.data.pendingClientSlot = false;
          }
          if (!accepting) {
            ws.close(1012, "Server shutting down");
            return;
          }
          // A closed socket cannot say why it closed, and the page cannot tell
          // us either while it is between reconnect attempts: pressing Stop
          // during the backoff has no open socket to send the goodbye on. So the
          // page states which kind of connection this is instead. An operator
          // pressing Start is a new conversation, and any conversation still
          // sitting out its grace is over — otherwise its deferred cold transfer
          // survived the Stop and steered the conversation that replaced it.
          // Only when nobody else is attached: the timer is deliberately left
          // armed while clients are connected (it re-checks on fire), so without
          // that condition a second device pressing Start would end a
          // conversation the first one is still in.
          const startsNewConversation = !ws.data.resume && clients.size === 0;
          if (startsNewConversation && conversationEndTimer !== null) {
            endConversationNow();
          } else if (startsNewConversation && endReportedDuringJob) {
            // This job predates the newly attached conversation, so it cannot
            // keep the previous one's deferred transfer alive. Without a
            // definitive ending, the replacement adopts that stale transfer.
            endConversationNow(true);
          }
          sockets.add(ws);
          clients.add(ws);
          // An ending remembered while a job was still running is owed only
          // until somebody is listening again. A resume continues that same
          // conversation and cancels the debt; a fresh connection consumed it
          // definitively above. Keeping either debt would let a later,
          // unrelated socketless turn pay it and lose its own deferred work.
          endReportedDuringJob = false;
          if (ws.data.protocol === 2) {
            sendJson(ws, {
              type: "hello",
              protocol: 2,
              sessionId: ws.data.sessionId,
              turnId: null,
              maxAudioBytes: MAX_TURN_AUDIO_BYTES,
            });
            refreshSocketStream(ws);
          }
          if (opts.onBargeTranscribe) sendJson(ws, withSession(ws, {
            type: "barge_on", timeoutMs: opts.falseInterruptionMs ?? 1500,
          }));
          // Tell the client whether mid-pause turn probes are worth sending —
          // without a detector they'd be dead weight on every pause.
          if (onTurnProbe) sendJson(ws, withSession(ws, { type: "probe_on" }));
          // The brain is the authoritative pending store. A reconnect drains a
          // fresh snapshot so resolved or expired confirmations never reappear.
          sendPendingConfirmations(ws);
          // History first, then any parked notifications — so missed news
          // reads (and speaks) after the old chat log, in arrival order.
          if (onHistory && acquireJob()) {
            void onHistory({ signal: shutdownController.signal })
              .then((items) => {
                if (!accepting || !clients.has(ws)) return;
                const bounded = items.slice(-100).map((item) => ({
                  t: item.t,
                  user: item.user.slice(0, MAX_CHAT_TEXT_CHARS),
                  reply: item.reply.slice(0, MAX_CHAT_TEXT_CHARS),
                }));
                if (bounded.length) sendJson(ws, withSession(ws, { type: "history", items: bounded }));
              })
              .catch(() => { /* history is best-effort */ })
              .finally(() => {
                if (accepting && clients.has(ws)) {
                  startParkedFlush();
                }
                releaseJob();
              });
          } else {
            if (accepting) startParkedFlush();
          }
        },
        async message(ws, message) {
          activeSocketCallbacks += 1;
          let waitingId: string | undefined;
          try {
          if (!accepting) {
            protocolError(ws, "server shutting down");
            ws.close(1012, "Server shutting down");
            return;
          }
          if (ws.data.departed) {
            // The operator stopped this conversation. A frame arriving after
            // goodbye belongs to no live conversation and must not start or
            // continue a turn on the detached socket.
            return;
          }
          // Text frames are control messages: abort (barge-in) or a typed turn.
          if (typeof message === "string") {
            if (Buffer.byteLength(message) > MAX_WS_TEXT_BYTES) {
              protocolError(ws, "control frame too large");
              return;
            }
            let msg: {
              type?: string;
              text?: string;
              sessionId?: unknown;
              turnId?: unknown;
              captureId?: unknown;
              nonce?: unknown;
              approved?: unknown;
              sequence?: unknown;
              status?: unknown;
              atMs?: unknown;
              event?: unknown;
              sinceSpeechEndMs?: unknown;
            };
            try {
              msg = JSON.parse(message) as typeof msg;
            } catch {
              if (ws.data.protocol === 2) protocolError(ws, "malformed control frame");
              // Protocol v1 historically ignored malformed controls.
              return;
            }
            if (msg.type === "client_metric" && ws.data.protocol === 2) {
              const metric = decodeClientMetric(msg, ws.data.protocol);
              if (!metric || metric.sessionId !== ws.data.sessionId) return;
              const waiting = ws.data.waitingUploads.get(metric.turnId);
              if (waiting && metric.event === "speech_end") waiting.speechEnd ??= metric;
              else ws.data.latencyTurns.get(metric.turnId)?.client(metric);
              return;
            }
            if (msg.type === "audio_ack" && ws.data.protocol === 2) {
              const ack = decodeAudioAck(msg);
              if (!ack || ack.sessionId !== ws.data.sessionId) return;
              ws.data.latencyTurns.get(ack.turnId)?.ack(ack.sequence, ack.status);
              const turn = ws.data.current?.turnId === ack?.turnId ? ws.data.current : ws.data.lastCompleted;
              if (turn?.turnId !== ack.turnId) return;
              const text = turn.delivered.get(ack.sequence);
              if (text === undefined) return;
              turn.delivered.delete(ack.sequence);
              turn.pacing.acknowledge(ack.sequence);
              if (ack.status === "played" && text) {
                turn.played.push(text);
                if (turn.played.length > 3) turn.played.shift();
              }
              return;
            }
            if (msg.type === "confirm") {
              const replyNonce = typeof msg.nonce === "string"
                ? msg.nonce.slice(0, 128)
                : "";
              const approved = typeof msg.approved === "boolean" ? msg.approved : null;
              const malformed =
                !isConfirmationNonce(replyNonce)
                || approved === null
                || (ws.data.protocol === 2 && msg.sessionId !== ws.data.sessionId);
              if (malformed || !confirmations?.resolvePendingConfirmation) {
                debugConfirmation(
                  malformed ? "malformed control rejected" : "capability unavailable",
                  replyNonce || undefined,
                  approved ?? undefined,
                );
                sendJson(ws, withSession(ws, { type: "confirm_result", nonce: replyNonce, ok: false }));
                return;
              }
              let resolved = false;
              try {
                resolved = confirmations.resolvePendingConfirmation(approved!, replyNonce);
              } catch {
                debugConfirmation("resolution threw", replyNonce, approved!);
              }
              if (!resolved) {
                debugConfirmation("resolution rejected", replyNonce, approved!);
                sendJson(ws, withSession(ws, { type: "confirm_result", nonce: replyNonce, ok: false }));
                return;
              }
              sendJson(ws, withSession(ws, {
                type: "confirm_result",
                nonce: replyNonce,
                ok: true,
                approved,
              }));
              log("info", `web-voice confirmation resolved nonce=${replyNonce} approved=${approved}`);
              broadcastConfirmationResolved(replyNonce);
              return;
            }
            if (msg.type === "bye") {
              cancelBarge(ws);
              // Deliberately ahead of the session-id gate: this frame carries no
              // authority, only the operator's intent to stop, and refusing it
              // over a stale session id would silently downgrade a Stop into a
              // dropped connection.
              // Goodbye is the departure, not a hint to interpret a later
              // socket close. Waiting for close let a replacement socket join
              // first, after which neither event saw an empty room and the
              // stopped conversation survived into its replacement.
              ws.data.departed = true;
              if (clients.delete(ws) && clients.size === 0) endConversationNow();
              // Let the current ingress dispatch unwind before starting the
              // close handshake; the terminal flag rejects frames already
              // queued behind goodbye. The forced deadline keeps a peer that
              // never completes that handshake from remaining server-owned.
              ws.data.departureCloseTimer = setTimeout(() => {
                ws.data.departureCloseTimer = null;
                if (!sockets.has(ws)) return;
                ws.data.departureCloseTimer = setTimeout(() => {
                  ws.data.departureCloseTimer = null;
                  if (!sockets.has(ws)) return;
                  try {
                    ws.terminate();
                    sockets.delete(ws);
                  } catch { /* shutdown or the close callback still owns cleanup */ }
                }, GOODBYE_CLOSE_TIMEOUT_MS);
                try { ws.close(1000, "Conversation ended"); } catch { /* the deadline will terminate it */ }
              }, 0);
              return;
            }
            if (ws.data.protocol === 2 && msg.sessionId !== ws.data.sessionId) {
              protocolError(ws, "session id does not match this connection");
              return;
            }
            if (msg.type === "barge_in" && opts.onBargeTranscribe && isProtocolId(msg.captureId)) {
              cancelBarge(ws);
              const abort = new AbortController();
              const id = msg.captureId;
              const timer = setTimeout(() => {
                if (barges.get(ws)?.abort !== abort) return;
                sendJson(ws, withSession(ws, { type: "barge_result", captureId: id, accepted: false }));
                cancelBarge(ws, true);
              }, MAX_TURN_AUDIO_MS + 15_000);
              barges.set(ws, { id, abort, timer, consumed: false });
              return;
            }
            if (msg.type === "abort") {
              cancelBarge(ws, true);
              if (ws.data.protocol === 2) {
                if (!isProtocolId(msg.turnId)) {
                  protocolError(ws, "abort requires a valid turn id");
                  return;
                }
                const waiting = ws.data.waitingUploads.get(msg.turnId);
                if (waiting) waiting.cancelled = true;
                if (ws.data.current?.turnId === msg.turnId) {
                  const current = ws.data.current;
                  if (current.streamSession && ws.data.finalizingSessions.has(current.streamSession)) {
                    if (!current.deferredClientAbort) {
                      current.deferredClientAbort = true;
                      const finishAbort = (): void => queueMicrotask(() => {
                        if (ws.data.current === current) abortTurn(current, "turn aborted by client");
                      });
                      void current.streamSession.final.then(finishAbort, finishAbort);
                    }
                  } else abortTurn(current, "turn aborted by client");
                }
                if (ws.data.pending?.turnId === msg.turnId) {
                  if (ws.data.pending.streamSession && ws.data.finalizingSessions.has(ws.data.pending.streamSession)) return;
                  ws.data.pending.lease.abort(new Error("turn aborted by client"));
                  dropPendingLatencyOwner(ws.data.latencyTurns, ws.data.pending.turnId, ws.data.pending.latency);
                  ws.data.pending = null;
                }
              } else if (ws.data.current) {
                abortTurn(ws.data.current, "turn aborted by client");
              }
              return;
            }
            if (msg.type === "capture_abort" && ws.data.protocol === 2 && isProtocolId(msg.turnId)) {
              if (ws.data.liveCapture?.turnId === msg.turnId && !ws.data.liveCapture.finalizing) {
                ws.data.liveCapture.abort.abort();
                ws.data.liveCapture.session?.abort();
                ws.data.liveCapture.pendingPcm = [];
                ws.data.liveCapture.failed = true;
                ws.data.liveCapture.failure = new LiveSttError("aborted", new Error("live capture was aborted"));
              }
              return;
            }
            if (msg.type === "text" && typeof msg.text === "string" && msg.text.trim()) {
              const turnId = ws.data.protocol === 2 ? msg.turnId : crypto.randomUUID();
              if (!isProtocolId(turnId)) {
                protocolError(ws, "typed input requires a valid turn id");
                return;
              }
              if (!onTextTurn) {
                protocolError(ws, "typed input not available", turnId);
                return;
              }
              if (msg.text.length > MAX_CHAT_TEXT_CHARS) {
                protocolError(ws, "typed input too large", turnId);
                return;
              }
              await queueTurn(ws, msg.text.trim(), turnId).catch((err: unknown) => {
                const detail = err instanceof Error ? err.message : String(err);
                log("error", `web-voice queue failed: ${detail}`);
                protocolError(ws, "turn queue failed", turnId);
              });
            }
            return;
          }

          const raw = message as Uint8Array;
          let u8 = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
          let turnId: string;
          if (ws.data.protocol === 2) {
            const frame = decodeTurnAudioFrame(u8);
            if (!frame || frame.sequence !== undefined) {
              protocolError(ws, "binary frame is not a valid protocol-v2 envelope");
              return;
            }
            if (frame.sessionId !== ws.data.sessionId) {
              protocolError(ws, "session id does not match this connection", frame.turnId);
              return;
            }
            turnId = frame.turnId;
            u8 = new Uint8Array(frame.payload);
          } else {
            turnId = crypto.randomUUID();
          }

          // Probe frame = "is the speaker done?" — answered inline, never a turn.
          if (isStreamPcmFrame(u8)) {
            refreshSocketStream(ws);
            const openSttStream = resolveSttStream?.();
            if (!openSttStream || ws.data.protocol !== 2) { protocolError(ws, "live PCM is disabled", turnId); return; }
            const frame = decodeStreamPcmFrame(u8);
            if (!frame) { protocolError(ws, "invalid live PCM frame", turnId); return; }
            let capture = ws.data.liveCapture;
            if (capture?.turnId !== turnId) {
              if (endedCaptureFinals.size >= MAX_WAITING_LIVE_FINALS) {
                protocolError(ws, "live STT final queue is full", turnId);
                return;
              }
              if (frame.sequence !== 1 || ws.data.waitingUploads.has(turnId) || ws.data.recentTurnIds.includes(turnId) ||
                  ws.data.current?.turnId === turnId || ws.data.pending?.turnId === turnId) {
                protocolError(ws, "duplicate turn or invalid first live PCM sequence", turnId);
                return;
              }
              if (capture && !capture.finalizing) {
                retireCapture(ws.data, capture);
              }
              const abort = new AbortController();
              capture = {
                turnId, order: ++nextCaptureOrder, nextSequence: 1, sampleRate: frame.sampleRate, bytes: 0,
                startedAt: performance.now(), lastCaptionAt: -Infinity,
                latestPartial: "", session: null, failed: false, abort, finalizing: false,
                pendingPcm: [], waitingForSeat: null,
              };
              ws.data.liveCapture = capture;
              const owner = capture;
              const openOwner = (): void => {
                if (owner.order <= ws.data.lastAdmittedOrder || ws.data.waitingUploads.get(owner.turnId)?.cancelled
                    || ws.data.departed || owner.abort.signal.aborted || (!owner.finalizing && ws.data.liveCapture !== owner)
                    || !accepting || !sockets.has(ws)) {
                  owner.failed = true;
                  if (ws.data.liveCapture === owner) ws.data.liveCapture = null;
                  owner.failure ??= new LiveSttError("aborted", new Error("live capture was aborted before opening"));
                  owner.pendingPcm = [];
                  return;
                }
                try {
                  const currentOpen = resolveSttStream?.();
                  if (!currentOpen) throw new Error("live STT is unavailable");
                  owner.session = currentOpen({
                    signal: AbortSignal.any([abort.signal, shutdownController.signal]), sampleRate: frame.sampleRate,
                    onPartial: (text, at) => {
                      if (ws.data.liveCapture !== owner || owner.abort.signal.aborted || owner.failed || !accepting) return;
                      owner.latestPartial = text;
                      owner.firstPartialMs ??= Math.max(0, at - owner.startedAt);
                      if (owner.firstPartialMs !== undefined && owner.finalizing) {
                        ws.data.latencyTurns.get(owner.turnId)?.turn.setStreamingStt("streaming", owner.firstPartialMs);
                      }
                      if (at - owner.lastCaptionAt >= 100) {
                        owner.lastCaptionAt = at;
                        sendJson(ws, withTurn(ws, owner.turnId, { type: "partial_transcript", text: text.slice(0, 16_384) }));
                      }
                    },
                  });
                  void owner.session.final.then(
                    () => { if (ws.data.liveCapture === owner) ws.data.liveCapture = null; },
                    (error: unknown) => {
                      owner.failed = true;
                      owner.failure ??= error instanceof Error ? error : new Error("live stream failed");
                      if (ws.data.liveCapture === owner && owner.finalizing) ws.data.liveCapture = null;
                    },
                  );
                  for (const pcm of owner.pendingPcm) {
                    try { owner.session.push(pcm); }
                    catch (error) { throw new LiveSttError("push_rejected", error); }
                  }
                  owner.pendingPcm = [];
                } catch (error) {
                  owner.failed = true;
                  owner.failure = error instanceof LiveSttError ? error : new LiveSttError("open_failed", error);
                  owner.pendingPcm = [];
                  owner.session?.abort();
                }
              };
              const priorFinals = [...endedCaptureFinals];
              if (priorFinals.length) {
                capture.waitingForSeat = Promise.allSettled(priorFinals).then(openOwner);
              } else openOwner();
            }
            if (capture.finalizing) {
              protocolError(ws, "live PCM arrived after its final WAV", turnId);
              return;
            }
            if (!admitStreamPcmChunk(frame, capture.nextSequence, capture.sampleRate, capture.bytes)) {
              capture.abort.abort(); capture.session?.abort(); capture.failed = true;
              capture.pendingPcm = [];
              protocolError(ws, "live PCM sequence, rate, or size invalid", turnId);
              return;
            }
            capture.nextSequence++;
            capture.bytes += frame.pcm.byteLength;
            if (!capture.failed) {
              try {
                if (capture.session) capture.session.push(frame.pcm);
                else if (capture.pendingPcm.length < MAX_PENDING_PCM_FRAMES) capture.pendingPcm.push(frame.pcm.slice());
                else throw new RangeError("live PCM buffer has too many frames");
              }
              catch (error) {
                capture.failed = true;
                capture.failure = new LiveSttError("push_rejected", error);
                capture.pendingPcm = [];
                capture.session?.abort();
              }
            }
            return;
          }
          if (isProbeFrame(u8)) {
            if (!onTurnProbe) return;
            if (ws.data.protocol === 2) ws.data.latestProbeTurnId = turnId;
            if (!acquireJob()) {
              protocolError(ws, accepting ? "server busy; retry probe later" : "server shutting down", turnId);
              return;
            }
            try {
              const frame = decodeProbeFrame(u8);
              if (!frame) return;
              const verdict = await onTurnProbe(frame.samples, frame.sampleRate, { signal: shutdownController.signal });
              if (shutdownController.signal.aborted) return;
              // A newer probe or the final WAV invalidated this result.
              if (ws.data.protocol === 2 && ws.data.latestProbeTurnId !== turnId) return;
              if (verdict) sendJson(ws, withTurn(ws, turnId, { type: "verdict", complete: verdict.complete, probability: verdict.probability }));
              // Confident "complete" = the final WAV is moments away and will
              // contain exactly this audio — start transcribing + thinking NOW
              // (see speculative.ts; the WAV turn adopts or aborts it).
              if (verdict?.complete && onSpeculate && frame.utterMs !== undefined && !ws.data.busy) {
                const prev = ws.data.spec;
                const partial = ws.data.liveCapture?.turnId === turnId ? ws.data.liveCapture.latestPartial : "";
                const spec = onSpeculate(frame.samples, frame.sampleRate, frame.utterMs, verdict.probability, partial || undefined);
                ws.data.spec = spec ? { turnId: ws.data.protocol === 2 ? turnId : null, turn: trackSpec(spec) } : null;
                if (prev) {
                  void abortSpec(prev.turn).catch((error: unknown) => {
                    log("warn", `replaced speculative turn cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
                  });
                }
              }
            } catch (error) {
              log("warn", `web turn probe failed: ${error instanceof Error ? error.message : String(error)}`);
            }
            finally { releaseJob(); }
            return;
          }
          if (!onStreamTurn) {
            protocolError(ws, "streaming not available", turnId);
            return;
          }
          if (u8.byteLength > MAX_TURN_AUDIO_BYTES) {
            protocolError(ws, "audio payload too large", turnId);
            return;
          }
          if (u8.byteLength === 0) {
            protocolError(ws, "empty audio payload", turnId);
            return;
          }
          if (!inspectTurnAudio(u8)) {
            protocolError(ws, `audio must be an uncompressed PCM WAV no longer than ${MAX_TURN_AUDIO_MS / 1_000} seconds`, turnId);
            return;
          }
          // Bound the WAVs retained across asynchronous recognition waits.
          if (ws.data.waitingUploads.has(turnId) || ws.data.recentTurnIds.includes(turnId)) {
            protocolError(ws, "duplicate or replayed turn id", turnId);
            return;
          }
          if (ws.data.waitingUploads.size >= MAX_WAITING_LIVE_FINALS) {
            protocolError(ws, "audio upload queue is full", turnId);
            return;
          }
          // Binary frame = a complete utterance WAV.
          const wav = new Uint8Array(u8.byteLength);
          wav.set(u8);
          const capture = ws.data.liveCapture?.turnId === turnId ? ws.data.liveCapture : null;
          const inputOrder = capture?.order ?? ++nextCaptureOrder;
          const upload: WaitingUpload = { order: inputOrder, cancelled: false };
          ws.data.waitingUploads.set(turnId, upload);
          waitingId = turnId;
          if (capture) { capture.finalizing = true; if (capture.failed) ws.data.liveCapture = null; }
          else if (ws.data.liveCapture && !ws.data.liveCapture.finalizing
                   && ws.data.liveCapture.order < inputOrder) {
            retireCapture(ws.data, ws.data.liveCapture);
          }
          const endSession = (): Promise<string> => {
            if (!capture?.session || capture.failed) return Promise.reject(capture?.failure ?? new LiveSttError("never_opened", new Error("live stream never opened")));
            const session = capture.session;
            let result: Promise<string>;
            try { result = session.end(); }
            catch (error) {
              session.abort();
              return Promise.reject(error);
            }
            ws.data.finalizingSessions.add(session);
            finalizingStreams.add(session);
            void result.finally(() => {
              ws.data.finalizingSessions.delete(session);
              finalizingStreams.delete(session);
            }).catch(() => {});
            return result;
          };
          const streamFinal = capture
            ? capture.failed
              ? Promise.reject(capture.failure ?? new LiveSttError("never_opened", new Error("live stream never opened")))
              : capture.waitingForSeat ? capture.waitingForSeat.then(endSession) : endSession()
            : undefined; // No CVS2 capture was negotiated for this turn; use batch STT directly.
          if (streamFinal) {
            endedCaptureFinals.add(streamFinal);
            void streamFinal.finally(() => { endedCaptureFinals.delete(streamFinal); }).catch(() => {});
          }
          // A newer WAV may replace the reply only after the older recognizer
          // has delivered its final. The live socket's own deadline bounds this.
          if (capture?.waitingForSeat) await capture.waitingForSeat;
          else if (!capture && endedCaptureFinals.size) {
            await Promise.allSettled([...endedCaptureFinals]);
          }
          if (!sockets.has(ws) || !accepting || ws.data.departed || upload.cancelled
              || inputOrder <= ws.data.lastAdmittedOrder) return;
          const candidate = barges.get(ws);
          let acceptedFinal = streamFinal;
          if (candidate && (ws.data.protocol === 1 || candidate.id === turnId)) {
            if (candidate.consumed) return;
            if (candidate.abort.signal.aborted) { cancelBarge(ws); return; }
            candidate.consumed = true;
            if (!acquireJob()) {
              sendJson(ws, withSession(ws, { type: "barge_result", captureId: candidate.id, accepted: false }));
              cancelBarge(ws);
              return;
            }
            const deadline = setTimeout(() => {
              if (barges.get(ws) !== candidate) return;
              sendJson(ws, withSession(ws, { type: "barge_result", captureId: candidate.id, accepted: false }));
              // Release the client independently of a provider that ignores
              // cancellation. Its job/file/pin stay owned until it settles.
              cancelBarge(ws);
            }, 15_000);
            const signal = AbortSignal.any([candidate.abort.signal, shutdownController.signal]);
            let text = "";
            try {
              // Batch STT is intentional here: no speculative brain work or
              // live-capture seat may replace the retained reply.
              const started = performance.now();
              text = (await opts.onBargeTranscribe!(wav.buffer, signal)).trim();
              upload.bargeSttMs = performance.now() - started;
              if (text.length > 16_384) throw new Error("barge transcript too long");
            } catch {
              text = ""; // recognition failure preserves the original reply
            } finally {
              clearTimeout(deadline);
              releaseJob();
            }
            if (barges.get(ws) !== candidate || !sockets.has(ws) || !accepting || ws.data.departed) return;
            if (signal.aborted) text = "";
            if (text && opts.ignoreBackchannels !== false && isBackchannel(text)) {
              // "mm-hmm" over the reply means "keep going": reject it like an
              // empty capture so the paused reply resumes where it stopped.
              log("info", `web-voice backchannel during playback, resuming reply (${text.length} chars)`);
              text = "";
            }
            // withTurn, not withSession: the session envelope nulls turnId, and
            // a v2 client adopts this id as the turn it plays.
            sendJson(ws, withTurn(ws, turnId, { type: "barge_result", captureId: candidate.id, accepted: !!text, turnId }));
            cancelBarge(ws);
            if (!text) return;
            acceptedFinal = Promise.resolve(text);
          }
          ws.data.waitingUploads.delete(turnId);
          waitingId = undefined;
          await queueTurn(ws, wav.buffer, turnId, upload, acceptedFinal, capture).catch((err: unknown) => {
            const detail = err instanceof Error ? err.message : String(err);
            log("error", `web-voice queue failed: ${detail}`);
            protocolError(ws, "turn queue failed", turnId);
          });
          } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            log("error", `web-voice socket message failed: ${detail}`);
            protocolError(ws, "socket message failed");
          } finally {
            if (waitingId !== undefined) {
              ws.data.waitingUploads.delete(waitingId);
              rememberTurn(ws.data, waitingId);
            }
            releaseSocketCallback();
          }
        },
        close(ws) {
          ws.data.incomplete?.reset();
          ws.data.liveCapture?.abort.abort();
          if (ws.data.liveCapture?.session && !ws.data.finalizingSessions.has(ws.data.liveCapture.session)) {
            ws.data.liveCapture.session.abort();
          }
          if (ws.data.liveCapture) ws.data.liveCapture.pendingPcm = [];
          ws.data.liveCapture = null;
          for (const session of ws.data.finalizingSessions) {
            session.abort();
            finalizingStreams.delete(session);
          }
          ws.data.finalizingSessions.clear();
          if (ws.data.pendingClientSlot) pendingClients = Math.max(0, pendingClients - 1);
          if (ws.data.departureCloseTimer !== null) {
            clearTimeout(ws.data.departureCloseTimer);
            ws.data.departureCloseTimer = null;
          }
          sockets.delete(ws);
          cancelBarge(ws);
          const wasAttached = clients.delete(ws);
          abortTurn(ws.data.current, "voice socket closed");
          if (ws.data.pending) dropPendingLatencyOwner(ws.data.latencyTurns, ws.data.pending.turnId, ws.data.pending.latency);
          for (const owner of ws.data.latencyTurns.values()) { owner.interruptOutstanding(); owner.forceFinalize(); }
          // Every connected browser reaches the same brain, switchboard and
          // active lane (docs/web-voice.md, "Deliberate multi-client
          // boundary") — they are one conversation on several screens. It ends
          // when the last of them leaves, so reporting it per socket would let
          // one browser closing call off work another is still waiting on.
          // A goodbye already detached this socket and made the lifecycle
          // decision. Its eventual transport close must not report another
          // ending or start a reconnect grace for a client that already left.
          if (wasAttached && clients.size === 0) scheduleConversationEnd();
          ws.data.pending?.lease.abort(new Error("voice socket closed"));
          ws.data.pending?.streamSession?.abort();
          ws.data.pending = null;
          ws.data.latestProbeTurnId = null;
          const spec = ws.data.spec;
          ws.data.spec = null;
          if (spec) {
            void abortSpec(spec.turn).catch((error: unknown) => {
              log("warn", `closed-socket speculative cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
            });
          }
        },
      },
    });

    log("ok", `🎙️  Web voice server on ${scheme}://${host}:${server.port} (token required)`);
    let runtimeStopPromise: Promise<void> | null = null;
    const stopRuntime = (): Promise<void> => {
      if (runtimeStopPromise) return runtimeStopPromise;
      let task: Promise<void>;
      try {
        task = Promise.resolve(server.stop(true));
      } catch (error) {
        task = Promise.reject(error);
      }
      runtimeStopPromise = task;
      void task.catch((error: unknown) => {
        log("error", `web-voice listener stop failed: ${error instanceof Error ? error.message : String(error)}`);
        if (runtimeStopPromise === task) runtimeStopPromise = null;
      });
      return task;
    };
    const stopListener = (): Promise<void> => {
      const runtimeStop = stopRuntime();
      // Bun 1.3 can leave this promise pending when the peer already sent a
      // close frame during its final message callback, even though the listener
      // is stopped and no application-owned socket/request remains. Preserve
      // the real promise for ordinary/error cases, but do not deadlock daemon
      // shutdown on that bookkeeping-only state.
      let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
      const bookkeepingFallback = new Promise<void>((resolve) => {
        fallbackTimer = setTimeout(resolve, 100);
      }).then(() => {
        // Bun 1.4 additionally leaves server.pendingRequests reading non-zero for
        // a connection stop(true) already force-closed, so consulting it here
        // would send an otherwise-drained shutdown back to wait on a promise the
        // runtime may never settle. sockets and isDrained() are this module's own
        // accounting and go to zero exactly when no response is still owed.
        if (sockets.size === 0 && isDrained()) return;
        return runtimeStop;
      });
      const attempt = Promise.race([
        runtimeStop,
        bookkeepingFallback,
      ]);
      void attempt.then(
        () => { if (fallbackTimer !== undefined) clearTimeout(fallbackTimer); },
        () => { if (fallbackTimer !== undefined) clearTimeout(fallbackTimer); },
      );
      return attempt;
    };
    const stop = (): Promise<void> => {
      if (stopPromise) return stopPromise;

      // Quiesce synchronously so callers cannot race another direct notify or
      // request into dependencies after shutdown has begun.
      accepting = false;
      if (!shutdownController.signal.aborted) {
        shutdownController.abort(new Error("web voice server shutting down"));
      }
      endConversationNow();
      pendingClients = 0;
      parked.length = 0;

      for (const ws of sockets) {
        ws.data.liveCapture?.abort.abort();
        if (ws.data.liveCapture?.session && !ws.data.finalizingSessions.has(ws.data.liveCapture.session)) {
          ws.data.liveCapture.session.abort();
        }
        if (ws.data.liveCapture) ws.data.liveCapture.pendingPcm = [];
        ws.data.liveCapture = null;
        for (const session of ws.data.finalizingSessions) {
          session.abort();
          finalizingStreams.delete(session);
        }
        ws.data.finalizingSessions.clear();
        if (ws.data.departureCloseTimer !== null) {
          clearTimeout(ws.data.departureCloseTimer);
          ws.data.departureCloseTimer = null;
        }
        ws.data.incomplete?.reset();

        cancelBarge(ws);
        abortTurn(ws.data.current, "web voice server shutting down");
        if (ws.data.pending) dropPendingLatencyOwner(ws.data.latencyTurns, ws.data.pending.turnId, ws.data.pending.latency);
        for (const owner of ws.data.latencyTurns.values()) { owner.interruptOutstanding(); owner.forceFinalize(); }
        ws.data.pending?.lease.abort(new Error("web voice server shutting down"));
        ws.data.pending = null;
        ws.data.latestProbeTurnId = null;
        const spec = ws.data.spec;
        ws.data.spec = null;
        if (spec) liveSpecs.add(spec.turn);
        try { ws.close(1012, "Server shutting down"); } catch { /* already closing */ }
        try {
          ws.terminate();
          // A forced terminate transfers socket ownership back to the runtime
          // synchronously. Bun need not emit close for an already-closing peer;
          // retaining it here would make every bounded stop retry wait forever.
          cancelBarge(ws);
          sockets.delete(ws);
          clients.delete(ws);
        } catch { /* runtime still owns it; close callback/retry will confirm */ }
      }
      const speculativeAborts = [...liveSpecs].map((spec) => abortSpec(spec));
      const jobsDrained = waitForDrain();
      // Let an owned async WebSocket callback return and Bun update its socket
      // bookkeeping before stop(true); invoking stop from the peer's final
      // message event can otherwise strand the runtime's pending counter.
      const listenerStopped = jobsDrained
        .then(() => new Promise<void>((resolve) => { setTimeout(resolve, 0); }))
        .then(stopListener);

      const attempt = withinShutdownDeadline(
        Promise.all([
          listenerStopped,
          jobsDrained,
          Promise.all(speculativeAborts).then(() => undefined),
        ]).then(() => undefined),
        shutdownDrainTimeoutMs,
      );
      stopPromise = attempt;
      void attempt.catch(() => {
        // The listener is already quiesced. Let a caller retry the bounded
        // drain after a transient/late handler eventually settles.
        if (stopPromise === attempt) stopPromise = null;
      });
      return attempt;
    };

    if (latencyStore) trackBackground(latencyStore.read(256).then((rows) => {
      dashBus.setLatency(summarizeLatency(rows).web_voice.speechEndToReplyMs);
    }).catch(() => { log("warn", "latency record unavailable"); }));
    return {
      scheme,
      port: server.port ?? port,
      clientCount: () => clients.size,
      activeJobCount: () => activeJobs,
      // A conversation whose grace has not expired is still live even with no
      // socket attached: the page reconnects by itself, and another surface
      // going away meanwhile must not conclude that nobody is left.
      conversationLive: () => clients.size > 0 || conversationEndTimer !== null,
      notify,
      confirmPending,
      refreshStreamingCapability,
      stop,
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    log("error", `web-voice server failed to start on ${host}:${port}: ${msg}`);
    return null;
  }
}
