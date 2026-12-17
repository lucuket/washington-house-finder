"""Integrity checks against the real shipped dataset."""
import json
from collections import Counter

import pytest

import validate_data
from build_data_js import is_current
from datastore import PROPERTIES_FILE, normalize_property
from snapshot_sync import SNAPSHOT_NOTE, build_snapshot_metadata, sync_index_snapshot
from conftest import make_listing


@pytest.fixture(scope="module")
def listings():
    with open(PROPERTIES_FILE, encoding="utf-8") as handle:
        return json.load(handle)


def test_dataset_has_no_errors(listings):
    errors, _ = validate_data.check_dataset(listings)
    assert errors == []


def test_repository_consistency(listings):
    errors, _ = validate_data.check_repository(listings)
    assert errors == []


@pytest.mark.parametrize("snapshot", [[], [1], None, {"listing_count": 1, "snapshot_date": None},
                                     {"listing_count": 1, "snapshot_date": "wrong"}])
def test_invalid_metadata_returns_structured_errors(snapshot, tmp_path, monkeypatch, capsys):
    for key, value in [("SNAPSHOT_FILE", snapshot), ("BROADBAND_FILE", None),
                       ("PROPERTIES_FILE", [make_listing()])]:
        path = tmp_path / key
        path.write_text(json.dumps(value), encoding="utf-8")
        monkeypatch.setattr(validate_data, key, str(path))
    monkeypatch.setattr(validate_data, "is_current", lambda rows: True)
    monkeypatch.setattr(validate_data, "is_compact_current", lambda rows: True)
    assert validate_data.main(["--json"]) == 1
    payload = json.loads(capsys.readouterr().out)
    assert not payload["ok"] and payload["error_count"] == 2
    assert "snapshot" in payload["errors"][0].lower()
    assert "BROADBAND_FILE" in payload["errors"][1]


def test_ui_release_versions_are_independent_but_stale_data_tokens_still_fail(listings, tmp_path, monkeypatch):
    import re
    from pathlib import Path
    html = Path(validate_data.INDEX_FILE).read_text(encoding="utf-8")
    index = tmp_path / "index.html"
    index.write_text(re.sub(r"app\.js\?v=[^\"]+", "app.js?v=20300101", html), encoding="utf-8")
    monkeypatch.setattr(validate_data, "INDEX_FILE", str(index))
    assert validate_data.check_repository(listings)[0] == []
    index.write_text(re.sub(r"data\.js\?v=\d{8}", "data.js?v=19990101", html), encoding="utf-8")
    assert any("cache-busting tokens" in error for error in validate_data.check_repository(listings)[0])


def test_data_js_matches_properties_json(listings):
    assert is_current(listings)


def test_normalization_is_lossless_on_real_data(listings):
    """The API layer must never alter published listing data."""
    for p in listings:
        assert normalize_property(p) == p, p["id"]


# -- validator unit tests ------------------------------------------------------

def test_validator_flags_problems():
    bad = [
        make_listing(id="dup"),
        make_listing(id="dup", url="https://x/other"),
        make_listing(id="u", url="https://x/u", unknown_fields=["hoa"], hoa=25),
        make_listing(id="c", url="https://x/c", latitude=10.0, longitude=-117.0),
        make_listing(id="h", url="https://x/h", latitude=47.0, longitude=None),
        make_listing(id="p", url="ftp://x/p", price=0),
        "not an object",
    ]
    errors, _ = validate_data.check_dataset(bad)
    text = "\n".join(errors)
    for needle in ("duplicate id dup", "flagged unknown", "outside Washington",
                   "set together", "non-positive price", "not http(s)", "not an object"):
        assert needle in text, needle


def test_validator_accepts_clean_listing():
    errors, warnings = validate_data.check_dataset([make_listing()])
    assert errors == [] and warnings == []


@pytest.mark.parametrize("rows", [[], [make_listing(user_notes="private")],
                                  [make_listing(favorite=True)], [make_listing(rating=3)]])
def test_invalid_publication_never_replaces_bundles(tmp_path, rows):
    from build_data_js import publish_bundles
    bundle = tmp_path / "data.js"
    compact = tmp_path / "compact.json"
    bundle.write_text("original", encoding="utf-8")
    assert validate_data.check_dataset(rows)[0]
    with pytest.raises(ValueError):
        publish_bundles(rows, data_js_file=str(bundle), compact_file=str(compact))
    assert bundle.read_text(encoding="utf-8") == "original" and not compact.exists()

# -- snapshot_sync ------------------------------------------------------------------

