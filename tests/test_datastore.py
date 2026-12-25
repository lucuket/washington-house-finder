import json
import os

import pytest

from datastore import (
    PropertyStore, atomic_write_text, has_metric, normalize_property, stable_listing_id,
    to_float, to_int, write_listings,
)
from conftest import make_listing


def test_coercion_never_raises():
    assert to_int("1,250") == 1250
    assert to_int(None) == 0
    assert to_int("abc", 7) == 7
    assert to_int(float("nan")) == 0
    assert to_float("$1,234.5") == 1234.5
    assert to_float(True) == 0.0
    assert to_float(float("inf")) == 0.0


def test_has_metric_respects_unknown_fields():
    known_zero = make_listing(hoa=0, unknown_fields=[])
    unknown = make_listing(hoa=0, unknown_fields=["hoa"])
    legacy = make_listing(hoa=0)
    del legacy["unknown_fields"]
    assert has_metric(known_zero, "hoa")
    assert not has_metric(unknown, "hoa")
    assert not has_metric(legacy, "hoa")  # legacy records: zero means unknown
    assert not has_metric(make_listing(sqft=float("nan")), "sqft")


def test_normalize_handles_malformed_values():
    p = normalize_property({"address": None, "price": "bad", "beds": None, "baths": "2.5",
                            "rating": 99, "photos": "['http://a/1.jpg', 'ftp://x']",
                            "latitude": 10, "longitude": -117.0})
    assert p["address"] == "Address Available On Request"
    assert p["price"] == 0 and p["beds"] == 0 and p["baths"] == 2.5
    assert p["rating"] == 5
    assert p["photos"] == ["http://a/1.jpg"]
    assert p["latitude"] is None and p["longitude"] is None  # outside WA -> dropped as a pair
    assert p["id"] == stable_listing_id("Address Available On Request", "Washington", 0)


def test_normalize_is_lossless_for_valid_listing():
    original = make_listing(source="x", snapshot_date="2026-10-28")
    assert normalize_property(original) == original


def test_normalize_rejects_non_mapping():
    with pytest.raises(ValueError):
        normalize_property("nope")


def test_atomic_write_leaves_no_temp_files(tmp_path):
    target = tmp_path / "out.json"
    atomic_write_text(str(target), "{}")
    atomic_write_text(str(target), '{"a":1}')
    assert target.read_text() == '{"a":1}'
    assert [p.name for p in tmp_path.iterdir()] == ["out.json"]


def test_load_skips_bad_records_and_keeps_good(make_store):
    store = make_store([make_listing(), "garbage", 5, make_listing(id="prop_b", url="https://x/2")])
    assert len(store) == 2


def test_missing_file_is_not_created_or_wiped(tmp_path):
    props = tmp_path / "properties.json"
    store = PropertyStore(str(props), str(tmp_path / "user_state.json"))
    assert store.load() == 0
    assert not props.exists()


def test_corrupt_file_is_not_overwritten(tmp_path):
    props = tmp_path / "properties.json"
    props.write_text("{not json", encoding="utf-8")
    store = PropertyStore(str(props), str(tmp_path / "user_state.json"))
    assert store.load() == 0
    for write in (store.merge, store.replace):
        with pytest.raises(RuntimeError):
            write([make_listing()])
    assert props.read_text() == "{not json"


@pytest.mark.parametrize("damaged", ['{', '[]', '{"valid": {}, "broken": 2}'])
def test_invalid_research_survives_migration_and_update(tmp_path, damaged):
    props, state = tmp_path / "properties.json", tmp_path / "user_state.json"
    props.write_text(json.dumps([make_listing(favorite=True)]), encoding="utf-8")
    state.write_text(damaged, encoding="utf-8")
    store = PropertyStore(str(props), str(state))
    assert store.load() == 1
    with pytest.raises(RuntimeError):
        store.update_user("prop_test0001", rating=2)
    assert state.read_text(encoding="utf-8") == damaged
    state.write_text("{}", encoding="utf-8")
    store.load()
    assert store.update_user("prop_test0001", rating=2)["rating"] == 2


def test_read_only_load_never_migrates_private_data(tmp_path):
    props, state = tmp_path / "properties.json", tmp_path / "user_state.json"
    props.write_text(json.dumps([make_listing(user_notes="private")]), encoding="utf-8")
    store = PropertyStore(str(props), str(state))
    assert store.load(include_user_state=False) == 1
    assert not state.exists() and not store.all()[0]["user_notes"]
    with pytest.raises(RuntimeError):
        store.toggle_favorite("prop_test0001")


