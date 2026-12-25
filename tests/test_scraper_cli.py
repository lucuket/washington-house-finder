"""Both refresh entry points must keep every browser representation current."""
import asyncio
import hashlib
import json
import re
import shutil
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path

import build_data_js
import compact_data
import scraper
import scraper_service as svc
import validate_data
from compact_data import unpack_listings
from conftest import make_listing
from datastore import BASE_DIR


def test_cli_refresh_rebuilds_both_bundles(make_store, monkeypatch, tmp_path):
    store = make_store([make_listing(id="original"),
                        make_listing(id="gone", url="https://x/old", source_listing_id="123")])
    bundle = tmp_path / "data.js"
    compact = tmp_path / "compact.json"
    monkeypatch.setattr(scraper, "PropertyStore", lambda: store)
    monkeypatch.setattr(scraper, "DATA_JS_FILE", str(bundle))
    monkeypatch.setattr(scraper, "COMPACT_FILE", str(compact))

    async def collect(*args, **kwargs):
        return svc.ScrapeResult([make_listing(id="new", url="https://x/new")],
                                inactive_listings={("https://x/old", "123")})

    monkeypatch.setattr(scraper, "run_live_scraper_detailed", collect)
    assert asyncio.run(scraper.refresh(scraper.build_parser().parse_args([]))) == 0
    rows = json.loads(open(store.properties_file, encoding="utf-8").read())
    assert {row['id'] for row in rows} == {'original', 'new'}
    assert unpack_listings(json.loads(compact.read_text(encoding="utf-8"))) == rows
    assert json.loads(bundle.read_text(encoding="utf-8").removeprefix("window.WASHINGTON_PROPERTIES = ").removesuffix(";")) == rows


