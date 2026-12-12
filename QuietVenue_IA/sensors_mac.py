#!/usr/bin/env python3
"""Sensores del MacBook (Apple Silicon) para la demo Quiet Venue M1.

- MicStream: micrófono integrado vía sounddevice (CoreAudio). Intenta 16 kHz
  nativo; si el dispositivo no lo soporta, captura a su tasa nativa y
  remuestrea con soxr a 16 kHz. Selecciona el micrófono integrado del MacBook
  si está presente.

- AccelStream: Sudden Motion Sensor vía IOKit (ctypes, sin pyobjc porque
  pyobjc-framework-IOKit ya no se publica en PyPI). En los MacBook Apple
  Silicon el SMS es una interfaz HID vendor con UsagePage 0xFF00 / Usage 3
  (en MacBookAir10,1 cuelga del top-case SPI, "Apple Internal Keyboard /
  Trackpad", VID 0x5AC / PID 0x281; en M2+ cuelga del AppleSPUHIDDriver).
  En este modelo: report de entrada ID 0xC0 de 108 bytes a ~125 Hz
  (ReportInterval 8000 µs).

  Mecanismo (réplica de olvvier/apple-silicon-accelerometer "macimu" y de
  JabrailShahbazov/macbook-motion, que lee el acelerómetro SIN root en
  macOS 27):

    1. Despertar el sensor: en macOS los sensores de movimiento no emiten
       reports hasta que alguien escribe en el registro IOKit
       SensorPropertyReportingState=1, SensorPropertyPowerState=1 y
       ReportInterval (µs) en el driver. Lo permite cualquier proceso
       (IORegistryEntrySetCFProperty). Se hace sobre los servicios
       AppleSPUHIDDriver (vía documentada en M2+) y sobre la rama del
       propio servicio HID (la interfaz "Accelerometer" del top-case SPI).
    2. IOHIDDeviceCreate + IOHIDDeviceOpen(dev, 0).
    3. IOHIDDeviceRegisterInputReportCallback(dev, buffer, capacidad,
       callback, contexto): firma de 5 argumentos con búfer propio, e
       IOHIDDeviceScheduleWithRunLoop(dev, runloop, kCFRunLoopDefaultMode)
       en el MISMO hilo que corre el run loop. Sin ScheduleWithRunLoop no
       llega ningún report (la versión anterior registraba el callback con
       una firma equivocada y sin schedule: 0 reports garantizados).
       Nota: IOHIDDeviceGetReport (sondeo) devuelve kIOReturnNotPermitted
       (0xE00002C7) en este dispositivo incluso como root: la vía válida
       es el callback asíncrono.
    4. Decodificar x/y/z: formato de referencia (IMU tras el SPU, BMI286):
       int32 little-endian en offsets 6/10/14, escala 1/65536 g. La
       calibración verifica ese formato (en reposo |a| = 1 g = 65536
       crudos en cualquier orientación) y si no encaja, auto-detecta
       offsets/anchos (int16 o int32) y escala empíricamente.

- SyntheticVib: fallback DOCUMENTADO (no solución final) — ruido ambiental
  leve + offset de gravedad, réplica de simulate_window_noise() de
  reference/synth_vibration.py.

NUNCA se persiste audio crudo en disco: solo ventanas en memoria.
"""

import ctypes
import threading
import time
from collections import Counter, deque
from ctypes import (CFUNCTYPE, POINTER, byref, c_char_p, c_double, c_int,
                    c_long, c_uint32, c_uint8, c_void_p, create_string_buffer)

import numpy as np

from features import WIN, HOP, ODR, N_VIB, CLIP_G


