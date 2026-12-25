"""Snapshot-mode pipeline: replace(), snapshot_sync, detailed scraper, CLI, validator."""
import asyncio
import json
import sys
import types
from collections import Counter
from datetime import datetime, timezone

import pytest

import scraper
import scraper_service as svc
import validate_data
from build_data_js import publish_bundles
from compact_data import unpack_listings
from conftest import make_listing
from datastore import publishable_listings
from models import SearchCriteria
from snapshot_sync import build_snapshot_metadata, sync_index_snapshot, write_listing_snapshot

SNAPSHOT_CRITERIA = SearchCriteria.snapshot_preset().model_dump()


def snapshot_row(**overrides):
    row = {
        "property_url": "https://www.realtor.com/realestateandhomes-detail/abc",
        "street": "100 Main St", "city": "spokane", "state": "WA", "zip_code": "99201",
        "list_price": 400000, "sqft": 1600, "beds": 3, "full_baths": 2, "half_baths": 0,
        "year_built": 1999, "lot_sqft": 8000, "hoa_fee": 0, "parking_garage": 2,
        "style": "SINGLE_FAMILY", "status": "FOR_SALE", "mls_status": "Active",
        "description": "Nice home.", "primary_photo": "https://img/1.jpg",
        "alt_photos": [], "latitude": 47.6, "longitude": -117.4,
        "property_id": "123", "listing_id": "456",
        "last_update_date": datetime(2026, 10, 19, 7, 22, 9, tzinfo=timezone.utc),
    }
    row.update(overrides)
    return row


# -- models --------------------------------------------------------------------

def test_strict_defaults_unchanged_and_snapshot_preset():
    strict = SearchCriteria()
    assert strict.mode == "strict"
    assert (strict.price_min, strict.price_max, strict.sqft_min, strict.sqft_max) == (350000, 500000, 1200, 2000)
    assert (strict.beds_min, strict.baths_min, strict.hoa_max) == (2, 1.0, 50)
    assert (strict.lot_size_min, strict.garage_min, strict.year_built_min) == (6500, 2, 1980)

    snap = SearchCriteria.snapshot_preset()
    assert snap.mode == "snapshot"
    assert (snap.price_min, snap.price_max) == (200000, 750000)
    assert (snap.sqft_min, snap.sqft_max) == (0, 1000000)
    assert (snap.beds_min, snap.baths_min, snap.hoa_max) == (0, 0.0, 1000000)
    assert (snap.lot_size_min, snap.garage_min, snap.year_built_min) == (0, 0, 0)
    assert svc.SNAPSHOT_PRICE_MIN == 200000 and svc.SNAPSHOT_PRICE_MAX == 750000
    assert svc.SNAPSHOT_RESULT_LIMIT == 10000
    assert svc.SNAPSHOT_MARKETS[0] == "Bothell, WA" and len(svc.SNAPSHOT_MARKETS) == 20


def test_resolve_markets_snapshot():
    assert svc.resolve_markets("snapshot") == svc.SNAPSHOT_MARKETS
    assert svc.resolve_markets("Washington", mode="snapshot") == svc.SNAPSHOT_MARKETS
    assert svc.resolve_markets("washington") == svc.DEFAULT_MARKETS
    assert svc.resolve_markets("Tacoma, WA", mode="snapshot") == ["Tacoma, WA"]


# -- evaluate_row snapshot mode -------------------------------------------------

def test_snapshot_row_accepts_missing_specs_as_unknown():
    listing, reason = svc.evaluate_row(
        snapshot_row(beds=None, full_baths=None, half_baths=None, lot_sqft=float("nan"),
                     year_built=0, hoa_fee=None, parking_garage=None,
                     description="Attached 2-car garage."),
        SNAPSHOT_CRITERIA, snapshot_date="2026-10-28", mode="snapshot")
    assert reason == "" and listing is not None
    assert set(listing["unknown_fields"]) == {"beds", "baths", "lot_sqft", "year_built", "hoa", "garage"}
    assert listing["garage"] == 0  # never guessed from description text
    assert listing["baths"] == 0 and listing["source_updated_at"] == "2026-10-19T07:22:09.000Z"


