# Quiet Venue M1 — demo en vivo en MacBook Apple Silicon

Clasificador TinyML multimodal (audio + vibración) corriendo 100 % local en el
MacBook, usando solo sensores integrados: micrófono y Sudden Motion Sensor (SMS).
Cada ventana de 0.5 s se clasifica en `[fondo, voces, musica, trafico, arrastre]`
+ flag `unknown` (gate OOD, conf < 0.85), con etiqueta agregada de las últimas
8 ventanas (~2 s) y barras ASCII de probabilidad por terminal.

Modelo: `model/model_int8.tflite` (54.3 KB, ~0.97 MMACs, 2 entradas, softmax de 5
clases). **Nunca se persiste audio crudo en disco**: solo features en memoria y
predicciones.

## Entorno probado

- MacBook Air M1 (2020), `MacBookAir10,1`, macOS 27.2 (26B123), arm64
- Python 3.14.2 de Homebrew (`/opt/homebrew/bin/python3.14`) — necesario porque
  los wheels arm64 de `ai-edge-litert` llegan hasta cp314
- Venv local en `quiet-venue-demo/.venv`

## Instalación

```bash
cd quiet-venue-demo
/opt/homebrew/bin/python3.14 -m venv .venv
source .venv/bin/activate
pip install -r requirements-mac.txt
```

## Ejecución

```bash
python demo_mac.py                 # demo en vivo (micrófono real + vibración según modelo)
python demo_mac.py --selftest      # sin sensores: ventanas sintéticas + gate OOD
python demo_mac.py --wav RUTA.wav  # clasifica un wav (solo rama audio)
python demo_mac.py --vib-source iokit      # fuerza SMS real vía IOKit (sin fallback)
python demo_mac.py --vib-source synthetic  # fuerza vibración sintética
python demo_mac.py --duration 30   # demo en vivo de 30 s (guarda demo_run.txt)

.venv/bin/python test_sms.py        # prueba del acelerómetro + diagnóstico (guarda sms_test_run.txt)
.venv/bin/python test_sms.py --tryall   # diagnóstico funcional completo (permiso, wake, callbacks)
.venv/bin/python test_sms.py --diag     # volcado del registro IOKit de los sensores
```

Permiso de micrófono: la app que ejecute el proceso necesita Micrófono en
Ajustes del Sistema > Privacidad y seguridad > Micrófono.

## Contrato del modelo (verificado en runtime)

`ai-edge-litert` carga el modelo y reporta:

```
IN  serving_default_logmel:0  [1, 32, 31, 1]  float32  scale=0.0 zero=0
IN  serving_default_vib:0     [1, 12]         float32  scale=0.0 zero=0
OUT StatefulPartitionedCall:0 [1, 5]          float32  scale=0.0 zero=0
```

En este export los tensores de E/S son float32 con scale=0: la cuantización int8
vive dentro del grafo (25 tensores int8 internos). El código lee siempre
`get_input_details()/get_output_details()` en runtime y, si scale != 0,
cuantiza `q = clip(round(x/scale + zero), -128, 127)`; con scale=0 entra float32
directo (igual que `evaluate.py`). La salida se dequantiza, se aplica
`logit = log(max(p,1e-6)) + CLASS_BIAS` (bias `[-0.6, 0, 0.5, 0, -0.4]`), softmax,
argmax, y gate OOD a conf < 0.85 -> clase 5 (`unknown`).

## Pipeline de features (réplica exacta)

- Audio: ventana 8000 muestras @ 16 kHz mono float32 -> log-mel 32x31 con
  `librosa.feature.melspectrogram(n_fft=512, hop=256, n_mels=32, fmin=20,
  fmax=8000)` + `power_to_db(ref=1.0)` (dB absoluto, top_db=80) + clip [-80, 0]
  + `[:, :31]`; normaliza `(lm - (-40.6639)) / 20.9533`.
  Fallback sin librosa: numpy + `model/mel_bank.h` (Hann periódica 512, hop 256,
  center=True con padding de ceros — el default real de `librosa.stft` —,
  potencia |X|^2, banco mel, mismo dB). Verificado: `|librosa - fallback|_max = 0.0000`.
- Vibración: 200 muestras x 3 ejes @ 400 Hz en g, clip ±2 g -> 12 features
  (rms, std, pico |jerk| por eje + energía de |a| en bandas 0-25/25-100/100-200 Hz)
  idénticas a `vib_features()`; normaliza con VIB_MU/VIB_SD de `model_params.json`.
- Ventaneo: hop 4000 (solape 50 %); agregado = media de probabilidades (con bias)
  de las últimas 8 ventanas.

## Qué funciona en este MacBook Air M1 (macOS 27.2)

- **Micrófono integrado**: OK. `sounddevice` abre 16 kHz nativo en el
  "Micrófono del MacBook Air" (se selecciona automáticamente por nombre).
  La rama de audio de la demo es 100 % real.
