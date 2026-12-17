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
from typing import Any, Dict, Iterable, Mapping, Optional

from datastore import INDEX_FILE, SNAPSHOT_FILE, atomic_write_text

SNAPSHOT_NOTE = (
    "Snapshot of returned active single-family listings in the specified "
    "markets and price range, not a complete MLS feed. Recheck availability "
    "at source. Unknown numeric fields use zero internally and are identified "
    "by unknown_fields."
)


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
                        market_count: int, price_min: int, price_max: int) -> bool:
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
