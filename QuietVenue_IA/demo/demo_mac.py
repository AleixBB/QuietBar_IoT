#!/usr/bin/env python3
"""Quiet Venue M1 — demo en vivo en MacBook Apple Silicon con sensores
integrados (micrófono + Sudden Motion Sensor).

Clasifica cada ventana de 0.5 s en [fondo, voces, musica, trafico, arrastre]
+ flag "unknown" (gate OOD), 100 % local con export/model_int8.tflite.

Modos:
  python demo_mac.py                 demo en vivo (mic + acelerómetro)
  python demo_mac.py --selftest      sin sensores: ventanas sintéticas
  python demo_mac.py --wav RUTA.wav  clasifica un wav (solo rama audio)

Opciones:
  --vib-source {auto,iokit,synthetic}   fuente de vibración (auto por defecto)
  --duration N                          segundos de demo en vivo (0 = hasta Ctrl-C)
  --model RUTA                          modelo .tflite (por defecto model/model_int8.tflite)

NUNCA se persiste audio crudo en disco: solo features en memoria y predicciones.
"""

import argparse
import sys
import time
from collections import deque
from pathlib import Path

import numpy as np

import features as F
from features import WIN, HOP, ODR, N_VIB, CLASSES, LABELS, OOD_INDEX, AGG_WINDOWS

ROOT = Path(__file__).resolve().parent


# --------------------------------------------------------------------------- #
# Modelo                                                                       #
# --------------------------------------------------------------------------- #
class Model:
    def __init__(self, model_path: Path):
        from ai_edge_litert.interpreter import Interpreter
        self.interp = Interpreter(model_path=str(model_path))
        self.interp.allocate_tensors()
        self.inputs = self.interp.get_input_details()
        self.outputs = self.interp.get_output_details()
        # contrato en runtime (nombres/shapes/dtype/quantización)
        self.in_logmel = next(d for d in self.inputs if "logmel" in d["name"])
        self.in_vib = next(d for d in self.inputs if "vib" in d["name"])
        self.out = self.outputs[0]
        print("[model] contrato en runtime:")
        for d in self.inputs:
            s, z = d["quantization"]
            print(f"  IN  {d['name']:28s} shape={list(d['shape'])} dtype={d['dtype'].__name__} "
                  f"scale={s} zero={z}")
        s, z = self.out["quantization"]
        print(f"  OUT {self.out['name']:28s} shape={list(self.out['shape'])} dtype={self.out['dtype'].__name__} "
              f"scale={s} zero={z}")
        if all(d["quantization"][0] == 0 for d in self.inputs + self.outputs):
            print("  (scale=0 en E/S: el grafo cuantiza internamente; se entra float32, "
                  "igual que evaluate.py con scale==0)")

    def infer(self, lm32x31: np.ndarray, vib12: np.ndarray):
        """lm32x31: (32,31) log-mel crudo (dB). vib12: (12,) features crudas.
        Devuelve (cls, conf, probs[5]) ya con bias + gate OOD."""
        x_lm = F.logmel_norm(lm32x31).reshape(1, 32, 31, 1)
        x_vb = F.vib_norm(vib12).reshape(1, 12)
        self.interp.set_tensor(self.in_logmel["index"], F.quantize(x_lm, self.in_logmel))
        self.interp.set_tensor(self.in_vib["index"], F.quantize(x_vb, self.in_vib))
        self.interp.invoke()
        out = self.interp.get_tensor(self.out["index"])
        return F.postprocess(out, self.out)


# --------------------------------------------------------------------------- #
# Salida por terminal                                                          #
# --------------------------------------------------------------------------- #
class Tee:
    def __init__(self, path: Path):
        self.f = open(path, "a", buffering=1)

    def write(self, s):
        sys.__stdout__.write(s)
        self.f.write(s)

    def flush(self):
        sys.__stdout__.flush()
        self.f.flush()


