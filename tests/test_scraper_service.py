import asyncio
import sys
import types
from collections import Counter
from datetime import datetime, timezone

import pytest

import scraper_service as svc
from datastore import has_metric
from models import SearchCriteria

CRITERIA = SearchCriteria().model_dump()


def good_row(**overrides):
    row = {
        "property_url": "https://www.realtor.com/realestateandhomes-detail/abc",
        "street": "100 Main St", "city": "spokane", "state": "WA", "zip_code": "99201",
        "list_price": 400000, "sqft": 1600, "beds": 3, "full_baths": 2, "half_baths": 1,
        "year_built": 1999, "lot_sqft": 8000, "hoa_fee": 0, "parking_garage": 2,
        "style": "SINGLE_FAMILY", "status": "FOR_SALE", "mls_status": "Active",
        "description": "Nice home.", "primary_photo": "https://img/1.jpg",
        "alt_photos": "https://img/2.jpg, https://img/1.jpg", "latitude": 47.6, "longitude": -117.4,
        "property_id": "123", "listing_id": "456",
    }
    row.update(overrides)
    return row


def evaluate(**overrides):
    return svc.evaluate_row(good_row(**overrides), CRITERIA, snapshot_date="2026-10-28")


def test_good_row_is_accepted_with_provenance_and_half_baths():
    listing, reason = evaluate()
    assert reason == "" and listing["city"] == "Spokane"
    assert listing["baths"] == 2.5
    assert listing["photos"] == ["https://img/1.jpg", "https://img/2.jpg"]
    assert listing["source"] == svc.SOURCE_LABEL and listing["snapshot_date"] == "2026-10-28"
    assert listing["unknown_fields"] == [] and has_metric(listing, "hoa")


@pytest.mark.parametrize("overrides, reason", [
    ({"status": "SOLD"}, "not_active"),
    ({"mls_status": "Under Contract"}, "not_active"),
    ({"list_price": 900000}, "price"),
    ({"sqft": 900}, "sqft"),
    ({"beds": 1}, "beds"),
    ({"full_baths": 0, "half_baths": 1}, "baths"),
    ({"year_built": 1950}, "year_built"),
    ({"lot_sqft": 1000}, "lot_size"),
    ({"hoa_fee": None}, "hoa_unknown"),
    ({"hoa_fee": 500}, "hoa"),
    ({"parking_garage": 1}, "garage"),
    ({"parking_garage": None}, "garage"),
    ({"style": "CONDOS"}, "property_type"),
    ({"street": "55 Oak Ave Unit 4"}, "property_type"),
    ({"description": "This is a manufactured home on a lot."}, "property_type"),
    ({"property_url": ""}, "missing_url"),
])
def test_rejection_reasons(overrides, reason):
    listing, got = evaluate(**overrides)
    assert listing is None and got == reason


def test_nan_values_are_treated_as_missing():
    assert evaluate(hoa_fee=float("nan"))[1] == "hoa_unknown"


def test_description_prose_never_fabricates_garage_capacity():
    for text in (
        "Attached 3-car garage with shop.",
        "Room to build a 3-car garage.",
        "Former 2-car garage converted to living space.",
        "Detached carport only.",
        "Room for three cars on the driveway, two-car carport",
    ):
        assert evaluate(parking_garage=None, description=text)[1] == "garage"

    # When garage_min is 0, missing structured garage stays 0 and is flagged unknown.
    criteria_any_garage = {**CRITERIA, "garage_min": 0}
    listing, reason = svc.evaluate_row(
        good_row(parking_garage=None, description="Room to build a 3-car garage."),
        criteria_any_garage,
        snapshot_date="2026-10-28",
    )
    assert reason == "" and listing is not None
    assert listing["garage"] == 0 and "garage" in listing["unknown_fields"]
    assert not has_metric(listing, "garage")


