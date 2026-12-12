# Washington Home Search — Property Research Workstation

A high-density residential property research workstation for analyzing, filtering, mapping, and comparing single-family listings across Washington State.

The [October 30 system audit](SYSTEM_AUDIT.md) documents the system breakdown,
competitor/reference review, implemented fixes, measured performance, and verification.
The [local performance and compatibility review](PERFORMANCE_COMPATIBILITY_REVIEW.md)
records the subsequent startup-payload, browser-compatibility, and UI improvements.

## Live Deployment
- **GitHub Pages (Static Workstation)**: `https://lucuket.github.io/washington-house-finder/`

## Architecture Overview

### Frontend Workstation (Static-First)
- **[`index.html`](index.html)**: Semantic workstation shell with split cards/map view, full-bleed GIS map, top value deals evaluation view, reactive analytics dashboard, side-by-side comparison matrix, and mortgage calculator.
- **[`app.js`](app.js)**: Vanilla JavaScript client engine with O(1) property lookup (`Map`), lazy Leaflet popup binding, `unknown_fields`-aware filtering/scoring, FCC broadband city coverage integration, URL hash state sync, and local persistence (`localStorage`).
- **[`styles.css`](styles.css)**: High-density workstation design system using CSS custom properties without external UI frameworks or glassmorphism.
- **[`properties.json`](properties.json)** & **[`data.js`](data.js)**: Primary JSON dataset (3,728 Washington listings, refreshed December 9, 2026) and generated `window.WASHINGTON_PROPERTIES` fallback bundle for offline `file://` usage.
- **[`properties.compact.json`](properties.compact.json)**: Preferred lossless startup payload. Repeated photo URL text is packed; galleries expand in memory only when accessed. The original listing array and offline fallback remain available.
- **[`vendor/`](vendor/README.md)**: Pinned Leaflet assets, marker clustering, and local Manrope and Fraunces fonts with their licenses.
- **[`tour.js`](tour.js)** and **[`tour.css`](tour.css)** implement full-screen home tours. The tour reuses the listing engine's filters, scoring, city benchmarks, and saved research.
- **[`data/fcc_wa_broadband_by_city.json`](data/fcc_wa_broadband_by_city.json)**: Derived FCC Broadband Data Collection (BDC) city-level fiber and cable coverage summary.

### Modular Python Backend & Data Pipeline
- **[`app.py`](app.py)**: FastAPI backend with lifespan-managed `PropertyStore`, GZip compression, localhost-only CORS, whitelisted static asset serving, read-only deployment guard (`WHS_READ_ONLY=1`), and non-blocking user-state persistence.
- **[`datastore.py`](datastore.py)**: Thread-safe `PropertyStore` separating publishable listing data (`properties.json`) from personal research state (`data/user_state.json`), with atomic file writes, WA coordinate bounds checking, and URL-based merge deduplication.
- **[`analytics.py`](analytics.py)**: Pure filtering (`ListingFilter`, `apply_filters`), sorting (`sort_listings` with unknown-metric-last ordering), market statistics (`compute_stats`), and CSV export (`listings_to_csv` with spreadsheet formula-injection protection).
- **[`models.py`](models.py)**: Pydantic v2 schemas for `PropertyListing`, `SearchCriteria`, `PropertyNoteUpdate`, and `ScrapeStatus`.
- **[`scraper_service.py`](scraper_service.py)**, **[`scraper.py`](scraper.py)** & **[`snapshot_sync.py`](snapshot_sync.py)**: Permission-gated CLI and service (`REALTOR_SCRAPING_AUTHORIZED=yes`) supporting both incremental criteria merges and full `--snapshot` refreshes that preserve saved IDs/research and sync `data/listing_snapshot.json`, `index.html`, and browser bundles.
- **[`build_data_js.py`](build_data_js.py)** & **[`compact_data.py`](compact_data.py)**: Generate both browser bundles from the source JSON, with `--check` verification and lossless photo packing.
- **[`validate_data.py`](validate_data.py)**: Dataset & static bundle integrity validator (`--strict`, `--json`).
- **[`tests/`](tests/)** covers storage, analytics, API routes, scraper normalization, snapshot integrity, and browser workflows. [CI](.github/workflows/verify.yml) also builds and smoke-tests the public Docker image.

## Working with listings

