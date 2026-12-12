import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { withVoxLockReplay } from "../../bench/stt/voxlock-replay";

const clips = [{ name: "cmd", path: "input.wav", reference: "run tests", expectedTerms: ["tests"], durationSec: 1 }];
const options = { enrollment: "held-out.wav", modelDir: "onnx", venv: "env" };

test("a paired replay preserves references and cleans up even if scoring fails", async () => {
  let dir = "";
  await expect(withVoxLockReplay(clips, options, async (filtered, stats) => {
    expect(filtered[0]).toEqual({ ...clips[0], path: join(dir, "0.wav") });
    expect(stats).toContain("25");
    throw new Error("scorer failed");
  }, async (command, opts) => {
    dir = command.at(-1)!;
    expect(opts?.timeoutMs).toBeGreaterThan(0);
    expect(opts?.stdin).not.toContain("run tests");
    await Bun.write(join(dir, "0.wav"), new Uint8Array(32044));
    return { exitCode: 0, stdout: { text: '{"push_p95_ms":25,"overrun_ms":0,"rtf":0.5}' } };
  })).rejects.toThrow("scorer failed");
  expect(existsSync(dir)).toBe(false);
});

test("failed isolation never passes unfiltered clips to the scorer", async () => {
  let scored = false;
  await expect(withVoxLockReplay(clips, options, async () => { scored = true; },
    async () => ({ exitCode: 1, stdout: { text: "" } }))).rejects.toThrow("VoxLock");
  expect(scored).toBe(false);
});
