import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../../src/config";
import { BOARD_COMMANDS } from "../../src/notify/board-presets";
import type { BoundedCommandResult } from "../../src/process/bounded-command";
import { createDraft, renderDraft } from "../../src/setup/draft";
import { mergeDraft, startSetupServer } from "../../src/setup/server";
import { SETUP_STEPS, type StepContext } from "../../src/setup/steps";
import { detectBrain, detectBoard, detectSpeech, parseBrain, parseBoard, parseSpeech, contributeBoard, contributeSpeech, probeBoard, probeRemoteProviderModels } from "../../src/setup/pickers";
import { audioCppLocalRuntimePaths } from "../../src/backends/tts/audiocpp";
import { audioCppModelPath } from "../../src/setup/audiocpp";
import type { SystemFacts } from "../../src/setup/system";

const facts = (platform = "linux", gpu = false): SystemFacts => ({ platform, arch: platform === "darwin" ? "arm64" : "x64", release: platform === "darwin" ? "23.0.0" : "6.8", appleSilicon: platform === "darwin", mlxSupported: platform === "darwin", ramTotalBytes: 32e9, ramFreeBytes: 16e9, disks: { checkout: { path: "/repo", freeBytes: 1e9 }, huggingface: { path: "/hf", freeBytes: 1e9 } }, gpu: gpu ? { status: "ok", name: "NVIDIA", freeMiB: 16000, totalMiB: 24000, doctorDetail: "NVIDIA" } : { status: "absent" }, recommendedTier: platform === "darwin" ? "local-mlx" : gpu ? "local-cuda" : "local-cpu", reason: "fixture" });
const ctx = (platform = "linux", gpu = false): StepContext => ({ system: facts(platform, gpu), draft: createDraft(platform === "darwin" ? "local-mlx" : gpu ? "local-cuda" : "local-cpu", "x".repeat(64)) });
const command = (stdout: string, exitCode = 0): BoundedCommandResult => { const out = { text: stdout, receivedBytes: stdout.length, capturedBytes: stdout.length, limitBytes: 262144, truncated: false }; return { command: [], exitCode, durationMs: 1, stdout: out, stderr: { ...out, text: "" }, combined: { receivedBytes: stdout.length, capturedBytes: stdout.length, limitBytes: 266240, truncated: false } }; };
const pick = (id: string) => SETUP_STEPS.find((s) => s.id === id)!;

