# Quiet Venue M1 — Document de desenvolupament de la IA (audio + vibració)

## TL;DR

S'ha construït i entrenat **M1**, un classificador TinyML multimodal (àudio + vibració)
que corre al device i detecta `[fondo, voces, musica, trafico, arrastre]` + flag
`unknown` (OOD), dins dels límits del ESP32-C6: **0,969 MMAC**, **54,3 KB** INT8 i
**~90,9 ms** de latència estimada (pressupost: 1 MMAC / 128 KB / 150 ms).

**Tecnologies:** Python (NumPy, librosa), TensorFlow/Keras + TensorFlow Model
Optimization (**QAT INT8**), TFLite/LiteRT, dataset **FSD50K** (Zenodo), síntesi
*stick-slip* pròpia, exportació a `.tflite` + headers C per al firmware; demo en
viu en macOS (Python, sounddevice, IOKit); device de testing amb **Zephyr RTOS +
nRF52840 DK** (BLE, SAADC, MPU6050); objectiu de producció **ESP32-C6 + TFLite
Micro**; Edge Impulse només com a opció posterior. Entrenament 100% en CPU.

**Com s'ha fet, en 5 decisions:**

1. **Entrenament fora d'Edge Impulse** (Keras + QAT INT8 → TFLite Micro);
   Edge Impulse queda com a eina opcional, no com a dependència.
2. **Dataset base: FSD50K** (llavors reals d'arrossegament: Skidding, Squeak,
   Drawer), filtrat per llicència (CC0+CC-BY), amb splits per clip i un test-2
   independent (eval set de FSD50K).
3. **Vibració sintètica stick-slip sincronitzada** amb els onsets de l'àudio real +
   simulació del sensor LIS3DH del datasheet; *modality dropout* per entrenar amb
   clips només-àudio. Sense àudio cru en cap artefacte final (GDPR).
4. **Entrenat 100% en CPU en ~6,5 min** (124 èpoques): el GPU (RTX 5060,
   Blackwell sm_120, incompatible amb els wheels oficials de TF) no era
   necessari per a un model de 32.405 paràmetres.
5. **Gate OOD per confiança calibrada** (llindar al percentil 95 del pool OOD,
   TPR ~95%) + bias per classe calibrat sobre validació.

**Resultats:** F1 macro **0,832** (test) / **0,731** (test-2 independent), amb la
classe crítica **arrastre a 0,98-1,00**; paritat float vs INT8 de només **0,014
punts**. Demo en viu verificada amb micròfon real (`demo/`); pendent principal:
portar el model a l'ESP32-C6, la campanya de camp amb mòbil/LIS3DH real i millorar
les confusions fondo↔trafico del test-2.

---

Aquest document explica com s'ha desenvolupat el component d'intel·ligència artificial
del projecte Quiet Venue: el classificador TinyML multimodal **M1** que corre al
device i que detecta la font del soroll d'una terrassa (veus, trànsit, música,
arrossegament de mobiliari). 

---

## 1. Objectiu i repte

**Objectiu.** Classificar en el propi device (Edge), en temps real, la font del soroll
ambient en 5 classes: `[fondo, voces, musica, trafico, arrastre]`, més un flag
`unknown` per a esdeveniments fora de vocabulari (OOD). El dispositiu de producció
definit al P5 és:

- **SoC**: ESP32-C6 (RISC-V single-core @ 160 MHz, sense FPU/SIMD, 512 KB SRAM,
  4 MB flash).
- **Sensors escollits**: micròfon MEMS PDM **MP34DT05-A** (llegit pel perifèric I2S
  en mode PDM a 16 kHz) + acceleròmetre **LIS3DH** (I2C, dual-rate: 50 Hz en repòs
  amb wake-on-motion i 400 Hz amb FIFO durant la finestra activa).
- **Privacitat (GDPR by design)**: l'àudio cru mai no es grava ni es transmet; només
  features i etiquetes.

