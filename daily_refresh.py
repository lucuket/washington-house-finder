"""Run in a disposable checkout. Only the validated, allowlisted output is pushed."""
import argparse
import asyncio
import json
import re
import threading
import time
import warnings
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

from build_data_js import publish_bundles
from coverage_data import load, refresh
from datastore import BASE_DIR, INDEX_FILE, PROPERTIES_FILE, SNAPSHOT_FILE, PropertyStore, atomic_write_text, publishable_listings
from models import SearchCriteria
from scraper_service import (SNAPSHOT_PRICE_MAX, SNAPSHOT_PRICE_MIN, SNAPSHOT_RESULT_LIMIT,
                             SOURCE_LABEL, ScrapeResult, run_live_scraper_detailed)
from snapshot_sync import build_snapshot_metadata, sync_index_snapshot, write_listing_snapshot
from validate_data import check_dataset, check_repository

EVENTS_FILE = Path(BASE_DIR) / "data" / "listing_events.json"
PREVIOUS_PRICES_FILE = Path(BASE_DIR) / "previous-prices.js"
ISOLATED_STATE_FILE = Path(BASE_DIR) / "qa-artifacts" / "isolated-state.json"
MIN_MARKET_DROP_BASELINE = 25


class StopRefresh(RuntimeError):
    """A stop is sticky, even if a library catches the first exception."""


class Budget:
    def __init__(self, send, interval=12, limit=80):
        self.send = send
        self.interval = interval
        self.remaining = limit
        self.after = 0
        self.lock = threading.Lock()
        self.stopped = False

    def post(self, client, url, **kwargs):
        with self.lock:
            if self.stopped or self.remaining <= 0:
                self.stopped = True
                raise StopRefresh("No further requests allowed")
            self.stopped = True
            if url not in ("https://www.realtor.com/frontdoor/graphql", "https://graph.realtor.com/auth/token"):
                raise StopRefresh("Unexpected upstream endpoint")
            time.sleep(max(0, self.after - time.monotonic()))
            self.remaining -= 1
            response = self.send(client, url, **kwargs)
            if response.status_code != 200:
                raise StopRefresh(f"HTTP {response.status_code}. Review before resuming.")
            payload = response.json()
            if not isinstance(payload, dict) or payload.get("errors") or (
                    url.endswith("graphql") and not payload.get("data")):
                raise StopRefresh("Unexpected or incomplete upstream response")
            self.after = time.monotonic() + self.interval
            self.stopped = False
            return response


def collect(since, markets=None, limit=80):
    import homeharvest
    from homeharvest.core.scrapers.http import HttpClient
    from homeharvest.core.scrapers.realtor import RealtorScraper

    if homeharvest.__version__ != "2.1.0":
        raise StopRefresh("Review transport before changing HomeHarvest versions")
    budget = Budget(HttpClient.post, limit=limit)

    def post(client, url, **kwargs):
        return budget.post(client, url, **kwargs)

    with patch.object(HttpClient, "post", post), patch.object(RealtorScraper, "MAX_RETRIES", 0), \
            patch.object(RealtorScraper, "NETWORK_RETRIES", 0), warnings.catch_warnings():
        warnings.simplefilter("error", homeharvest.HomeHarvestWarning)
        result = asyncio.run(run_live_scraper_detailed(
            SearchCriteria.snapshot_preset().model_dump(), print, lambda *_: None,
            markets=markets, mode="snapshot", delay_seconds=12, updated_since=since))
    if budget.stopped or budget.remaining == limit:
        raise StopRefresh("Transport guard did not complete normally")
    return result


def check_result(result, baseline, full):
    counts = result.market_source_counts
    if set(counts) != set(baseline) or sum(counts.values()) != result.source_record_count:
        raise StopRefresh("Market set or totals changed")
    for city, n in counts.items():
        drop = full and (not n or (baseline[city] >= MIN_MARKET_DROP_BASELINE and n < baseline[city] * .60))
        if n >= SNAPSHOT_RESULT_LIMIT or drop:
            raise StopRefresh(f"Review incomplete market {city}")
    if result.rejected.get("error") or result.duplicates_removed > max(10, result.source_record_count * .20):
        raise StopRefresh("Unexpected row errors or duplicate spike")
    if not full and not result.source_record_count:
        raise StopRefresh("No changed records across any market")
    if not result.listings:
        raise StopRefresh("Empty refresh, keeping prior data")