test("each picker parses valid input and rejects malformed input", () => {
  const c = ctx();
  expect(pick("system").parseChoice("local-cpu", c)).toBe("local-cpu");
  expect(() => pick("system").parseChoice("bad", c)).toThrow();
  expect(parseBrain({ id: "acp", command: ["hermes", "-p", "voice", "acp"] }, c).binary).toBe("hermes");
  expect(() => parseBrain({ id: "acp", command: "hermes -p voice acp" }, c)).toThrow();
  expect(() => parseBrain({ id: "acp", command: ["hermes", "$(id)"] }, c)).toThrow();
  expect(() => parseBrain({ id: "openai-compatible", baseUrl: "https://example.test/?token=x", model: "m" }, c)).toThrow();
  expect(() => parseBrain({ id: "claude-code", mode: "tab-inject" }, c)).toThrow();
  expect(parseBrain({ id: "claude-code", mode: "tab-inject" }, c, { localTerminal: true }).mode).toBe("tab-inject");
  expect(parseBoard({ id: "paperclip", allowBoard: true, companyId: "company_1" }, c, { env: {} }).companyId).toBe("company_1");
  for (const bad of ["a b", "a;rm", "$(id)", "x".repeat(81)]) expect(() => parseBoard({ id: "paperclip", allowBoard: true, companyId: bad }, c, { env: {} })).toThrow();
  expect(parseBoard({ id: "paperclip", allowBoard: true }, c, { env: {} })).toEqual({ id: "paperclip" });
  expect(() => parseBoard({ id: "paperclip" }, c, { env: {} })).toThrow("Allow task text to go to this board first");
  expect(parseBoard({ id: "none" }, c, { env: {} })).toEqual({ id: "none" });
  expect(parseSpeech("stt", { id: "wyoming", host: "192.168.1.2", port: 10300 }, c)).toMatchObject({ host: "192.168.1.2" });
  for (const bad of ["http://localhost", "bad host", "999.999.999.999", "x".repeat(254)]) expect(() => parseSpeech("stt", { id: "wyoming", host: bad, port: 10300 }, c)).toThrow();
  expect(() => parseSpeech("stt", { id: "wyoming", host: "localhost", port: 70000 }, c)).toThrow();
  expect(() => parseSpeech("stt", { id: "audiocpp" }, c)).toThrow();
  const noEnv = { env: {} };
  expect(parseSpeech("tts", { id: "elevenlabs", apiKey: "synthetic-key" }, c, noEnv).id).toBe("elevenlabs");
  expect(() => parseSpeech("tts", { id: "elevenlabs", apiKey: "" }, c, noEnv)).toThrow("ELEVENLABS_API_KEY");
  // A blank key is fine when the provider's variable is set: the daemon reads it from there.
  expect(parseSpeech("tts", { id: "elevenlabs", apiKey: "" }, c, { env: { ELEVENLABS_API_KEY: "synthetic-env-key" } })).toEqual({ id: "elevenlabs", cloud: true });
  expect(() => parseSpeech("tts", { id: "elevenlabs", apiKey: "x".repeat(1025) }, c, noEnv)).toThrow();
  expect(parseSpeech("stt", { id: "soniox", apiKey: "synthetic-key", model: "stt-rt-v5" }, c, noEnv)).toEqual({ id: "soniox", cloud: true, apiKey: "synthetic-key" });
  expect(parseSpeech("tts", { id: "soniox", apiKey: "synthetic-key", voice: "Iris" }, c, noEnv)).toEqual({ id: "soniox", cloud: true, apiKey: "synthetic-key", voice: "Iris" });
  expect(() => parseSpeech("stt", { id: "deepgram" }, c, noEnv)).toThrow("DEEPGRAM_API_KEY");
  // With a declared privacy mode (always, in the wizard), choosing a cloud engine adds the speech allowance.
  for (const mode of ["local", "cloud"] as const) {
    const p = { ...c, draft: { ...c.draft, privacy: { mode, allow: ["telegram"] } } } as typeof c;
    expect(contributeSpeech("tts", parseSpeech("tts", { id: "elevenlabs", apiKey: "synthetic-key" }, p, noEnv), p)).toEqual({
      tts: { backend: "elevenlabs", apiKey: "synthetic-key" },
      privacy: { mode, allow: ["telegram", "speech"] },
    });
    expect(contributeSpeech("stt", parseSpeech("stt", { id: "groq", apiKey: "synthetic-key", model: "whisper-large-v3" }, p, noEnv), p)).toEqual({
      stt: { backend: "groq", apiKey: "synthetic-key", model: "whisper-large-v3" },
      privacy: { mode, allow: ["telegram", "speech"] },
    });
    expect(() => parseSpeech("stt", { id: "wyoming", host: "192.168.1.2", port: 10300 }, p)).toThrow("Local speech engines keep audio on this machine");
    expect(parseSpeech("stt", { id: "wyoming", host: "127.0.0.1", port: 10300 }, p)).toMatchObject({ host: "127.0.0.1" });
    expect(parseSpeech("stt", { id: "wyoming", host: "127.0.0.2", port: 10300 }, p)).toMatchObject({ host: "127.0.0.2" });
    // A DNS name that merely starts with 127. can resolve anywhere.
    expect(() => parseSpeech("stt", { id: "wyoming", host: "127.example.com", port: 10300 }, p)).toThrow("Local speech engines keep audio on this machine");
  }
});

test("remote model list never reflects the supplied API key", async () => {
  const listed = await probeRemoteProviderModels({ id: "openai-compatible", baseUrl: "https://example.test/v1", apiKey: "synthetic-secret" }, {
    fetcher: (async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer synthetic-secret");
      return Response.json({ data: [{ id: "safe-model" }, { id: "synthetic-secret" }] });
    }) as typeof fetch,
  });
  expect(listed.models).toEqual(["safe-model"]);
});

