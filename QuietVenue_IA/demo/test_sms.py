#!/usr/bin/env python3
"""Prueba de realidad del Sudden Motion Sensor (IOKit HID) — Quiet Venue M1.

Flujo por defecto:
  1. Abre `AccelStream` (pide permiso Input Monitoring con prompt del sistema
     si hace falta) y, si funciona, lee 12 s en vivo con instrucciones de
     movimiento (plano -> inclinar 90 -> golpear).
  2. Si el stream falla, ejecuta el diagnóstico funcional `tryall` completo:
     permiso TCC, GetReport, wake por 3 vías, contadores de reports con
     callback, reintento con seize y control con el sensor ALS del SPU.

Todo queda registrado en `sms_test_run.txt` (se regenera en cada pasada).

Uso:
    .venv/bin/python test_sms.py             # primero SIN privilegios
    sudo .venv/bin/python test_sms.py        # si la vía sin sudo falla
    .venv/bin/python test_sms.py --tryall   # solo diagnóstico funcional
    .venv/bin/python test_sms.py --diag      # solo volcado del registro IOKit
"""

import argparse
import ctypes
import os
import platform
import sys
import threading
import time
from collections import Counter
from ctypes import (byref, c_int, c_long, c_uint8, c_void_p,
                    create_string_buffer)
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent

sys.path.insert(0, str(ROOT))
from sensors_mac import (AccelStream, AccelUnavailable, _IOKit,  # noqa: E402
                         _KIOHIDREPORTTYPEINPUT, _SMS_PROPS,
                         _SMS_REPORT_ID, _SMS_USAGE, _SMS_USAGE_PAGE)


class Tee:
    def __init__(self, path: Path):
        self.f = open(path, "w", buffering=1)

    def write(self, s):
        sys.__stdout__.write(s)
        self.f.write(s)

    def flush(self):
        sys.__stdout__.flush()
        self.f.flush()


# --------------------------------------------------------------------------- #
# Diagnóstico funcional (tryall)                                              #
# --------------------------------------------------------------------------- #
class HidListener:
    """Abre un servicio HID y cuenta reports entregados por callback."""

    def __init__(self, kit, svc, capacity=256, seize=0):
        self.kit = kit
        self.n = 0
        self.kinds = Counter()
        self.first = None
        self._dev = kit.iokit.IOHIDDeviceCreate(None, svc)
        if not self._dev:
            raise RuntimeError("IOHIDDeviceCreate devolvió NULL")
        rc = kit.iokit.IOHIDDeviceOpen(self._dev, seize)
        if rc != 0:
            try:
                kit.iokit.IOHIDDeviceClose(self._dev)
            except Exception:
                pass
            raise RuntimeError(f"IOHIDDeviceOpen(seize={seize}) rc={rc} "
                               f"(0x{rc & 0xFFFFFFFF:08x})")
        self._cb = kit.report_cb_t(self._on)
        self._stop = threading.Event()
        self._cap = capacity
        self._t = threading.Thread(target=self._run, daemon=True)
        self._t.start()

    def _on(self, ctx, result, sender, rtype, rid, rpt, length):
        if result == 0 and rpt and length > 0:
            self.n += 1
            self.kinds[(rid, length)] += 1
            if self.first is None:
                self.first = ctypes.string_at(rpt, length)

    def _run(self):
        kit = self.kit
        mode = kit.cfstr("kCFRunLoopDefaultMode")
        rl = kit.cf.CFRunLoopGetCurrent()
        buf = (c_uint8 * self._cap)()
        self._buf = buf
        kit.iokit.IOHIDDeviceRegisterInputReportCallback(
            self._dev, buf, self._cap, self._cb, None)
        kit.iokit.IOHIDDeviceScheduleWithRunLoop(self._dev, rl, mode)
        while not self._stop.is_set():
            kit.cf.CFRunLoopRunInMode(mode, 0.05, False)
        try:
            kit.iokit.IOHIDDeviceUnscheduleFromRunLoop(self._dev, rl, mode)
        except Exception:
            pass

    def stop(self):
        self._stop.set()
        self._t.join(timeout=1.0)
        try:
            self.kit.iokit.IOHIDDeviceClose(self._dev)
        except Exception:
            pass


