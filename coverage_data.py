"""Build residential H3 coverage locally. No property addresses leave the runner."""
import argparse
import csv
import json
import math
from collections import defaultdict
from datetime import date, datetime, timezone
from pathlib import Path

from datastore import BASE_DIR, PROPERTIES_FILE, atomic_write_text

OUTPUT = Path(BASE_DIR) / "data" / "coverage.json"
ISPMAP_ARCHIVE = Path(BASE_DIR) / "data" / "ispmap_top_deals.json"
FIBER_SOURCE = "https://roblevinson-cloud.github.io/Broadbandmap/wa_fiber_hex_map.html"
TECH = {"10": "DSL", "40": "Cable", "50": "Fiber", "70": "Fixed Wireless",
        "71": "Fixed Wireless", "72": "Fixed Wireless"}


def load(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def _utc_today() -> date:
    return datetime.now(timezone.utc).date()


def fiber_cells(html):
    import h3
    # Only consume the published aggregate FCC facts. Never execute remote JS.
    row = next((line for line in html.splitlines() if line.startswith("const D = ")), None)
    if row is None:
        raise ValueError("Missing fiber dataset marker in HTML")
    data = json.loads(row.removeprefix("const D = ").strip().rstrip(";"))
    if data["state"] != "WA" or data["res"] != 8:
        raise ValueError("Unexpected state or resolution")
    vintage = date.fromisoformat(data["period"])
    if vintage > _utc_today():
        raise ValueError("Future FCC vintage")
    names = {p["i"]: p["name"] for p in data["providers"]}
    cells = {}
    total = 0
    for lon, lat, _, counts in data["hexes"]:
        key = h3.latlng_to_cell(lat, lon, 8)
        y, x = h3.cell_to_latlng(key)
        if key in cells or max(abs(y-lat), abs(x-lon)) > 0.00001:
            raise ValueError("Duplicated or invalid H3 center")
        providers = set()
        for combo, n in counts:
            if not isinstance(n, int) or n <= 0:
                raise ValueError("Invalid location count")
            total += n
            providers.update(names[i] for i in data["combos"][combo])
        if not providers or not all(isinstance(name, str) and 0 < len(name) <= 120 for name in providers):
            raise ValueError("Invalid provider record")
        cells[key] = sorted(providers)
    if total != data["homes_passed"] or len(cells) < 15000:
        raise ValueError("Incomplete Washington fiber data")
    return str(vintage), cells


def read_fcc(rows, wanted):
    """Optional FCC fixed availability CSV. Retain pairs, never individual location IDs."""
    pairs = defaultdict(set)
    for row in rows:
        key = row["h3_res8_id"]
        tech = TECH.get(row["technology"])
        if key not in wanted or not tech or row["business_residential_code"] not in ("R", "X"):
            continue
        down, up = (float(row["max_advertised_" + d + "_speed"]) for d in ("download", "upload"))
        if not all(math.isfinite(x) and x > 0 for x in (down, up)):
            raise ValueError("Invalid FCC speed")
        pairs[key].add((row["brand_name"], tech, down, up))
    return {key: sorted(values) for key, values in pairs.items()}


def build(homes, archive, prior, fiber=None, fcc=None):
    import h3
    old = archive["listings"]
    archived_cells = {}
    for r in old.values():
        if r.get("location_method"):
            continue
        if h3.latlng_to_cell(r["latitude"], r["longitude"], 8) != r["hex"]:
            raise ValueError("ISPMap coordinate mismatch")
        archived_cells[r["hex"]] = r["providers"]
    lookup = {}
    for p in homes:
        identity = [p[k] for k in ("address", "city", "zip", "latitude", "longitude")]
        if p["latitude"] and p["longitude"]:
            key = h3.latlng_to_cell(p["latitude"], p["longitude"], 8)
        else:
            r = old.get(p["id"])
            if not r or not r.get("location_method") or identity != [
                    r[k] for k in ("address", "city", "zip", "latitude", "longitude")]:
                continue
            key = r["hex"]
            archived_cells.setdefault(key, r["providers"])
        lookup[p["id"]] = [key, *identity]
    wanted = sorted({v[0] for v in lookup.values()})
    if fiber is None and ("fiber_date" not in prior or "fiber" not in prior):
        raise ValueError("Missing prior fiber baseline; supply fiber_map HTML")
    vintage, footprint = fiber or (prior["fiber_date"], prior["fiber"])
    if vintage < prior.get("fiber_date", ""):
        raise ValueError("Fiber vintage regression")
    fiber_matches = {k: footprint[k] for k in wanted if k in footprint}
    if len(fiber_matches) < len(prior.get("fiber", {})) * 0.75:
        raise ValueError("Unexpected loss of fiber coverage")
    records = {k: [[p["name"], p["technology"], p["download_mbps"], p["upload_mbps"]]
                   for p in archived_cells[k]] for k in wanted if k in archived_cells}
    direct_date, direct = fcc or (prior.get("fcc_date"), prior.get("fcc", {}))
    return dict(fiber_date=vintage, fiber_source=FIBER_SOURCE, fiber=fiber_matches,
                isp_date=archive["fcc_data_as_of"], isp=records, fcc_date=direct_date,
                fcc={k: direct[k] for k in wanted if k in direct}, lookup=lookup)


def refresh(html=None, csv_files=None, vintage=None):
    prior = load(OUTPUT) if OUTPUT.exists() else {}
    data = build(load(PROPERTIES_FILE), load(ISPMAP_ARCHIVE), prior,
                 fiber_cells(html) if html else None)
    if csv_files:
        day = date.fromisoformat(vintage)
        if day > _utc_today() or vintage < (prior.get("fcc_date") or ""):
            raise ValueError("Invalid FCC vintage")
        def rows():
            for path in csv_files:
                with open(path, encoding="utf-8-sig", newline="") as source:
                    yield from csv.DictReader(source)
        matches = read_fcc(rows(), {v[0] for v in data["lookup"].values()})
        if not matches:
            raise ValueError("No residential matches in supplied files")
        data.update(fcc_date=vintage, fcc=matches)
    keys = set(data["fiber"]) | set(data["isp"]) | set(data["fcc"])
    print("Location matches", len(data["lookup"]), "with providers",
          sum(v[0] in keys for v in data["lookup"].values()))
    atomic_write_text(str(OUTPUT), json.dumps(data, separators=(",", ":"), ensure_ascii=False) + "\n")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--fiber-map", type=Path)
    parser.add_argument("--fcc-csv", nargs="+")
    parser.add_argument("--as-of")
    args = parser.parse_args()
    refresh(args.fiber_map.read_text(encoding="utf-8") if args.fiber_map else None,
            args.fcc_csv, args.as_of)