test("brain and board detection use injected PATH and bounded runner", async () => {
  const calls: readonly string[][] = [];
  const detected = await detectBrain(ctx(), { which: (bin) => bin === "codex" ? "/usr/bin/codex" : null, runCommand: async (args, opts) => { (calls as string[][]).push([...args]); expect(opts?.timeoutMs).toBeLessThanOrEqual(1500); return command("codex 1.0"); } });
  expect(detected.installed.codex?.found).toBe(true); expect(detected.recommended).toBe("codex"); expect(calls[0]).toEqual(["/usr/bin/codex", "--version"]);
  const board = await detectBoard(ctx(), { which: (bin) => bin === "multica" ? "/bin/multica" : null, env: {} });
  expect(board.recommended).toBe("multica");
  expect(BOARD_COMMANDS.hermes.command).toEqual(["hermes", "kanban", "list", "--json"]);
  expect(contributeBoard(parseBoard({ id: "paperclip", allowBoard: true, companyId: "c1" }, ctx(), { env: {} })).notify?.kanban.command).toEqual(["paperclipai", "issue", "list", "-C", "c1", "--json"]);
  expect(contributeBoard(parseBoard({ id: "paperclip", allowBoard: true, companyId: "c1" }, ctx(), { env: {} })).notify?.kanban.task_command).toEqual(["paperclipai", "issue", "get", "-C", "c1"]);
  expect(contributeBoard(parseBoard({ id: "paperclip", allowBoard: true }, ctx(), { env: { PAPERCLIP_COMPANY_ID: "c1" } })).notify?.kanban.command).toEqual(["paperclipai", "issue", "list", "--json"]);
  expect((await probeBoard({ id: "hermes" }, { runCommand: async () => command('[{"id":"1","status":"todo"}]') })).message).toBe("Found 1 tasks");
  expect((await probeBoard({ id: "hermes" }, { runCommand: async () => command("not-json") })).ok).toBe(false);
});

test("speech options follow platform and venv/port status is informational", async () => {
  const deps = { exists: () => true, probePort: async () => false, checkout: "/repo" };
  const cloudStt = ["soniox", "deepgram", "openai", "groq", "mistral"];
  expect((await detectSpeech("stt", ctx("darwin"), deps)).options).toEqual(["faster-whisper", "mlx-whisper", "wyoming", ...cloudStt]);
  expect((await detectSpeech("tts", ctx("darwin"), deps)).options).toContain("mlx-audio");
  expect((await detectSpeech("stt", ctx("linux", true), deps)).options).toContain("audiocpp");
  expect((await detectSpeech("tts", ctx("linux", true), deps)).options).toContain("audiocpp");
  expect((await detectSpeech("tts", ctx("linux"), deps)).options).not.toContain("audiocpp");
  expect((await detectSpeech("stt", ctx("win32"), deps)).options).toEqual(["faster-whisper", "wyoming", ...cloudStt]);
  // Cloud options report only whether a key is present, never its value.
  const tts = await detectSpeech("tts", ctx("win32"), { ...deps, env: { SONIOX_API_KEY: "synthetic-secret" } });
  expect(tts.options).toContain("soniox");
  expect(tts.cloudSpeech.soniox).toMatchObject({ keyInEnv: true, apiKeyEnv: "SONIOX_API_KEY", defaultVoice: "Iris" });
  expect(tts.cloudSpeech.elevenlabs!.keyInEnv).toBe(false);
  expect(JSON.stringify(tts)).not.toContain("synthetic-secret");
  expect((await detectSpeech("tts", ctx("win32"), deps)).status.kokoro).toEqual({ installed: true, running: false });
});

test("CUDA audio.cpp choices pin the Nemotron and Pocket TTS models", () => {
  const cuda = ctx("linux", true);
  expect(contributeSpeech("stt", parseSpeech("stt", { id: "audiocpp" }, cuda))).toEqual({ stt: { backend: "audiocpp", port: 8092, model: "nemotron" } });
  expect(contributeSpeech("stt", parseSpeech("stt", { id: "audiocpp", streaming: true }, cuda))).toEqual({ stt: { backend: "audiocpp", port: 8092, model: "nemotron", streaming: true } });
  expect(contributeSpeech("tts", parseSpeech("tts", { id: "audiocpp" }, cuda))).toEqual({ tts: { backend: "audiocpp", port: 8092, model: "pocket-tts" } });
  expect(contributeSpeech("tts", parseSpeech("tts", { id: "pocket-tts" }, cuda))).toEqual({ tts: { backend: "pocket-tts" } });
  expect(() => parseSpeech("tts", { id: "audiocpp" }, ctx("darwin"))).toThrow();
});

