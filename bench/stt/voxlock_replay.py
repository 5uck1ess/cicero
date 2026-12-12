"""Offline enrolled replay worker. Invoked by the Bun STT benchmark only."""
import json
import math
import os
import sys
import time
import wave
from pathlib import Path

import numpy as np

RATE = 16000
CHUNK = 640  # 40 ms
MAX_CLIP_SECONDS = 60


def read_pcm(path):
    if path.is_symlink() or not path.is_file() or path.stat().st_size > 2_000_000:
        raise ValueError("invalid replay file")
    with wave.open(str(path), "rb") as source:
        frames = source.getnframes()
        if (source.getframerate(), source.getnchannels(), source.getsampwidth()) != (RATE, 1, 2):
            raise ValueError("expected 16 kHz mono PCM16")
        if not CHUNK <= frames <= MAX_CLIP_SECONDS * RATE:
            raise ValueError("invalid clip duration")
        data = source.readframes(frames)
        if len(data) != frames * 2:
            raise ValueError("truncated input")
    return np.frombuffer(data, dtype="<i2").astype(np.float32) / 32768


def replay(model, reference, audio, *, clock=time.monotonic, sleep=time.sleep):
    if not 3 * RATE <= len(reference) <= 5 * RATE:
        raise ValueError("expected a separate 3–5 s speech sample")
    # The int8 attention graph requires exactly 298 enrollment frames.
    reference = reference[:3 * RATE]
    if np.max(np.abs(reference)) < 0.001:
        raise ValueError("silent enrollment")
    if reference.tobytes() in audio.tobytes():
        raise ValueError("enrollment appears in a scored clip")

    started = clock()
    stream = model.stream(reference)
    push_ms = []
    output = []
    busy = clock() - started
    for offset in range(0, len(audio), CHUNK):
        chunk = audio[offset:offset + CHUNK]
        # Follow the original sample clock. Slow inference accumulates lag.
        target = started + (offset + len(chunk)) / RATE
        delay = target - clock()
        if delay > 0:
            sleep(delay)
        before = clock()
        output.append(stream.push(chunk))
        elapsed = clock() - before
        busy += elapsed
        push_ms.append(elapsed * 1000)
    before = clock()
    output.append(stream.flush())
    finished = clock()
    busy += finished - before
    filtered = np.concatenate(output)[:len(audio)]
    if filtered.shape != audio.shape or not np.isfinite(filtered).all():
        raise ValueError("invalid isolated signal")
    return filtered, {
        "push_ms": push_ms,
        "overrun_ms": round(max(0, finished - target) * 1000, 3),
        "busy": busy,
    }


def main():
    from voxlock import VoxLock

    model_dir, enrollment, out = map(Path, sys.argv[1:])
    if not all((model_dir / name).is_file() for name in ("enroll.onnx", "chunk_int8.onnx")):
        raise ValueError("missing int8 weights")
    paths = json.loads(sys.stdin.buffer.read(262145))
    if not isinstance(paths, list) or not 1 <= len(paths) <= 100:
        raise ValueError("invalid replay list")
    reference = read_pcm(enrollment)
    model = VoxLock(model_dir=str(model_dir), precision="int8", threads=2)
    push_ms = []
    total = busy = overrun = 0
    for index, path in enumerate(paths):
        audio = read_pcm(Path(path))
        total += len(audio)
        if total > 600 * RATE:
            raise ValueError("replay duration exceeds ten minutes")
        filtered, stats = replay(model, reference, audio)
        push_ms.extend(stats["push_ms"])
        overrun = max(overrun, stats["overrun_ms"])
        busy += stats["busy"]
        with (out / f"{index}.wav").open("xb") as file, wave.open(file, "wb") as dest:
            dest.setparams((1, 2, RATE, len(filtered), "NONE", "not compressed"))
            dest.writeframes(np.clip(np.rint(filtered * 32768), -32768, 32767).astype("<i2").tobytes())
    print(json.dumps({
        "push_p95_ms": round(sorted(push_ms)[math.ceil(0.95 * len(push_ms)) - 1], 2),
        "overrun_ms": overrun,
        "rtf": round(busy * RATE / total, 3),
    }))


if __name__ == "__main__":
    os.umask(0o077)
    main()
