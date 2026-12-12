#!/usr/bin/env python3
"""Fase 4 - Dataset final: ventaneo 0.5 s (solape 50%), features log-mel 32x31,
vibracion sintetica por ventana, splits por CLIP (70/15/15 dev, eval=test-2).

Salida: data/processed/dataset.npz + labels.json
Solo features, nunca audio crudo.
"""
import hashlib
import json
import os
import sys
from pathlib import Path

import numpy as np
import pandas as pd
import soundfile as sf
import soxr
import yaml

sys.path.insert(0, str(Path(__file__).resolve().parent))
from synth_vibration import (SR_AUDIO, WIN, simulate_windows_audio_synced,
                             simulate_window_noise, vib_features)

ROOT = Path(__file__).resolve().parent.parent
CFG = yaml.safe_load(open(ROOT / "config.yaml"))
SEED = CFG["seed"]
rng = np.random.default_rng(SEED)

SR = CFG["audio"]["sample_rate"]
HOP = CFG["audio"]["hop_samples"]
N_MELS = CFG["audio"]["n_mels"]
FFT = CFG["audio"]["fft_size"]
HOP_FFT = CFG["audio"]["hop_fft"]
FMIN = CFG["audio"]["fmin"]
FMAX = CFG["audio"]["fmax"]
EN_PCT = CFG["audio"]["energy_percentile_drop"]
MISSING_P = CFG["vibration"]["missing_dropout_p"]
CLASSES = CFG["classes"]


def logmel(audio: np.ndarray) -> np.ndarray:
    """Log-Mel 32 bandas, FFT 512, hop 256 sobre ventana de 8000 muestras -> (32, 31)."""
    import librosa
    mel = librosa.feature.melspectrogram(y=audio, sr=SR, n_fft=FFT, hop_length=HOP_FFT,
                                         n_mels=N_MELS, fmin=FMIN, fmax=FMAX)
    lm = librosa.power_to_db(mel, ref=1.0).astype(np.float32)  # dB absolutos
    lm = np.clip(lm, -80.0, 0.0)
    return lm[:, :31]  # (32, 31) exactos por ventana de 0.5 s


def windows_of(audio: np.ndarray):
    n = len(audio)
    start = 0
    while start + WIN <= n:
        yield audio[start:start + WIN]
        start += HOP


def load_audio_16k(path: Path) -> np.ndarray:
    """Lee wav (cualquier sr) y remuestrea a 16 kHz con soxr."""
    data, sr = sf.read(str(path), dtype="float32")
    if data.ndim > 1:
        data = data.mean(axis=1)
    if sr != SR:
        data = soxr.resample(data, sr, SR)
    return np.ascontiguousarray(data, dtype=np.float32)


