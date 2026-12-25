"""Washington Home Search - local backend.

The public site is a static GitHub Pages deploy; this FastAPI app is the
local-development / private-tunnel backend. It serves the same static files
plus a small JSON API for filtering, analytics, CSV export, personal research
(favorites, ratings, notes), and the permission-gated live refresh.

Environment:
    HOST / PORT            Bind address (default 127.0.0.1:8000).
    WHS_READ_ONLY=1        Reject every write (notes, favorites, refresh); use
                           this whenever the server is exposed publicly.
    REALTOR_SCRAPING_AUTHORIZED=yes
                           Required for live refresh; see README.
"""
from __future__ import annotations

import asyncio
import gzip
import hashlib
import json
import logging
import os
import re
import threading
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Dict, Optional

from fastapi import Depends, FastAPI, HTTPException, Query, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, Response

from analytics import ListingFilter, apply_filters, compute_stats, listings_to_csv, sort_listings
from build_data_js import render_data_js
from compact_data import COMPACT_FILE, render_compact_json
from datastore import (
    BASE_DIR, DATA_JS_FILE, INDEX_FILE, PROPERTIES_FILE, SNAPSHOT_FILE,
    PropertyStore, publishable_listings,
)
from models import (
    FavoriteToggle,
    PropertyListing,
    PropertyNoteUpdate,
    ScrapeJobStatus,
    SearchCriteria,
)
from scraper_service import ScrapeError, run_live_scraper_detailed, scraping_authorized
from snapshot_sync import EVENTS_FILE, PREVIOUS_PRICES_FILE, publish_merged_refresh

logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(message)s")
logger = logging.getLogger("washington-home-search")

APP_VERSION = "3.0.0"

# Files the browser may request from the project root. Anything else is a 404,
# so listing data and source files are never exposed by accident.
STATIC_FILES: Dict[str, tuple] = {
    "/cascades.svg": ("cascades.svg", "image/svg+xml"),
    "/tour.css": ("tour.css", "text/css"),
    "/tour.js": ("tour.js", "application/javascript"),
    "/vendor/fonts/manrope.woff2": ("vendor/fonts/manrope.woff2", "font/woff2"),
    "/vendor/fonts/fraunces.woff2": ("vendor/fonts/fraunces.woff2", "font/woff2"),
    "/site.webmanifest": ("site.webmanifest", "application/manifest+json"),
    "/home-180.png": ("home-180.png", "image/png"),
    "/home-192.png": ("home-192.png", "image/png"),
    "/home-512.png": ("home-512.png", "image/png"),
    "/favicon.svg": ("favicon.svg", "image/svg+xml"),
    "/theme.css": ("theme.css", "text/css"),
    "/styles.css": ("styles.css", "text/css"),
    "/previous-prices.js": ("previous-prices.js", "application/javascript"),
    "/domain.js": ("domain.js", "application/javascript"),
    "/filters.js": ("filters.js", "application/javascript"),
    "/broadband.js": ("broadband.js", "application/javascript"),
    "/storage.js": ("storage.js", "application/javascript"),
    "/media.js": ("media.js", "application/javascript"),
    "/internet.js": ("internet.js", "application/javascript"),
    "/data/listing_events.json": ("data/listing_events.json", "application/json"),
    "/app.js": ("app.js", "application/javascript"),
    "/data/fcc_wa_broadband_by_city.json": (
        os.path.join("data", "fcc_wa_broadband_by_city.json"), "application/json"),
    "/data/coverage.json": ("data/coverage.json", "application/json"),
    "/data/ispmap_top_deals.json": (
        os.path.join("data", "ispmap_top_deals.json"), "application/json"),
    "/data/listing_snapshot.json": (
        os.path.join("data", "listing_snapshot.json"), "application/json"),
}


def read_only() -> bool:
    return os.environ.get("WHS_READ_ONLY") == "1"


def require_writable() -> None:
    if read_only():
        raise HTTPException(status_code=403, detail="Server is in read-only mode.")
    if store.write_blocked:
        raise HTTPException(status_code=503, detail="Storage did not load cleanly. Check the server log.")


