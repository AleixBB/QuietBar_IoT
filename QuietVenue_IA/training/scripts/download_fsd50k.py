#!/usr/bin/env python3
"""Fase 0 - Descarga de FSD50K desde Zenodo (record 4060432).

Descarga los archives del dev set (zip partido en 6 partes), eval set,
ground truth y metadata. Reanudable: salta archivos ya presentes con el
tamanio esperado. Requiere ~40 GB libres.
"""
import os
import sys
import shutil
import subprocess
import urllib.request
import urllib.error
from pathlib import Path

from tqdm import tqdm

RECORD = "4060432"
BASE = f"https://zenodo.org/records/{RECORD}/files"

FILES = [
    # dev audio: zip partido (z01..z05 + zip principal)
    "FSD50K.dev_audio.z01",
    "FSD50K.dev_audio.z02",
    "FSD50K.dev_audio.z03",
    "FSD50K.dev_audio.z04",
    "FSD50K.dev_audio.z05",
    "FSD50K.dev_audio.zip",
    # eval audio, ground truth, metadata
    "FSD50K.eval_audio.z01",
    "FSD50K.eval_audio.zip",
    "FSD50K.ground_truth.zip",
    "FSD50K.metadata.zip",
]

# Tamanios esperados (bytes) para verificar integridad de la descarga.
EXPECTED_SIZES = {
    "FSD50K.dev_audio.z01": 4294967295,
    "FSD50K.dev_audio.z02": 4294967295,
    "FSD50K.dev_audio.z03": 4294967295,
    "FSD50K.dev_audio.z04": 4294967295,
    "FSD50K.dev_audio.z05": 2608619571,
    "FSD50K.dev_audio.zip": 857877,
    "FSD50K.eval_audio.z01": 4294967295,
    "FSD50K.eval_audio.zip": 3114598836,
    "FSD50K.ground_truth.zip": 8656204,
    "FSD50K.metadata.zip": 33448737,
}

ROOT = Path(__file__).resolve().parent.parent
DL_DIR = ROOT / "data" / "raw" / "fsd50k"


def remote_size(url: str, fallback: int) -> int:
    """Sonda el tamanho real con Range: bytes=0-0 (Content-Range: bytes 0-0/TOTAL)."""
    try:
        req = urllib.request.Request(url, headers={
            "User-Agent": "Mozilla/5.0 (dataset-downloader)", "Range": "bytes=0-0"})
        with urllib.request.urlopen(req, timeout=30) as r:
            cr = r.headers.get("Content-Range")
            if cr and "/" in cr:
                return int(cr.split("/")[-1])
    except Exception:
        pass
    return fallback


def download(url: str, dest: Path, expected: int, retries: int = 8) -> None:
    """Descarga reanudable con barra de progreso y reintentos con backoff."""
    expected = remote_size(url, expected)
    if dest.exists() and dest.stat().st_size == expected:
        print(f"[skip] {dest.name} ya existe con tamanio correcto ({expected} B)")
        return
    # si existe un .part previo, se reanuda desde ahi
    tmp = dest.with_suffix(dest.suffix + ".part")
    if dest.exists() and not tmp.exists() and dest.stat().st_size < expected:
        # resto de una descarga interrumpida renombrado: volver a .part
        os.replace(dest, tmp)
        print(f"[resume] {dest.name} continua como .part")
    last_err = None
    for attempt in range(1, retries + 1):
        offset = tmp.stat().st_size if tmp.exists() else 0
        headers = {"User-Agent": "Mozilla/5.0 (dataset-downloader)"}
        if offset:
            headers["Range"] = f"bytes={offset}-"
        req = urllib.request.Request(url, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=120) as r, open(tmp, "ab") as f:
                hdr = r.headers.get("Content-Length")
                # tamanho real objetivo segun esta respuesta (offset + resto)
                total_expected = offset + int(hdr) if hdr else expected
                with tqdm(total=total_expected, initial=offset, unit="B", unit_scale=True,
                          desc=f"{dest.name} (intento {attempt})") as bar:
                    while True:
                        chunk = r.read(1 << 20)
                        if not chunk:
                            break
                        f.write(chunk)
                        bar.update(len(chunk))
            if tmp.stat().st_size == total_expected:
                os.replace(tmp, dest)
                print(f"[ok] {dest.name} ({total_expected} B)")
                return
            last_err = RuntimeError(
                f"{dest.name}: corte prematuro, {tmp.stat().st_size}/{total_expected} B")
        except urllib.error.HTTPError as e:
            if e.code == 416 and tmp.exists():
                # el servidor ya no tiene mas bytes: el .part esta completo
                os.replace(tmp, dest)
                print(f"[ok] {dest.name} ({dest.stat().st_size} B, via 416)")
                return
            last_err = e
        except Exception as e:
            last_err = e
        print(f"[retry {attempt}/{retries}] {dest.name}: {last_err}")
        import time
        time.sleep(min(30, 2 * attempt))
    raise RuntimeError(f"{dest.name}: fallo tras {retries} intentos: {last_err}")


