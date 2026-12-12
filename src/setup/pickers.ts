import { audioCppSelection, audioCppUsable, createAudioCppInspector, type AudioCppCheck } from "../backends/audiocpp-models";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { connect, isIP } from "node:net";
import { OPENAI_COMPATIBLE_BACKENDS, resolveOpenAiTarget } from "../backends/llm/openai";
import { isLoopbackHost } from "../backends/net";
import { BOARD_COMMANDS, normalizeBoardList, type BoardPreset } from "../notify/board-presets";
import { findVenvPython } from "../platform/python";
import { audioCppLocalRuntimePaths } from "../backends/tts/audiocpp";
import { runBoundedCommand } from "../process/bounded-command";
import { AUDIOCPP_MODELS, AUDIOCPP_PORT, audioCppModelPath } from "./audiocpp";
import type { StepContext } from "./steps";
import { CLOUD_SPEECH_BACKENDS, cloudSpeechBackend, cloudSpeechIds } from "../backends/cloud-speech";
import { withAllowance } from "./privacy";

export interface PickerDeps {
  fetcher?: typeof fetch;
  which?: (binary: string) => string | null;
  runCommand?: typeof runBoundedCommand;
  probePort?: (host: string, port: number) => Promise<boolean>;
  exists?: (path: string) => boolean;
  checkout?: string;
  env?: Record<string, string | undefined>;
  localTerminal?: boolean;
  allowedModels?: ProviderModelList | null;
  homeDir?: () => string;
  /** File reader for read-only account detection; null when the file is absent. */
  readFile?: (path: string) => string | null;
  platform?: string;
}
export interface ProviderModelList { id: string; baseUrl: string; models: string[] }
const LIMIT = 160;
function object(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Choose an option");
  return raw as Record<string, unknown>;
}
function field(value: unknown, name: string, max = LIMIT): string {
  if (typeof value !== "string" || !value.trim() || value.length > max || /[\x00-\x1f\x7f]/.test(value)) throw new Error(`Enter a valid ${name}`);
  return value.trim();
}
function optional(value: unknown, name: string, max = 512): string | undefined {
  if (value === undefined || value === "") return undefined;
  return field(value, name, max);
}
function member(value: unknown, choices: readonly string[], name: string): string {
  if (typeof value !== "string" || !choices.includes(value)) throw new Error(`Choose a supported ${name}`);
  return value;
}
function url(value: unknown, name: string): string {
  const raw = field(value, name, 512);
  let parsed: URL;
  try { parsed = new URL(raw); } catch { throw new Error(`Enter a valid ${name}`); }
  if (!["http:", "https:"].includes(parsed.protocol) || !parsed.hostname || parsed.username || parsed.password || raw.includes("?") || raw.includes("#")) throw new Error(`Enter a valid ${name} without credentials, query, or fragment`);
  return parsed.toString().replace(/\/$/, "");
}
function model(value: unknown): string { return field(value, "model", 200); }
function argv(value: unknown): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 16) throw new Error("Enter a command as an argv array");
  return value.map((part: unknown) => {
    const item = field(part, "command argument", 256);
    if (/[;&|`$<>{}\r\n]/.test(item)) throw new Error("Command arguments must not contain shell operators");
    return item;
  });
}
function token(value: unknown): string {
  const id = field(value, "company id", 80);
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(id)) throw new Error("Company id must be one token of letters, numbers, dot, underscore, or hyphen");
  return id;
}
function host(value: unknown): string {
  const h = field(value, "server host", 253);
  if (isIP(h)) return h;
  if (/^[0-9.]+$/.test(h) || !h.split(".").every((label) => label.length <= 63 && /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(label)))
    throw new Error("Enter a valid server host");
  return h;
}
function port(value: unknown): number {
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > 65535) throw new Error("Enter a port from 1 to 65535");
  return value as number;
}
function choice(raw: unknown): Record<string, unknown> { return object(raw); }
function mlx(ctx: StepContext): boolean { return ctx.system.platform === "darwin" && ctx.system.arch === "arm64" && ctx.system.mlxSupported; }
function cuda(ctx: StepContext): boolean { return ctx.system.platform === "linux" && ctx.system.gpu.status === "ok"; }
function hasLocalTerminal(deps: PickerDeps): boolean {
  if (deps.localTerminal !== undefined) return deps.localTerminal;
  return Boolean(process.stdout.isTTY && (process.env.KITTY_WINDOW_ID || process.env.WEZTERM_PANE || process.env.TMUX));
}

async function boundedResponse(response: Response, max = 128 * 1024, signal?: AbortSignal): Promise<unknown> {
  if (!response.ok || !response.body) throw new Error("unavailable");
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener("abort", cancel, { once: true });
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    for (;;) {
      const result = await reader.read(); if (result.done) break;
      size += result.value.byteLength;
      if (size > max) throw new Error("response too large");
      chunks.push(result.value);
    }
    const bytes = new Uint8Array(size); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return JSON.parse(new TextDecoder().decode(bytes));
  } finally { signal?.removeEventListener("abort", cancel); cancel(); }
}
export async function fetchLimited(fetcher: typeof fetch, address: string, json = true, headers?: HeadersInit, timeoutMs = 1500): Promise<{ running: boolean; models: string[] }> {
  const controller = new AbortController();
  let expire!: () => void;
  const deadline = new Promise<never>((_, reject) => { expire = () => reject(new Error("probe deadline")); });
  const timer = setTimeout(() => { controller.abort(); expire(); }, timeoutMs);
  try {
    return await Promise.race([(async () => {
      const response = await fetcher(address, { signal: controller.signal, headers });
      if (!response.ok) return { running: false, models: [] };
      if (!json) { void response.body?.cancel().catch(() => {}); return { running: true, models: [] }; }
      const payload = await boundedResponse(response);
      const rows = address.includes("/api/tags") ? (payload as { models?: unknown }).models : (payload as { data?: unknown }).data;
      if (!Array.isArray(rows)) return { running: false, models: [] };
      const models = rows.slice(0, 200).map((row) => address.includes("/api/tags") ? row?.name : row?.id)
        .filter((id): id is string => typeof id === "string" && id.length > 0 && id.length <= 200 && !/[\x00-\x1f]/.test(id));
      return { running: true, models };
    })(), deadline]);
  } catch { return { running: false, models: [] }; }
  finally { clearTimeout(timer); controller.abort(); }
}
export async function probeRemoteProviderModels(raw: unknown, deps: PickerDeps = {}): Promise<ProviderModelList> {
  const c = choice(raw);
  const id = member(c.id, ["openai-compatible", ...OPENAI_COMPATIBLE_BACKENDS], "LLM provider");
  const baseUrl = id === "openai-compatible" ? url(c.baseUrl, "API base URL") : resolveOpenAiTarget({ backend: id }).baseUrl;
  const apiKey = optional(c.apiKey, "API key", 1024);
  if (apiKey && baseUrl.includes(apiKey)) throw new Error("Keep the API key out of the endpoint URL");
  const result = await fetchLimited(deps.fetcher ?? fetch, `${baseUrl}/models`, true, apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined, 2500);
  const models = apiKey ? result.models.filter((listed) => !listed.includes(apiKey)) : result.models;
  if (!result.running || !models.length) throw new Error("Could not list models from that endpoint; check its URL, API key, and server status. Endpoints without /models need manual configuration");
  return { id, baseUrl, models };
}
export const LAYA_LANES_REQUIRED = "Needs office lanes (brain.lanes): Laya routes between employees. Add lanes, then set switchboard.intent_url — see docs/office.md.";
const BRAINS = ["acp", "claude-code", "codex", "gemini", "qwen", "ollama", "openai-compatible", ...OPENAI_COMPATIBLE_BACKENDS.filter((id) => id !== "openai-compatible")] as const;
const CLI_BINS: Record<string, string> = { "claude-code": "claude", codex: "codex", gemini: "gemini", qwen: "qwen" };
export async function detectBrain(_ctx: StepContext, deps: PickerDeps = {}) {
  const which = deps.which ?? ((binary: string) => Bun.which(binary));
  const runner = deps.runCommand ?? runBoundedCommand;
  const installed: Record<string, { found: boolean }> = {};
  await Promise.all(Object.entries(CLI_BINS).map(async ([id, binary]) => {
    const path = which(binary); if (!path) { installed[id] = { found: false }; return; }
    try { const result = await runner([path, "--version"], { timeoutMs: 1500, stdoutLimitBytes: 1024, stderrLimitBytes: 1024, totalLimitBytes: 2048, outputLimitBehavior: "error" }); installed[id] = { found: result.exitCode === 0 }; }
    catch { installed[id] = { found: false }; }
  }));
  return { recommended: Object.keys(CLI_BINS).find((id) => installed[id]?.found) ?? "claude-code", reason: "The suggested CLI is installed and responds to --version, or Claude Code is the documented default.", installed, localTerminal: hasLocalTerminal(deps), options: BRAINS };
}
export function parseBrain(raw: unknown, _ctx: StepContext, deps: PickerDeps = {}) {
  const c = choice(raw); const id = member(c.id, BRAINS, "brain");
  const tab = c.mode === "tab-inject";
  if (c.mode !== undefined && c.mode !== "subprocess" && !tab) throw new Error("Unsupported brain mode");
  if (tab && (id !== "claude-code" || !hasLocalTerminal(deps))) throw new Error("Tab inject requires Claude Code in a local terminal");
  if (id === "acp") { const command = argv(c.command); return { id, mode: "subprocess", binary: command[0], binary_args: command.slice(1) }; }
  if (id === "openai-compatible") {
    const base_url = url(c.baseUrl, "brain API base URL");
    const api_key = optional(c.apiKey, "API key", 1024);
    if (api_key && base_url.includes(api_key)) throw new Error("Keep the API key out of the endpoint URL");
    return { id, mode: "subprocess", base_url, model: model(c.model), ...(api_key ? { api_key } : {}) };
  }
  if (id === "ollama") return { id, mode: "subprocess", ollama_model: model(c.model) };
  if (id in CLI_BINS) return { id, mode: tab ? "tab-inject" : "subprocess" };
  const api_key = optional(c.apiKey, "API key", 1024);
  return { id, mode: "subprocess", model: model(c.model), ...(api_key ? { api_key } : {}) };
}
export function contributeBrain(c: ReturnType<typeof parseBrain>) {
  const { id, ...rest } = c;
  return { brain: { backend: id, ...rest } };
}
export async function detectBoard(_ctx: StepContext, deps: PickerDeps = {}) {
  const which = deps.which ?? ((binary: string) => Bun.which(binary));
  const installed = Object.fromEntries(Object.entries(BOARD_COMMANDS).map(([id, spec]) => [id, Boolean(which(spec.command[0]!))]));
  return { installed, recommended: Object.keys(installed).find((id) => installed[id]) ?? "none", reason: "A detected board CLI is suggested; no board is fine if you do not use one.", paperclipEnv: Boolean((deps.env ?? process.env).PAPERCLIP_COMPANY_ID), templates: BOARD_COMMANDS };
}
export const ALLOW_BOARD_FIRST = "Allow task text to go to this board first";
export function parseBoard(raw: unknown, _ctx: StepContext, deps: PickerDeps = {}) {
  const c = choice(raw); const id = member(c.id, ["none", "hermes", "multica", "paperclip"], "board");
  // Task text leaves Cicero for the board's CLI, so it needs an explicit allowance in either privacy mode.
  if (id !== "none" && c.allowBoard !== true) throw new Error(ALLOW_BOARD_FIRST);
  if (id !== "paperclip") return { id };
  const envId = (deps.env ?? process.env).PAPERCLIP_COMPANY_ID;
  if (c.companyId) return { id, companyId: token(c.companyId) };
  if (envId) token(envId);
  // No ID: PAPERCLIP_COMPANY_ID or a `paperclipai context set` profile supplies it; the probe verifies.
  return { id };
}
export function contributeBoard(c: ReturnType<typeof parseBoard>) {
  if (c.id === "none") return {};
  const template = BOARD_COMMANDS[c.id as BoardPreset];
  const command = [...template.command];
  if (c.id === "paperclip" && c.companyId) command.splice(command.length - 1, 0, "-C", c.companyId);
  const task_command = [...template.task_command];
  if (c.id === "paperclip" && c.companyId) task_command.push("-C", c.companyId);
  return { notify: { kanban: { enabled: true, preset: c.id, command, task_command } } };
}
export async function probeBoard(c: ReturnType<typeof parseBoard>, deps: PickerDeps = {}) {
  if (c.id === "none") return { ok: true, message: "No board selected" };
  try {
    const conf = contributeBoard(c).notify!.kanban;
    const result = await (deps.runCommand ?? runBoundedCommand)(conf.command, { timeoutMs: 3000, stdoutLimitBytes: 256 * 1024, stderrLimitBytes: 4096, totalLimitBytes: 260 * 1024, outputLimitBehavior: "error" });
    if (result.exitCode !== 0) return { ok: false, message: `Probe exited ${result.exitCode}` };
    const tasks = normalizeBoardList(JSON.parse(result.stdout.text), { preset: c.id as BoardPreset });
    return { ok: true, message: `Found ${tasks.length} tasks` };
  } catch { return { ok: false, message: "Board probe failed; check CLI setup and retry" }; }
}
export async function defaultPortProbe(hostname: string, number: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: hostname, port: number });
    let settled = false;
    const timer = setTimeout(() => done(false), 700);
    const done = (ok: boolean) => { if (settled) return; settled = true; clearTimeout(timer); socket.destroy(); resolve(ok); };
    socket.once("connect", () => done(true)); socket.once("error", () => done(false));
  });
}
/** Local speech engines keep audio on this machine; a cloud engine adds the "speech" allowance. */
export const SPEECH_LOCAL = "Local speech engines keep audio on this machine";
const speechLocal = (ctx: StepContext) => Boolean(ctx.draft.privacy);
const localSpeechHost = (h: string) => isLoopbackHost(h);
const VENV: Record<string, string> = { "faster-whisper": ".venv-stt", "mlx-whisper": ".venv", kokoro: ".venv-kokoro", "pocket-tts": ".venv-pocket", "mlx-audio": ".venv" };
function localSpeechOptions(kind: "stt" | "tts", ctx: StepContext): string[] {
  return kind === "stt" ? ["faster-whisper", ...(mlx(ctx) ? ["mlx-whisper"] : []), "wyoming", ...(cuda(ctx) ? ["audiocpp"] : [])]
    : ["kokoro", "pocket-tts", ...(cuda(ctx) ? ["audiocpp"] : []), ...(mlx(ctx) ? ["mlx-audio"] : []), "wyoming"];
}
/** Every option the Hear/Speak step offers: local engines first, then cloud services. */
function speechOptions(kind: "stt" | "tts", ctx: StepContext): string[] {
  return [...localSpeechOptions(kind, ctx), ...cloudSpeechIds(kind)];
}
/** What the page needs to draw a cloud option. A key is reported only as found / not found. */
export interface CloudSpeechOption {
  label: string; note: string; apiKeyEnv: string; keyInEnv: boolean; consoleUrl: string;
  egressHost: string; models: readonly string[]; defaultModel: string; setupModel: string; defaultVoice?: string; liveStream: boolean;
}
export function cloudSpeechOptions(kind: "stt" | "tts", env: Record<string, string | undefined> = process.env): Record<string, CloudSpeechOption> {
  return Object.fromEntries(CLOUD_SPEECH_BACKENDS.filter((entry) => entry.role === kind).map((entry) => [entry.id, {
    label: entry.label, note: entry.note, apiKeyEnv: entry.apiKeyEnv, keyInEnv: Boolean(env[entry.apiKeyEnv]),
    consoleUrl: entry.consoleUrl, egressHost: entry.egressHost, models: entry.models, defaultModel: entry.defaultModel,
    setupModel: entry.setupModel ?? entry.defaultModel,
    ...(entry.defaultVoice ? { defaultVoice: entry.defaultVoice } : {}), liveStream: entry.liveStream === true,
  }]));
}
export async function detectSpeech(kind: "stt" | "tts", ctx: StepContext, deps: PickerDeps = {}) {
  const options = speechOptions(kind, ctx);
  const root = deps.checkout ?? join(import.meta.dir, "..", "..");
  const exists = deps.exists ?? existsSync;
  const portByBackend: Record<string, number> = { "faster-whisper": 8083, "mlx-whisper": 8083, audiocpp: AUDIOCPP_PORT, kokoro: 8082, "pocket-tts": 8082, "mlx-audio": 8082 };
  const status: Record<string, {
    installed: boolean; running: boolean; modelPresent?: boolean; modelLoaded?: boolean | null;
    modelState?: AudioCppCheck["state"]; modelMode?: AudioCppCheck["mode"];
  }> = {};
  await Promise.all(options.filter((id) => id in portByBackend).map(async (id) => {
    const running = await (deps.probePort ?? defaultPortProbe)("127.0.0.1", portByBackend[id]!).catch(() => false);
    if (id === "audiocpp") {
      const modelPresent = exists(audioCppModelPath(root, kind));
      const inspect = createAudioCppInspector(700, false, deps.fetcher);
      const check = running ? await inspect(`http://127.0.0.1:${AUDIOCPP_PORT}`,
        audioCppSelection(kind, { model: AUDIOCPP_MODELS[kind].id })) : null;
      status[id] = {
        installed: exists(audioCppLocalRuntimePaths(root).binary), running, modelPresent,
        modelLoaded: check?.state === "loaded" ? true : check?.state === "cold" ? false : null,
        ...(check ? { modelState: check.state, modelMode: check.mode } : {}),
      };
    } else {
      status[id] = { installed: id in VENV ? Boolean(findVenvPython(join(root, VENV[id]!), { platform: ctx.system.platform, exists })) : false, running };
    }
  }));
  status.wyoming = { installed: false, running: await (deps.probePort ?? defaultPortProbe)("127.0.0.1", kind === "stt" ? 10300 : 10200).catch(() => false) };
  const audio = status.audiocpp;
  const ready = ctx.draft.deployment === "local-cuda" && audio?.installed && audio.modelPresent
    && (!audio.running || (audio.modelState && audioCppUsable(audio.modelState)));
  const recommended = ready ? "audiocpp" : kind === "stt" ? mlx(ctx) ? "mlx-whisper" : "faster-whisper" : mlx(ctx) ? "mlx-audio" : "kokoro";
  const prior = ctx.choices?.get("stt") as SpeechChoice | undefined;
  const liveCaptions = kind === "stt" && prior?.id === "audiocpp" && !prior.cloud && prior.streaming === true;
  return { options, recommended, status, liveCaptions, reason: ctx.draft.deployment + " tier", disabled: {}, cloudSpeech: cloudSpeechOptions(kind, deps.env ?? process.env) };
}
export type SpeechChoice =
  | { id: string; host?: string; port?: number; streaming?: boolean; cloud?: false }
  | { id: string; cloud: true; apiKey?: string; model?: string; voice?: string; language?: string };
