# Quiet Venue M1 — Tema TRAINING (cómo se entrenó el modelo de la demo)

Esta carpeta reúne el material del **entrenamiento** del clasificador TinyML
multimodal (audio + vibración) que se ejecuta en la demo de `../` (`demo_mac.py`,
modelo `../model/model_int8.tflite`). Es la cara "training" del día de la demo:
aquí está el código, los informes, los logs y el modelo float del que sale el
INT8 exportado.

## Pipeline (orden obligatorio, 100 % local)

```
Fase 0    scripts/download_fsd50k.py  -> data/raw/fsd50k (FSD50K, Zenodo, ~40 GB)
Fase 1    scripts/build_manifest.py    -> data/manifest.csv (licencias + mapeo de clases)
Fase 2    scripts/freesound_seeds.py   -> OPCIONAL, requiere FREESOUND_API_KEY
Fase 3    scripts/synth_vibration.py  -> síntesis stick-slip + validación (tests en tests/)
Fase 4    scripts/build_dataset.py    -> data/processed/dataset.npz (SOLO features, sin audio crudo)
                                       + logs/final_ds.log
Fase 5    train.py                     -> model_float.keras + logs/final_train*.log
Fase 6a   evaluate.py                  -> eval_report.json, test2_label_report.json + logs/final_eval*.log
Fase 6b   export.py                    -> model_int8.tflite + training_report.md + logs/final_export.log
Extra     scripts/export_firmware_assets.py -> headers C (model_c6.h, mel_bank.h, norm_params.h)
                                       que usa el device y la demo (../model/)
```

Todos los scripts de las fases 0-4 están en `scripts/` de esta carpeta (copias
idénticas al repo IoT raíz). Utilidades: `scripts/check_zenodo.py` (comprueba que
Zenodo responde antes de descargar) y `scripts/check_env.py` (verifica las
dependencias instaladas). Tests de la síntesis: `python tests/test_synth.py`
(deben quedar en verde, como en el repo original).

- `train.py` — modelo multimodal Keras: rama log-mel 32x31x1 + rama vibración (12)
  con modality-dropout, head softmax de 5 clases; QAT INT8.
- `evaluate.py` — métricas por split, **agregación por clip**, calibración de bias
  por clase sobre val (coordinate descent maximizando F1 macro) y **gate OOD**
  por confianza (percentil 95 sobre el pool OOD, TPR ~95 %).
- `export.py` — verificación de presupuesto (tamaño/MACs) y volcado de artefactos.
- `analyze_test2.py` — análisis del split externo FSD50K (test-2).

## Resultados (ver `training_report.md` y los JSON)

| Métrica | test (dev propio) | test-2 (FSD50K, independiente) |
|---|---|---|
| F1 macro | 0.8319 | 0.7312 |
| F1 arrastre | 0.9819 | 0.9976 |
| Gate OOD | umbral 0.9854, TPR 0.95 | umbral 0.9807, TPR 0.95 |

- Paridad float vs INT8: caída de 0.0137 puntos F1 (límite 2.0) -> OK.
- Presupuesto: `.tflite` **54.3 KB** (límite 128 KB), **0.969 MMACs** (límite 1 MMAC),
  latencia estimada 90.87 ms en ESP32-C6 @160 MHz.
- Clases: `[fondo, voces, musica, trafico, arrastre]` + `unknown` (índice 5, gate OOD).
- Bias calibrado aplicado en inferencia (el que usa el firmware y la demo):
  `[-0.6, 0.0, 0.5, 0.0, -0.4]`; en la demo el gate OOD se fija a conf < 0.85.

## Archivos

- `train.py`, `evaluate.py`, `export.py`, `analyze_test2.py` — código de las fases 5-6.
- `model_float.keras` — modelo float entrenado (del que se deriva el INT8).
- `training_report.md`, `train_report.json`, `eval_report.json`, `test2_label_report.json` — informes.
- `logs/final_*.log` — transcripción de las ejecuciones finales (dataset, train x2, eval x2, export).
- `config.yaml` — configuración global (ventana 0.5 s @16 kHz, FFT 512/hop 256, 32 mels,
  vibración 200x3 @400 Hz, clases, presupuesto).
- `requirements-training.txt` — dependencias del pipeline de entrenamiento.
- `scripts/` — pipeline completo de dataset (fases 0-4) + utilidades:
  `download_fsd50k.py` (**descarga FSD50K desde Zenodo**, record 4060432: dev audio en
  zip partido en 6 partes + eval set + ground truth + metadata, reanudable, ~40 GB;
  uso: `python scripts/download_fsd50k.py`), `build_manifest.py` (fase 1),
  `freesound_seeds.py` (fase 2, opcional con `FREESOUND_API_KEY`),
  `synth_vibration.py` (fase 3, síntesis stick-slip; `build_dataset.py` la importa),
  `build_dataset.py` (fase 4 -> `dataset.npz`), `export_firmware_assets.py` (headers
  C para el device/demo), `check_zenodo.py` y `check_env.py` (diagnóstico previo).
- `tests/test_synth.py` — tests unitarios de la síntesis de vibración
  (`python tests/test_synth.py` -> "TODOS LOS TESTS EN VERDE").

## Relación con la demo (`../`)

`export.py` genera el `model_int8.tflite` que la demo carga desde `../model/`.
La demo replica exactamente este preprocesado (log-mel 32x31 + 12 features de
vibración + normalización + bias + gate OOD), así que lo que se ve en vivo es lo
que se midió aquí.

## Cómo reentrenar (en el repo IoT completo)

Los scripts usan `ROOT = parent.parent` y leen `config.yaml` y
`data/processed/dataset.npz` de ahí, así que para reejecutar el pipeline hay que
trabajar en el **repo IoT raíz** (donde `scripts/` y `training/` son hermanos).
Esta carpeta es una copia fiel de los artefactos de training para el día de la
demo. El `dataset.npz` (~221 MB, solo features, sin audio crudo) **no se incluye**:
se regenera con el pipeline completo del repo IoT:

```bash
pip install -r requirements-training.txt
# dentro del repo IoT raíz (los scripts usan ROOT = parent.parent):
for s in scripts/download_fsd50k.py scripts/build_manifest.py scripts/freesound_seeds.py \
         scripts/synth_vibration.py scripts/build_dataset.py training/train.py \
         training/evaluate.py training/export.py; do python $s || exit 1; done
# Fase 0 sola (descarga del dataset): python scripts/download_fsd50k.py
```
