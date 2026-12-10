# QuietBar_IoT
## Integración TinyML (Quiet Venue M1)

El device ejecuta el modelo INT8 (`IoT/export/model_int8.tflite`, 54.3 KB, 969k MACs)
con TFLite Micro en un hilo propio (`src/tinyml.cpp`): ventana de 0.5 s con audio
16 kHz del Grove (ADC) + 200 muestras del MPU6050 a 400 Hz → log-mel 32x31 + 12
features de vibración → clase [fondo, voces, musica, trafico, arrastre] + gate OOD.

- Nueva característica BLE `...56789abcdef3` (4 bytes: clase, ood, confianza centésimas).
- `arrastre` dispara la alerta inmediata; el resto usa la lógica de umbrales existente.
- Edge (`main.py`): se suscribe a la clase y envía `eventClass`/`ood`/`confidence` al cloud.

### Build y flash (autocontenido: el repo lleva su propio west.yml)
```
west init -l QuietBar_IoT        # descarga Zephyr v4.1.0 + tflite-micro (west.yml)
cd QuietBar_IoT && west update
west build -b nrf52840dk_nrf52840 . --pristine
west flash
```
La dependencia TFLite Micro ya no la tiene que poner quien compila: `west.yml`
en la raiz del repo la declara (proyecto `tflite-micro` de zephyrproject-rtos).
Los headers del modelo (`model_c6.h`, `mel_bank.h`, `norm_params.h`) se generan con:
```
python scripts/export_firmware_assets.py (desde IoT/) y copiar a model/
```
