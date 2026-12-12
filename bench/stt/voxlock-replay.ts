import { lstat, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveVenvPython } from "../../src/platform/python";
import { runBoundedCommand, type BoundedCommandOptions } from "../../src/process/bounded-command";
import type { Clip } from "./types";

export interface ReplayOptions { enrollment: string; modelDir: string; venv: string }
type Runner = (command: string[], opts: BoundedCommandOptions) => Promise<{ exitCode: number; stdout: { text: string } }>;

/** One warmed worker for the whole corpus. The scorer owns no enrollment data. */
export async function withVoxLockReplay(
  clips: Clip[], options: ReplayOptions, score: (filtered: Clip[], stats: string) => Promise<void>,
  run: Runner = runBoundedCommand,
): Promise<void> {
  const seconds = clips.reduce((sum, clip) => sum + clip.durationSec, 0);
  if (!clips.length || clips.length > 100 || !(seconds > 0 && seconds <= 600)) {
    throw new Error("VoxLock replay requires 1–100 clips totaling at most ten minutes");
  }
  const directory = await mkdtemp(join(tmpdir(), "cicero-voxlock-"));
  try {
    const result = await run([
      resolveVenvPython(options.venv), "-I", join(import.meta.dir, "voxlock_replay.py"),
      options.modelDir, options.enrollment, directory,
    ], {
      stdin: JSON.stringify(clips.map(clip => clip.path)), stdinLimitBytes: 256 * 1024,
      timeoutMs: 30_000 + Math.ceil(seconds * 2_000), outputLimitBehavior: "error",
    });
    if (result.exitCode !== 0) {
      throw new Error("VoxLock replay failed. Check the Python environment, int8 models, 16 kHz PCM clips and held-out enrollment.");
    }
    const { push_p95_ms, overrun_ms, rtf } = JSON.parse(result.stdout.text);
    if (![push_p95_ms, overrun_ms, rtf].every(n => Number.isFinite(n) && n >= 0)) {
      throw new Error("Invalid VoxLock timing data");
    }
    const filtered = clips.map((clip, index) => ({ ...clip, path: join(directory, index + ".wav") }));
    for (const clip of filtered) {
      const info = await lstat(clip.path);
      if (!info.isFile() || info.size !== 44 + Math.round(clip.durationSec * 16000) * 2) {
        throw new Error("Invalid VoxLock output");
      }
    }
    await score(filtered, `VoxLock int8 · 40 ms chunks · p95 push ${push_p95_ms} ms · worst end lag ${overrun_ms} ms · processing RTF ${rtf}`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
