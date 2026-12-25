"""Listing-snapshot metadata and index.html cache-token synchronization.

The snapshot JSON (``data/listing_snapshot.json``) records exactly how the
published dataset was collected. ``sync_index_snapshot`` keeps the static
site's data-resource cache tokens and dataset notice in step with a new
snapshot without touching UI release versions (app.js / theme.css /
styles.css).
"""
from __future__ import annotations

import json
import re
from collections import Counter
from datetime import date, datetime, timezone
from pathlib import Path
from typing import Any, Dict, Iterable, List, Mapping, Optional

from build_data_js import publish_bundles
from compact_data import COMPACT_FILE
from datastore import (
    BASE_DIR, DATA_JS_FILE, INDEX_FILE, PROPERTIES_FILE, SNAPSHOT_FILE,
    PropertyStore, atomic_write_text, publishable_listings,
)

EVENTS_FILE = str(Path(BASE_DIR) / "data" / "listing_events.json")
PREVIOUS_PRICES_FILE = str(Path(BASE_DIR) / "previous-prices.js")

SNAPSHOT_NOTE = (
    "Snapshot of returned active single-family listings in the specified "
    "markets and price range, not a complete MLS feed. Recheck availability "
    "at source. Unknown numeric fields use zero internally and are identified "
    "by unknown_fields."
)


def utc_today() -> str:
    """Canonical UTC YYYY-MM-DD observation/snapshot date."""
    return datetime.now(timezone.utc).date().isoformat()


def record_changes(before: Iterable[Dict[str, Any]], after: Iterable[Dict[str, Any]],
                   day: str, full: bool, history: Dict[str, Any],
                   inactive_listings=frozenset()) -> Dict[str, Any]:
    """Append public listing lifecycle and price events to ``history``."""
    old = {p["id"]: p for p in before}
    new = {p["id"]: p for p in after}
    for key, p in new.items():
        prev = old.get(key)
        if not prev:
            kind = "returned" if key in history else "added"
        elif p.get("source_listing_id") and prev.get("source_listing_id") and (
                prev["source_listing_id"] != p["source_listing_id"]):
            kind = "listing ID changed"
        elif p["price"] != prev["price"]:
            kind = "price changed"
        else:
            continue
        events = history.setdefault(key, [])
        if prev and not events:
            events.append([prev.get("last_observed") or prev.get("snapshot_date") or day, "observed", prev["price"]])
        events.append([day, kind, p["price"]])
    for key in old.keys() - new.keys():
        p = old[key]
        inactive = (p.get("url"), p.get("source_listing_id")) in inactive_listings
        if full or inactive:
            kind = "reported inactive" if inactive else "absent from full snapshot"
            history.setdefault(
                key,
                [[p.get("last_observed") or p.get("snapshot_date") or day, "observed", p["price"]]],
            ).append([day, kind, None])
    return history


def write_previous_prices(before: Iterable[Dict[str, Any]], previous_date: str,
                          path: str = PREVIOUS_PRICES_FILE) -> None:
    """Persist the previous snapshot price map for client change indicators."""
    payload = {"date": str(previous_date), "prices": {p["id"]: p["price"] for p in before}}
    atomic_write_text(path, "window.WHS_PREVIOUS = " + json.dumps(payload, separators=(",", ":")) + ";\n")


def _city_name(value: Any) -> str:
    text = str(value).strip()
    return re.sub(r",\s*WA$", "", text, flags=re.IGNORECASE).strip()


