/* tinyml.cpp - Pipeline TinyML de Quiet Venue M1 en Zephyr (nRF52840DK).
 *
 * Replica EXACTAMENTE el preprocesado de entrenamiento (scripts/build_dataset.py):
 *   audio 16 kHz int16 -> log-mel 32x31 (FFT 512, hop 256, banco mel de
 *   export/mel_bank.h, dB relativo por ventana con clip [-80,0]) ->
 *   normaliza (norm_params.h) -> cuantiza int8 (model_c6.h).
 *   vibracion 200x3 en g -> 12 features (misma formula que synth_vibration.py)
 *   -> normaliza -> cuantiza int8.
 * Inferencia con TFLite Micro (modulo west tflite-micro) + gate OOD por confianza.
 */
#include "tinyml.h"

#include <zephyr/kernel.h>
#include <zephyr/drivers/adc.h>
#include <zephyr/drivers/sensor.h>
#include <math.h>
#include <string.h>
#include <stdio.h>

#include "tensorflow/lite/micro/micro_interpreter.h"
#include "tensorflow/lite/micro/micro_mutable_op_resolver.h"
#include "tensorflow/lite/schema/schema_generated.h"

#include "model/model_c6.h"    /* model_int8[], IN_*_SCALE/ZERO, OUT_* */
#include "model/mel_bank.h"    /* mel_bank[32][257] */
#include "model/norm_params.h" /* LOGMEL_MU/SD, VIB_MU/SD */

#ifndef M_PI
#define M_PI 3.14159265358979323846
#endif

static float sensor_val_to_float_local(const struct sensor_value *v)
{
    return (float)v->val1 + ((float)v->val2 / 1000000.0f);
}

/* ---------------- parametros calibrados (val, nunca test-2) ---------------- */
/* Bias por clase (coordinate descent en val, training/evaluate.py) */
static const float CLASS_BIAS[5] = { -0.6f, 0.0f, 0.5f, 0.0f, -0.4f };
/* Umbral del gate OOD: percentil 95 de confianza sobre el pool OOD (TPR ~95%) */
#define OOD_CONF_THRESHOLD 0.85f

/* ---------------- estado ---------------- */
#define FFT_N 512
#define N_FRAMES 31
#define ARENA_SIZE (96 * 1024)

static int16_t audio_buf[TINYML_AUDIO_SAMPLES];
static float vib_buf[TINYML_VIB_SAMPLES][3];

static float hann_fft[FFT_N];
static float hann_200[TINYML_VIB_SAMPLES];

static tflite::MicroInterpreter *interpreter = nullptr;
static uint8_t tensor_arena[ARENA_SIZE];

volatile tinyml_result_t g_tinyml_result = { .cls = 5, .ood = 1, .conf_centi = 0 };

/* ---------------- FFT radix-2 iterativo (in-place) ---------------- */
static void fft_radix2(float *re, float *im, int n)
{
    /* bit-reversal */
    for (int i = 1, j = 0; i < n; i++) {
        int bit = n >> 1;
        for (; j & bit; bit >>= 1) j ^= bit;
        j ^= bit;
        if (i < j) {
            float t;
            t = re[i]; re[i] = re[j]; re[j] = t;
            t = im[i]; im[i] = im[j]; im[j] = t;
        }
    }
    for (int len = 2; len <= n; len <<= 1) {
        float ang = -2.0f * (float)M_PI / len;
        float wr = cosf(ang), wi = sinf(ang);
        for (int i = 0; i < n; i += len) {
            float cwr = 1.0f, cwi = 0.0f;
            for (int k = 0; k < len / 2; k++) {
                int a = i + k, b = i + k + len / 2;
                float tr = re[b] * cwr - im[b] * cwi;
                float ti = re[b] * cwi + im[b] * cwr;
                re[b] = re[a] - tr; im[b] = im[a] - ti;
                re[a] += tr;        im[a] += ti;
                float nwr = cwr * wr - cwi * wi;
                cwi = cwr * wi + cwi * wr;
                cwr = nwr;
            }
        }
    }
}

