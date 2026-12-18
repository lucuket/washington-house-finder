"""Build residential H3 coverage locally. No property addresses leave the runner."""
import argparse
import csv
import io
import json
import math
import zipfile
from collections import defaultdict
from datetime import date, datetime, timezone
from pathlib import Path

from datastore import BASE_DIR, PROPERTIES_FILE, atomic_write_text

OUTPUT = Path(BASE_DIR) / "data" / "coverage.json"
ISPMAP_ARCHIVE = Path(BASE_DIR) / "data" / "ispmap_top_deals.json"
FIBER_SOURCE = "https://roblevinson-cloud.github.io/Broadbandmap/wa_fiber_hex_map.html"
TECH = {"10": "DSL", "40": "Cable", "50": "Fiber", "61": "Satellite",
        "70": "Fixed Wireless", "71": "Fixed Wireless", "72": "Fixed Wireless"}


def _clean_speed(value):
    num = float(value)
    if not math.isfinite(num) or num <= 0:
        return None
    return int(num) if num.is_integer() else round(num, 2)


def _iter_csv_rows(paths):
    for path in paths:
        p = Path(path)
        if p.suffix.lower() == ".zip":
            with zipfile.ZipFile(p) as zf:
                csv_names = [name for name in zf.namelist() if name.lower().endswith(".csv")]
                for name in csv_names:
                    with zf.open(name) as raw:
                        text = io.TextIOWrapper(raw, encoding="utf-8-sig", newline="")
                        yield from csv.DictReader(text)
        else:
            with open(p, encoding="utf-8-sig", newline="") as source:
                yield from csv.DictReader(source)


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


def read_fcc_with_counts(rows, wanted):
    """Aggregate FCC fixed availability CSVs by H3 cell.

    Per (cell, brand_name, tech): keeps each unique location's best valid
    (down, up) pair, then stores the modal (most common) speed across
    locations (ties break conservatively toward lower speed). Also stores
    aggregate served/total location counts, the cell's exact any-fiber
    union count, and sparse [max_down, max_up] overrides where a cell's max
    differs from its modal speed. Never stores any location_id.
    """
    from collections import Counter

    loc_best = {}  # (hex, brand, tech) -> {loc_id: (down, up)}
    pair_max = {}  # (hex, brand, tech) -> (down, up)
    pair_fallback_counts = defaultdict(Counter)  # when location_id is absent
    cell_locs = defaultdict(set)  # hex -> set[location_id]
    cell_fiber_locs = defaultdict(set)  # hex -> set[location_id]
    skipped_speeds = 0
    matched_rows = 0
    for row in rows:
        key = row["h3_res8_id"]
        if key not in wanted or row["business_residential_code"] not in ("R", "X"):
            continue
        tech = TECH.get(row["technology"])
        if not tech:
            continue
        down = _clean_speed(row["max_advertised_download_speed"])
        up = _clean_speed(row["max_advertised_upload_speed"])
        if down is None or up is None:
            skipped_speeds += 1
            continue
        matched_rows += 1
        brand = (row["brand_name"] or "").strip()
        if not brand:
            continue
        speed = (down, up)
        pair_key = (key, brand, tech)
        prev_max = pair_max.get(pair_key)
        if prev_max is None or speed > prev_max:
            pair_max[pair_key] = speed
        loc_id = row.get("location_id")
        if loc_id:
            per_loc = loc_best.setdefault(pair_key, {})
            prev_loc = per_loc.get(loc_id)
            if prev_loc is None or speed > prev_loc:
                per_loc[loc_id] = speed
            cell_locs[key].add(loc_id)
            if tech == "Fiber":
                cell_fiber_locs[key].add(loc_id)
        else:
            pair_fallback_counts[pair_key][speed] += 1

    by_hex = defaultdict(list)
    for pair_key, max_speed in pair_max.items():
        hex_id, brand, tech = pair_key
        per_loc = loc_best.get(pair_key)
        if per_loc:
            counts = Counter(per_loc.values())
            served = len(per_loc)
        else:
            counts = pair_fallback_counts[pair_key]
            served = 0
        # Choose highest location count; tie-break conservatively to lower speed.
        modal_down, modal_up = min(counts.items(), key=lambda item: (-item[1], item[0]))[0]
        by_hex[hex_id].append((brand, tech, modal_down, modal_up, served, max_speed))

    fcc = {}
    fcc_locs = {}
    for hex_id in sorted(by_hex):
        entries = sorted(by_hex[hex_id], key=lambda item: (item[0], item[1], -item[2], -item[3]))
        fcc[hex_id] = [[item[0], item[1], item[2], item[3]] for item in entries]
        total = len(cell_locs[hex_id])
        if total > 0:
            served_list = [item[4] for item in entries]
            any_fiber = len(cell_fiber_locs[hex_id])
            max_overrides = {
                str(idx): [item[5][0], item[5][1]]
                for idx, item in enumerate(entries)
                if item[5] != (item[2], item[3])
            }
            meta = [total, served_list, any_fiber]
            if max_overrides:
                meta.append(max_overrides)
            fcc_locs[hex_id] = meta
    print(f"FCC rows matched: {matched_rows:,} | skipped invalid speeds: {skipped_speeds:,} | cells: {len(fcc):,}")
    return fcc, fcc_locs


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
    result = dict(fiber_date=vintage, fiber_source=FIBER_SOURCE, fiber=fiber_matches,
                  isp_date=archive["fcc_data_as_of"], isp=records, fcc_date=direct_date,
                  fcc={k: direct[k] for k in wanted if k in direct}, lookup=lookup)
    prior_locs = prior.get("fcc_locs")
    if prior_locs and not fcc:
        kept_locs = {k: prior_locs[k] for k in wanted if k in prior_locs and k in result["fcc"]}
        if kept_locs:
            result["fcc_locs"] = kept_locs
    return result


def refresh(html=None, csv_files=None, vintage=None):
    prior = load(OUTPUT) if OUTPUT.exists() else {}
    data = build(load(PROPERTIES_FILE), load(ISPMAP_ARCHIVE), prior,
                 fiber_cells(html) if html else None)
    if csv_files:
        day = date.fromisoformat(vintage)
        if day > _utc_today() or vintage < (prior.get("fcc_date") or ""):
            raise ValueError("Invalid FCC vintage")
        matches, counts = read_fcc_with_counts(_iter_csv_rows(csv_files), {v[0] for v in data["lookup"].values()})
        if not matches:
            raise ValueError("No residential matches in supplied files")
        data.update(fcc_date=vintage, fcc=matches)
        if counts:
            data["fcc_locs"] = counts
        else:
            data.pop("fcc_locs", None)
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