def test_unusable_replacement_is_rejected_before_writing(make_store):
    store = make_store([make_listing()])
    with pytest.raises(ValueError, match="empty snapshot"):
        store.replace([make_listing(url="")])
    assert store.load() == 1


def test_user_updates_touch_only_user_state(make_store):
    store = make_store([make_listing()])
    before = open(store.properties_file, "rb").read()
    updated = store.update_user("prop_test0001", rating=4, user_notes="great yard", favorite=True)
    assert updated["rating"] == 4 and updated["favorite"] is True
    assert open(store.properties_file, "rb").read() == before
    saved = json.load(open(store.user_state_file, encoding="utf-8"))
    assert saved["prop_test0001"] == {"favorite": True, "rating": 4, "user_notes": "great yard"}

    # A fresh store sees the persisted research.
    again = PropertyStore(store.properties_file, store.user_state_file)
    again.load()
    assert again.get("prop_test0001")["user_notes"] == "great yard"


def test_unfavoriting_overrides_legacy_value(make_store):
    store = make_store([make_listing(favorite=True)])  # legacy: baked into properties.json
    assert store.get("prop_test0001")["favorite"] is True
    store.toggle_favorite("prop_test0001")
    again = PropertyStore(store.properties_file, store.user_state_file)
    again.load()
    assert again.get("prop_test0001")["favorite"] is False


def test_legacy_research_migrates_to_user_state(make_store):
    store = make_store([make_listing(rating=3, user_notes="legacy note")])
    assert os.path.exists(store.user_state_file)
    saved = json.load(open(store.user_state_file, encoding="utf-8"))
    assert saved["prop_test0001"]["rating"] == 3


def test_update_unknown_id_returns_none(make_store):
    assert make_store([make_listing()]).update_user("nope", rating=1) is None


def test_stable_listing_id_is_price_independent():
    assert stable_listing_id("100 Main St", "Spokane", 350000) == stable_listing_id("100 Main St", "Spokane", 425000)
    assert stable_listing_id("100  Main St ", "spokane") == stable_listing_id("100 Main St", "Spokane")


def test_merge_matches_changed_url_by_unique_source_property_id_without_duplicates(make_store):
    existing = [
        make_listing(id="prop_old_1", url="https://x/old-1", source_property_id="SRC-1",
                     address="100 Main St", city="Spokane", price=400000),
        make_listing(id="prop_old_2", url="https://x/old-2", source_property_id="SRC-2",
                     address="200 Oak Ave", city="Spokane", price=450000),
    ]
    store = make_store(existing)
    store.update_user("prop_old_1", rating=5, favorite=True, user_notes="keep after url change")

    result = store.merge([
        make_listing(id="", url="https://x/new-1", source_property_id="SRC-1",
                     address="100 Main St", city="Spokane", price=395000),
        make_listing(id="", url="https://x/new-2", source_property_id="SRC-2",
                     address="200 Oak Ave", city="Spokane", price=450000),
    ])
    assert (result.added, result.updated, result.removed) == (0, 2, 0)
    assert len(store) == 2
    ids = [p["id"] for p in store.all()]
    assert ids == ["prop_old_1", "prop_old_2"]
    kept = store.get("prop_old_1")
    assert kept["url"] == "https://x/new-1" and kept["price"] == 395000
    assert (kept["rating"], kept["favorite"], kept["user_notes"]) == (5, True, "keep after url change")


def test_merge_disambiguates_colliding_new_listing_ids(make_store):
    store = make_store([
        make_listing(id="", address="100 Main St", city="Spokane", price=400000, url="https://x/a"),
    ])
    result = store.merge([
        make_listing(id="", address="100 Main St", city="Spokane", price=420000, url="https://x/b"),
    ])
    assert result.added == 1
    assert len(store) == 2
    assert len({p["id"] for p in store.all()}) == 2


def test_prepare_replace_does_not_write_until_commit(make_store):
    store = make_store([make_listing(id="old", url="https://x/old")])
    before = open(store.properties_file, "rb").read()
    candidate, result = store.prepare_replace([make_listing(id="new", url="https://x/new")])
    assert result.total == 1 and [p["id"] for p in candidate] == ["new"]
    assert open(store.properties_file, "rb").read() == before
    assert store.get("old") is not None and store.get("new") is None
    store.commit_listings(candidate)
    assert store.get("new") is not None and store.get("old") is None


