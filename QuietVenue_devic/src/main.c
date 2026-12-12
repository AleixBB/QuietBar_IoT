#include <zephyr/kernel.h>
#include <zephyr/drivers/sensor.h>
#include <zephyr/drivers/adc.h>
#include <zephyr/drivers/gpio.h>
#include <zephyr/bluetooth/bluetooth.h>
#include <zephyr/bluetooth/hci.h>
#include <zephyr/bluetooth/conn.h>
#include <zephyr/bluetooth/uuid.h>
#include <zephyr/bluetooth/gatt.h>
#include <math.h>

/*
 * QuietBar - nRF52840 DK
 *  Microfono Grove : SIG -> P0.03 (AIN1)
 *  Bateria         : VDD interno
 *  MPU6050 (I2C0)  : SDA -> P0.26, SCL -> P0.27
 *
 * Funcionamiento:
 *  - Los sensores se leen CONTINUAMENTE (~100 ms por vuelta) para no perder
 *    sonidos cortos (aplausos, golpes).
 *  - Los datos se envian al edge cada 3000 ms en NORMAL y cada 500 ms en
 *    ALERTA, con el MAXIMO registrado en ese periodo.
 *  - Al entrar en ALERTA se envia un dato inmediatamente.
 *  - Se vuelve a NORMAL tras 5000 ms seguidos sin actividad.
 *  - Bateria: cada 5 minutos (y al suscribirse el edge).
 *  - Umbrales configurables desde el edge (caracteristica CFG).
 *  - LEDs: se controlan con la MEDIA del sonido de los ultimos 5 s.
 */

/* ==========================================
   1. PARAMETROS DE FUNCIONAMIENTO
   ========================================== */

#define NORMAL_INTERVAL_MS       3000
#define ALERT_INTERVAL_MS        500

#define MOTION_THRESHOLD_MS2     2.1f
#define SOUND_THRESHOLD_ADC      40     /* silencio ~25, aplauso 300-2900 */

#define QUIET_TIME_REQUIRED_MS   5000

/* LEDs: se basan en la media del sonido de los ultimos 5 s */
#define SOUND_AVG_WINDOW_MS         5000
#define SOUND_LED_BLINK_INTERVAL_MS 500

/* Tiempo minimo que los LEDs permanecen en un estado (apagado/fijo/intermitente)
 * antes de poder cambiar a otro */
#define LED_MIN_STATE_TIME_MS       5000

/* Historial de muestras para la media (~50 muestras en 5 s, sobra margen) */
#define SOUND_HIST_SIZE          128

/* Ventana de escucha del microfono: ~100 ms */
#define MIC_SAMPLES              1500
#define MIC_WAIT_US              40

/* La bateria se lee y se notifica cada 5 minutos (independiente del modo) */
#define BATTERY_INTERVAL_MS      (5 * 60 * 1000)

/* Bateria: rango de tension VDD que se mapea a 0..100 %
 * (ajusta a tu fuente: CR2032 ~2000..3000 mV) */
#define BATTERY_FULL_MV          3000
#define BATTERY_EMPTY_MV         2000

/* ==========================================
   2. UUIDs BLE
   ========================================== */

#define BT_UUID_SOUND_SERVICE_VAL \
    BT_UUID_128_ENCODE(0x12345678, 0x1234, 0x5678, 0x1234, 0x56789abcdef0)
#define BT_UUID_SOUND_CHAR_VAL \
    BT_UUID_128_ENCODE(0x12345678, 0x1234, 0x5678, 0x1234, 0x56789abcdef1)
#define BT_UUID_ACCEL_CHAR_VAL \
    BT_UUID_128_ENCODE(0x12345678, 0x1234, 0x5678, 0x1234, 0x56789abcdef2)
#define BT_UUID_BATT_CHAR_VAL \
    BT_UUID_128_ENCODE(0x12345678, 0x1234, 0x5678, 0x1234, 0x56789abcdef3)
#define BT_UUID_CFG_CHAR_VAL \
    BT_UUID_128_ENCODE(0x12345678, 0x1234, 0x5678, 0x1234, 0x56789abcdef4)

