from datetime import date, datetime, timezone
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from daily_refresh import Budget, StopRefresh, check_result, reconcile, record_changes, weekly_window
from coverage_data import read_fcc
from scraper_service import ScrapeResult

URL = "https://www.realtor.com/frontdoor/graphql"


def test_partial_refresh_retires_only_confirmed_inactive_listing():
    before = [dict(url=url, source_listing_id="current", last_observed="2026-12-09")
              for url in ("removed", "unseen", "relisted", "changed")]
    result = ScrapeResult([dict(url="changed", price=239000)],
                          inactive_listings={("removed", "current"), ("relisted", "older")})
    partial = reconcile(result, before, "2026-12-15", False)
    assert {p["url"]: p["last_observed"] for p in partial} == {
        "unseen": "2026-12-09", "relisted": "2026-12-09", "changed": "2026-12-15"}
    assert all(p["snapshot_date"] == "2026-12-15" for p in partial)
    assert reconcile(result, before, "2026-12-15", True) == partial[:1]
    old = [dict(before[0], id="a", price=200000)]
    history = record_changes(old, [], "2026-12-15", False, {}, result.inactive_listings)
    assert history["a"][-1] == ["2026-12-15", "reported inactive", None]


@pytest.mark.parametrize("day,hour,minute,allowed", [
    (15, 23, 59, False),  # Tuesday UTC
    (16, 8, 37, True),    # Wednesday on schedule
    (16, 19, 5, True),    # Wednesday delayed by GitHub Actions cron queue
    (17, 2, 15, True),    # Thursday rollover after severe cron delay
    (18, 8, 37, False),   # Friday UTC
])
def test_weekly_collection_window(day, hour, minute, allowed):
    now = datetime(2026, 12, day, hour, minute, tzinfo=timezone.utc)
    assert weekly_window(now, date(2026, 12, 9)) is allowed
    assert not weekly_window(now, date(2026, 12, 14))
    assert not weekly_window(now, date(2026, 12, 16))
    assert weekly_window(now, date(2026, 12, 14), date(2026, 12, 9)) is allowed
    assert not weekly_window(now, now.date(), date(2026, 12, 9))
    # Thursday rollover (Dec 17) must not block next Wednesday (Dec 23, 6 days later)
    assert weekly_window(datetime(2026, 12, 23, 8, 37, tzinfo=timezone.utc), date(2026, 12, 17)) is True


@pytest.mark.parametrize("status", [301, 401, 403, 429, 500, 503])
def test_denial_stops_even_if_client_tries_again(status):
    sender = Mock(return_value=SimpleNamespace(status_code=status))
    budget = Budget(sender, interval=0)
    for _ in range(3):
        with pytest.raises(StopRefresh):
            budget.post(None, URL)
    assert sender.call_count == 1


def test_network_errors_and_partial_payloads_latch():
    for failure in [TimeoutError(), SimpleNamespace(status_code=200, json=lambda: {"data": {}, "errors": ["partial"]})]:
        send = Mock(side_effect=[failure])
        budget = Budget(send)
        with pytest.raises((TimeoutError, StopRefresh)):
            budget.post(None, URL)
        with pytest.raises(StopRefresh):
            budget.post(None, URL)
        assert send.call_count == 1


def test_budget_caps_and_waits(monkeypatch):
    sleeps = []
    monkeypatch.setattr("daily_refresh.time.sleep", sleeps.append)
    monkeypatch.setattr("daily_refresh.time.monotonic", lambda: 100)
    post = Mock(return_value=SimpleNamespace(status_code=200, json=lambda: {"data": {"ok": 1}}))
    budget = Budget(post, limit=2)
    budget.post(None, URL)
    budget.post(None, URL)
    with pytest.raises(StopRefresh):
        budget.post(None, URL)
    assert sleeps == [0, 12]
    assert post.call_count == 2


def test_pinned_transport_is_used_without_network(monkeypatch):
    homeharvest = pytest.importorskip("homeharvest")
    from homeharvest.core.scrapers.http import HttpClient
    from daily_refresh import collect
    assert homeharvest.__version__ == "2.1.0"
    responses = []
    def deny(*args, **kwargs):
        responses.append(1)
        return SimpleNamespace(status_code=429)
    monkeypatch.setenv("REALTOR_SCRAPING_AUTHORIZED", "yes")
    monkeypatch.setattr(HttpClient, "post", deny)
    with pytest.raises(Exception, match="429|No further requests|Transport guard"):
        collect(None)
    assert responses == [1]


