"""Build residential H3 coverage locally. No property addresses leave the runner."""
import argparse
import csv
import io
import json
import math
import struct
import zipfile
from collections import Counter, defaultdict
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


def _point_in_rings(px, py, rings):
    inside = False
    for ring in rings:
        n = len(ring)
        if n < 3:
            continue
        x1, y1 = ring[-1]
        for x2, y2 in ring:
            if (y1 > py) != (y2 > py):
                if px < (x2 - x1) * (py - y1) / (y2 - y1) + x1:
                    inside = not inside
            x1, y1 = x2, y2
    return inside


def match_census_blocks(lookup, tabblock_zip):
    """Offline point-in-polygon match of lookup coords to 2020 Census Block GEOID20.

    Uses only stdlib struct/zipfile against public-domain TIGER/Line shapefiles.
    No property coordinates or addresses leave the machine.
    """
    grid = defaultdict(list)
    targets = {}
    for pid, (_, _, _, _, lat, lng) in lookup.items():
        if lat is None or lng is None:
            continue
        targets[pid] = (lng, lat)
        grid[(math.floor(lng * 100), math.floor(lat * 100))].append(pid)

    matched = {}
    with zipfile.ZipFile(tabblock_zip) as zf:
        shp_name = next(n for n in zf.namelist() if n.lower().endswith(".shp"))
        dbf_name = next(n for n in zf.namelist() if n.lower().endswith(".dbf"))
        with zf.open(dbf_name) as df:
            dbf_bytes = io.BytesIO(df.read())
        header = dbf_bytes.read(32)
        _, header_len, record_len = struct.unpack("<4xIHH20x", header)
        offset = 1
        geoid_offset = geoid_len = None
        while True:
            desc = dbf_bytes.read(32)
            if not desc or desc[0] == 0x0D:
                break
            name = desc[:11].split(b"\x00", 1)[0].decode("ascii", "ignore")
            flen = desc[16]
            if name == "GEOID20":
                geoid_offset, geoid_len = offset, flen
            offset += flen
        if geoid_offset is None:
            raise ValueError("GEOID20 field not found in DBF")
        dbf_bytes.seek(header_len)
        rec_buf = dbf_bytes.read()

        with zf.open(shp_name) as sf:
            sf.read(100)
            while True:
                rh = sf.read(8)
                if len(rh) < 8:
                    break
                rec_num, content_words = struct.unpack(">II", rh)
                rec_bytes = sf.read(content_words * 2)
                if struct.unpack_from("<i", rec_bytes, 0)[0] != 5:
                    continue
                xmin, ymin, xmax, ymax = struct.unpack_from("<4d", rec_bytes, 4)
                cands = []
                for gx in range(math.floor(xmin * 100), math.floor(xmax * 100) + 1):
                    for gy in range(math.floor(ymin * 100), math.floor(ymax * 100) + 1):
                        bucket = grid.get((gx, gy))
                        if not bucket:
                            continue
                        for pid in bucket:
                            if pid not in matched:
                                px, py = targets[pid]
                                if xmin <= px <= xmax and ymin <= py <= ymax:
                                    cands.append((pid, px, py))
                if not cands:
                    continue
                num_parts, num_points = struct.unpack_from("<ii", rec_bytes, 36)
                parts = struct.unpack_from(f"<{num_parts}i", rec_bytes, 44)
                coords = struct.unpack_from(f"<{num_points * 2}d", rec_bytes, 44 + 4 * num_parts)
                rings = [
                    [(coords[j * 2], coords[j * 2 + 1]) for j in range(parts[i], parts[i + 1] if i + 1 < num_parts else num_points)]
                    for i in range(num_parts)
                ]
                for pid, px, py in cands:
                    if _point_in_rings(px, py, rings):
                        base = (rec_num - 1) * record_len + geoid_offset
                        matched[pid] = rec_buf[base:base + geoid_len].decode("ascii", "ignore").strip()
    return matched