/* ---------------- log-mel 32x31 (replica librosa) ---------------- */
/* Devuelve puntero a tensor int8 [1,32,31,1] ya cuantizado. */
static int8_t logmel_q[1 * 32 * 31 * 1];

static void compute_logmel(const int16_t *audio)
{
    static float re[FFT_N], im[FFT_N];
    float power[FFT_N / 2 + 1];
    float mel_p[32];

    for (int fr = 0; fr < N_FRAMES; fr++) {
        const int16_t *seg = &audio[fr * 256];
        for (int k = 0; k < FFT_N; k++) {
            float s = (float)seg[k] / 32768.0f;
            re[k] = s * hann_fft[k];
            im[k] = 0.0f;
        }
        fft_radix2(re, im, FFT_N);
        for (int k = 0; k <= FFT_N / 2; k++)
            power[k] = re[k] * re[k] + im[k] * im[k];

        for (int m = 0; m < 32; m++) {
            float e = 0.0f;
            for (int k = 0; k <= FFT_N / 2; k++)
                e += power[k] * mel_bank[m][k];
            mel_p[m] = e;
        }
        /* power_to_db(ref=1.0, top_db=80): dB relativo por ventana */
        float maxdb = -1e30f;
        float db[32];
        for (int m = 0; m < 32; m++) {
            db[m] = 10.0f * log10f(fmaxf(mel_p[m], 1e-10f));
            if (db[m] > maxdb) maxdb = db[m];
        }
        for (int m = 0; m < 32; m++) {
            float v = db[m] - maxdb;          /* relativo al maximo */
            if (v < -80.0f) v = -80.0f;
            if (v > 0.0f) v = 0.0f;
            /* normaliza global + cuantiza int8 */
            float x = (v - LOGMEL_MU) / LOGMEL_SD;
            float q = roundf(x / IN_LOGMEL_SCALE + IN_LOGMEL_ZERO);
            if (q > 127.0f) q = 127.0f;
            if (q < -128.0f) q = -128.0f;
            logmel_q[(0 * 32 + m) * 31 + fr] = (int8_t)q;
        }
    }
}

/* ---------------- 12 features de vibracion (igual que synth_vibration.py) --- */
static int8_t vib_q[12];

static void compute_vib_features(const float vib_g[TINYML_VIB_SAMPLES][3])
{
    float feat[12];
    for (int ax = 0; ax < 3; ax++) {
        float mean = 0, mean2 = 0;
        for (int i = 0; i < TINYML_VIB_SAMPLES; i++) {
            float a = vib_g[i][ax];
            mean += a; mean2 += a * a;
        }
        mean /= TINYML_VIB_SAMPLES;
        float var = mean2 / TINYML_VIB_SAMPLES - mean * mean;
        feat[ax] = sqrtf(mean2 / TINYML_VIB_SAMPLES);          /* RMS */
        feat[3 + ax] = sqrtf(fmaxf(var, 0.0f));               /* std */
        float jmax = 0;
        for (int i = 1; i < TINYML_VIB_SAMPLES; i++) {
            float j = fabsf(vib_g[i][ax] - vib_g[i - 1][ax]);
            if (j > jmax) jmax = j;
        }
        feat[6 + ax] = jmax;                                  /* pico |jerk| */
    }
    /* energia de |a| en bandas 0-25, 25-100, 100-200 Hz (FFT 200 de la magnitud) */
    static float re[TINYML_VIB_SAMPLES], im[TINYML_VIB_SAMPLES];
    for (int i = 0; i < TINYML_VIB_SAMPLES; i++) {
        float mag = sqrtf(vib_g[i][0] * vib_g[i][0] + vib_g[i][1] * vib_g[i][1] +
                          vib_g[i][2] * vib_g[i][2]);
        re[i] = mag * hann_200[i];
        im[i] = 0.0f;
    }
    fft_radix2(re, im, TINYML_VIB_SAMPLES);
    float band_e[3] = { 0, 0, 0 };
    for (int k = 0; k <= TINYML_VIB_SAMPLES / 2; k++) {
        float hz = (float)k * 400.0f / TINYML_VIB_SAMPLES;   /* 2 Hz por bin */
        float e = re[k] * re[k] + im[k] * im[k];
        if (hz < 25.0f) band_e[0] += e;
        else if (hz < 100.0f) band_e[1] += e;
        else if (hz < 200.0f) band_e[2] += e;
    }
    feat[9] = band_e[0]; feat[10] = band_e[1]; feat[11] = band_e[2];

    for (int i = 0; i < 12; i++) {
        float x = (feat[i] - VIB_MU[i]) / VIB_SD[i];
        float q = roundf(x / IN_VIB_SCALE + IN_VIB_ZERO);
        if (q > 127.0f) q = 127.0f;
        if (q < -128.0f) q = -128.0f;
        vib_q[i] = (int8_t)q;
    }
}