def test_quality_gates_and_partial_history():
    result = ScrapeResult([{}], {"Everett": 20}, 20)
    with pytest.raises(StopRefresh):
        check_result(result, {"Everett": 100}, True)
    check_result(result, {"Everett": 100}, False)
    # Small markets below baseline floor tolerate natural inventory swings if non-empty
    check_result(ScrapeResult([{}], {"Reardan": 2}, 2), {"Reardan": 4}, True)
    with pytest.raises(StopRefresh):
        check_result(ScrapeResult([{}], {"Reardan": 0}, 0), {"Reardan": 4}, True)
    result.duplicates_removed = 18
    with pytest.raises(StopRefresh):
        check_result(result, {"Everett": 100}, False)
    old = [{"id":"a", "price":10, "last_observed":"2026-01-01"}]
    assert not record_changes(old, [], "2026-01-02", False, {})
    history = record_changes(old, [], "2026-01-02", True, {})
    assert history["a"][-1][1] == "absent from full snapshot"
    assert record_changes([], old, "2026-01-03", True, history)["a"][-1][1] == "returned"


def test_bulk_import_keeps_paired_residential_offers():
    row = dict(h3_res8_id="a", technology="50", brand_name="Test", business_residential_code="R",
               max_advertised_download_speed="1000", max_advertised_upload_speed="50")
    rows = [row, dict(row, business_residential_code="B"),dict(row, h3_res8_id="b"),
            dict(row, max_advertised_download_speed="500", max_advertised_upload_speed="500")]
    assert read_fcc(rows, {"a"}) == {"a":[("Test","Fiber",500,500),("Test","Fiber",1000,50)]}


def test_modal_fcc_aggregation_and_any_fiber_union():
    from coverage_data import read_fcc_with_counts
    base = dict(h3_res8_id="hex1", business_residential_code="R")
    rows = [
        # Cable: 2 locs at 1200/35, 1 loc at 2000/250 -> modal 1200/35, max override [2000, 250]
        dict(base, location_id="1", technology="40", brand_name="Xfinity", max_advertised_download_speed="1200", max_advertised_upload_speed="35"),
        dict(base, location_id="2", technology="40", brand_name="Xfinity", max_advertised_download_speed="1200", max_advertised_upload_speed="35"),
        dict(base, location_id="3", technology="40", brand_name="Xfinity", max_advertised_download_speed="2000", max_advertised_upload_speed="250"),
        # Tie-break test on FW: 1 loc at 300/20, 1 loc at 25/6 -> conservative lower 25/6, max override [300, 20]
        dict(base, location_id="1", technology="71", brand_name="Verizon", max_advertised_download_speed="25", max_advertised_upload_speed="6"),
        dict(base, location_id="2", technology="71", brand_name="Verizon", max_advertised_download_speed="300", max_advertised_upload_speed="20"),
        # Dedups multiple rows for same loc_id/brand/tech (picks loc's best first)
        dict(base, location_id="1", technology="70", brand_name="Verizon", max_advertised_download_speed="10", max_advertised_upload_speed="2"),
        # Any-fiber union: loc 1 served by BOTH TDS & Quantum -> union is 2 (not 3!)
        dict(base, location_id="1", technology="50", brand_name="TDS", max_advertised_download_speed="8000", max_advertised_upload_speed="8000"),
        dict(base, location_id="1", technology="50", brand_name="Quantum", max_advertised_download_speed="8000", max_advertised_upload_speed="8000"),
        dict(base, location_id="2", technology="50", brand_name="TDS", max_advertised_download_speed="8000", max_advertised_upload_speed="8000"),
    ]
    fcc, fcc_locs = read_fcc_with_counts(rows, {"hex1"})
    by_brand = {r[0]: r for r in fcc["hex1"]}
    assert by_brand["Xfinity"] == ["Xfinity", "Cable", 1200, 35]
    assert by_brand["Verizon"] == ["Verizon", "Fixed Wireless", 25, 6]
    total, served, any_fiber, overrides = fcc_locs["hex1"]
    assert total == 3
    assert any_fiber == 2
    idx_by_brand = {r[0]: str(i) for i, r in enumerate(fcc["hex1"])}
    assert served[int(idx_by_brand["Xfinity"])] == 3
    assert served[int(idx_by_brand["Verizon"])] == 2
    assert overrides[idx_by_brand["Xfinity"]] == [2000, 250]
    assert overrides[idx_by_brand["Verizon"]] == [300, 20]
    assert idx_by_brand["TDS"] not in overrides