def public_listing(listing: Dict[str, Any]) -> Dict[str, Any]:
    """Public/read-only deployments must not publish personal research."""
    return publishable_listings([listing])[0] if read_only() else listing


def query_listings():
    listings = store.all()
    return publishable_listings(listings) if read_only() else listings


store = PropertyStore()


class ScrapeJobTracker:
    """Thread-safe progress and log state for the single live-refresh job."""

    MAX_LOGS = 200

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._state = ScrapeJobStatus()

    def try_start(self) -> bool:
        """Atomically claim the job slot; ``False`` if one is already running."""
        with self._lock:
            if self._state.is_active:
                return False
            self._state = ScrapeJobStatus(is_active=True, progress=5,
                                          message="Initializing live scraper...")
            return True

    def log(self, message: str) -> None:
        logger.info("[Scraper] %s", message)
        with self._lock:
            self._state.logs = (self._state.logs + [message])[-self.MAX_LOGS:]
            self._state.message = message

    def progress(self, percent: int, message: str) -> None:
        with self._lock:
            self._state.progress = percent
            self._state.message = message

    def finish(self, message: str, matched: Optional[int] = None) -> None:
        with self._lock:
            self._state.progress = 100
            self._state.message = message
            if matched is not None:
                self._state.matched_count = matched
            self._state.is_active = False

    def snapshot(self) -> ScrapeJobStatus:
        with self._lock:
            return self._state.model_copy(deep=True)


def _new_payload_cache() -> Dict[str, Any]:
    return {"lock": threading.Lock(), "key": None, "body": b"", "gzip_body": None, "etag": ""}


scrape_job = ScrapeJobTracker()
_background_tasks: set = set()
_payload_caches: Dict[str, Dict[str, Any]] = {
    "json": _new_payload_cache(),
    "compact": _new_payload_cache(),
    "data_js": _new_payload_cache(),
}
_properties_cache = _payload_caches["json"]
_compact_properties_cache = _payload_caches["compact"]


@asynccontextmanager
async def lifespan(_: FastAPI):
    await asyncio.to_thread(store.load, include_user_state=not read_only())
    yield


app = FastAPI(
    title="Washington Home Search API",
    description="REST API for Washington real estate discovery, mapping, comparison, and analysis.",
    version=APP_VERSION,
    lifespan=lifespan,
)

def _accepts_gzip(header: Optional[str]) -> bool:
    if not header:
        return False
    for part in header.split(","):
        token = part.split(";", 1)[0].strip().lower()
        if token == "gzip" and not re.search(r";\s*q=0(?:\.0*)?\s*(?:;|$)", part, re.I):
            return True
    return False


class _NegotiatedGZipMiddleware(GZipMiddleware):
    """Honor RFC 9110 ``gzip;q=0`` opt-outs before Starlette compresses."""

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http":
            accept_enc = next(
                (v.decode("latin-1") for k, v in scope.get("headers", []) if k.lower() == b"accept-encoding"),
                "",
            )
            if not _accepts_gzip(accept_enc):
                await self.app(scope, receive, send)
                return
        await super().__call__(scope, receive, send)


# The UI is served same-origin, so CORS only needs to admit other local ports
# (e.g. a static preview server) - never arbitrary websites.
app.add_middleware(
    CORSMiddleware,
    allow_origin_regex=r"https?://(localhost|127\.0\.0\.1)(:\d+)?",
    allow_methods=["GET", "POST", "PATCH"],
    allow_headers=["Content-Type"],
)
app.add_middleware(_NegotiatedGZipMiddleware, minimum_size=1024, compresslevel=4)


@app.middleware("http")
async def _security_headers(request: Request, call_next):
    response = await call_next(request)
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("Referrer-Policy", "strict-origin-when-cross-origin")
    response.headers.setdefault("X-Frame-Options", "SAMEORIGIN")
    return response


# -----------------------------------------------------------------------------
# Static & raw data routes
# -----------------------------------------------------------------------------

