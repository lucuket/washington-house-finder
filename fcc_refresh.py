"""Automated, rate-limited FCC BDC fixed-broadband refresh for Washington State.

Uses only Python stdlib + coverage_data.py. Reads FCC credentials solely from
FCC_USERNAME and FCC_API_TOKEN environment variables (never printed or saved).
Never stores any FCC location_id or FRN in published output.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import re
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import date, datetime, timezone
from pathlib import Path

from coverage_data import (
    OUTPUT,
    PROPERTIES_FILE,
    TECH,
    _iter_csv_rows,
    build,
    load,
    match_census_blocks,
    read_fcc_with_counts,
)
from datastore import BASE_DIR, atomic_write_text
from coverage_data import ISPMAP_ARCHIVE

FCC_API_BASE = "https://broadbandmap.fcc.gov/api/public/map"
FCC_ALLOWED_HOST = "broadbandmap.fcc.gov"
USER_AGENT = "washington-house-finder-auto-refresh/1.0"
MIN_INTERVAL_SECONDS = 8.0
CORE_TECH_CODES = {"10", "40", "50"}
BLOCK_ZIP_URL = "https://www2.census.gov/geo/tiger/TIGER2020/TABBLOCK20/tl_2020_53_tabblock20.zip"
BLOCK_ZIP_SHA256 = "0ccdbb2b58d4cdc083097411d791ba7a61e599f0937073187617f7e4c61689"
INDEX_FILE = Path(BASE_DIR) / "index.html"
MIN_BLOCK_SHARE_BEFORE_DRIFT = 0.80
MAX_MISSING_HEXES_BEFORE_DRIFT = 15
MIN_FCC_COVERAGE_RATIO = 0.85
MIN_BLOCK_COVERAGE_RATIO = 0.75
MAX_COVERAGE_BYTES = 5 * 1024 * 1024


class RefreshError(RuntimeError):
    """Raised when an FCC refresh check or validation guard fails."""


def _is_fcc_origin(url: urllib.parse.SplitResult) -> bool:
    return url.scheme == "https" and url.netloc.lower() in (FCC_ALLOWED_HOST, f"{FCC_ALLOWED_HOST}:443")


class _StripAuthOnCrossHostRedirect(urllib.request.HTTPRedirectHandler):
    """Allow HTTPS downloads, keeping credentials only on the FCC origin."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        target = urllib.parse.urlsplit(newurl)
        if target.scheme != "https":
            raise RefreshError("FCC download redirects must use HTTPS.")
        redirected = super().redirect_request(req, fp, code, msg, headers, newurl)
        if redirected is not None and not _is_fcc_origin(target):
            redirected.remove_header("Username")
            redirected.remove_header("Hash_value")
        return redirected