def test_snapshot_reported_zero_and_negative_handling():
    listing, _ = svc.evaluate_row(
        snapshot_row(beds=0, hoa_fee=0, parking_garage=0, lot_sqft=0),
        SNAPSHOT_CRITERIA, mode="snapshot")
    assert listing["unknown_fields"] == []  # reported zeros are known
    assert listing["baths"] == 2 and isinstance(listing["baths"], int)

    listing, _ = svc.evaluate_row(snapshot_row(hoa_fee=-5, parking_garage=-1, beds=-2),
                                  SNAPSHOT_CRITERIA, mode="snapshot")
    assert {"hoa", "garage", "beds"} <= set(listing["unknown_fields"])

    listing, _ = svc.evaluate_row(snapshot_row(full_baths=2, half_baths=1),
                                  SNAPSHOT_CRITERIA, mode="snapshot")
    assert listing["baths"] == 2.5


@pytest.mark.parametrize("overrides, reason", [
    ({"status": "SOLD"}, "not_active"),
    ({"list_price": None}, "missing_core_data"),
    ({"list_price": 0}, "missing_core_data"),
    ({"sqft": 0}, "missing_core_data"),
    ({"sqft": None}, "missing_core_data"),
    ({"property_url": ""}, "missing_core_data"),
    ({"list_price": 900000}, "price"),
    ({"list_price": 100000}, "price"),
    ({"style": "CONDOS"}, "property_type"),
    ({"street": "55 Oak Ave Unit 4"}, "property_type"),
])
def test_snapshot_rejections(overrides, reason):
    listing, got = svc.evaluate_row(snapshot_row(**overrides), SNAPSHOT_CRITERIA, mode="snapshot")
    assert listing is None and got == reason


def test_snapshot_mode_from_criteria_and_source_updated_at_formats():
    listing, _ = svc.evaluate_row(
        snapshot_row(last_update_date="2026-10-19T09:22:09+02:00"), SNAPSHOT_CRITERIA)
    assert listing["source_updated_at"] == "2026-10-19T07:22:09.000Z"
    listing, _ = svc.evaluate_row(snapshot_row(last_update_date="garbage"), SNAPSHOT_CRITERIA)
    assert "source_updated_at" not in listing
    assert svc._format_source_updated_at(None) == ""
    assert svc._format_source_updated_at(float("nan")) == ""


# -- PropertyStore.replace -------------------------------------------------------

def test_replace_preserves_identity_research_dedupes_and_sorts(make_store):
    a = make_listing(id="prop_a", url="https://x/a", city="Tacoma", address="9 Zed St",
                     price=300000, source_property_id="111")
    b = make_listing(id="prop_b", url="https://x/b", city="Spokane", address="1 A St",
                     price=400000, source_property_id="222")
    c = make_listing(id="prop_c", url="https://x/c", city="Spokane", address="2 B St",
                     price=350000, source_property_id="333")
    store = make_store([a, b, c])
    store.update_user("prop_a", rating=5, favorite=True, user_notes="keep a")
    store.update_user("prop_b", rating=3, user_notes="keep b")

    result = store.replace([
        make_listing(id="ignored", url="https://x/a", city="Tacoma", address="9 Zed St",
                     price=290000, source_property_id="111"),                      # URL match
        make_listing(id="ignored2", url="https://x/b-changed", city="Spokane",
                     address="1 A St", price=410000, source_property_id="222"),   # source-id match
        make_listing(id="prop_new", url="https://x/new", city="Spokane", address="0 New St",
                     price=200000, source_property_id="999"),                      # added
        make_listing(id="dup", url="https://x/new", city="Spokane", address="0 New St",
                     price=200000, source_property_id="999"),                      # duplicate URL
        make_listing(id="nourl", url="", source_property_id="000"),                # skipped
    ])
    assert (result.total, result.added, result.updated) == (3, 1, 2)
    assert result.previous_count == 3 and result.previous_ids_preserved == 2
    assert [p["id"] for p in store.all()] == ["prop_new", "prop_b", "prop_a"]  # sorted, c dropped
    assert store.get("prop_a")["price"] == 290000 and store.get("prop_a")["user_notes"] == "keep a"
    assert store.get("prop_b")["rating"] == 3
    on_disk = json.load(open(store.properties_file, encoding="utf-8"))
    assert [p["id"] for p in on_disk] == ["prop_new", "prop_b", "prop_a"]
    assert all(p["favorite"] is False and p["user_notes"] == "" for p in on_disk)