test("audio.cpp installed, model, and loaded status drive CUDA recommendations", async () => {
  const root = "/fixture";
  const binary = audioCppLocalRuntimePaths(root).binary;
  const present = new Set([binary, audioCppModelPath(root, "stt"), audioCppModelPath(root, "tts")]);
  const deps = { checkout: root, exists: (path: string) => present.has(path), probePort: async (_host: string, port: number) => port === 8092,
    fetcher: (async (_url: RequestInfo | URL) => Response.json({ data: [{ id: "nemotron" }, { id: "pocket-tts" }] })) as typeof fetch };
  const stt = await detectSpeech("stt", ctx("linux", true), deps);
  const tts = await detectSpeech("tts", ctx("linux", true), deps);
  expect(stt.status.audiocpp).toEqual({ installed: true, running: true, modelPresent: true, modelLoaded: null, modelState: "listed" });
  expect(stt.recommended).toBe("audiocpp");
  expect(tts.recommended).toBe("audiocpp");
  present.delete(audioCppModelPath(root, "stt"));
  expect((await detectSpeech("stt", ctx("linux", true), deps)).recommended).toBe("faster-whisper");
  present.add(audioCppModelPath(root, "stt"));
  const wrongModel = { ...deps, fetcher: (async (_url: RequestInfo | URL) => Response.json({ data: [{ id: "other" }] })) as typeof fetch };
  expect((await detectSpeech("stt", ctx("linux", true), wrongModel)).recommended).toBe("faster-whisper");
  const offline = { ...deps, probePort: async () => false };
  const stopped = await detectSpeech("stt", ctx("linux", true), offline);
  expect(stopped.recommended).toBe("audiocpp");
  expect(stopped.status.audiocpp?.modelLoaded).toBeNull();
  const unverified = { ...deps, fetcher: (async (_url: RequestInfo | URL) => new Response("down", { status: 503 })) as typeof fetch };
  expect((await detectSpeech("stt", ctx("linux", true), unverified)).recommended).toBe("faster-whisper");
  present.delete(binary);
  expect((await detectSpeech("tts", ctx("linux", true), deps)).recommended).toBe("kokoro");
});

test("all picker contributions preserve defaults and round-trip through loadConfig", () => {
  const c = ctx(); let draft = c.draft;
  const choices: Record<string, unknown> = { brain: { id: "codex", allowCloud: true }, board: { id: "hermes", allowBoard: true }, stt: { id: "faster-whisper" }, tts: { id: "kokoro" } };
  for (const id of ["brain", "board", "stt", "tts"]) { const step = pick(id); const choice = step.parseChoice(choices[id], { ...c, draft }, { env: {} }); draft = mergeDraft(draft, step.contribute({ ...c, draft }, choice)); }
  expect(draft.brain.mode).toBe("subprocess");
  const home = mkdtempSync(join(tmpdir(), "cicero-pickers-"));
  try { writeFileSync(join(home, "config.yaml"), renderDraft(draft)); const loaded = loadConfig({}, { home }); expect(loaded.brain.backend).toBe("codex"); expect(loaded.llmBackend.backend).toBe("ollama"); expect(loaded.notify?.kanban?.preset).toBe("hermes"); }
  finally { rmSync(home, { recursive: true, force: true }); }
});