def read_fcc_with_counts(rows, wanted, key_field="h3_res8_id"):
    """Aggregate FCC fixed availability CSVs by geographic key (H3 cell or block).

    Per (key, brand_name, tech): keeps each unique location's best valid
    (down, up) pair, then stores the modal (most common) speed across
    locations (ties break conservatively toward lower speed). Also stores
    aggregate served/total location counts, the cell's exact any-fiber
    union count, and sparse [max_down, max_up] overrides where a cell's max
    differs from its modal speed. Never stores any location_id.
    """
    loc_best = {}  # (key, brand, tech) -> {loc_id: (down, up)}
    pair_max = {}  # (key, brand, tech) -> (down, up)
    pair_fallback_counts = defaultdict(Counter)  # when location_id is absent
    cell_locs = defaultdict(set)  # key -> set[location_id]
    cell_fiber_locs = defaultdict(set)  # key -> set[location_id]
    skipped_speeds = 0
    matched_rows = 0
    for row in rows:
        key = row[key_field]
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
    print(f"FCC rows matched ({key_field}): {matched_rows:,} | skipped invalid speeds: {skipped_speeds:,} | cells: {len(fcc):,}")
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
    # Preserve optional Census-block precision layer for unchanged listing identities.
    prior_block_lookup = prior.get("block_lookup")
    if prior_block_lookup and not fcc:
        prior_lookup = prior.get("lookup", {})
        kept_block_lookup = {
            pid: blk for pid, blk in prior_block_lookup.items()
            if pid in lookup and prior_lookup.get(pid) == lookup[pid]
        }
        if kept_block_lookup:
            kept_blocks = set(kept_block_lookup.values())
            prior_bfcc = prior.get("block_fcc", {})
            prior_blocs = prior.get("block_fcc_locs", {})
            result["block_lookup"] = kept_block_lookup
            result["block_fcc"] = {b: prior_bfcc[b] for b in sorted(kept_blocks) if b in prior_bfcc}
            if prior_blocs:
                result["block_fcc_locs"] = {b: prior_blocs[b] for b in sorted(kept_blocks) if b in prior_blocs and b in result["block_fcc"]}
    return result


def apply_fcc_layers(data: dict, csv_files, *, vintage: str, tabblock_zip=None) -> dict:
    """Replace the direct FCC layer (and optional Census-block layer) on ``data``.

    Clears any prior Census-block layer before writing so an import without
    ``tabblock_zip`` can never leave older block speeds labeled under the new
    FCC vintage.
    """
    hex_wanted = {v[0] for v in data["lookup"].values()}
    matches, counts = read_fcc_with_counts(_iter_csv_rows(csv_files), hex_wanted)
    if not matches:
        raise ValueError("No residential matches in supplied files")
    data.update(fcc_date=vintage, fcc=matches)
    if counts:
        data["fcc_locs"] = counts
    else:
        data.pop("fcc_locs", None)
    # Never retain prior block-level coverage from an earlier vintage.
    for key in ("block_lookup", "block_fcc", "block_fcc_locs"):
        data.pop(key, None)
    if tabblock_zip:
        block_map = match_census_blocks(data["lookup"], tabblock_zip)
        block_wanted = set(block_map.values())
        b_matches, b_counts = read_fcc_with_counts(_iter_csv_rows(csv_files), block_wanted, key_field="block_geoid")
        # Keep Census block only where strictly smaller (or equal) than the listing's H3 hex.
        kept_block_map = {
            pid: blk for pid, blk in block_map.items()
            if blk in b_matches and blk in b_counts
            and b_counts[blk][0] <= counts.get(data["lookup"][pid][0], [float("inf")])[0]
        }
        kept_blocks = sorted(set(kept_block_map.values()))
        data["block_lookup"] = kept_block_map
        data["block_fcc"] = {b: b_matches[b] for b in kept_blocks}
        data["block_fcc_locs"] = {b: b_counts[b] for b in kept_blocks}
        print(f"Census blocks kept (tighter than H3): {len(kept_blocks):,} covering {len(kept_block_map):,}/{len(block_map):,} listings")
    return data


def refresh(html=None, csv_files=None, vintage=None, tabblock_zip=None):
    prior = load(OUTPUT) if OUTPUT.exists() else {}
    data = build(load(PROPERTIES_FILE), load(ISPMAP_ARCHIVE), prior,
                 fiber_cells(html) if html else None)
    if csv_files:
        day = date.fromisoformat(vintage)
        if day > _utc_today() or vintage < (prior.get("fcc_date") or ""):
            raise ValueError("Invalid FCC vintage")
        apply_fcc_layers(data, csv_files, vintage=vintage, tabblock_zip=tabblock_zip)
    keys = set(data["fiber"]) | set(data["isp"]) | set(data["fcc"])
    print("Location matches", len(data["lookup"]), "with providers",
          sum(v[0] in keys for v in data["lookup"].values()))
    atomic_write_text(str(OUTPUT), json.dumps(data, separators=(",", ":"), ensure_ascii=False) + "\n")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--fiber-map", type=Path)
    parser.add_argument("--fcc-csv", nargs="+")
    parser.add_argument("--as-of")
    parser.add_argument("--tabblock-zip", type=Path)
    args = parser.parse_args()
    refresh(args.fiber_map.read_text(encoding="utf-8") if args.fiber_map else None,
            args.fcc_csv, args.as_of, args.tabblock_zip)