# -- snapshot_sync ----------------------------------------------------------------

def _metadata(listings):
    return build_snapshot_metadata(
        listings, snapshot_date="2026-11-05", source="Realtor.com via HomeHarvest 0.8.18",
        cities=["Spokane, WA", "Tacoma"], price_min=200000, price_max=750000,
        market_source_counts={"Spokane": 3, "Tacoma": 1}, source_record_count=5,
        previous_listing_count=2, previous_ids_preserved=1,
        rejected=Counter({"missing_core_data": 1}), duplicate_records_removed=1,
        retrieved_at="2026-11-05T00:00:00+00:00")


def test_build_and_write_snapshot_metadata(tmp_path):
    listings = [make_listing(unknown_fields=["hoa", "garage"]), make_listing(id="b", unknown_fields=["hoa"])]
    meta = _metadata(listings)
    assert meta["query"] == {"cities": ["Spokane", "Tacoma"], "price_min": 200000,
                             "price_max": 750000, "property_type": "single_family",
                             "listing_type": "for_sale", "exclude_pending": True}
    assert meta["listing_count"] == 2 and meta["unknown_field_counts"] == {"hoa": 2, "garage": 1}
    assert meta["rejected"] == {"missing_core_data": 1}

    path = tmp_path / "listing_snapshot.json"
    write_listing_snapshot(meta, path=str(path))
    assert json.loads(path.read_text(encoding="utf-8")) == meta


def test_sync_index_snapshot_only_touches_data_tokens(tmp_path):
    html = (
        '<link href="theme.css?v=20261120-overhaul2">'
        '<link href="styles.css?v=20261120-overhaul2">'
        "<script>const url = 'properties.compact.json?v=20261028';</script>"
        '<p class="dataset-notice">Listing snapshot refreshed October 28, 2026: 20 Washington '
        'markets, $200k–$750k single-family homes. Verify current price and availability at the '
        'source. Unreported specifications are marked Unknown. *Payment estimates assume $0 when '
        'HOA dues are unknown.</p>'
        '<script defer src="app.js?v=20261120-overhaul2" data-listings-fallback="data.js?v=20261028"></script>'
    )
    index = tmp_path / "index.html"
    index.write_text(html, encoding="utf-8")
    assert sync_index_snapshot(str(index), snapshot_date="2026-11-05", market_count=21,
                               price_min=250000, price_max=700000) is True
    out = index.read_text(encoding="utf-8")
    assert "properties.compact.json?v=20261105" in out
    assert 'data-listings-fallback="data.js?v=20261105"' in out
    assert "app.js?v=20261120-overhaul2" in out
    assert "theme.css?v=20261120-overhaul2" in out and "styles.css?v=20261120-overhaul2" in out
    assert ('<p class="dataset-notice">Listing snapshot refreshed November 5, 2026: 21 Washington '
            'markets, $250k–$700k single-family homes. Verify current price and availability at the '
            'source. Unreported specifications are marked Unknown. *Payment estimates assume $0 '
            'when HOA dues are unknown.</p>') in out
    assert sync_index_snapshot(str(index), snapshot_date="2026-11-05", market_count=21,
                               price_min=250000, price_max=700000) is False  # already in sync


# -- publish helpers ---------------------------------------------------------------