def test_merge_preserves_ids_and_research_and_retains_absent(make_store):
    a = make_listing(id="prop_a", url="https://x/a", price=300000)
    b = make_listing(id="prop_b", url="https://x/b")
    store = make_store([a, b])
    store.update_user("prop_a", rating=5, favorite=True, user_notes="keep me")

    result = store.merge([
        make_listing(id="prop_new_id_ignored", url="https://x/a", price=290000),  # price drop
        make_listing(id="prop_c", url="https://x/c"),
        make_listing(id="prop_nourl", url=""),
    ])
    assert (result.added, result.updated) == (1, 1)

    merged = store.get("prop_a")
    assert merged["price"] == 290000 and merged["rating"] == 5 and merged["user_notes"] == "keep me"
    assert store.get("prop_b") is not None  # not returned by the scrape, retained
    assert store.get("prop_c") is not None
    assert store.get("prop_nourl") is None and store.get("prop_new_id_ignored") is None

    on_disk = json.load(open(store.properties_file, encoding="utf-8"))
    assert len(on_disk) == 3
    assert all(p["favorite"] is False and p["user_notes"] == "" for p in on_disk)  # publishable


def test_partial_removal_preserves_relisting_and_private_research(make_store):
    a = make_listing(id="a", url="https://x/a", source_listing_id="current")
    b = make_listing(id="b", url="https://x/b", source_listing_id="b")
    store = make_store([a, b])
    store.update_user("b", user_notes="keep")
    result = store.merge([], inactive_listings={(a["url"], "older"), (b["url"], "b")})
    assert result.removed == 1 and store.get("b") is None and store.get("a")
    with pytest.raises(ValueError, match="entire inventory"):
        store.merge([], inactive_listings={(a["url"], "current")})
    store.merge([b])
    assert store.get("b")["user_notes"] == "keep"


def test_merge_with_nothing_does_not_write(make_store):
    store = make_store([make_listing()])
    before = os.path.getmtime(store.properties_file)
    assert store.merge([]).total == 0
    assert os.path.getmtime(store.properties_file) == before


def test_version_increments_on_change(make_store):
    store = make_store([make_listing()])
    v = store.version
    store.update_user("prop_test0001", rating=1)
    assert store.version == v + 1


def test_write_listings_resets_research(tmp_path):
    path = tmp_path / "p.json"
    write_listings([make_listing(rating=4, favorite=True, user_notes="private")], str(path))
    saved = json.loads(path.read_text(encoding="utf-8"))[0]
    assert (saved["rating"], saved["favorite"], saved["user_notes"]) == (0, False, "")


def test_normalization_marks_missing_invalid_and_legacy_zero_metrics_unknown():
    row = normalize_property({"address": "100 Main", "hoa": 0, "garage": -2,
                              "beds": "invalid", "sqft": 0, "unknown_fields": []})
    assert row["hoa"] == 0 and has_metric(row, "hoa")
    for field in ("beds", "baths", "garage", "sqft", "lot_sqft", "year_built"):
        assert row[field] == 0 and not has_metric(row, field)
    legacy = normalize_property({"hoa": 0, "garage": 0})
    assert not has_metric(legacy, "hoa") and not has_metric(legacy, "garage")


def test_failed_user_write_does_not_leak_into_later_saves(make_store, monkeypatch):
    import datastore
    store = make_store([make_listing(id="a"), make_listing(id="b")])
    version = store.version
    original = datastore.atomic_write_text
    def fail(*args, **kwargs):
        raise OSError("disk unavailable")
    monkeypatch.setattr(datastore, "atomic_write_text", fail)
    with pytest.raises(OSError):
        store.update_user("a", user_notes="should not be committed")
    assert store.version == version and store.get("a")["user_notes"] == ""
    monkeypatch.setattr(datastore, "atomic_write_text", original)
    store.update_user("b", rating=4)
    state = json.load(open(store.user_state_file, encoding="utf-8"))
    assert "a" not in state


# -- PropertyStore.replace ------------------------------------------------------

def test_replace_preserves_id_and_user_state_on_url_match_and_drops_removed(make_store):
    keep = make_listing(id="prop_keep", url="https://x/keep", price=300000)
    gone = make_listing(id="prop_gone", url="https://x/gone")
    store = make_store([keep, gone])
    store.update_user("prop_keep", rating=5, favorite=True, user_notes="keep me")

    result = store.replace([make_listing(id="prop_ignored", url="https://x/keep", price=290000)])

    assert result.previous_count == 2
    assert result.previous_ids_preserved == 1
    assert (result.total, result.added, result.updated) == (1, 0, 1)
    kept = store.get("prop_keep")
    assert kept["price"] == 290000
    assert (kept["rating"], kept["favorite"], kept["user_notes"]) == (5, True, "keep me")
    assert store.get("prop_ignored") is None  # incoming ID is discarded on a match
    assert store.get("prop_gone") is None  # absent from the scrape -> dropped (replace, not merge)
    # Persisted file is publishable: personal research is stripped there.
    on_disk = json.load(open(store.properties_file, encoding="utf-8"))
    assert [p["id"] for p in on_disk] == ["prop_keep"]
    assert on_disk[0]["favorite"] is False and on_disk[0]["rating"] == 0 and on_disk[0]["user_notes"] == ""


