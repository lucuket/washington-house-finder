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
import json
import sys
from pathlib import Path

import validate_data
from build_data_js import DATA_JS_FILE, publish_bundles
from compact_data import COMPACT_FILE
from datastore import (
    INDEX_FILE, PROPERTIES_FILE, SNAPSHOT_FILE, PropertyStore,
    atomic_write_text, publishable_listings,
)
from models import SearchCriteria
from scraper_service import (
    SOURCE_LABEL, ScrapeError, run_live_scraper_detailed, resolve_markets,
)
from snapshot_sync import (
    EVENTS_FILE, PREVIOUS_PRICES_FILE, build_snapshot_metadata,
    publish_merged_refresh, record_changes, sync_index_snapshot,
    utc_today, write_listing_snapshot, write_previous_prices,
)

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

        day = utc_today()
        before_listings = publishable_listings(store.all())
        prior_meta = {}
        if Path(SNAPSHOT_FILE).exists():
            try:
                prior_meta = json.loads(Path(SNAPSHOT_FILE).read_text(encoding="utf-8"))
            except (OSError, ValueError):
                prior_meta = {}
        stamped = [{**dict(p), "last_observed": p.get("last_observed") or day, "snapshot_date": day} for p in listings]
        candidate, result = store.prepare_replace(stamped)
        publishable = publishable_listings(candidate)
        errors, warnings = validate_data.check_dataset(publishable)
        if errors:
            for line in errors:
                print(f"ERROR: {line}", file=sys.stderr)
            return 1
        store.commit_listings(candidate)
        print(f"Replaced dataset with {result.total} listings "
              f"({result.added} new, {result.updated} updated, "
              f"{result.previous_ids_preserved} previous IDs preserved); "
              f"dataset now {len(store)}.")
        if not args.no_build:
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
                snapshot_date=day,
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
            metadata.update(
                last_full_counts=metadata["market_source_counts"],
                last_full_date=day,
                refresh_mode="full",
            )
            write_listing_snapshot(metadata, path=SNAPSHOT_FILE)
            is_repo_target = Path(store.properties_file).resolve() == Path(PROPERTIES_FILE).resolve()
            prior_date = prior_meta.get("snapshot_date")
            updated_prev = False
            if is_repo_target and prior_date and prior_date < day and Path(PREVIOUS_PRICES_FILE).exists():
                write_previous_prices(before_listings, prior_date, path=PREVIOUS_PRICES_FILE)
                updated_prev = True
            sync_index_snapshot(
                INDEX_FILE, snapshot_date=metadata["snapshot_date"],
                market_count=len(metadata["query"]["cities"]),
                price_min=criteria["price_min"], price_max=criteria["price_max"],
                update_previous_prices=updated_prev)
            if is_repo_target:
                if Path(EVENTS_FILE).exists():
                    history = json.loads(Path(EVENTS_FILE).read_text(encoding="utf-8"))
                    updated_history = record_changes(
                        before_listings, publishable, day, True, history, scrape_result.inactive_listings)
                    atomic_write_text(EVENTS_FILE, json.dumps(updated_history, sort_keys=True, separators=(",", ":")) + "\n")
                try:
                    import coverage_data
                    if coverage_data.OUTPUT.exists() and coverage_data.ISPMAP_ARCHIVE.exists():
                        coverage_data.refresh()
                except ImportError:
                    pass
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

    is_repo_target = Path(store.properties_file).resolve() == Path(PROPERTIES_FILE).resolve()
    if args.no_build:
        result = store.merge(listings, inactive_listings=scrape_result.inactive_listings)
    else:
        try:
            result = publish_merged_refresh(
                store,
                listings,
                inactive_listings=scrape_result.inactive_listings,
                data_js_file=DATA_JS_FILE,
                compact_file=COMPACT_FILE,
                snapshot_file=SNAPSHOT_FILE if is_repo_target else None,
                index_file=INDEX_FILE if is_repo_target else None,
                events_file=EVENTS_FILE if is_repo_target else None,
                previous_prices_file=PREVIOUS_PRICES_FILE if is_repo_target else None,
                refresh_coverage=is_repo_target,
            )
        except ValueError as exc:
            print(f"ERROR: {exc}", file=sys.stderr)
            return 1
    print(f"Merged {result.total} listings ({result.added} new, {result.updated} updated, {result.removed} removed); "
          f"dataset now {len(store)}.")
    if not args.no_build:
        print("Rebuilt data.js and properties.compact.json.")
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(refresh(build_parser().parse_args())))