#define BT_UUID_SOUND_SERVICE  BT_UUID_DECLARE_128(BT_UUID_SOUND_SERVICE_VAL)
#define BT_UUID_SOUND_CHAR     BT_UUID_DECLARE_128(BT_UUID_SOUND_CHAR_VAL)
#define BT_UUID_ACCEL_CHAR     BT_UUID_DECLARE_128(BT_UUID_ACCEL_CHAR_VAL)
#define BT_UUID_BATT_CHAR      BT_UUID_DECLARE_128(BT_UUID_BATT_CHAR_VAL)
#define BT_UUID_CFG_CHAR       BT_UUID_DECLARE_128(BT_UUID_CFG_CHAR_VAL)

/* ==========================================
   3. VARIABLES GLOBALES
   ========================================== */

static uint16_t sound_level_val = 0;       /* pico a pico maximo del periodo */
static uint16_t accel_magnitude_val = 0;   /* aceleracion dinamica max x100  */
static uint8_t  battery_level_val = 0;     /* 0..100 % */

/* Umbrales activos (por defecto los #define; el edge los cambia por BLE) */
static volatile uint16_t sound_threshold_adc  = SOUND_THRESHOLD_ADC;
static volatile float    motion_threshold_ms2 = MOTION_THRESHOLD_MS2;

static struct bt_conn *current_conn = NULL;

/* true cuando hay que notificar la bateria (cada 5 min o al suscribirse) */
static volatile bool battery_notify_pending = false;

/* Historial de sonido para la media de los ultimos 5 s */
struct sound_sample {
    int64_t  t_ms;
    uint16_t value;
};

/* Estados de los LEDs */
enum led_state {
    LED_STATE_OFF,
    LED_STATE_FIXED,
    LED_STATE_BLINK,
};

static struct sound_sample sound_hist[SOUND_HIST_SIZE];
static uint16_t sound_hist_next  = 0;
static uint16_t sound_hist_count = 0;
static int64_t  sound_hist_start_ms = -1;

/* Canal 0 de zephyr,user: microfono */
static const struct adc_dt_spec adc_channel =
    ADC_DT_SPEC_GET_BY_IDX(DT_PATH(zephyr_user), 0);

/* Canal 1 de zephyr,user: VDD (bateria) */
static const struct adc_dt_spec adc_batt =
    ADC_DT_SPEC_GET_BY_IDX(DT_PATH(zephyr_user), 1);

/* LEDs de sonido: P0.04 y P0.28 (dos LEDs por salida, con resistencias) */
static const struct gpio_dt_spec sound_led0 =
    GPIO_DT_SPEC_GET(DT_NODELABEL(sound_led0), gpios);
static const struct gpio_dt_spec sound_led1 =
    GPIO_DT_SPEC_GET(DT_NODELABEL(sound_led1), gpios);

/* ==========================================
   4. SERVICIO GATT
   ========================================== */

static void ccc_cfg_changed(const struct bt_gatt_attr *attr, uint16_t value)
{
    printk("BLE: Notificaciones %s\n",
           (value == BT_GATT_CCC_NOTIFY) ? "activadas" : "desactivadas");
}

/* CCC de la bateria: al suscribirse se envia el valor enseguida
 * para que el edge no tenga que esperar 5 minutos al primer dato */
static void battery_ccc_changed(const struct bt_gatt_attr *attr, uint16_t value)
{
    bool notif_enabled = (value == BT_GATT_CCC_NOTIFY);

    printk("BLE: Notificaciones bateria %s\n",
           notif_enabled ? "activadas" : "desactivadas");

    if (notif_enabled) {
        battery_notify_pending = true;
    }
}

static ssize_t read_u16(struct bt_conn *conn, const struct bt_gatt_attr *attr,
                        void *buf, uint16_t len, uint16_t offset)
{
    const uint16_t *value = attr->user_data;

    return bt_gatt_attr_read(conn, attr, buf, len, offset, value, sizeof(*value));
}