def record_changes(before, after, day, full, history, inactive_listings=frozenset()):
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
            events.append([prev["last_observed"], "observed", prev["price"]])
        events.append([day, kind, p["price"]])
    for key in old.keys() - new.keys():
        p = old[key]
        inactive = (p.get("url"), p.get("source_listing_id")) in inactive_listings
        if full or inactive:
            kind = "reported inactive" if inactive else "absent from full snapshot"
            history.setdefault(key, [[p["last_observed"], "observed", p["price"]]]).append(
                [day, kind, None])
    return history


def reconcile(result, before, day, full):
    incoming = [dict(p, last_observed=day) for p in result.listings]
    if not full:
        urls = {p["url"] for p in incoming}
        sources = {p["source_property_id"] for p in incoming if p.get("source_property_id")}
        # An inactive older listing at the same address must not retire a relisting.
        incoming.extend(dict(p) for p in before if p["url"] not in urls
                        and p.get("source_property_id") not in sources
                        and (p["url"], p.get("source_listing_id")) not in result.inactive_listings)
    return [dict(p, snapshot_date=day) for p in incoming]


def stage(result, before, meta, day, full, fiber_map=None):
    baseline = meta.get("last_full_counts", meta["market_source_counts"])
    check_result(result, baseline, full)
    before_copy = [dict(p, last_observed=p.get("last_observed") or p.get("snapshot_date") or meta["snapshot_date"]) for p in before]
    incoming = reconcile(result, before_copy, day, full)
    if any(k in p for p in incoming for k in ("hidden", "stage", "internet", "broadband")):
        raise StopRefresh("Unexpected private fields")
    if ISOLATED_STATE_FILE.exists():
        ISOLATED_STATE_FILE.unlink()
    store = PropertyStore(user_state_file=str(ISOLATED_STATE_FILE))
    store.load()
    changes = store.replace(incoming)
    homes = publishable_listings(store.all())
    if changes.previous_ids_preserved < len(before_copy)*.80 or len(homes) > len(before_copy)*1.30:
        raise StopRefresh("Large inventory or ID change")
    errors, _ = check_dataset(homes)
    if errors or any(p["state"] != "WA" for p in homes):
        raise StopRefresh("Invalid public dataset")
    for metric in ["latitude", "photos", "sqft", "beds", "garage", "year_built", "hoa"]:
        def present(p):
            return metric not in p["unknown_fields"] and (metric not in ("latitude", "photos") or bool(p[metric]))
        if sum(map(present, homes)) < .80 * sum(map(present, before_copy)):
            raise StopRefresh(f"Unexpected loss of {metric}")
    previous_full = meta.get("last_full_date", meta["snapshot_date"])
    snapshot = build_snapshot_metadata(
        homes, snapshot_date=day, source=f"{SOURCE_LABEL} {result.source_version}".rstrip(),
        cities=baseline, price_min=SNAPSHOT_PRICE_MIN, price_max=SNAPSHOT_PRICE_MAX,
        market_source_counts=result.market_source_counts, source_record_count=result.source_record_count,
        previous_listing_count=len(before_copy), previous_ids_preserved=changes.previous_ids_preserved,
        rejected=result.rejected, duplicate_records_removed=result.duplicates_removed)
    snapshot.update(last_full_counts=result.market_source_counts if full else baseline,
                    last_full_date=day if full else previous_full, refresh_mode="full" if full else "incremental")
    if not full:
        snapshot["note"] = "Changed active listings merged. Unseen homes retained until the next full snapshot."
    write_listing_snapshot(snapshot)
    sync_index_snapshot(snapshot_date=day, market_count=len(baseline),
                        price_min=SNAPSHOT_PRICE_MIN, price_max=SNAPSHOT_PRICE_MAX)
    history = record_changes(before_copy, homes, day, full, load(EVENTS_FILE), result.inactive_listings)
    atomic_write_text(str(EVENTS_FILE), json.dumps(history, sort_keys=True, separators=(",", ":")) + "\n")
    # Git retains the previous complete listing bundle. Every client compares the same two publications.
    previous = {"date": meta["snapshot_date"], "prices": {p["id"]: p["price"] for p in before_copy}}
    atomic_write_text(str(PREVIOUS_PRICES_FILE), "window.WHS_PREVIOUS = " + json.dumps(previous, separators=(",", ":")) + ";\n")
    html = Path(INDEX_FILE).read_text(encoding="utf-8")
    atomic_write_text(INDEX_FILE, re.sub(r"previous-prices\.js\?v=\d+", "previous-prices.js?v=" + day.replace("-", ""), html))
    publish_bundles(homes)
    refresh(fiber_map)
    errors, _ = check_repository(homes)
    if errors:
        raise StopRefresh(str(errors[:2]))
    print(snapshot["refresh_mode"], len(homes), "listings,", changes.previous_ids_preserved, "IDs retained")


