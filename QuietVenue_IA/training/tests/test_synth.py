#!/usr/bin/env python3
"""Tests unitarios de la sintesis de vibracion (Fase 3). Deben estar en verde."""
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
from synth_vibration import (N_SAMPLES, SCALE_G, simulate_window_audio_synced,
                             simulate_window_noise, vib_features)

rng = np.random.default_rng(0)


def test_no_excede_2g():
    for i in range(20):
        audio = rng.normal(0, 0.1, 8000).astype(np.float32)
        acc = simulate_window_audio_synced(audio)
        assert acc.shape == (N_SAMPLES, 3)
        assert np.abs(acc).max() <= SCALE_G + 1e-6, f"clip excede +-2g: {np.abs(acc).max()}"


def test_longitud_exacta():
    acc = simulate_window_audio_synced(rng.normal(0, 0.05, 8000).astype(np.float32))
    assert acc.shape == (200, 3), acc.shape


def test_missing_es_cero():
    acc = simulate_window_noise(missing=True)
    assert np.all(acc == 0.0)


def test_features_finitas():
    for i in range(10):
        audio = rng.normal(0, 0.1, 8000).astype(np.float32)
        acc = simulate_window_audio_synced(audio)
        f = vib_features(acc)
        assert f.shape == (12,)
        assert np.all(np.isfinite(f)), f


if __name__ == "__main__":
    test_no_excede_2g(); print("PASS test_no_excede_2g")
    test_longitud_exacta(); print("PASS test_longitud_exacta")
    test_missing_es_cero(); print("PASS test_missing_es_cero")
    test_features_finitas(); print("PASS test_features_finitas")
    print("TODOS LOS TESTS EN VERDE")