# --------------------------------------------------------------------------- #
# Micrófono                                                                    #
# --------------------------------------------------------------------------- #
class MicStream:
    """Stream de micrófono mono a 16 kHz con búfer de ventanas (hop 4000)."""

    def __init__(self, samplerate: int = 16000, device=None):
        import sounddevice as sd
        self.sd = sd
        self.sr_target = samplerate
        if device is None:
            device = self._pick_builtin_mic()
        self.device = device
        self._lock = threading.Lock()
        self._buf = np.zeros(0, dtype=np.float32)
        self._native_sr = None
        self._stream = None
        try:
            self._stream = sd.InputStream(
                device=device, samplerate=samplerate, channels=1,
                dtype="float32", blocksize=1024, callback=self._cb)
            self._native_sr = samplerate
        except Exception:
            info = sd.query_devices(device)
            self._native_sr = float(info["default_samplerate"])
            self._stream = sd.InputStream(
                device=device, samplerate=self._native_sr, channels=1,
                dtype="float32", blocksize=1024, callback=self._cb)
        self._stream.start()

    def _pick_builtin_mic(self):
        import sounddevice as sd
        devs = sd.query_devices()
        default_in = sd.default.device[0]
        for i, d in enumerate(devs):
            if d["max_input_channels"] > 0 and "macbook" in d["name"].lower():
                return i
        return default_in

    def _cb(self, indata, frames, time_info, status):
        block = indata[:, 0].astype(np.float32)
        if self._native_sr != self.sr_target:
            import soxr
            block = soxr.resample(block, self._native_sr, self.sr_target).astype(np.float32)
        with self._lock:
            self._buf = np.concatenate([self._buf, block])
            if self._buf.size > 65536:  # ~4 s, cota de seguridad
                self._buf = self._buf[-65536:]

    def next_window(self, timeout: float = 5.0):
        """Devuelve la siguiente ventana de WIN muestras (hop HOP).
        None si no hay datos en `timeout` segundos."""
        t0 = time.time()
        while time.time() - t0 < timeout:
            with self._lock:
                if self._buf.size >= WIN:
                    w = self._buf[:WIN].copy()
                    self._buf = self._buf[HOP:]
                    return w
            time.sleep(0.005)
        return None

    def close(self):
        try:
            self._stream.stop()
            self._stream.close()
        except Exception:
            pass


# --------------------------------------------------------------------------- #
# Acelerómetro (SMS) vía IOKit / ctypes                                       #
# --------------------------------------------------------------------------- #
class AccelUnavailable(RuntimeError):
    pass


_KIOHIDREPORTTYPEINPUT = 1
_SMS_REPORT_ID = 0xC0
_SMS_USAGE_PAGE = 0xFF00
_SMS_USAGE = 3
_SMS_REPORT_CAPACITY = 256      # >= MaxInputReportSize (108 en este modelo)
_SMS_REPORT_INTERVAL_US = 8000  # ~125 Hz, el valor que ya trae el registro
# propiedades que "despiertan" el sensor (ver docstring del módulo)
_SMS_PROPS = (("SensorPropertyReportingState", 1),
              ("SensorPropertyPowerState", 1),
              ("ReportInterval", _SMS_REPORT_INTERVAL_US))