@app.get("/", response_class=HTMLResponse, include_in_schema=False)
def serve_root():
    if not os.path.exists(INDEX_FILE):
        return HTMLResponse("<h1>Washington Home Search: index.html not found</h1>", status_code=404)
    # Only an API-backed page advertises server persistence. Static previews
    # can run on any port without probing an unrelated server.
    with open(INDEX_FILE, encoding="utf-8") as handle:
        html = handle.read().replace('<head>', '<head>\n    <meta name="whs-api" content="enabled">', 1)
    return HTMLResponse(html, headers={"Cache-Control": "no-cache"})


@app.get("/data.js", include_in_schema=False)
def serve_offline_fallback(request: Request):
    # Never return a stale disk bundle containing pre-migration research.
    return listing_payload_response(request, kind="data_js")


def _static_route(url_path: str, relative: str, media_type: str) -> None:
    full_path = os.path.join(BASE_DIR, relative)

    async def handler():
        if not os.path.exists(full_path):
            raise HTTPException(status_code=404, detail=f"{relative} not found")
        return FileResponse(full_path, media_type=media_type, headers={
            "Cache-Control": "public, max-age=604800" if relative.startswith("vendor") else "no-cache"
        })

    app.add_api_route(url_path, handler, methods=["GET"], include_in_schema=False,
                      name=f"static:{relative}")


for _url, (_relative, _type) in STATIC_FILES.items():
    _static_route(_url, _relative, _type)

# Only these pinned map assets are public; do not expose a directory mount.
for _relative in (
    "leaflet/leaflet.js", "leaflet/leaflet.css",
    "markercluster/leaflet.markercluster.js", "markercluster/MarkerCluster.css",
    "markercluster/MarkerCluster.Default.css",
    "leaflet/images/layers.png", "leaflet/images/layers-2x.png",
    "leaflet/images/marker-icon.png", "leaflet/images/marker-icon-2x.png",
    "leaflet/images/marker-shadow.png",
):
    _type = "application/javascript" if _relative.endswith(".js") else "text/css" if _relative.endswith(".css") else "image/png"
    _static_route(f"/vendor/{_relative}", os.path.join("vendor", _relative), _type)


@app.get("/properties.json", include_in_schema=False)
def serve_raw_properties(request: Request):
    """Full listing set including personal research, cached until data changes."""
    return listing_payload_response(request, kind="json")


@app.get("/properties.compact.json", include_in_schema=False)
def serve_compact_properties(request: Request):
    """Lossless browser payload with the same privacy/version rules as the API."""
    return listing_payload_response(request, kind="compact")


def _etag_matches(header: Optional[str], etag: str) -> bool:
    if not header:
        return False
    target = etag.removeprefix("W/").strip()
    for part in header.split(","):
        token = part.strip()
        if token == "*" or token.removeprefix("W/").strip() == target:
            return True
    return False


def listing_payload_response(request: Request, *, kind: str = "json", compact: Optional[bool] = None):
    if compact is not None:
        kind = "compact" if compact else "json"
    accepts_gzip = _accepts_gzip(request.headers.get("accept-encoding"))
    cache = _payload_caches[kind]
    is_data_js = kind == "data_js"
    media_type = "application/javascript" if is_data_js else "application/json"
    with cache["lock"]:
        key = (id(store), store.version, True if is_data_js else read_only())
        if cache["key"] != key:
            listings = publishable_listings(store.all()) if is_data_js else query_listings()
            text = (render_data_js(listings) if is_data_js else
                    render_compact_json(listings) if kind == "compact" else
                    json.dumps(listings, ensure_ascii=False))
            body = text.encode("utf-8")
            cache.update(key=key, body=body, gzip_body=None,
                         etag='W/"' + hashlib.sha256(body).hexdigest() + '"')
        body, etag = cache["body"], cache["etag"]
        headers = {"Cache-Control": "private, no-cache", "ETag": etag, "Vary": "Accept-Encoding"}
        if _etag_matches(request.headers.get("if-none-match"), etag):
            return Response(status_code=304, headers=headers)
        if accepts_gzip:
            if cache["gzip_body"] is None:
                cache["gzip_body"] = gzip.compress(body, compresslevel=4, mtime=0)
            body = cache["gzip_body"]
            headers["Content-Encoding"] = "gzip"
    return Response(body, media_type=media_type, headers=headers)