def main() -> None:
    DL_DIR.mkdir(parents=True, exist_ok=True)
    free = shutil.disk_usage(DL_DIR).free
    need = 45e9
    print(f"Espacio libre en {DL_DIR}: {free/1e9:.1f} GB (requerido ~{need/1e9:.0f} GB)")
    if free < need:
        print("ERROR: no hay espacio suficiente (~45 GB requeridos).", file=sys.stderr)
        sys.exit(1)

    for name in FILES:
        url = f"{BASE}/{name}?download=1"
        download(url, DL_DIR / name, EXPECTED_SIZES[name])

    # Reunir el zip partido
    full_zip = DL_DIR / "FSD50K.dev_audio_full.zip"
    if not full_zip.exists():
        print("Reuniendo zip partido (concatenando z01..z05 + zip)...")
        parts = sorted(DL_DIR.glob("FSD50K.dev_audio.z0*")) + [DL_DIR / "FSD50K.dev_audio.zip"]
        with open(full_zip, "wb") as out:
            for p in tqdm(parts, desc="join"):
                with open(p, "rb") as f:
                    while True:
                        chunk = f.read(1 << 24)
                        if not chunk:
                            break
                        out.write(chunk)
    else:
        print("[skip] zip reunido ya existe")

    # Descomprimir todo
    for z, outdir in [
        (full_zip, DL_DIR / "dev_audio"),
        (DL_DIR / "FSD50K.eval_audio.zip", DL_DIR / "eval_audio"),
        (DL_DIR / "FSD50K.ground_truth.zip", DL_DIR / "ground_truth"),
        (DL_DIR / "FSD50K.metadata.zip", DL_DIR / "metadata"),
    ]:
        marker = outdir / ".done"
        if marker.exists():
            print(f"[skip] {outdir.name} ya descomprimido")
            continue
        outdir.mkdir(parents=True, exist_ok=True)
        print(f"Descomprimiendo {z.name} -> {outdir.name} ...")
        import zipfile
        with zipfile.ZipFile(z) as zf:
            for member in tqdm(zf.infolist(), desc=f"unzip {z.name}"):
                zf.extract(member, outdir)
        marker.touch()

    # Verificacion de integridad: conteo de clips
    dev = list((DL_DIR / "dev_audio").rglob("*.wav"))
    ev = list((DL_DIR / "eval_audio").rglob("*.wav"))
    print(f"Verificacion: {len(dev)} clips dev (esperado 40966), "
          f"{len(ev)} clips eval (esperado 10231)")
    if len(dev) != 40966 or len(ev) != 10231:
        print("ADVERTENCIA: el conteo no coincide con lo esperado.", file=sys.stderr)
    print("FASE 0 COMPLETA")


if __name__ == "__main__":
    main()
