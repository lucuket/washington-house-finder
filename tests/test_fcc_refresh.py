import urllib.request

import pytest

from fcc_refresh import (
    RefreshError,
    _StripAuthOnCrossHostRedirect,
    compute_drift,
    select_wa_fixed_manifest,
    update_index_coverage_version,
    validate_coverage_payload,
)


def _sample_state():
    homes = [
        {"id": "p1", "address": "1 Main", "city": "Tacoma", "zip": "98422", "latitude": 47.3, "longitude": -122.4},
        {"id": "p2", "address": "2 Main", "city": "Tacoma", "zip": "98422", "latitude": 47.31, "longitude": -122.41},
    ]
    lookup = {
        p["id"]: ["hex1", p["address"], p["city"], p["zip"], p["latitude"], p["longitude"]]
        for p in homes
    }
    data = {
        "fcc_date": "2026-06-30",
        "lookup": lookup,
        "fcc": {"hex1": [["Xfinity", "Cable", 1200, 35]]},
        "fcc_locs": {"hex1": [10, [10], 0]},
        "block_lookup": {"p1": "b1", "p2": "b1"},
        "block_fcc": {"b1": [["Xfinity", "Cable", 1200, 35]]},
        "block_fcc_locs": {"b1": [5, [5], 0]},
    }
    return homes, data


def test_select_wa_fixed_manifest_requires_core_techs():
    items = [
        {"state_fips": "53", "category": "State", "subcategory": "Location Coverage", "file_type": "csv", "technology_code": code, "file_id": code, "file_name": f"f{code}"}
        for code in ("10", "40", "50", "60", "61")
    ]
    selected = select_wa_fixed_manifest(items)
    assert [x["technology_code"] for x in selected] == ["10", "40", "50", "61"]
    with pytest.raises(RefreshError, match="missing required"):
        select_wa_fixed_manifest(items[1:])


def test_redirect_handler_strips_auth_headers_cross_host():
    handler = _StripAuthOnCrossHostRedirect()
    req = urllib.request.Request(
        "https://broadbandmap.fcc.gov/api/public/map/downloads/downloadFile/availability/1",
        headers={"username": "u", "hash_value": "secret"},
    )
    redirected = handler.redirect_request(req, None, 302, "Found", {}, "https://s3.example.com/file.zip")
    assert redirected is not None
    assert "Username" not in redirected.headers
    assert "Hash_value" not in redirected.headers
    assert "username" not in redirected.unredirected_hdrs
    assert "hash_value" not in redirected.unredirected_hdrs


def test_compute_drift_detects_block_decay():
    homes, data = _sample_state()
    assert compute_drift(data, homes)[0] is False
    data["block_lookup"] = {"p1": "b1"}  # 50% < 80%
    drifted, note = compute_drift(data, homes)
    assert drifted is True and "50.0%" in note


def test_validate_coverage_payload_blocks_privacy_and_regressions():
    homes, data = _sample_state()
    raw = validate_coverage_payload(data, data, homes)
    assert b'"location_id"' not in raw

    leaked = dict(data, location_id="123456")
    with pytest.raises(RefreshError, match="forbidden key"):
        validate_coverage_payload(leaked, data, homes)

    older = dict(data, fcc_date="2025-12-31")
    with pytest.raises(RefreshError, match="regression"):
        validate_coverage_payload(older, data, homes)

    dropped = dict(data, block_lookup={"p1": "b1"})
    with pytest.raises(RefreshError, match="Census-block coverage too low"):
        validate_coverage_payload(dropped, data, homes)


def test_update_index_coverage_version(tmp_path):
    index = tmp_path / "index.html"
    index.write_text('<script src="app.js?v=1" data-coverage-version="20260630-20261218"></script>', encoding="utf-8")
    token = update_index_coverage_version(index, "2026-12-31", run_date="2027-06-15")
    assert token == "20261231-20270615"
    assert 'data-coverage-version="20261231-20270615"' in index.read_text(encoding="utf-8")