def build_snapshot_metadata(
    listings: Iterable[Dict[str, Any]],
    *,
    snapshot_date: str,
    source: str,
    cities: Iterable[str],
    price_min: int,
    price_max: int,
    market_source_counts: Mapping[str, Any],
    source_record_count: int,
    previous_listing_count: int,
    previous_ids_preserved: int,
    rejected: Mapping[str, Any],
    duplicate_records_removed: int,
    retrieved_at: Optional[str] = None,
) -> Dict[str, Any]:
    """Build the ``data/listing_snapshot.json`` document for ``listings``."""
    listings = list(listings)
    unknown_field_counts: Counter = Counter()
    for listing in listings:
        unknown = listing.get("unknown_fields") if isinstance(listing, dict) else None
        if isinstance(unknown, list):
            unknown_field_counts.update(str(f) for f in unknown)
    if retrieved_at is None:
        retrieved_at = datetime.now(timezone.utc).isoformat()
    return {
        "snapshot_date": str(snapshot_date),
        "retrieved_at": str(retrieved_at),
        "source": str(source),
        "query": {
            "cities": [_city_name(c) for c in cities],
            "price_min": int(price_min),
            "price_max": int(price_max),
            "property_type": "single_family",
            "listing_type": "for_sale",
            "exclude_pending": True,
        },
        "market_source_counts": {str(k): int(v) for k, v in dict(market_source_counts).items()},
        "source_record_count": int(source_record_count),
        "listing_count": len(listings),
        "previous_listing_count": int(previous_listing_count),
        "previous_ids_preserved": int(previous_ids_preserved),
        "rejected": {str(k): int(v) for k, v in dict(rejected).items()},
        "duplicate_records_removed": int(duplicate_records_removed),
        "unknown_field_counts": dict(unknown_field_counts),
        "note": SNAPSHOT_NOTE,
    }


def write_listing_snapshot(metadata: Mapping[str, Any], path: str = SNAPSHOT_FILE) -> None:
    """Persist snapshot metadata atomically as indented JSON."""
    atomic_write_text(path, json.dumps(dict(metadata), indent=2, ensure_ascii=False))


def _snapshot_day(snapshot_date: Any) -> date:
    if isinstance(snapshot_date, datetime):
        return snapshot_date.date()
    if isinstance(snapshot_date, date):
        return snapshot_date
    return date.fromisoformat(str(snapshot_date).strip())


def sync_index_snapshot(index_path: str = INDEX_FILE, *, snapshot_date: Any,
                        market_count: int, price_min: int, price_max: int,
                        update_previous_prices: bool = False) -> bool:
    """Update only the listing-data cache tokens and dataset notice in index.html.

    Returns True when the file was changed and written, False when it is
    missing or already in sync. UI asset versions are never modified.
    """
    try:
        with open(index_path, "r", encoding="utf-8", newline="") as handle:
            html = handle.read()
    except FileNotFoundError:
        return False

    day = _snapshot_day(snapshot_date)
    stamp = day.strftime("%Y%m%d")
    updated = re.sub(r"properties\.compact\.json\?v=\d{8}(?:-\d+)?",
                     f"properties.compact.json?v={stamp}", html)
    updated = re.sub(r'(data-listings-fallback=")data\.js\?v=\d{8}(?:-\d+)?(")',
                     rf"\g<1>data.js?v={stamp}\g<2>", updated)
    if update_previous_prices:
        updated = re.sub(r"previous-prices\.js\?v=\d{8}(?:-\d+)?",
                         f"previous-prices.js?v={stamp}", updated)
    notice = (
        f'<p class="dataset-notice">Listing snapshot refreshed '
        f'{day.strftime("%B")} {day.day}, {day.year}: {int(market_count)} Washington markets, '
        f'${int(price_min) // 1000}k–${int(price_max) // 1000}k single-family homes. '
        f'Verify current price and availability at the source. '
        f'Unreported specifications are marked Unknown. '
        f'*Payment estimates assume $0 when HOA dues are unknown.</p>'
    )
    updated = re.sub(r'<p class="dataset-notice">.*?</p>', notice, updated, flags=re.DOTALL)
    if updated == html:
        return False
    atomic_write_text(index_path, updated)
    return True


def _load_json_if_exists(path: Optional[str], default: Any) -> Any:
    if not path:
        return default
    p = Path(path)
    if not p.exists():
        return default
    return json.loads(p.read_text(encoding="utf-8"))