def bars(probs: np.ndarray, width: int = 24) -> str:
    lines = []
    for i, name in enumerate(CLASSES):
        n = int(round(probs[i] * width))
        lines.append(f"    {name:8s} |{'█' * n}{' ' * (width - n)}| {probs[i]:.2f}")
    return "\n".join(lines)


def print_window(t, cls, conf, probs, agg=None, out=None):
    if out is None:
        out = sys.stdout
    label = LABELS[cls] + (" (OOD)" if cls == OOD_INDEX else "")
    agg_s = f"  agg={LABELS[agg[0]]}" if agg is not None else ""
    print(f"t={t:6.1f}s  clase={label:14s} conf={conf:.2f}{agg_s}", file=out)
    print(bars(probs), file=out)


# --------------------------------------------------------------------------- #
# Ventanas sintéticas (selftest)                                               #
# --------------------------------------------------------------------------- #
def synth_windows():
    rng = np.random.default_rng(42)
    t = np.arange(WIN) / 16000.0
    silence = (rng.normal(0, 1e-4, WIN)).astype(np.float32)
    tono = (0.2 * np.sin(2 * np.pi * 440 * t)).astype(np.float32)
    ruido = (0.05 * rng.normal(0, 1, WIN)).astype(np.float32)
    # "voz": portadora modulada en amplitud ~120 Hz con formantes
    voz = (0.15 * (1 + 0.8 * np.sin(2 * np.pi * 120 * t))
           * np.sin(2 * np.pi * 300 * t)
           + 0.05 * rng.normal(0, 1, WIN)).astype(np.float32)
    # "música": acorde con armónicos
    musica = (0.1 * sum(np.sin(2 * np.pi * f * t) for f in (220, 277, 330, 440))
              + 0.01 * rng.normal(0, 1, WIN)).astype(np.float32)
    # "tráfico": ruido grave (pasa-bajos ~200 Hz)
    trafico = np.convolve(rng.normal(0, 0.3, WIN), np.ones(80) / 80, mode="same").astype(np.float32)
    # "arrastre": ráfagas de ruido (stick-slip) sobre audio
    arr = (0.02 * rng.normal(0, 1, WIN)).astype(np.float32)
    for onset in (1200, 4000, 6500):
        seg = slice(onset, onset + 500)
        arr[seg] += 0.4 * rng.normal(0, 1, 500) * np.hanning(500)
    # vibración sintética fuerte para arrastre (tipo simulate_windows_audio_synced simplificada)
    acc_arr = (0.15 * rng.normal(0, 1, (N_VIB, 3))
               + np.array([0.0, 0.0, 1.0])).astype(np.float32)
    acc_quiet = None  # se genera con SyntheticVib
    return [
        ("silencio", silence, None),
        ("tono 440 Hz", tono, None),
        ("ruido blanco", ruido, None),
        ("voz sintética", voz, None),
        ("música sintética", musica, None),
        ("tráfico sintético", trafico, None),
        ("arrastre sintético", arr, acc_arr),
    ]