def test_any_minimum_does_not_turn_missing_specs_into_reported_zeros():
    criteria = {**CRITERIA, "beds_min": 0, "baths_min": 0, "lot_size_min": 0, "year_built_min": 0}
    listing, reason = svc.evaluate_row(good_row(beds=None, full_baths=None, half_baths=None,
                                               lot_sqft=None, year_built=None), criteria)
    assert listing is not None, reason
    assert set(listing["unknown_fields"]) == {"beds", "baths", "lot_sqft", "year_built"}
    assert svc.evaluate_row(good_row(sqft=None), {**criteria, "sqft_min": 0})[1] == "sqft"


@pytest.mark.parametrize("values", [{"price_min": 600000, "price_max": 300000},
                                   {"sqft_min": 2000, "sqft_max": 1200}])
def test_search_criteria_reject_reversed_ranges(values):
    from pydantic import ValidationError
    with pytest.raises(ValidationError):
        SearchCriteria(**values)


def test_description_mentioning_condos_does_not_reject_a_house():
    listing, reason = evaluate(description="Quiet street, no condos or townhouses nearby.")
    assert listing is not None, reason


def test_clean_property_row_swallows_bad_rows():
    assert svc.clean_property_row(good_row(), CRITERIA)["id"].startswith("prop_")
    assert svc.clean_property_row({"list_price": object()}, CRITERIA) is None


def test_markets_resolution():
    assert svc.resolve_markets("washington") == svc.DEFAULT_MARKETS
    assert svc.resolve_markets("Tacoma, WA") == ["Tacoma, WA"]


def run(coro):
    return asyncio.run(coro)


def test_scraper_refuses_without_authorization(monkeypatch):
    monkeypatch.delenv(svc.AUTHORIZATION_ENV, raising=False)
    with pytest.raises(svc.ScrapeError, match="express written permission"):
        run(svc.run_live_scraper(CRITERIA, lambda m: None, lambda p, m: None))


@pytest.fixture
def fake_homeharvest(monkeypatch):
    pd = pytest.importorskip("pandas")
    monkeypatch.setenv(svc.AUTHORIZATION_ENV, "yes")
    calls = []

    def scrape_property(**kwargs):
        calls.append(kwargs)
        if kwargs["location"] == "Boom, WA":
            raise RuntimeError("403 Forbidden")
        return pd.DataFrame([good_row(), good_row(property_url="https://r/2", list_price=950000),
                             good_row(property_url="https://r/3", hoa_fee=None)])

    module = types.ModuleType("homeharvest")
    module.scrape_property = scrape_property
    monkeypatch.setitem(sys.modules, "homeharvest", module)
    return calls


def test_scraper_filters_dedupes_and_reports(fake_homeharvest):
    logs = []
    out = run(svc.run_live_scraper(CRITERIA, logs.append, lambda p, m: None,
                                   markets=["A, WA", "B, WA"], delay_seconds=0))
    assert len(out) == 1  # duplicate URL across markets collapsed, others rejected
    assert any("Rejected 2 listings" in line for line in logs)
    assert fake_homeharvest[0]["property_type"] == ["single_family"]
    assert fake_homeharvest[0]["price_max"] == CRITERIA["price_max"]


def test_scraper_stops_on_first_upstream_error(fake_homeharvest):
    with pytest.raises(svc.ScrapeError, match="Boom, WA"):
        run(svc.run_live_scraper(CRITERIA, lambda m: None, lambda p, m: None,
                                 markets=["Boom, WA", "A, WA"], delay_seconds=0))
    assert len(fake_homeharvest) == 1  # never moved on to the next market


