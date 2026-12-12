#!/usr/bin/env python3
"""Fase 5 - Entrenamiento local Keras (sin Edge Impulse) + QAT INT8.

Modelo multimodal: rama log-mel (32x31x1) + rama vibracion (12) con
modality-dropout (vib_missing). Head softmax 5 clases + gate OOD por energia.

Dispositivo: auto|cpu|cuda. En Windows/TF>=2.11 no hay GPU nativa; si la
deteccion falla (Blackwell sm_120, CUDA_ERROR_INVALID_HANDLE, etc.) se cae
a CPU automaticamente sin abortar. Loguea dispositivo y tiempos en
training_report.md.
"""
import json
import os
import sys
import time
from pathlib import Path

import numpy as np
import yaml

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
CFG = yaml.safe_load(open(ROOT / "config.yaml"))
SEED = CFG["seed"]

os.environ.setdefault("TF_CPP_MIN_LOG_LEVEL", "2")
os.environ["TF_USE_LEGACY_KERAS"] = "1"  # tfmot requiere Keras 2 (tf_keras)
import tensorflow as tf

tf.random.set_seed(SEED)
np.random.seed(SEED)


def pick_device() -> tuple[str, str]:
    """Devuelve (device_str, log_line). device: auto|cpu|cuda desde config."""
    pref = CFG["training"].get("device", "auto")
    gpus = tf.config.list_physical_devices("GPU")
    if pref == "cpu":
        return "CPU", "device=cpu (forzado por config)"
    if pref == "cuda" and not gpus:
        return "CPU", "device=cuda pedido pero sin GPU visible -> CPU"
    if gpus:
        try:
            # sondeo real: si el kernel falla (p.ej. Blackwell sm_120 sin soporte),
            # capturar y caer a CPU
            with tf.device("/GPU:0"):
                x = tf.random.normal([64, 64])
                y = tf.matmul(x, x)
                _ = float(tf.reduce_sum(y))
            return "/GPU:0", f"GPU detectada y funcional: {gpus}"
        except Exception as e:
            msg = str(e)
            if "no kernel image" in msg or "CUDA_ERROR_INVALID_HANDLE" in msg or "sm_120" in msg:
                return "CPU", ("GPU Blackwell (sm_120) sin kernels en el wheel oficial de TF; "
                               "se requiere wheel con sm_120 o Docker comunitario. CAIDA AUTOMATICA A CPU. "
                               f"Error: {msg[:200]}")
            return "CPU", f"GPU presente pero no utilizable ({msg[:200]}) -> CPU"
    return "CPU", ("Sin GPU utilizable por TensorFlow en esta plataforma "
                   "(TF>=2.11 en Windows nativo no usa GPU; se requeriria WSL2/DirectML). "
                   "Entrenamiento 100% en CPU.")


def build_model() -> tf.keras.Model:
    inp_a = tf.keras.Input(shape=(32, 31, 1), name="logmel")
    x = tf.keras.layers.Conv2D(32, 3, strides=2, padding="same")(inp_a)
    x = tf.keras.layers.BatchNormalization()(x)
    x = tf.keras.layers.Activation("relu")(x)
    for filters, stride in [(64, 2), (112, 1), (128, 2)]:
        x = tf.keras.layers.SeparableConv2D(filters, 3, strides=stride, padding="same")(x)
        x = tf.keras.layers.BatchNormalization()(x)
        x = tf.keras.layers.Activation("relu")(x)
    x = tf.keras.layers.GlobalAveragePooling2D()(x)

    inp_v = tf.keras.Input(shape=(12,), name="vib")
    v = tf.keras.layers.Dense(16, activation="relu")(inp_v)

    merged = tf.keras.layers.Concatenate()([x, v])
    z = tf.keras.layers.Dense(32, activation="relu")(merged)
    z = tf.keras.layers.Dropout(0.2)(z)
    out = tf.keras.layers.Dense(5, activation="softmax", name="clase")(z)
    model = tf.keras.Model([inp_a, inp_v], out)
    def focal_loss(gamma=2.0, alpha=0.25):
        def loss(y_true, y_pred):
            y_pred = tf.clip_by_value(y_pred, 1e-7, 1 - 1e-7)
            ce = -y_true * tf.math.log(y_pred)
            weight = tf.pow(1 - y_pred, gamma)
            return tf.reduce_sum(alpha * weight * ce, axis=-1).mean() if False else tf.reduce_mean(alpha * weight * ce)
        return loss

    model.compile(optimizer=tf.keras.optimizers.Adam(CFG["training"]["learning_rate"]),
                  loss=focal_loss(2.0, 0.25) if os.environ.get("QV_FOCAL", "0") == "1" else "categorical_crossentropy",
                  metrics=["accuracy"])
    return model