def run_selftest(model: Model, log_path: Path):
    print(f"[selftest] librosa={'sí' if F.HAVE_LIBROSA else 'no (fallback numpy+mel_bank.h)'}")
    # coherencia librosa vs fallback numpy en una ventana de ejemplo
    if F.HAVE_LIBROSA:
        rng = np.random.default_rng(0)
        w = (0.05 * rng.normal(0, 1, WIN)).astype(np.float32)
        lm_lib = F.logmel_window(w)
        import librosa  # noqa
        mel = librosa.feature.melspectrogram(y=w, sr=F.SR, n_fft=F.FFT, hop_length=F.HOP_FFT,
                                             n_mels=F.N_MELS, fmin=F.FMIN, fmax=F.FMAX)
        db = librosa.power_to_db(mel, ref=1.0).astype(np.float32)
        lm_ref = np.clip(db, -80, 0)[:, :31]
        # fallback numpy manual
        F.HAVE_LIBROSA = False
        lm_np = F.logmel_window(w)
        F.HAVE_LIBROSA = True
        print(f"[selftest] |librosa - numpy_fallback|_max = {np.abs(lm_lib - lm_np).max():.4f} "
              f"(shape {lm_lib.shape})")
    from sensors_mac import SyntheticVib
    vib = SyntheticVib()
    ok = True
    for name, w, acc in synth_windows():
        lm = F.logmel_window(w)
        assert lm.shape == (32, 31), lm.shape
        vf = F.vib_features(acc if acc is not None else vib.next_window())
        assert vf.shape == (12,), vf.shape
        cls, conf, probs = model.infer(lm, vf)
        print_window(0.0, cls, conf, probs, out=sys.stdout)
        print(f"  entrada: '{name}' -> pred={LABELS[cls]} conf={conf:.3f} "
              f"shapes logmel{tuple(lm.shape)} vib{tuple(vf.shape)}")
    # gate OOD: tono de 7.9 kHz (fuera de lo entrenado) -> conf baja -> unknown
    t = np.arange(WIN) / 16000.0
    w_ood = (0.3 * np.sin(2 * np.pi * 7900 * t)).astype(np.float32)
    cls, conf, probs = model.infer(F.logmel_window(w_ood), F.vib_features(vib.next_window()))
    print(f"[selftest] gate OOD con tono 7.9 kHz: clase={LABELS[cls]} conf={conf:.3f} "
          f"(esperado 'unknown' si conf<{F.OOD_THR})")
    assert cls == OOD_INDEX, "el gate OOD no marcó unknown"
    # rama vibración: vibración fuerte de arrastre + audio en silencio -> arrastre
    rng = np.random.default_rng(7)
    acc_fuerte = (1.5 * rng.normal(0, 1, (N_VIB, 3)) + np.array([0, 0, 1.0])).astype(np.float32)
    w_silencio = (1e-4 * rng.normal(0, 1, WIN)).astype(np.float32)
    cls, conf, probs = model.infer(F.logmel_window(w_silencio), F.vib_features(acc_fuerte))
    print(f"[selftest] vibración fuerte + silencio: clase={LABELS[cls]} conf={conf:.3f} "
          f"(esperado 'arrastre')")
    assert cls == CLASSES.index("arrastre"), "la rama de vibración no clasificó arrastre"
    print("[selftest] OK: pipeline [1,32,31,1]+[1,12] -> clase+conf+OOD verificado")


# --------------------------------------------------------------------------- #
# Modo --wav                                                                   #
# --------------------------------------------------------------------------- #
def run_wav(model: Model, wav_path: Path):
    import soundfile as sf
    import soxr
    from sensors_mac import SyntheticVib
    data, sr = sf.read(str(wav_path), dtype="float32")
    if data.ndim > 1:
        data = data.mean(axis=1)
    if sr != F.SR:
        data = soxr.resample(data, sr, F.SR)
    data = np.ascontiguousarray(data, dtype=np.float32)
    vib = SyntheticVib()
    print(f"[wav] {wav_path.name}: {len(data)/F.SR:.1f}s @ {F.SR} Hz, "
          f"{1 + max(0, (len(data) - WIN)) // HOP} ventanas (hop {HOP})")
    t0 = time.time()
    hist = deque(maxlen=AGG_WINDOWS)
    start = 0
    n = 0
    while start + WIN <= len(data):
        w = data[start:start + WIN]
        lm = F.logmel_window(w)
        vf = F.vib_features(vib.next_window())
        cls, conf, probs = model.infer(lm, vf)
        hist.append(probs)
        agg = int(np.argmax(np.mean(hist, axis=0)))
        print_window(start / F.SR, cls, conf, probs, agg=(agg, float(np.mean(hist, axis=0)[agg])))
        start += HOP
        n += 1
    print(f"[wav] {n} ventanas clasificadas en {time.time()-t0:.1f}s")