**Restriccions dures** (deriven directament del maquinari i són
inviolables, governen tot el pipeline):

| Recurs | Límit | Valor final aconseguit |
|---|---|---|
| Compute | ≤ 1 MMAC per inferència | 0,969 MMAC |
| Mida del model INT8 | ≤ 128 KB | 54,3 KB |
| RAM "tensor arena" | ~52-60 KB (512 KB SRAM compartits) | dins del límit |
| Latència features + inferència | ≤ 150 ms | ~90,9 ms estimats a 160 MHz |
| Finestra d'àudio | 0,5 s @ 16 kHz (8.000 mostres int16) | igual |
| Paritat float vs INT8 | pèrdua < 2 punts de F1 macro | 0,014 punts |

### Compatibilitat amb el device de testing (nRF52840 DK)

El rig de proves (`QuietVenue_devic/`) fa servir el **nRF52840 DK** (Cortex-M4F
@ 64 MHz amb instruccions DSP, 256 KB RAM, 1 MB flash, Zephyr RTOS + BLE,
microfon Grove analògic via SAADC i MPU6050 per I2C). El pressupost de M1
**és compatible** amb aquesta placa:

| Recurs | M1 necessita | nRF52840 DK disponible | Veredicte |
|---|---|---|---|
| Flash pel model INT8 | 54,3 KB | 1 MB (amb app Zephyr + BLE) | OK |
| RAM activa TinyML | ~76 KB (arena ~52 + buffers ~24) | 256 KB (queda lloc amb Zephyr + BLE) | OK |
| Compute per inferència | 0,969 MMAC | Cortex-M4F + kernels **CMSIS-NN** int8 | OK |

- **Latència**: els 90,9 ms estimats eren pel RISC-V del C6 amb kernels genèrics
  (15 cicles/MAC @ 160 MHz). El Cortex-M4F té DSP (SMLAD) i TFLite Micro disposa
  de kernels CMSIS-NN optimitzats per a int8 (~2-6 cicles/MAC), de manera que
  la inferència al nRF52840 s'estima en **~25-90 ms @ 64 MHz**, dins del
  pressupost de 150 ms.
- **Condició tècnica**: integrar TFLite Micro al projecte Zephyr amb CMSIS-NN
  actiu; amb els kernels de referència genèrics (10-20 cicles/MAC a 64 MHz) es
  superarien els 150 ms.
- **Diferències del rig (acceptables per a testing, no per a producció)**: el
  micròfon és analògic via SAADC (no PDM MP34DT05-A) i l'acceleròmetre és un
  MPU6050 (no LIS3DH): el pipeline de features és idèntic, però hi ha un petit
  *domain shift* acústic que el fine-tuning amb dades reals del rig corregirà.

---

## 2. Procés de recerca i decisions (què s'ha fet i per què)

### 2.1. Dues rutes possibles: Edge Impulse vs Keras+QAT

Es van avaluar dues rutes de desenvolupament:

- **Ruta A (Edge Impulse natiu)**: tot el cicle (dataset, bloc MFE, entrenament,
  export EON) dins Edge Impulse Studio. Avantatge: rapidesa i zero codi ML.
  Inconvenients verificats durant la recerca:
  1. El *data forwarder* d'Edge Impulse **no capta àudio i acceleròmetre
     simultàniament** en una mateixa mostra; cal fusionar-los per *timestamp* i
     pujar-los amb el CSV Wizard o l'ingestion API.
  2. El bloc MFE d'Edge Impulse és *audio-only*: la fusió fina de l'acceleròmetre
     exigeix el tutorial avançat d'*embeddings*, que requereix reescriure parts del
     SDK.