def publish_merged_refresh(
    store: PropertyStore,
    scraped: Iterable[Dict[str, Any]],
    *,
    inactive_listings=frozenset(),
    data_js_file: str = DATA_JS_FILE,
    compact_file: str = COMPACT_FILE,
    snapshot_file: Optional[str] = None,
    index_file: Optional[str] = None,
    events_file: Optional[str] = None,
    previous_prices_file: Optional[str] = None,
    refresh_coverage: bool = False,
    snapshot_date: Optional[str] = None,
):
    """Validate and commit an incremental merge, then synchronize artifacts.

    Unseen homes keep their original ``last_observed`` date; newly observed
    listings are stamped with ``snapshot_date`` (UTC). Metadata, events,
    previous prices, and index tokens are synchronized when their paths are
    supplied.
    """
    import validate_data

    day = snapshot_date or utc_today()
    before = publishable_listings(store.all())
    prior_meta = _load_json_if_exists(snapshot_file, {}) if snapshot_file else {}
    prior_date = prior_meta.get("snapshot_date") or (before[0].get("snapshot_date") if before else day)

    # Stamp newly observed incoming records without touching unseen homes' last_observed.
    stamped_incoming: List[Dict[str, Any]] = [
        {**dict(row), "last_observed": row.get("last_observed") or day, "snapshot_date": row.get("snapshot_date") or day}
        for row in scraped
    ]
    candidate, result = store.prepare_merge(stamped_incoming, inactive_listings=inactive_listings)
    if not result.total:
        return result

    # Keep a consistent snapshot_date across the merged publication while preserving
    # each unseen home's earlier last_observed date so staleness indicators stay accurate.
    before_by_id = {p["id"]: p for p in before}
    if snapshot_file and Path(snapshot_file).exists():
        for row in candidate:
            prev = before_by_id.get(row["id"])
            if not row.get("last_observed"):
                row["last_observed"] = (prev.get("last_observed") or prev.get("snapshot_date") or prior_date) if prev else day
            row["snapshot_date"] = day

    publishable = publishable_listings(candidate)
    errors, _ = validate_data.check_dataset(publishable)
    if errors:
        raise ValueError(f"Refusing to publish invalid merged dataset: {errors[0]}")

    store.commit_listings(candidate)
    publish_bundles(publishable, data_js_file=data_js_file, compact_file=compact_file)

    if snapshot_file and Path(snapshot_file).exists():
        meta = dict(prior_meta)
        unknown_counts: Counter = Counter()
        for row in publishable:
            unknown = row.get("unknown_fields")
            if isinstance(unknown, list):
                unknown_counts.update(str(f) for f in unknown)
        meta["snapshot_date"] = day
        meta["retrieved_at"] = datetime.now(timezone.utc).isoformat()
        meta["listing_count"] = len(publishable)
        meta["previous_listing_count"] = len(before)
        meta["unknown_field_counts"] = dict(unknown_counts)
        meta["refresh_mode"] = "incremental"
        meta.setdefault("last_full_date", prior_date)
        if "market_source_counts" in prior_meta and "last_full_counts" not in meta:
            meta["last_full_counts"] = prior_meta["market_source_counts"]
        write_listing_snapshot(meta, path=snapshot_file)

        if index_file and Path(index_file).exists():
            query = meta.get("query") or {}
            sync_index_snapshot(
                index_file,
                snapshot_date=day,
                market_count=len(query.get("cities") or []) or len({p["city"] for p in publishable}),
                price_min=int(query.get("price_min", 200000)),
                price_max=int(query.get("price_max", 750000)),
                update_previous_prices=bool(previous_prices_file and Path(previous_prices_file).exists()),
            )

    if events_file:
        history = _load_json_if_exists(events_file, {})
        if isinstance(history, dict):
            updated_history = record_changes(before, publishable, day, False, history, inactive_listings)
            atomic_write_text(events_file, json.dumps(updated_history, sort_keys=True, separators=(",", ":")) + "\n")

    if previous_prices_file and Path(previous_prices_file).exists() and prior_date and prior_date < day:
        write_previous_prices(before, prior_date, path=previous_prices_file)

    if refresh_coverage:
        try:
            import coverage_data
            if coverage_data.OUTPUT.exists() and coverage_data.ISPMAP_ARCHIVE.exists():
                coverage_data.refresh()
        except ImportError:
            pass  # h3 is optional outside pipeline environments

    return result
