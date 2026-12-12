"""Model-free contracts for the optional enrolled speaker benchmark."""
import sys
import unittest
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "bench" / "stt"))
from voxlock_replay import replay


class Stream:
    def __init__(self):
        self.chunks = []
        self.flushes = 0

    def push(self, samples):
        self.chunks.append(len(samples))
        return samples

    def flush(self):
        self.flushes += 1
        return np.zeros(256, dtype=np.float32)


class Model:
    def __init__(self):
        self.streams = []

    def stream(self, enrollment):
        self.enrolled = enrollment
        self.streams.append(Stream())
        return self.streams[-1]


class EnrolledReplay(unittest.TestCase):
    def test_independent_streams_preserve_duration_and_flush_once(self):
        model = Model()
        reference = np.full(48000, 0.12, dtype=np.float32)
        audio = np.linspace(-0.9, 0.9, 1345, dtype=np.float32)
        now = [0.0]
        for _ in range(2):
            result, stats = replay(model, reference, audio, clock=lambda: now[0],
                                   sleep=lambda dt: now.__setitem__(0, now[0] + dt))
            np.testing.assert_array_equal(result, audio)
            self.assertEqual(stats["overrun_ms"], 0)
        self.assertAlmostEqual(now[0], 2 * len(audio) / 16000)
        self.assertEqual(len(model.streams), 2)
        for stream in model.streams:
            self.assertEqual(stream.chunks, [640, 640, 65])
            self.assertEqual(stream.flushes, 1)

    def test_enrollment_is_exactly_three_seconds_for_the_int8_graph(self):
        model = Model()
        reference = np.linspace(-0.2, 0.5, 56000, dtype=np.float32)
        replay(model, reference, np.zeros(640, dtype=np.float32), sleep=lambda dt: None)
        np.testing.assert_array_equal(model.enrolled, reference[:48000])

    def test_rejects_enrollment_from_scored_clip_and_silence(self):
        reference = np.linspace(-0.5, 0.5, 48000, dtype=np.float32)
        for sample in (reference, np.zeros_like(reference)):
            with self.assertRaises(ValueError):
                replay(Model(), sample, np.concatenate((np.ones(640, dtype=np.float32), reference)))

    def test_invalid_filter_output_never_reuses_input(self):
        stream = Stream()
        stream.push = lambda chunk: np.full_like(chunk, np.nan)
        model = Model()
        model.stream = lambda sample: stream
        with self.assertRaises(ValueError):
            replay(model, np.full(48000, 0.05, dtype=np.float32),
                   np.ones(640, dtype=np.float32), sleep=lambda dt: None)