class FccClient:
    def __init__(self, username: str, token: str, min_interval: float = MIN_INTERVAL_SECONDS):
        self.username = username.strip()
        self.token = token.strip()
        if not self.username or not self.token:
            raise RefreshError("FCC_USERNAME and FCC_API_TOKEN must be non-empty.")
        # http.client can include an invalid header value in its exception text.
        if not all(value.isascii() and value.isprintable() for value in (self.username, self.token)):
            raise RefreshError("FCC_USERNAME and FCC_API_TOKEN must contain only printable ASCII characters.")
        self.min_interval = min_interval
        self._last_request_at = 0.0
        self._opener = urllib.request.build_opener(_StripAuthOnCrossHostRedirect())

    def _headers(self, accept: str = "*/*") -> dict[str, str]:
        return {
            "username": self.username,
            "hash_value": self.token,
            "User-Agent": USER_AGENT,
            "Accept": accept,
        }

    def _pace(self) -> None:
        elapsed = time.monotonic() - self._last_request_at
        if self._last_request_at and elapsed < self.min_interval:
            time.sleep(self.min_interval - elapsed)

    def _open(self, url: str, timeout: int, accept: str = "*/*"):
        parsed = urllib.parse.urlsplit(url)
        if not _is_fcc_origin(parsed):
            raise RefreshError("Refusing request outside the FCC HTTPS origin.")
        self._pace()
        req = urllib.request.Request(url, headers=self._headers(accept))
        try:
            resp = self._opener.open(req, timeout=timeout)
            self._last_request_at = time.monotonic()
            return resp
        except urllib.error.HTTPError as exc:
            self._last_request_at = time.monotonic()
            if exc.code in (401, 403):
                raise RefreshError(
                    f"FCC API returned HTTP {exc.code}: verify FCC_USERNAME / FCC_API_TOKEN secrets (token may be expired or rotated)."
                ) from exc
            if exc.code == 429:
                raise RefreshError("FCC API returned HTTP 429 (rate limited); stopping without retry.") from exc
            raise RefreshError(f"FCC API returned HTTP {exc.code} for {parsed.path}.") from exc

    def latest_availability_date(self) -> str:
        with self._open(f"{FCC_API_BASE}/listAsOfDates", timeout=30, accept="application/json") as resp:
            payload = json.loads(resp.read().decode("utf-8"))
        rows = payload.get("data", payload) if isinstance(payload, dict) else payload
        dates = sorted(
            {r["as_of_date"] for r in rows if isinstance(r, dict) and r.get("data_type") == "availability" and r.get("as_of_date")},
            reverse=True,
        )
        if not dates:
            raise RefreshError("FCC listAsOfDates returned no availability dates.")
        date.fromisoformat(dates[0])
        return dates[0]

    def select_wa_fixed_files(self, as_of_date: str) -> list[dict]:
        with self._open(
            f"{FCC_API_BASE}/downloads/listAvailabilityData/{as_of_date}",
            timeout=60,
            accept="application/json",
        ) as resp:
            payload = json.loads(resp.read().decode("utf-8"))
        items = payload.get("data", []) if isinstance(payload, dict) else payload
        return select_wa_fixed_manifest(items)

    def download_file(self, file_id: str, dest: Path, timeout: int = 180) -> Path:
        url = f"{FCC_API_BASE}/downloads/downloadFile/availability/{file_id}"
        with self._open(url, timeout=timeout) as resp:
            tmp = dest.with_suffix(dest.suffix + ".part")
            with open(tmp, "wb") as out:
                while True:
                    chunk = resp.read(1024 * 1024)
                    if not chunk:
                        break
                    out.write(chunk)
            tmp.replace(dest)
        return dest


def select_wa_fixed_manifest(items: list[dict]) -> list[dict]:
    """Select one WA state-level CSV ZIP per supported fixed-broadband tech code."""
    chosen: dict[str, dict] = {}
    for item in items:
        if not isinstance(item, dict):
            continue
        if str(item.get("state_fips", "")) != "53" or item.get("category") != "State":
            continue
        if item.get("file_type") != "csv" or item.get("subcategory") != "Location Coverage":
            continue
        code = str(item.get("technology_code", ""))
        if code not in TECH:
            continue
        if code not in chosen:
            chosen[code] = item
    missing = sorted(CORE_TECH_CODES - set(chosen))
    if missing:
        raise RefreshError(f"FCC manifest missing required WA technology codes: {missing}")
    return [chosen[code] for code in sorted(chosen)]


