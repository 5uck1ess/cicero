import { expect, test } from "bun:test";
import { audioCppSelection, createAudioCppInspector } from "../../src/backends/audiocpp-models";

const base = "http://audio.example.test";
const live = audioCppSelection("stt", { streaming: true });

test("legacy ID-only lists remain usable without claiming verified live mode or build", async () => {
  const inspect = createAudioCppInspector(200, true, (async (url: string) => url.endsWith("/health")
    ? Response.json({ git: "synthetic-private-data" })
    : Response.json({ data: [{ id: "nemotron", path: "synthetic-private-data" }] })) as unknown as typeof fetch);
  const result = await inspect(base, live);
  expect(result.state).toBe("listed");
  expect(result.mode).toBeUndefined();
  expect(result.detail).toContain("live mode unverified");
  expect(JSON.stringify(result)).not.toContain("synthetic-private-data");
});

test("rejects invalid, ambiguous and oversized audio.cpp model listings", async () => {
  for (const response of [
    Response.json({ data: [{ id: "nemotron" }, { id: "nemotron" }] }),
    Response.json({ data: [{ id: "nemotron", loaded: "false" }] }),
    Response.json({ data: [{ id: "nemotron", mode: "unexpected" }] }),
    Response.json({ data: [{ id: "nemotron", path: "X".repeat(256 * 1024) }] }),
    new Response("synthetic-private-data"),
  ]) {
    const inspect = createAudioCppInspector(200, false, (async (_url: RequestInfo | URL) => response) as typeof fetch);
    expect((await inspect(base, live)).state).toBe("invalid");
  }
});

test("slow build discovery cannot hide a verified model or outlast the probe deadline", async () => {
  let aborted = false;
  const inspect = createAudioCppInspector(80, true, (async (url: string, init: RequestInit) => {
    if (url.endsWith("/v1/models")) return Response.json({ data: [
      { id: "nemotron", task: "asr", mode: "streaming", loaded: true },
    ] });
    init.signal!.addEventListener("abort", () => { aborted = true; });
    return new Promise<Response>(() => {});
  }) as unknown as typeof fetch);
  const result = await inspect(base, live);
  expect(result.state).toBe("loaded");
  expect(result.revision).toBeUndefined();
  expect(aborted).toBe(true);
});
