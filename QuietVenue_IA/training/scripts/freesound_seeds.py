#!/usr/bin/env python3
"""Fase 2 - Semillas reales de arrastre desde Freesound (OPCIONAL).

Si existe FREESOUND_API_KEY, busca queries de arrastre de muebles, filtra por
licencia Creative Commons y descarga los N mejores resultados por query.
Sin API key: se salta la fase con un log informativo (sin error).
"""
import json
import os
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT_DIR = ROOT / "data" / "raw" / "freesound"
QUERIES = ["chair drag floor", "table scrape", "furniture drag", "squeaky chair"]
N_PER_QUERY = 100
THROTTLE_S = 1.0


def api_get(url: str, token: str, retries: int = 3) -> dict:
    for attempt in range(retries):
        req = urllib.request.Request(
            url, headers={"Authorization": f"Token {token}",
                          "User-Agent": "quiet-venue-m1/1.0"})
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                return json.loads(r.read().decode())
        except Exception as e:
            print(f"  reintento {attempt+1}/{retries} en {url[:80]}: {e}")
            time.sleep(2 * (attempt + 1))
    raise RuntimeError(f"Fallo permanente: {url}")


def main() -> None:
    token = os.environ.get("FREESOUND_API_KEY")
    if not token:
        print("[info] FREESOUND_API_KEY no definida: se salta la Fase 2 sin error. "
              "Las semillas de arrastre quedan cubiertas por FSD50K + vibracion sintetica.")
        return

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    manifest = []
    for q in QUERIES:
        print(f"Buscando: {q!r}")
        url = ("https://freesound.org/apiv2/search/text/?query="
               + urllib.parse.quote(q)
               + f"&filter=license:%22Creative+Commons+0%22+OR+license:%22Attribution%22"
               + f"&fields=id,name,license,previews&page_size={N_PER_QUERY}")
        data = api_get(url, token)
        results = data.get("results", [])[:N_PER_QUERY]
        for r in results:
            prev = (r.get("previews") or {}).get("preview-hq-mp3")
            if not prev:
                continue
            dest = OUT_DIR / f"{r['id']}.mp3"
            if not dest.exists():
                try:
                    req = urllib.request.Request(prev, headers={"User-Agent": "quiet-venue-m1/1.0"})
                    with urllib.request.urlopen(req, timeout=30) as resp, open(dest, "wb") as f:
                        f.write(resp.read())
                    time.sleep(THROTTLE_S)
                except Exception as e:
                    print(f"  descarga fallida {r['id']}: {e}")
                    continue
            manifest.append({"id": r["id"], "query": q, "license": r.get("license"),
                             "file": str(dest), "clase": "arrastre"})
        print(f"  {len(results)} resultados, descargados acumulados: {len(manifest)}")

    with open(OUT_DIR / "seeds.json", "w") as f:
        json.dump(manifest, f, indent=2)
    print(f"FASE 2 COMPLETA: {len(manifest)} semillas en {OUT_DIR}")


if __name__ == "__main__":
    main()