def compute_drift(prior: dict, homes: list[dict]) -> tuple[bool, str]:
    """Return whether same-vintage coverage has drifted due to listing churn."""
    lookup = prior.get("lookup", {})
    geolocated_ids = [
        p["id"] for p in homes
        if p.get("latitude") is not None and p.get("longitude") is not None
    ]
    if not geolocated_ids:
        return False, "no geolocated listings"
    prior_fcc = prior.get("fcc", {})
    active_hexes = {lookup[pid][0] for pid in geolocated_ids if pid in lookup}
    missing_hexes = len([h for h in active_hexes if h not in prior_fcc])
    if missing_hexes >= MAX_MISSING_HEXES_BEFORE_DRIFT:
        return True, f"{missing_hexes} active H3 hexes missing FCC data"
    block_lookup = prior.get("block_lookup", {})
    prior_home_ids = set(lookup)
    still_matched = sum(
        1 for p in homes
        if p.get("latitude") is not None
        and p.get("longitude") is not None
        and p["id"] in block_lookup
        and p["id"] in prior_home_ids
        and lookup[p["id"]][1:] == [p[k] for k in ("address", "city", "zip", "latitude", "longitude")]
    )
    share = still_matched / len(geolocated_ids)
    if share < MIN_BLOCK_SHARE_BEFORE_DRIFT:
        return True, f"Census-block share dropped to {share:.1%} ({still_matched}/{len(geolocated_ids)})"
    return False, f"block share {share:.1%}, missing hexes {missing_hexes}"


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def ensure_tabblock_zip(dest: Path, expected_sha256: str = BLOCK_ZIP_SHA256) -> Path:
    if dest.exists() and sha256_file(dest) == expected_sha256:
        return dest
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_suffix(dest.suffix + ".part")
    req = urllib.request.Request(BLOCK_ZIP_URL, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=180) as resp, open(tmp, "wb") as out:
        while True:
            chunk = resp.read(1024 * 1024)
            if not chunk:
                break
            out.write(chunk)
    actual = sha256_file(tmp)
    if actual != expected_sha256:
        tmp.unlink(missing_ok=True)
        raise RefreshError(f"TIGER/Line SHA-256 mismatch: expected {expected_sha256}, got {actual}")
    tmp.replace(dest)
    return dest


def _has_forbidden_key(obj) -> str | None:
    if isinstance(obj, dict):
        for k, v in obj.items():
            if k in ("location_id", "frn"):
                return k
            found = _has_forbidden_key(v)
            if found:
                return found
    elif isinstance(obj, list):
        for item in obj:
            found = _has_forbidden_key(item)
            if found:
                return found
    return None