class _IOKit:
    """Envoltorio mínimo de IOKit + CoreFoundation vía ctypes."""

    def __init__(self):
        self.iokit = ctypes.CDLL(
            "/System/Library/Frameworks/IOKit.framework/Versions/A/IOKit")
        self.cf = ctypes.CDLL(
            "/System/Library/Frameworks/CoreFoundation.framework/Versions/A/CoreFoundation")

        def F(lib, name, rt, at):
            fn = getattr(lib, name)
            fn.restype = rt
            fn.argtypes = at
            return fn

        io, cf = self.iokit, self.cf
        F(io, "IOServiceMatching", c_void_p, [c_void_p])
        F(io, "IOServiceGetMatchingServices", c_int,
          [c_uint32, c_void_p, POINTER(c_void_p)])
        F(io, "IOIteratorNext", c_void_p, [c_void_p])
        F(io, "IOObjectRelease", c_int, [c_void_p])
        F(io, "IOObjectGetClass", c_int, [c_void_p, c_char_p])
        F(io, "IORegistryEntryCreateCFProperty", c_void_p,
          [c_void_p, c_void_p, c_void_p, c_uint32])
        F(io, "IORegistryEntrySetCFProperty", c_int,
          [c_void_p, c_void_p, c_void_p])
        F(io, "IORegistryEntryGetParentEntry", c_int,
          [c_void_p, c_char_p, POINTER(c_void_p)])
        F(io, "IOHIDDeviceCreate", c_void_p, [c_void_p, c_void_p])
        F(io, "IOHIDDeviceOpen", c_int, [c_void_p, c_uint32])
        F(io, "IOHIDDeviceClose", c_int, [c_void_p])
        F(io, "IOHIDDeviceGetReport", c_int,
          [c_void_p, c_int, c_long, c_void_p, POINTER(c_long)])
        # firma REAL: (device, buffer, capacidad, callback, contexto)
        F(io, "IOHIDDeviceRegisterInputReportCallback", None,
          [c_void_p, c_void_p, c_long, c_void_p, c_void_p])
        F(io, "IOHIDDeviceScheduleWithRunLoop", None,
          [c_void_p, c_void_p, c_void_p])
        F(io, "IOHIDDeviceUnscheduleFromRunLoop", None,
          [c_void_p, c_void_p, c_void_p])
        F(cf, "CFStringCreateWithCString", c_void_p,
          [c_void_p, c_char_p, c_uint32])
        F(cf, "CFNumberCreate", c_void_p, [c_void_p, c_int, c_void_p])
        F(cf, "CFGetTypeID", c_long, [c_void_p])
        F(cf, "CFNumberGetTypeID", c_long, [])
        F(cf, "CFStringGetTypeID", c_long, [])
        F(cf, "CFNumberGetValue", c_int, [c_void_p, c_int, c_void_p])
        F(cf, "CFStringGetCString", c_int,
          [c_void_p, c_char_p, c_long, c_uint32])
        F(cf, "CFRunLoopGetCurrent", c_void_p, [])
        F(cf, "CFRunLoopRunInMode", c_int, [c_void_p, c_double, c_int])
        # IOHIDReportCallback:
        # (contexto, result, sender, reportType, reportID, report, reportLength)
        self.report_cb_t = CFUNCTYPE(
            None, c_void_p, c_int, c_void_p, c_int, c_uint32, c_void_p, c_long)
        # símbolos opcionales (macOS 10.15+): permiso TCC Input Monitoring
        def F_opt(lib, name, rt, at):
            try:
                fn = getattr(lib, name)
            except AttributeError:
                return None
            fn.restype = rt
            fn.argtypes = at
            return fn
        # kIOHIDRequestTypeListenEvent = 0
        self.check_access = F_opt(io, "IOHIDCheckAccess", c_int, [c_int])
        self.request_access = F_opt(io, "IOHIDRequestAccess", c_int, [c_int])
        self.device_set_property = F_opt(io, "IOHIDDeviceSetProperty", c_int,
                                        [c_void_p, c_void_p, c_void_p])

    def cfstr(self, s):
        return self.cf.CFStringCreateWithCString(None, s.encode(), 0x08000100)

    def cfnum(self, v):
        box = c_int(v)
        return self.cf.CFNumberCreate(None, 3, byref(box))  # kCFNumberSInt32Type

    def set_prop(self, entry, name, value):
        return self.iokit.IORegistryEntrySetCFProperty(
            entry, self.cfstr(name), self.cfnum(value))

    def prop(self, entry, name):
        v = self.iokit.IORegistryEntryCreateCFProperty(
            entry, self.cfstr(name), None, 0)
        if not v:
            return None
        if self.cf.CFGetTypeID(v) == self.cf.CFNumberGetTypeID():
            out = c_int(0)
            self.cf.CFNumberGetValue(v, 3, byref(out))
            return out.value
        return None

    def prop_str(self, entry, name):
        v = self.iokit.IORegistryEntryCreateCFProperty(
            entry, self.cfstr(name), None, 0)
        if not v or self.cf.CFGetTypeID(v) != self.cf.CFStringGetTypeID():
            return None
        buf = create_string_buffer(256)
        if not self.cf.CFStringGetCString(v, buf, 256, 0x08000100):
            return None
        return buf.value.decode("utf-8", "replace")

    def class_name(self, entry):
        buf = create_string_buffer(128)
        if self.iokit.IOObjectGetClass(entry, buf) != 0:
            return "?"
        return buf.value.decode("utf-8", "replace")

    def parent(self, entry):
        p = c_void_p()
        rc = self.iokit.IORegistryEntryGetParentEntry(entry, b"IOService", byref(p))
        if rc != 0 or not p.value:
            return None
        return p.value

    def find_sms_service(self):
        matching = self.iokit.IOServiceMatching(b"IOHIDDevice")
        it = c_void_p()
        self.iokit.IOServiceGetMatchingServices(0, matching, byref(it))
        while True:
            d = self.iokit.IOIteratorNext(it)
            if not d:
                return None
            if (self.prop(d, "PrimaryUsagePage") == _SMS_USAGE_PAGE
                    and self.prop(d, "PrimaryUsage") == _SMS_USAGE):
                return d