@pytest.mark.parametrize("mode", ["strict", "snapshot"])
def test_installed_scraper_accepts_actual_arguments_without_network(monkeypatch, mode):
    from inspect import signature
    homeharvest = pytest.importorskip("homeharvest")
    pandas = pytest.importorskip("pandas")
    contract = signature(homeharvest.scrape_property)
    calls = []

    def local_scrape(**kwargs):
        calls.append(contract.bind(**kwargs))
        return pandas.DataFrame([good_row()])

    monkeypatch.setattr(homeharvest, "scrape_property", local_scrape)
    monkeypatch.setenv(svc.AUTHORIZATION_ENV, "yes")
    run(svc.run_live_scraper_detailed(CRITERIA, lambda _: None, lambda *_: None,
                                      markets=["Spokane, WA"], delay_seconds=0, mode=mode))
    assert len(calls) == 1


# -- evaluate_row(..., mode="snapshot") ------------------------------------------

SNAPSHOT_CRITERIA = SearchCriteria.snapshot_preset().model_dump()


def snapshot_row(**overrides):
    row = good_row()
    row.update(overrides)
    return row


def evaluate_snapshot(**overrides):
    return svc.evaluate_row(snapshot_row(**overrides), SNAPSHOT_CRITERIA,
                            snapshot_date="2026-10-28", mode="snapshot")


def test_snapshot_accepts_unknown_specs_into_unknown_fields():
    listing, reason = evaluate_snapshot(
        beds=None, full_baths=None, half_baths=None, lot_sqft=None,
        year_built=None, hoa_fee=None, parking_garage=None,
        # Prose must not be guessed into a garage count in snapshot mode.
        description="Attached 2-car garage.")
    assert reason == "" and listing is not None
    assert set(listing["unknown_fields"]) == {"garage", "hoa", "beds", "baths", "lot_sqft", "year_built"}
    for field in ("garage", "hoa", "beds", "baths", "lot_sqft", "year_built"):
        assert listing[field] == 0, field
    # Core data is still populated.
    assert listing["price"] == 400000 and listing["sqft"] == 1600


def test_snapshot_keeps_reported_zero_as_known():
    listing, reason = evaluate_snapshot(
        beds=0, full_baths=0, half_baths=0, lot_sqft=0, hoa_fee=0, parking_garage=0)
    assert reason == "" and listing is not None
    assert listing["unknown_fields"] == []  # reported zeros are known, not unknown
    for field in ("beds", "baths", "lot_sqft", "hoa", "garage"):
        assert listing[field] == 0 and has_metric(listing, field), field
    # year_built is the one exception: 0 means "not built / unreported", so it stays unknown.
    listing, _ = evaluate_snapshot(year_built=0)
    assert listing["year_built"] == 0 and "year_built" in listing["unknown_fields"]


@pytest.mark.parametrize("overrides, reason", [
    ({"status": "SOLD"}, "not_active"),
    ({"mls_status": "Pending"}, "not_active"),
    ({"list_price": None}, "missing_core_data"),
    ({"list_price": 0}, "missing_core_data"),
    ({"sqft": None}, "missing_core_data"),
    ({"sqft": 0}, "missing_core_data"),
    ({"property_url": ""}, "missing_core_data"),
    ({"list_price": 900000}, "price"),   # above snapshot_preset max (750000)
    ({"list_price": 100000}, "price"),   # below snapshot_preset min (200000)
    ({"style": "CONDOS"}, "property_type"),
    ({"style": "TOWNHOUSE"}, "property_type"),
    ({"street": "55 Oak Ave Unit 4"}, "property_type"),
])
def test_snapshot_rejections(overrides, reason):
    listing, got = evaluate_snapshot(**overrides)
    assert listing is None and got == reason


@pytest.mark.parametrize("value, expected", [
    (datetime(2026, 10, 19, 7, 22, 9), "2026-10-19T07:22:09.000Z"),
    (datetime(2026, 10, 19, 7, 22, 9, tzinfo=timezone.utc), "2026-10-19T07:22:09.000Z"),
    ("2026-10-19T09:22:09+02:00", "2026-10-19T07:22:09.000Z"),  # normalised to UTC
    ("2026-10-19T07:22:09Z", "2026-10-19T07:22:09.000Z"),
])
def test_snapshot_formats_last_update_date_into_source_updated_at(value, expected):
    listing, reason = evaluate_snapshot(last_update_date=value)
    assert reason == "" and listing["source_updated_at"] == expected


