#!/usr/bin/env python3
"""P0 - Matriz de confusion de test-2 por ETIQUETA original de FSD50K (via manifest).
Salida: training/test2_label_report.json con acc y destinos de error por etiqueta."""
import os
import re
import json
import collections

os.environ.setdefault("TF_CPP_MIN_LOG_LEVEL", "2")
os.environ["TF_USE_LEGACY_KERAS"] = "1"
from pathlib import Path

import numpy as np
import pandas as pd
import yaml

ROOT = Path(__file__).resolve().parent.parent
CLASSES = yaml.safe_load(open(ROOT / "config.yaml"))["classes"]


def labels_of(motivo):
    m = re.search(r"\[([^\]]*)\]", str(motivo))
    if not m:
        return []
    return [x.strip().strip("'\"") for x in m.group(1).split(",") if x.strip()]


def main():
    import tensorflow as tf
    d = np.load(ROOT / "data/processed/dataset.npz", allow_pickle=True)
    Xa, Xv = d["X_audio_logmel"], d["X_vib_feat"]
    split, clip_id = d["split"], d["clip_id"]
    mu, sd = Xa.mean(), Xa.std() + 1e-6
    Xa = ((Xa - mu) / sd).astype(np.float32)
    if os.environ.get("QV_NO_CMVN", "0") != "1":
        Xa = (Xa - Xa.mean(axis=(1, 2), keepdims=True)) / (Xa.std(axis=(1, 2), keepdims=True) + 1e-6)
    Xv = ((Xv - Xv.mean(0)) / (Xv.std(0) + 1e-6)).astype(np.float32)

    model = tf.keras.models.load_model(ROOT / "training/model_float.keras", compile=False)
    man = pd.read_csv(ROOT / "data/manifest.csv").set_index("clip_id")

    idx = np.where(split == "test2")[0]
    probs = model.predict([Xa[idx], Xv[idx]], batch_size=256, verbose=0)
    by_clip = collections.defaultdict(list)
    for k, i in enumerate(idx):
        by_clip[clip_id[i]].append(k)
    rows = []
    for cid, ks in by_clip.items():
        if cid not in man.index:
            continue
        rec = man.loc[cid]
        if rec["clase"] not in CLASSES:
            continue
        pred = int(np.argmax(probs[ks].mean(axis=0)))
        for lab in labels_of(rec["motivo"]):
            rows.append((lab, rec["clase"], pred, float(rec.get("agreement", 1.0))))
    df = pd.DataFrame(rows, columns=["label", "true", "pred", "agreement"])

    out = {}
    for lab, g in df.groupby("label"):
        if len(g) < 5:
            continue
        ok = g.pred == CLASSES.index(g.true.iloc[0])
        errs = g[~ok].pred.map(lambda p: CLASSES[p]).value_counts().head(3)
        out[lab] = {"clips": int(len(g)), "acc": round(float(ok.mean()), 3),
                    "errores_hacia": {k: int(v) for k, v in errs.items()}}
    rep = dict(sorted(out.items(), key=lambda kv: kv[1]["acc"]))
    (ROOT / "training/test2_label_report.json").write_text(json.dumps(rep, indent=2))
    print(json.dumps(dict(list(rep.items())[:25]), indent=2))


if __name__ == "__main__":
    main()