static ssize_t read_u8(struct bt_conn *conn, const struct bt_gatt_attr *attr,
                       void *buf, uint16_t len, uint16_t offset)
{
    const uint8_t *value = attr->user_data;

    return bt_gatt_attr_read(conn, attr, buf, len, offset, value, sizeof(*value));
}

/* Escritura de umbrales: 4 bytes little-endian
 * [0..1] sound_threshold_adc, [2..3] motion_threshold_ms2 x100 */
static ssize_t write_cfg(struct bt_conn *conn, const struct bt_gatt_attr *attr,
                         const void *buf, uint16_t len,
                         uint16_t offset, uint8_t flags)
{
    const uint8_t *d = buf;

    if (offset != 0 || len != 4) {
        return BT_GATT_ERR(BT_ATT_ERR_INVALID_ATTRIBUTE_LEN);
    }

    sound_threshold_adc  = (uint16_t)(d[0] | (d[1] << 8));
    motion_threshold_ms2 = (float)(d[2] | (d[3] << 8)) / 100.0f;

    printk("CFG: umbral sonido=%u ADC, umbral movimiento=%.2f m/s2\n",
           sound_threshold_adc, (double)motion_threshold_ms2);

    return len;
}

/* Indices de atributos:
 * [0] servicio
 * [1] decl. sonido,  [2] valor sonido,  [3] CCC sonido
 * [4] decl. accel,   [5] valor accel,   [6] CCC accel
 * [7] decl. bateria, [8] valor bateria, [9] CCC bateria
 * [10] decl. config, [11] valor config (escritura)
 */
BT_GATT_SERVICE_DEFINE(quietbar_svc,
    BT_GATT_PRIMARY_SERVICE(BT_UUID_SOUND_SERVICE),

    /* Caracteristica 1: Microfono */
    BT_GATT_CHARACTERISTIC(BT_UUID_SOUND_CHAR,
                           BT_GATT_CHRC_READ | BT_GATT_CHRC_NOTIFY,
                           BT_GATT_PERM_READ,
                           read_u16, NULL, &sound_level_val),
    BT_GATT_CCC(ccc_cfg_changed, BT_GATT_PERM_READ | BT_GATT_PERM_WRITE),

    /* Caracteristica 2: Acelerometro */
    BT_GATT_CHARACTERISTIC(BT_UUID_ACCEL_CHAR,
                           BT_GATT_CHRC_READ | BT_GATT_CHRC_NOTIFY,
                           BT_GATT_PERM_READ,
                           read_u16, NULL, &accel_magnitude_val),
    BT_GATT_CCC(ccc_cfg_changed, BT_GATT_PERM_READ | BT_GATT_PERM_WRITE),

    /* Caracteristica 3: Bateria (%) */
    BT_GATT_CHARACTERISTIC(BT_UUID_BATT_CHAR,
                           BT_GATT_CHRC_READ | BT_GATT_CHRC_NOTIFY,
                           BT_GATT_PERM_READ,
                           read_u8, NULL, &battery_level_val),
    BT_GATT_CCC(battery_ccc_changed, BT_GATT_PERM_READ | BT_GATT_PERM_WRITE),

    /* Caracteristica 4: Umbrales (escritura desde el edge) */
    BT_GATT_CHARACTERISTIC(BT_UUID_CFG_CHAR,
                           BT_GATT_CHRC_WRITE,
                           BT_GATT_PERM_WRITE,
                           NULL, write_cfg, NULL)
);

/* ==========================================
   5. ANUNCIO BLE
   ========================================== */

static const struct bt_data ad[] = {
    BT_DATA_BYTES(BT_DATA_FLAGS, (BT_LE_AD_GENERAL | BT_LE_AD_NO_BREDR)),
    BT_DATA_BYTES(BT_DATA_UUID128_ALL, BT_UUID_SOUND_SERVICE_VAL),
};

/* El nombre va en la scan response (el anuncio principal ya esta lleno) */
static const struct bt_data sd[] = {
    BT_DATA(BT_DATA_NAME_COMPLETE, CONFIG_BT_DEVICE_NAME,
            sizeof(CONFIG_BT_DEVICE_NAME) - 1),
};