def validate_coverage_payload(data: dict, prior: dict, homes: list[dict], *, allow_same_vintage: bool = True) -> bytes:
    """Run privacy, vintage, structural, coverage-drop, and size guards before write."""
    today = datetime.now(timezone.utc).date()
    new_date = data.get("fcc_date")
    if not new_date:
        raise RefreshError("Built coverage data is missing fcc_date.")
    parsed_new = date.fromisoformat(new_date)
    if parsed_new > today:
        raise RefreshError(f"Future FCC vintage rejected: {new_date}")
    prior_date = prior.get("fcc_date")
    if prior_date:
        if new_date < prior_date:
            raise RefreshError(f"FCC vintage regression rejected: {new_date} < {prior_date}")
        if not allow_same_vintage and new_date == prior_date:
            raise RefreshError(f"Expected newer FCC vintage than {prior_date}")

    bad_key = _has_forbidden_key(data)
    if bad_key:
        raise RefreshError(f"Privacy violation: forbidden key {bad_key!r} found in coverage payload.")

    raw = (json.dumps(data, separators=(",", ":"), ensure_ascii=False) + "\n").encode("utf-8")
    if len(raw) > MAX_COVERAGE_BYTES:
        raise RefreshError(f"Coverage payload too large: {len(raw):,} bytes > {MAX_COVERAGE_BYTES:,}")
    if re.search(rb'"(location_id|frn)"\s*:', raw):
        raise RefreshError("Privacy violation: serialized JSON contains location_id or frn key.")

    for table, meta_key in (("fcc", "fcc_locs"), ("block_fcc", "block_fcc_locs")):
        rows_map = data.get(table, {})
        meta_map = data.get(meta_key, {})
        if set(rows_map) != set(meta_map):
            raise RefreshError(f"{table} and {meta_key} keys do not match.")
        for cell_key, rows in rows_map.items():
            meta = meta_map[cell_key]
            total, served, any_fiber = meta[0], meta[1], meta[2]
            if not isinstance(total, int) or total <= 0:
                raise RefreshError(f"Invalid total location count in {meta_key}[{cell_key}].")
            if len(served) != len(rows) or not all(isinstance(s, int) and 0 <= s <= total for s in served):
                raise RefreshError(f"Invalid served counts in {meta_key}[{cell_key}].")
            if not isinstance(any_fiber, int) or not (0 <= any_fiber <= total):
                raise RefreshError(f"Invalid any_fiber count in {meta_key}[{cell_key}].")
            for name, tech, down, up in rows:
                if not name or not tech:
                    raise RefreshError(f"Invalid provider row in {table}[{cell_key}].")
                if not all(isinstance(v, (int, float)) and math.isfinite(v) and v > 0 for v in (down, up)):
                    raise RefreshError(f"Invalid speed in {table}[{cell_key}].")

    lookup = data.get("lookup", {})
    geolocated_ids = [
        p["id"] for p in homes
        if p.get("latitude") is not None and p.get("longitude") is not None and p["id"] in lookup
    ]
    if not geolocated_ids:
        raise RefreshError("No geolocated listings in coverage lookup.")

    fcc_ratio = sum(1 for pid in geolocated_ids if lookup[pid][0] in data["fcc"]) / len(geolocated_ids)
    prior_fcc = prior.get("fcc", {})
    prior_lookup = prior.get("lookup", {})
    prior_geo = [pid for pid in prior_lookup if prior_lookup[pid][4] is not None and prior_lookup[pid][5] is not None]
    prior_ratio = (
        sum(1 for pid in prior_geo if prior_lookup[pid][0] in prior_fcc) / len(prior_geo)
        if prior_geo else MIN_FCC_COVERAGE_RATIO
    )
    min_ratio = max(MIN_FCC_COVERAGE_RATIO, prior_ratio - 0.05)
    if fcc_ratio < min_ratio:
        raise RefreshError(f"H3 FCC coverage drop: {fcc_ratio:.1%} < {min_ratio:.1%}")

    block_lookup = data.get("block_lookup", {})
    block_ratio = sum(1 for pid in geolocated_ids if pid in block_lookup) / len(geolocated_ids)
    if block_ratio < MIN_BLOCK_COVERAGE_RATIO:
        raise RefreshError(f"Census-block coverage too low: {block_ratio:.1%} < {MIN_BLOCK_COVERAGE_RATIO:.1%}")

    return raw


def update_index_coverage_version(index_path: Path, fcc_date: str, run_date: str | None = None) -> str:
    """Update data-coverage-version on the app.js script tag without editing app.js."""
    today_compact = (run_date or datetime.now(timezone.utc).date().isoformat()).replace("-", "")
    token = f"{fcc_date.replace('-', '')}-{today_compact}"
    html = index_path.read_text(encoding="utf-8")
    pattern = re.compile(r'(data-coverage-version=")[^"]*(")')
    updated, count = pattern.subn(rf'\g<1>{token}\2', html)
    if count != 1:
        raise RefreshError(f"Expected exactly 1 data-coverage-version attribute in {index_path}, found {count}.")
    atomic_write_text(str(index_path), updated)
    return token


