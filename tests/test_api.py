import asyncio
import json
import time

import pytest

pytest.importorskip("httpx")
from fastapi.testclient import TestClient  # noqa: E402

import app as app_module  # noqa: E402
from scraper_service import ScrapeResult  # noqa: E402
from conftest import make_listing  # noqa: E402
from datastore import PropertyStore  # noqa: E402


@pytest.fixture
def client(make_store, monkeypatch):
    store = make_store([
        make_listing(id="a", url="https://x/a", city="Spokane", price=300000),
        make_listing(id="b", url="https://x/b", city="Tacoma", price=500000, unknown_fields=["hoa"]),
    ])
    monkeypatch.setattr(app_module, "store", store)
    monkeypatch.setattr(app_module, "DATA_JS_FILE", store.properties_file + ".data.js")
    monkeypatch.setattr(app_module, "COMPACT_FILE", store.properties_file + ".compact.json")
    monkeypatch.delenv("WHS_READ_ONLY", raising=False)
    monkeypatch.delenv("REALTOR_SCRAPING_AUTHORIZED", raising=False)
    monkeypatch.setattr(app_module, "scrape_job", app_module.ScrapeJobTracker())
    with TestClient(app_module.app) as c:
        yield c


def test_health(client):
    body = client.get("/api/health").json()
    assert body["status"] == "ok" and body["listings"] == 2
    assert body["read_only"] is False and body["scraping_authorized"] is False


def test_failed_load_disables_health_and_writes(client):
    app_module.store.write_blocked = True
    assert client.get("/api/health").status_code == 503
    assert client.get("/api/properties/a").status_code == 200
    assert client.patch("/api/properties/a/note", json={"rating": 4}).status_code == 503
    assert client.post("/api/search", json={}).status_code == 503


def test_empty_store_is_not_ready(client, make_store, monkeypatch):
    monkeypatch.setattr(app_module, "store", make_store([]))
    assert client.get("/api/health").status_code == 503


def test_dataset_etag_revalidates_and_changes_after_a_save(client):
    first = client.get("/properties.json")
    etag = first.headers["etag"]
    assert first.headers["cache-control"] == "private, no-cache"
    cached = client.get("/properties.json", headers={"If-None-Match": etag})
    assert cached.status_code == 304 and not cached.content
    client.patch("/api/properties/a/note", json={"rating": 4})
    updated = client.get("/properties.json", headers={"If-None-Match": etag})
    assert updated.status_code == 200 and updated.headers["etag"] != etag


def test_dataset_compression_is_cached_and_invalidated(client, monkeypatch):
    import gzip
    calls = []
    compress = gzip.compress
    monkeypatch.setattr(app_module.gzip, "compress", lambda *args, **kwargs: (calls.append(1), compress(*args, **kwargs))[1])
    app_module._properties_cache["key"] = None
    first = client.get("/properties.json", headers={"Accept-Encoding": "gzip"})
    second = client.get("/properties.json", headers={"Accept-Encoding": "gzip"})
    assert len(calls) == 1 and first.content == second.content
    assert first.headers["content-encoding"] == "gzip"
    plain = client.get("/properties.json", headers={"Accept-Encoding": "identity"})
    assert "content-encoding" not in plain.headers and plain.content == first.content
    opt_out = client.get("/properties.json", headers={"Accept-Encoding": "gzip;q=0"})
    assert "content-encoding" not in opt_out.headers and opt_out.content == first.content
    client.patch("/api/properties/a/note", json={"rating": 2})
    client.get("/properties.json", headers={"Accept-Encoding": "gzip"})
    assert len(calls) == 2


def test_gzip_q0_opt_out_is_honored_on_general_routes(client):
    resp = client.get("/", headers={"Accept-Encoding": "gzip;q=0"})
    assert resp.status_code == 200
    assert "content-encoding" not in resp.headers
    assert resp.headers.get("x-content-type-options") == "nosniff"
    assert resp.headers.get("x-frame-options") == "SAMEORIGIN"
    assert resp.headers.get("referrer-policy") == "strict-origin-when-cross-origin"


def test_compact_payload_matches_raw_and_revalidates_after_save(client, monkeypatch):
    from compact_data import unpack_listings
    first = client.get('/properties.compact.json')
    assert unpack_listings(first.json()) == client.get('/properties.json').json()
    assert client.get('/properties.compact.json', headers={'If-None-Match': first.headers['etag']}).status_code == 304
    client.patch('/api/properties/a/note', json={'favorite': True, 'rating': 4, 'user_notes': 'private-packed-note'})
    changed = client.get('/properties.compact.json')
    assert changed.headers['etag'] != first.headers['etag']
    assert unpack_listings(changed.json())[0]['rating'] == 4
    monkeypatch.setenv('WHS_READ_ONLY', '1')
    public = client.get('/properties.compact.json')
    assert 'private-packed-note' not in public.text
    assert public.headers['etag'] != changed.headers['etag']
    assert unpack_listings(public.json())[0]['favorite'] is False


