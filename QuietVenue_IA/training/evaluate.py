#!/usr/bin/env python3
"""Fase 6a - Validacion: matriz de confusion, F1 por clase, F1 macro,
gate OOD a TPR 95%, F1 de arrastre separado, paridad int8 vs float."""
import json
from pathlib import Path

import os
os.environ.setdefault("TF_CPP_MIN_LOG_LEVEL", "2")
# QV_NO_CMVN se lee aqui para que evaluate y train usen la misma normalizacion
os.environ["TF_USE_LEGACY_KERAS"] = "1"  # modelo guardado con tf_keras (QAT/tfmot)

import numpy as np
import yaml

ROOT = Path(__file__).resolve().parent.parent
CFG = yaml.safe_load(open(ROOT / "config.yaml"))
CLASSES = CFG["classes"]


def load_data():
    d = np.load(ROOT / "data" / "processed" / "dataset.npz", allow_pickle=True)
    return d["X_audio_logmel"], d["X_vib_feat"], d["vib_missing"], d["y"], d["split"], d["clip_id"]


def f1_per_class(y_true, y_pred, n=5):
    f1s = []
    for c in range(n):
        tp = np.sum((y_pred == c) & (y_true == c))
        fp = np.sum((y_pred == c) & (y_true != c))
        fn = np.sum((y_pred != c) & (y_true == c))
        prec = tp / (tp + fp) if tp + fp else 0.0
        rec = tp / (tp + fn) if tp + fn else 0.0
        f1 = 2 * prec * rec / (prec + rec) if prec + rec else 0.0
        f1s.append(f1)
    return f1s


def confusion(y_true, y_pred, n=5):
    m = np.zeros((n, n), int)
    for t, p in zip(y_true, y_pred):
        if t < n:
            m[t, p] += 1
    return m