def weekly_window(now, last, last_full=None):
    """Allow scheduled runs once per ISO week, tolerating GitHub Actions cron delays."""
    if now.date() <= last:
        return False
    last_full = last_full or last
    days_since = (now.date() - last_full).days
    same_iso_week = now.isocalendar()[:2] == last_full.isocalendar()[:2]
    # Allow Wednesday UTC (any time) plus Thursday UTC rollover for heavy cron delays,
    # while preventing duplicate runs in the same ISO week or within 6 days.
    return now.weekday() in (2, 3) and not same_iso_week and days_since >= 6


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--rehearse", action="store_true", help="Replay saved data only, never publish")
    parser.add_argument("--probe", action="store_true", help="Live read-only connectivity check for one small market")
    args = parser.parse_args()
    import os
    if os.getenv("GITHUB_ACTIONS") != "true":
        raise StopRefresh("Use an isolated Actions checkout")
    meta = load(SNAPSHOT_FILE)
    before = load(PROPERTIES_FILE)
    now = datetime.now(timezone.utc)
    today = now.date()
    last = date.fromisoformat(meta["snapshot_date"])
    if args.rehearse:
        today = last + timedelta(days=7)
        baseline = meta.get("last_full_counts", meta["market_source_counts"])
        result = ScrapeResult([dict(p) for p in before], baseline, sum(baseline.values()))
        stage(result, before, meta, today.isoformat(), True)
        return
    if args.probe:
        result = collect(None, markets=["Camas, WA"], limit=5)
        saved = {p["url"]: p for p in before if p.get("city") == "Camas"}
        live = {p["url"]: p for p in result.listings}
        added = sum(1 for u in live if u not in saved)
        removed = sum(1 for u in saved if u not in live)
        price_changes = sum(1 for u, p in live.items() if u in saved and saved[u]["price"] != p["price"])
        summary = (
            f"Probe Camas, WA: {result.source_record_count} source records, "
            f"{len(live)} publishable (baseline {len(saved)}), "
            f"{result.duplicates_removed} duplicates, {dict(result.rejected)} rejected; "
            f"+{added} added, -{removed} absent, {price_changes} price changes."
        )
        print(summary)
        summary_file = os.getenv("GITHUB_STEP_SUMMARY")
        if summary_file:
            with open(summary_file, "a", encoding="utf-8") as fh:
                fh.write(summary + "\n")
        return
    scheduled = os.getenv("GITHUB_EVENT_NAME") == "schedule"
    last_full = date.fromisoformat(meta.get("last_full_date", meta["snapshot_date"]))
    if scheduled and not weekly_window(now, last, last_full):
        print("::notice::Outside the weekly collection window or already refreshed this week. Skipping.")
        output_file = os.getenv("GITHUB_OUTPUT")
        if output_file:
            with open(output_file, "a", encoding="utf-8") as fh:
                fh.write("skipped=true\n")
        return
    if today <= last:
        raise StopRefresh("Snapshot already published today or clock is behind")
    full = scheduled or (today - last_full).days >= 7
    since = None if full else (last - timedelta(days=1)).isoformat()
    # One weekly public bulk file, never a query per home. No redirects or retries.
    fiber_map = None
    if full:
        import httpx
        from coverage_data import FIBER_SOURCE, fiber_cells
        response = httpx.get(FIBER_SOURCE, timeout=45, follow_redirects=False)
        response.raise_for_status()
        fiber_map = response.text
        fiber_cells(fiber_map)  # validate before initiating listing requests
    result = collect(since)
    stage(result, before, meta, today.isoformat(), full, fiber_map)


if __name__ == "__main__":
    main()