def main() -> None:
    manifest = pd.read_csv(ROOT / "data" / "manifest.csv")
    manifest = manifest[manifest["clase"].isin(CLASSES + ["unknown"])]
    print(f"Clips en manifest usable: {len(manifest)}")

    X_audio, X_vib, vib_missing, y, split, clip_ids, licenses = [], [], [], [], [], [], []
    skipped_low_energy = 0
    MAX_WIN_PER_CLIP = int(os.environ.get("QV_MAX_WIN_PER_CLIP", "120"))  # cota por clip

    # recorrer en dos pasadas: primero acumular ventanas de arrastre para sintetizar
    # la vibracion por lotes (vectorizado), despues el resto
    arrastre_batch = []   # (lista de ventanas, indice en listas)
    pending = []          # (win, clase, y_idx, split, clip_id, licencia)
    for _, row in manifest.iterrows():
        path = Path(row["wav_path"])
        if not path.exists():
            continue
        try:
            audio = load_audio_16k(path)
        except Exception as e:
            print(f"[warn] no se pudo leer {path.name}: {e}")
            continue
        clase = row["clase"]
        y_idx = CLASSES.index(clase) if clase in CLASSES else 5  # 5 = unknown/OOD
        wins = list(windows_of(audio))
        if len(wins) > MAX_WIN_PER_CLIP:
            sel = rng.choice(len(wins), size=MAX_WIN_PER_CLIP, replace=False)
            wins = [wins[i] for i in sorted(sel)]
        energies = np.array([np.sqrt(np.mean(w ** 2)) for w in wins]) if wins else np.array([])
        thr = np.percentile(energies, EN_PCT) if len(energies) else 0.0
        for wi, w in enumerate(wins):
            if clase != "fondo" and clase != "unknown" and len(energies) and energies[wi] < thr:
                skipped_low_energy += 1
                continue
            pending.append((w, clase, y_idx, row["split_propuesto"], row["clip_id"],
                            row["licencia"]))

    print(f"Ventanas tras ventaneo: {len(pending)}")
    # sintetizar vibracion de arrastre por lotes
    drag_idx = [i for i, p in enumerate(pending) if p[1] == "arrastre"]
    for s in range(0, len(drag_idx), 512):
        batch = drag_idx[s:s + 512]
        wavs = np.stack([pending[i][0] for i in batch])
        accs = simulate_windows_audio_synced(wavs, rng)
        for j, i in enumerate(batch):
            pending[i] = pending[i] + (accs[j],)

    for (w, clase, y_idx, sp, cid, lic, *rest) in pending:
        lm = logmel(w)
        if clase == "arrastre":
            acc = rest[0]
            missing = False
        else:
            missing = bool(rng.random() < MISSING_P)
            acc = simulate_window_noise(missing)
        vf = vib_features(acc)
        X_audio.append(lm[..., None])
        X_vib.append(vf)
        vib_missing.append(missing)
        y.append(y_idx)
        split.append(sp)
        clip_ids.append(cid)
        licenses.append(lic)

    X_audio = np.stack(X_audio).astype(np.float32)
    X_vib = np.stack(X_vib).astype(np.float32)
    vib_missing = np.array(vib_missing, dtype=bool)
    y = np.array(y, dtype=np.int64)
    split = np.array(split)
    print(f"Ventanas totales: {len(y)}  (descartadas baja energia: {skipped_low_energy})")
    print("Histograma por clase:", dict(zip(*np.unique(y, return_counts=True))))

    # ---- splits por CLIP (70/15/15 sobre dev; eval queda como test-2) ----
    split_out = np.array(["test2" if s == "eval" else s for s in split])
    dev_mask = split_out == "dev"
    dev_clips = np.unique(np.array(clip_ids)[dev_mask])
    rng.shuffle(dev_clips)
    n = len(dev_clips)
    n_train = int(0.70 * n)
    n_val = int(0.15 * n)
    train_clips = set(dev_clips[:n_train])
    val_clips = set(dev_clips[n_train:n_train + n_val])
    for i, cid in enumerate(clip_ids):
        if split_out[i] == "test2":
            continue
        split_out[i] = "train" if cid in train_clips else ("val" if cid in val_clips else "test")

    # ---- filtro por acuerdo de anotadores SOLO en train (test/test2 intactos) ----
    AGREE_MIN = float(os.environ.get("QV_AGREE_MIN", "0.9"))
    agree = manifest.set_index("clip_id")["agreement"].to_dict() if "agreement" in manifest else {}
    clip_arr = np.array(clip_ids)
    low_agree = np.array([agree.get(c, 1.0) < AGREE_MIN for c in clip_arr])
    train_mask = split_out == "train"
    drop_low = train_mask & low_agree
    print(f"Clips train con agreement<{AGREE_MIN}: {len(set(clip_arr[drop_low]))} "
          f"({int(drop_low.sum())} ventanas) -> descartados del entrenamiento")

    # ---- balance: capar clases mayoritarias a muestreo estratificado POR SPLIT ----
    lo, hi = CFG["training"]["target_windows_per_class"]
    # P2: boost por familia de etiqueta (solo train): QV_LABEL_BOOST='{"Chatter": 4, ...}'
    import json as _json
    boost = _json.loads(os.environ.get("QV_LABEL_BOOST", "{}"))
    motivo = manifest.set_index("clip_id")["motivo"].to_dict() if len(manifest) else {}
    def boost_of(cid):
        mo = str(motivo.get(cid, ""))
        return max([f for lab, f in boost.items() if lab in mo], default=1)
    keep = ~drop_low
    for sp in np.unique(split_out):
        for c in np.unique(y):
            idx = np.where(keep & (split_out == sp) & (y == c))[0]
            if sp == "train" and boost:
                # muestreo con reemplazo ponderado por boost de etiqueta
                caps = np.array([hi * boost_of(clip_arr[i]) for i in idx])
                total_cap = min(len(idx), hi * 2)  # cota dura: 2x hi por clase
                if len(idx) > hi:
                    w = caps / caps.sum()
                    chosen = rng.choice(idx, size=total_cap, replace=True, p=w)
                    keep[idx] = False
                    keep[chosen] = True
                continue
            cap = min(len(idx), hi)
            if len(idx) > cap:
                chosen = set(rng.choice(idx, size=cap, replace=False).tolist())
                keep[idx] = False
                keep[list(chosen)] = True
    X_audio, X_vib, vib_missing, y, split, clip_ids, licenses = (
        X_audio[keep], X_vib[keep], vib_missing[keep], y[keep],
        split_out[keep], np.array(clip_ids)[keep], np.array(licenses)[keep])
    print("Tras balanceo por split:", {sp: dict(zip(*np.unique(y[split_out[keep] == sp], return_counts=True)))
                                        for sp in np.unique(split_out[keep])})

    out = ROOT / "data" / "processed"
    out.mkdir(parents=True, exist_ok=True)
    manifest_hash = hashlib.sha256(open(ROOT / "data" / "manifest.csv", "rb").read()).hexdigest()
    np.savez_compressed(out / "dataset.npz",
                        X_audio_logmel=X_audio, X_vib_feat=X_vib,
                        vib_missing=vib_missing, y=y, split=split,
                        clip_id=clip_ids, license=licenses)
    meta = {"classes": CLASSES, "ood_index": 5, "seed": SEED,
            "manifest_sha256": manifest_hash,
            "shape_audio": list(X_audio.shape), "shape_vib": list(X_vib.shape),
            "splits": {s: int((split == s).sum()) for s in np.unique(split)}}
    with open(out / "labels.json", "w") as f:
        json.dump(meta, f, indent=2)
    print(f"Dataset guardado en {out}/dataset.npz  splits={meta['splits']}")
    print("FASE 4 COMPLETA")


if __name__ == "__main__":
    main()