test("API state masks stored API keys", async () => {
  let handler: (req: Request) => Response | Promise<Response> = () => new Response();
  const serve = ((options: { fetch: typeof handler }) => { handler = options.fetch; return { port: 9999, stop() {} }; }) as unknown as typeof Bun.serve;
  const home = mkdtempSync(join(tmpdir(), "cicero-picker-server-"));
  const server = await startSetupServer({ home, serve, output: () => {}, systemDeps: { platform: () => "linux", arch: () => "x64", release: () => "6.8", which: () => null, exists: () => true, statfs: () => ({ bavail: 1, bsize: 1 }) as import("node:fs").StatsFs }, pickerDeps: { fetcher: (async (input: RequestInfo | URL) => String(input).includes("example.test") ? Response.json({ data: [{ id: "m" }, { id: "m2" }] }) : new Response("down", { status: 503 })) as typeof fetch, which: () => null, runCommand: async () => command("invalid-json") }, check: async () => [{ name: "config", level: "ok", detail: "synthetic-super-secret" }] });
  try {
    const send = (path: string, body?: object) => handler(new Request(`http://127.0.0.1:9999${path}`, { method: body ? "POST" : "GET", headers: { host: "127.0.0.1:9999", "x-cicero-setup-token": server.token, ...(body ? { "x-cicero-setup-csrf": "1" } : {}) }, body: body ? JSON.stringify(body) : undefined }));
    const listed = await (await send("/api/provider-models", { choice: { id: "openai-compatible", baseUrl: "https://example.test/v1", apiKey: "synthetic-super-secret" } })).json() as { models: string[] };
    expect(listed.models).toEqual(["m", "m2"]);
    const response = await send("/api/choice", { id: "brain", choice: { id: "openai-compatible", baseUrl: "https://example.test/v1", model: "m", apiKey: "synthetic-super-secret", allowCloud: true } });
    expect(response.status).toBe(200);
    expect(await response.text()).not.toContain("synthetic-super-secret");
    expect(await (await send("/api/state")).text()).not.toContain("synthetic-super-secret");
    const retained = await (await send("/api/choice", { id: "brain", choice: { id: "openai-compatible", baseUrl: "https://example.test/v1", model: "m2", apiKey: "", allowCloud: true } })).json() as { storedSecrets: { brain: boolean }; yaml: string };
    expect(retained.storedSecrets.brain).toBe(true);
    expect(retained.yaml).toContain("api_key: set");
    expect(await (await send("/api/check", {})).text()).not.toContain("synthetic-super-secret");
    await send("/api/step", { id: "brain" });
    const shortKey = await (await send("/api/choice", { id: "brain", choice: { id: "openai-compatible", baseUrl: "https://example.test/v1", model: "m", apiKey: "check", allowCloud: true } })).json() as { steps: { id: string }[]; selectedChoices: Record<string, string>; yaml: string };
    expect(shortKey.steps.map((step) => step.id)).toContain("check");
    expect(shortKey.selectedChoices.brain).toBe("openai-compatible");
    expect((await send("/api/step", { id: "check" })).status).toBe(200);
    expect(shortKey.yaml).toContain("api_key: set");
    await send("/api/step", { id: "board" });
    const failedProbe = await (await send("/api/choice", { id: "board", choice: { id: "hermes", allowBoard: true } })).json() as { detected: { probe: { ok: boolean } }; yaml: string };
    expect(failedProbe.detected.probe.ok).toBe(false);
    expect(failedProbe.yaml).not.toContain("kanban:");
  } finally { await server.stop(); rmSync(home, { recursive: true, force: true }); }
});

test("CUDA setup distinguishes an idle model from the wrong task without leaking server paths", async () => {
  const detect = (task: string) => detectSpeech("stt", ctx("linux", true), {
    exists: () => true, probePort: async () => true,
    fetcher: (async (_url: RequestInfo | URL) => Response.json({ data: [
      { id: "nemotron", task, mode: "offline", loaded: false, path: "synthetic-private-path" },
    ] })) as typeof fetch,
  });
  const idle = await detect("asr");
  expect(idle.recommended).toBe("audiocpp");
  expect(idle.status.audiocpp?.modelLoaded).toBe(false);
  expect(idle.status.audiocpp?.modelState).toBe("cold");
  expect(idle.status.audiocpp?.modelMode).toBe("offline");
  expect(JSON.stringify(idle)).not.toContain("synthetic-private-path");
  const mismatch = await detect("tts");
  expect(mismatch.status.audiocpp?.modelState).toBe("wrong-task");
  expect(mismatch.recommended).toBe("faster-whisper");
});

test("reopening Hear restores the local live captions choice independently of the running model", async () => {
  const context = ctx("linux", true);
  const deps = { probePort: async () => false, exists: () => true };
  const saved = new Map([["stt", { id: "audiocpp", streaming: true }]]);
  const first = await detectSpeech("stt", context, deps);
  expect(first.liveCaptions).toBe(false);
  const again = await detectSpeech("stt", { ...context, choices: saved }, deps);
  expect(again.liveCaptions).toBe(true);
});