def _locate_axes(arr):
    """Busca el triple x/y/z en `arr` (N reports x L bytes). Devuelve
    (width, offset, scale) o None.

    Prioridad 0: formato de referencia de la comunidad (BMI286): int32 LE
    en offsets 6/10/14 (ó 7/11/15 si el report lleva el ID en el byte 0),
    en reposo |a| = 65536 crudos = 1 g en cualquier orientación, escala
    fija 1/65536 (robusta a inclinación).
    Prioridad 1: triple estable con un eje dominante y escala empírica
    (|a| en reposo = 1 g), para formatos int16/int32 no estándar.
    Descartes anti-falso-positivo: un triple con un eje de varianza
    exactamente cero no es un IMU real (siempre hay ruido en los 3 ejes).
    """
    _, L = arr.shape
    cands = []
    for width in (4, 2):
        if L < 3 * width:
            continue
        dt = np.dtype("<i4") if width == 4 else np.dtype("<i2")
        for off in range(0, L - 3 * width + 1):
            v = arr[:, off:off + 3 * width].copy().view(dt).astype(np.float64)
            m = v.mean(axis=0)
            s = v.std(axis=0)
            mag = float(np.linalg.norm(m))
            if mag < 100:                      # región sin señal
                continue
            if float(s.min()) <= 0.0:          # eje constante: triple falso
                continue
            stab = float(s.max()) / mag         # menor = más estable
            if (width == 4 and off in (6, 7)
                    and 0.65 <= mag / 65536.0 <= 1.35 and stab < 0.12):
                cands.append((0, stab, width, off, 65536.0))
                continue
            dom = int(np.argmax(np.abs(m)))
            if (abs(m[dom]) > 0.55 * mag
                    and float(np.abs(np.delete(m, dom)).max()) < 0.6 * mag
                    and stab < 0.12
                    and 1000.0 <= mag <= 1e7):  # escala plausible (crudos/g)
                cands.append((1, stab, width, off, mag))
    if not cands:
        return None
    cands.sort(key=lambda c: (c[0], c[1]))
    _, _, width, off, scale = cands[0]
    return width, off, scale