/* ---------------- captura de audio (ADC Grove, 16 kHz, por bloques) ----------- */
static const struct adc_dt_spec adc_channel = ADC_DT_SPEC_GET(DT_PATH(zephyr_user));

static void capture_audio_16k(int16_t *out)
{
    static uint16_t raw;
    struct adc_sequence sequence = {
        .buffer = &raw,
        .buffer_size = sizeof(raw),
    };
    adc_sequence_init_dt(&adc_channel, &sequence);

    /* DC estimado en las primeras 100 muestras */
    uint32_t dc = 0;
    for (int i = 0; i < 100; i++) {
        adc_read_dt(&adc_channel, &sequence);
        dc += raw;
    }
    dc /= 100;

    /* 8000 muestras a 16 kHz = 62.5 us por muestra; en bloques de 250 para
     * ceder tiempo al stack BLE entre bloques */
    for (int base = 0; base < TINYML_AUDIO_SAMPLES; base += 250) {
        for (int i = 0; i < 250; i++) {
            adc_read_dt(&adc_channel, &sequence);
            int32_t s = ((int32_t)raw - (int32_t)dc) * 16;  /* 12-bit -> int16 */
            if (s > 32767) s = 32767;
            if (s < -32768) s = -32768;
            out[base + i] = (int16_t)s;
            k_busy_wait(62);
        }
        k_msleep(1);  /* deja respirar a BLE */
    }
}

/* ---------------- captura vibracion (MPU6050 a 400 Hz) ---------------- */
static const struct device *accel_dev;

static void capture_vib_400hz(float out[TINYML_VIB_SAMPLES][3])
{
    struct sensor_value accel[3];
    for (int i = 0; i < TINYML_VIB_SAMPLES; i++) {
        if (sensor_sample_fetch(accel_dev) == 0 &&
            sensor_channel_get(accel_dev, SENSOR_CHAN_ACCEL_XYZ, accel) == 0) {
            /* Zephyr da m/s^2; el modelo espera g, clip +-2g */
            float gx = sensor_val_to_float_local(&accel[0]) / 9.81f;
            float gy = sensor_val_to_float_local(&accel[1]) / 9.81f;
            float gz = sensor_val_to_float_local(&accel[2]) / 9.81f;
            out[i][0] = fminf(fmaxf(gx, -2.0f), 2.0f);
            out[i][1] = fminf(fmaxf(gy, -2.0f), 2.0f);
            out[i][2] = fminf(fmaxf(gz, -2.0f), 2.0f);
        } else {
            out[i][0] = out[i][1] = out[i][2] = 0.0f;
        }
        k_busy_wait(1250);  /* 400 Hz */
        if ((i % 25) == 24) k_msleep(1);
    }
}