def count_reports(kit, svc, seconds=3.0, seize=0):
    try:
        lis = HidListener(kit, svc, seize=seize)
    except RuntimeError as e:
        return f"abierta=NO ({e})", None
    t0 = time.time()
    while time.time() - t0 < seconds:
        time.sleep(0.05)
    lis.stop()
    hex0 = lis.first.hex() if lis.first else None
    return f"reports={lis.n} tipos={dict(lis.kinds)}", hex0


def find_usage(kit, class_name, usage):
    matching = kit.iokit.IOServiceMatching(class_name.encode())
    it = c_void_p()
    if kit.iokit.IOServiceGetMatchingServices(0, matching, byref(it)) != 0:
        return None
    while True:
        d = kit.iokit.IOIteratorNext(it)
        if not d:
            return None
        if (kit.prop(d, "PrimaryUsagePage") == _SMS_USAGE_PAGE
                and kit.prop(d, "PrimaryUsage") == usage):
            return d


def run_tryall(seconds=3.0):
    kit = _IOKit()
    print("[tryall] ===== 1) permiso TCC Input Monitoring =====")
    if kit.check_access is None:
        print("[tryall] IOHIDCheckAccess/IOHIDRequestAccess no disponibles")
    else:
        before = bool(kit.check_access(0))
        print(f"[tryall] IOHIDCheckAccess(listen) = {before}")
        if not before:
            print("[tryall] llamando a IOHIDRequestAccess: ACEPTA el prompt "
                  "'Monitorización de entrada' si aparece...")
            granted = bool(kit.request_access(0))
            print(f"[tryall] IOHIDRequestAccess -> {granted}; "
                  f"check ahora = {bool(kit.check_access(0))}")

    print("[tryall] ===== 2) servicio SMS (0xFF00/3) =====")
    svc = kit.find_sms_service()
    if not svc:
        print("[tryall] no se encontró el servicio HID del SMS")
        return
    print(f"[tryall]   class={kit.class_name(svc)}")
    for k in ("ReportInterval", "SensorPropertyReportingState",
              "SensorPropertyPowerState", "MaxInputReportSize", "Transport",
              "Product", "VendorID", "ProductID"):
        v = kit.prop(svc, k)
        if v is None:
            v = kit.prop_str(svc, k)
        print(f"[tryall]   {k} = {v}")

    print("[tryall] ===== 3) wake: registro IOKit =====")
    for k, v in _SMS_PROPS:
        print(f"[tryall]   set {k}={v} en servicio HID -> rc={kit.set_prop(svc, k, v)}")
    par = kit.parent(svc)
    depth = 0
    while par is not None and depth < 3:
        cls, iname = kit.class_name(par), kit.prop_str(par, "InterfaceName")
        print(f"[tryall]   padre: {cls} / InterfaceName={iname}")
        if iname == "Accelerometer":
            for k, v in _SMS_PROPS:
                print(f"[tryall]     set {k}={v} en {cls} -> rc={kit.set_prop(par, k, v)}")
        par = kit.parent(par)
        depth += 1
    matching = kit.iokit.IOServiceMatching(b"AppleSPUHIDDriver")
    it = c_void_p()
    n_spu = 0
    if kit.iokit.IOServiceGetMatchingServices(0, matching, byref(it)) == 0:
        while True:
            s = kit.iokit.IOIteratorNext(it)
            if not s:
                break
            n_spu += 1
            rcs = [kit.set_prop(s, k, v) for k, v in _SMS_PROPS]
            print(f"[tryall]   AppleSPUHIDDriver #{n_spu}: wake rcs={rcs}")
            kit.iokit.IOObjectRelease(s)
    if n_spu == 0:
        print("[tryall]   (no hay AppleSPUHIDDriver)")

    print("[tryall] ===== 4) GetReport (sondeo) =====")
    dev = kit.iokit.IOHIDDeviceCreate(None, svc)
    rc = kit.iokit.IOHIDDeviceOpen(dev, 0)
    print(f"[tryall]   open(0) rc={rc}")
    if rc != 0:
        rc = kit.iokit.IOHIDDeviceOpen(dev, 1)
        print(f"[tryall]   open(seize) rc={rc}")
    for rid in (_SMS_REPORT_ID, 0):
        buf = create_string_buffer(256)
        n = c_long(256)
        r = kit.iokit.IOHIDDeviceGetReport(dev, _KIOHIDREPORTTYPEINPUT,
                                           c_long(rid), buf, byref(n))
        print(f"[tryall]   GetReport id=0x{rid:02X} -> rc={r} "
              f"(0x{r & 0xFFFFFFFF:08x}) len={n.value}")

    print("[tryall] ===== 5) wake: IOHIDDeviceSetProperty (device abierto) =====")
    if kit.device_set_property is not None:
        for k, v in _SMS_PROPS:
            ok = kit.device_set_property(dev, kit.cfstr(k), kit.cfnum(v))
            print(f"[tryall]   SetProperty {k}={v} -> {bool(ok)}")
    try:
        kit.iokit.IOHIDDeviceClose(dev)
    except Exception:
        pass

    print(f"[tryall] ===== 6) callback {seconds}s (open normal) =====")
    res, hex0 = count_reports(kit, svc, seconds, seize=0)
    print(f"[tryall]   {res}")
    if hex0:
        print(f"[tryall]   primer report (hex): {hex0}")

    if not res.startswith("reports=0") and not res.startswith("abierta"):
        print("[tryall] la vía del callback FUNCIONA con el SMS")
    else:
        print(f"[tryall] ===== 7) reintento con seize=1 =====")
        res2, hex2 = count_reports(kit, svc, seconds, seize=1)
        print(f"[tryall]   {res2}")
        if hex2:
            print(f"[tryall]   primer report (hex): {hex2}")

    print("[tryall] ===== 8) wake en los drivers SPI del top-case =====")
    print("[tryall]   (SensorPropertyReportingState/PowerState sobre "
          "AppleHIDTransportProtocolHIDSPI y AppleHIDTransportDeviceSPI;")
    print("[tryall]    ReportInterval NO se toca para no afectar a "
          "teclado/trackpad)")
    woke_spi = False
    for cls in ("AppleHIDTransportProtocolHIDSPI", "AppleHIDTransportDeviceSPI"):
        matching = kit.iokit.IOServiceMatching(cls.encode())
        it = c_void_p()
        n = 0
        if kit.iokit.IOServiceGetMatchingServices(0, matching, byref(it)) == 0:
            while True:
                s = kit.iokit.IOIteratorNext(it)
                if not s:
                    break
                n += 1
                rcs = {}
                for k, v in _SMS_PROPS:
                    if k == "ReportInterval":
                        continue
                    rcs[k] = kit.set_prop(s, k, v)
                print(f"[tryall]   {cls} #{n}: wake rcs={rcs}")
                if any(rc == 0 for rc in rcs.values()):
                    woke_spi = True
                kit.iokit.IOObjectRelease(s)
        if n == 0:
            print(f"[tryall]   (no hay {cls})")
    if woke_spi:
        res4, hex4 = count_reports(kit, svc, seconds, seize=0)
        print(f"[tryall]   SMS tras wake SPI: {res4}")
        if hex4:
            print(f"[tryall]   primer report (hex): {hex4}")
    else:
        print("[tryall]   (ningún driver SPI aceptó el wake; sin recount)")

    print("[tryall] ===== 9) inventario AppleSPUHIDDevice =====")
    matching = kit.iokit.IOServiceMatching(b"AppleSPUHIDDevice")
    it = c_void_p()
    if kit.iokit.IOServiceGetMatchingServices(0, matching, byref(it)) == 0:
        while True:
            s = kit.iokit.IOIteratorNext(it)
            if not s:
                break
            print(f"[tryall]   usage={kit.prop(s, 'PrimaryUsage')} "
                  f"(page={kit.prop(s, 'PrimaryUsagePage')}) "
                  f"class={kit.class_name(s)} "
                  f"MaxInputReportSize={kit.prop(s, 'MaxInputReportSize')}")
            kit.iokit.IOObjectRelease(s)

    print("[tryall] ===== 10) control: AppleSPUHIDDevice als (usage 4) =====")
    als = find_usage(kit, "AppleSPUHIDDevice", 4)
    if als is None:
        print("[tryall]   (no hay sensor ALS del SPU)")
    else:
        res3, hex3 = count_reports(kit, als, seconds, seize=0)
        print(f"[tryall]   ALS {res3}")
        if hex3:
            print(f"[tryall]   primer report ALS (hex): {hex3[:120]}")

    print("[tryall] ===== 11) sonda en vivo wakehint (usage 255) =====")
    print("[tryall]   *** AGITA o GOLPEA suavemente el MacBook durante los "
          "próximos 7 s ***")
    wh = find_usage(kit, "AppleSPUHIDDevice", 255)
    if wh is None:
        print("[tryall]   (no hay dispositivo wakehint)")
    else:
        res5, hex5 = count_reports(kit, wh, 7.0, seize=0)
        print(f"[tryall]   wakehint {res5}")
        if hex5:
            print(f"[tryall]   primer report wakehint (hex): {hex5}")
        print("[tryall]   (si wakehint solo reporta al despertar/mover el "
              "portátil, podría servir de señal de movimiento real)")