static void start_advertising(void)
{
    int err = bt_le_adv_start(BT_LE_ADV_CONN_FAST_1,
                              ad, ARRAY_SIZE(ad), sd, ARRAY_SIZE(sd));
    if (err) {
        printk("Error iniciando BLE (%d)\n", err);
    } else {
        printk("BLE: anunciando...\n");
    }
}

/* ==========================================
   6. CONEXION BLE
   ========================================== */

static void connected(struct bt_conn *conn, uint8_t err)
{
    if (err) {
        printk("Conexion BLE fallida (%u)\n", err);
        return;
    }
    printk("BLE: Dispositivo Central conectado\n");
    current_conn = bt_conn_ref(conn);
}

static void disconnected(struct bt_conn *conn, uint8_t reason)
{
    printk("BLE: Dispositivo desconectado (%u)\n", reason);
    if (current_conn) {
        bt_conn_unref(current_conn);
        current_conn = NULL;
    }
}

/* Objeto de conexion liberado: momento correcto para volver a anunciar */
static void recycled(void)
{
    start_advertising();
}

BT_CONN_CB_DEFINE(conn_callbacks) = {
    .connected    = connected,
    .disconnected = disconnected,
    .recycled     = recycled,
};

/* ==========================================
   7. CONVERSION SENSOR
   ========================================== */

static float sensor_val_to_float(const struct sensor_value *val)
{
    return (float)val->val1 + ((float)val->val2 / 1000000.0f);
}

/* ==========================================
   8. LECTURA MICROFONO GROVE
   ========================================== */

/* Pico a pico durante ~100 ms de escucha continua (igual que en la prueba) */
static uint16_t read_sound_amplitude(void)
{
    /* int16_t: cerca de 0 V el SAADC puede devolver valores negativos */
    int16_t buf;
    struct adc_sequence sequence = {
        .buffer = &buf,
        .buffer_size = sizeof(buf),
    };

    if (adc_sequence_init_dt(&adc_channel, &sequence) < 0) {
        return 0;
    }

    int16_t min_val = INT16_MAX;
    int16_t max_val = INT16_MIN;

    for (int i = 0; i < MIC_SAMPLES; i++) {
        if (adc_read_dt(&adc_channel, &sequence) == 0) {
            int16_t v = (buf < 0) ? 0 : buf;

            if (v < min_val) min_val = v;
            if (v > max_val) max_val = v;
        }
        k_busy_wait(MIC_WAIT_US);
    }

    return (max_val >= min_val) ? (uint16_t)(max_val - min_val) : 0;
}

/* ==========================================
   9. LECTURA BATERIA (VDD)
   ========================================== */

/* Devuelve el porcentaje 0..100 y guarda los mV en *mv_out */
static uint8_t read_battery_percent(int32_t *mv_out)
{
    int16_t buf;
    struct adc_sequence sequence = {
        .buffer = &buf,
        .buffer_size = sizeof(buf),
    };

    *mv_out = 0;

    if (adc_sequence_init_dt(&adc_batt, &sequence) < 0 ||
        adc_read_dt(&adc_batt, &sequence) < 0) {
        return 0;
    }

    int32_t mv = buf;

    if (adc_raw_to_millivolts_dt(&adc_batt, &mv) < 0) {
        return 0;
    }

    *mv_out = mv;

    if (mv <= BATTERY_EMPTY_MV) {
        return 0;
    }
    if (mv >= BATTERY_FULL_MV) {
        return 100;
    }
    return (uint8_t)(((mv - BATTERY_EMPTY_MV) * 100) /
                     (BATTERY_FULL_MV - BATTERY_EMPTY_MV));
}

/* ==========================================
   10. HISTORIAL DE SONIDO (MEDIA 5 s)
   ========================================== */