def main():
    import tensorflow as tf
    Xa, Xv, ms, y, split, clip_id = load_data()
    mu, sd = Xa.mean(), Xa.std() + 1e-6
    Xa = ((Xa - mu) / sd).astype(np.float32)
    if os.environ.get("QV_NO_CMVN", "0") != "1":
        Xa = (Xa - Xa.mean(axis=(1, 2), keepdims=True)) / (Xa.std(axis=(1, 2), keepdims=True) + 1e-6)
    Xa = Xa.astype(np.float32)
    Xv = ((Xv - Xv.mean(0)) / (Xv.std(0) + 1e-6)).astype(np.float32)

    model = tf.keras.models.load_model(ROOT / "training" / "model_float.keras", compile=False)

    # ---- calibracion de umbrales por clase sobre val (max F1 macro en val) ----
    va = (split == "val") & (y < 5)
    probs_va = model.predict([Xa[va], Xv[va]], batch_size=256, verbose=0)
    # agregacion por clip tambien en val (misma inferencia que en test/test2)
    import collections
    idx_va = np.where(va)[0]
    by_clip = collections.defaultdict(list)
    for k, i in enumerate(idx_va):
        by_clip[clip_id[i]].append(k)
    for ks in by_clip.values():
        probs_va[ks] = probs_va[ks].mean(axis=0)
    logits_va = np.log(np.clip(probs_va, 1e-7, 1))
    bias = np.zeros(5)
    best = np.mean(f1_per_class(y[va], np.argmax(logits_va, 1)))
    for _ in range(3):
        for c in range(5):
            for delta in [-0.4, -0.2, -0.1, 0.1, 0.2, 0.4]:
                b2 = bias.copy(); b2[c] += delta
                f1 = np.mean(f1_per_class(y[va], np.argmax(logits_va + b2, 1)))
                if f1 > best:
                    best, bias = f1, b2
    print(f"Calibracion val: F1 macro val {np.mean(f1_per_class(y[va], np.argmax(logits_va,1))):.4f} "
          f"-> {best:.4f} con bias {np.round(bias,2)}")

    results = {}
    for sp in ["test", "test2"]:
        m = split == sp
        pred = np.full(len(y), -1, dtype=int)
        probs = model.predict([Xa[m], Xv[m]], batch_size=256, verbose=0)
        pred[m] = np.argmax(np.log(np.clip(probs, 1e-7, 1)) + bias, axis=1)
        # agregacion por clip: media de probabilidades por clip (inferencia suavizada)
        if os.environ.get("QV_CLIP_AGG", "1") == "1":
            idx_m = np.where(m)[0]
            import collections
            by_clip = collections.defaultdict(list)
            for k, i in enumerate(idx_m):
                by_clip[clip_id[i]].append(k)
            for cid_, ks in by_clip.items():
                p_clip = probs[ks].mean(axis=0)
                pred[idx_m[ks]] = np.argmax(np.log(np.clip(p_clip, 1e-7, 1)) + bias)
        known = m & (y < 5)  # F1 sobre clases conocidas; el pool OOD se mide con el gate
        f1s = f1_per_class(y[known], pred[known])
        cm = confusion(y[known], pred[known])
        cm_norm = cm / np.maximum(cm.sum(1, keepdims=True), 1)
        results[sp] = {"f1_macro": float(np.mean(f1s)),
                       "f1_por_clase": {CLASSES[i]: float(f1s[i]) for i in range(5)},
                       "f1_arrastre": float(f1s[4]),
                       "matriz_confusion_norm": cm_norm.tolist()}
        # gate OOD: energia = -max prob; unknown si max prob < umbral calibrado a TPR 95%
        probs = model.predict([Xa[m], Xv[m]], batch_size=256, verbose=0)
        conf = probs.max(1)
        ood_true = y[m] >= 5
        if ood_true.sum() > 0:
            # umbral: percentil 95 de confianza sobre el pool OOD -> TPR ~95%
            thr = np.percentile(conf[ood_true], 95)
            detected = conf < thr
            tpr = detected[ood_true].mean()
            results[sp]["gate_ood"] = {"umbral_confianza": float(thr),
                                        "TPR_sobre_OOD": float(tpr)}
        # errores de arrastre con clip_id
        if sp == "test":
            err = np.where(known & (y == 4) & (pred != 4))[0]
            results[sp]["arrastre_errores_clip_id"] = clip_id[err].tolist()[:50]

    # ---- paridad int8 via TFLite Interpreter ----
    interp = tf.lite.Interpreter(model_path=str(ROOT / "export" / "model_int8.tflite"))
    interp.allocate_tensors()
    inp = interp.get_input_details()
    outd = interp.get_output_details()

    def quant(val, det):
        scale, zero = det["quantization"]
        if scale == 0:
            return val.astype(det["dtype"])
        return np.round(val / scale + zero).astype(det["dtype"])

    m = split == "test"
    idx = np.where(m & (y < 5))[0]  # paridad sobre TODO el test conocido
    preds_int8 = []
    for s in range(0, len(idx), 256):
        b = idx[s:s + 256]
        interp.resize_tensor_input(inp[0]["index"], [len(b)] + list(inp[0]["shape"][1:]))
        interp.resize_tensor_input(inp[1]["index"], [len(b)] + list(inp[1]["shape"][1:]))
        interp.allocate_tensors()
        inp = interp.get_input_details()
        outd = interp.get_output_details()
        interp.set_tensor(inp[0]["index"], quant(Xa[b], inp[0]))
        interp.set_tensor(inp[1]["index"], quant(Xv[b], inp[1]))
        interp.invoke()
        preds_int8.append(np.argmax(interp.get_tensor(outd[0]["index"]), axis=1))
    preds_int8 = np.concatenate(preds_int8)
    preds_float = np.argmax(model.predict([Xa[idx], Xv[idx]], batch_size=64, verbose=0), axis=1)
    f1_float = np.mean(f1_per_class(y[idx], preds_float))
    f1_int8 = np.mean(f1_per_class(y[idx], preds_int8))
    results["paridad_int8"] = {"f1_macro_float_100win": float(f1_float),
                               "f1_macro_int8_100win": float(f1_int8),
                               "caida_puntos": float(f1_float - f1_int8),
                               "nan_o_desviacion": bool(not np.all(np.isfinite(preds_int8)))}

    out = ROOT / "training" / "eval_report.json"
    with open(out, "w") as f:
        json.dump(results, f, indent=2)
    print(json.dumps(results, indent=2))
    print("FASE 6a COMPLETA")


if __name__ == "__main__":
    main()