- On a phone, swipe across the address or listing facts to switch homes. Swipe across the main photo to change pictures. Swipe down from the header or right from the left edge to return to results.
- Set **My progress** on a listing, then filter by stage. **Rejected** records your decision. Use **Hide home** separately to remove it from results. Browser backups include your stages.
- Select the header heart to see **My shortlist**. Counts and private note previews reflect saved homes matching your active filters. Clear filters to broaden the search.
- Use **Share** on a listing to send a direct link without your notes, search terms, progress or map boundary. The recipient needs access to the same site and the home must still be in its snapshot.
- In **Map** or **Split**, select **Draw**, tap at least three corners, then select **Apply**. You can pan or zoom between taps. With the map focused, use the arrow keys to pan and Enter to place a corner at the center. Drawn areas persist in saved searches and search URLs. Remove the **Drawn area** filter to include homes outside the boundary and homes without coordinates.

- Choose **Tour homes** or press **T** to step through results in their current sort order. The camera counter on a photo starts at that home. Use **← / →** or swipe to change photos, **↑ / ↓** to switch homes, **F** to save, **C** to compare, and **Esc** to return. The chart shows the snapshot's city distribution of price per square foot. The solid line marks this home and the dashed line marks the city median.
- The price histogram covers the entire snapshot. Moving either slider highlights the selected range. The summary above the grid updates for the current filters.

- Press `/` to open the filters and focus search. The panel button beside the results heading frees up space for the map. On mobile, use **Filters** in the bottom navigation.
- Focus a desktop view tab and use the arrow keys to change views. **Home** and **End** jump to the first and last tabs. **Ctrl+K** or **Cmd+K** opens the command palette.
- Select the monthly estimate to adjust payment assumptions. Expand a listing's coverage row for provider details, the FCC map, and Street View. Coverage summaries do not confirm service at an address.
- In **Analytics**, **Compare cities** shows the matching homes in each city. Select a city to open its listings while keeping the other filters. These medians describe the filtered sample. The deal indicators on listing cards use the full snapshot's city benchmarks.

## Common Commands

Appearance and UI verification: [UI_QA_REPORT.md](UI_QA_REPORT.md). The workstation
supports persistent light/dark mode and follows the system appearance until a
mode is selected. Live refresh controls are shown only when a writable backend
confirms scraping authorization; the public static site uses the saved snapshot.
Public Render, Docker, and tunnel configurations default to `WHS_READ_ONLY=1`;
read-only API responses omit private research. Use writable mode only for private use.

Use Python 3.12 for the tested dependency set. The server advertises API support in its HTML so private saves work on custom ports. A missing or empty dataset makes the health endpoint return HTTP 503. If existing files cannot be read cleanly, writes are blocked. Back up the files, repair or restore them, and restart the server. Public mode skips loading and migrating private research.

```powershell
python -m pip install -r requirements.txt
python -m pip check

# Run the local FastAPI workstation server (http://127.0.0.1:8000)
python app.py

# Validate dataset, unknown_fields invariants, and data.js synchronization
python validate_data.py
python build_data_js.py --check

# Run the automated test suite
python -m pytest -q
node --test tests/frontend_*.test.cjs
```

After refreshing listing data, run `python build_data_js.py` to regenerate both
browser bundles. The backend refresh and CLI refresh do this automatically
unless the CLI's `--no-build` option is selected. File previews load `data.js`
directly; HTTP hosting uses the smaller payload with the original JSON as fallback.

Optional browser QA requires an existing Playwright installation and its test
browser binaries; see [tests/browser_qa.cjs](tests/browser_qa.cjs). Set
`WHS_PLAYWRIGHT` to the installed module if it is outside Node's module path,
`WHS_BROWSER` to `chromium`, `firefox`, or `webkit`, and optionally
`WHS_BROWSER_EXECUTABLE` to an installed browser executable. Then run
`node tests/browser_qa.cjs` for static and offline workflows and `python tests/backend_qa.py` for Chromium against a disposable FastAPI server. The latter writes sample notes only in a temporary directory. No live scraping or production credentials are needed.

## Neighborhood broadband snapshot

`data/ispmap_top_deals.json` contains ISPMap residential provider data for the
24 default Top Deals and 390 North Sound listings in the December 9, 2026
snapshot: Everett, Marysville, Lake Stevens, Lynnwood, Snohomish, Bothell,
Edmonds, and Hat Island. The data was refreshed December 9, 2026 with the
user's stated permission; the source reported FCC data as of December 31,
2025. Results describe an H3 resolution-8 cell around a listing: providers and
speeds can be reported elsewhere in that cell. Confirm service at the address
with the FCC and provider. One Marysville listing has no coordinates in the
listing data; its cell comes from ISPMap's address search and the map position
is not independently verified. Entries are shown only while listing ID,
address, ZIP, and coordinates match the snapshot. The city broadband filter
still filters city coverage, not address or neighborhood service.