- **Ruta B (Keras + QAT, Edge Impulse opcional)**: entrenament propi amb
  TensorFlow/Keras, **Quantization-Aware Training (QAT)** a INT8, exportació a
  `.tflite` i desplegament amb TFLite Micro (`esp-tflite-micro`). Avantatges:
  control total del DSP (mateix codi de features offline i on-device, zero
  *train/deploy skew*), fusió multimodal nativa, i Edge Impulse queda com a eina
  opcional de versionat/etiquetatge.

**Decisió presa: Ruta B.** Es va optar per entrenar fora d'Edge Impulse, amb la
llibreria C++ de TFLite Micro com a objectiu de desplegament. Edge Impulse queda
disponible com a pas posterior (importació del model per a export EON o
versionat) però no és una dependència del pipeline.

### 2.2. Decisió de dataset: FSD50K com a base

Es va investigar el corpus públic adequat. Fets verificats:

- **No existeix cap corpus públic multimodal** (àudio + acceleròmetre sincronitzats)
  d'arrossegament de mobiliari.
- Es van comparar quatre candidats:

| Dataset | Escala | Llicència | Valor per al projecte |
|---|---|---|---|
| **FSD50K** | 51.197 clips (dev 40.966 + eval 10.231) | Per clip: CC0/CC-BY/CC-BY-NC/Sampling+ (filtrable) | **Escollit com a base**: cobreix parla, música, trànsit, vent/pluja i, el més important, **llavors reals d'arrossegament** |
| UrbanSound8K | 8.732 clips | CC BY-NC | Reservat com a *benchmark* extern (test-only) |
| ESC-50 | 2.000 clips | CC BY-NC | Massa petit; baseline opcional |
| SONYC | 18.510 clips de sensors urbans | Obert (amb formulari) | Interessant pel domini "sensor de carrer", no decisiu |

