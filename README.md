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
- **[`properties.json`](properties.json)** & **[`data.js`](data.js)**: Primary JSON dataset (see `data/listing_snapshot.json` for the current count and acquisition date) and generated `window.WASHINGTON_PROPERTIES` fallback bundle for offline `file://` usage.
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

Light mode is the only maintained appearance. Every page opens in light mode.
For a temporary preview of the legacy theme, open the command palette with
Ctrl+K or / and search for "dark mode". Reload to return to light mode.

Live refresh controls are shown only when a writable backend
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

## Weekly collection on GitHub

[Weekly Washington refresh](.github/workflows/daily.yml) is scheduled on a hosted Ubuntu runner for Wednesdays at 08:37 UTC. That is 12:37 AM Pacific standard time or 1:37 AM Pacific daylight time. A delayed job can start through Thursday UTC. Scheduled collection skips a run if any snapshot was published today or if a full snapshot was published in the same ISO week or fewer than six calendar days ago. This allows a Thursday refresh followed by the next Wednesday's scheduled run. The local computer can be off. The public app never receives collection credentials.

- Enable only while written permission covers collection **and** public display. Set the repository Actions variable `REALTOR_SCRAPING_AUTHORIZED` to `yes`. Remove that variable or disable the workflow to stop collection. Keep any stricter source limits in force.
- Run **replay** to exercise staging, checks and browser tests using saved data only. It neither calls listing sources nor publishes. After a failed live job, investigate before using **resume**. Resume makes a real collection attempt. Automatic retries after failure are blocked. Do not retry while an upstream restriction is active.
- Each scheduled run checks all 20 markets for active listings and requests one Washington fiber file. There are no automatic midweek checks. The weekly window uses the last full collection date, so a partial update does not reset the interval. A full refresh records missing homes as absent. Partial refreshes retain unseen homes and retire an explicitly inactive listing only when its URL and source listing ID match. Cards and details show the observation date and prompt verification after seven days, when carried forward or when undated.
- The pinned HomeHarvest transport is serialized with at least 12 seconds between responses and new requests and an 80-request ceiling. Errors, denial pages, rate limits, partial results and major changes in counts stop publication. No proxy, identity rotation, per-listing detail crawl or automatic resumption. Rate limits can still occur. Scheduled collection never calls ISPMap or provider address forms.
- The runner verifies IDs, completeness, private fields, browser bundles and test suites in its disposable checkout. A successful run publishes only allowlisted data files and cache tokens in one Git commit. Because a workflow-token push does not trigger the branch-based Pages build, the job requests a build explicitly. The parent commit is the backup. If a Pages request fails after a push, check the commit and Pages build before attempting another collection.
- History in `data/listing_events.json` records public price observations, changes, missing listings and returns by stable ID. Git keeps each published version. Changed source listing IDs are signals, not confirmed sales. Details in listing text are quoted with context and do not fill unknown numeric specifications.

## Broadband evidence

`coverage_data.py` converts mapped coordinates to H3 resolution 8 locally. It builds `data/coverage.json` with a compact lookup bound to each listing ID, address, city, ZIP and coordinate pair. Provider records are cached by cell and source vintage. Unmatched homes retain city information if available. Neighborhood evidence is not address-level confirmation.

- [Washington Fiber Overlap Map](https://roblevinson-cloud.github.io/Broadbandmap/wa_fiber_hex_map.html) supplies reported residential fiber providers from FCC technology 50 aggregates. Only matching cell facts are retained. The first import is dated June 30, 2026. These records contain no speeds. The weekly job validates the state, vintage, geometry and totals before merging. New cells may wait until that refresh.
- `data/ispmap_top_deals.json` is the December 9, 2026 ISPMap archive with FCC data dated December 31, 2025. It covers the original Top Deals and North Sound sample. Same-cell matches reuse reports. The one address-only lookup is restricted to the original identity. Multi-technology reports cannot meet speed thresholds. Historic provider brands can differ between vintages.
- The separate city table was derived from the Washington D25 FCC Census Place residential summary. These filters are explicitly citywide. A missing report is unknown.
- For a permitted set of FCC fixed residential downloads, use `python coverage_data.py --fcc-csv path/to/fiber.csv path/to/cable.csv --as-of YYYY-MM-DD` with the actual vintage. Supply all desired technology files together. This replaces the additional FCC CSV layer. The importer keeps paired provider speeds, never FCC location IDs. Raw files belong in ignored `data/fcc/`.
- **Internet availability** filters match one reported provider row. Symmetric means equal advertised download and upload of at least 1,000 Mbps. Provider links open only on demand. **My address check** is the latest private result per home. It stays in this browser and its research backup. Confirm exact unit, installation cost and service with the provider. Earlier neighborhood reports may remain visible even if one provider declines service.