def test_publishable_listings_and_publish_bundles(tmp_path):
    rows = publishable_listings([make_listing(rating=4, favorite=True, user_notes="private")])
    assert (rows[0]["rating"], rows[0]["favorite"], rows[0]["user_notes"]) == (0, False, "")

    data_js, compact = tmp_path / "data.js", tmp_path / "compact.json"
    sizes = publish_bundles(rows, data_js_file=str(data_js), compact_file=str(compact))
    assert sizes == (data_js.stat().st_size, compact.stat().st_size)
    assert unpack_listings(json.loads(compact.read_text(encoding="utf-8"))) == rows


# -- run_live_scraper_detailed ------------------------------------------------------

class _FakeFrame:
    """Minimal DataFrame stand-in (used only when pandas is unavailable)."""

    def __init__(self, rows):
        self._rows = list(rows)
        self.columns = list(self._rows[0]) if self._rows else []

    @property
    def empty(self):
        return not self._rows

    def __len__(self):
        return len(self._rows)

    def to_dict(self, orient):
        return [dict(r) for r in self._rows]

    def drop_duplicates(self, subset):
        seen, out = set(), []
        for r in self._rows:
            key = tuple(r.get(c) for c in subset)
            if key not in seen:
                seen.add(key)
                out.append(r)
        return _FakeFrame(out)


@pytest.mark.parametrize("installed_version", ["", "2.1.0"])
def test_run_live_scraper_detailed_snapshot(monkeypatch, installed_version):
    from importlib import metadata
    original_version = metadata.version
    def version(name):
        if name != "homeharvest":
            return original_version(name)
        if not installed_version:
            raise metadata.PackageNotFoundError(name)
        return installed_version
    monkeypatch.setattr(metadata, "version", version)
    try:
        import pandas as pd
        frame = pd.DataFrame
    except ImportError:
        fake = types.ModuleType("pandas")
        fake.DataFrame = _FakeFrame
        fake.concat = lambda frames, ignore_index=True: _FakeFrame(
            [r for f in frames for r in f._rows])
        monkeypatch.setitem(sys.modules, "pandas", fake)
        frame = _FakeFrame
    monkeypatch.setenv(svc.AUTHORIZATION_ENV, "yes")
    calls = []

    def scrape_property(**kwargs):
        calls.append(kwargs)
        if kwargs["location"] == "Spokane, WA":
            return frame([snapshot_row(), snapshot_row(property_url="https://r/2", hoa_fee=None)])
        return frame([snapshot_row(), snapshot_row(property_url="https://r/3", sqft=None)])

    module = types.ModuleType("homeharvest")
    module.scrape_property = scrape_property  # no __version__
    monkeypatch.setitem(sys.modules, "homeharvest", module)

    logs = []
    result = asyncio.run(svc.run_live_scraper_detailed(
        SNAPSHOT_CRITERIA, logs.append, lambda p, m: None,
        markets=["Spokane, WA", "Tacoma, WA"], delay_seconds=0, mode="snapshot"))
    assert len(result.listings) == 2
    assert result.market_source_counts == {"Spokane": 2, "Tacoma": 2}
    assert result.source_record_count == 4 and result.duplicates_removed == 1
    assert result.rejected == Counter({"missing_core_data": 1})
    assert result.source_version == installed_version
    assert "past_days" not in calls[0] and calls[0]["limit"] == svc.SNAPSHOT_RESULT_LIMIT
    # Wrapper stays a plain list for existing callers.
    assert asyncio.run(svc.run_live_scraper(
        SNAPSHOT_CRITERIA, lambda m: None, lambda p, m: None,
        markets=["Spokane, WA"], delay_seconds=0, mode="snapshot"))[0]["price"] == 400000


# -- scraper.py --snapshot ------------------------------------------------------------