# --------------------------------------------------------------------------- #
# Demo en vivo                                                                 #
# --------------------------------------------------------------------------- #
def run_live(model: Model, args, log_path: Path):
    from sensors_mac import MicStream, make_accel, AccelUnavailable
    global sys
    sys.stdout = Tee(log_path)
    import os
    print(f"=== Quiet Venue M1 — demo en vivo {time.strftime('%Y-%m-%d %H:%M:%S')} ===")
    print(f"[proc] uid={os.getuid()} euid={os.geteuid()}")
    print(f"clases: {CLASSES} + unknown (OOD thr={F.OOD_THR}) | ventana 0.5 s, hop 0.25 s")
    mic = MicStream(samplerate=F.SR)
    print(f"[sensors] micrófono: device={mic.device} "
          f"({'16 kHz nativo' if mic._native_sr == F.SR else f'nativo {mic._native_sr:.0f} Hz + soxr'})")
    try:
        acc, src = make_accel(args.vib_source)
    except AccelUnavailable as e:
        print("[sensors] --vib-source iokit: NO hay acelerómetro legible en este MacBook")
        print(f"[sensors] evidencia: {e}")
        print("[sensors] en MacBookAir10,1 no existe IMU legible (ver README, "
              "sección 'Qué funciona en este MacBook'); usa --vib-source auto "
              "(cae a synthetic con aviso) o synthetic")
        sys.stdout = sys.__stdout__
        sys.exit(1)
    print(f"[sensors] vibración: fuente={src}"
          + (" [AVISO: SMS no accesible; vibración SINTÉTICA]" if src == "synthetic" else ""))
    print("[live] Ctrl-C para terminar. Genera: silencio / habla / música / tráfico / arrastra el MacBook.")
    hist = deque(maxlen=AGG_WINDOWS)
    t0 = time.time()
    try:
        while True:
            if args.duration and time.time() - t0 > args.duration:
                break
            w = mic.next_window(timeout=2.0)
            if w is None:
                print("[live] sin datos de micrófono (timeout)")
                continue
            v = acc.next_window(timeout=0.5)
            if v is None:
                v = np.zeros((N_VIB, 3), np.float32)
            lm = F.logmel_window(w)
            vf = F.vib_features(v)
            cls, conf, probs = model.infer(lm, vf)
            hist.append(probs)
            agg_probs = np.mean(hist, axis=0)
            agg = int(np.argmax(agg_probs))
            agg_conf = float(agg_probs[agg])
            agg_label = OOD_INDEX if agg_conf < F.OOD_THR else agg
            print_window(time.time() - t0, cls, conf, probs, agg=(agg_label, agg_conf))
    except KeyboardInterrupt:
        print("\n[live] interrumpido por el usuario")
    finally:
        mic.close()
        acc.close()
        print(f"=== fin demo: {len(hist)} ventanas ===")
        sys.stdout = sys.__stdout__


def main():
    ap = argparse.ArgumentParser(description="Quiet Venue M1 — demo MacBook Apple Silicon")
    ap.add_argument("--selftest", action="store_true", help="ventanas sintéticas sin sensores")
    ap.add_argument("--wav", type=Path, default=None, help="clasifica un archivo wav")
    ap.add_argument("--vib-source", choices=["auto", "iokit", "synthetic"], default="auto")
    ap.add_argument("--duration", type=float, default=0.0, help="segundos de demo en vivo (0=infinito)")
    ap.add_argument("--model", type=Path, default=ROOT / "model" / "model_int8.tflite")
    args = ap.parse_args()

    model = Model(args.model)
    if args.selftest:
        run_selftest(model, ROOT / "selftest_run.txt")
    elif args.wav:
        run_wav(model, args.wav)
    else:
        run_live(model, args, ROOT / "demo_run.txt")


if __name__ == "__main__":
    main()