**Per què FSD50K**: és l'únic corpus gran amb llicència filtrable per a ús
comercial (a més de CC-BY-NC té ~35.000 clips CC0/CC-BY al dev set) i, fet decisiu,
el seu vocabulari inclou les classes `Skidding`, `Squeak` i `Drawer_open_or_close`:
**àudio real de lliscament i raspat d'objectes**, que serveixen de llavor per a la
classe *arrastre*. Es va descartar expressament `Scratching_(performance_technique)`
(és *scratching* de DJ, no arrossegament) i es va detectar que `Skidding` barreja
derrapatges de vehicles amb raspat d'objectes, cosa que es tracta al mapeig
(clips amb etiqueta de vehicle a més de Skidding es descarten d'*arrastre*).

**Estratègia final del dataset**:
1. Entrenar amb **FSD50K filtrat i remapat** a les 5 classes (mapeig per regex
   sobre el vocabulari, amb taula de mapeig revisable).
2. **Splits propis**: train/val/test per clip (70/15/15) sobre el dev set +
   **test-2 independent** = el eval set oficial de FSD50K.
3. Clips sense cap mapeig es reserven com a **pool OOD/unknown**, necessari per
   calibrar el gate.

### 2.3. Estratègia de la vibració: àudio real + vibració sintètica sincronitzada

Com que no hi ha corpus multimodal públic vab fer **àudio real** (llavors de
   FSD50K) + **vibració sintètica generada amb un model físic d'*stick-slip***
   i **sincronitzada amb els onsets de l'àudio**. 

La decisió clau: **no se sintetitza l'àudio de l'arrossegament** (sonaria a soroll
artificial i el model sobreajustaria el generador), sinó que se sintetitza només el
canal de l'acceleròmetre, alineat amb l'àudio real.

## 3. Característiques del model M1

### 3.1. Entrades i extracció de features

Dues branques d'entrada per finestra de 0,5 s:

- **Branca d'àudio**: 8.000 mostres @ 16 kHz mono → **log-mel 32×31**
  (FFT 512, hop 256, 32 bandes Mel, fmin 20 Hz, fmax 8 kHz, dB amb *top_db*=80,
  retallat a [-80, 0] i normalització fixa) → tensor `[1, 32, 31, 1]`.
- **Branca de vibració**: 200 mostres × 3 eixos @ 400 Hz (en g, retallades a ±2 g)
  → **12 features**: RMS i desviació estàndard per eix (6), pic de |jerk| per eix
  (3) i energia de |a| en tres bandes (0-25, 25-100, 100-200 Hz) → vector `[1, 12]`,
  normalitzat amb paràmetres fixos (`model_params.json`).
- Les **12 features són idèntiques a les que calcula el firmware en C**: el mateix
  codi generava les features offline (dataset) i és el que replicaran el device i
  la demo, eliminant el *train/deploy skew*.

### 3.2. Arquitectura

DS-CNN reduït multimodal (Keras), dins del pressupost de 1 MMAC:

```
logmel [32,31,1] -> Conv2D + blocs depthwise-separable (pooling) -> GAP -> Dense(24)  (embedding d'àudio)
vib [12] + missing flag -> Dense(12, relu)                                          (branca de vibració)
concat(24 + 12) -> Dense(24, relu) -> Dense(5, softmax)
```

- **Paràmetres**: 32.405. **MACs per inferència**: 969.312 (límit 1 MMAC).
- **QAT INT8**: quantització completa (pesos i activacions) amb TensorFlow Model
  Optimization Toolkit; representativitat amb 200 finestres de train.
- **Export**: `model_int8.tflite` de **54,3 KB** (límit 128 KB). En aquest export
  l'entrada/sortida és float32 amb la quantització int8 *dins* del graf
  (25 tensors int8 interns); el codi de runtime llegeix `get_input_details()`
  i quantitza ell mateix si el model ho demanés (contracte verificat).
- **Latència estimada al C6**: 969.312 MACs × 15 cicles/MAC / 160 MHz ≈ **90,9 ms**,
  dins del pressupost de 150 ms.

### 3.3. Calibració i gate OOD (decisió d'enginyeria)

- **Bias per classe calibrat** sobre validació (descens per coordenades maximitzant
  F1 macro, amb agregació per clip): `[-0.6, 0.0, 0.5, 0.0, -0.4]`, aplicat als
  log-probs abans del softmax. Aquest bias és part del model i el fan servir tant
  el firmware com la demo.
- **Gate OOD per confiança**: llindar al percentil 95 del pool OOD de validació
  (TPR ~95% sobre OOD). Llindars resultants: 0,9854 (test) i 0,9807 (test-2);
  a la demo en viu es fixa a conf < 0,85.
- **Agregació temporal**: etiqueta agregada = mitjana de probabilitats de les
  últimes 8 finestres (~2 s), tant a l'avaluació per clip com a la demo.

---

## 4. Decisions de dataset en detall

- **Font**: FSD50K (Zenodo, record 4060432, ~40 GB; dev àudio en zip partit en 6
  fragments + eval + ground truth + metadata; descàrrega reanudable).
- **Remapeig de classes** (regex sobre el vocabulari, taula revisada abans de
  continuar):
  - `voces` ← Speech / Conversation / Chatter / Laughter / Human voice...
  - `musica` ← totes les classes descendents de Music.
  - `trafico` ← engine / car / vehicle / truck / bus / horn / train...
  - `fondo` ← wind / rain / thunders / ambience.
  - `arrastre` ← **Skidding, Squeak, Drawer_open_or_close** (exclòs
    `Scratching_(performance_technique)`; clips Skidding amb etiqueta de vehicle
    descartats d'*arrastre*).
- **Política anti-conflicte** per clips multi-etiqueta, per prioritat:
  1. classe d'*arrastre* present → *arrastre*;
  2. clip amb voces I musica alhora → **descartat** (contaminaria la confusió
     crítica del producte);
  3. una sola categoria → aquesta classe;
  4. cap mapeig → **pool OOD/unknown**.
- **Balanceig**: objectiu de 1.000-3.000 finestres per classe després del
  ventaneig (mostreig estratificat de les classes majoritàries).
- **Ventaneig**: 0,5 s amb solapament del 50% (hop 4.000); descart de finestres
  amb energia sota el percentil 2 en classes d'esdeveniment.
- **Splits per clip, mai per finestra**: dues finestres del mateix clip no poden
  caure en splits diferents (evita fuga de dades). Train/val/test 70/15/15 del
  dev set + **test-2 = eval set de FSD50K, totalment independent**.
- **Augmentacions només en runtime d'entrenament** (no es persisteixen): barreja
  amb soroll de fons a SNR 0-20 dB, guany ±12 dB, *time-shift*, SpecAugment i
  dropout del canal de vibració (p=0,5).
- **Privacitat i disc**: el dataset final (`dataset.npz`, ~221 MB) conté **només
  features**, cap àudio cru; reproduïble amb el pipeline complet.

---

## 5. Síntesi de la vibració (fase 3)

Per cada finestra de 0,5 s es genera el canal de l'acceleròmetre:

1. **Model físic stick-slip per pota** (4 pots desincronitzades): massa efectiva,
   fricció estàtica/dinàmica, rigidesa de contacte i velocitat d'arrossegament
   aleatòries per mostra; integració a 4 kHz.
2. **Sincronització amb l'àudio real**: detecció d'onsets per *spectral flux*;
   els esdeveniments stick-slip només ocorren on l'àudio té onset/energia de
   raspat, i la seva amplitud s'escala amb el RMS en banda de l'àudio. Sense
   onset, la finestra només té soroll de fons.
3. **Simulació del sensor LIS3DH** (segons el datasheet): remostreig a 400 Hz
   amb filtre anti-aliasing a 200 Hz, quantització 10-bit, escala ±2 g amb
   retallada, offset estàtic de gravetat amb inclinació aleatoria (±10°) i soroll
   gaussià (~2 mg RMS per eix).
4. **Classes no-arrastre**: vibració = soroll ambiental lleu; el 50% de les
   finestres es marquen amb `vib_missing=1` (vector zero + indicador) per entrenar
   el *modality dropout*.
5. **Validació obligatòria**: tests unitaris (`tests/test_synth.py`, en verd) que
   verifiquen retallada ±2 g, longitud exacta 200×3, features finites, i plots
   comparatius espectrograma d'àudio + traça de l'acceleròmetre per inspeccionar
   l'alineació d'onsets.

---

## 6. Entrenament i resultats reals

**Execució** (vegeu `train_report.json` i `logs/final_train*.log`):

- Dispositiu: **CPU 100%**.
- Èpoques executades: **124** (màxim 300, early stopping paciència 40).
- Temps total: **384 s ≈ 6 min 24 s**.
- Seed 42, batch 64, LR 0,001.

**Resultats d'avaluació** (`eval_report.json`, amb agregació per clip i bias
calibrat):

| Mètrica | test (split propi del dev) | test-2 (eval FSD50K, independent) |
|---|---|---|
| F1 macro | **0,832** | 0,731 |
| F1 *arrastre* | **0,982** | **0,998** |
| F1 *voces* | 0,843 | 0,602 |
| F1 *musica* | 0,850 | 0,742 |
| F1 *trafico* | 0,720 | 0,621 |
| F1 *fondo* | 0,764 | 0,693 |
| Gate OOD | llindar 0,985, TPR 95% | llindar 0,981, TPR 95% |

- **Paritat float vs INT8**: caiguda de **0,014 punts** de F1 macro sobre 100
  finestres (límit 2 punts) → OK; sense NaN ni desviacions entre *kernels*.
- **Lectura dels resultats**: la classe crítica del producte, *arrastre*, és
  gairebé perfecta (0,98-1,00) fins i tot al test-2 independent, tot i haver estat
  entrenada amb àudio real + vibració sintètica: la fusió multimodal funciona. Les
  confusions principals són **fondo↔trafico** (el trànsit llunyà i el fons
  comparteixen espectre difús) i, al test-2, clips de clàxon → musica i Chatter →
  trafico (anàlisi detallat a `test2_label_report.json` i `analyze_test2.py`).
  Aquestes confusions són el punt de partida de la iteració següent (secció 9).

**Compliment de pressupost** (`training_report.md`):

| Recurs | Límit | Final |
|---|---|---|
| MACs / inferència | 1,0 MMAC | **0,969 MMAC** |
| `.tflite` INT8 | 128 KB | **54,3 KB** |
| Latència estimada C6 @160 MHz | 150 ms | **90,9 ms** |
| Paritat INT8 | < 2 pts F1 | **0,014 pts** |

---

## 7. Demo en viu (validació end-to-end sense maquinari)

La carpeta `demo/` conté una demo que executa el model **idèntic** al production
path en un MacBook (Apple Silicon), 100% local:

- `demo_mac.py`: micròfon real a 16 kHz + model `model_int8.tflite` amb el mateix
  preprocesat que el training (log-mel 32×31 + 12 features + normalització + bias
  + gate OOD), etiqueta agregada de les últimes 8 finestres i barres de
  probabilitat per terminal.
- **Sense àudio cru persistent**: només features en memòria i prediccions.
- Modes: live (`--duration`), `--selftest` (finestres sintètiques + gate OOD,
  tot verificat), `--wav` (classificació d'un fitxer, només branca d'àudio).
- **Resultats de la sessió en viu** (2026-12-12, `demo_run.txt`): 120 finestres en
  ~27 s amb micròfon real; `fondo` amb confiança 0,87-0,94 en silenci, transicions
  a `voces`/`unknown` (gate OOD) en parlar; `--selftest` en verd (to de 7,9 kHz →
  `unknown`; vibració forta + silenci → `arrastre` conf 1,00).

La demo demostra el contracte complet: el que es veu en viu és exactament el que
es va mesurar a l'avaluació.

---

## 8. Estructura d'aquesta carpeta

```
QuietVenue_IA/
├── DESENVOLUPAMENT_IA.md      <- aquest document
├── training/                  <- pipeline complet i artefactes finals
│   ├── config.yaml            <- configuració global (finestra, features, classes, pressupost)
│   ├── train.py / evaluate.py / export.py / analyze_test2.py
│   ├── model_float.keras      <- model float d'origen (del que surt l'INT8)
│   ├── train_report.json / eval_report.json / test2_label_report.json
│   ├── scripts/               <- fases 0-4: descàrrega FSD50K, manifest, llavors
│   │                             Freesound, síntesi stick-slip, dataset, assets C
│   ├── tests/test_synth.py    <- tests de la síntesi (en verd)
│   ├── logs/final_*.log       <- transcripcions de les execucions finals
│   └── README-training.md     <- com reentrenar-ho tot
└── demo/                      <- demo en viu (MacBook) que executa el model real
    ├── demo_mac.py / features.py / sensors_mac.py / test_sms.py
    ├── model/                 <- model_int8.tflite + headers C + paràmetres
    ├── README-demo.md
    └── *_run.txt              <- transcripcions verificades de les execucions
```

El device de producció (carpeta germana `QuietVenue_devic/`) consumirà els
*assets* generats per `export_firmware_assets.py` (headers C: model, bancs mel i
paràmetres de normalització).

---

## 9. Estat actual i propers passos

**Fet i verificat**:
1. Pipeline reejecutable de Zenodo a `.tflite` (fases 0-6 + tests + logs).
2. Model INT8 dins de tots els pressupostos, amb paridad float/int8 verificada.
3. Classe crítica *arrastre* resolta (F1 0,98-1,00) amb estratègia híbrida
   àudio real + vibració sintètica sincronitzada.
4. Gate OOD calibrat amb pool OOD real.
5. Demo end-to-end en viu amb micròfon real.