static void sound_hist_add(int64_t now, uint16_t value)
{
    if (sound_hist_start_ms < 0) {
        sound_hist_start_ms = now;
    }

    sound_hist[sound_hist_next].t_ms  = now;
    sound_hist[sound_hist_next].value = value;
    sound_hist_next = (sound_hist_next + 1) % SOUND_HIST_SIZE;

    if (sound_hist_count < SOUND_HIST_SIZE) {
        sound_hist_count++;
    }
}

/* Media de las muestras de los ultimos SOUND_AVG_WINDOW_MS */
static uint16_t sound_hist_average(int64_t now)
{
    uint32_t sum = 0;
    uint32_t n = 0;

    for (uint16_t i = 0; i < sound_hist_count; i++) {
        uint16_t idx = (sound_hist_next + SOUND_HIST_SIZE - 1 - i) % SOUND_HIST_SIZE;

        if ((now - sound_hist[idx].t_ms) > SOUND_AVG_WINDOW_MS) {
            break;
        }
        sum += sound_hist[idx].value;
        n++;
    }

    return (n > 0) ? (uint16_t)(sum / n) : 0;
}

/* ==========================================
   11. PROGRAMA PRINCIPAL
   ========================================== */

int main(void)
{
    int err;

    /* Estado del sistema */
    bool in_alert_mode = false;
    float gravity_baseline = 9.81f;

    int64_t last_report_ms = 0;
    int64_t last_activity_ms = 0;
    int64_t last_battery_ms = 0;
    int64_t sound_led_last_toggle_ms = 0;
    bool sound_led_blink_state = false;
    enum led_state led_state = LED_STATE_OFF;
    int64_t led_state_since_ms = 0;
    bool report_now = false;

    int32_t battery_mv = 0;

    /* Maximos acumulados desde el ultimo envio */
    uint16_t period_max_sound = 0;
    float period_max_accel = 0.0f;

    /* ---- Inicializar MPU6050 ---- */
    const struct device *const accel_dev = DEVICE_DT_GET_ONE(invensense_mpu6050);

    if (!device_is_ready(accel_dev)) {
        printk("ERROR: MPU6050 no listo\n");
        return 0;
    }

    /* ---- Inicializar ADC (microfono + bateria) ---- */
    if (!adc_is_ready_dt(&adc_channel) || !adc_is_ready_dt(&adc_batt)) {
        printk("ERROR: ADC no listo\n");
        return 0;
    }

    err = adc_channel_setup_dt(&adc_channel);
    if (err < 0) {
        printk("Error configurando ADC sonido (%d)\n", err);
        return 0;
    }

    err = adc_channel_setup_dt(&adc_batt);
    if (err < 0) {
        printk("Error configurando ADC bateria (%d)\n", err);
        return 0;
    }

    /* ---- Inicializar LEDs de sonido ---- */
    if (!gpio_is_ready_dt(&sound_led0) || !gpio_is_ready_dt(&sound_led1) ||
        gpio_pin_configure_dt(&sound_led0, GPIO_OUTPUT_INACTIVE) < 0 ||
        gpio_pin_configure_dt(&sound_led1, GPIO_OUTPUT_INACTIVE) < 0) {
        printk("ERROR: LEDs no listos\n");
        return 0;
    }

    /* Primera lectura de bateria (asi la caracteristica ya tiene valor) */
    battery_level_val = read_battery_percent(&battery_mv);
    last_battery_ms = k_uptime_get();

    /* ---- Inicializar Bluetooth ---- */
    err = bt_enable(NULL);
    if (err) {
        printk("Error inicializando Bluetooth (%d)\n", err);
        return 0;
    }

    start_advertising();

    /* Imprimir la MAC propia */
    bt_addr_le_t addrs[CONFIG_BT_ID_MAX];
    size_t count = CONFIG_BT_ID_MAX;

    bt_id_get(addrs, &count);
    if (count > 0) {
        char addr_str[BT_ADDR_LE_STR_LEN];

        bt_addr_le_to_str(&addrs[0], addr_str, sizeof(addr_str));
        printk("MAC nRF52840: %s\n", addr_str);
    }

    /* ---- Mensaje de inicio ---- */
    printk("\n====================================\n");
    printk("          QUIETBAR ACTIVO           \n");
    printk("====================================\n");
    printk("Sensores: MPU6050 + Grove Mic (P0.03) + VDD\n");
    printk("Envio NORMAL: %u ms | ALERTA: %u ms\n",
           NORMAL_INTERVAL_MS, ALERT_INTERVAL_MS);
    printk("Umbral movimiento: %.2f m/s2\n", (double)MOTION_THRESHOLD_MS2);
    printk("Umbral sonido: %u ADC\n", SOUND_THRESHOLD_ADC);
    printk("LEDs: media de sonido de los ultimos %u ms\n", SOUND_AVG_WINDOW_MS);
    printk("Tiempo para volver a NORMAL: %u ms\n", QUIET_TIME_REQUIRED_MS);
    printk("Bateria: %u%% (%d mV)\n", battery_level_val, (int)battery_mv);
    printk("====================================\n");

    last_report_ms = k_uptime_get();

    /* ---- BUCLE PRINCIPAL ---- */
    while (1) {

        /* 1. MICROFONO (~100 ms de escucha) */
        uint16_t sound = read_sound_amplitude();

        /* 2. ACELEROMETRO */
        float dynamic_accel = 0.0f;
        float total_magnitude = 0.0f;
        bool accel_ok = false;
        struct sensor_value accel[3];

        if (sensor_sample_fetch(accel_dev) == 0 &&
            sensor_channel_get(accel_dev, SENSOR_CHAN_ACCEL_XYZ, accel) == 0) {

            float ax = sensor_val_to_float(&accel[0]);
            float ay = sensor_val_to_float(&accel[1]);
            float az = sensor_val_to_float(&accel[2]);

            total_magnitude = sqrtf(ax * ax + ay * ay + az * az);
            dynamic_accel = fabsf(total_magnitude - gravity_baseline);
            accel_ok = true;
        }

        if (sound > period_max_sound) {
            period_max_sound = sound;
        }
        if (dynamic_accel > period_max_accel) {
            period_max_accel = dynamic_accel;
        }

        int64_t now = k_uptime_get();

        /* 3. BATERIA (cada 5 minutos) */
        if ((now - last_battery_ms) >= BATTERY_INTERVAL_MS) {
            battery_level_val = read_battery_percent(&battery_mv);
            last_battery_ms = now;
            battery_notify_pending = true;
        }

        /* 4. DETECCION (valores puntuales, para no perder sonidos cortos) */
        bool motion_detected = accel_ok && (dynamic_accel >= motion_threshold_ms2);
        bool sound_detected  = (sound >= sound_threshold_adc);

        /* 4A. CONTROL DE LOS LEDs (media de los ultimos 5 s)
         * Estado deseado segun la media:
         * - media < umbral ............ apagados
         * - umbral <= media < 2xumbral  fijos
         * - media >= 2xumbral ......... intermitentes (500 ms)
         * El estado real solo puede cambiar tras LED_MIN_STATE_TIME_MS
         * (5 s) en el estado actual.
         */
        sound_hist_add(now, sound);

        uint16_t sound_avg = sound_hist_average(now);
        bool window_ready = (now - sound_hist_start_ms) >= SOUND_AVG_WINDOW_MS;
        uint32_t double_sound_threshold = (uint32_t)sound_threshold_adc * 2U;

        enum led_state desired_state = LED_STATE_OFF;

        if (window_ready && sound_avg >= sound_threshold_adc) {
            desired_state = ((uint32_t)sound_avg >= double_sound_threshold)
                            ? LED_STATE_BLINK : LED_STATE_FIXED;
        }

        if (desired_state != led_state &&
            (now - led_state_since_ms) >= LED_MIN_STATE_TIME_MS) {
            led_state = desired_state;
            led_state_since_ms = now;

            /* Al entrar en intermitente, empezar encendido */
            sound_led_blink_state = true;
            sound_led_last_toggle_ms = now;
        }

        bool leds_on = false;

        switch (led_state) {
        case LED_STATE_FIXED:
            leds_on = true;
            break;
        case LED_STATE_BLINK:
            if ((now - sound_led_last_toggle_ms) >=
                SOUND_LED_BLINK_INTERVAL_MS) {
                sound_led_blink_state = !sound_led_blink_state;
                sound_led_last_toggle_ms = now;
            }
            leds_on = sound_led_blink_state;
            break;
        case LED_STATE_OFF:
        default:
            leds_on = false;
            break;
        }

        gpio_pin_set_dt(&sound_led0, leds_on);
        gpio_pin_set_dt(&sound_led1, leds_on);

        /* 5. GESTION DE ESTADOS */
        if (motion_detected || sound_detected) {
            last_activity_ms = now;

            if (!in_alert_mode) {
                in_alert_mode = true;
                report_now = true;   /* avisar al edge enseguida */

                printk("\n!!! ALERTA QUIETBAR !!!\n");
                if (motion_detected) {
                    printk("Causa: MOVIMIENTO (%.2f m/s2)\n", (double)dynamic_accel);
                }
                if (sound_detected) {
                    printk("Causa: SONIDO (%u ADC)\n", sound);
                }
                printk("Nuevo intervalo: %u ms\n", ALERT_INTERVAL_MS);
            }

        } else if (in_alert_mode) {
            /* 5000 ms seguidos sin actividad -> NORMAL */
            if ((now - last_activity_ms) >= QUIET_TIME_REQUIRED_MS) {
                in_alert_mode = false;
                report_now = true;   /* avisar al edge del cambio */

                printk("\n[OK] Sin movimiento ni ruido elevado.\n");
                printk("Volviendo a modo NORMAL. Nuevo intervalo: %u ms\n",
                       NORMAL_INTERVAL_MS);
            }

        } else if (accel_ok) {
            /* Reposo: ajustar lentamente la referencia de gravedad */
            gravity_baseline = (gravity_baseline * 0.98f) +
                               (total_magnitude * 0.02f);
        }

        /* 6. ENVIO BLE SEGUN EL MODO
         * Sonido y aceleracion: 3000 ms en NORMAL, 500 ms en ALERTA.
         * Bateria: solo cada 5 minutos (o al suscribirse). */
        uint32_t interval = in_alert_mode ? ALERT_INTERVAL_MS : NORMAL_INTERVAL_MS;

        if (report_now || (now - last_report_ms) >= interval) {

            float a100 = period_max_accel * 100.0f;

            sound_level_val = period_max_sound;
            accel_magnitude_val = (a100 > 65535.0f) ? 65535 : (uint16_t)a100;

            if (current_conn != NULL) {
                bt_gatt_notify(current_conn, &quietbar_svc.attrs[2],
                               &sound_level_val, sizeof(sound_level_val));
                bt_gatt_notify(current_conn, &quietbar_svc.attrs[5],
                               &accel_magnitude_val, sizeof(accel_magnitude_val));
            }

            uint32_t quiet_ms = in_alert_mode ? (uint32_t)(now - last_activity_ms) : 0;

            printk("[%s] Mov %.2f m/s2 | Son %u ADC | Avg5s %u | Bat %u%% (%d mV) | "
                   "Quiet %u ms | Int %u ms | BLE %s\n",
                   in_alert_mode ? "ALERTA" : "NORMAL",
                   (double)period_max_accel,
                   sound_level_val,
                   sound_avg,
                   battery_level_val, (int)battery_mv,
                   quiet_ms,
                   interval,
                   current_conn ? "OK" : "--");

            period_max_sound = 0;
            period_max_accel = 0.0f;
            last_report_ms = now;
            report_now = false;
        }

        /* Bateria pendiente (cada 5 min o al suscribirse el edge) */
        if (battery_notify_pending && current_conn != NULL) {
            bt_gatt_notify(current_conn, &quietbar_svc.attrs[8],
                           &battery_level_val, sizeof(battery_level_val));
            battery_notify_pending = false;
        }

        /* Pequena pausa para ceder CPU al stack Bluetooth */
        k_msleep(10);
    }

    return 0;
}