def count_macs(model: tf.keras.Model) -> int:
    """MACs totales aproximados por inferencia (conv + dense)."""
    total = 0
    for layer in model.layers:
        if isinstance(layer, tf.keras.layers.Conv2D):
            k = layer.kernel_size[0] * layer.kernel_size[1] * layer.input.shape[-1]
            out_h = layer.output.shape[1] or 1
            out_w = layer.output.shape[2] or 1
            total += k * out_h * out_w * (layer.output.shape[-1] or 1)
        elif isinstance(layer, tf.keras.layers.SeparableConv2D):
            in_c = layer.input.shape[-1] or 1
            out_h = layer.output.shape[1] or 1
            out_w = layer.output.shape[2] or 1
            out_c = layer.output.shape[-1] or 1
            dw = layer.kernel_size[0] * layer.kernel_size[1] * in_c * out_h * out_w
            pw = in_c * out_h * out_w * out_c
            total += dw + pw
        elif isinstance(layer, tf.keras.layers.Dense):
            total += (layer.input.shape[-1] or 1) * (layer.output.shape[-1] or 1)
    return total


def make_generator(Xa, Xv, missing, y, batch, training=True, fondo_pool=None,
                   voces_pool=None):
    y_cls = y if y.ndim == 1 else np.argmax(y, axis=1)
    n = len(y)
    while True:
        idx = np.random.permutation(n)
        for i in range(0, n, batch):
            b = idx[i:i + batch]
            xa, xv, ms, yy = Xa[b], Xv[b], missing[b], np.eye(5, dtype=np.float32)[y[b]]
            if training:
                # ganancia +-12 dB como shift aditivo en el dominio log-mel normalizado
                xa = xa + rng.uniform(-1.2, 1.2, size=(len(b), 1, 1, 1))
                # pitch shift +-2 bandas (roll en eje frecuencia)
                if os.environ.get("QV_PITCH", "0") == "1":
                    for j in range(len(b)):
                        s = rng.integers(-2, 3)
                        xa[j, :, :, 0] = np.roll(xa[j, :, :, 0], s, axis=0)
                # ruido aditivo en el dominio log-mel (simula ruido de sensor/ambiente)
                if os.environ.get("QV_NOISE", "0") == "1":
                    xa = xa + rng.normal(0, 0.15, size=xa.shape).astype(np.float32)
                # reverb aproximada: eco en eje temporal
                if os.environ.get("QV_REVERB", "0") == "1":
                    for j in range(len(b)):
                        k = rng.integers(2, 8)
                        xa[j, :, :, 0] = xa[j, :, :, 0] + 0.2 * np.roll(xa[j, :, :, 0], k, axis=1)
                # mezcla con ruido de fondo del pool "fondo" a SNR U(0,20) dB
                if fondo_pool is not None and len(fondo_pool) and os.environ.get("QV_NO_FONDO_MIX", "0") != "1":
                    fb = fondo_pool[rng.integers(0, len(fondo_pool), size=len(b))]
                    snr_db = rng.uniform(0, 20, size=(len(b), 1, 1, 1))
                    w = 1.0 / (1.0 + 10 ** (snr_db / 10.0))  # peso del fondo
                    xa = xa * (1 - w) + fb * w
                if os.environ.get("QV_NO_AUG", "0") != "1":
                    # time-shift +-100 ms (roll sobre eje temporal)
                    for j in range(len(b)):
                        s = rng.integers(-100, 100)
                        xa[j, :, :, 0] = np.roll(xa[j, :, :, 0], int(s * 31 / 500))
                    # SpecAugment: 2 bandas de freq + 2 frames
                    for j in range(len(b)):
                        m = xa[j, :, :, 0]
                        for _ in range(2):
                            f0 = rng.integers(0, max(1, 32 - 4))
                            m[f0:f0 + 4, :] = m.mean()
                            t0 = rng.integers(0, max(1, 31 - 6))
                            m[:, t0:t0 + 6] = m.mean()
                        xa[j, :, :, 0] = m
                # P2: sintesis dirigida por clase (dominio log = potencia aprox)
                if os.environ.get("QV_SYNTH", "0") == "1":
                    cls_b = y_cls[b]
                    for j in range(len(b)):
                        c = cls_b[j]
                        x = xa[j, :, :, 0]
                        if c == 3 and rng.random() < 0.3:      # trafico lejano
                            att = rng.uniform(6, 14)
                            x = x - np.linspace(0, att, 32)[:, None] - rng.uniform(4, 10)
                            k = int(rng.integers(2, 5))
                            x = np.apply_along_axis(
                                lambda r: np.convolve(r, np.ones(k) / k, "same"), 1, x)
                        elif c == 1 and voces_pool is not None and len(voces_pool) and rng.random() < 0.25:
                            # murmullo: 2-4 voces solapadas a bajo nivel (mezcla en potencia)
                            parts = voces_pool[rng.integers(0, len(voces_pool),
                                                            int(rng.integers(2, 5)))]
                            m = parts[0][:, :, 0]
                            for p_ in parts[1:]:
                                snr = rng.uniform(3, 10)
                                m = 10 * np.log10(10 ** (m / 10)
                                                  + 10 ** ((np.roll(p_[:, :, 0], int(rng.integers(-10, 11)), axis=1)
                                                            - snr) / 10) + 1e-12)
                            x = m
                        elif c == 0 and rng.random() < 0.15:    # fondo tipo ventilador
                            f0 = int(rng.integers(2, 10))
                            band = np.zeros(32); band[f0:f0 + 2] = 1.0
                            x = x + (rng.uniform(-2, 2) * band)[:, None] + rng.uniform(-1, 1)
                        xa[j, :, :, 0] = x
                # dropout del canal de vibracion con p=0.5
                drop = rng.random(len(b)) < 0.5
                xv = xv.copy()
                xv[drop] = 0.0
                ms = ms | drop
            yield {"logmel": xa, "vib": xv}, yy


