#!/usr/bin/env python3
"""Exporta artefactos C para el firmware del device (QuietBar_IoT / nRF52840DK):
- export/model_c6.h : modelo .tflite como array uint8 + params de cuantizacion I/O
- export/mel_bank.h : banco de filtros mel (32 x 257) que replica librosa
- export/norm_params.h : mu/sd globales del log-mel para normalizar en device
"""
import json
from pathlib import Path

import numpy as np
import yaml

ROOT = Path(__file__).resolve().parent.parent
CFG = yaml.safe_load(open(ROOT / "config.yaml"))
SR = CFG["audio"]["sample_rate"]
FFT = CFG["audio"]["fft_size"]
N_MELS = CFG["audio"]["n_mels"]
FMIN, FMAX = CFG["audio"]["fmin"], CFG["audio"]["fmax"]

tfl = (ROOT / "export" / "model_int8.tflite").read_bytes()

# cuantizacion I/O via TFLite Interpreter
import os
os.environ["TF_USE_LEGACY_KERAS"] = "1"
import tensorflow as tf
interp = tf.lite.Interpreter(model_path=str(ROOT / "export" / "model_int8.tflite"))
interp.allocate_tensors()
inp = interp.get_input_details()
out = interp.get_output_details()

with open(ROOT / "export" / "model_c6.h", "w") as f:
    f.write("/* Generado por scripts/export_firmware_assets.py - NO editar a mano */\n")
    f.write("#pragma once\n#include <stdint.h>\n\n")
    f.write(f"#define MODEL_INT8_LEN {len(tfl)}\n")
    f.write("static const uint8_t model_int8[MODEL_INT8_LEN] = {\n")
    for i in range(0, len(tfl), 16):
        f.write("  " + ",".join(str(b) for b in tfl[i:i + 16]) + ",\n")
    f.write("};\n\n")
    for d in inp:
        s, z = d["quantization"]
        f.write(f'/* input "{d["name"]}": scale={s:.8f} zero_point={z} shape={list(d["shape"])} */\n')
    for d in out:
        s, z = d["quantization"]
        f.write(f'/* output "{d["name"]}": scale={s:.8f} zero_point={z} shape={list(d["shape"])} */\n')
    f.write("\n")
    for d in inp:
        s, z = d["quantization"]
        name = "LOGMEL" if "logmel" in d["name"] else "VIB"
        f.write(f"#define IN_{name}_SCALE {s:.8f}f\n#define IN_{name}_ZERO {z}\n")
    for d in out:
        s, z = d["quantization"]
        f.write(f"#define OUT_SCALE {s:.8f}f\n#define OUT_ZERO {z}\n")

# banco de filtros mel identico a librosa (htk=False, slaney norm default)
import librosa
mel_fb = librosa.filters.mel(sr=SR, n_fft=FFT, n_mels=N_MELS, fmin=FMIN, fmax=FMAX)
with open(ROOT / "export" / "mel_bank.h", "w") as f:
    f.write("/* Banco mel 32x257 (float32), igual a librosa.filters.mel(sr=16000,n_fft=512,n_mels=32,fmin=20,fmax=8000) */\n")
    f.write("#pragma once\n#include <stdint.h>\n")
    f.write(f"#define MEL_BANK_ROWS {N_MELS}\n#define MEL_BANK_COLS {mel_fb.shape[1]}\n")
    f.write("static const float mel_bank[MEL_BANK_ROWS][MEL_BANK_COLS] = {\n")
    for row in mel_fb:
        f.write("  {" + ",".join(f"{v:.6e}f" for v in row) + "},\n")
    f.write("};\n")

# normalizacion global del log-mel (misma que train.py/evaluate.py)
d = np.load(ROOT / "data" / "processed" / "dataset.npz", allow_pickle=True)
Xa = d["X_audio_logmel"]
mu, sd = float(Xa.mean()), float(Xa.std() + 1e-6)
Xv = d["X_vib_feat"]
vmu, vsd = Xv.mean(0).tolist(), (Xv.std(0) + 1e-6).tolist()
with open(ROOT / "export" / "norm_params.h", "w") as f:
    f.write("/* Normalizacion global (train.py/evaluate.py) */\n#pragma once\n")
    f.write(f"#define LOGMEL_MU {mu:.8f}f\n#define LOGMEL_SD {sd:.8f}f\n")
    f.write(f"static const float VIB_MU[12] = {{{", ".join(f"{v:.6e}f" for v in vmu)}}};\n")
    f.write(f"static const float VIB_SD[12] = {{{", ".join(f"{v:.6e}f" for v in vsd)}}};\n")

print("OK: export/model_c6.h, export/mel_bank.h, export/norm_params.h")
print(f"modelo: {len(tfl)} bytes | logmel mu={mu:.3f} sd={sd:.3f}")