def test_cli_snapshot_replaces_publishes_and_validates(make_store, monkeypatch, tmp_path):
    store = make_store([make_listing(id="old", url="https://x/old"),
                        make_listing(id="keep", url="https://x/keep", source_property_id="123")])
    monkeypatch.setattr(scraper, "PropertyStore", lambda: store)
    monkeypatch.setattr(scraper, "DATA_JS_FILE", str(tmp_path / "data.js"))
    monkeypatch.setattr(scraper, "COMPACT_FILE", str(tmp_path / "compact.json"))
    monkeypatch.setattr(scraper, "SNAPSHOT_FILE", str(tmp_path / "listing_snapshot.json"))
    index = tmp_path / "index.html"
    index.write_text(
        "<script>const url = 'properties.compact.json?v=20261028';</script>"
        '<p class="dataset-notice">old</p>'
        '<script src="app.js?v=keepme" data-listings-fallback="data.js?v=20261028"></script>',
        encoding="utf-8")
    monkeypatch.setattr(scraper, "INDEX_FILE", str(index))
    monkeypatch.setattr(validate_data, "check_repository", lambda listings: ([], []))

    seen = {}

    async def collect(criteria, log, progress, **kwargs):
        seen.update(kwargs)
        seen["criteria"] = criteria
        return svc.ScrapeResult(
            listings=[make_listing(id="whatever", url="https://x/keep", source_property_id="123")],
            market_source_counts={"Spokane": 1}, source_record_count=1,
            duplicates_removed=0, rejected=Counter(), source_version="0.8.18")

    monkeypatch.setattr(scraper, "run_live_scraper_detailed", collect)
    args = scraper.build_parser().parse_args(["--snapshot", "--markets", "Spokane, WA"])
    assert args.snapshot is True

    assert asyncio.run(scraper.refresh(args)) == 0
    assert seen["mode"] == "snapshot" and seen["delay_seconds"] == 4.0
    assert seen["criteria"]["price_min"] == 200000 and seen["criteria"]["mode"] == "snapshot"
    assert [p["id"] for p in store.all()] == ["keep"]  # replaced, previous ID preserved

    snapshot = json.loads((tmp_path / "listing_snapshot.json").read_text(encoding="utf-8"))
    assert snapshot["listing_count"] == 1 and snapshot["previous_listing_count"] == 2
    assert snapshot["previous_ids_preserved"] == 1 and snapshot["source"] == "Realtor.com via HomeHarvest 0.8.18"
    out = index.read_text(encoding="utf-8")
    assert "app.js?v=keepme" in out and out.count("compact.json?v=") == 1
    assert "data.js?v=" + snapshot["snapshot_date"].replace("-", "") in out


# -- validate_data --json / --strict ----------------------------------------------------

@pytest.fixture
def warn_only_repo(tmp_path, monkeypatch):
    props = tmp_path / "properties.json"
    props.write_text(json.dumps([make_listing(photos=[], latitude=None, longitude=None)]),
                     encoding="utf-8")
    monkeypatch.setattr(validate_data, "PROPERTIES_FILE", str(props))
    monkeypatch.setattr(validate_data, "check_repository", lambda listings: ([], []))
    return props


def test_validate_data_strict_and_default(warn_only_repo):
    assert validate_data.main([]) == 0
    assert validate_data.main(["--strict"]) == 1


def test_validate_data_json(warn_only_repo, capsys):
    assert validate_data.main(["--json"]) == 0
    payload = json.loads(capsys.readouterr().out)
    assert payload["error_count"] == 0 and payload["warning_count"] >= 2
    assert payload["listings"] == 1 and payload["listing_count"] == 1 and payload["ok"] is True

    assert validate_data.main(["--json", "--strict"]) == 1
    assert json.loads(capsys.readouterr().out)["ok"] is False