def test_pinned_map_assets_are_available_without_a_cdn(client):
    for asset in ('leaflet/leaflet.js', 'leaflet/leaflet.css', 'leaflet/images/marker-icon.png',
                  'markercluster/leaflet.markercluster.js', 'markercluster/MarkerCluster.css'):
        assert client.get('/vendor/' + asset).status_code == 200
    assert client.get('/vendor/../app.py').status_code == 404


def test_public_read_only_routes_do_not_expose_private_research(client, monkeypatch):
    client.patch("/api/properties/a/note", json={"rating": 5, "favorite": True, "user_notes": "private-audit-note"})
    private_etag = client.get("/properties.json").headers["etag"]
    monkeypatch.setenv("WHS_READ_ONLY", "1")
    for endpoint in ("/data.js", "/properties.json", "/api/properties", "/api/properties/a", "/api/export/csv"):
        response = client.get(endpoint)
        assert response.status_code == 200 and "private-audit-note" not in response.text
    assert client.get("/properties.json").headers["etag"] != private_etag
    assert client.get("/api/properties/a").json()["favorite"] is False
    assert client.get("/api/stats").json()["rated_count"] == 0
    assert client.get("/api/properties", params={"favorites_only": True}).json() == []


@pytest.mark.parametrize("params", [{"min_price": -1}, {"min_rating": 6},
                                  {"min_baths": -1}, {"min_price": 600000, "max_price": 300000},
                                  {"min_sqft": 2000, "max_sqft": 1000}])
def test_query_endpoints_reject_invalid_filters(client, params):
    for endpoint in ("/api/properties", "/api/stats", "/api/export/csv"):
        assert client.get(endpoint, params=params).status_code == 422


def test_appearance_assets_are_served_by_the_local_backend(client):
    icon = client.get('/favicon.svg')
    theme = client.get('/theme.css')
    assert icon.status_code == 200
    assert icon.headers['content-type'].startswith('image/svg+xml')
    assert '<svg' in icon.text
    assert theme.status_code == 200
    assert theme.headers['content-type'].startswith('text/css')
    assert 'color-scheme: light;' in theme.text
    assert 'data-theme="dark"' not in theme.text


def test_referenced_local_assets_are_served_and_packaged(client):
    import re
    from pathlib import Path
    from datastore import BASE_DIR

    html = (Path(BASE_DIR) / "index.html").read_text(encoding="utf-8")
    dockerfile = (Path(BASE_DIR) / "Dockerfile").read_text(encoding="utf-8")
    # Every local href/src asset referenced by index.html must be served by FastAPI
    # and included in the Dockerfile COPY lines.
    raw_refs = re.findall(r'(?:href|src)="([^"]+)"', html)
    local_assets = sorted({
        ref.split("?", 1)[0].lstrip("./")
        for ref in raw_refs
        if not ref.startswith(("http://", "https://", "data:", "#", "mailto:"))
    })
    assert local_assets
    for asset in local_assets:
        assert client.get("/" + asset).status_code == 200, f"FastAPI missing {asset}"
        top = asset.split("/", 1)[0]
        assert (asset in dockerfile) or (f"{top}/" in dockerfile), f"Dockerfile missing {asset}"


def test_properties_filter_sort_and_unknown_marker_preserved(client):
    rows = client.get("/api/properties", params={"city": "tacoma"}).json()
    assert [r["id"] for r in rows] == ["b"]
    assert rows[0]["unknown_fields"] == ["hoa"]
    ordered = client.get("/api/properties", params={"sort_by": "price_desc"}).json()
    assert [r["id"] for r in ordered] == ["b", "a"]


def test_single_property_and_404(client):
    assert client.get("/api/properties/a").json()["id"] == "a"
    assert client.get("/api/properties/zzz").status_code == 404


def test_stats_follow_filters(client):
    assert client.get("/api/stats").json()["total_listings"] == 2
    assert client.get("/api/stats", params={"max_price": 350000}).json()["total_listings"] == 1


def test_csv_export_has_bom_and_header(client):
    r = client.get("/api/export/csv")
    assert r.headers["content-type"].startswith("text/csv")
    assert "attachment" in r.headers["content-disposition"]
    assert r.content.startswith(b"\xef\xbb\xbfProperty ID")