@app.get("/api/health")
def health():
    if not len(store) or (not read_only() and store.write_blocked):
        raise HTTPException(status_code=503, detail="Listing storage unavailable. Check the server log.")
    return {
        "status": "ok",
        "version": APP_VERSION,
        "listings": len(store),
        "read_only": read_only(),
        "scraping_authorized": scraping_authorized(),
    }


# -----------------------------------------------------------------------------
# Listing queries
# -----------------------------------------------------------------------------

def listing_filters(
    city: Optional[str] = None,
    min_price: Optional[int] = Query(default=None, ge=0),
    max_price: Optional[int] = Query(default=None, ge=0),
    min_beds: Optional[int] = Query(default=None, ge=0, le=20),
    min_baths: Optional[float] = Query(default=None, ge=0, le=20),
    min_sqft: Optional[int] = Query(default=None, ge=0),
    max_sqft: Optional[int] = Query(default=None, ge=0),
    min_lot: Optional[int] = Query(default=None, ge=0),
    min_garage: Optional[int] = Query(default=None, ge=0, le=20),
    min_year: Optional[int] = Query(default=None, ge=0, le=2100),
    max_hoa: Optional[int] = Query(default=None, ge=0),
    min_rating: Optional[int] = Query(default=None, ge=0, le=5),
    favorites_only: bool = False,
    search: Optional[str] = None,
) -> ListingFilter:
    """Query-string filters shared by listings, stats, and CSV export."""
    if min_price is not None and max_price is not None and min_price > max_price:
        raise HTTPException(status_code=422, detail="Minimum price must not exceed maximum price")
    if min_sqft is not None and max_sqft is not None and min_sqft > max_sqft:
        raise HTTPException(status_code=422, detail="Minimum living area must not exceed maximum living area")
    return ListingFilter(
        city=city, min_price=min_price, max_price=max_price, min_beds=min_beds,
        min_baths=min_baths, min_sqft=min_sqft, max_sqft=max_sqft, min_lot=min_lot,
        min_garage=min_garage, min_year=min_year, max_hoa=max_hoa, min_rating=min_rating,
        favorites_only=favorites_only, search=search,
    )


@app.get("/api/properties")
def get_properties(filters: ListingFilter = Depends(listing_filters), sort_by: str = "default"):
    """Filtered and sorted listings. Unknown specs keep their ``unknown_fields`` marker."""
    results = sort_listings(apply_filters(query_listings(), filters), sort_by)
    return JSONResponse(results)


@app.get("/api/properties/{property_id}", response_model=PropertyListing)
def get_property_by_id(property_id: str):
    listing = store.get(property_id)
    if listing is None:
        raise HTTPException(status_code=404, detail="Property listing not found")
    return public_listing(listing)


@app.patch("/api/properties/{property_id}/note", response_model=PropertyListing,
           dependencies=[Depends(require_writable)])
async def update_property_note(property_id: str, note_data: PropertyNoteUpdate):
    """Update notes, rating, and/or favorite; persisted to ``data/user_state.json``."""
    updated = await asyncio.to_thread(
        store.update_user, property_id,
        rating=note_data.rating, user_notes=note_data.user_notes, favorite=note_data.favorite,
    )
    if updated is None:
        raise HTTPException(status_code=404, detail="Property not found")
    return updated


@app.post("/api/properties/{property_id}/favorite", response_model=PropertyListing,
          dependencies=[Depends(require_writable)])
async def toggle_property_favorite(property_id: str, toggle_data: Optional[FavoriteToggle] = None):
    """Set (or, with no body, toggle) the favorite flag."""
    updated = await asyncio.to_thread(
        store.toggle_favorite, property_id, toggle_data.favorite if toggle_data else None)
    if updated is None:
        raise HTTPException(status_code=404, detail="Property not found")
    return updated