def test_publish_merged_refresh_synchronizes_all_artifacts_and_preserves_unseen_dates(make_store, tmp_path):
    from snapshot_sync import publish_merged_refresh

    before = [
        make_listing(id="unseen", url="https://x/unseen", price=350000,
                     snapshot_date="2026-12-10", last_observed="2026-12-10"),
        make_listing(id="changed", url="https://x/changed", price=420000,
                     source_property_id="SP-1", snapshot_date="2026-12-10", last_observed="2026-12-10"),
    ]
    store = make_store(before)
    data_js = tmp_path / "data.js"
    compact = tmp_path / "properties.compact.json"
    snapshot = tmp_path / "listing_snapshot.json"
    events = tmp_path / "listing_events.json"
    prev_prices = tmp_path / "previous-prices.js"
    index = tmp_path / "index.html"

    snapshot.write_text(json.dumps({
        "snapshot_date": "2026-12-10",
        "listing_count": 2,
        "query": {"cities": ["Spokane"], "price_min": 200000, "price_max": 750000},
        "market_source_counts": {"Spokane": 2},
    }), encoding="utf-8")
    events.write_text("{}", encoding="utf-8")
    prev_prices.write_text("window.WHS_PREVIOUS = {};\n", encoding="utf-8")
    index.write_text(
        "<script>const url = 'properties.compact.json?v=20261210';</script>"
        '<p class="dataset-notice">old</p>'
        '<script defer src="previous-prices.js?v=20261210"></script>'
        '<script defer src="app.js?v=keep" data-listings-fallback="data.js?v=20261210"></script>',
        encoding="utf-8",
    )

    result = publish_merged_refresh(
        store,
        [
            make_listing(id="ignored", url="https://x/changed-new-url", price=399000,
                         source_property_id="SP-1", snapshot_date="2026-12-17"),
            make_listing(id="added", url="https://x/added", price=310000, snapshot_date="2026-12-17"),
        ],
        data_js_file=str(data_js),
        compact_file=str(compact),
        snapshot_file=str(snapshot),
        index_file=str(index),
        events_file=str(events),
        previous_prices_file=str(prev_prices),
        snapshot_date="2026-12-17",
    )

    assert (result.added, result.updated, result.removed) == (1, 1, 0)
    assert store.get("unseen")["last_observed"] == "2026-12-10"
    assert store.get("unseen")["snapshot_date"] == "2026-12-17"
    assert store.get("changed")["last_observed"] == "2026-12-17"
    assert store.get("changed")["price"] == 399000
    assert store.get("added")["last_observed"] == "2026-12-17"

    meta = json.loads(snapshot.read_text(encoding="utf-8"))
    assert meta["listing_count"] == 3 and meta["snapshot_date"] == "2026-12-17"
    assert meta["refresh_mode"] == "incremental" and meta["last_full_date"] == "2026-12-10"

    history = json.loads(events.read_text(encoding="utf-8"))
    assert history["changed"][-1] == ["2026-12-17", "price changed", 399000]
    assert history["added"][-1] == ["2026-12-17", "added", 310000]

    html = index.read_text(encoding="utf-8")
    assert "properties.compact.json?v=20261217" in html
    assert 'data-listings-fallback="data.js?v=20261217"' in html
    assert "previous-prices.js?v=20261217" in html
    assert "Listing snapshot refreshed December 17, 2026:" in html
    assert '"date":"2026-12-10"' in prev_prices.read_text(encoding="utf-8")


def test_daily_refresh_stage_validates_before_writing_properties(tmp_path, monkeypatch):
    import daily_refresh

    before = [
        make_listing(id=f"p{i}", url=f"https://x/{i}", city="Spokane",
                     snapshot_date="2026-12-10", last_observed="2026-12-10")
        for i in range(10)
    ]
    props = tmp_path / "properties.json"
    props.write_text(json.dumps(before), encoding="utf-8")
    original_bytes = props.read_bytes()

    real_store_cls = daily_refresh.PropertyStore
    monkeypatch.setattr(
        daily_refresh,
        "PropertyStore",
        lambda *args, **kwargs: real_store_cls(str(props), str(tmp_path / "state.json")),
    )
    monkeypatch.setattr(daily_refresh, "ISOLATED_STATE_FILE", tmp_path / "isolated.json")

    meta = {"snapshot_date": "2026-12-10", "market_source_counts": {"Spokane": 10}}
    bad_result = svc.ScrapeResult(
        listings=[make_listing(id=f"new{i}", url=f"https://y/{i}", city="Spokane") for i in range(10)],
        market_source_counts={"Spokane": 10},
        source_record_count=10,
    )
    with pytest.raises(daily_refresh.StopRefresh, match="Large inventory or ID change"):
        daily_refresh.stage(bad_result, before, meta, "2026-12-17", full=True)
    assert props.read_bytes() == original_bytes