class AccelStream:
    """Lector del Sudden Motion Sensor vía IOKit. next_window() devuelve
    (200, 3) float32 en g remuestreado a 400 Hz (interpolación lineal).

    Flujo: wake (propiedades del driver) -> open -> registro del callback
    con búfer + ScheduleWithRunLoop en un hilo propio -> run loop.
    """

    def __init__(self, calibrate_seconds: float = 4.0):
        self.kit = _IOKit()
        self.svc = self.kit.find_sms_service()
        if not self.svc:
            raise AccelUnavailable("no se encontró el servicio HID del SMS "
                                   "(UsagePage 0xFF00, Usage 3)")
        self.wake_log = []          # [(destino, prop, valor, rc), ...]
        self._n_reports = 0
        self._raw_hex = []
        self.access = None          # Input Monitoring concedido
        self.access_granted = None
        self._request_input_monitoring()
        self._wake_sensors()

        self._dev = self.kit.iokit.IOHIDDeviceCreate(None, self.svc)
        if not self._dev:
            raise AccelUnavailable("IOHIDDeviceCreate devolvió NULL")
        rc = self.kit.iokit.IOHIDDeviceOpen(self._dev, 0)
        if rc != 0:
            # probar con seize (kIOHIDOptionsTypeSeizeDevice = 1)
            rc = self.kit.iokit.IOHIDDeviceOpen(self._dev, 1)
        if rc != 0:
            raise AccelUnavailable(f"IOHIDDeviceOpen rc={rc} (0x{rc & 0xFFFFFFFF:08x})")
        self._wake_via_hid_device()

        self._capacity = _SMS_REPORT_CAPACITY
        self._samples = deque()          # (t, x, y, z) en g
        self._reports = deque()           # (t, rid, bytes)
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._ready = threading.Event()
        self._rid = None                  # report ID calibrado
        self._rlen = None                 # longitud calibrada
        self._offset = None               # offset del primer eje
        self._width = None                # 2 (int16) o 4 (int32)
        self._scale = None                # crudos por 1 g
        self._cal_mean_g = None
        self._cal_std_g = None
        self._calibrated = False

        self._cb_ref = self.kit.report_cb_t(self._on_report)
        self._thread = threading.Thread(target=self._run, daemon=True,
                                        name="sms-runloop")
        self._thread.start()
        self._ready.wait(2.0)
        self._calibrate(calibrate_seconds)
        self._calibrated = True

    # -- wake --------------------------------------------------------------- #
    def _request_input_monitoring(self):
        """Pide el permiso TCC 'Monitorización de entrada' (Input Monitoring)
        que macOS exige para leer reports de dispositivos internos (sin él,
        GetReport devuelve kIOReturnNotPermitted incluso como root y los
        callbacks no entregan reports). IOHIDRequestAccess muestra el prompt
        del sistema."""
        kit = self.kit
        if kit.check_access is None:
            return
        self.access = bool(kit.check_access(0))    # kIOHIDRequestTypeListenEvent
        if not self.access:
            self.access_granted = bool(kit.request_access(0))  # prompt TCC
            self.access = bool(kit.check_access(0))

    def _wake_via_hid_device(self):
        """Segunda vía de wake: IOHIDDeviceSetProperty sobre el dispositivo
        YA ABIERTO (el set en el registro del servicio puede devolver
        kIOReturnNotPermitted aunque el open haya ido bien)."""
        kit = self.kit
        if kit.device_set_property is None:
            return
        for k, v in _SMS_PROPS:
            ok = kit.device_set_property(self._dev, kit.cfstr(k), kit.cfnum(v))
            self.wake_log.append(("IOHIDDeviceSetProperty", k, v, int(bool(ok))))

    def _wake_sensors(self):
        """Escribe las propiedades que activan los reports del sensor.
        Es lo que hacen macbook-motion (sin root) y macimu sobre los
        AppleSPUHIDDriver; aquí además se aplica a la rama del propio
        servicio HID (la interfaz Accelerometer del top-case SPI en M1)."""
        kit = self.kit
        # 1) el propio servicio HID del acelerómetro
        for k, v in _SMS_PROPS:
            self.wake_log.append(("sms-service", k, v, kit.set_prop(self.svc, k, v)))
        # 2) su cadena de padres mientras siga en la rama del acelerómetro
        entry = self.svc
        for _ in range(2):
            entry = kit.parent(entry)
            if entry is None:
                break
            cls = kit.class_name(entry)
            iname = kit.prop_str(entry, "InterfaceName")
            if iname != "Accelerometer" and cls != "AppleHIDTransportHIDDevice":
                break  # no subir hasta el transporte SPI compartido
            for k, v in _SMS_PROPS:
                rc = kit.set_prop(entry, k, v)
                self.wake_log.append((f"{cls}/{iname}", k, v, rc))
        # 3) todos los AppleSPUHIDDriver (vía documentada en M2+)
        matching = kit.iokit.IOServiceMatching(b"AppleSPUHIDDriver")
        it = c_void_p()
        if kit.iokit.IOServiceGetMatchingServices(0, matching, byref(it)) == 0:
            while True:
                svc = kit.iokit.IOIteratorNext(it)
                if not svc:
                    break
                for k, v in _SMS_PROPS:
                    self.wake_log.append(("AppleSPUHIDDriver", k, v,
                                          kit.set_prop(svc, k, v)))
                kit.iokit.IOObjectRelease(svc)

    # -- hilo del run loop -------------------------------------------------- #
    def _run(self):
        kit = self.kit
        mode = kit.cfstr("kCFRunLoopDefaultMode")
        rl = kit.cf.CFRunLoopGetCurrent()
        buf = (c_uint8 * self._capacity)()
        self._report_buf = buf           # el búfer debe vivir tanto como el stream
        # registro + schedule EN el run loop de ESTE hilo (orden imprescindible)
        kit.iokit.IOHIDDeviceRegisterInputReportCallback(
            self._dev, buf, self._capacity, self._cb_ref, None)
        kit.iokit.IOHIDDeviceScheduleWithRunLoop(self._dev, rl, mode)
        self._ready.set()
        while not self._stop.is_set():
            kit.cf.CFRunLoopRunInMode(mode, 0.05, False)
        try:
            kit.iokit.IOHIDDeviceUnscheduleFromRunLoop(self._dev, rl, mode)
            kit.iokit.IOHIDDeviceRegisterInputReportCallback(
                self._dev, buf, self._capacity, None, None)
        except Exception:
            pass

    # -- reports ------------------------------------------------------------ #
    def _on_report(self, ctx, result, sender, rtype, rid, report, length):
        if result != 0 or not report or length <= 0:
            return
        self._n_reports += 1
        data = ctypes.string_at(report, length)
        with self._lock:
            self._reports.append((time.time(), rid, data))
            if len(self._reports) > 8192:
                self._reports.popleft()

    def _poll_report(self):
        """IOHIDDeviceGetReport (solo diagnóstico; en este transporte devuelve
        kIOReturnNotPermitted y la vía real es el callback)."""
        buf = create_string_buffer(256)
        n = c_long(256)
        rc = self.kit.iokit.IOHIDDeviceGetReport(
            self._dev, _KIOHIDREPORTTYPEINPUT, _SMS_REPORT_ID, buf, byref(n))
        if rc != 0:
            raise AccelUnavailable(
                f"IOHIDDeviceGetReport rc={rc} (0x{rc & 0xFFFFFFFF:08x})")
        if n.value <= 0:
            return None
        return bytes(buf.raw[:n.value])

    # -- calibración --------------------------------------------------------- #
    def _calibrate(self, seconds: float):
        """Espera reports del callback, localiza x/y/z y fija la escala.
        Con el MacBook en reposo, |a| = 1 g sea cual sea la inclinación."""
        t_end = time.time() + seconds
        while time.time() < t_end and not self._reports:
            time.sleep(0.02)
        if not self._reports:
            err = None
            try:
                self._poll_report()
            except AccelUnavailable as e:
                err = str(e)
            raise AccelUnavailable(
                f"0 reports SMS en {seconds}s vía callback "
                f"(Input Monitoring: {'concedido' if self.access else 'NO concedido'}"
                f"{'; concedido tras prompt' if self.access_granted else ''}); "
                f"GetReport: {err or 'sin error'}; wake_log={self.wake_log}")
        # acumular unos 60 reports (~0.5 s) o esperar 1 s como máximo
        t_more = time.time() + 1.0
        while time.time() < t_more and len(self._reports) < 60:
            time.sleep(0.02)
        with self._lock:
            reports = list(self._reports)
        (self._rid, self._rlen), _ = Counter(
            (rid, len(d)) for _, rid, d in reports).most_common(1)[0]
        rows = [d for _, rid, d in reports
                if rid == self._rid and len(d) == self._rlen]
        self._raw_hex = [r.hex() for r in rows[:20]]
        arr = np.frombuffer(b"".join(rows), dtype=np.uint8).reshape(
            len(rows), self._rlen)
        found = _locate_axes(arr)
        if found is None:
            raise AccelUnavailable(
                f"no localizo ejes x/y/z en el report id=0x{self._rid:02X} de "
                f"{self._rlen} B ({len(rows)} reports); hex[0]={self._raw_hex[0]}")
        self._width, self._offset, self._scale = found
        # estadísticas de calibración en g (diagnóstico del test)
        v = arr[:, self._offset:self._offset + 3 * self._width].copy()
        dt = np.dtype("<i4") if self._width == 4 else np.dtype("<i2")
        v = v.view(dt).astype(np.float64) / self._scale
        self._cal_mean_g = v.mean(axis=0)
        self._cal_std_g = v.std(axis=0)
        self._parse_pending()

    # -- parseo --------------------------------------------------------------- #
    def _decode(self, data):
        dt = np.dtype("<i4") if self._width == 4 else np.dtype("<i2")
        b = data[self._offset:self._offset + 3 * self._width]
        return np.frombuffer(b, dtype=dt).astype(np.float64) / self._scale

    def _parse_pending(self):
        while True:
            with self._lock:
                if not self._reports:
                    return
                t, rid, data = self._reports.popleft()
            if rid != self._rid or len(data) != self._rlen:
                continue
            xyz = self._decode(data)
            with self._lock:
                self._samples.append((t, xyz[0], xyz[1], xyz[2]))

    # -- API ------------------------------------------------------------------ #
    def next_window(self, timeout: float = 5.0):
        """Devuelve (200, 3) float32 en g, remuestreado a 400 Hz sobre los
        últimos 0.5 s de muestras. None si no hay datos."""
        t0 = time.time()
        while time.time() - t0 < timeout:
            self._parse_pending()
            with self._lock:
                if len(self._samples) > 4000:
                    keep = deque(self._samples)[-2000:]
                    self._samples = keep
                if len(self._samples) >= 2:
                    t_end = self._samples[-1][0]
                    t_start = t_end - (N_VIB - 1) / ODR
                    recent = [s for s in self._samples if s[0] >= t_start - 0.05]
                    if len(recent) >= 2 and recent[-1][0] - recent[0][0] > 0.2:
                        ts = np.array([s[0] for s in recent])
                        xyz = np.array([[s[1], s[2], s[3]] for s in recent])
                        grid = np.linspace(t_start, t_end, N_VIB)
                        out = np.stack([np.interp(grid, ts, xyz[:, a])
                                        for a in range(3)], axis=1)
                        return np.clip(out, -CLIP_G, CLIP_G).astype(np.float32)
            time.sleep(0.003)
        return None

    def close(self):
        self._stop.set()
        if self._thread.is_alive():
            self._thread.join(timeout=1.5)
        try:
            self.kit.iokit.IOHIDDeviceClose(self._dev)
        except Exception:
            pass