@app.get("/api/stats")
def get_properties_stats(filters: ListingFilter = Depends(listing_filters)):
    """Market analytics across all or filtered listings (unknown specs excluded)."""
    return compute_stats(apply_filters(query_listings(), filters))


@app.get("/api/export/csv")
def export_properties_csv(filters: ListingFilter = Depends(listing_filters),
                                sort_by: str = "default"):
    """CSV of matched listings; unknown specifications export as blank cells."""
    listings = sort_listings(apply_filters(query_listings(), filters), sort_by)
    # UTF-8 BOM so Excel decodes non-ASCII text correctly.
    body = "\ufeff" + listings_to_csv(listings)
    return Response(
        body.encode("utf-8"), media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": 'attachment; filename="washington_properties_export.csv"'},
    )


# -----------------------------------------------------------------------------
# Live refresh
# -----------------------------------------------------------------------------

async def run_scraper_job(criteria: Dict[str, Any]) -> None:
    """Collect listings, validate, merge, and synchronize published artifacts."""
    try:
        result = await run_live_scraper_detailed(
            criteria=criteria, log_callback=scrape_job.log, progress_callback=scrape_job.progress)
        collected = result.listings
        is_repo_target = Path(store.properties_file).resolve() == Path(PROPERTIES_FILE).resolve()
        try:
            merged = await asyncio.to_thread(
                lambda: publish_merged_refresh(
                    store,
                    collected,
                    inactive_listings=result.inactive_listings,
                    data_js_file=DATA_JS_FILE,
                    compact_file=COMPACT_FILE,
                    snapshot_file=SNAPSHOT_FILE if is_repo_target else None,
                    index_file=INDEX_FILE if is_repo_target else None,
                    events_file=EVENTS_FILE if is_repo_target else None,
                    previous_prices_file=PREVIOUS_PRICES_FILE if is_repo_target else None,
                    refresh_coverage=is_repo_target,
                )
            )
        except Exception as exc:
            logger.exception("Failed to publish refreshed listings")
            scrape_job.log(f"Error publishing refreshed listings: {exc}")
            scrape_job.finish(f"Scraper error: could not publish refreshed listings: {exc}")
            return
        if merged and merged.total:
            scrape_job.log(f"Merged {merged.total} listings ({merged.added} new, "
                           f"{merged.updated} updated, {merged.removed} removed). Total saved: {len(store)}")
        scrape_job.finish(f"Scan complete! {len(collected)} properties processed.", len(collected))
    except ScrapeError as exc:
        logger.warning("Live refresh stopped: %s", exc)
        scrape_job.log(f"Error occurred during scraping: {exc}")
        scrape_job.finish(f"Scraper error: {exc}")
    except Exception as exc:  # Never leave the job slot claimed.
        logger.exception("Live scraper crashed")
        scrape_job.log(f"Error occurred during scraping: {exc}")
        scrape_job.finish(f"Scraper error: {exc}")


@app.post("/api/search", dependencies=[Depends(require_writable)])
async def start_search(criteria: SearchCriteria):
    """Start the live refresh job in the background."""
    if not scrape_job.try_start():
        raise HTTPException(status_code=409, detail="A scraping job is already running.")
    task = asyncio.create_task(run_scraper_job(criteria.model_dump()))
    _background_tasks.add(task)
    task.add_done_callback(_background_tasks.discard)
    return {"status": "Live scraping job started successfully in background."}


@app.get("/api/status", response_model=ScrapeJobStatus)
async def get_scrape_status():
    """Current refresh job status and console logs."""
    return scrape_job.snapshot()


if __name__ == "__main__":
    import uvicorn

    port = int(os.environ.get("PORT", 8000))
    host = os.environ.get("HOST", "127.0.0.1")
    logger.info("Starting Washington Home Search server on %s:%s%s", host, port,
                " (read-only)" if read_only() else "")
    uvicorn.run(app, host=host, port=port, reload=False)