def test_note_and_favorite_persist_without_rewriting_listings(client):
    props_file = app_module.store.properties_file
    before = open(props_file, "rb").read()
    r = client.patch("/api/properties/a/note", json={"rating": 5, "user_notes": "love it"})
    assert r.status_code == 200 and r.json()["rating"] == 5
    assert client.post("/api/properties/a/favorite").json()["favorite"] is True
    assert client.post("/api/properties/a/favorite", json={"favorite": False}).json()["favorite"] is False
    assert open(props_file, "rb").read() == before
    assert client.patch("/api/properties/a/note", json={"rating": 9}).status_code == 422
    assert client.patch("/api/properties/zzz/note", json={"rating": 1}).status_code == 404


def test_properties_json_reflects_changes(client):
    first = client.get("/properties.json").json()
    assert first[0]["rating"] == 0
    client.patch("/api/properties/a/note", json={"rating": 3})
    assert client.get("/properties.json").json()[0]["rating"] == 3


def test_read_only_mode_blocks_every_write(client, monkeypatch):
    monkeypatch.setenv("WHS_READ_ONLY", "1")
    assert client.patch("/api/properties/a/note", json={"rating": 1}).status_code == 403
    assert client.post("/api/properties/a/favorite").status_code == 403
    assert client.post("/api/search", json={}).status_code == 403
    assert client.get("/api/properties").status_code == 200


def test_static_whitelist(client):
    assert client.get("/").status_code == 200
    assert 'name="whs-api"' in client.get("/").text
    for asset in ("/cascades.svg", "/tour.js", "/tour.css", "/vendor/fonts/fraunces.woff2", "/vendor/fonts/manrope.woff2"):
        assert client.get(asset).status_code == 200
    assert client.get("/app.js").status_code == 200
    assert client.get("/data/fcc_wa_broadband_by_city.json").status_code == 200
    for hidden in ("/app.py", "/models.py", "/data/user_state.json", "/.gitignore", "/../app.py"):
        assert client.get(hidden).status_code == 404


def test_cors_only_for_localhost(client):
    ok = client.get("/api/health", headers={"Origin": "http://localhost:5500"})
    bad = client.get("/api/health", headers={"Origin": "https://evil.example"})
    assert ok.headers.get("access-control-allow-origin") == "http://localhost:5500"
    assert "access-control-allow-origin" not in bad.headers


def _wait_idle(client, timeout=5.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        status = client.get("/api/status").json()
        if not status["is_active"]:
            return status
        time.sleep(0.05)
    raise AssertionError("job did not finish")


def test_search_without_authorization_reports_error_and_frees_slot(client):
    assert client.post("/api/search", json={}).status_code == 200
    status = _wait_idle(client)
    assert status["progress"] == 100 and "Scraper error" in status["message"]
    assert client.post("/api/search", json={}).status_code == 200  # slot was released
    _wait_idle(client)


def test_search_rejects_concurrent_jobs_and_merges_results(client, monkeypatch):
    async def slow_scraper(criteria, log_callback, progress_callback, **_):
        await asyncio.sleep(0.3)
        return ScrapeResult([make_listing(id="new", url="https://x/new")])

    monkeypatch.setattr(app_module, "run_live_scraper_detailed", slow_scraper)
    assert client.post("/api/search", json={}).status_code == 200
    assert client.post("/api/search", json={}).status_code == 409
    status = _wait_idle(client)
    assert status["matched_count"] == 1
    assert client.get("/api/properties/new").status_code == 200
    on_disk = json.load(open(app_module.store.properties_file, encoding="utf-8"))
    assert {p["id"] for p in on_disk} == {"a", "b", "new"}
    bundle = open(app_module.DATA_JS_FILE, encoding="utf-8").read()
    assert json.loads(bundle.removeprefix("window.WASHINGTON_PROPERTIES = ").removesuffix(";")) == on_disk
    assert all(not p["user_notes"] and not p["favorite"] for p in on_disk)
    from compact_data import unpack_listings
    with open(app_module.COMPACT_FILE, encoding='utf-8') as handle:
        assert unpack_listings(json.load(handle)) == on_disk


def test_invalid_search_criteria_rejected(client):
    assert client.post("/api/search", json={"price_min": -5}).status_code == 422


def test_data_js_supports_etag_and_multi_etag_if_none_match(client):
    first = client.get("/data.js")
    assert first.status_code == 200
    etag = first.headers["etag"]
    assert client.get("/data.js", headers={"If-None-Match": f'W/"other", {etag}'}).status_code == 304
    assert client.get("/data.js", headers={"If-None-Match": "*"}).status_code == 304