# --------------------------------------------------------------------------- #
# Vibración sintética (fallback documentado)                                  #
# --------------------------------------------------------------------------- #
class SyntheticVib:
    """Réplica de simulate_window_noise(missing=False): ruido de 5 mg RMS +
    offset de gravedad por inclinación, clip ±2 g. Ventana (200, 3) @ 400 Hz."""

    def __init__(self, seed: int = 1234):
        self._rng = np.random.default_rng(seed)

    def next_window(self, timeout: float = 0.0):
        a = self._rng.normal(0, 0.005, size=(N_VIB, 3))
        tilt = self._rng.uniform(-10, 10, size=3) * np.pi / 180
        g_off = np.array([np.sin(tilt[0]), np.sin(tilt[1]),
                          np.cos(tilt[0]) * np.cos(tilt[1])])
        a = a + g_off
        return np.clip(a, -CLIP_G, CLIP_G).astype(np.float32)

    def close(self):
        pass


def make_accel(source: str = "auto"):
    """source: auto | iokit | synthetic. auto prueba IOKit y cae a synthetic."""
    if source in ("auto", "iokit"):
        try:
            acc = AccelStream()
            return acc, "iokit"
        except AccelUnavailable as e:
            if source == "iokit":
                raise
            print(f"[sensors] SMS vía IOKit no disponible: {e}")
            print("[sensors] causas típicas: (a) este MacBook no tiene IMU legible "
                  "(MacBookAir10,1 y 13\" M1 no lo llevan; ver README); (b) falta el "
                  "permiso de Monitorización de entrada (Privacidad y seguridad) "
                  "siendo un modelo con sensor")
            print("[sensors] usando --vib-source synthetic (ruido gaussiano leve)")
    return SyntheticVib(), "synthetic"
