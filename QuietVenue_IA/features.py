#!/usr/bin/env python3
"""Features y postproceso de Quiet Venue M1 — réplica exacta del entrenamiento
(reference/build_dataset.py, reference/synth_vibration.py) y del firmware
(reference/tinyml_firmware.cpp).

Constantes desde model/model_params.json (fuente única). El banco mel de
respaldo se parsea de model/mel_bank.h si librosa no está instalado.

NOTA sobre cuantización: los SCALE/ZERO_POINT se leen SIEMPRE en runtime desde
interpreter.get_input_details()/get_output_details(). En este export concreto
(model_int8.tflite servido por ai-edge-litert) los tensores de E/S son float32
con scale=0 (la cuantización int8 ocurre dentro del grafo), así que quantize()
cae en el caso scale==0 -> float32 directo, igual que evaluate.py.
"""

import json
import re
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent
PARAMS = json.loads((ROOT / "model" / "model_params.json").read_text())

SR = PARAMS["audio"]["sample_rate"]            # 16000
WIN = PARAMS["audio"]["window_samples"]        # 8000
HOP = PARAMS["audio"]["hop_samples"]           # 4000
FFT = PARAMS["audio"]["fft_size"]              # 512
HOP_FFT = PARAMS["audio"]["hop_fft"]           # 256
N_MELS = PARAMS["audio"]["n_mels"]             # 32
FMIN = PARAMS["audio"]["fmin"]                 # 20
FMAX = PARAMS["audio"]["fmax"]                 # 8000
FRAMES_KEPT = PARAMS["audio"]["logmel_frames_kept"]  # 31
CLIP_LO, CLIP_HI = PARAMS["audio"]["logmel_clip"]   # -80, 0

ODR = PARAMS["vibration"]["odr_hz"]            # 400
N_VIB = PARAMS["vibration"]["samples_per_window"]    # 200
CLIP_G = PARAMS["vibration"]["clip_g"]         # 2.0
BANDS = PARAMS["vibration"]["bands_hz"]        # [[0,25],[25,100],[100,200]]

LOGMEL_MU = float(PARAMS["logmel_norm"]["mu"])
LOGMEL_SD = float(PARAMS["logmel_norm"]["sd"])
VIB_MU = np.asarray(PARAMS["vib_norm"]["mu"], dtype=np.float64)
VIB_SD = np.asarray(PARAMS["vib_norm"]["sd"], dtype=np.float64)
CLASS_BIAS = np.asarray(PARAMS["class_bias"], dtype=np.float64)
OOD_THR = float(PARAMS["ood_conf_threshold"])
CLASSES = list(PARAMS["classes"])              # 5 clases
OOD_INDEX = int(PARAMS["ood_index"])           # 5 -> "unknown"
LABELS = CLASSES + ["unknown"]
AGG_WINDOWS = 8                                # ~2 s con hop de 0.25 s

try:
    import librosa  # noqa: F401
    HAVE_LIBROSA = True
except Exception:
    HAVE_LIBROSA = False


