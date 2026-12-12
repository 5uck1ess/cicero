# STT bench

Compare transcription backends empirically — the way Pocket-TTS was picked, not by guessing. Reports **WER** (accuracy), **latency** (cold + warm), and **RTF** (real-time factor) per candidate.

## Run

```bash
bun run bench:stt
# or with flags:
bun run bench/stt-bench.ts --clips bench/stt/clips --candidates bench/stt/candidates.json --runs 3
# opt-in identifier accuracy (offline; use your own private manifest):
bun run bench/stt-bench.ts --terms /private/path/expected-terms.json
```

The optional `--terms` file is JSON keyed by clip basename, for example
`{"clips":{"clip1":["Cicero","TypeGPU"]}}`. For each successfully
transcribed clip, the report counts expected terms found as whole words or
contiguous phrases after the same case and punctuation normalization as WER.
It reports the aggregate term hit percentage alongside WER. Missing clip entries
add no terms; a row with no expected terms shows `n/a`. The manifest is read
locally and is never sent to a provider. Keep private identifiers and real
voice clips out of the repository.

A completed empty transcript counts as all words deleted on a speech clip
and as a correct result on an empty reference. Missing terminal events,
malformed streaming results and provider failures count as errors. Each clip
must finish every run to score. The first run determines accuracy.

## 1. Add clips

Drop test audio in `bench/stt/clips/` as **`name.wav` + `name.txt`** (the `.txt` is the ground-truth transcript). Clips are git-ignored — they're your data.

**Capturing real clips from live use:** start the daemon with `CICERO_STT_TAP=<dir>` and every live utterance is teed into that directory — the exact WAV the STT provider received plus a `.json` sidecar (engine, transcript, timing). Talk to Cicero normally for a day, then replay the captured WAVs through other backends for a same-audio comparison on your real voice, mic, and room — the thing synthetic clips can't measure. Capture is bounded (oversized clips skipped, directory pruned to ~1000 utterances) and off unless the variable is set. The captures contain your actual voice and words — point the tap somewhere private (e.g. `~/.cicero/stt-tap`), never at a committed path.

- Use **real conversational speech** at 16 kHz mono if you can — that's what Cicero feeds STT.
- A handful of 5–15s clips covering your accent, jargon, and a noisy one is plenty to separate the field.
- Good public source: LibriSpeech `test-clean` samples (each comes with a transcript).

## 2. Pick candidates

Copy `candidates.example.json` → `candidates.json` and edit. Three kinds:

- **`provider`** — an integrated Cicero backend (`mlx-whisper`, `faster-whisper`). Its server must already be running (the bench health-checks and skips it if down).
- **`command`** — any CLI model not yet wired into Cicero (Kyutai, parakeet-mlx, Moonshine). It must print **only the transcript** to stdout; `{audio}` is replaced with the WAV path. This is how you compare a candidate *before* writing a full backend for it.
- **`stream`** — an audio.cpp model driven over `POST /v1/audio/transcriptions/live`: PCM fed up a chunked request body at real-time pace, SSE deltas timed as they arrive. The only kind that measures streaming time-to-final. Needs a `mode: "streaming"` model and an audio.cpp build with that endpoint (upstream PR #144).

The example file carries templates under `_templates` for the June-2026 research picks and the audio.cpp seats — install the model, fix the command to match its CLI, and move the entry into the `candidates` array. (Only `candidates` is read; anything else in the file is ignored, so templates can sit there indefinitely.)

**Point audio.cpp candidates at an isolated server, not the live seat.** Both `command` and `stream` candidates hold the model lock for the whole run; aimed at the seat Cicero is using, they will stall your voice loop.

## What it measures — and what it doesn't

- ✅ **WER** vs your references (normalized: case/punctuation-insensitive).
- ✅ **Latency**: cold (first run, includes model load) vs warm (median of the rest).
- ✅ **RTF** = warm transcribe time ÷ audio duration; `< 1` is faster than real-time.
- ✅ **Streaming time-to-final** (`stream` candidates only) — time to the first partial, how many partials landed *while the audio was still uploading*, and when the final transcript arrived relative to the end of the audio. Reported in its own table: a real-time feed spends at least the clip's duration by construction, so its wall-clock is not comparable to a batch latency.
- ❌ **Your room and your mic.** Every clip here is a recording, replayed. Streaming timings tell you whether a model emits during capture; they say nothing about how it copes with a noisy room, a far mic, or a false VAD cut. Confirm the shortlist live.

Whether partials arrive during capture is a property of the **model**, not the endpoint. A model that buffers internally reports `n/a` first delta and `0` deltas during audio — that is the real answer, and it means streaming buys you only the emission tail.

**Cost warning:** a real-time `stream` run takes at least the total clip duration per run. 75 s of clips × 3 runs ≈ 4 minutes per candidate before the model does any work. Set `"pace": "fast"` to check a model responds at all — but the resulting timings are not streaming latencies and shouldn't be quoted as any.

Results print to the console and write to `bench/stt/last-results.md`, plus a run-stamped copy under `bench/stt/results/` (both git-ignored). `last-results.md` is **overwritten every run** — keep notes and merged comparisons somewhere else.

## Optional enrolled VoxLock comparison

This is a local replay experiment. It does not change the daemon or enable
recording. The benchmark sends **both the original and filtered clips** to
each configured candidate. Use isolated local candidates for private audio.
The worker reads the enrollment locally and never uses automatic enrollment.

Use Python 3.11 and a local copy of the VoxLock 1.1.0 int8 weights. The
following provisioning step downloads the package and its models. The
replay itself requires both ONNX files locally and never downloads weights.

```bash
uv venv .venv-voxlock --python 3.11
uv pip install --python .venv-voxlock 'voxlock==1.1.0'
.venv-voxlock/bin/python -c 'import voxlock; print(voxlock.download("int8"))'
```

On Windows use `.venv-voxlock/Scripts/python.exe`. Supply the printed
directory containing `enroll.onnx` and `chunk_int8.onnx` below.
Use `--voxlock-venv` to select a different virtual environment.

```bash
bun run bench:stt --clips /private/test-clips --runs 1 \
  --candidates /private/local-candidates.json \
  --voxlock-enroll /private/held-out.wav \
  --voxlock-model-dir /path/to/onnx
```

- Use 16 kHz mono PCM16 WAVs. Supply a separate authorized 3–5 second
  enrollment from another recording session. The model uses the first
  three seconds, so start with speech. Keep this file outside the clips
  directory. The worker rejects an exact copy of the enrollment in a clip,
  but cannot identify overlapping speech underneath noise or a mixture.
- Use 1–100 clips of 40 ms to 60 seconds each, at most ten minutes total.
  Include clean speech, competing voices, short corrections and background
  speech alone. Write only the intended speaker's words in the matching
  `.txt` files. Leave the reference empty for background-only clips.
- One CPU worker opens a fresh enrolled stream for each clip and feeds
  40 ms chunks at real-time pace. It flushes the tail once. The benchmark
  removes temporary filtered WAVs after scoring or error. Any missing or
  failed result invalidates the comparison.
- The comparison reports word-weighted target WER, deleted target words and
  background-only clips with any recognized words. The usual candidate table
  still averages per-clip WER, including background clips. Use `--terms` to
  check important identifiers separately.
- Push p95 measures filter calls. Worst end lag measures elapsed time past
  the last scheduled sample including flush. Processing RTF includes stream
  creation and inference and excludes pacing sleeps and model loading.
  Recognition runs afterward. These numbers do not measure simultaneous
  STT and TTS load, false interruptions or time to audible reply.
