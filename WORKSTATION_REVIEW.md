# Washington Home Search review · December 12, 2026

[Performance](#performance) · [Features and verification](#features-and-verification) · [Data quality](#data-quality) · [City breakdown](#listing-coverage-by-city) · [File inventory](#file-inventory)

## Changes

- Cards now put values above labels in both rows. Prices, estimated payments and the Details action have clearer visual priority. Narrow cards reserve enough space for unknown specifications. Both themes keep the Washington illustration and existing fonts.
- Rating controls preview the selection on hover. Touch users have more room to rate and remove filters. Each remove button names its filter for screen readers.
- The gallery retains up to 56 recently removed cards, equivalent to two pages. Returning cards reconcile photo position, comparison state, personal changes, financing and coverage. Changing the listing source clears the cache. Seven range inputs now flush a pending animation frame only once on release.
- Added browser coverage for combined filters, range bounds, chip removal, card reuse, pagination, geographic filtering, marker selection, specification clipping and simulated refresh. Updated the rendering fixture and stylesheet/script versions. No production package, listing, scoring rule or private record changed.

## Performance

Median milliseconds in local Chromium 145 at 1280 × 800. Seven page loads per revision with remote images blocked. Each load ran four cycles of Everett, all cities, price descending and Smart Score. The final cycle measured synchronous change handlers with a layout flush between actions. Results describe repeat use with warm cards. A new query still needs to construct previously unseen cards.

| Action | Before | After | Reduction |
|---|---:|---:|---:|
| Select Everett | 7.2 | 1.6 | 78% |
| Return to all cities | 11.3 | 3.2 | 72% |
| Sort by descending price | 7.4 | 2.2 | 70% |
| Restore Smart Score | 8.2 | 2.0 | 76% |

Time from navigation to the harness observing the first card was 189.3 ms before and 172.3 ms after. The approximate initial JavaScript heap was 33.1 MB in both runs. These measurements exclude real photo transfer and do not establish a production load-time or memory improvement. The bounded cache trades additional retained DOM after navigation for faster repeat interactions.

The normal static startup requested one 8,157,991-byte compact file, 59.3% smaller than the 20,054,208-byte source JSON before HTTP compression. It did not fetch the full JSON or the 18,482,108-byte offline bundle on the successful path. The application initially renders 28 homes, then adds 28 per page. Map markers are deferred until a map view is visible.

## Features and verification

| Area | Functionality and evidence |
|---|---|
| Listings | Compact startup, pagination, theme, density, snapshot disclosure, empty results, resets and offline fallback. Tested lossless gallery expansion and invalid compact responses. |
| Search | Address, city, ZIP, description and private notes participate in keyword matching. Tested city counts, note search, no matches, presets and individual chip removal. |
| Filters | Price, area, beds, baths, garage, HOA, lot, year, unit price, rating, favorites, broadband and map area. Checked combined counts against source rows and tested slider minimum gaps. |
| Sorting | Exercised all nine options including source order, Smart Score, price in both directions, unit price, area, lot, year and rating. Checked numeric city sorting and filtered medians. |
| Map | Split and full map, clustering, region shortcuts, street, satellite and terrain layers, resizable divider, fit, reset and visible bounds. Tested marker selection, card highlighting, basemap controls and hidden-view deferral. |
| Detail and tour | Card photos, touch swipe, thumbnails, lightbox, full-image fit, sorted tour, section shortcuts, value signals, similar listings and source links. Tested keyboard navigation, Escape and transitions between tour and details. |
| Research | Shortlist, one-to-five-star ratings, private notes and presets. Verified reloads, local-only storage and writable persistence in isolated state. Comparison supports four homes. Tested clearing, differences, metric highlighting and missing values. |
| Costs | Tested payment assumptions, 100% down, zero interest and persistence. Defaults are 20% down, 30 years, 6.65% interest, 1.02% tax and $1,200 yearly insurance. These are adjustable assumptions. Unknown dues use $0 in the estimate and are flagged. |
| Ranking | Smart Score defaults give 30 points to unit price, 15 each to floor and lot area, and 10 each to garage, year, dues and personal rating. Top Deals uses a separate evaluation. Odd Finds uses evidence from listing descriptions. |
| Analytics | Filtered price, area and lot statistics, distributions and city drill-down. Tests cover all city medians, absent area and zero matches. |
| Utilities | Command palette, shortcuts, CSV download, live refresh capability detection, progress, job logs and completion. Tested refresh with intercepted responses. No provider job ran. |
| Backend | Nine API routes cover health, collection, detail, notes, favorites, statistics, CSV, search and status. Tested write restrictions, API validation, storage, refresh contracts and snapshot publication. |

### Results

| Suite | Passed | Scope |
|---|---:|---|
| Python | 169 | All tests with pinned runtime dependencies including pandas and HomeHarvest |
| Node | 51 | Browser logic, rendering, controls, appearance and startup |
| Chromium 160 | 34 | Static, offline, responsive and touch workflows |
| Firefox 162 | 33 | Same suite except mobile touch emulation |
| WebKit 27.2 | 34 | Includes simulated swipe events on Windows |
| Server browser checks | 2 | Private and public Uvicorn processes with eight disposable listings |

The three engines ran 101 scenario executions with zero unhandled exceptions or failed local requests. These repeat shared scenarios. Chromium 145 also passed all 32 after the test stopped the synthetic swipe briefly before releasing it. Earlier fast swipes intermittently suppressed the next synthetic tap. This does not verify rapid gestures on physical phones.

Both themes were checked at 320, 360, 375, 768, 769, 1024, 1280, 1360, 1440, 1920 and 2560 CSS pixels. At 1440 × 900 and 2560 × 1440, the suite also checked split map alignment, visible markers, drawer bounds and Escape dismissal. The 2560 × 1440 preview fit seven listing columns or four beside a 952-pixel map. A separate 320 × 640 touch flow exercised the split map, city selection, drawer and reset. The illustrated header was checked in both densities. Real listing photos were visually checked at 375, 1280, 1440 and 2560 pixels. Automated workflows used replacement images and map tiles for determinism. External provider availability, every photo URL, real-device assistive technology, production deployment and live scraping remain unverified.

To repeat the suites, install the dependencies in [requirements.txt](requirements.txt), then follow [the verification workflow](.github/workflows/verify.yml). Run the browser suite separately with WHS_BROWSER set to chromium, firefox and webkit. The backend browser harness runs on temporary data.

## Data quality

The December 9 snapshot queried 20 Washington markets through Realtor.com via HomeHarvest. It returned 4,167 source records. Removing 30 inactive records, 30 with missing core data, 133 outside the property type and 246 duplicates left **3,728 homes** across 27 city labels. All have photos, totaling 120,250 gallery entries. Availability and price can change after capture.

| Field | Known | Missing | Median of known | Reported range |
|---|---:|---:|---:|---:|
| Price | 3,728 | 0 | $494,990 | $200,000–$750,000 |
| Price per sqft | 3,728 | 0 | $265 | Derived per listing |
| Interior sqft | 3,728 | 0 | 1,864 | 400–23,350 |
| Lot sqft | 3,377 | 351 | 7,800 | 1–2,424,550 |
| Bedrooms | 3,728 | 0 | 3 | 0–37 |
| Bathrooms | 3,677 | 51 | 2 | 1–5 |
| Garage spaces | 1,746 | 1,982 | 2 | 1–4 |
| Monthly HOA | 2,508 | 1,220 | $0 | $0–$830 |
| Year built | 3,454 | 274 | 1988 | 1885–2027 |

The source flags determine which numbers are known. Check unusual values such as 37 bedrooms, one square foot of land or a 2027 build year against the source before relying on them. Garage filters exclude 53.2% of homes for missing garage data alone.

Both delivery bundles match the source. Validation returned zero errors and 22 warnings. Only 3,707 homes have coordinates. The other 21 remain searchable but cannot appear on the map. The 637-entry FCC lookup lacks Greenacres and Veradale. The separate ISPMap file covers 414 listing IDs. Neither area-level source confirms address service.

## Listing coverage by city

Only known values enter each median. Unit prices use each home’s price divided by its floor area before taking the median. The city field can differ from the original search market.

| City | Homes | Median price | Median $/sqft | Median sqft | Missing coordinates |
|---|---:|---:|---:|---:|---:|
| Bothell | 14 | $696,749 | $418 | 1,696 | 0 |
| Camas | 41 | $649,999 | $287 | 2,176 | 0 |
| Cheney | 50 | $425,000 | $232 | 1,828 | 0 |
| Edmonds | 8 | $616,250 | $493 | 1,332 | 0 |
| Everett | 91 | $639,000 | $406 | 1,618 | 0 |
| Greenacres | 15 | $465,000 | $201 | 2,645 | 0 |
| Hat Island | 12 | $577,000 | $384 | 1,368 | 0 |
| Kennewick | 307 | $450,000 | $249 | 1,886 | 0 |
| Lacey | 8 | $612,475 | $281 | 2,040 | 0 |
| Lake Stevens | 62 | $634,925 | $355 | 1,782 | 0 |
| Lakewood | 2 | $572,495 | $326 | 1,827 | 0 |
| Liberty Lake | 1 | $495,000 | $288 | 1,718 | 0 |
| Lynnwood | 23 | $669,000 | $495 | 1,412 | 0 |
| Marysville | 153 | $619,990 | $335 | 1,874 | 1 |
| Olympia | 229 | $539,999 | $284 | 1,964 | 0 |
| Pasco | 254 | $449,995 | $256 | 1,894 | 8 |
| Reardan | 3 | $450,000 | $272 | 1,393 | 0 |
| Richland | 237 | $515,000 | $254 | 2,095 | 2 |
| Snohomish | 27 | $699,000 | $382 | 1,743 | 0 |
| Spokane | 748 | $409,948 | $208 | 1,971 | 9 |
| Spokane Valley | 184 | $449,900 | $222 | 2,088 | 0 |
| Tacoma | 432 | $497,000 | $312 | 1,554 | 0 |
| Tumwater | 2 | $512,475 | $227 | 2,283 | 0 |
| University Place | 2 | $512,498 | $394 | 1,315 | 0 |
| Vancouver | 564 | $535,000 | $296 | 1,832 | 0 |
| Veradale | 3 | $585,000 | $173 | 2,821 | 0 |
| Yakima | 256 | $410,000 | $237 | 1,800 | 1 |

## File inventory

The 80 tracked files at the start of this audit occupy 48,801,455 bytes in the updated checkout. Counts use working-tree bytes and physical lines. Binary files have no line count. This report is the only added project file. Ignored environments, QA output, caches and personal research data are excluded.

| File | Bytes | Lines | Purpose |
|---|---:|---:|---|
| [.agents/rules/house-finder-quality.md](.agents/rules/house-finder-quality.md) | 2,308 | 30 | Repository design and data rules |
| [.agents/skills/browser-qa/SKILL.md](.agents/skills/browser-qa/SKILL.md) | 3,517 | 61 | Browser verification checklist |
| [.agents/skills/data-pipeline/SKILL.md](.agents/skills/data-pipeline/SKILL.md) | 1,836 | 28 | Listing integrity checklist |
| [.agents/skills/frontend-quality/SKILL.md](.agents/skills/frontend-quality/SKILL.md) | 2,809 | 40 | Interface guidelines |
| [.agents/skills/performance-loop/SKILL.md](.agents/skills/performance-loop/SKILL.md) | 3,171 | 59 | Profiling workflow |
| [.dockerignore](.dockerignore) | 219 | 20 | Image build exclusions |
| [.gitattributes](.gitattributes) | 448 | 18 | Line endings and binary settings |
| [.github/workflows/verify.yml](.github/workflows/verify.yml) | 2,283 | 53 | Automated checks and deployment smoke test |
| [.gitignore](.gitignore) | 589 | 46 | Local state and build exclusions |
| [AGENTS.md](AGENTS.md) | 2,070 | 25 | Workspace instructions |
| [Dockerfile](Dockerfile) | 1,343 | 31 | Runtime container |
| [PERFORMANCE_COMPATIBILITY_REVIEW.md](PERFORMANCE_COMPATIBILITY_REVIEW.md) | 10,314 | 177 | Previous performance review |
| [Procfile](Procfile) | 92 | 1 | Process launcher |
| [README.md](README.md) | 8,916 | 97 | Setup and operations |
| [SYSTEM_AUDIT.md](SYSTEM_AUDIT.md) | 15,002 | 89 | Prior system assessment |
| [UI_QA_REPORT.md](UI_QA_REPORT.md) | 6,485 | 68 | Prior interface assessment |
| [analytics.py](analytics.py) | 11,130 | 276 | Server filters, sorting, market statistics and CSV |
| [app.js](app.js) | 273,646 | 5,209 | Browser state, listings, map, research tools and event handlers |
| [app.py](app.py) | 18,318 | 424 | FastAPI routes, capabilities, static delivery and job control |
| [build_data_js.py](build_data_js.py) | 3,434 | 85 | Offline and compact bundle generator |
| [cascades.svg](cascades.svg) | 9,082 | 123 | Day and night Washington shoreline illustration |
| [compact_data.py](compact_data.py) | 2,109 | 56 | Lossless gallery compression |
| [data.js](data.js) | 18,482,108 | 1 | Offline copy of the listing snapshot |
| [data/fcc_wa_broadband_by_city.json](data/fcc_wa_broadband_by_city.json) | 199,123 | 7,009 | FCC area-level broadband percentages |
| [data/ispmap_top_deals.json](data/ispmap_top_deals.json) | 739,458 | 29,113 | ISPMap evidence for a subset of listings |
| [data/listing_snapshot.json](data/listing_snapshot.json) | 1,758 | 74 | Source, query, rejection counts and coverage limits |
| [datastore.py](datastore.py) | 22,451 | 524 | Atomic listing and private state persistence |
| [favicon.svg](favicon.svg) | 327 | 6 | Application icon |
| [index.html](index.html) | 100,361 | 1,488 | Semantic shell, controls, dialogs and prefetch |
| [models.py](models.py) | 3,469 | 85 | API models and validation |
| [properties.compact.json](properties.compact.json) | 8,157,991 | 1 | Compact web startup data |
| [properties.json](properties.json) | 20,054,208 | 246,137 | Source listing array |
| [pytest.ini](pytest.ini) | 43 | 3 | Python test configuration |
| [render.yaml](render.yaml) | 405 | 13 | Render service configuration |
| [requirements-runtime.txt](requirements-runtime.txt) | 170 | 6 | Production dependency pins |
| [requirements.txt](requirements.txt) | 59 | 3 | Development and testing dependencies |
| [scraper.py](scraper.py) | 7,981 | 169 | Refresh command line |
| [scraper_service.py](scraper_service.py) | 26,613 | 627 | Provider adapter, normalization and import rules |
| [snapshot_sync.py](snapshot_sync.py) | 5,040 | 126 | Snapshot publication and synchronization |
| [start_online.bat](start_online.bat) | 1,313 | 25 | Windows startup helper |
| [styles.css](styles.css) | 118,138 | 3,742 | Layouts, interaction states and breakpoints |
| [tests/backend_qa.cjs](tests/backend_qa.cjs) | 2,465 | 42 | Private and read-only browser assertions |
| [tests/backend_qa.py](tests/backend_qa.py) | 2,137 | 55 | Disposable server and temporary user state |
| [tests/browser_qa.cjs](tests/browser_qa.cjs) | 38,873 | 600 | Cross-engine workflows and screenshots |
| [tests/conftest.py](tests/conftest.py) | 1,638 | 61 | Shared Python fixtures |
| [tests/frontend_appearance.test.cjs](tests/frontend_appearance.test.cjs) | 7,512 | 141 | Appearance, theme and layout contracts |
| [tests/frontend_controls.test.cjs](tests/frontend_controls.test.cjs) | 11,341 | 200 | Map, divider and Odd Finds tests |
| [tests/frontend_filtering.test.cjs](tests/frontend_filtering.test.cjs) | 15,038 | 280 | Filter and scoring tests |
| [tests/frontend_reliability.test.cjs](tests/frontend_reliability.test.cjs) | 20,820 | 383 | Persistence, accessibility and rendering tests |
| [tests/frontend_startup.test.cjs](tests/frontend_startup.test.cjs) | 3,902 | 70 | Startup, decoding and fallback tests |
| [tests/test_analytics.py](tests/test_analytics.py) | 4,978 | 117 | Server analytics tests |
| [tests/test_api.py](tests/test_api.py) | 11,933 | 243 | HTTP routes and write restrictions |
| [tests/test_broadband_snapshot.py](tests/test_broadband_snapshot.py) | 1,548 | 27 | Coverage data checks |
| [tests/test_compact_data.py](tests/test_compact_data.py) | 1,297 | 32 | Packing round-trip tests |
| [tests/test_data_integrity.py](tests/test_data_integrity.py) | 8,305 | 184 | Snapshot invariants |
| [tests/test_datastore.py](tests/test_datastore.py) | 15,506 | 338 | Storage and state isolation tests |
| [tests/test_scraper_cli.py](tests/test_scraper_cli.py) | 8,246 | 165 | Refresh command tests |
| [tests/test_scraper_service.py](tests/test_scraper_service.py) | 14,643 | 344 | Provider and normalization tests |
| [tests/test_snapshot_pipeline.py](tests/test_snapshot_pipeline.py) | 18,329 | 372 | End-to-end publication tests |
| [theme.css](theme.css) | 6,209 | 210 | Fonts, color and spacing tokens |
| [tour.css](tour.css) | 8,754 | 221 | Tour layout |
| [tour.js](tour.js) | 8,929 | 189 | Photo tour state and controls |
| [validate_data.py](validate_data.py) | 10,112 | 232 | Schema, coordinate and bundle audit |
| [vendor/README.md](vendor/README.md) | 1,059 | 17 | Vendor provenance |
| [vendor/fonts/fraunces-LICENSE.txt](vendor/fonts/fraunces-LICENSE.txt) | 4,504 | 93 | Fraunces terms |
| [vendor/fonts/fraunces.woff2](vendor/fonts/fraunces.woff2) | 36,620 | — | Display typeface |
| [vendor/fonts/manrope-LICENSE.txt](vendor/fonts/manrope-LICENSE.txt) | 4,386 | 93 | Manrope terms |
| [vendor/fonts/manrope.woff2](vendor/fonts/manrope.woff2) | 24,532 | — | Interface typeface |
| [vendor/leaflet/LICENSE](vendor/leaflet/LICENSE) | 1,395 | 26 | Leaflet terms |
| [vendor/leaflet/images/layers-2x.png](vendor/leaflet/images/layers-2x.png) | 1,259 | — | High-density layer switcher |
| [vendor/leaflet/images/layers.png](vendor/leaflet/images/layers.png) | 696 | — | Layer switcher |
| [vendor/leaflet/images/marker-icon-2x.png](vendor/leaflet/images/marker-icon-2x.png) | 2,464 | — | High-density default pin |
| [vendor/leaflet/images/marker-icon.png](vendor/leaflet/images/marker-icon.png) | 1,466 | — | Default pin |
| [vendor/leaflet/images/marker-shadow.png](vendor/leaflet/images/marker-shadow.png) | 618 | — | Pin shadow |
| [vendor/leaflet/leaflet.css](vendor/leaflet/leaflet.css) | 14,806 | 661 | Leaflet layout |
| [vendor/leaflet/leaflet.js](vendor/leaflet/leaflet.js) | 147,557 | 6 | Leaflet map engine |
| [vendor/markercluster/LICENSE](vendor/markercluster/LICENSE) | 1,072 | 20 | Clustering terms |
| [vendor/markercluster/MarkerCluster.Default.css](vendor/markercluster/MarkerCluster.Default.css) | 1,346 | 60 | Default cluster appearance |
| [vendor/markercluster/MarkerCluster.css](vendor/markercluster/MarkerCluster.css) | 886 | 14 | Cluster mechanics styles |
| [vendor/markercluster/leaflet.markercluster.js](vendor/markercluster/leaflet.markercluster.js) | 34,137 | 2 | Marker clustering engine |