def test_build_snapshot_metadata():
    listings = [
        make_listing(id="a", unknown_fields=["hoa", "garage"]),
        make_listing(id="b", url="https://x/b", unknown_fields=["hoa"]),
        make_listing(id="c", url="https://x/c", unknown_fields=[]),
    ]
    meta = build_snapshot_metadata(
        listings,
        snapshot_date="2026-11-05",
        source="Realtor.com via HomeHarvest 9.9.9",
        cities=["Spokane, WA", "Tacoma", "  Everett, WA  "],
        price_min=200000,
        price_max=750000,
        market_source_counts={"Spokane": 3, "Tacoma": 1},
        source_record_count=5,
        previous_listing_count=2,
        previous_ids_preserved=1,
        rejected=Counter({"missing_core_data": 1, "price": 2}),
        duplicate_records_removed=1,
        retrieved_at="2026-11-05T12:00:00+00:00",
    )
    assert meta == {
        "snapshot_date": "2026-11-05",
        "retrieved_at": "2026-11-05T12:00:00+00:00",
        "source": "Realtor.com via HomeHarvest 9.9.9",
        "query": {
            "cities": ["Spokane", "Tacoma", "Everett"],  # ", WA" stripped
            "price_min": 200000,
            "price_max": 750000,
            "property_type": "single_family",
            "listing_type": "for_sale",
            "exclude_pending": True,
        },
        "market_source_counts": {"Spokane": 3, "Tacoma": 1},
        "source_record_count": 5,
        "listing_count": 3,
        "previous_listing_count": 2,
        "previous_ids_preserved": 1,
        "rejected": {"missing_core_data": 1, "price": 2},  # Counter serialised to plain ints
        "duplicate_records_removed": 1,
        "unknown_field_counts": {"hoa": 2, "garage": 1},
        "note": SNAPSHOT_NOTE,
    }


def test_sync_index_snapshot_updates_data_tokens_and_notice_only(tmp_path):
    html = (
        '<link href="theme.css?v=20261120-overhaul2">'
        '<link href="styles.css?v=20261120-overhaul2">'
        "<script>const url = 'properties.compact.json?v=20261028';</script>"
        '<p class="dataset-notice">Listing snapshot refreshed October 28, 2026: 20 Washington '
        'markets, $200k–$750k single-family homes. Verify current price and availability at the '
        'source. Unreported specifications are marked Unknown. *Payment estimates assume $0 when '
        'HOA dues are unknown.</p>'
        '<script defer src="app.js?v=20261120-overhaul2" '
        'data-listings-fallback="data.js?v=20261028"></script>'
    )
    index = tmp_path / "index.html"
    index.write_text(html, encoding="utf-8")

    assert sync_index_snapshot(str(index), snapshot_date="2026-11-05", market_count=20,
                               price_min=200000, price_max=750000) is True
    out = index.read_text(encoding="utf-8")
    assert "properties.compact.json?v=20261105" in out
    assert 'data-listings-fallback="data.js?v=20261105"' in out
    assert "20261028" not in out  # stale data tokens are gone
    expected_notice = (
        '<p class="dataset-notice">Listing snapshot refreshed November 5, 2026: 20 Washington '
        'markets, $200k–$750k single-family homes. Verify current price and availability at the '
        'source. Unreported specifications are marked Unknown. *Payment estimates assume $0 when '
        'HOA dues are unknown.</p>'
    )
    assert expected_notice in out
    # UI release tokens are never touched by a data snapshot sync.
    assert "app.js?v=20261120-overhaul2" in out
    assert "theme.css?v=20261120-overhaul2" in out and "styles.css?v=20261120-overhaul2" in out
    # Already in sync -> no write, reports False; a missing file likewise.
    assert sync_index_snapshot(str(index), snapshot_date="2026-11-05", market_count=20,
                               price_min=200000, price_max=750000) is False
    assert sync_index_snapshot(str(tmp_path / "missing.html"), snapshot_date="2026-11-05",
                               market_count=20, price_min=200000, price_max=750000) is False


def test_validate_data_main_json(tmp_path, monkeypatch, capsys):
    props = tmp_path / "properties.json"
    props.write_text(json.dumps([make_listing()]), encoding="utf-8")
    monkeypatch.setattr(validate_data, "PROPERTIES_FILE", str(props))
    monkeypatch.setattr(validate_data, "check_repository", lambda listings: ([], []))

    assert validate_data.main(["--json"]) == 0
    payload = json.loads(capsys.readouterr().out)
    assert payload["ok"] is True
    assert payload["errors"] == [] and payload["error_count"] == 0
    assert payload["warnings"] == [] and payload["warning_count"] == 0
    assert payload["listings"] == 1 and payload["listing_count"] == 1 and payload["checked"] == 1
