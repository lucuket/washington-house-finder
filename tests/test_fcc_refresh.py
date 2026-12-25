import traceback
import urllib.request
from unittest.mock import patch

import pytest

from fcc_refresh import (
    FccClient,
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


def _download_request():
    return urllib.request.Request(
        "https://broadbandmap.fcc.gov/api/public/map/downloads/downloadFile/availability/1",
        headers={"username": "u", "hash_value": "secret"},
    )


@pytest.mark.parametrize("url", [
    "https://s3.example.com/file.zip",
    "https://broadbandmap.fcc.gov:8443/file.zip",
])
def test_redirect_strips_credentials_outside_fcc_origin(url):
    handler = _StripAuthOnCrossHostRedirect()
    redirected = handler.redirect_request(_download_request(), None, 302, "Found", {}, url)
    assert redirected.full_url == url
    assert {"username", "hash_value"}.isdisjoint(k.lower() for k, _ in redirected.header_items())


@pytest.mark.parametrize("url", [
    "http://broadbandmap.fcc.gov/file.zip",
    "http://s3.example.com/file.zip",
    "ftp://broadbandmap.fcc.gov/file.zip",
])
def test_redirect_rejects_non_https_downloads(url):
    with pytest.raises(RefreshError, match="HTTPS"):
        _StripAuthOnCrossHostRedirect().redirect_request(_download_request(), None, 302, "Found", {}, url)


@pytest.mark.parametrize("port", ["", ":443"])
def test_redirect_keeps_credentials_on_fcc_origin(port):
    url = f"https://broadbandmap.fcc.gov{port}/file.zip"
    redirected = _StripAuthOnCrossHostRedirect().redirect_request(_download_request(), None, 307, "Redirect", {}, url)
    assert redirected.get_header("Username") == "u"
    assert redirected.get_header("Hash_value") == "secret"


@pytest.mark.parametrize("url", [
    "http://broadbandmap.fcc.gov/",
    "https://broadbandmap.fcc.gov:8443/",
    "https://s3.example.com/",
])
def test_client_refuses_initial_request_outside_fcc_origin(url):
    client = FccClient("user", "token")
    with patch.object(client._opener, "open") as send:
        with pytest.raises(RefreshError):
            client._open(url, timeout=1)
        send.assert_not_called()


@pytest.mark.parametrize("field", ["username", "token"])
@pytest.mark.parametrize("invalid", ["\n", "\r", "\r\n ", "\x00", "\x7f", "\u2603"])
def test_malformed_credentials_rejected_without_traceback_disclosure(field, invalid):
    credentials = {"username": "private-user", "token": "private-token"}
    credentials[field] += invalid + "private-suffix"
    with pytest.raises(RefreshError) as error:
        FccClient(**credentials)
    assert "private-" not in "".join(traceback.format_exception(error.value))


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


def test_manual_fcc_import_without_tabblock_clears_stale_block_layer(tmp_path):
    from coverage_data import apply_fcc_layers

    csv_path = tmp_path / "fcc_new.csv"
    csv_path.write_text(
        "h3_res8_id,block_geoid,technology,brand_name,business_residential_code,"
        "max_advertised_download_speed,max_advertised_upload_speed,location_id\n"
        "hex1,530530001001001,50,Ziply Fiber,R,2000,2000,loc1\n",
        encoding="utf-8",
    )
    data = {
        "fcc_date": "2025-12-31",
        "lookup": {"p1": ["hex1", "1 Main", "Tacoma", "98422", 47.3, -122.4]},
        "fcc": {"hex1": [["Old ISP", "Cable", 500, 20]]},
        "fcc_locs": {"hex1": [10, [10], 0]},
        "block_lookup": {"p1": "530530001001001"},
        "block_fcc": {"530530001001001": [["Old ISP", "Cable", 500, 20]]},
        "block_fcc_locs": {"530530001001001": [4, [4], 0]},
    }
    apply_fcc_layers(data, [csv_path], vintage="2026-06-30", tabblock_zip=None)
    assert data["fcc_date"] == "2026-06-30"
    assert data["fcc"]["hex1"] == [["Ziply Fiber", "Fiber", 2000, 2000]]
    assert "block_lookup" not in data
    assert "block_fcc" not in data
    assert "block_fcc_locs" not in data


def test_update_index_coverage_version(tmp_path):
    index = tmp_path / "index.html"
    index.write_text('<script src="app.js?v=1" data-coverage-version="20260630-20261218"></script>', encoding="utf-8")
    token = update_index_coverage_version(index, "2026-12-31", run_date="2027-06-15")
    assert token == "20261231-20270615"
    assert 'data-coverage-version="20261231-20270615"' in index.read_text(encoding="utf-8")