def _digest(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def test_cli_snapshot_end_to_end_with_mocked_scraper(monkeypatch, tmp_path):
    """`scraper.py --snapshot` against tmp_path copies of every published file.

    Real `properties.json` / `data.js` / `properties.compact.json` /
    `data/listing_snapshot.json` / `index.html` are copied into tmp_path and
    every path the refresh touches is redirected there, so the real files
    must be byte-for-byte unchanged afterwards.
    """
    today_date = datetime.now(timezone.utc).date()
    today = today_date.isoformat()
    stamp = today.replace("-", "")

    real_files = {
        "properties": Path(BASE_DIR) / "properties.json",
        "data_js": Path(BASE_DIR) / "data.js",
        "compact": Path(BASE_DIR) / "properties.compact.json",
        "snapshot": Path(BASE_DIR) / "data" / "listing_snapshot.json",
        "index": Path(BASE_DIR) / "index.html",
    }
    digests_before = {name: _digest(path) for name, path in real_files.items()}

    copies = {name: tmp_path / path.name for name, path in real_files.items()}
    for src, dst in zip(real_files.values(), copies.values()):
        shutil.copyfile(src, dst)
    assert all(p.exists() for p in copies.values())

    app_js_token = re.search(r'app\.js\?v=[^"\']+', copies["index"].read_text(encoding="utf-8")).group(0)

    # Seed the tmp properties.json copy with a small dataset: one listing the
    # snapshot keeps (with user research) and one it drops.
    seed = [
        make_listing(id="keep", url="https://x/keep", source_property_id="123",
                     snapshot_date=today, city="Spokane"),
        make_listing(id="old", url="https://x/old", snapshot_date=today, city="Spokane"),
    ]
    copies["properties"].write_text(json.dumps(seed), encoding="utf-8")

    from datastore import PropertyStore
    store = PropertyStore(str(copies["properties"]), str(tmp_path / "data" / "user_state.json"))
    store.load()
    store.update_user("keep", rating=4, favorite=True, user_notes="cli keep")

    monkeypatch.setattr(scraper, "PropertyStore", lambda: store)
    monkeypatch.setattr(scraper, "DATA_JS_FILE", str(copies["data_js"]))
    monkeypatch.setattr(scraper, "COMPACT_FILE", str(copies["compact"]))
    monkeypatch.setattr(scraper, "SNAPSHOT_FILE", str(copies["snapshot"]))
    monkeypatch.setattr(scraper, "INDEX_FILE", str(copies["index"]))
    # Redirect the (real) repository validation at the tmp copies too: bundle
    # checks take an explicit path (their defaults are bound at def time),
    # and the snapshot/index checks read module globals.
    monkeypatch.setattr(validate_data, "SNAPSHOT_FILE", str(copies["snapshot"]))
    monkeypatch.setattr(validate_data, "INDEX_FILE", str(copies["index"]))
    monkeypatch.setattr(validate_data, "BROADBAND_FILE", str(tmp_path / "no_broadband.json"))
    monkeypatch.setattr(validate_data, "is_current",
                        lambda listings: build_data_js.is_current(listings, path=str(copies["data_js"])))
    monkeypatch.setattr(validate_data, "is_compact_current",
                        lambda listings: compact_data.is_compact_current(listings, path=str(copies["compact"])))

    seen = {}

    async def collect(criteria, log, progress, **kwargs):
        seen["criteria"] = criteria
        seen.update(kwargs)
        return svc.ScrapeResult(
            listings=[
                make_listing(id="ignored", url="https://x/keep", price=390000,
                             source_property_id="123", snapshot_date=today,
                             hoa=0, unknown_fields=["hoa"]),
                make_listing(id="newprop", url="https://x/new", price=250000,
                             city="Tacoma", snapshot_date=today),
            ],
            market_source_counts={"Spokane": 2},
            source_record_count=3,
            duplicates_removed=1,
            rejected=Counter({"missing_core_data": 1}),
            source_version="9.9.9",
        )

    monkeypatch.setattr(scraper, "run_live_scraper_detailed", collect)

    args = scraper.build_parser().parse_args(["--snapshot", "--markets", "Spokane, WA"])
    assert args.snapshot is True
    assert asyncio.run(scraper.refresh(args)) == 0

    assert seen["mode"] == "snapshot" and seen["delay_seconds"] == 4.0
    assert seen["criteria"]["mode"] == "snapshot"
    assert seen["criteria"]["price_min"] == 200000 and seen["criteria"]["price_max"] == 750000

    # Dataset replaced: previous ID + research preserved on the URL/source match.
    assert [p["id"] for p in store.all()] == ["keep", "newprop"]  # sorted by (city, ...)
    kept = store.get("keep")
    assert kept["price"] == 390000
    assert (kept["rating"], kept["favorite"], kept["user_notes"]) == (4, True, "cli keep")

    # Browser bundles in tmp now match the publishable tmp properties.json.
    rows = json.loads(copies["properties"].read_text(encoding="utf-8"))
    assert [r["id"] for r in rows] == ["keep", "newprop"]
    assert all(r["favorite"] is False and r["user_notes"] == "" for r in rows)
    assert json.loads(copies["data_js"].read_text(encoding="utf-8")
                      .removeprefix("window.WASHINGTON_PROPERTIES = ").removesuffix(";")) == rows
    assert unpack_listings(json.loads(copies["compact"].read_text(encoding="utf-8"))) == rows

    # Snapshot metadata landed in the tmp copy with the scrape accounting.
    snapshot = json.loads(copies["snapshot"].read_text(encoding="utf-8"))
    assert snapshot["snapshot_date"] == today and snapshot["listing_count"] == 2
    assert snapshot["previous_listing_count"] == 2 and snapshot["previous_ids_preserved"] == 1
    assert snapshot["source_record_count"] == 3 and snapshot["duplicate_records_removed"] == 1
    assert snapshot["rejected"] == {"missing_core_data": 1}
    assert snapshot["market_source_counts"] == {"Spokane": 2}
    assert snapshot["query"]["cities"] == ["Spokane"]
    assert snapshot["unknown_field_counts"] == {"hoa": 1}
    assert snapshot["source"].endswith("9.9.9")

    # index.html copy: data tokens + notice synced to today, app.js untouched.
    html = copies["index"].read_text(encoding="utf-8")
    assert f"data.js?v={stamp}" in html
    assert f"properties.compact.json?v={stamp}" in html
    assert app_js_token in html
    assert f"Listing snapshot refreshed {today_date.strftime('%B')} {today_date.day}, {today_date.year}" in html

    # Nothing in the real repository was written.
    assert {name: _digest(path) for name, path in real_files.items()} == digests_before