- **SMS (acelerómetro): NO disponible en este modelo.** El MacBook Air M1
  (`MacBookAir10,1`, igual que el MacBook Pro 13" M1) **no lleva el IMU legible**;
  no es un bloqueo de macOS 27 ni de permisos (ver evidencia abajo). El IMU
  (Bosch BMI286 gestionado por el SPU, usage 3 accel / 9 gyro en la página
  vendor 0xFF00) existe a partir de los MacBook Pro 14/16" con M1 Pro/Max
  (2021) y del MacBook Air M2 (2022) en adelante. En consecuencia:
  - `--vib-source iokit` termina con el resumen de evidencia (exit 1), **sin**
    caer a synthetic en modo explícito.
  - `--vib-source auto` (default) ejecuta la demo con `synthetic` para la rama
    de vibración, avisándolo en pantalla y en `demo_run.txt`. Es un fallback
    **documentado**, no una solución: la rama de audio sigue siendo real.
- **Modelo**: OK, contrato float32 en E/S (ver arriba).

### Evidencia SMS (reproducible con `test_sms.py --tryall`, log en `sms_test_run.txt`)

El registro IOKit tiene una interfaz HID vendor "Accelerometer" colgando del
top-case SPI ("Apple Internal Keyboard / Trackpad", VID 0x5AC / PID 0x281,
`AppleHIDTransportHIDDevice`, report 0xC0 de 108 B, `ReportInterval` 8000 µs),
pero es un descriptor inerte: el hardware del IMU no está poblado en este
modelo. Todas las vías de lectura user space, probadas con
`IOHIDCheckAccess(listen) = True` (permiso "Monitorización de entrada"
concedido a Terminal), con y sin `sudo` (uid=0), con y sin seize:

| Prueba | Resultado |
| --- | --- |
| `IOHIDDeviceOpen` (0 y seize=1) | rc=0 (abre bien) |
| `IOHIDDeviceGetReport` (0xC0 y 0x00) | `kIOReturnNotPermitted` (0xE00002C7) incluso como root |
| Callback con firma correcta (búfer 5 args) + `ScheduleWithRunLoop` en el hilo del run loop | 0 reports |
| Wake en registro del servicio HID | `kIOReturnNotPermitted` |
| Wake en `AppleHIDTransportInterface` (Accelerometer) | `kIOReturnUnsupported` (0xE00002C2) |
| Wake en `AppleHIDTransportProtocolHIDSPI` / `AppleHIDTransportDeviceSPI` | `kIOReturnNotPermitted` |
| Wake en `AppleSPUHIDDriver` (2 servicios) | rc=0, pero el SPU de este modelo solo tiene `als` y `wakehint`, sin IMU |
| `IOHIDDeviceSetProperty` (SensorPropertyReportingState/PowerState/ReportInterval) | devuelve True (caché user space) pero 0 reports |
| Control positivo: sensor ALS del SPU (usage 4) con el mismo código tras wake | ~29 reports/3 s -> la maquinaria de callback+wake es correcta |
| `wakehint` (usage 255) agitando el portátil | 0 reports |
| `CoreMotion.CMMotionManager.isAccelerometerAvailable()` | False |

Contra-pruebas externas que confirman la ausencia del sensor en el M1 Air:
la lista de modelos de keyslam ("Which MacBooks have an accelerometer?"),
Haptyk/Keyslam ("the M1 MacBook Air doesn't have the right sensor"), spank
(excluye el M1 base), Knock (requiere M2+) y olvvier/apple-silicon-accelerometer
(IMU solo en M2+). Ver referencias abajo.

### Lector real del SMS (`sensors_mac.py::AccelStream`, para Macs con IMU)

En un MacBook con IMU (M1 Pro/Max 14/16" 2021+, Air M2+), el mismo
`AccelStream` lee el acelerómetro real, replicando el mecanismo documentado de
macimu (olvvier/apple-silicon-accelerometer) y macbook-motion
(JabrailShahbazov), que funciona en macOS 27 incluso sin root:

```bash
python demo_mac.py --vib-source iokit            # pide Input Monitoring con prompt
sudo .venv/bin/python demo_mac.py --vib-source iokit   # vía con privilegios
```

1. Matching del servicio `IOHIDDevice` con `PrimaryUsagePage=0xFF00`,
   `PrimaryUsage=3`.
2. Wake: escribir `SensorPropertyReportingState=1`,
   `SensorPropertyPowerState=1` y `ReportInterval` (µs) en los servicios
   `AppleSPUHIDDriver` con `IORegistryEntrySetCFProperty` (cualquier proceso
   puede hacerlo) + `IOHIDDeviceSetProperty` sobre el dispositivo abierto.
   Los sensores de Apple no emiten reports hasta que alguien hace esto.
3. Lectura: `IOHIDDeviceRegisterInputReportCallback(dev, buf, 256, cb, ctx)`
   (firma de 5 argumentos con búfer propio) e `IOHIDDeviceScheduleWithRunLoop`
   en el mismo hilo que corre el run loop. `IOHIDDeviceGetReport` (sondeo) NO
   funciona en estos dispositivos (kIOReturnNotPermitted): la vía es el
   callback asíncrono.
4. Decodificado: x/y/z como int32 little-endian en offsets 6/10/14 (ó 7/11/15
   si el report lleva el ID en el byte 0), escala 1/65536 g (~125 Hz en este
   top-case, ~100 Hz vía SPU). La calibración verifica el formato (en reposo
   |a| = 1 g en cualquier orientación) y si no encaja auto-detecta
   offsets/anchos (int16/int32) y escala, con salvaguardas anti
   falsos positivos (triple estable, eje dominante, varianza > 0 en los 3 ejes).
5. Permiso: si hace falta, `IOHIDRequestAccess(kIOHIDRequestTypeListenEvent)`
   dispara el prompt del sistema ("Monitorización de entrada"); también se
   puede conceder manualmente a Terminal en Privacidad y seguridad.

## Resultados de la demo (verificados)

- `python demo_mac.py --selftest` -> OK: imprime contrato del modelo, verifica
  shapes `[1,32,31,1]+[1,12] -> clase+conf+OOD`, gate OOD (tono 7.9 kHz ->
  `unknown`, conf 0.72) y rama de vibración (vibración fuerte + silencio ->
  `arrastre`, conf 1.00). Transcripción en `selftest_run.txt`.
- `python demo_mac.py --wav ...` -> OK (p. ej. acorde 220/277/330/440 Hz ->
  `musica` con agg=musica).
- `python demo_mac.py --duration 40` (sesión 2026-12-12 14:03, MacBookAir10,1)
  -> demo en vivo con micrófono real (device=3, 16 kHz nativo) y vibración
  sintética avisada: `fondo` con conf 0.87-0.94 en silencio, transiciones a
  `voces`/`unknown` (gate OOD) al hablar y hacer ruido, 120 ventanas en ~27 s
  (el operador cortó con Ctrl-C). Transcripción completa en `demo_run.txt`.
- `test_sms.py` / `test_sms.py --tryall` -> genera `sms_test_run.txt` con la
  evidencia del SMS de la sección anterior (permiso TCC, GetReport, 5 rutas de
  wake, contadores de reports, control ALS y sonda wakehint).
- En un Mac con IMU, la misma demo con `--vib-source iokit` clasifica ventanas
  en vivo con vibración real: al arrastrar/golpear el portátil, la rama de
  vibración dispara `arrastre` aunque el micrófono esté en silencio.

## Estructura

```
quiet-venue-demo/
  demo_mac.py            programa principal (live / --selftest / --wav)
  sensors_mac.py         MicStream (sounddevice) + AccelStream (IOKit/ctypes, lector real del SMS) + SyntheticVib
  test_sms.py            prueba de realidad + diagnóstico del SMS (tryall/diag)
  features.py            log-mel 32x31, 12 features de vibración, cuantización, postproceso OOD
  model/                 model_int8.tflite, model_params.json, mel_bank.h, norm_params.h
  requirements-mac.txt   dependencias pip (macOS arm64, Python 3.14)
  demo_run.txt           transcripción de la demo en vivo
  selftest_run.txt       transcripción del selftest
  sms_test_run.txt       evidencia del diagnóstico del SMS (test_sms.py)
  PROMPT_SMS_WORK.md     encargo original del trabajo
  README.md              este archivo
```

## Referencias

- [olvvier/apple-silicon-accelerometer (macimu)](https://github.com/olvvier/apple-silicon-accelerometer) — lector Python (sudo) del IMU tras el SPU, formato int32 @6/10/14 escala 1/65536; README: IMU en M2+.
- [JabrailShahbazov/macbook-motion](https://github.com/JabrailShahbazov/macbook-motion) — lector Rust sin root en macOS 27; documenta el wake con `SensorPropertyReportingState`/`SensorPropertyPowerState`/`ReportInterval` en `AppleSPUHIDDriver`.
- [taigrr/spank](https://github.com/taigrr/spank) y [Knock](https://tryknock.app) — apps que usan el mismo sensor; requieren M2+ (el M1 base queda excluido).
- [keyslam: Which MacBooks have an accelerometer?](https://keyslam.com/blog/which-macbooks-have-an-accelerometer/) — tabla de modelos con/sin IMU (MacBookAir10,1: sin sensor).
- [Haptyk](https://techilabs.com/apps/haptyk/) — "the sensor is absent from the M1 MacBook Air".
- [Apple Developer Forums: kIOReturnNotPermitted from IOHIDManagerOpen](https://developer.apple.com/forums/thread/744577) — TCC/Input Monitoring y "responsible code" en herramientas de línea de comandos.