# --------------------------------------------------------------------------- #
# Volcado de registro (--diag)                                                #
# --------------------------------------------------------------------------- #
def run_diag():
    kit = _IOKit()
    print("[diag] servicios IOHIDDevice con UsagePage 0xFF00:")
    matching = kit.iokit.IOServiceMatching(b"IOHIDDevice")
    it = c_void_p()
    if kit.iokit.IOServiceGetMatchingServices(0, matching, byref(it)) != 0:
        print("[diag] IOServiceGetMatchingServices falló")
        return
    while True:
        svc = kit.iokit.IOIteratorNext(it)
        if not svc:
            break
        if kit.prop(svc, "PrimaryUsagePage") != _SMS_USAGE_PAGE:
            continue
        print(f"  - usage={kit.prop(svc, 'PrimaryUsage')} class={kit.class_name(svc)} "
              f"Product={kit.prop_str(svc, 'Product')!r} "
              f"VID={kit.prop(svc, 'VendorID')} PID={kit.prop(svc, 'ProductID')}")
        for k in ("ReportInterval", "SensorPropertyReportingState",
                  "SensorPropertyPowerState", "MaxInputReportSize"):
            print(f"      {k} = {kit.prop(svc, k)}")
        entry, level = svc, 0
        while level < 4:
            entry = kit.parent(entry)
            if entry is None:
                break
            level += 1
            print(f"      padre{level}: {kit.class_name(entry)} "
                  f"InterfaceName={kit.prop_str(entry, 'InterfaceName')!r}")
    print("[diag] servicios AppleSPUHIDDriver:")
    matching = kit.iokit.IOServiceMatching(b"AppleSPUHIDDriver")
    it = c_void_p()
    n = 0
    if kit.iokit.IOServiceGetMatchingServices(0, matching, byref(it)) == 0:
        while True:
            svc = kit.iokit.IOIteratorNext(it)
            if not svc:
                break
            n += 1
            print(f"  - {kit.class_name(svc)}")
    if n == 0:
        print("  (ninguno)")


