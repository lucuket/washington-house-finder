#!/usr/bin/env python3
"""Refresh listings from the permission-gated live scraper (command line).

    python scraper.py --dry-run                       # collect and report, change nothing
    python scraper.py                                 # merge into properties.json, rebuild data.js
    python scraper.py --snapshot                      # replace dataset with a broad snapshot
    python scraper.py --markets "Spokane, WA" "Tacoma, WA" --price-max 600000

Requires REALTOR_SCRAPING_AUTHORIZED=yes (see README). Strict results are
*merged* into the existing dataset by listing URL: IDs and personal
research are kept, listings the scrape did not return are retained, and
any failure leaves properties.json untouched. ``--snapshot`` instead
replaces the dataset (preserving IDs/research on matches), rebuilds the
browser bundles, rewrites ``data/listing_snapshot.json``, syncs
``index.html`` data tokens, and validates the repository.
"""
import argparse
import asyncio
import sys
from datetime import date

import validate_data
from build_data_js import DATA_JS_FILE, publish_bundles
from compact_data import COMPACT_FILE
from datastore import INDEX_FILE, SNAPSHOT_FILE, PropertyStore, publishable_listings
from models import SearchCriteria
from scraper_service import (
    SOURCE_LABEL, ScrapeError, run_live_scraper_detailed, resolve_markets,
)
from snapshot_sync import build_snapshot_metadata, sync_index_snapshot, write_listing_snapshot

SNAPSHOT_DELAY_SECONDS = 4.0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--markets", nargs="+", metavar="CITY, WA",
                        help="markets to query (default: statewide set in scraper_service.py)")
    parser.add_argument("--dry-run", action="store_true", help="collect and report without saving")
    parser.add_argument("--no-build", action="store_true", help="skip regenerating browser listing bundles")
    parser.add_argument("--snapshot", action="store_true",
                        help="capture a broad snapshot and replace the dataset instead of merging")
    parser.add_argument("--delay", type=float, default=None,
                        help="seconds to wait between market queries "
                             "(default: strict mode delay, or 4.0 with --snapshot)")
    for name, field in SearchCriteria.model_fields.items():
        if name == "location":
            continue
        extra = {"choices": ("strict", "snapshot")} if name == "mode" else {}
        parser.add_argument(f"--{name.replace('_', '-')}", dest=name, type=type(field.default),
                            default=None, help=f"{field.description} (default {field.default})", **extra)
    return parser


def _overrides(args: argparse.Namespace) -> dict:
    return {k: getattr(args, k) for k in SearchCriteria.model_fields
            if getattr(args, k, None) is not None}


async def refresh(args: argparse.Namespace) -> int:
    is_snapshot = bool(getattr(args, "snapshot", False))
    overrides = _overrides(args)

    if is_snapshot:
        base = SearchCriteria.snapshot_preset().model_dump()
        base.update(overrides)
        base["mode"] = "snapshot"
        criteria = SearchCriteria(**base).model_dump()
        delay = args.delay if getattr(args, "delay", None) is not None else SNAPSHOT_DELAY_SECONDS
    else:
        criteria = SearchCriteria(**overrides).model_dump()
        delay = getattr(args, "delay", None)

    store = PropertyStore()
    before = store.load()
    if store.write_blocked and not args.dry_run:
        print("Refresh stopped. Repair the unreadable listings or research file first.", file=sys.stderr)
        return 1
    print(f"Existing dataset: {before} listings")

    if is_snapshot:
        try:
            scrape_result = await run_live_scraper_detailed(
                criteria, print, lambda _pct, message: print(message),
                mode="snapshot", markets=args.markets, delay_seconds=delay)
        except ScrapeError as exc:
            print(f"Refresh stopped: {exc}", file=sys.stderr)
            return 1
        listings = scrape_result.listings
        if not listings:
            print("No matching listings; existing data was not changed.")
            return 1
        if args.dry_run:
            print(f"Dry run: {len(listings)} listings matched; nothing saved.")
            return 0

        result = store.replace(listings)
        print(f"Replaced dataset with {result.total} listings "
              f"({result.added} new, {result.updated} updated, "
              f"{result.previous_ids_preserved} previous IDs preserved); "
              f"dataset now {len(store)}.")
        if not args.no_build:
            publishable = publishable_listings(store.all())
            publish_bundles(publishable, data_js_file=DATA_JS_FILE, compact_file=COMPACT_FILE)
            print("Rebuilt data.js and properties.compact.json.")
            version = getattr(scrape_result, "source_version", "") or ""
            source = f"{SOURCE_LABEL} {version}".rstrip()
            cities = list(getattr(scrape_result, "market_source_counts", {}) or {}) or [
                m.rsplit(", WA", 1)[0] if m.endswith(", WA") else m
                for m in (args.markets or resolve_markets(
                    criteria.get("location", "Washington"), "snapshot"))]
            metadata = build_snapshot_metadata(
                publishable,
                snapshot_date=date.today().isoformat(),
                source=source,
                cities=cities,
                price_min=criteria["price_min"],
                price_max=criteria["price_max"],
                market_source_counts=getattr(scrape_result, "market_source_counts", {}) or {},
                source_record_count=getattr(scrape_result, "source_record_count", len(listings)),
                previous_listing_count=before,
                previous_ids_preserved=result.previous_ids_preserved,
                rejected=getattr(scrape_result, "rejected", {}) or {},
                duplicate_records_removed=getattr(scrape_result, "duplicates_removed", 0),
            )
            write_listing_snapshot(metadata, path=SNAPSHOT_FILE)
            sync_index_snapshot(
                INDEX_FILE, snapshot_date=metadata["snapshot_date"],
                market_count=len(metadata["query"]["cities"]),
                price_min=criteria["price_min"], price_max=criteria["price_max"])
            errors, warnings = validate_data.check_dataset(publishable)
            repo_errors, repo_warnings = validate_data.check_repository(publishable)
            errors += repo_errors
            warnings += repo_warnings
            for line in warnings:
                print(f"warning: {line}")
            for line in errors:
                print(f"ERROR: {line}", file=sys.stderr)
            if errors:
                return 1
        return 0

    try:
        extra = {} if delay is None else {"delay_seconds": delay}
        scrape_result = await run_live_scraper_detailed(
            criteria, print, lambda _pct, message: print(message),
            markets=args.markets, **extra)
        listings = scrape_result.listings
    except ScrapeError as exc:
        print(f"Refresh stopped: {exc}", file=sys.stderr)
        return 1
    if not listings and not scrape_result.inactive_listings:
        print("No matching listings; existing data was not changed.")
        return 1
    if args.dry_run:
        print(f"Dry run: {len(listings)} listings matched; nothing saved.")
        return 0

    result = store.merge(listings, inactive_listings=scrape_result.inactive_listings)
    print(f"Merged {result.total} listings ({result.added} new, {result.updated} updated, {result.removed} removed); "
          f"dataset now {len(store)}.")
    if not args.no_build:
        publish_bundles(publishable_listings(store.all()),
                        data_js_file=DATA_JS_FILE, compact_file=COMPACT_FILE)
        print("Rebuilt data.js and properties.compact.json.")
    print("Next: update the snapshot date in index.html and data/listing_snapshot.json, "
          "then run python validate_data.py.")
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(refresh(build_parser().parse_args())))