def test_replace_preserves_on_unique_source_property_id_when_url_changed(make_store):
    old = make_listing(id="prop_old", url="https://x/old-url", source_property_id="SRC-1")
    store = make_store([old])
    store.update_user("prop_old", rating=4, user_notes="still mine")

    result = store.replace([
        make_listing(id="prop_new", url="https://x/new-url", price=310000, source_property_id="SRC-1"),
    ])

    assert result.previous_count == 1 and result.previous_ids_preserved == 1
    assert (result.total, result.added, result.updated) == (1, 0, 1)
    kept = store.get("prop_old")
    assert kept is not None and kept["url"] == "https://x/new-url" and kept["price"] == 310000
    assert (kept["rating"], kept["user_notes"]) == (4, "still mine")
    assert store.get("prop_new") is None


def test_replace_does_not_preserve_on_ambiguous_source_property_id(make_store):
    # A source_property_id shared by two previous listings cannot safely
    # identify either one when the URL changes, so nothing is claimed.
    a = make_listing(id="prop_a", url="https://x/a", source_property_id="DUP")
    b = make_listing(id="prop_b", url="https://x/b", source_property_id="DUP")
    store = make_store([a, b])

    result = store.replace([
        make_listing(id="prop_fresh", url="https://x/c", source_property_id="DUP"),
    ])

    assert result.previous_ids_preserved == 0
    assert (result.total, result.added, result.updated) == (1, 1, 0)
    assert [p["id"] for p in store.all()] == ["prop_fresh"]


def test_replace_deduplicates_urls_first_wins_and_skips_url_less(make_store):
    store = make_store([make_listing(id="prop_old", url="https://x/keep")])

    result = store.replace([
        make_listing(id="first", url="https://x/dup", price=200000),
        make_listing(id="second", url="https://x/dup", price=250000),
        make_listing(id="nourl", url="", price=150000),
    ])

    assert (result.total, result.added, result.updated, result.previous_ids_preserved) == (1, 1, 0, 0)
    assert result.previous_count == 1
    only = store.all()[0]
    assert only["id"] == "first" and only["price"] == 200000  # first occurrence wins
    assert store.get("second") is None and store.get("nourl") is None


def test_replace_disambiguates_duplicate_address_city_price_ids_via_url(make_store):
    store = make_store([])
    address, city, price = "100 Main St", "Spokane", 400000

    result = store.replace([
        make_listing(id="", address=address, city=city, price=price, url="https://x/a"),
        make_listing(id="", address=address, city=city, price=price, url="https://x/b"),
    ])

    assert result.total == 2 and result.previous_count == 0 and result.previous_ids_preserved == 0
    ids = [p["id"] for p in store.all()]
    assert len(set(ids)) == 2  # no shared stable ID despite identical (address, city, price)
    assert ids[0] == stable_listing_id(address, city, price)
    # The colliding second listing is re-hashed with its URL as the disambiguator.
    assert ids[1] == stable_listing_id(f"{address}|https://x/b", city, price)
    assert [p["url"] for p in store.all()] == ["https://x/a", "https://x/b"]  # url is the final sort key


def test_replace_sorts_by_city_address_price_url(make_store):
    store = make_store([make_listing(id="prop_old", url="https://x/old")])

    result = store.replace([
        make_listing(id="tacoma", city="Tacoma", address="1 A St", price=300000, url="https://x/t"),
        make_listing(id="spokane_b", city="Spokane", address="2 B St", price=350000, url="https://x/sb"),
        make_listing(id="spokane_a_hi", city="Spokane", address="1 A St", price=400000, url="https://x/sa2"),
        make_listing(id="spokane_a_lo_b", city="Spokane", address="1 A St", price=300000, url="https://x/sa1b"),
        make_listing(id="spokane_a_lo_a", city="Spokane", address="1 A St", price=300000, url="https://x/sa1a"),
    ])

    assert result.previous_count == 1 and result.previous_ids_preserved == 0
    assert result.total == 5
    assert [p["id"] for p in store.all()] == [
        "spokane_a_lo_a",  # city, address tie -> lower price first, then url
        "spokane_a_lo_b",
        "spokane_a_hi",
        "spokane_b",       # address sorts before price within a city
        "tacoma",          # city is the primary key
    ]
    on_disk = json.load(open(store.properties_file, encoding="utf-8"))
    assert [p["id"] for p in on_disk] == [p["id"] for p in store.all()]  # persisted in sorted order
