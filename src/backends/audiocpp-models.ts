import { discardResponseBody, readBoundedJson } from "./http-transfer";

export interface AudioCppSelection {
  role: "stt" | "tts";
  model: string;
  live: boolean;
}

export function audioCppSelection(
  role: AudioCppSelection["role"],
  config: { model?: string; streaming?: boolean },
): AudioCppSelection {
  const live = role === "stt" && config.streaming === true;
  return { role, live, model: config.model ?? (role === "tts" ? "pocket-tts" : live ? "nemotron" : "qwen3-asr") };
}

export interface AudioCppCheck {
  state: "unreachable" | "invalid" | "missing" | "wrong-task" | "wrong-mode" | "listed" | "cold" | "loaded";
  detail: string;
  revision?: string;
  mode?: "offline" | "streaming";
}

export function audioCppUsable(check: AudioCppCheck | AudioCppCheck["state"]): boolean {
  // A lazy model loads on first use. Do not prevent the request that warms it.
  const state = typeof check === "string" ? check : check.state;
  return state === "listed" || state === "loaded" || state === "cold";
}

type Row = { id?: unknown; mode?: unknown; task?: unknown; loaded?: unknown };

function evaluate(models: unknown, selection: AudioCppSelection): AudioCppCheck {
  if (models === undefined) return { state: "unreachable", detail: "model endpoint unreachable" };
  const rows = (models as { data?: unknown } | null)?.data;
  const invalid: AudioCppCheck = { state: "invalid", detail: "could not verify the model list" };
  if (!Array.isArray(rows) || rows.length > 1024) return invalid;
  const matches = rows.filter((row: Row | null) => row?.id === selection.model);
  if (!matches.length) return { state: "missing", detail: "selected model is missing from /v1/models" };
  if (matches.length !== 1) return invalid;
  const { task, mode, loaded } = matches[0] as Row;
  // Older endpoints can list IDs alone. Never print arbitrary metadata or paths.
  if ((task !== undefined && typeof task !== "string") ||
      (loaded !== undefined && typeof loaded !== "boolean") ||
      (mode !== undefined && mode !== "offline" && mode !== "streaming")) return invalid;
  if (task !== undefined && (selection.role === "stt" ? task !== "asr" : !["tts", "clon", "vdes"].includes(task))) {
    return { state: "wrong-task", detail: selection.role === "stt" ? "selected model needs task: asr" : "selected model cannot synthesize speech" };
  }
  if (selection.live && mode === "offline") {
    return { state: "wrong-mode", mode, detail: "model is in offline mode · live STT requires mode: streaming" };
  }
  const suffix = mode ? ` · ${mode} mode` : selection.live ? " · live mode unverified" : "";
  if (loaded === false) return { state: "cold", mode, detail: "registered, currently unloaded" + suffix };
  if (loaded === true) return { state: "loaded", mode, detail: "loaded" + suffix };
  return { state: "listed", mode, detail: "listed, load state unknown" + suffix };
}

async function requestJson(url: string, timeoutMs: number, fetcher: typeof fetch, limit: number): Promise<unknown> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const request = (async () => {
      const response = await fetcher(url, { signal: controller.signal, redirect: "error" });
      if (!response.ok) {
        await discardResponseBody(response);
        return undefined;
      }
      // Distinguish an invalid 200 from an absent local service that the daemon can launch.
      return readBoundedJson<unknown>(response, limit).catch(() => null);
    })();
    return await Promise.race([request, new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), timeoutMs);
    })]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

/** Share one bounded snapshot per endpoint within a single diagnostic run. */
export function createAudioCppInspector(timeoutMs: number, includeBuild = false, fetcher = fetch) {
  const snapshots = new Map<string, Promise<[unknown, unknown]>>();
  return async (base: string, selection: AudioCppSelection): Promise<AudioCppCheck> => {
    let snapshot = snapshots.get(base);
    if (!snapshot) {
      snapshot = Promise.all([
        requestJson(base + "/v1/models", timeoutMs, fetcher, 256 * 1024),
        includeBuild ? requestJson(base + "/health", Math.min(timeoutMs / 2, 750), fetcher, 8192) : undefined,
      ]);
      snapshots.set(base, snapshot);
    }
    const [models, health] = await snapshot;
    const check = evaluate(models, selection);
    const git = (health as { git?: unknown } | null)?.git;
    if (typeof git === "string" && /^[a-f0-9]{7,40}$/i.test(git)) {
      check.revision = git;
      check.detail += ` · running ${git}`;
    }
    return check;
  };
}