export function parseSpeech(kind: "stt" | "tts", raw: unknown, ctx: StepContext, deps: PickerDeps = {}): SpeechChoice {
  const c = choice(raw);
  const id = member(c.id, speechOptions(kind, ctx), kind.toUpperCase());
  if (id === "wyoming") {
    const h = host(c.host);
    if (speechLocal(ctx) && !localSpeechHost(h)) throw new Error(`${SPEECH_LOCAL}: use a Wyoming server on localhost`);
    return { id, host: h, port: port(c.port) };
  }
  const cloud = cloudSpeechBackend(kind, id);
  if (cloud) {
    // A key typed here is written into config.yaml (owner-only); a blank one
    // means the daemon reads the provider's environment variable instead.
    const apiKey = optional(c.apiKey, `${cloud.label} API key`, 1024);
    if (!apiKey && !(deps.env ?? process.env)[cloud.apiKeyEnv]) {
      throw new Error(`Enter a ${cloud.label} API key, or set ${cloud.apiKeyEnv} before running setup`);
    }
    const chosenModel = optional(c.model, "model", 200);
    const voice = kind === "tts" ? optional(c.voice, "voice", 200) : undefined;
    return {
      id, cloud: true,
      ...(apiKey ? { apiKey } : {}),
      ...(chosenModel && chosenModel !== cloud.defaultModel ? { model: chosenModel } : {}),
      ...(voice ? { voice } : {}),
    };
  }
  if (kind === "stt" && id === "audiocpp") {
    if (c.streaming !== undefined && typeof c.streaming !== "boolean") throw new Error("Streaming must be a checkbox choice");
    return { id, streaming: c.streaming === true };
  }
  return { id };
}
export function contributeSpeech(kind: "stt" | "tts", c: SpeechChoice, ctx?: StepContext) {
  if (c.cloud) {
    const { id, cloud: _cloud, ...rest } = c;
    // Choosing a cloud engine is the operator's allowance for speech to leave the machine.
    return { [kind]: { backend: id, ...rest }, ...(ctx ? withAllowance(ctx, "speech") : {}) };
  }
  if (c.id === "audiocpp") return { [kind]: { backend: c.id, port: AUDIOCPP_PORT, model: AUDIOCPP_MODELS[kind].id,
    ...(kind === "stt" && c.streaming === true ? { streaming: true } : {}) } };
  return { [kind]: { backend: c.id, ...(c.id === "wyoming" ? { host: c.host, port: c.port } : {}) } };
}