def load_mel_bank() -> np.ndarray:
    """Parsea model/mel_bank.h -> float32 (32, 257)."""
    txt = (ROOT / "model" / "mel_bank.h").read_text()
    nums = [m[:-1] for m in re.findall(r"[-+]?\d[\d.eE+-]*f\b", txt)]
    vals = np.array([float(x) for x in nums], dtype=np.float32)
    assert vals.size == N_MELS * (FFT // 2 + 1), vals.size
    return vals.reshape(N_MELS, FFT // 2 + 1)


_MEL_BANK = None


def _mel_bank():
    global _MEL_BANK
    if _MEL_BANK is None:
        _MEL_BANK = load_mel_bank()
    return _MEL_BANK


def logmel_window(w: np.ndarray) -> np.ndarray:
    """Ventana de 8000 muestras float32 @16 kHz -> log-mel (32, 31) float32.

    Idéntico a build_dataset.py: melspectrogram(n_fft=512, hop=256, n_mels=32,
    fmin=20, fmax=8000) + power_to_db(ref=1.0) (top_db=80 por defecto: dB
    relativo al máximo de la ventana) + clip [-80, 0] + [:, :31].
    Fallback numpy: STFT con Hann periódica de 512, hop 256, center=True con
    padding de ceros (pad_mode='constant', el default de librosa.stft) de 256
    a cada lado (32 frames; se descartan al final con [:, :31]), potencia
    |X|^2, banco mel de mel_bank.h y mismo dB que power_to_db(ref=1.0):
    10*log10(max(P,1e-10)) con suelo a max-80, clip [-80, 0].
    """
    w = np.asarray(w, dtype=np.float32)
    assert w.shape == (WIN,), w.shape
    if HAVE_LIBROSA:
        import librosa
        mel = librosa.feature.melspectrogram(
            y=w, sr=SR, n_fft=FFT, hop_length=HOP_FFT,
            n_mels=N_MELS, fmin=FMIN, fmax=FMAX)
        db = librosa.power_to_db(mel, ref=1.0).astype(np.float32)
        lm = np.clip(db, CLIP_LO, CLIP_HI)[:, :FRAMES_KEPT]
        return np.ascontiguousarray(lm, dtype=np.float32)
    # ---- fallback numpy (idéntico salvo precisión float) ----
    pad = FFT // 2
    wp = np.pad(w, pad, mode="constant")
    n_frames = 1 + (len(wp) - FFT) // HOP_FFT          # 32 para 8000 muestras
    k = np.arange(FFT)
    hann = (0.5 - 0.5 * np.cos(2.0 * np.pi * k / FFT)).astype(np.float32)  # periódica
    frames = np.lib.stride_tricks.as_strided(
        wp, shape=(n_frames, FFT),
        strides=(wp.strides[0] * HOP_FFT, wp.strides[0])).copy()
    spec = np.fft.rfft(frames * hann, n=FFT, axis=1)
    power = (spec.real ** 2 + spec.imag ** 2)           # (n_frames, 257)
    mel_p = (power @ _mel_bank().T).T                   # (32, n_frames)
    db = 10.0 * np.log10(np.maximum(mel_p, 1e-10)).astype(np.float32)
    # power_to_db(ref=1.0, top_db=80): dB absoluto con suelo a max-80 (NO relativo)
    db = np.maximum(db, db.max() - 80.0)
    db = np.clip(db, CLIP_LO, CLIP_HI)[:, :FRAMES_KEPT]  # (32, 31)
    return np.ascontiguousarray(db, dtype=np.float32)


def logmel_norm(lm: np.ndarray) -> np.ndarray:
    return (lm.astype(np.float32) - LOGMEL_MU) / LOGMEL_SD


def vib_features(acc: np.ndarray) -> np.ndarray:
    """12 features idénticas a vib_features() de synth_vibration.py y a
    compute_vib_features() del firmware C. Entrada (200, 3) en g."""
    acc = np.asarray(acc, dtype=np.float64)
    assert acc.shape == (N_VIB, 3), acc.shape
    rms = np.sqrt(np.mean(acc ** 2, axis=0))
    std = np.std(acc, axis=0)                            # ddof=0
    jerk = np.abs(np.diff(acc, axis=0)).max(axis=0)
    mag = np.linalg.norm(acc, axis=1)
    spec = np.abs(np.fft.rfft(mag * np.hanning(len(mag))))
    freqs = np.fft.rfftfreq(len(mag), 1.0 / ODR)
    bands = [np.sum(spec[(freqs >= lo) & (freqs < hi)] ** 2) for lo, hi in BANDS]
    return np.concatenate([rms, std, jerk, np.asarray(bands)]).astype(np.float32)


def vib_norm(feat: np.ndarray) -> np.ndarray:
    return (feat.astype(np.float64) - VIB_MU) / VIB_SD


def quantize(x: np.ndarray, det: dict) -> np.ndarray:
    """Cuantiza según el contrato runtime del tensor (scale, zero).
    scale==0 -> el tensor es float: devolver tal cual (como evaluate.py)."""
    scale, zero = det["quantization"]
    if scale == 0:
        return np.asarray(x).astype(det["dtype"])
    q = np.round(np.asarray(x, dtype=np.float64) / scale + zero)
    return np.clip(q, -128, 127).astype(det["dtype"])


def dequantize(q: np.ndarray, det: dict) -> np.ndarray:
    scale, zero = det["quantization"]
    if scale == 0:
        return np.asarray(q, dtype=np.float64)
    return (np.asarray(q, dtype=np.float64) - zero) * scale


def postprocess(out: np.ndarray, out_det: dict):
    """Idéntico al firmware: p -> log(p)+bias -> softmax -> argmax;
    si conf < OOD_THR -> clase 5 (unknown). Devuelve (cls, conf, probs[5])."""
    p = dequantize(out, out_det).ravel()
    logit = np.log(np.maximum(p, 1e-6)) + CLASS_BIAS
    e = np.exp(logit - logit.max())
    probs = e / e.sum()
    cls = int(np.argmax(probs))
    conf = float(probs[cls])
    if conf < OOD_THR:
        cls = OOD_INDEX
    return cls, conf, probs