# --------------------------------------------------------------------------- #
# Main                                                                         #
# --------------------------------------------------------------------------- #
def main():
    ap = argparse.ArgumentParser(description="Prueba de realidad del SMS vía IOKit")
    ap.add_argument("--seconds", type=float, default=12.0,
                    help="duración de la lectura en vivo")
    ap.add_argument("--diag", action="store_true",
                    help="solo volcado del registro IOKit")
    ap.add_argument("--tryall", action="store_true",
                    help="solo diagnóstico funcional (permiso, wake, callbacks)")
    args = ap.parse_args()

    sys.stdout = Tee(ROOT / "sms_test_run.txt")
    print(f"=== test SMS (IOKit HID) — {time.strftime('%Y-%m-%d %H:%M:%S')} ===")
    print(f"[proc] uid={os.getuid()} euid={os.geteuid()} "
          f"python={sys.version.split()[0]} "
          f"macOS={platform.mac_ver()[0]} arch={platform.machine()}")
    if args.diag:
        run_diag()
        return
    if args.tryall:
        run_tryall()
        return

    t0 = time.time()
    try:
        acc = AccelStream(calibrate_seconds=4.0)
    except AccelUnavailable as e:
        print(f"[FAIL] AccelStream: {e}")
        print("[FAIL] lanzando diagnóstico tryall para ver qué vía funciona...")
        run_tryall()
        return
    print(f"[ok] stream abierto en {time.time() - t0:.1f}s: "
          f"report id=0x{acc._rid:02X} len={acc._rlen}B "
          f"ejes: offset={acc._offset} width={acc._width} "
          f"scale={acc._scale:.1f} crudos/g")
    print(f"[ok] calibración (reposo): mean={np.round(acc._cal_mean_g, 3)} g, "
          f"std={np.round(acc._cal_std_g, 4)} g, "
          f"|a|={np.linalg.norm(acc._cal_mean_g):.3f} g")
    for h in acc._raw_hex[:20]:
        print(f"[ok] report crudo: {h}")
    print("[test] deja el MacBook PLANO 3 s; luego INCLÍNALO 90° unos s; "
          "luego golpéalo suave / arrastra un objeto por la mesa")

    wins = []
    t_last = 0.0
    t_end = time.time() + args.seconds
    while time.time() < t_end:
        v = acc.next_window(timeout=1.0)
        if v is None:
            print("[test] (sin datos)")
            continue
        wins.append(v)
        now = time.time()
        if now - t_last >= 0.5:
            t_last = now
            m = v.mean(axis=0)
            print(f"t={now - t0:6.1f}s  x={m[0]:+.3f} y={m[1]:+.3f} z={m[2]:+.3f} g  "
                  f"|a|={np.linalg.norm(m):.3f}  pico={np.abs(v - m).max():.3f}")
    acc.close()

    elapsed = max(time.time() - t0, 1e-9)
    print(f"[fin] {acc._n_reports} reports en {elapsed:.1f}s "
          f"-> {acc._n_reports / elapsed:.1f} Hz de reports")
    if wins:
        A = np.stack(wins)
        means = A.mean(axis=1)
        k = max(1, min(6, len(means)))
        first = means[:k].mean(axis=0)
        print(f"[fin] media de los primeros {k / 2:.0f} s: "
              f"x={first[0]:+.3f} y={first[1]:+.3f} z={first[2]:+.3f} g "
              f"(|a|={np.linalg.norm(first):.3f}; plano -> un eje ≈ ±1 g)")
        swing = float(np.abs(means - means.mean(axis=0)).max())
        peak = float(np.abs(A - A.mean(axis=1, keepdims=True)).max())
        print(f"[fin] oscilación máx de la media={swing:.3f} g, "
              f"pico dinámico={peak:.3f} g")
        ok_flat = np.linalg.norm(first) > 0.8
        ok_move = swing > 0.2 or peak > 0.2
        print(f"[fin] ¿sensor REAL? {'SÍ' if ok_flat and ok_move else 'REVISA'} "
              f"(reposo ≈ 1 g: {ok_flat}; responde al movimiento: {ok_move})")


if __name__ == "__main__":
    main()