def _write_gh_output(pairs: dict[str, str]) -> None:
    out_path = os.environ.get("GITHUB_OUTPUT")
    if not out_path:
        return
    with open(out_path, "a", encoding="utf-8") as handle:
        for key, value in pairs.items():
            handle.write(f"{key}={value}\n")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Automated Washington FCC BDC refresh.")
    parser.add_argument("--mode", choices=("check", "dry_run", "live"), default="check")
    parser.add_argument("--force", action="store_true")
    parser.add_argument("--tabblock-cache", type=Path, default=None)
    args = parser.parse_args(argv)

    username = os.environ.get("FCC_USERNAME", "").strip()
    token = os.environ.get("FCC_API_TOKEN", "").strip()
    if not username or not token:
        raise RefreshError("FCC_USERNAME and FCC_API_TOKEN environment variables are required.")

    client = FccClient(username, token)
    homes = load(PROPERTIES_FILE)
    prior = load(OUTPUT)
    current_date = prior.get("fcc_date") or ""
    latest_date = client.latest_availability_date()
    drifted, drift_note = compute_drift(prior, homes)

    if args.force:
        needs_refresh, reason = True, f"forced rebuild for {latest_date}"
    elif latest_date > current_date:
        needs_refresh, reason = True, f"new FCC vintage {latest_date} > {current_date}"
    elif drifted:
        needs_refresh, reason = True, f"same-vintage drift ({drift_note})"
    else:
        needs_refresh, reason = False, f"up to date ({current_date}; {drift_note})"

    print(f"FCC latest={latest_date} current={current_date} needs_refresh={needs_refresh} ({reason})")
    _write_gh_output({
        "latest_date": latest_date,
        "current_date": current_date,
        "needs_refresh": "true" if needs_refresh else "false",
        "reason": reason,
    })

    if args.mode == "check" or not needs_refresh:
        return 0

    manifest_files = client.select_wa_fixed_files(latest_date)
    print(f"Selected {len(manifest_files)} WA fixed-broadband files for {latest_date}")

    with tempfile.TemporaryDirectory(prefix="whs-fcc-") as tmpdir:
        tmp = Path(tmpdir)
        tabblock_path = args.tabblock_cache or (tmp / "tl_2020_53_tabblock20.zip")
        ensure_tabblock_zip(tabblock_path)
        zip_paths: list[Path] = []
        for item in manifest_files:
            dest = tmp / f"{item['file_name']}.zip"
            client.download_file(str(item["file_id"]), dest)
            print(f"Downloaded {dest.name} ({dest.stat().st_size / 1048576:.1f} MB)")
            zip_paths.append(dest)

        staged = build(homes, load(ISPMAP_ARCHIVE), prior)
        hex_wanted = {v[0] for v in staged["lookup"].values()}
        matches, counts = read_fcc_with_counts(_iter_csv_rows(zip_paths), hex_wanted)
        if not matches or not counts:
            raise RefreshError("FCC aggregation produced empty H3 coverage.")
        staged["fcc_date"] = latest_date
        staged["fcc"] = matches
        staged["fcc_locs"] = counts

        block_map = match_census_blocks(staged["lookup"], tabblock_path)
        b_matches, b_counts = read_fcc_with_counts(
            _iter_csv_rows(zip_paths), set(block_map.values()), key_field="block_geoid"
        )
        kept_block_map = {
            pid: blk for pid, blk in block_map.items()
            if blk in b_matches and blk in b_counts
            and b_counts[blk][0] <= counts.get(staged["lookup"][pid][0], [float("inf")])[0]
        }
        kept_blocks = sorted(set(kept_block_map.values()))
        staged["block_lookup"] = kept_block_map
        staged["block_fcc"] = {b: b_matches[b] for b in kept_blocks}
        staged["block_fcc_locs"] = {b: b_counts[b] for b in kept_blocks}

        raw = validate_coverage_payload(staged, prior, homes, allow_same_vintage=True)
        print(
            f"Validated coverage.json: {len(raw)/1024:.1f} KB raw | "
            f"{len(matches):,} hexes | {len(kept_blocks):,} blocks ({len(kept_block_map):,} listings)"
        )

        if args.mode == "dry_run":
            print("Dry run succeeded; no repository files modified.")
            return 0

        atomic_write_text(str(OUTPUT), raw.decode("utf-8"))
        token_out = update_index_coverage_version(INDEX_FILE, latest_date)
        print(f"Updated data/coverage.json and index.html (data-coverage-version={token_out})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
