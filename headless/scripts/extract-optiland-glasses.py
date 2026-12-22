#!/usr/bin/env python3
"""Extract Optiland glass dispersion formulas from the bundled wheel into
headless/native/optiland-glasses.json for zero-Python-boot sequential tracing."""
import csv
import io
import json
from pathlib import Path
import zipfile
import yaml

ROOT = Path(__file__).resolve().parents[1]
WHL = ROOT / "public" / "engine" / "optiland-0.6.2-py3-none-any.whl"
OUT = ROOT / "headless" / "native" / "optiland-glasses.json"

SUPPORTED = {"formula 1": 1, "formula 2": 2, "formula 3": 3, "formula 4": 4, "formula 5": 5}

def main():
    by_name = {}
    seen_file = {}
    with zipfile.ZipFile(WHL) as z:
        cat_text = z.read("optiland/database/catalog_nk.csv").decode("utf-8")
        all_rows = list(csv.DictReader(io.StringIO(cat_text)))

        # Replicate Optiland MaterialRegistry._apply_match_policy exact-match uniqueness:
        # For each (catalog_dir, lower_term), collect the set of distinct filenames where
        # lower_term equals category_name, name, or filename_no_ext (similarity_score == 0).
        exact_files_by_cat = {}
        for row in all_rows:
            fn = row["filename"]
            parts = fn.split("/")
            cat_dir = parts[-2].lower() if len(parts) >= 3 else ""
            for col in ("category_name", "name", "filename_no_ext"):
                val = str(row.get(col, "")).strip().lower()
                if val:
                    exact_files_by_cat.setdefault((cat_dir, val), set()).add(fn)

        for row in all_rows:
            if row["group"] != "glass":
                continue
            fn = row["filename"]
            parts = fn.split("/")
            catalog = parts[-2].lower() if len(parts) >= 3 else ""
            name_upper = row["filename_no_ext"].strip().upper()
            if not name_upper:
                continue
            # MatchPolicy.STRICT rejects any (name, catalog) with >1 exact-matching files
            # (e.g. SCHOTT SF11 vs N-SF11, BAF10 vs N-BAF10). Omit those so Python handles them.
            exact_files = exact_files_by_cat.get((catalog, name_upper.lower()), set())
            if len(exact_files) != 1 or fn not in exact_files:
                continue
            if fn not in seen_file:
                try:
                    doc = yaml.safe_load(z.read("optiland/database/data-nk/" + fn))
                    parsed = None
                    for entry in doc.get("DATA", []):
                        t = str(entry.get("type", "")).strip()
                        if t in SUPPORTED:
                            wrange = [float(v) for v in str(entry["wavelength_range"]).split()]
                            coeffs = [float(v) for v in str(entry["coefficients"]).split()]
                            parsed = {
                                "f": SUPPORTED[t],
                                "c": coeffs,
                                "r": [wrange[0], wrange[1]],
                            }
                            break
                    seen_file[fn] = parsed
                except Exception:
                    seen_file[fn] = None
            parsed = seen_file[fn]
            if parsed is None:
                continue
            # Preserve exact catalog_nk.csv order, deduplicating identical (name, catalog, range).
            min_w = float(row["min_wavelength"])
            max_w = float(row["max_wavelength"])
            lst = by_name.setdefault(name_upper, [])
            rec = {
                "cat": catalog,
                "min": min_w,
                "max": max_w,
                "f": parsed["f"],
                "c": parsed["c"],
            }
            if not any(x["cat"] == catalog and x["min"] == min_w and x["max"] == max_w for x in lst):
                lst.append(rec)

    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(by_name, separators=(",", ":")))
    print(f"Wrote {OUT} ({len(by_name)} unique glass names, {OUT.stat().st_size} bytes)")

if __name__ == "__main__":
    main()