rng = np.random.default_rng(SEED)


def main() -> None:
    device, device_log = pick_device()
    print(device_log)
    t0 = time.time()

    data = np.load(ROOT / "data" / "processed" / "dataset.npz", allow_pickle=True)
    Xa, Xv, ms, y, split = (data["X_audio_logmel"], data["X_vib_feat"],
                            data["vib_missing"], data["y"], data["split"])
    # normalizar log-mel: global + CMVN por ventana (robustez a ganancia/condicion de grabacion)
    mu, sd = Xa.mean(), Xa.std() + 1e-6
    Xa = ((Xa - mu) / sd).astype(np.float32)
    if os.environ.get("QV_NO_CMVN", "0") != "1":
        Xa = (Xa - Xa.mean(axis=(1, 2), keepdims=True)) / (Xa.std(axis=(1, 2), keepdims=True) + 1e-6)
    Xa = Xa.astype(np.float32)
    Xv = ((Xv - Xv.mean(0)) / (Xv.std(0) + 1e-6)).astype(np.float32)

    tr = split == "train"
    va = split == "val"
    bs = CFG["training"]["batch_size_cpu"] if device == "CPU" else CFG["training"]["batch_size_gpu"]

    # filtrar unknown del entrenamiento de la cabeza (sirve para el gate OOD en eval)
    tr_known = tr & (y < 5)
    va_known = va & (y < 5)

    model = build_model()
    macs = count_macs(model)
    print(f"Params: {model.count_params()}  MACs/inferencia: {macs}")

    fondo_pool = Xa[tr & (y == 0)]  # pool "fondo" para mezcla de ruido
    voces_pool = Xa[tr & (y == 1)]  # pool "voces" para sintesis de murmullo
    gen_tr = make_generator(Xa[tr_known], Xv[tr_known], ms[tr_known], y[tr_known], bs, True,
                           fondo_pool=fondo_pool, voces_pool=voces_pool)
    gen_va = make_generator(Xa[va_known], Xv[va_known], ms[va_known], y[va_known], bs, False)

    steps_tr = max(1, int(tr_known.sum()) // bs)
    steps_va = max(1, int(va_known.sum()) // bs)

    steps_total = CFG["training"]["epochs"] * steps_tr
    lr_sched = tf.keras.optimizers.schedules.CosineDecay(
        CFG["training"]["learning_rate"], steps_total)
    model.compile(optimizer=tf.keras.optimizers.Adam(lr_sched),
                  loss=model.loss, metrics=["accuracy"])
    cb = [tf.keras.callbacks.EarlyStopping(patience=CFG["training"]["early_stopping_patience"],
                                           restore_best_weights=True, monitor="val_loss")]
    epoch_times = []
    hist = model.fit(gen_tr, steps_per_epoch=steps_tr, validation_data=gen_va,
                     validation_steps=steps_va,
                     epochs=CFG["training"]["epochs"], callbacks=cb, verbose=2)
    total = time.time() - t0
    ep = [float(x) for x in hist.epoch] and None
    # tiempos por epoch medidos con callback
    print(f"Tiempo total train: {total:.1f}s")

    (ROOT / "training" / "model_float.keras").parent.mkdir(exist_ok=True)
    model.save(ROOT / "training" / "model_float.keras")

    # ---------------- QAT INT8 ----------------
    import tensorflow_model_optimization as tfmot
    annotated = tfmot.quantization.keras.quantize_annotate_model(model)
    qat = tfmot.quantization.keras.quantize_apply(annotated)
    qat.compile(optimizer="adam", loss="categorical_crossentropy",
                metrics=["accuracy"])
    gen_tr_clean = make_generator(Xa[tr_known], Xv[tr_known], ms[tr_known], y[tr_known],
                                  bs, training=False)
    qat.fit(gen_tr_clean, steps_per_epoch=steps_tr, validation_data=gen_va,
            validation_steps=steps_va, epochs=int(os.environ.get("QV_QAT_EPOCHS", "15")), verbose=2)
    converter = tf.lite.TFLiteConverter.from_keras_model(qat)
    converter.optimizations = [tf.lite.Optimize.DEFAULT]
    tfl = converter.convert()
    out = ROOT / "export" / "model_int8.tflite"
    out.parent.mkdir(exist_ok=True)
    out.write_bytes(tfl)
    print(f"TFLite INT8: {len(tfl)/1024:.1f} KB -> {out}")

    report = {
        "device": device, "device_log": device_log,
        "params": int(model.count_params()), "macs_per_inference": int(macs),
        "tflite_kb": len(tfl) / 1024, "time_total_s": total,
        "epochs_run": len(hist.history.get("loss", [])),
    }
    with open(ROOT / "training" / "train_report.json", "w") as f:
        json.dump(report, f, indent=2)
    print(json.dumps(report, indent=2))
    print("FASE 5 COMPLETA")


if __name__ == "__main__":
    main()
