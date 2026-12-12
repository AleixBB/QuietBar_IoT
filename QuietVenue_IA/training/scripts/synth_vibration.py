#!/usr/bin/env python3
"""Fase 3 - Vibracion sintetica multimodal (stick-slip sincronizada con audio).

Para cada ventana de audio de 0.5 s genera 200 muestras x 3 ejes a 400 Hz
simulando un LIS3DH, y calcula 12 features identicas a las del firmware C.

Valida la sintesis con plots en synth_report/ y tests (tests/test_synth.py).
"""
import json
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
SR_AUDIO = 16000
WIN = 8000                 # 0.5 s a 16 kHz
ODR = 400                  # Hz, LIS3DH
N_SAMPLES = 200            # 0.5 s a 400 Hz
SIM_RATE = 4000            # Hz, integracion Euler
DT = 1.0 / SIM_RATE
SCALE_G = 2.0
QUANT_BITS = 10
NOISE_MG_RMS = 2.0
GRAVITY = 9.81

rng = np.random.default_rng(42)


# ---------------------------------------------------------------- modelo fisico
def stick_slip_batch(B: int, n_steps: int, rng) -> np.ndarray:
    """Simula B ventanas x 4 patas stick-slip vectorizadas (Euler, dt=0.25 ms).

    Devuelve aceleracion (B, n_steps, 4) en m/s^2."""
    m = rng.uniform(2, 6, size=(B, 4))
    mu_s = rng.uniform(0.4, 0.9, size=(B, 4))
    mu_k = mu_s * rng.uniform(0.5, 0.8, size=(B, 4))
    k = rng.uniform(1e4, 1e6, size=(B, 4))
    v_drag = rng.uniform(0.1, 1.0, size=(B, 4))
    phase = rng.uniform(0, 512, size=(B, 4))

    x = np.zeros((B, 4))
    v = v_drag.copy()
    stick = np.ones((B, 4), bool)
    a = np.zeros((B, n_steps, 4))
    for i in range(n_steps - 1):
        t = (i + phase) * DT
        floor_pos = v_drag * t
        rel = floor_pos - x
        f_spring = k * rel
        f_max = mu_s * m * GRAVITY
        # transicion stick->slip
        slip_now = stick & (np.abs(f_spring) > f_max)
        stick = stick & ~slip_now
        # en stick: pegado al piso
        v = np.where(stick, v_drag, v)
        x = np.where(stick, floor_pos, x)
        # en slip: rozamiento cinetico
        f_fric = mu_k * m * GRAVITY * np.sign(v_drag - v)
        acc = np.where(stick, 0.0, (f_spring - f_fric) / m)
        v = v + acc * DT
        x = x + v * DT
        a[:, i, :] = acc
        # transicion slip->stick
        back = (~stick) & (np.abs(v - v_drag) < 0.01 * v_drag) & \
               (np.abs(f_spring) < 0.9 * f_max)
        stick = stick | back
    return a


def audio_onset_gate(windows: np.ndarray, sr: int = SR_AUDIO):
    """Para cada ventana (B, 8000): mascara de onset por spectral flux y
    escala por RMS en banda 500-4000 Hz. Devuelve (B, n_frames) gate y scale."""
    B = len(windows)
    n_fft, hop = 512, 256
    n_frames = 1 + (WIN - n_fft) // hop
    win = np.hanning(n_fft)
    freqs = np.fft.rfftfreq(n_fft, 1 / sr)
    band = (freqs >= 500) & (freqs <= 4000)
    flux = np.zeros((B, n_frames))
    band_rms = np.zeros((B, n_frames))
    prev = None
    for i in range(n_frames):
        seg = windows[:, i * hop: i * hop + n_fft] * win
        mag = np.abs(np.fft.rfft(seg, axis=1))
        if prev is not None:
            flux[:, i] = np.sum(np.maximum(mag - prev, 0.0), axis=1)
        band_rms[:, i] = np.sqrt(np.mean(mag[:, band] ** 2, axis=1))
        prev = mag
    thr = flux.mean(axis=1, keepdims=True) + flux.std(axis=1, keepdims=True)
    onset = flux > thr
    scale = band_rms / (band_rms.max(axis=1, keepdims=True) + 1e-12)
    return onset, scale, n_frames, hop


