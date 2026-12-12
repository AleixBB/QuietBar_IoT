#!/usr/bin/env python3
"""Fase 1 - Filtrado por licencia y mapeo de clases multi-etiqueta -> manifest.csv.

Politica anti-conflicto (por prioridad):
  1. clase arrastre -> arrastre (salvo que tambien tenga etiqueta de vehiculo: derrape de coche -> descartar)
  2. voces Y musica a la vez -> descartar
  3. una sola categoria -> esa clase
  4. sin ningun match -> pool "unknown" (OOD)

Uso: python scripts/build_manifest.py [--include-nc]
Imprime la tabla de mapeo aplicada para revision manual.
"""
import argparse
import json
import re
import sys
from collections import Counter
from pathlib import Path

import pandas as pd

ROOT = Path(__file__).resolve().parent.parent
RAW = ROOT / "data" / "raw" / "fsd50k"
OUT = ROOT / "data" / "manifest.csv"

# Regex por clase sobre los nombres de clase del vocabulary de FSD50K.
CLASS_PATTERNS = {
    "voces": r"speech|conversation|chatter|human_voice|laugh|giggle|shout|yell|sigh",
    "musica": r"music|singing|choir|guitar|piano|drum|violin|orchestra|accordion|"
              r"bass|synthesizer|trumpet|saxophone|flute|harp|cello|banjo|ukulele|"
              r"bell|percussion|melody|rap\b|humming|whistle|organ|keyboard|"
              r"electronic_music|musical_instrument|ocarina|maracas|tambourine|xylophone|"
              r"human_singing|vocal_music|choir_singing",
    "trafico": r"engine|car_|vehicle|traffic|truck|bus|train|horn|motorcycle|tire|"
               r"aircraft|helicopter|boat|ship|subway|metro|brake",
    "fondo": r"wind|rain|thunder|silence|ambience|ambiance|room_tone|drizzle|storm|"
             r"air_conditioning|fan|night_ambience|light_rain|breeze",
    "arrastre": r"^Skidding$|^Squeak$|^Drawer_open_or_close$",
}
# Exclusiones explicitas (no mapear aunque encajen en otra regex)
EXCLUDE_EXPLICIT = {"Scratching_(performance_technique)"}
VEHICLE_HINT = re.compile(CLASS_PATTERNS["trafico"])


def load_vocabulary() -> list[str]:
    gt = RAW / "ground_truth"
    vocab_file = gt / "vocabulary.csv"
    if not vocab_file.exists():
        # buscar en subcarpetas
        cands = list(gt.rglob("vocabulary.csv"))
        if not cands:
            raise FileNotFoundError("vocabulary.csv no encontrado en ground_truth")
        vocab_file = cands[0]
    df = pd.read_csv(vocab_file, header=None)
    # formato FSD50K: indice, nombre de clase, mid (sin cabecera)
    return df[1].astype(str).tolist()


def load_labels(csv_path: Path) -> dict[str, list[str]]:
    df = pd.read_csv(csv_path, dtype=str)
    out = {}
    for _, row in df.iterrows():
        fname = row["fname"]
        labels = [x.strip() for x in re.split(r"[;,]", row["labels"]) if x.strip()]
        out[fname] = labels
    return out


def load_licenses() -> dict[str, str]:
    """Devuelve fname -> licencia normalizada (CC0 / CC-BY / CC-BY-NC / unknown)."""
    meta_dir = RAW / "metadata"
    lic = {}
    for jf in meta_dir.rglob("*_clips_info_FSD50K.json"):
        with open(jf, encoding="utf-8") as f:
            data = json.load(f)
        items = data.values() if isinstance(data, dict) else data
        for fid, item in (data.items() if isinstance(data, dict) else []):
            raw = (item.get("license") or "").lower()
            if "publicdomain" in raw or "/zero/" in raw:
                norm = "CC0"
            elif "by-nc" in raw or "noncommercial" in raw:
                norm = "CC-BY-NC"
            elif "/by/" in raw or "attribution" in raw:
                norm = "CC-BY"
            else:
                norm = "unknown"
            lic[f"{fid}.wav"] = norm
    return lic


