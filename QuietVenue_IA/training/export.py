#!/usr/bin/env python3
"""Fase 6b - Export y verificacion del .tflite INT8 contra el presupuesto:
<=128 KB, <=1 MMAC, latencia estimada = MACs*15 ciclos / 160 MHz.
Escribe training_report.md con metricas y comparativa de presupuesto."""
import json
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parent.parent
CFG = yaml.safe_load(open(ROOT / "config.yaml"))


def main():
    tfl = ROOT / "export" / "model_int8.tflite"
    kb = tfl.stat().st_size / 1024
    train = json.load(open(ROOT / "training" / "train_report.json"))
    ev = json.load(open(ROOT / "training" / "eval_report.json"))
    macs = train["macs_per_inference"]
    mmac = macs / 1e6
    lat_ms = macs * CFG["budget"]["cycles_per_mac"] / (CFG["budget"]["cpu_mhz"] * 1e6) * 1000

    ok_kb = kb <= CFG["budget"]["max_tflite_kb"]
    ok_mmac = mmac <= CFG["budget"]["max_mmac_per_inference"]
    parity = ev.get("paridad_int8", {})
    ok_parity = parity.get("caida_puntos", 99) <= CFG["budget"]["max_f1_parity_drop"]

    report = f"""# Quiet Venue M1 - training_report.md

## Dispositivo y coste temporal
- Dispositivo usado: **{train['device']}**
- Log: {train['device_log']}
- Tiempo total de entrenamiento: {train['time_total_s']:.1f} s ({train['epochs_run']} epochs)
- (GPU no disponible en Windows nativo con TF>=2.11; pipeline 100% CPU. Con GPU funcional
  se usaria batch_size 256; en CPU batch_size 64. El modelo ~{train['params']} params
  tarda segundos por epoch en CPU.)

## Metricas
### test (dev split propio)
- F1 macro: {ev['test']['f1_macro']:.4f}
- F1 por clase: {json.dumps(ev['test']['f1_por_clase'], indent=2)}
- **F1 arrastre: {ev['test']['f1_arrastre']:.4f}** (objetivo >= 0.90)
- Gate OOD: {json.dumps(ev['test'].get('gate_ood', {}))}
- Ventanas de arrastre mal clasificadas (clip_id): {ev['test'].get('arrastre_errores_clip_id', [])[:10]}

### test-2 (eval set FSD50K, independiente)
- F1 macro: {ev['test2']['f1_macro']:.4f} (objetivo >= 0.85)
- F1 por clase: {json.dumps(ev['test2']['f1_por_clase'], indent=2)}
- Gate OOD: {json.dumps(ev['test2'].get('gate_ood', {}))}

## Paridad INT8 vs float (100 ventanas, TFLite Interpreter)
- F1 macro float: {parity.get('f1_macro_float_100win', 'n/a')}
- F1 macro int8: {parity.get('f1_macro_int8_100win', 'n/a')}
- Caida: {parity.get('caida_puntos', 'n/a')} puntos (limite 2.0) -> {'OK' if ok_parity else 'FALLO'}

## Presupuesto (limites vs medidos)
| Metrica | Limite | Medido | Estado |
|---|---|---|---|
| Tamanio .tflite | <= 128 KB | {kb:.1f} KB | {'OK' if ok_kb else 'FALLO'} |
| MACs/inferencia | <= 1 MMAC | {mmac:.3f} MMAC ({macs} MACs) | {'OK' if ok_mmac else 'FALLO'} |
| Latencia estimada (ESP32-C6 @160 MHz, 15 ciclos/MAC) | - | {lat_ms:.2f} ms | info |

## Artefactos finales (sin audio crudo)
- data/processed/dataset.npz (solo features)
- export/model_int8.tflite
"""
    (ROOT / "training_report.md").write_text(report, encoding="utf-8")
    print(report)
    print("FASE 6b COMPLETA -> training_report.md")


if __name__ == "__main__":
    main()
