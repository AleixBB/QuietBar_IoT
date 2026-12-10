/* tinyml.h - Inferencia del modelo Quiet Venue M1 (TFLite Micro INT8) en el device.
 *
 * Entrada por ventana de 0.5 s:
 *   - audio: 8000 muestras int16 a 16 kHz (mic Grove por ADC)
 *   - vibracion: 200 muestras x 3 ejes en g (MPU6050 a 400 Hz)
 * Salida: clase 0..4 ([fondo, voces, musica, trafico, arrastre]) + flag OOD.
 */
#pragma once

#include <stdint.h>
#include <stdbool.h>

#ifdef __cplusplus
extern "C" {
#endif

#define TINYML_CLASS_NAMES { "fondo", "voces", "musica", "trafico", "arrastre" }
#define TINYML_NUM_CLASSES 5
#define TINYML_AUDIO_SAMPLES 8000   /* 0.5 s a 16 kHz */
#define TINYML_VIB_SAMPLES   200    /* 0.5 s a 400 Hz */

/* Inicializa ADC/I2C ya existentes en main.c, el interpreter TFLite y los FFT.
 * Devuelve 0 si OK. */
int tinyml_init(void);

/* Ejecuta una ventana completa. Rellena cls (0..4), conf (0..1) y ood.
 * Devuelve 0 si OK, <0 si error. */
int tinyml_run_window(const int16_t *audio_16k, const float vib_g[TINYML_VIB_SAMPLES][3],
                      uint8_t *cls, float *conf, bool *ood);

/* Hilo de fondo: captura ventanas de 0.5 s y deja el resultado en *out.
 * Pensado para lanzarse con K_THREAD_DEFINE. */
void tinyml_thread_fn(void *p1, void *p2, void *p3);

/* Ultimo resultado (para notificar por BLE desde main.c). */
typedef struct {
    uint8_t cls;        /* 0..4, 5 = unknown/OOD */
    uint8_t ood;        /* flag gate OOD */
    uint16_t conf_centi;/* confianza 0..100 */
} tinyml_result_t;

extern volatile tinyml_result_t g_tinyml_result;

#ifdef __cplusplus
}
#endif