def classify(labels: list[str]) -> tuple[str, str]:
    """Devuelve (clase, motivo). clase puede ser 'descartado' o 'unknown'."""
    labels = [l for l in labels if l not in EXCLUDE_EXPLICIT]
    # blindaje: canto de pájaros no es musica (p.ej. Bird_..._bird_song)
    if any("bird" in l.lower() for l in labels):
        labels = [l for l in labels
                  if not re.search(CLASS_PATTERNS["musica"], l, re.IGNORECASE)]
    hits = {c: [l for l in labels if re.search(p, l, re.IGNORECASE)]
            for c, p in CLASS_PATTERNS.items()}
    cats = {c for c, ls in hits.items() if ls}

    if "arrastre" in cats:
        # si tambien hay vehiculo -> derrape de coche: descartar de arrastre
        if "trafico" in cats or any(VEHICLE_HINT.search(l) for l in labels):
            return "descartado", "arrastre+vehiculo (derrape de coche)"
        return "arrastre", f"arrastre: {hits['arrastre']}"
    if "voces" in cats and "musica" in cats:
        return "descartado", "voces+musica (contaminaria confusion critica)"
    event_cats = cats - {"fondo"}
    if len(event_cats) == 1:
        c = event_cats.pop()
        return c, f"evento puro (+fondo ambiente si acaso): {hits[c]}"
    if len(event_cats) > 1:
        return "descartado", f"multi-evento {sorted(cats)} (contaminado)"
    if cats == {"fondo"}:
        return "fondo", f"fondo puro: {hits['fondo']}"
    return "unknown", "sin match -> pool OOD"


def load_agreement() -> dict[str, float]:
    """Acuerdo entre anotadores por clip (fraccion de votos positivos sobre todos
    los mids del clip), desde pp_pnp_ratings_FSD50K.json. Devuelve fname->score."""
    import json as _json
    p = RAW / "metadata" / "FSD50K.metadata" / "pp_pnp_ratings_FSD50K.json"
    if not p.exists():
        p = next(RAW.rglob("pp_pnp_ratings_FSD50K.json"), None)
    if p is None:
        return {}
    with open(p, encoding="utf-8") as f:
        data = _json.load(f)
    out = {}
    for fid, mids in data.items():
        votes = [v for ratings in mids.values() for v in ratings]
        if votes:
            out[f"{fid}.wav"] = float(sum(1 for v in votes if v > 0) / len(votes))
    return out


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--include-nc", action="store_true",
                    help="incluir licencias NonCommercial (modo academico)")
    args = ap.parse_args()

    vocab = load_vocabulary()
    print(f"Vocabulary: {len(vocab)} clases de FSD50K cargadas")

    licenses = load_licenses()
    agreement = load_agreement()
    ok_lic = {"CC0", "CC-BY"}
    if args.include_nc:
        ok_lic |= {"CC-BY-NC"}

    rows = []
    mapping_counter = Counter()
    hist = Counter()
    for split_name, csv_rel in [("dev", "ground_truth/FSD50K.ground_truth/dev.csv"),
                                ("eval", "ground_truth/FSD50K.ground_truth/eval.csv")]:
        labels_map = load_labels(RAW / csv_rel)
        for fname, labels in sorted(labels_map.items()):
            wav_name = fname if fname.endswith(".wav") else fname + ".wav"
            lic = licenses.get(wav_name, "unknown")
            if lic not in ok_lic:
                continue
            clase, motivo = classify(labels)
            wav = (RAW / f"{split_name}_audio" / f"FSD50K.{split_name}_audio" / wav_name)
            rows.append({
                "clip_id": wav_name,
                "wav_path": str(wav),
                "clase": clase,
                "licencia": lic,
                "split_propuesto": split_name,
                "motivo": motivo,
                "agreement": agreement.get(wav_name, 1.0),
            })
            mapping_counter[motivo.split(":")[0]] += 1
            hist[clase] += 1

    df = pd.DataFrame(rows)
    OUT.parent.mkdir(parents=True, exist_ok=True)
    df[df["clase"] != "descartado"].to_csv(OUT, index=False)

    print("\n===== TABLA DE MAPEO (revision manual) =====")
    print(df["motivo"].value_counts().to_string())
    print("\n===== HISTOGRAMA POR CLASE =====")
    for c, n in hist.most_common():
        print(f"  {c:12s} {n:6d} clips")
    print(f"\nTotal clips en manifest: {len(df)} -> {OUT}")


if __name__ == "__main__":
    main()