def simulate_windows_audio_synced(audio_batch: np.ndarray, rng) -> np.ndarray:
    """Version por lotes de simulate_window_audio_synced. Entrada (B, 8000),
    salida (B, 200, 3) en g, con modelo LIS3DH."""
    from scipy.signal import resample_poly, firwin, lfilter
    B = len(audio_batch)
    n_sim = int(0.5 * SIM_RATE)
    acc_sim = stick_slip_batch(B, n_sim, rng)  # (B, n_sim, 4)
    onset, scale, n_frames, hop = audio_onset_gate(audio_batch)
    frame_of_step = np.clip((np.arange(n_sim) * DT * SR_AUDIO // hop).astype(int),
                            0, n_frames - 1)
    gate = onset[:, frame_of_step]            # (B, n_sim)
    sc = scale[:, frame_of_step]
    gated = acc_sim[:, :, :] * gate[:, :, None] * (0.3 + 0.7 * sc)[:, :, None]
    # sumar 4 patas distribuidas en 3 ejes
    acc = np.zeros((B, n_sim, 3))
    for leg in range(4):
        acc[:, :, leg % 3] += gated[:, :, leg] / 4
    # remuestreo 4000 -> 400 Hz con anti-aliasing a 200 Hz
    b = firwin(63, 200.0 / (SIM_RATE / 2))
    acc_f = np.stack([lfilter(b, 1.0, acc[:, :, ax]) for ax in range(3)], axis=2)
    acc_400 = resample_poly(acc_f, 1, 10, axis=1)[:, :N_SAMPLES, :]
    pad = N_SAMPLES - acc_400.shape[1]
    if pad > 0:
        acc_400 = np.pad(acc_400, ((0, 0), (0, pad), (0, 0)))
    acc_g = acc_400 / GRAVITY
    tilt = rng.uniform(-10, 10, size=(B, 3)) * np.pi / 180
    g_off = np.stack([np.sin(tilt[:, 0]), np.sin(tilt[:, 1]),
                      np.cos(tilt[:, 0]) * np.cos(tilt[:, 1])], axis=1)
    acc_g = acc_g + g_off[:, None, :]
    acc_g += rng.normal(0, NOISE_MG_RMS / 1000.0, size=acc_g.shape)
    acc_g = np.clip(acc_g, -SCALE_G, SCALE_G)
    levels = 2 ** QUANT_BITS
    acc_q = np.round(acc_g / (2 * SCALE_G) * (levels - 1)) * (2 * SCALE_G) / (levels - 1)
    return np.clip(acc_q, -SCALE_G, SCALE_G).astype(np.float32)


def simulate_window_audio_synced(audio: np.ndarray, sr: int = SR_AUDIO) -> np.ndarray:
    """Envoltorio de 1 ventana sobre la version por lotes."""
    return simulate_windows_audio_synced(audio[None].astype(np.float32), rng)[0]


def simulate_window_noise(missing: bool) -> np.ndarray:
    """Clases no-arrastre: ruido ambiental leve, o vector cero si missing."""
    if missing:
        return np.zeros((N_SAMPLES, 3), np.float32)
    a = rng.normal(0, 0.005, size=(N_SAMPLES, 3))  # 5 mg RMS ruido ambiental
    tilt = rng.uniform(-10, 10, size=3) * np.pi / 180
    g_off = np.array([np.sin(tilt[0]), np.sin(tilt[1]),
                      np.cos(tilt[0]) * np.cos(tilt[1])])
    a += g_off
    a = np.clip(a, -SCALE_G, SCALE_G)
    levels = 2 ** QUANT_BITS
    a = np.round(a / (2 * SCALE_G) * (levels - 1)) * (2 * SCALE_G) / (levels - 1)
    return np.clip(a, -SCALE_G, SCALE_G).astype(np.float32)


# ---------------------------------------------------------------- features (12)
def vib_features(acc: np.ndarray) -> np.ndarray:
    """12 features identicas al firmware C:
    RMS eje (3), std eje (3), pico |jerk| eje (3),
    energia |a| en bandas 0-25, 25-100, 100-200 Hz (3)."""
    assert acc.shape == (N_SAMPLES, 3)
    rms = np.sqrt(np.mean(acc ** 2, axis=0))
    std = np.std(acc, axis=0)
    jerk = np.abs(np.diff(acc, axis=0)).max(axis=0)
    mag = np.linalg.norm(acc, axis=1)
    spec = np.abs(np.fft.rfft(mag * np.hanning(len(mag))))
    freqs = np.fft.rfftfreq(len(mag), 1 / ODR)
    e_bands = []
    for lo, hi in [(0, 25), (25, 100), (100, 200)]:
        m = (freqs >= lo) & (freqs < hi)
        e_bands.append(np.sum(spec[m] ** 2))
    return np.concatenate([rms, std, jerk, np.array(e_bands)]).astype(np.float32)


# ---------------------------------------------------------------- validacion
def validate(out_dir: Path, sample_windows: dict) -> None:
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt

    out_dir.mkdir(parents=True, exist_ok=True)
    # 1) espectrograma audio + traza acelerometro superpuestos (10 ventanas arrastre)
    drag_items = [k for k in sample_windows if sample_windows[k][2] == "arrastre"][:10]
    for idx, key in enumerate(drag_items):
        audio, acc, _ = sample_windows[key]
        fig, axes = plt.subplots(2, 1, figsize=(10, 6), sharex=True)
        t_a = np.arange(len(audio)) / SR_AUDIO
        axes[0].specgram(audio, NFFT=512, Fs=SR_AUDIO, noverlap=256)
        axes[0].set_ylabel("Hz"); axes[0].set_title(f"Audio espectrograma - {key}")
        t_v = np.arange(N_SAMPLES) / ODR
        axes[1].plot(t_v, acc[:, 0], label="x")
        axes[1].plot(t_v, acc[:, 1], label="y")
        axes[1].plot(t_v, acc[:, 2], label="z")
        axes[1].set_ylabel("g"); axes[1].set_xlabel("s")
        axes[1].set_title("Acelerometro sintetico (onsets alineados)")
        axes[1].legend()
        fig.tight_layout()
        fig.savefig(out_dir / f"compare_{idx:02d}_{key}.png", dpi=110)
        plt.close(fig)

    # 2) histograma de espectro sintetico vs referencia de movil (si existe)
    ref_dir = ROOT / "data" / "phone_reference"
    synth_spec = []
    for key in drag_items:
        acc = sample_windows[key][1]
        mag = np.linalg.norm(acc, axis=1)
        synth_spec.append(np.abs(np.fft.rfft(mag * np.hanning(len(mag)))))
    synth_spec = np.mean(synth_spec, axis=0)
    freqs = np.fft.rfftfreq(N_SAMPLES, 1 / ODR)
    fig, ax = plt.subplots(figsize=(8, 5))
    ax.semilogy(freqs, synth_spec, label="sintetico (arrastre)")
    ref_files = list(ref_dir.glob("*.csv")) if ref_dir.exists() else []
    if ref_files:
        import pandas as pd
        ref = pd.read_csv(ref_files[0])
        cols = [c for c in ref.columns if c.lower() in ("x", "y", "z", "ax", "ay", "az")]
        if len(cols) >= 3:
            mag = np.linalg.norm(ref[cols[:3]].to_numpy(), axis=1)
            sr_ref = 400
            spec = np.abs(np.fft.rfft(mag * np.hanning(len(mag))))
            fr = np.fft.rfftfreq(len(mag), 1 / sr_ref)
            ax.semilogy(fr, spec, label="referencia movil")
    else:
        print("[aviso] data/phone_reference/ no existe: se omite referencia real, se continua.")
    ax.set_xlabel("Hz"); ax.set_ylabel("|FFT| |a|"); ax.legend()
    fig.tight_layout()
    fig.savefig(out_dir / "spectrum_hist.png", dpi=110)
    plt.close(fig)
    print(f"Validacion guardada en {out_dir}")


def main() -> None:
    print("Fase 3: la sintesis se ejecuta por ventana desde build_dataset.py. "
          "Usa tests/test_synth.py para las validaciones unitarias y "
          "este modulo para generar ventanas de ejemplo.")
    # generar 10 ventanas de ejemplo para el reporte
    demo = {}
    for i in range(10):
        audio = rng.normal(0, 0.05, WIN).astype(np.float32)
        # anadir eventos de scrape sintéticos para forzar onsets
        for onset in rng.integers(500, WIN - 500, size=3):
            seg = slice(onset, onset + 400)
            audio[seg] += rng.normal(0, 0.3, 400) * np.hanning(400)
        acc = simulate_window_audio_synced(audio)
        demo[f"demo_{i:02d}"] = (audio, acc, "arrastre")
    validate(ROOT / "synth" / "synth_report", demo)
    with open(ROOT / "synth" / "synth_report" / "demo_features.json", "w") as f:
        json.dump({k: vib_features(v[1]).tolist() for k, v in demo.items()}, f, indent=1)


if __name__ == "__main__":
    main()