def test_snapshot_unparseable_last_update_date_is_omitted_not_fatal():
    listing, reason = evaluate_snapshot(last_update_date="not-a-date")
    assert reason == "" and listing is not None
    assert "source_updated_at" not in listing


def test_resolve_markets_washington_snapshot_returns_all_snapshot_markets():
    markets = svc.resolve_markets("washington", "snapshot")
    assert markets == svc.SNAPSHOT_MARKETS
    assert len(markets) == 20
    assert markets is not svc.SNAPSHOT_MARKETS  # a copy, not the module constant
    assert svc.resolve_markets("Tacoma, WA", "snapshot") == ["Tacoma, WA"]


# -- run_live_scraper_detailed ---------------------------------------------------

class _FakeFrame:
    """Minimal DataFrame stand-in, used only when pandas is unavailable."""

    def __init__(self, rows):
        self._rows = [dict(r) for r in rows]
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
        for row in self._rows:
            key = tuple(row.get(c) for c in subset)
            if key not in seen:
                seen.add(key)
                out.append(row)
        return _FakeFrame(out)


def test_run_live_scraper_detailed_returns_scrape_result(monkeypatch):
    try:
        import pandas as pd
        frame = pd.DataFrame
    except ImportError:
        fake_pd = types.ModuleType("pandas")
        fake_pd.DataFrame = _FakeFrame
        fake_pd.concat = lambda frames, ignore_index=True: _FakeFrame(
            [r for f in frames for r in f._rows])
        monkeypatch.setitem(sys.modules, "pandas", fake_pd)
        frame = _FakeFrame

    monkeypatch.setenv(svc.AUTHORIZATION_ENV, "yes")
    calls = []

    def scrape_property(**kwargs):
        calls.append(kwargs)
        if kwargs["location"] == "Spokane, WA":
            # One complete row + one row with unknown HOA (accepted in snapshot mode).
            return frame([snapshot_row(),
                          snapshot_row(property_url="https://r/2", hoa_fee=None)])
        # Duplicate of the first Spokane URL (removed) + a core-data-less row (rejected).
        return frame([snapshot_row(),
                      snapshot_row(property_url="https://r/3", sqft=None),
                      snapshot_row(property_url="https://r/4", listing_id="old", mls_status="Withdrawn")])

    module = types.ModuleType("homeharvest")
    module.scrape_property = scrape_property
    module.__version__ = "0.0-test"
    monkeypatch.setitem(sys.modules, "homeharvest", module)

    logs, progress = [], []
    result = run(svc.run_live_scraper_detailed(
        SNAPSHOT_CRITERIA, logs.append, lambda p, m: progress.append((p, m)),
        markets=["Spokane, WA", "Tacoma, WA"], delay_seconds=0, mode="snapshot"))

    assert isinstance(result, svc.ScrapeResult)
    assert result.market_source_counts == {"Spokane": 2, "Tacoma": 3}
    assert result.source_record_count == 5
    assert result.duplicates_removed == 1
    assert result.rejected == Counter({"missing_core_data": 1, "not_active": 1})
    assert result.inactive_listings == {("https://r/4", "old")}
    assert result.source_version == "0.0-test"
    assert len(result.listings) == 2
    assert {p["url"] for p in result.listings} == {
        "https://www.realtor.com/realestateandhomes-detail/abc", "https://r/2"}
    accepted_unknown_hoa = next(p for p in result.listings if p["url"] == "https://r/2")
    assert "hoa" in accepted_unknown_hoa["unknown_fields"]
    # Snapshot queries are unbounded (no past_days, generous limit).
    assert calls[0]["limit"] == svc.SNAPSHOT_RESULT_LIMIT and "past_days" not in calls[0]
    assert calls[0]["property_type"] == ["single_family"]