/* ---------------- API publica ---------------- */
int tinyml_init(void)
{
    accel_dev = DEVICE_DT_GET_ONE(invensense_mpu6050);
    if (!device_is_ready(accel_dev)) {
        printk("tinyml: MPU6050 no listo\n");
        return -ENODEV;
    }
    if (!adc_is_ready_dt(&adc_channel)) {
        printk("tinyml: ADC no listo\n");
        return -ENODEV;
    }
    adc_channel_setup_dt(&adc_channel);

    for (int k = 0; k < FFT_N; k++)
        hann_fft[k] = 0.5f - 0.5f * cosf(2.0f * (float)M_PI * k / (FFT_N - 1));
    for (int i = 0; i < TINYML_VIB_SAMPLES; i++)
        hann_200[i] = 0.5f - 0.5f * cosf(2.0f * (float)M_PI * i / (TINYML_VIB_SAMPLES - 1));

    static tflite::MicroErrorReporter micro_error_reporter;
    static tflite::MicroMutableOpResolver<8> resolver;
    resolver.AddConv2D();
    resolver.AddDepthwiseConv2D();
    resolver.AddFullyConnected();
    resolver.AddSoftmax();
    resolver.AddReshape();
    resolver.AddQuantize();
    resolver.AddDequantize();
    resolver.AddAveragePool2D();

    static tflite::MicroInterpreter static_interpreter(
        tflite::GetModel(model_int8), resolver, tensor_arena, ARENA_SIZE,
        &micro_error_reporter);
    interpreter = &static_interpreter;
    if (interpreter->AllocateTensors() != kTfLiteOk) {
        printk("tinyml: AllocateTensors fallo\n");
        return -ENOMEM;
    }
    printk("tinyml: modelo cargado (%d bytes), arena %d KB\n",
           MODEL_INT8_LEN, ARENA_SIZE / 1024);
    return 0;
}

int tinyml_run_window(const int16_t *audio_16k,
                      const float vib_g[TINYML_VIB_SAMPLES][3],
                      uint8_t *cls, float *conf, bool *ood)
{
    compute_logmel(audio_16k);
    compute_vib_features(vib_g);

    int8_t *in_logmel = interpreter->input(0)->data.int8;
    int8_t *in_vib = interpreter->input(1)->data.int8;
    memcpy(in_logmel, logmel_q, sizeof(logmel_q));
    memcpy(in_vib, vib_q, sizeof(vib_q));

    if (interpreter->Invoke() != kTfLiteOk) {
        printk("tinyml: Invoke fallo\n");
        return -EIO;
    }

    /* salida softmax int8 -> probabilidad + bias calibrado */
    const int8_t *out_q = interpreter->output(0)->data.int8;
    float logit[5], maxl = -1e30f;
    for (int c = 0; c < 5; c++) {
        float p = (out_q[c] - OUT_ZERO) * OUT_SCALE;   /* prob approx */
        logit[c] = logf(fmaxf(p, 1e-6f)) + CLASS_BIAS[c];
        if (logit[c] > maxl) maxl = logit[c];
    }
    float sum = 0, probs[5];
    for (int c = 0; c < 5; c++) { probs[c] = expf(logit[c] - maxl); sum += probs[c]; }
    for (int c = 0; c < 5; c++) probs[c] /= sum;

    int best = 0;
    for (int c = 1; c < 5; c++) if (probs[c] > probs[best]) best = c;
    *cls = (uint8_t)best;
    *conf = probs[best];
    *ood = (*conf < OOD_CONF_THRESHOLD);
    if (*ood) *cls = 5;
    return 0;
}

void tinyml_thread_fn(void *p1, void *p2, void *p3)
{
    ARG_UNUSED(p1); ARG_UNUSED(p2); ARG_UNUSED(p3);
    while (1) {
        capture_audio_16k(audio_buf);
        capture_vib_400hz(vib_buf);
        uint8_t cls; float conf; bool ood;
        if (tinyml_run_window(audio_buf, vib_buf, &cls, &conf, &ood) == 0) {
            g_tinyml_result.cls = cls;
            g_tinyml_result.ood = ood ? 1 : 0;
            g_tinyml_result.conf_centi = (uint16_t)(conf * 100.0f);
        }
        k_msleep(10);
    }
}
