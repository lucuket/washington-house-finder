/* ==========================================================================
   Washington Home Search — Application Engine & State Management
   High-Density Property Research Workstation
   ========================================================================== */

document.addEventListener('DOMContentLoaded', () => {
    'use strict';

    // -------------------------------------------------------------------------
    // Global Application State & Storage Keys
    // -------------------------------------------------------------------------
    const STORAGE_PRESETS_KEY = 'wa_home_search_presets_v1';
    const STORAGE_WEIGHTS_KEY = 'wa_home_search_weights_v1';
    const STORAGE_MORTGAGE_KEY = 'wa_home_search_mortgage_v1';
    const STORAGE_RECENT_KEY = 'wa_home_search_recent_v1';
    const STORAGE_DENSITY_KEY = 'wa_home_search_density_v1';
    const STORAGE_USER_DATA_KEY = 'wa_home_search_userdata_v1';
    const STORAGE_COMPARE_KEY = 'wa_home_search_compare_v1';
    const API_CANDIDATE = window.location.protocol.startsWith('http')
        && !!document.querySelector('meta[name="whs-api"][content="enabled"]');
    let API_WRITES_ENABLED = false;
    let scraperAvailable = false;
    let backendCapabilitiesPromise = null;

    // Legacy appearance is available only by command for the current page.
    function toggleTheme() {
        const root = document.documentElement;
        const dark = root.dataset.theme !== 'dark';
        root.dataset.theme = dark ? 'dark' : 'light';
        document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#171a1c' : '#fffefa');
    }

    async function detectBackendCapabilities() {
        if (!API_CANDIDATE) return;
        try {
            const health = await fetchJson('/api/health', 3000);
            if (health.status !== 'ok' || typeof health.read_only !== 'boolean') return;
            API_WRITES_ENABLED = !health.read_only;
            scraperAvailable = API_WRITES_ENABLED && health.scraping_authorized === true;
            document.getElementById('btn-open-scraper')?.classList.toggle('hidden', !scraperAvailable);
        } catch (_) { /* Static hosting keeps personal research in local storage. */ }
    }

    let allProperties = [];
    let propertyById = new Map();
    let filteredProperties = [];
    let matchesInSourceOrder = [];
    // Two batches cover a city switch and a sort, regardless of how far the user paged.
    const recentCards = new Map();
    let activePhotoIndices = {}; // propId -> current image index
    let comparisonSet = new Set(); // Set of propIds (max 4)
    let activeView = 'grid'; // 'split' | 'grid' | 'map' | 'deals' | 'analytics' | 'odd'
    let galleryDirty = false;
    let galleryNeedsReset = false;
    let selectedPropId = null; // currently selected property in drawer
    let recentPropertyIds = [];

    function getPropertyById(propId) {
        return propertyById.get(propId) || allProperties.find(p => p.id === propId) || null;
    }

    // Use AbortController instead of requiring the newer AbortSignal.timeout.
    // Keep the deadline active through body decoding, and release every timer.
    async function fetchJson(url, timeout = 10000) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeout);
        try {
            const response = await fetch(url, { signal: controller.signal });
            if (!response.ok) throw new Error(`Request failed (${response.status})`);
            return await response.json();
        } finally {
            clearTimeout(timer);
        }
    }

    function listenMedia(media, listener) {
        if (typeof media.addEventListener === 'function') media.addEventListener('change', listener);
        else if (typeof media.addListener === 'function') media.addListener(listener);
    }

    function decodeListingPayload(payload) {
        const packed = payload?.format === 'whs-photos-v1';
        const records = packed ? payload.listings : payload;
        if (!Array.isArray(records)) throw new Error('Invalid listing payload');
        return records.map(record => {
            if (!record || typeof record !== 'object' || typeof record.id !== 'string') throw new Error('Invalid listing record');
            const property = { ...record, photos: Array.isArray(record.photos) ? record.photos : [] };
            const photos = property.photos;
            if (packed && photos.length === 3 && Array.isArray(photos[2])) {
                const [prefix, suffix, parts] = photos;
                if (typeof prefix !== 'string' || typeof suffix !== 'string' || !parts.every(part => typeof part === 'string')) {
                    throw new Error('Invalid packed gallery');
                }
                // Expand a gallery only when a card/drawer actually uses it.
                // Off-screen homes retain short URL parts until then.
                Object.defineProperty(property, 'photos', {
                    enumerable: true, configurable: true,
                    get() {
                        const urls = parts.map(part => prefix + part + suffix);
                        Object.defineProperty(property, 'photos', { value: urls, enumerable: true, configurable: true, writable: true });
                        return urls;
                    }
                });
            }
            return property;
        });
    }

    // Filter Criteria Defaults & Active State
    const FILTER_DEFAULTS = Object.freeze({
        search: '',
        city: 'all',
        minPrice: 200000,
        maxPrice: 750000,
        minBeds: 0,
        minBaths: 0,
        minSqft: 0,
        maxSqft: 6000,
        minGarage: 0,
        minLot: 0,
        minYear: 0,
        maxHoa: 300,
        maxMonthly: 0,
        change: '',
        stage: '',
        maxPpsqft: 500,
        minRating: 0,
        favoritesOnly: false,
        hiddenOnly: false,
        broadbandType: 'all',
        internet: null,
        sortBy: 'smart_score',
        area: null,
        mapBoundsOnly: false
    });

    const filterState = { ...FILTER_DEFAULTS };

    // Smart Score Factor Weights (Sum = 100)
    let scoreWeights = {
        ppsqft: 30,
        sqft: 15,
        lot: 15,
        garage: 10,
        year: 10,
        hoa: 10,
        rating: 10
    };

    // User Mortgage Assumptions Defaults
    let mortgageAssumptions = {
        downPct: 20,
        termYears: 30,
        rate: 6.65,
        taxRate: 1.02,
        insurance: 1200
    };

    // City Medians Cache
    let cityMedians = {};
    let marketMedians = { price: 0, ppsqft: 0, sqft: 0, lot: 0 };

    // Modal Contexts & Timers
    let currentLightboxProp = null;
    let currentLightboxIndex = 0;
    let scraperPollTimer = null;
    let searchDebounceTimer = null;
    let mapBoundsDebounceTimer = null;
    const noteSaveTimers = new Map();
    const apiSaveQueues = new Map();
    let userDataCache = null;
    let storageWarningShown = false;

    // Shared fast number formatter (avoids repeated Intl / locale lookups in hot loops)
    const NUM_FMT = typeof Intl !== 'undefined' ? new Intl.NumberFormat('en-US') : null;
    const fmtInt = value => (NUM_FMT ? NUM_FMT.format(value) : value.toLocaleString());

    // Security & Sanitization Utilities
    function hasListingMetric(property, field) {
        if (!Number.isFinite(property[field])) return false;
        const unknown = property.unknown_fields;
        if (Array.isArray(unknown)) return unknown.length === 0 || !unknown.includes(field);
        return property[field] > 0;
    }

    // Shared quickselect median helpers (in-place O(n); mutates the input array).
    const quickselect = (arr, k) => {
        let left = 0, right = arr.length - 1;
        while (left < right) {
            const pivot = arr[(left + right) >>> 1];
            let i = left, j = right;
            while (i <= j) {
                while (arr[i] < pivot) i++;
                while (arr[j] > pivot) j--;
                if (i <= j) {
                    const tmp = arr[i]; arr[i] = arr[j]; arr[j] = tmp;
                    i++; j--;
                }
            }
            if (j < k) left = i;
            if (k < i) right = j;
        }
        return arr[k];
    };

    const medianOf = (values) => {
        const n = values ? values.length : 0;
        if (!n) return 0;
        const mid = n >>> 1;
        const hi = quickselect(values, mid);
        if (n & 1) return hi;
        let lo = values[0];
        for (let i = 1; i < mid; i++) if (values[i] > lo) lo = values[i];
        return (lo + hi) / 2;
    };

    // Price per sqft, or null when sqft is unknown / price is not positive (never fabricates via sqft=0 or 1).
    const listingPpsqftValue = (p) => (!hasListingMetric(p, 'sqft') || !(p.price > 0)) ? null : p.price / p.sqft;

    function listingMetric(property, field, suffix = '') {
        if (!hasListingMetric(property, field)) return 'Unknown';
        const value = field === 'year_built' ? String(property[field]) : property[field].toLocaleString();
        return `${value}${suffix}`;
    }

    function listingHoa(property) {
        if (!hasListingMetric(property, 'hoa')) return 'HOA unknown';
        return property.hoa === 0 ? 'No HOA ($0)' : `$${property.hoa}/mo HOA`;
    }

    function listingPpsqft(property) {
        return hasListingMetric(property, 'sqft') && property.sqft > 0
            ? `$${Math.round(property.price / property.sqft)}/sqft` : '$/sqft unknown';
    }

    function escapeHtml(str) {
        if (str === null || str === undefined) return '';
        return String(str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#039;');
    }

    function safeUrl(url) {
        if (!url || typeof url !== 'string') return '#';
        const trimmed = url.trim();
        // Reject attribute-breaking characters so interpolated src/href values
        // cannot escape their quotes (dataset URLs are always encoded).
        if (/["'<>\s`]/.test(trimmed)) return '#';
        if (/^(https?:\/\/|mailto:|\/|\.\/)/i.test(trimmed)) {
            return trimmed;
        }
        return '#';
    }

    // Downsizes Realtor CDN photos for small surfaces (cards, popups, deal tiles).
    // Full-resolution URLs are still used in the detail drawer and lightbox.
    function thumbUrl(url, width = 600) {
        if (!url || typeof url !== 'string') return url;
        if (/(?:^|\/\/)(?:ap|nh)\.rdcpix\.com\//i.test(url)) {
            // This CDN encodes its actual size in the filename. Query-only
            // changes leave a 960px image unchanged, even for a 100px thumbnail.
            return url.replace(/w\d+_h\d+_x\d+(?=\.(?:webp|jpe?g|png))/i,
                `w${width}_h${Math.round(width * 0.75)}_x1`).replace(/([?&])w=\d+/, '$1w=' + width);
        }
        return url;
    }

    // Neutral inline placeholder for missing or broken listing photos.
    // Preserves zero-fabrication data integrity without displaying arbitrary stock homes.
    const PHOTO_PLACEHOLDER = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 250" fill="none">' +
        '<rect width="400" height="250" fill="#f1f5f9"/>' +
        '<path d="M160 145l40-32 40 32v40h-80z" stroke="#94a3b8" stroke-width="3" stroke-linejoin="round" fill="none"/>' +
        '<path d="M150 145l50-40 50 40" stroke="#94a3b8" stroke-width="3" stroke-linecap="round"/>' +
        '<circle cx="230" cy="115" r="8" fill="#94a3b8"/>' +
        '<text x="200" y="210" font-family="system-ui, -apple-system, sans-serif" font-size="12" font-weight="600" fill="#64748b" text-anchor="middle">No Photo Available</text>' +
        '</svg>'
    );

    function safePhotoSrc(url, width = 0) {
        const candidate = width > 0 ? thumbUrl(url, width) : url;
        const clean = safeUrl(candidate);
        return clean !== '#' ? clean : PHOTO_PLACEHOLDER;
    }

    const PHOTO_PRELOAD_LIMIT = 24;
    const photoPreloadCache = new Map();

    function handleSafeImgError(event) {
        const imgEl = event.currentTarget;
        if (imgEl && !imgEl.dataset.fallback) {
            imgEl.dataset.fallback = '1';
            imgEl.src = PHOTO_PLACEHOLDER;
        }
    }

    function applySafeImgSrc(imgEl, url, width = 0) {
        if (!imgEl) return;
        const nextSrc = safePhotoSrc(url, width);
        if (imgEl.dataset.photoSrc === nextSrc && !imgEl.dataset.fallback) return;
        delete imgEl.dataset.fallback;
        imgEl.dataset.photoSrc = nextSrc;
        imgEl.onerror = handleSafeImgError;
        imgEl.src = nextSrc;
    }

    function cachePreloadedPhoto(src, { priority = 'low', decode = true } = {}) {
        if (!src || src === PHOTO_PLACEHOLDER || typeof Image !== 'function') return;
        if (photoPreloadCache.has(src)) {
            const existing = photoPreloadCache.get(src);
            photoPreloadCache.delete(src);
            photoPreloadCache.set(src, existing);
            return;
        }
        const img = new Image();
        img.decoding = 'async';
        if ('fetchPriority' in img) img.fetchPriority = priority;
        img.onerror = () => {
            if (photoPreloadCache.get(src) === img) photoPreloadCache.delete(src);
        };
        img.src = src;
        if (decode && typeof img.decode === 'function') img.decode().catch(() => {});
        photoPreloadCache.set(src, img);
        while (photoPreloadCache.size > PHOTO_PRELOAD_LIMIT) {
            const oldestKey = photoPreloadCache.keys().next().value;
            photoPreloadCache.delete(oldestKey);
        }
    }

    // -------------------------------------------------------------------------
    // DOM Element References
    // -------------------------------------------------------------------------
    const totalCountBadge = document.getElementById('total-count-badge');
    const matchedCountBadge = document.getElementById('matched-count-badge');
    const favoritesCountBadge = document.getElementById('favorites-count-badge');
    const favoritesBadgeBtn = document.getElementById('favorites-badge-btn');
    const resultsCountLabel = document.getElementById('results-count-label');
    const activeFilterTags = document.getElementById('active-filter-tags');
    const cardsGrid = document.getElementById('cards-grid');
    const emptyStateNotice = document.getElementById('empty-state-notice');
    const btnEmptyReset = document.getElementById('btn-empty-reset');

    // Sidebar Filter Elements
    const searchInput = document.getElementById('search-input');
    const clearSearchBtn = document.getElementById('clear-search-btn');
    const citySelect = document.getElementById('city-select');
    const priceMinSlider = document.getElementById('price-min-slider');
    const priceMaxSlider = document.getElementById('price-max-slider');
    const priceRangeDisplay = document.getElementById('price-range-display');
    const bedsPillGroup = document.getElementById('beds-pill-group');
    const bathsPillGroup = document.getElementById('baths-pill-group');
    const garagePillGroup = document.getElementById('garage-pill-group');
    const sqftMinSlider = document.getElementById('sqft-min-slider');
    const sqftMaxSlider = document.getElementById('sqft-max-slider');
    const sqftRangeDisplay = document.getElementById('sqft-range-display');
    const changeFilter = document.getElementById('change-filter');
    const monthlyLimit = document.getElementById('monthly-limit');
    const hoaSlider = document.getElementById('hoa-slider');
    const hoaDisplay = document.getElementById('hoa-display');
    const btnToggleAdvanced = document.getElementById('btn-toggle-advanced');
    const advancedFiltersBody = document.getElementById('advanced-filters-body');
    const lotSlider = document.getElementById('lot-slider');
    const lotDisplay = document.getElementById('lot-display');
    const yearSelect = document.getElementById('year-select');
    const maxPpsqftSlider = document.getElementById('max-ppsqft-slider');
    const maxPpsqftDisplay = document.getElementById('max-ppsqft-display');
    const ratingFilter = document.getElementById('rating-filter');
    const broadbandFilter = document.getElementById('broadband-filter');
    const filterFavoritesToggle = document.getElementById('filter-favorites-toggle');
    const filterHiddenToggle = document.getElementById('filter-hidden-toggle');
    const hiddenCount = document.getElementById('hidden-count');
    const homeStage = document.getElementById('home-stage');
    const stageFilter = document.getElementById('stage-filter');
    for (const option of [...homeStage.options].slice(1)) stageFilter.add(option.cloneNode(true));
    const validStage = value => [...homeStage.options].some(option => option.value === value);
    const drawerHideHome = document.getElementById('drawer-hide-home');
    const btnResetFilters = document.getElementById('btn-reset-filters');
    const sortDropdown = document.getElementById('sort-dropdown');

    // Market Quick Stats
    const toolbarMedian = document.getElementById('toolbar-median');
    const tourStart = document.getElementById('start-tour');
    const toolbarUnitPrice = document.getElementById('toolbar-unit-price');
    const marketAvgPrice = document.getElementById('market-avg-price');
    const marketAvgPpsqft = document.getElementById('market-avg-ppsqft');
    const marketAvgSqft = document.getElementById('market-avg-sqft');
    const marketAvgLot = document.getElementById('market-avg-lot');

    // Topbar Toolbar Elements
    const btnPresetsMenu = document.getElementById('btn-presets-menu');
    const presetBackdrop = document.getElementById('preset-backdrop');
    const presetDropdownMenu = document.getElementById('preset-dropdown-menu');
    const btnClosePresets = document.getElementById('btn-close-presets');
    const activePresetLabel = document.getElementById('active-preset-label');
    const customPresetsList = document.getElementById('custom-presets-list');
    const btnSaveCurrentPreset = document.getElementById('btn-save-current-preset');
    let activePresetKey = null;
    const btnOpenCmdPalette = document.getElementById('btn-open-cmd-palette');
    const btnDensityToggle = document.getElementById('btn-density-toggle');
    const btnOpenScoring = document.getElementById('btn-open-scoring');
    const btnExportCsv = document.getElementById('btn-export-csv');
    const btnOpenScraper = document.getElementById('btn-open-scraper');

    // Workspace & View Tabs
    const viewControls = Array.from(document.querySelectorAll('.view-tab-btn[data-view]'), tab => ({
        mode: tab.dataset.view,
        tab,
        mobile: document.getElementById(`mob-nav-${tab.dataset.view}`)
    }));
    const workspaceTitle = document.getElementById('workspace-title');
    const workspaceViewport = document.getElementById('workspace-viewport');
    const oddFindsGrid = document.getElementById('odd-finds-grid');
    const oddFindsCount = document.getElementById('odd-finds-count');
    const oddFindsEmpty = document.getElementById('odd-finds-empty');
    const btnOddSurprise = document.getElementById('btn-odd-surprise');
    const btnOddToggleAll = document.getElementById('btn-odd-toggle-all');
    const oddRotationLabel = document.getElementById('odd-rotation-label');
    const ODD_MONTHLY_BATCH_SIZE = 12;
    let showAllOddFinds = false;
    let currentOddFinds = [];
    let currentDeals = [];
    const oddFindsCache = new Map();

    // Top Deals View Elements
    const dealsEvaluationGrid = document.getElementById('deals-evaluation-grid');
    const dealsTotalCount = document.getElementById('deals-total-count');
    const dealsAvgDiscount = document.getElementById('deals-avg-discount');
    const dealsAvgDollarSavings = document.getElementById('deals-avg-dollar-savings');
    const dealsTopCity = document.getElementById('deals-top-city');
    const dealsFilterPills = document.getElementById('deals-filter-pills');

    // Map Overlays
    const mapMarkerCount = document.getElementById('map-marker-count');
    const mapBoundsFilterToggle = document.getElementById('map-bounds-filter-toggle');
    const btnMapFitResults = document.getElementById('btn-map-fit-results');
    const btnMapResetView = document.getElementById('btn-map-reset-view');

    // Property Detail Drawer Elements
    const propertyDetailDrawer = document.getElementById('property-detail-drawer');
    const drawerBackdrop = document.getElementById('drawer-backdrop');
    const btnCloseDrawer = document.getElementById('btn-close-drawer');
    const btnDrawerPrev = document.getElementById('btn-drawer-prev');
    const btnDrawerNext = document.getElementById('btn-drawer-next');
    const btnDrawerFavorite = document.getElementById('btn-drawer-favorite');
    const drawerAddress = document.getElementById('drawer-address');
    const drawerCityZip = document.getElementById('drawer-city-zip');
    const drawerActiveImg = document.getElementById('drawer-active-img');
    const btnDrawerImgPrev = document.getElementById('btn-drawer-img-prev');
    const btnDrawerImgNext = document.getElementById('btn-drawer-img-next');
    const drawerImgCur = document.getElementById('drawer-img-cur');
    const drawerImgTot = document.getElementById('drawer-img-tot');
    const btnDrawerFullscreen = document.getElementById('btn-drawer-fullscreen');
    const drawerThumbnailsStrip = document.getElementById('drawer-thumbnails-strip');
    const drawerPrice = document.getElementById('drawer-price');
    const drawerEstMonthly = document.getElementById('drawer-est-monthly');
    const drawerSignalsList = document.getElementById('drawer-signals-list');
    
    // Drawer Deal Evaluation Card References
    const drawerDealEvalCard = document.getElementById('drawer-deal-eval-card');
    const drawerDealGradeText = document.getElementById('drawer-deal-grade-text');
    const drawerDealScoreBadge = document.getElementById('drawer-deal-score-badge');
    const drawerDealSummaryBox = document.getElementById('drawer-deal-summary-box');
    const drawerDealMetricsGrid = document.getElementById('drawer-deal-metrics-grid');

    const drawerScoreVal = document.getElementById('drawer-score-val');
    const drawerScoreBars = document.getElementById('drawer-score-bars');
    const dSpecBeds = document.getElementById('d-spec-beds');
    const dSpecBaths = document.getElementById('d-spec-baths');
    const dSpecSqft = document.getElementById('d-spec-sqft');
    const dSpecPpsqft = document.getElementById('d-spec-ppsqft');
    const dSpecLot = document.getElementById('d-spec-lot');
    const dSpecGarage = document.getElementById('d-spec-garage');
    const dSpecYear = document.getElementById('d-spec-year');
    const dSpecHoa = document.getElementById('d-spec-hoa');
    const drawerDescription = document.getElementById('drawer-description');
    const drawerStarPicker = document.getElementById('drawer-star-picker');
    const drawerRatingText = document.getElementById('drawer-rating-text');
    const drawerNotesTextarea = document.getElementById('drawer-notes-textarea');
    const drawerNoteStatus = document.getElementById('drawer-note-status');
    const btnDrawerCustomizeMortgage = document.getElementById('btn-drawer-customize-mortgage');
    const dMortgageTotal = document.getElementById('d-mortgage-total');
    const dMortgageBar = document.getElementById('d-mortgage-bar');
    const dValPi = document.getElementById('d-val-pi');
    const dValTax = document.getElementById('d-val-tax');
    const dValIns = document.getElementById('d-val-ins');
    const dValHoa = document.getElementById('d-val-hoa');
    const drawerSimilarHomes = document.getElementById('drawer-similar-homes');
    const drawerExternalLink = document.getElementById('drawer-external-link');

    // Drawer Broadband & Internet (FCC National Broadband Map)
    const btnDrawerFccHeader = document.getElementById('btn-drawer-fcc-header');
    const drawerFccBroadbandLink = document.getElementById('drawer-fcc-broadband-link');
    const drawerBbMainStatus = document.getElementById('drawer-bb-main-status');
    const drawerFiberCell = document.getElementById('drawer-fiber-cell');
    const drawerFiberAvail = document.getElementById('drawer-fiber-avail');
    const drawerFiberDown = document.getElementById('drawer-fiber-down');
    const drawerFiberUp = document.getElementById('drawer-fiber-up');
    const drawerFiberProviders = document.getElementById('drawer-fiber-providers');
    const drawerCableCell = document.getElementById('drawer-cable-cell');
    const drawerCableAvail = document.getElementById('drawer-cable-avail');
    const drawerCableDown = document.getElementById('drawer-cable-down');
    const drawerCableUp = document.getElementById('drawer-cable-up');
    const drawerCableProviders = document.getElementById('drawer-cable-providers');

    // Modals
    const cmdPaletteModal = document.getElementById('cmd-palette-modal');
    const cmdPaletteInput = document.getElementById('cmd-palette-input');
    const cmdPaletteResults = document.getElementById('cmd-palette-results');

    const scoringModal = document.getElementById('scoring-modal');
    const btnCloseScoring = document.getElementById('btn-close-scoring');
    const btnResetWeights = document.getElementById('btn-reset-weights');
    const btnSaveWeights = document.getElementById('btn-save-weights');

    const compareDock = document.getElementById('compare-dock');
    const compareCountBadge = document.getElementById('compare-count-badge');
    const compareThumbnailsRow = document.getElementById('compare-thumbnails-row');
    const btnOpenComparisonMatrix = document.getElementById('btn-open-comparison-matrix');
    const btnCompareClear = document.getElementById('btn-compare-clear');
    const comparisonModal = document.getElementById('comparison-modal');
    const btnCloseComparison = document.getElementById('btn-close-comparison');
    const differencesOnly = document.getElementById('differences-only');
    const comparisonTableWrapper = document.getElementById('comparison-table-wrapper');

    const mortgageModal = document.getElementById('mortgage-modal');
    const btnCloseMortgage = document.getElementById('btn-close-mortgage');
    const calcPropAddress = document.getElementById('calc-prop-address');
    const calcHomePrice = document.getElementById('calc-home-price');
    const calcDownPct = document.getElementById('calc-down-pct');
    const calcDownAmount = document.getElementById('calc-down-amount');
    const calcLoanTerm = document.getElementById('calc-loan-term');
    const calcInterestRate = document.getElementById('calc-interest-rate');
    const calcTaxRate = document.getElementById('calc-tax-rate');
    const calcInsurance = document.getElementById('calc-insurance');
    const calcHoaFee = document.getElementById('calc-hoa-fee');
    const calcTotalMonthly = document.getElementById('calc-total-monthly');
    const calcVisualBar = document.getElementById('calc-visual-bar');
    const calcValPi = document.getElementById('calc-val-pi');
    const calcValTax = document.getElementById('calc-val-tax');
    const calcValIns = document.getElementById('calc-val-ins');
    const calcValHoa = document.getElementById('calc-val-hoa');
    const calcLoanPrincipal = document.getElementById('calc-loan-principal');

    const photoLightboxModal = document.getElementById('photo-lightbox-modal');
    const btnCloseLightbox = document.getElementById('btn-close-lightbox');
    const lightboxAddress = document.getElementById('lightbox-address');
    const lightboxSpecs = document.getElementById('lightbox-specs');
    const lightboxPrice = document.getElementById('lightbox-price');
    const lightboxExternalLink = document.getElementById('lightbox-external-link');
    const lightboxActiveImg = document.getElementById('lightbox-active-img');
    const lightboxCurrentNum = document.getElementById('lightbox-current-num');
    const lightboxTotalNum = document.getElementById('lightbox-total-num');
    const btnLightboxPrev = document.getElementById('btn-lightbox-prev');
    const btnLightboxNext = document.getElementById('btn-lightbox-next');
    const lightboxThumbnailsStrip = document.getElementById('lightbox-thumbnails-strip');

    const scraperModal = document.getElementById('scraper-modal');
    const btnCloseScraper = document.getElementById('btn-close-scraper');
    const btnCancelScraper = document.getElementById('btn-cancel-scraper');
    const btnStartLiveScrape = document.getElementById('btn-start-live-scrape');
    const scraperProgressFill = document.getElementById('scraper-progress-fill');
    const scraperStatusText = document.getElementById('scraper-status-text');
    const scraperPctText = document.getElementById('scraper-pct-text');
    const scraperTerminal = document.getElementById('scraper-terminal');

    const toastContainer = document.getElementById('toast-container');

    // Mobile & iPhone Controls
    const appSidebar = document.getElementById('app-sidebar');
    const btnMobileFilters = document.getElementById('btn-mobile-filters');
    const btnMobileSidebarClose = document.getElementById('btn-mobile-sidebar-close');
    const sidebarBackdrop = document.getElementById('sidebar-backdrop');
    const mobNavFilters = document.getElementById('mob-nav-filters');
    const mobileMapPreviewCard = document.getElementById('mobile-map-preview-card');
    const mobilePreviewContent = document.getElementById('mobile-preview-content');
    const btnCloseMobilePreview = document.getElementById('btn-close-mobile-preview');

    // -------------------------------------------------------------------------
    // -------------------------------------------------------------------------
    // Leaflet GIS Mapping (Strictly Locked to Washington State)
    // -------------------------------------------------------------------------
    let map = null;
    let markersLayer = null;
    let markerInstances = {}; // propId -> L.Marker
    let mapMarkersDirty = false; // true when filters changed while map was hidden
    function isMapVisible() {
        return activeView === 'split' || activeView === 'map';
    }

    const HAS_LEAFLET = typeof L !== 'undefined';

    // Strict Washington State Boundary coordinates (South-West to North-East)
    const WA_SOUTH_WEST = HAS_LEAFLET ? L.latLng(45.45, -125.0) : null;
    const WA_NORTH_EAST = HAS_LEAFLET ? L.latLng(49.10, -116.85) : null;
    const WA_BOUNDS = HAS_LEAFLET ? L.latLngBounds(WA_SOUTH_WEST, WA_NORTH_EAST) : null;

    const REGION_BOUNDS = {
        'all': { center: [47.35, -120.4], zoom: 7 },
        'everett': { center: [47.97, -122.20], zoom: 11 },
        'puget-sound': { center: [47.25, -122.44], zoom: 10 },
        'spokane': { center: [47.66, -117.42], zoom: 11 },
        'tri-cities': { center: [46.23, -119.14], zoom: 11 },
        'yakima': { center: [46.60, -120.50], zoom: 11 },
        'vancouver': { center: [45.64, -122.66], zoom: 11 }
    };

    let draftArea = null;
    let boundaryLayer;
    let paintedArea;

    function validBoundary(points) {
        if (!Array.isArray(points) || points.length < 3 || points.length > 64) return false;
        if (!points.every(p => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite)
            && Math.abs(p[0]) <= 85 && Math.abs(p[1]) <= 180)) return false;
        points = points.map(([lat,lng]) => [projectedY(lat),lng]);
        const side = (a, b, c) => (b[1]-a[1])*(c[0]-a[0]) - (b[0]-a[0])*(c[1]-a[1]);
        let area = 0;
        for (let i = 0; i < points.length; i++) {
            const a = points[i], b = points[(i + 1) % points.length];
            if (a[0] === b[0] && a[1] === b[1]) return false;
            area += side(points[0], a, b);
            for (let j = i + 2; j < points.length; j++) {
                if (i === 0 && j === points.length - 1) continue;
                const c = points[j], d = points[(j + 1) % points.length];
                if (side(a,b,c)*side(a,b,d) <= 0 && side(c,d,a)*side(c,d,b) <= 0 &&
                    [0,1].every(k => Math.max(a[k],b[k]) >= Math.min(c[k],d[k]) &&
                        Math.max(c[k],d[k]) >= Math.min(a[k],b[k]))) return false;
            }
        }
        return Math.abs(area) > 1e-12;
    }

    // Leaflet draws straight edges in Web Mercator. Project latitude once per
    // vertex so the search follows diagonal edges even at statewide zoom.
    function projectedY(latitude) {
        return Math.asinh(Math.tan(latitude * Math.PI / 180));
    }

    function insideBoundary(points, latitude, lng) {
        if (!Number.isFinite(latitude) || !Number.isFinite(lng)) return false;
        const lat = projectedY(latitude);
        let inside = false;
        for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
            const [y, x] = points[i], [y2, x2] = points[j];
            if (lat >= Math.min(y,y2) && lat <= Math.max(y,y2) && lng >= Math.min(x,x2) && lng <= Math.max(x,x2)
                && Math.abs((lat-y)*(x2-x) - (lng-x)*(y2-y)) < 1e-14) return true;
            if ((y > lat) !== (y2 > lat) && lng < x + (lat-y)*(x2-x)/(y2-y)) inside = !inside;
        }
        return inside;
    }

    function paintBoundary() {
        if (!map || (!draftArea && paintedArea === filterState.area)) return;
        if (boundaryLayer) boundaryLayer.remove();
        const points = draftArea || filterState.area;
        paintedArea = draftArea ? undefined : points;
        if (!points) return;
        boundaryLayer = L.layerGroup().addTo(map);
        const dark = document.documentElement.dataset.theme === 'dark';
        const options = { color: dark ? '#4fd1a5' : '#116658', fillOpacity: 0.14, interactive: false, weight: 3 };
        if (points.length >= 3) L.polygon(points, options).addTo(boundaryLayer);
        else if (points.length === 2) L.polyline(points, options).addTo(boundaryLayer);
        if (draftArea) {
            for (const p of points) L.circleMarker(p, { ...options, radius: 5, fillColor: dark ? '#171a1c' : '#fff', fillOpacity: 1 }).addTo(boundaryLayer);
            document.getElementById('area-instructions').textContent = points.length < 3 ? 'Tap corners' :
                validBoundary(points) ? `${points.length} corners` : 'Check edges';
            document.getElementById('undo-corner').disabled = !points.length;
            document.getElementById('apply-area').disabled = !validBoundary(points);
        }
    }

    function toggleDrawing(active) {
        draftArea = active ? [] : null;
        map.getContainer().classList.toggle('drawing-area', active);
        document.getElementById('area-tools').classList.toggle('hidden', !active);
        document.getElementById('map-region-pills').classList.toggle('hidden', active);
        document.getElementById('draw-area').classList.toggle('hidden', active);
        mapBoundsFilterToggle.parentElement.classList.toggle('hidden', active);
        paintBoundary();
    }

    function setupBoundaryDrawing() {
        const addCorner = point => {
            if (!draftArea) return;
            if (draftArea.length >= 64) return showToast('Use up to 64 corners.');
            draftArea.push([Number(point.lat.toFixed(6)), Number(point.lng.toFixed(6))]);
            paintBoundary();
        };
        map.on('click', event => addCorner(event.latlng));
        map.getContainer().addEventListener('keydown', event => {
            if (!draftArea) return;
            if (event.key === 'Enter' && event.target === map.getContainer()) addCorner(map.getCenter());
            if (event.key === 'Escape') {
                event.preventDefault();
                toggleDrawing(false);
            }
        });
        map.getContainer().addEventListener('click', event => {
            if (event.target.closest('a')) return;
            const popupCard = event.target.closest('.map-popup-card[data-drawer-id]');
            if (popupCard) openPropertyDrawer(popupCard.dataset.drawerId);
        });
        document.getElementById('draw-area').onclick = () => {
            hideMobileMapPreview();
            map.closePopup();
            toggleDrawing(true);
            map.getContainer().focus({ preventScroll: true });
        };
        document.getElementById('undo-corner').onclick = () => { draftArea.pop(); paintBoundary(); };
        document.getElementById('cancel-area').onclick = () => toggleDrawing(false);
        document.getElementById('apply-area').onclick = () => {
            if (!validBoundary(draftArea)) return;
            filterState.area = draftArea;
            filterState.mapBoundsOnly = mapBoundsFilterToggle.checked = false;
            toggleDrawing(false);
            applyFilters();
        };
        paintBoundary();
    }

    function initMap() {
        if (map) return;
        if (!HAS_LEAFLET) {
            const element = document.getElementById('leaflet-map');
            if (element) element.textContent = 'Map library unavailable. You can continue researching homes in Listings.';
            return;
        }
        const mapElement = document.getElementById('leaflet-map');
        if (!mapElement) return;

        // Centered strictly over Washington State with tight, responsive focus
        map = L.map('leaflet-map', {
            center: [47.45, -120.5],
            zoom: 7.2,
            minZoom: 5,
            maxZoom: 18,
            maxBounds: L.latLngBounds([44.8, -126.0], [49.8, -116.0]),
            maxBoundsViscosity: 0.85,
            zoomControl: false,
            attributionControl: false
        });

        // Add clean zoom controls at bottom-right (Realtor standard, avoids header overlap)
        L.control.zoom({ position: 'bottomright' }).addTo(map);
        L.control.attribution({ position: 'bottomleft', prefix: false }).addTo(map);

        // Keyless, zero-watermark, high-performance GIS basemap layers
        const basemapLayers = {
            'streets': L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}', {
                className: 'theme-street-tiles',
                maxZoom: 19,
                attribution: '&copy; Esri, HERE, Garmin, USGS'
            }),
            'satellite': L.layerGroup([
                L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
                    maxZoom: 19,
                    attribution: '&copy; Esri, Maxar, Earthstar Geographics'
                }),
                L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}', {
                    maxZoom: 19
                })
            ]),
            'topo': L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}', {
                className: 'theme-street-tiles',
                maxZoom: 19,
                attribution: '&copy; Esri, Intermap, USGS'
            })
        };

        let currentBasemapKey = 'streets';
        let currentBasemapLayer = basemapLayers[currentBasemapKey];
        currentBasemapLayer.addTo(map);

        function switchBasemap(key) {
            if (!basemapLayers[key] || key === currentBasemapKey) return;
            map.removeLayer(currentBasemapLayer);
            currentBasemapLayer = basemapLayers[key];
            currentBasemapLayer.addTo(map);
            currentBasemapKey = key;

            const btns = document.querySelectorAll('.map-basemap-btn');
            btns.forEach(b => {
                const active = b.getAttribute('data-basemap') === key;
                b.classList.toggle('active', active);
                b.setAttribute('aria-pressed', String(active));
            });
        }

        const basemapBtns = document.querySelectorAll('.map-basemap-btn');
        basemapBtns.forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const mode = btn.getAttribute('data-basemap');
                if (mode) switchBasemap(mode);
            });
        });

        // Marker Cluster Layer with clean Redfin/Zillow count pins
        if (typeof L.markerClusterGroup === 'function') {
            markersLayer = L.markerClusterGroup({
                showCoverageOnHover: false,
                maxClusterRadius: 56,
                spiderfyOnMaxZoom: true,
                chunkedLoading: true,
                chunkInterval: 100,
                chunkDelay: 25,
                removeOutsideVisibleBounds: true,
                iconCreateFunction: function (cluster) {
                    const count = cluster.getChildCount();
                    return L.divIcon({
                        html: `<div class="realtor-cluster-pin"><span>${count}</span></div>`,
                        className: 'custom-cluster-wrapper',
                        iconSize: [36, 36],
                        iconAnchor: [18, 18]
                    });
                }
            });
        } else {
            markersLayer = L.featureGroup();
        }

        map.addLayer(markersLayer);
        setupBoundaryDrawing();

        // Map movement trigger for bounds search
        map.on('moveend', () => {
            const previewId = mobileMapPreviewCard?.dataset.listingId;
            if (previewId) {
                const pin = markerInstances[previewId];
                if (!pin || !map.getBounds().contains(pin.getLatLng())) hideMobileMapPreview();
            }
            if (filterState.mapBoundsOnly) {
                clearTimeout(mapBoundsDebounceTimer);
                mapBoundsDebounceTimer = setTimeout(() => {
                    applyFilters();
                }, 150);
            }
        });

        map.fitBounds(WA_BOUNDS, { padding: [15, 15], animate: false });
        // Avoid covering pins with a prompt until the user explores the map.
        map.on('dragstart zoomstart', () => mapBoundsFilterToggle.parentElement.classList.add('area-changed'));

        // Ensure map renders properly after DOM paint
        setTimeout(() => {
            if (map) map.invalidateSize();
        }, 150);

        // Setup Region Quick Jump Pills
        const regionPills = document.querySelectorAll('.map-region-pill');
        regionPills.forEach(pill => {
            pill.addEventListener('click', (e) => {
                e.stopPropagation();
                regionPills.forEach(p => p.classList.remove('active'));
                pill.classList.add('active');

                const reg = pill.getAttribute('data-region');
                mapBoundsFilterToggle.parentElement.classList.add('area-changed');
                if (reg === 'all') {
                    resetWashingtonView();
                } else if (reg && REGION_BOUNDS[reg]) {
                    const { center, zoom } = REGION_BOUNDS[reg];
                    map.flyTo(center, zoom, { duration: 0.8 });
                }
            });
        });
    }

    function buildMarkerPopupHtml(p) {
        const bbSummary = getCardBroadbandSummary(p);
        const safeAddr = escapeHtml(p.address);
        const safeFcc = safeUrl(getRegionalBroadbandDetails(p).fccMapUrl);
        const safePhoto = safePhotoSrc(p.photos?.[0] || '', 600);
        return `
            <div class="map-popup-card" data-drawer-id="${escapeHtml(p.id)}" style="cursor: pointer;">
                <img src="${safePhoto}" alt="${safeAddr}" class="popup-img" loading="lazy" data-photo-fallback="1">
                <div class="popup-info">
                    <span class="popup-price">$${p.price.toLocaleString()}</span>
                    <strong class="popup-address">${safeAddr}</strong>
                    <span class="popup-specs">${listingMetric(p, 'beds')} Beds • ${listingMetric(p, 'baths')} Baths • ${listingMetric(p, 'sqft', ' sqft')}</span>
                    <div style="margin-top: 5px; display: flex; justify-content: space-between; align-items: center; border-top: 1px solid var(--border-subtle); padding-top: 4px;">
                        <span style="font-size: 9.5px; color: var(--info-ink); font-weight: 700;">${escapeHtml(bbSummary.badgeText)}</span>
                        <a href="${safeFcc}" target="_blank" rel="noopener noreferrer" style="font-size: 10px; color: var(--brand-primary); font-weight: 700; text-decoration: underline;">FCC Map ↗</a>
                    </div>
                </div>
            </div>
        `;
    }

    function updateMapMarkers(propertiesToDisplay) {
        if (!map || !markersLayer) return;
        const started = performance.now();
        const wanted = new Set();
        const newMarkers = [];
        const fmt = typeof NUM_FMT !== 'undefined' ? NUM_FMT : (typeof Intl !== 'undefined' ? new Intl.NumberFormat('en-US') : null);
        const fmtPrice = value => fmt ? fmt.format(value) : value.toLocaleString();

        for (let i = 0; i < propertiesToDisplay.length; i++) {
            const p = propertiesToDisplay[i];
            if (p.latitude && p.longitude) {
                wanted.add(p.id);
                const existing = markerInstances[p.id];
                const markerKey = `${p.latitude},${p.longitude}:${p.price}:${!!p.favorite}`;
                if (existing?._listingKey === markerKey) continue;
                const formattedPrice = p._shortPrice || (p._shortPrice = '$' + Math.round(p.price / 1000) + 'k');
                const isFavorited = p.favorite ? '♥ ' : '';

                const customIcon = L.divIcon({
                    className: 'custom-map-icon-wrapper',
                    html: `<div class="realtor-price-pin ${p.favorite ? 'favorited-pin' : ''}" id="marker-pin-${escapeHtml(p.id)}">${isFavorited}${formattedPrice}</div>`,
                    iconSize: [68, 26],
                    iconAnchor: [34, 13],
                    popupAnchor: [0, -14]
                });

                const title = `${p.address}, $${fmtPrice(p.price)}`;
                if (existing) {
                    existing.options = { ...existing.options, title };
                    existing.setLatLng([p.latitude, p.longitude]);
                    existing.setIcon(customIcon);
                    existing._listingKey = markerKey;
                    continue;
                }
                const marker = L.marker([p.latitude, p.longitude], { icon: customIcon, title });
                marker._listingKey = markerKey;
                marker.on('click', () => {
                    highlightCard(p.id);
                    if (window.innerWidth <= 768) {
                        // A phone uses the bottom preview instead of a second popup over the pin.
                        if (marker.getPopup()) marker.unbindPopup();
                        showMobileMapPreview(getPropertyById(p.id) || p);
                        return;
                    }
                    if (!marker.getPopup()) {
                        marker.bindPopup(() => buildMarkerPopupHtml(getPropertyById(p.id) || p), { maxWidth: 240, className: 'realtor-map-popup' });
                        marker.openPopup();
                    }
                    if (!propertyDetailDrawer.classList.contains('hidden')) openPropertyDrawer(p.id);
                });

                newMarkers.push(marker);
                markerInstances[p.id] = marker;
            }
        }

        const removed = [];
        for (const id of Object.keys(markerInstances)) {
            if (!wanted.has(id)) {
                if (mobileMapPreviewCard?.dataset.listingId === id) hideMobileMapPreview();
                removed.push(markerInstances[id]);
                delete markerInstances[id];
            }
        }
        if (removed.length) {
            if (markersLayer.removeLayers) markersLayer.removeLayers(removed);
            else removed.forEach(marker => markersLayer.removeLayer(marker));
        }
        if (newMarkers.length) {
            if (typeof markersLayer.addLayers === 'function') markersLayer.addLayers(newMarkers);
            else newMarkers.forEach(m => markersLayer.addLayer(m));
        }

        if (mapMarkerCount) {
            const unmapped = propertiesToDisplay.length - wanted.size;
            mapMarkerCount.textContent = `${fmtPrice(wanted.size)} mapped${unmapped ? ` · ${unmapped} unmapped` : ''}`;
            document.getElementById('mobile-unmapped').textContent = unmapped ? `${fmtPrice(unmapped)} unmapped` : '';
        }
        document.getElementById('leaflet-map').dataset.updateMs = (performance.now() - started).toFixed(2);
    }

    function showMobileMapPreview(p) {
        if (!mobileMapPreviewCard || !mobilePreviewContent) return;
        const estMonthly = calculateEstimatedMonthly(p.price, p.hoa);
        const photo = (p.photos && p.photos.length) ? thumbUrl(p.photos[0], 600) : PHOTO_PLACEHOLDER;
        const bbSummary = getCardBroadbandSummary(p);
        
        const safeAddr = escapeHtml(p.address);
        const safeCity = escapeHtml(p.city);
        const safePhoto = safeUrl(photo);
        const safeFcc = safeUrl(getRegionalBroadbandDetails(p).fccMapUrl);
        
        mobilePreviewContent.innerHTML = `
            <img src="${safePhoto}" alt="${safeAddr}" class="mob-prev-img" loading="lazy" data-photo-fallback="1">
            <div class="mob-prev-details">
                <div class="mob-prev-price mono">$${p.price.toLocaleString()} <span class="mob-prev-mo">~$${estMonthly.total.toLocaleString()}/mo</span></div>
                <strong class="mob-prev-addr" title="${safeAddr}">${safeAddr}</strong>
                <span class="mob-prev-city">${safeCity}, WA • <strong style="color: ${bbSummary.isCableOnly ? 'var(--warning-ink)' : 'var(--info-ink)'}; font-size: 10px;">${bbSummary.badgeText}</strong></span>
                <div class="mob-prev-specs mono">${listingMetric(p, 'beds')}b • ${listingMetric(p, 'baths')}ba • ${listingMetric(p, 'sqft', ' sf')}</div>
                <div style="display: flex; gap: 6px; margin-top: 6px;">
                    <button class="btn btn-primary btn-sm mob-prev-open-btn" data-id="${p.id}" style="flex: 1;">Details &rarr;</button>
                    <a href="${safeFcc}" target="_blank" rel="noopener noreferrer" class="btn btn-secondary btn-sm" style="font-size: 10.5px; padding: 4px 8px; font-weight: 700; color: var(--info-ink);" onclick="event.stopPropagation();">FCC Map ↗</a>
                </div>
            </div>
        `;

        const openBtn = mobilePreviewContent.querySelector('.mob-prev-open-btn');
        if (openBtn) {
            openBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                openPropertyDrawer(p.id);
            });
        }
        mobilePreviewContent.onclick = () => openPropertyDrawer(p.id);

        mobileMapPreviewCard.dataset.listingId = p.id;
        mobileMapPreviewCard.classList.remove('hidden');
    }

    function hideMobileMapPreview() {
        if (!mobileMapPreviewCard) return;
        delete mobileMapPreviewCard.dataset.listingId;
        mobileMapPreviewCard.classList.add('hidden');
    }

    function fitMapToResults() {
        if (!map || !markersLayer) return;
        let minLat = Infinity, maxLat = -Infinity, minLng = Infinity, maxLng = -Infinity;
        for (let i = 0; i < filteredProperties.length; i++) {
            const p = filteredProperties[i];
            if (p.latitude && p.longitude) {
                if (p.latitude < minLat) minLat = p.latitude;
                if (p.latitude > maxLat) maxLat = p.latitude;
                if (p.longitude < minLng) minLng = p.longitude;
                if (p.longitude > maxLng) maxLng = p.longitude;
            }
        }
        if (minLat <= maxLat && minLng <= maxLng && HAS_LEAFLET) {
            map.fitBounds(L.latLngBounds([minLat, minLng], [maxLat, maxLng]), { padding: [35, 35], maxZoom: 13 });
            return;
        }
        const bounds = (markersLayer.getBounds && typeof markersLayer.getBounds === 'function') ? markersLayer.getBounds() : null;
        if (bounds && bounds.isValid && bounds.isValid()) {
            map.fitBounds(bounds, { padding: [35, 35], maxZoom: 13 });
        } else {
            resetWashingtonView();
        }
    }

    function resetWashingtonView() {
        if (!map) return;
        document.querySelectorAll('.map-region-pill').forEach(b => {
            b.classList.toggle('active', b.getAttribute('data-region') === 'all');
        });
        map.fitBounds(WA_BOUNDS, { padding: [25, 25] });
        setTimeout(() => { if (map) map.invalidateSize(); }, 100);
    }

    function highlightCard(propId) {
        const cardEl = document.getElementById(`card-${propId}`);
        if (cardEl) {
            document.querySelectorAll('.property-card').forEach(c => c.classList.remove('active-highlight'));
            cardEl.classList.add('active-highlight');
            cardEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
    }

    function highlightMarker(propId, active) {
        const pinEl = document.getElementById(`marker-pin-${propId}`);
        if (pinEl) {
            pinEl.classList.toggle('selected', active);
        }
    }

    // -------------------------------------------------------------------------
    // Toast Notifications
    // -------------------------------------------------------------------------
    function showToast(message, type = 'info', undo = null) {
        if (!toastContainer) return;
        // Repeated actions should not cover the workstation with duplicates.
        if ([...toastContainer.children].some(toast => toast.dataset.message === message && toast.dataset.type === type)) return;
        while (toastContainer.children.length >= 3) toastContainer.firstElementChild.remove();
        const toast = document.createElement('div');
        toast.className = `toast-msg toast-${type}`;
        toast.dataset.message = message;
        toast.dataset.type = type;
        
        let iconSvg = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2"><polyline points="20 6 9 17 4 12"></polyline></svg>`;
        if (type === 'error') {
            iconSvg = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"></circle><line x1="15" y1="9" x2="9" y2="15"></line><line x1="9" y1="9" x2="15" y2="15"></line></svg>`;
        }
        
        toast.innerHTML = `${iconSvg}<span>${escapeHtml(message)}</span>`;
        if (undo) {
            const button = document.createElement('button');
            button.className = 'toast-undo';
            button.textContent = 'Undo';
            button.addEventListener('click', () => { toast.remove(); undo(); });
            toast.appendChild(button);
        }
        toastContainer.appendChild(toast);

        setTimeout(() => {
            if (toast.parentNode) {
                toast.parentNode.removeChild(toast);
            }
        }, undo ? 7000 : 3000);
    }

    // -------------------------------------------------------------------------
    // Calculations & Value Signals (100% Real Data)
    // -------------------------------------------------------------------------
    function computeMarketMedians() {
        if (!allProperties.length) return;

        cityMedians = {};
        const cityBuckets = {};
        const allPrices = [];
        const allSqfts = [];
        const allLots = [];
        const allPpsqfts = [];

        for (let i = 0; i < allProperties.length; i++) {
            const p = allProperties[i];
            const city = p.city || 'Other';
            let bucket = cityBuckets[city];
            if (!bucket) bucket = cityBuckets[city] = { prices: [], ppsqfts: [], sqfts: [], lots: [] };
            bucket.prices.push(p.price);
            allPrices.push(p.price);
            if (hasListingMetric(p, 'sqft') && p.sqft > 0) {
                const ppsqft = p.price / p.sqft;
                bucket.sqfts.push(p.sqft);
                bucket.ppsqfts.push(ppsqft);
                allSqfts.push(p.sqft);
                allPpsqfts.push(ppsqft);
            }
            if (hasListingMetric(p, 'lot_sqft') && p.lot_sqft > 0) {
                bucket.lots.push(p.lot_sqft);
                allLots.push(p.lot_sqft);
            }
        }

        for (const [city, data] of Object.entries(cityBuckets)) {
            cityMedians[city] = {
                price: Math.round(medianOf(data.prices)),
                ppsqft: Math.round(medianOf(data.ppsqfts)),
                sqft: Math.round(medianOf(data.sqfts)),
                lot: Math.round(medianOf(data.lots)),
                count: data.prices.length
            };
        }

        marketMedians = {
            price: Math.round(medianOf(allPrices)),
            ppsqft: Math.round(medianOf(allPpsqfts)),
            sqft: Math.round(medianOf(allSqfts)),
            lot: Math.round(medianOf(allLots))
        };
    }

    function calculateValueSignals(p) {
        const cityMed = cityMedians[p.city] || marketMedians;
        const unkKey = Array.isArray(p.unknown_fields) ? p.unknown_fields.join(',') : '';
        const sigKey = `${p.price}|${p.sqft}|${p.lot_sqft}|${p.hoa}|${p.garage}|${p.year_built}|${cityMed?.ppsqft || 0}|${unkKey}`;
        if (p._signalsKey === sigKey && p._valueSignals) return p._valueSignals;

        const signals = [];
        const ppsqftValue = listingPpsqftValue(p);
        const ppsqft = ppsqftValue === null ? 0 : Math.round(ppsqftValue);

        // $/sqft vs city median
        if (hasListingMetric(p, 'sqft') && p.sqft > 0 && cityMed.ppsqft > 0) {
            const deltaPct = Math.round(((ppsqft - cityMed.ppsqft) / cityMed.ppsqft) * 100);
            if (deltaPct <= -8) {
                signals.push({ label: `↓ ${Math.abs(deltaPct)}% below median $/sqft`, type: 'good' });
            } else if (deltaPct >= 15) {
                signals.push({ label: `↑ ${deltaPct}% above median $/sqft`, type: 'amber' });
            }
        }

        // Lot Size signal
        if (hasListingMetric(p, 'lot_sqft') && p.lot_sqft >= 10000) {
            const acres = (p.lot_sqft / 43560).toFixed(2);
            signals.push({ label: `★ ${acres} Ac Lot`, type: 'good' });
        }

        // Garage capacity
        if (hasListingMetric(p, 'garage') && p.garage >= 3) {
            signals.push({ label: `★ ${p.garage}-Car Garage`, type: 'good' });
        }

        // Low / No HOA
        if (hasListingMetric(p, 'hoa') && p.hoa > 0 && p.hoa <= 35) {
            signals.push({ label: `★ Low HOA ($${p.hoa}/mo)`, type: 'good' });
        }

        // Newer construction
        if (hasListingMetric(p, 'year_built') && p.year_built >= 2018) {
            signals.push({ label: `★ Built ${p.year_built}`, type: 'good' });
        }

        p._signalsKey = sigKey;
        p._valueSignals = signals;
        return signals;
    }

    function computeSmartScore(p, currentYear = new Date().getFullYear()) {
        const ppsqft = listingPpsqftValue(p);
        const cityMed = cityMedians[p.city] || marketMedians;

        // 1. PPSQFT score (0 - 100): Lower is better
        let scorePpsqft = 50;
        if (hasListingMetric(p, 'sqft') && p.sqft > 0 && cityMed.ppsqft > 0) {
            const ratio = (ppsqft || 0) / cityMed.ppsqft;
            scorePpsqft = Math.max(0, Math.min(100, Math.round(100 - (ratio - 0.7) * 100)));
        }

        // 2. Living SqFt score (0 - 100): 1200 - 2500 normalized
        const scoreSqft = hasListingMetric(p, 'sqft') && p.sqft > 0 ? Math.max(0, Math.min(100, Math.round(((p.sqft - 1000) / 1500) * 100))) : 50;

        // 3. Lot Size score (0 - 100): 5000 - 20000 normalized
        const scoreLot = hasListingMetric(p, 'lot_sqft') ? Math.max(0, Math.min(100, Math.round(((p.lot_sqft - 4000) / 16000) * 100))) : 50;

        // 4. Garage score (0 - 100)
        const scoreGarage = !hasListingMetric(p, 'garage') ? 50 : p.garage >= 3 ? 100 : (p.garage === 2 ? 75 : 40);

        // 5. Year built score (0 - 100)
        const age = Math.max(0, currentYear - (p.year_built || 1980));
        const scoreYear = hasListingMetric(p, 'year_built') ? Math.max(0, Math.min(100, Math.round(100 - (age / 50) * 100))) : 50;

        // 6. Low HOA score (0 - 100)
        const scoreHoa = !hasListingMetric(p, 'hoa') ? 50 : Math.max(0, Math.min(100, Math.round(100 - (p.hoa / 100) * 100)));

        // 7. Rating score (0 - 100)
        const scoreRating = (p.rating || 0) > 0 ? (p.rating / 5) * 100 : 50;

        const totalWeight = scoreWeights.ppsqft + scoreWeights.sqft + scoreWeights.lot + scoreWeights.garage + scoreWeights.year + scoreWeights.hoa + scoreWeights.rating;
        const w = scoreWeights;

        const composite = (
            scorePpsqft * w.ppsqft +
            scoreSqft * w.sqft +
            scoreLot * w.lot +
            scoreGarage * w.garage +
            scoreYear * w.year +
            scoreHoa * w.hoa +
            scoreRating * w.rating
        ) / Math.max(1, totalWeight);

        return {
            total: Math.round(composite),
            factors: {
                ppsqft: { score: scorePpsqft, weight: w.ppsqft, label: '$/sqft vs Median' },
                sqft: { score: scoreSqft, weight: w.sqft, label: 'Living Area' },
                lot: { score: scoreLot, weight: w.lot, label: 'Lot Size' },
                garage: { score: scoreGarage, weight: w.garage, label: 'Garage Spaces' },
                year: { score: scoreYear, weight: w.year, label: 'Construction Age' },
                hoa: { score: scoreHoa, weight: w.hoa, label: 'Low HOA Benefit' },
                rating: { score: Math.round(scoreRating), weight: w.rating, label: 'Personal Rating' }
            }
        };
    }

    function findSimilarHomes(targetProp, limit = 4) {
        if (!allProperties.length || !targetProp || limit <= 0) return [];

        const targetCity = targetProp._cityLower || (targetProp.city || '').toLowerCase();
        const tPrice = targetProp.price;
        const tSqft = targetProp.sqft;
        const tLot = targetProp.lot_sqft;
        const tBeds = targetProp.beds;
        const tGarage = targetProp.garage;
        const top = [];

        for (let i = 0; i < allProperties.length; i++) {
            const p = allProperties[i];
            if (p.id === targetProp.id || p._hidden) continue;

            const dCity = (p._cityLower || (p.city || '').toLowerCase()) === targetCity ? 0 : 0.8;
            const distance = (Math.abs(p.price - tPrice) / 150000) * 0.3
                + (Math.abs(p.sqft - tSqft) / 600) * 0.25
                + dCity * 0.2
                + (Math.abs(p.lot_sqft - tLot) / 8000) * 0.1
                + (Math.abs(p.beds - tBeds) / 2) * 0.1
                + (Math.abs(p.garage - tGarage) / 2) * 0.05;

            if (top.length === limit && distance >= top[limit - 1].distance) continue;
            let pos = top.length;
            while (pos > 0 && distance < top[pos - 1].distance) pos--;
            top.splice(pos, 0, { prop: p, distance });
            if (top.length > limit) top.pop();
        }

        return top.map(item => item.prop);
    }

    // -------------------------------------------------------------------------
    // Executive Deal & Value Evaluation Algorithm (100% Transparent MLS Analysis)
    // -------------------------------------------------------------------------
    function computeExecutiveDealEvaluation(p) {
        if (!p) return null;
        const cityMed = cityMedians[p.city] || marketMedians;
        const cityMedPpsqft = cityMed?.ppsqft || 0;
        const cityCount = cityMed?.count || allProperties.length;
        const unkKey = Array.isArray(p.unknown_fields) ? p.unknown_fields.join(',') : '';
        const cacheKey = `${p.price}|${p.sqft}|${p.lot_sqft}|${p.hoa}|${p.garage}|${p.year_built}|${p.city}|${cityMedPpsqft}|${cityCount}|${unkKey}`;
        if (p._dealEvalKey === cacheKey && p._dealEval) return p._dealEval;

        const knownSqft = hasListingMetric(p, 'sqft') && p.sqft > 0;
        const ppsqft = knownSqft ? Math.round(p.price / p.sqft) : null;
        const hasBenchmark = knownSqft && cityMedPpsqft > 0;
        const ppsqftDiff = hasBenchmark ? cityMedPpsqft - ppsqft : 0;
        const ppsqftPct = hasBenchmark ? Math.round((ppsqftDiff / cityMedPpsqft) * 100) : 0;
        const estDollarSavings = hasBenchmark ? Math.round(ppsqftDiff * p.sqft) : 0;

        // 1. Price / SqFt Score (0-100)
        let priceScore = hasBenchmark ? 60 + Math.round(ppsqftPct * 1.3) : 50;
        priceScore = Math.max(10, Math.min(100, priceScore));

        // 2. Lot Value Score (0-100)
        const acres = p.lot_sqft / 43560;
        let lotScore = 50;
        if (hasListingMetric(p, 'lot_sqft')) {
            if (acres >= 0.5) lotScore = 100;
            else if (acres >= 0.25) lotScore = 85 + Math.round((acres - 0.25) * 60);
            else if (acres >= 0.15) lotScore = 70 + Math.round((acres - 0.15) * 150);
            else lotScore = Math.max(20, Math.round(acres * 400));
        }
        lotScore = Math.min(100, lotScore);

        // 3. Carrying Cost (HOA) Score (0-100)
        let hoaScore = 50;
        if (hasListingMetric(p, 'hoa')) {
            if (p.hoa <= 35) hoaScore = 85;
            else if (p.hoa <= 75) hoaScore = 70;
            else if (p.hoa <= 150) hoaScore = 50;
            else hoaScore = Math.max(10, 50 - Math.round((p.hoa - 150) / 5));
        }

        // 4. Garage & Workshop Capacity (0-100)
        let garageScore = 50;
        if (hasListingMetric(p, 'garage')) {
            if (p.garage >= 3) garageScore = 100;
            else if (p.garage === 2) garageScore = 85;
            else if (p.garage === 1) garageScore = 60;
        }

        // 5. Living Space Efficiency (0-100)
        let spaceScore = 50;
        if (knownSqft) {
            if (p.sqft >= 2400) spaceScore = 98;
            else if (p.sqft >= 1800) spaceScore = 85 + Math.round((p.sqft - 1800) / 40);
            else if (p.sqft >= 1400) spaceScore = 70 + Math.round((p.sqft - 1400) / 26);
            else spaceScore = Math.max(30, 40 + Math.round((p.sqft - 800) / 20));
        }
        spaceScore = Math.min(100, spaceScore);

        // 6. Age & Modern Efficiency (0-100)
        let ageScore = 50;
        if (hasListingMetric(p, 'year_built')) {
            if (p.year_built >= 2015) ageScore = 100;
            else if (p.year_built >= 2000) ageScore = 85 + Math.round((p.year_built - 2000));
            else if (p.year_built >= 1980) ageScore = 65 + Math.round((p.year_built - 1980));
            else ageScore = Math.max(30, 40 + Math.round((p.year_built - 1940) / 2));
        }
        ageScore = Math.min(100, ageScore);

        // Weighted composite deal score
        const dealScore = Math.round(
            (priceScore * 0.35) +
            (lotScore * 0.20) +
            (hoaScore * 0.15) +
            (spaceScore * 0.15) +
            (garageScore * 0.10) +
            (ageScore * 0.05)
        );

        // Factual Deal Narrative
        const ppsqftText = !hasBenchmark ? 'with no reliable price-per-square-foot benchmark' : ppsqftPct > 0
            ? `priced ${ppsqftPct}% below the ${p.city} median ($${cityMedPpsqft}/sqft)` 
            : `priced at $${ppsqft}/sqft in ${p.city}`;
        const lotText = !hasListingMetric(p, 'lot_sqft') ? 'an unreported lot size' : acres >= 0.2 ? `a substantial ${acres.toFixed(2)}-acre (${p.lot_sqft.toLocaleString()} sqft) parcel` : `a ${p.lot_sqft.toLocaleString()} sqft lot`;
        const hoaText = hasListingMetric(p, 'hoa') ? `$${p.hoa}/mo in reported HOA dues` : `unverified HOA dues`;
        const garageText = !hasListingMetric(p, 'garage') ? 'unreported garage capacity' : p.garage >= 2 ? `a ${p.garage}-car garage` : `${p.garage} garage space`;

        const narrative = `This ${p.city} property offers ${listingMetric(p, 'sqft', ' sqft')} ${ppsqftText}, paired with ${lotText}, ${hoaText}, and ${garageText}. The benchmark uses ${cityCount} listings in this snapshot; it does not estimate condition or resale value.`;

        let grade = "C";
        let gradeLabel = "Fair Value";
        if (dealScore >= 90) { grade = "A+"; gradeLabel = "Exceptional Value Score"; }
        else if (dealScore >= 82) { grade = "A"; gradeLabel = "Strong Value Find"; }
        else if (dealScore >= 74) { grade = "B+"; gradeLabel = "Above Average Value"; }
        else if (dealScore >= 65) { grade = "B"; gradeLabel = "Market Parity"; }

        const result = {
            dealScore,
            hasBenchmark,
            grade,
            gradeLabel,
            ppsqft,
            cityMedPpsqft,
            ppsqftDiff,
            ppsqftPct,
            estDollarSavings,
            acres,
            factors: {
                price: { label: "$/SqFt Advantage", score: priceScore, desc: hasBenchmark ? `${ppsqftPct > 0 ? '-' + ppsqftPct + '%' : '+' + Math.abs(ppsqftPct) + '%'} vs median` : 'Benchmark unavailable' },
                lot: { label: "Lot & Acreage Space", score: lotScore, desc: hasListingMetric(p, 'lot_sqft') ? `${acres.toFixed(2)} Acres (${p.lot_sqft.toLocaleString()} sf)` : 'Lot size unknown' },
                hoa: { label: "Carrying Cost Efficiency", score: hoaScore, desc: listingHoa(p) },
                space: { label: "Living Area Usability", score: spaceScore, desc: knownSqft ? `${p.sqft.toLocaleString()} SqFt` : 'Unknown SqFt' },
                garage: { label: "Garage & Workshop", score: garageScore, desc: listingMetric(p, 'garage', '-Car Garage') },
                age: { label: "Construction & Era", score: ageScore, desc: `Built ${listingMetric(p, 'year_built')}` }
            },
            narrative
        };
        p._dealEvalKey = cacheKey;
        p._dealEval = result;
        return result;
    }

    function sanitizeMortgageAssumptions(values) {
        const bounded = (value, fallback, max) => value !== null && value !== '' && Number.isFinite(Number(value)) ? Math.max(0, Math.min(max, Number(value))) : fallback;
        return {
            downPct: bounded(values?.downPct, 20, 100),
            termYears: [15, 20, 30].includes(Number(values?.termYears)) ? Number(values.termYears) : 30,
            rate: bounded(values?.rate, 6.65, 25),
            taxRate: bounded(values?.taxRate, 1.02, 5),
            insurance: bounded(values?.insurance, 1200, 100000)
        };
    }

    function benchmarkLabel(evaluation) {
        if (!evaluation.hasBenchmark) return 'Benchmark unavailable';
        if (evaluation.ppsqftPct > 0) return `↓ ${evaluation.ppsqftPct}% below median`;
        if (evaluation.ppsqftPct < 0) return `↑ ${Math.abs(evaluation.ppsqftPct)}% above median`;
        return 'At median';
    }

    function calculateEstimatedMonthly(price, hoa = 0, customDownPct = null, assumptions = mortgageAssumptions) {
        price = Number.isFinite(price) ? Math.max(0, price) : 0;
        hoa = Number.isFinite(hoa) ? Math.max(0, hoa) : 0;
        const downPct = customDownPct !== null ? Math.max(0, Math.min(100, customDownPct)) : assumptions.downPct;
        const downAmount = price * (downPct / 100);
        const principal = Math.max(0, price - downAmount);
        const monthlyRate = (assumptions.rate / 100) / 12;
        const totalPayments = assumptions.termYears * 12;

        let monthlyPi = 0;
        if (monthlyRate > 0 && principal > 0) {
            monthlyPi = principal * (monthlyRate * Math.pow(1 + monthlyRate, totalPayments)) / (Math.pow(1 + monthlyRate, totalPayments) - 1);
        } else if (principal > 0) {
            monthlyPi = principal / totalPayments;
        }

        const monthlyTax = (price * (assumptions.taxRate / 100)) / 12;
        const monthlyIns = assumptions.insurance / 12;
        const total = monthlyPi + monthlyTax + monthlyIns + hoa;

        return {
            total: Math.round(total),
            pi: Math.round(monthlyPi),
            tax: Math.round(monthlyTax),
            ins: Math.round(monthlyIns),
            hoa: Math.round(hoa),
            principal: Math.round(principal),
            downAmount: Math.round(downAmount)
        };
    }

    // -------------------------------------------------------------------------
    // User Data Local Persistence Helper (Favorites, Notes, Ratings)
    // -------------------------------------------------------------------------
    function getUserDataRegistry() {
        if (userDataCache) return userDataCache;
        try {
            const raw = localStorage.getItem(STORAGE_USER_DATA_KEY);
            const parsed = raw ? JSON.parse(raw) : {};
            userDataCache = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
        } catch (e) {
            userDataCache = {};
        }
        return userDataCache;
    }

    function persistUserData(propId, updates) {
        const data = getUserDataRegistry();
        data[propId] = { ...data[propId], ...updates };
        try {
            localStorage.setItem(STORAGE_USER_DATA_KEY, JSON.stringify(data));
            return true;
        } catch (e) {
            if (!storageWarningShown) {
                storageWarningShown = true;
                showToast('Browser storage is unavailable. Export your research before closing this page.', 'error');
            }
            return false;
        }
    }

    function queueUserUpdate(propId, updates) {
        if (!API_WRITES_ENABLED) return Promise.resolve(false);
        // Keep writes for each home in order, including rapid rating/favorite changes.
        const pending = (apiSaveQueues.get(propId) || Promise.resolve()).then(async () => {
            let timer;
            let signal;
            if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
                signal = AbortSignal.timeout(10000);
            } else if (typeof AbortController === 'function') {
                const controller = new AbortController();
                timer = setTimeout(() => controller.abort(), 10000);
                signal = controller.signal;
            }
            try {
                const response = await fetch(`/api/properties/${encodeURIComponent(propId)}/note`, {
                    method: 'PATCH', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(updates), signal
                });
                if (!response.ok) throw new Error(`Save failed (${response.status})`);
                return true;
            } catch (_) {
                showToast('Server save failed. Your research is still available in this browser; use Export CSV to back it up.', 'error');
                return false;
            } finally {
                if (timer) clearTimeout(timer);
            }
        });
        apiSaveQueues.set(propId, pending);
        pending.finally(() => { if (apiSaveQueues.get(propId) === pending) apiSaveQueues.delete(propId); });
        return pending;
    }

    // -------------------------------------------------------------------------
    // Data Loading & API Fetching (With GitHub Pages relative path support)
    // Order: async fetch first (non-blocking paint), on-demand bundle second
    // (legacy fallback), backend API last (local dev only, never on Pages).
    // -------------------------------------------------------------------------
    let cityBroadband = {};
    let eventHistory;
    let broadbandLoading = true;
    let broadbandVersion = 0;
    let loadGeneration = 0;
    const fallbackSrc = document.querySelector('script[data-listings-fallback]')?.dataset.listingsFallback || 'data.js';
    const dataVersionQuery = fallbackSrc.match(/\?v=\d{8}(?:-\d+)?/)?.[0] || '';

    async function loadProperties() {
        const generation = ++loadGeneration;
        let initialized = false;
        const filePreview = window.location.protocol === 'file:';
        broadbandLoading = !filePreview;
        const broadbandRequest = filePreview ? Promise.resolve({}) : fetchJson('data/fcc_wa_broadband_by_city.json', 5000).catch(() => ({}));
        const nearbyRequest = filePreview ? Promise.resolve({}) : fetchJson('data/coverage.json' + (dataVersionQuery ? dataVersionQuery + '-fcc2' : '?v=20261218-fcc2'), 15000).catch(() => ({}));
        // Coverage enriches the workstation, but a slow optional file must not
        // hold all listings behind its timeout. Refresh only the affected UI.
        const coverageRequest = Promise.all([broadbandRequest, nearbyRequest]).then(([city, nearby]) => {
            if (generation !== loadGeneration) return;
            cityBroadband = city && typeof city === 'object' ? city : {};
            Internet.index(nearby || {});
            broadbandLoading = false;
            broadbandVersion++;
            if (initialized) {
                applyFilters(false);
                const selected = getPropertyById(selectedPropId);
                if (selected && !propertyDetailDrawer.classList.contains('hidden')) renderDrawerBroadband(selected);
                if (!comparisonModal.classList.contains('hidden')) openComparisonMatrix();
            }
        });
        try {
            if (resultsCountLabel) resultsCountLabel.textContent = "Loading Washington listings...";
            
            let data = null;

            // Prefer the lossless compact payload (reusing the early <head> prefetch when available).
            if (!filePreview) {
                const compactUrl = `properties.compact.json${dataVersionQuery}`;
                try {
                    const prefetched = window.__WHS_PREFETCH_LISTINGS__;
                    delete window.__WHS_PREFETCH_LISTINGS__;
                    const rawCompact = (prefetched && prefetched.url === compactUrl)
                        ? await prefetched.promise
                        : await fetchJson(compactUrl, 60000);
                    data = decodeListingPayload(rawCompact);
                } catch (e) {}
            }

            if (!data && !filePreview) {
                try { data = decodeListingPayload(await fetchJson(`properties.json${dataVersionQuery}`, 60000)); } catch (_) {}
            }

            // 2. Load the fallback only if JSON failed; never download both copies
            // during a normal page load. This also supports file:// previews.
            if (!data) {
                if (!Array.isArray(window.WASHINGTON_PROPERTIES)) {
                    try {
                        await new Promise((resolve, reject) => {
                            const script = document.createElement('script');
                            script.src = fallbackSrc;
                            script.onload = resolve;
                            script.onerror = reject;
                            document.head.appendChild(script);
                        });
                    } catch (error) { /* Continue to the optional backend. */ }
                }
                if (Array.isArray(window.WASHINGTON_PROPERTIES)) data = decodeListingPayload(window.WASHINGTON_PROPERTIES);
            }

            // 3. Try API if backend is running (local dev only)
            if (!data && API_CANDIDATE) {
                try {
                    data = decodeListingPayload(await fetchJson('/api/properties'));
                } catch (e) {}
            }

            if (!data && !filePreview) {
                try {
                    data = decodeListingPayload(await fetchJson('./properties.json'));
                } catch (e) {}
            }

            if (!data || !Array.isArray(data)) {
                throw new Error("Could not load properties data.");
            }
            if (generation !== loadGeneration) return;

            if (API_CANDIDATE && backendCapabilitiesPromise) {
                await backendCapabilitiesPromise;
                if (generation !== loadGeneration) return;
            }

            // Merge local storage user data (favorites, notes, ratings) only when
            // running statically/read-only; writable backend state comes from user_state.json.
            const localUserData = getUserDataRegistry();
            if (!API_WRITES_ENABLED) {
                data.forEach(p => {
                    if (localUserData[p.id]) {
                        const u = localUserData[p.id];
                        if (typeof u.favorite === 'boolean') p.favorite = u.favorite;
                        if (Number.isInteger(u.rating) && u.rating >= 0 && u.rating <= 5) p.rating = u.rating;
                        if (typeof u.user_notes === 'string') p.user_notes = u.user_notes;
                    }
                });
            }

            allProperties = data;
            prepareListingChanges(data);
            recentCards.clear();
            renderPriceHistogram(data);
            updateDatasetNotice();
            propertyById = new Map();
            oddFindsCache.clear();

            // Initialize photo index registry and lightweight derived metrics.
            // _searchCorpus is built lazily on first keyword search to save ~9.5 MB heap at startup.
            allProperties.forEach(p => {
                propertyById.set(p.id, p);
                // Hiding is a local preference, independent of the public snapshot and API.
                const check = localUserData[p.id]?.internet;
                p._internet = check && Internet.valid(check) && check.id === Internet.identity(p) ? check : null;
                p._stage = localUserData[p.id]?.stage || '';
                p._hidden = localUserData[p.id]?.hidden === true;
                if (!(p.id in activePhotoIndices)) activePhotoIndices[p.id] = 0;
                const ppsqftValue = listingPpsqftValue(p);
                p._ppsqft = ppsqftValue === null ? null : Math.round(ppsqftValue);
                p._cityLower = (p.city || '').toLowerCase();
                p._shortPrice = '$' + Math.round(p.price / 1000) + 'k';
            });

            try {
                const recent = JSON.parse(localStorage.getItem(STORAGE_RECENT_KEY) || '[]');
                if (Array.isArray(recent)) recentPropertyIds = [...new Set(recent.filter(id => propertyById.has(id)))].slice(0, 12);
            } catch (_) {}
            renderRecentHomes();

            try {
                const savedComparison = JSON.parse(localStorage.getItem(STORAGE_COMPARE_KEY) || '[]');
                if (Array.isArray(savedComparison)) comparisonSet = new Set(savedComparison.filter(id => propertyById.has(id)).slice(0, 4));
            } catch (_) {}
            updateCompareDock();
            updatePaymentAssumptionsLabel();
            computeMarketMedians();
            populateCityDropdown();
            // Consume the shared ID once. Closing a shared home returns to clean results.
            const sharedId = new URLSearchParams(location.search).get('home');
            if (sharedId) history.replaceState(history.state, '', location.pathname + location.hash);
            const initialView = loadStateFromUrl(false);
            if (filterState.internet || filterState.broadbandType !== 'all') await coverageRequest;
            if (generation !== loadGeneration) return;
            if (initialView !== 'grid') activeView = initialView;
            applyFilters();
            if (initialView !== 'grid') setViewMode(initialView, false);
            if (sharedId && !propertyById.has(sharedId)) showToast('This home is no longer in the current snapshot.');
            else if (sharedId || history.state?.whsListing) openPropertyDrawer(sharedId || history.state.whsListing);
            initialized = true;
            document.getElementById('research-backup').hidden = API_WRITES_ENABLED;
            loadSavedPresets();
        } catch (err) {
            if (generation !== loadGeneration) return;
            console.error("Critical error loading listings:", err);
            if (resultsCountLabel) resultsCountLabel.textContent = "Unable to load listings";
            showToast("Failed to load listings data.", "error");
        }
    }

    // Keep the comparison stable across reloads of the same dated snapshot.
    function prepareListingChanges(homes) {
        const block = document.getElementById('change-block');
        block.hidden = true;
        const date = homes[0]?.snapshot_date;
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || homes.some(p => p.snapshot_date !== date)) return;
        const key = 'wa_home_search_snapshots_v1';
        let saved;
        try { saved = JSON.parse(localStorage.getItem(key)); } catch (_) {}
        const prior = saved?.latest?.date === date ? saved.previous : saved?.latest;
        const previous = window.WHS_PREVIOUS?.date < date ? window.WHS_PREVIOUS :
            prior?.date < date && prior.prices && typeof prior.prices === 'object' ? prior : null;
        if (!window.WHS_PREVIOUS && (!saved?.latest?.date || saved.latest.date < date)) {
            const latest = { date, prices: Object.fromEntries(homes.map(p => [p.id, p.price])) };
            try {
                localStorage.setItem(key, JSON.stringify({ latest, previous: previous === window.WHS_PREVIOUS ? null : previous }));
            } catch (_) { /* The published comparison still works without storage. */ }
        }
        if (!previous || previous.date >= date) return;
        const counts = { new: 0, drop: 0 };
        for (const p of homes) {
            const old = previous.prices[p.id];
            p._change = old === undefined ? 'new' : Number.isFinite(old) && old > p.price ? 'drop' : '';
            if (p._change) counts[p._change]++;
            p._changeLabel = p._change === 'new' ? 'New to snapshot' :
                p._change === 'drop' ? `↓ $${(old - p.price).toLocaleString()} · was $${old.toLocaleString()}` : '';
        }
        const shortDate = d => new Date(d + 'T00:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
        changeFilter.options[1].textContent = `New to snapshot (${counts.new.toLocaleString()})`;
        changeFilter.options[2].textContent = `Price dropped (${counts.drop.toLocaleString()})`;
        document.getElementById('change-dates').textContent = `${shortDate(previous.date)} → ${shortDate(date)}`;
        block.hidden = false;
    }

    function observationLabel(p, today = new Date().toISOString().slice(0, 10)) {
        const day = p.last_observed || p.snapshot_date;
        const stamp = Date.parse(day + 'T00:00:00Z');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(stamp)
            || new Date(stamp).toISOString().slice(0, 10) !== day || day > today) {
            return 'Date unknown · Verify listing';
        }
        const retained = p.snapshot_date && day < p.snapshot_date;
        const overdue = Date.parse(today) - stamp >= 7 * 86400000;
        return 'Seen ' + day + (retained || overdue ? ' · Verify listing' : '');
    }

    function updateDatasetNotice() {
        const notice = document.querySelector('.dataset-notice');
        if (!notice) return;
        const dates = [...new Set(allProperties.map(p => p.snapshot_date).filter(value => /^\d{4}-\d{2}-\d{2}$/.test(value || '')))].sort();
        const formatDate = value => {
            const date = new Date(`${value}T00:00:00Z`);
            return Number.isNaN(date.getTime()) ? value : date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
        };
        const dateLabel = dates.length ? dates.length === 1 ? `Recorded ${formatDate(dates[0])}`
            : `Mixed snapshots: ${formatDate(dates[0])}–${formatDate(dates[dates.length - 1])}` : 'Snapshot date unavailable';
        const cities = new Set(allProperties.map(p => p.city)).size;
        const retained = allProperties.filter(p => p.last_observed && p.last_observed !== p.snapshot_date).length;
        notice.textContent = `${allProperties.length.toLocaleString()} saved listings · ${cities} cities · ${dateLabel}. ${retained ? retained.toLocaleString() + ' retained from prior checks. ' : ''}Partial snapshot; verify price and availability at the source. Unreported specs are Unknown. *Est. payments assume $0 for unknown HOA and exclude PMI.`;
    }

    function populateCityDropdown() {
        const cityCounts = {};
        allProperties.forEach(p => {
            const c = p.city || 'Other';
            cityCounts[c] = (cityCounts[c] || 0) + 1;
        });

        const sortedCities = Object.keys(cityCounts).sort();
        citySelect.innerHTML = '<option value="all">All Washington Cities</option>';
        sortedCities.forEach(city => {
            const opt = document.createElement('option');
            opt.value = city.toLowerCase();
            opt.textContent = `${city}, WA (${cityCounts[city]})`;
            citySelect.appendChild(opt);
        });
    }

    // -------------------------------------------------------------------------
    // Filtering, Sorting & Search Engine
    // -------------------------------------------------------------------------
    function priceBuckets(listings, minimum, maximum, count) {
        const bins = Array(count).fill(0);
        const width = (maximum - minimum) / count;
        for (const { price } of listings) {
            if (!Number.isFinite(price) || price < minimum) continue;
            // The maximum slider position includes higher-priced listings.
            bins[Math.min(count - 1, Math.floor((price - minimum) / width))]++;
        }
        return bins;
    }

    function renderPriceHistogram(listings) {
        const chart = document.getElementById('price-histogram');
        const min = Number(priceMinSlider.min);
        const max = Number(priceMaxSlider.max);
        const bins = priceBuckets(listings, min, max, 44);
        const step = (max - min) / bins.length;
        const peak = Math.max(...bins);
        const bars = bins.map((count, i) => {
            const bar = document.createElement('span');
            const start = min + i * step;
            const label = i === bins.length - 1
                ? `$${fmtInt(start)}+`
                : `$${fmtInt(start)}–$${fmtInt(start + step - 1)}`;
            bar.title = `${label} · ${count} homes across the snapshot`;
            bar.style.height = `${100 * count / (peak || 1)}%`;
            return bar;
        });
        chart.setAttribute('aria-label', peak ? 'Most common price range: ' + bars[bins.indexOf(peak)].title : 'No prices available');
        chart.replaceChildren(...bars);
    }

    function updateDualRangeTracks() {
        [[priceMinSlider, priceMaxSlider], [sqftMinSlider, sqftMaxSlider]].forEach(([lower, upper]) => {
            if (!lower || !upper) return;
            const minimum = Number(lower.min);
            const span = Number(lower.max) - minimum;
            if (span <= 0) return;
            const percent = value => Math.max(0, Math.min(100, (Number(value) - minimum) / span * 100));
            lower.parentElement.style.setProperty('--range-start', `${percent(lower.value)}%`);
            lower.parentElement.style.setProperty('--range-end', `${percent(upper.value)}%`);
        });
    }

    function applyFilters(resetLimit = true, syncUrl = true) {
        if (filterState.change && document.getElementById('change-block').hidden) filterState.change = '';
        updateDualRangeTracks();
        const searchTerms = filterState.search.trim().toLowerCase().split(/\s+/).filter(Boolean);
        const boundary = filterState.area && filterState.area.map(([lat,lng]) => [projectedY(lat),lng]);
        const mapBounds = (map && filterState.mapBoundsOnly) ? map.getBounds() : null;

        filteredProperties = allProperties.filter(p => {
            if (filterState.stage && p._stage !== filterState.stage) return false;
            if (!!p._hidden !== !!filterState.hiddenOnly) return false;
            if (filterState.change && filterState.change !== p._change) return false;
            // City check
            if (filterState.city !== 'all' && (p._cityLower || p.city.toLowerCase()) !== filterState.city) return false;

            // Price Range
            const price = finiteNumberOrNull(p.price);
            if (price === null || price < filterState.minPrice ||
                (filterState.maxPrice < FILTER_DEFAULTS.maxPrice && price > filterState.maxPrice)) return false;

            if (filterState.maxMonthly && calculateEstimatedMonthly(price, p.hoa).total > filterState.maxMonthly) return false;

            // Beds & Baths
            if (filterState.minBeds > 0 && (!hasListingMetric(p, 'beds') || p.beds < filterState.minBeds)) return false;
            if (filterState.minBaths > 0 && (!hasListingMetric(p, 'baths') || p.baths < filterState.minBaths)) return false;

            // Garage
            if (filterState.minGarage > 0 && (!hasListingMetric(p, 'garage') || p.garage < filterState.minGarage)) return false;

            // Living Area SqFt
            if (filterState.minSqft > 0 && (!hasListingMetric(p, 'sqft') || p.sqft < filterState.minSqft)) return false;
            if (filterState.maxSqft < FILTER_DEFAULTS.maxSqft && (!hasListingMetric(p, 'sqft') || p.sqft > filterState.maxSqft)) return false;

            // HOA Fee (300 = No Limit; when capped, unknown HOA does not pass)
            if (filterState.maxHoa < FILTER_DEFAULTS.maxHoa && (!hasListingMetric(p, 'hoa') || p.hoa > filterState.maxHoa)) return false;

            // Lot Size (0 = Any Lot; when set, unknown lot does not pass)
            if (filterState.minLot > 0 && (!hasListingMetric(p, 'lot_sqft') || p.lot_sqft < filterState.minLot)) return false;

            // Year Built
            if (filterState.minYear > 0 && (!hasListingMetric(p, 'year_built') || p.year_built < filterState.minYear)) return false;

            // Max $/SqFt
            if (filterState.maxPpsqft < FILTER_DEFAULTS.maxPpsqft) {
                const ppsqft = p._ppsqft || listingPpsqftValue(p);
                if (!hasListingMetric(p, 'sqft') || p.sqft <= 0 || ppsqft > filterState.maxPpsqft) return false;
            }

            // Star Rating
            if (filterState.minRating > 0 && (p.rating || 0) < filterState.minRating) return false;

            // Shortlist / Favorites
            if (filterState.favoritesOnly && !p.favorite) return false;

            if (filterState.internet && !Internet.matches(p, filterState.internet)) return false;
            // Fiber & High-Speed Internet Filter (fast city-table lookup, no URL allocation)
            if (filterState.broadbandType === 'fiber') {
                const city = cityBroadband[p._cityLower || (p.city || '').trim().toLowerCase()];
                if (!city || !(city.fiber_100mbps_pct > 0)) return false;
            } else if (filterState.broadbandType === 'gigabit') {
                const city = cityBroadband[p._cityLower || (p.city || '').trim().toLowerCase()];
                if (!city || !(city.wired_gigabit_pct > 0)) return false;
            }

            if (boundary && !insideBoundary(boundary, p.latitude, p.longitude)) return false;

            // Map Bounds Filter
            if (mapBounds && (!p.latitude || !p.longitude || !mapBounds.contains([p.latitude, p.longitude]))) return false;

            // Keyword Search (lazy multi-term matching; builds & caches corpus only when searched)
            if (searchTerms.length > 0) {
                let corpus = p._searchCorpus;
                if (corpus === undefined) {
                    corpus = p._searchCorpus = `${p.address || ''} ${p.city || ''} ${p.zip || ''} ${p.description || ''} ${p.user_notes || ''}`.toLowerCase();
                }
                for (let t = 0; t < searchTerms.length; t++) {
                    if (!corpus.includes(searchTerms[t])) return false;
                }
            }

            return true;
        });

        // Filters do not change score inputs. Reuse scores until assumptions,
        // the calendar year, the listing snapshot, or the personal rating changes.
        const currentYear = new Date().getFullYear();
        const scoreVersion = `${Object.values(scoreWeights).join(',')}:${currentYear}`;
        filteredProperties.forEach(p => {
            if (!p._score || p._scoreVersion !== scoreVersion || p._scoreRating !== p.rating) {
                p._score = computeSmartScore(p, currentYear);
                p._scoreVersion = scoreVersion;
                p._scoreRating = p.rating;
            }
        });

        // Keep the source order for stable ties and the Discovery option.
        matchesInSourceOrder = filteredProperties.slice();
        sortFilteredProperties();

        // Render UI
        if (activeView === 'grid' || activeView === 'split') {
            renderGalleryCards(resetLimit);
            galleryDirty = galleryNeedsReset = false;
        } else {
            galleryDirty = true;
            galleryNeedsReset = galleryNeedsReset || !!resetLimit;
        }
        // Rebuilding hundreds of Leaflet markers while the map is hidden
        // (grid/deals/analytics views) is wasted work; defer until visible.
        if (isMapVisible() && map) {
            updateMapMarkers(filteredProperties);
        } else {
            mapMarkersDirty = true;
        }
        renderActiveFilterTags();
        updateHeaderAndMarketStats();
        if (activeView === 'deals') renderDealsView();
        if (activeView === 'odd') renderOddFinds();
        if (syncUrl) syncStateToUrl();
    }

    function changeSort(sortBy) {
        filterState.sortBy = sortBy;
        sortDropdown.value = sortBy;
        if (activeView !== 'grid' && activeView !== 'split') {
            applyFilters();
            return;
        }
        // Order alone cannot affect map membership, scores, tags or medians.
        filteredProperties = matchesInSourceOrder.slice();
        sortFilteredProperties();
        renderGalleryCards(true);
        syncStateToUrl();
    }

    function sortFilteredProperties() {
        const compareMetricDesc = (a, b, field) => {
            const av = hasListingMetric(a, field) ? a[field] : -Infinity;
            const bv = hasListingMetric(b, field) ? b[field] : -Infinity;
            return bv === av ? 0 : (bv - av);
        };
        switch (filterState.sortBy) {
            case 'smart_score':
                filteredProperties.sort((a, b) => (b._score?.total || 0) - (a._score?.total || 0));
                break;
            case 'price_asc':
                filteredProperties.sort((a, b) => a.price - b.price);
                break;
            case 'price_desc':
                filteredProperties.sort((a, b) => b.price - a.price);
                break;
            case 'price_per_sqft_asc':
                filteredProperties.sort((a, b) => {
                    const av = hasListingMetric(a, 'sqft') && a.sqft > 0 ? a.price / a.sqft : Infinity;
                    const bv = hasListingMetric(b, 'sqft') && b.sqft > 0 ? b.price / b.sqft : Infinity;
                    return av === bv ? 0 : (av - bv);
                });
                break;
            case 'sqft_desc':
                filteredProperties.sort((a, b) => compareMetricDesc(a, b, 'sqft'));
                break;
            case 'lot_desc':
                filteredProperties.sort((a, b) => compareMetricDesc(a, b, 'lot_sqft'));
                break;
            case 'year_desc':
                filteredProperties.sort((a, b) => compareMetricDesc(a, b, 'year_built'));
                break;
            case 'rating_desc':
                filteredProperties.sort((a, b) => (b.rating || 0) - (a.rating || 0));
                break;
            default:
                break;
        }
    }

    // -------------------------------------------------------------------------
    // Render Gallery Cards (Optimized High-Performance Batch List)
    // -------------------------------------------------------------------------
    let currentCardLimit = 28;

    function renderGalleryCards(resetLimit = false) {
        function trimCardCache() {
            while (recentCards.size > 56) recentCards.delete(recentCards.keys().next().value);
        }
        const started = performance.now();
        if (resetLimit) {
            currentCardLimit = 28;
            if (cardsGrid.parentElement) cardsGrid.parentElement.scrollTop = 0;
        }
        const existingCards = new Map([...cardsGrid.querySelectorAll('.property-card')].map(card => [card.id, card]));
        cardsGrid.querySelector('.load-more-container')?.remove();

        const displayBatch = filteredProperties.slice(0, currentCardLimit);
        const wanted = new Set(displayBatch);
        for (const card of existingCards.values()) {
            if (wanted.has(card._listing) || card._listing !== propertyById.get(card._listing.id)) continue;
            recentCards.set(card._listing, card);
        }
        if (filteredProperties.length === 0) {
            trimCardCache();
            cardsGrid.replaceChildren();
            emptyStateNotice.classList.remove('hidden');
            cardsGrid.classList.add('hidden');
            return;
        }

        emptyStateNotice.classList.add('hidden');
        cardsGrid.classList.remove('hidden');

        const orderedCards = [];
        const assumptionsKey = JSON.stringify(mortgageAssumptions);
        const fmt = typeof fmtInt === 'function' ? fmtInt : (v => v.toLocaleString());

        displayBatch.forEach(p => {
            let previous = existingCards.get(`card-${p.id}`);
            if (!previous && recentCards.has(p)) {
                previous = recentCards.get(p);
                recentCards.delete(p);
                previous.classList.remove('active-highlight');
                previous.querySelector('.listing-research').open = false;
                previous.querySelector('.compare-check').checked = comparisonSet.has(p.id);
                const index = activePhotoIndices[p.id] || 0;
                if (previous._photoIndex !== index) {
                    applySafeImgSrc(previous.querySelector('.card-img'), p.photos[index], 600);
                    const count = previous.querySelector('.card-photo-counter span');
                    if (count) count.textContent = `${index + 1}/${p.photos.length}`;
                    previous._photoIndex = index;
                }
            }
            const net = p._internet;
            const netKey = net ? `${net.result}|${net.provider}|${net.tech}|${net.down}|${net.up}|${net.day}|` : '';
            const researchKey = filterState.favoritesOnly ? `1|${p._stage || ''}|${p.user_notes || ''}|` : '';
            const renderKey = `${netKey}${researchKey}${!!p.favorite}:${p.rating || 0}:${!!p.user_notes}:${p._score?.total}:${assumptionsKey}:${broadbandVersion}`;
            if (previous?._listing === p) {
                if (previous._renderKey !== renderKey) updateExistingCard(previous, p);
                previous._renderKey = renderKey;
                orderedCards.push(previous);
                return;
            }
            const card = createListingCard(p, renderKey, fmt);
            orderedCards.push(card);
        });

        if (filteredProperties.length > currentCardLimit) {
            const loadMoreWrapper = document.createElement('div');
            loadMoreWrapper.className = 'load-more-container';
            loadMoreWrapper.innerHTML = `
                <button class="btn btn-secondary" id="btn-load-more-cards">
                    Load More Listings (Showing ${fmt(displayBatch.length)} of ${fmt(filteredProperties.length)})
                </button>
            `;
            orderedCards.push(loadMoreWrapper);
        }

        trimCardCache();
        const wantedCards = new Set(orderedCards);
        if (existingCards.size === 0 && typeof document.createDocumentFragment === 'function') {
            const frag = document.createDocumentFragment();
            orderedCards.forEach(card => frag.appendChild(card));
            cardsGrid.replaceChildren(frag);
        } else {
            [...cardsGrid.children].forEach(card => { if (!wantedCards.has(card)) card.remove(); });
            orderedCards.forEach((card, index) => {
                if (cardsGrid.children[index] !== card) cardsGrid.insertBefore(card, cardsGrid.children[index] || null);
            });
        }
        cardsGrid.dataset.renderMs = (performance.now() - started).toFixed(2);
    }

    function createListingCard(p, renderKey, fmt) {
        const card = document.createElement('article');
        card.className = 'property-card';
        card.id = `card-${p.id}`;
        card.setAttribute('tabindex', '0');
        card.setAttribute('role', 'group');
        card._listing = p;
        card._renderKey = renderKey;
        card._internet = p._internet;
        card._broadbandVersion = broadbandVersion;
        card.setAttribute('aria-label', `${p.address}, ${p.city}, WA. Listing price $${fmt(p.price)}`);

        const photoIdx = activePhotoIndices[p.id] || 0;
        card._photoIndex = photoIdx;
        const currentPhoto = safePhotoSrc(p.photos[photoIdx], 600);
        const totalPhotos = p.photos.length || 1;
        const hasSqft = hasListingMetric(p, 'sqft') && p.sqft > 0;
        const hasLot = hasListingMetric(p, 'lot_sqft');
        const hasYear = hasListingMetric(p, 'year_built');
        const hasHoa = hasListingMetric(p, 'hoa');
        const hasGarage = hasListingMetric(p, 'garage');
        const ppsqft = hasSqft ? Math.round(p.price / p.sqft) : 0;
        const estMonthly = calculateEstimatedMonthly(p.price, p.hoa);
        const isCompared = comparisonSet.has(p.id);
        const scoreVal = p._score?.total ?? '—';
        const dealEval = computeExecutiveDealEvaluation(p);
        const isTopDeal = dealEval && dealEval.dealScore >= 85;

        let starsHtml = '';
        for (let i = 1; i <= 5; i++) {
            const filledClass = i <= (p.rating || 0) ? 'filled' : '';
            starsHtml += `<button class="star ${filledClass}" data-rate="${i}" title="Rate ${i} stars" aria-label="Rate ${i} stars" aria-pressed="${i === (p.rating || 0)}">★</button>`;
        }

        const comparison = dealEval?.hasBenchmark
            ? `<span class="benchmark-delta">${benchmarkLabel(dealEval)}</span><span>${escapeHtml(p.city)} · $${fmt(dealEval.cityMedPpsqft)}/sqft</span>`
            : 'No price comparison';

        const acres = hasLot ? (p.lot_sqft / 43560).toFixed(2) : '';
        const safeAddr = escapeHtml(p.address);
        const safeCity = escapeHtml(p.city);
        const safeZip = escapeHtml(p.zip || '');
        const safeFccUrl = safeUrl(getRegionalBroadbandDetails(p).fccMapUrl);
        const svUrl = (p.latitude && p.longitude)
            ? `https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${p.latitude},${p.longitude}`
            : `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${p.address}, ${p.city}, WA ${p.zip || ''}`.trim())}`;

        card.innerHTML = `
            <div class="card-media">
                <img src="${currentPhoto}" alt="${safeAddr}" class="card-img" id="img-${p.id}" loading="lazy" decoding="async" width="600" height="375" data-photo-fallback="1">
                <div class="card-media-tags-top">
                    ${isTopDeal ? `<span class="card-deal-badge" aria-label="Top deal" title="${escapeHtml(dealEval.gradeLabel)}"><svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3h12l4 6-10 12L2 9Z M2 9h20M9 9l3 12 3-12-3-6Z"/></svg><span>Top deal</span></span>` : ''}
                </div>

                <button class="card-favorite-btn ${p.favorite ? 'favorited' : ''}" data-id="${p.id}" title="${p.favorite ? 'Remove from shortlist' : 'Save to shortlist'}" aria-label="Toggle favorite" aria-pressed="${!!p.favorite}">
                    <svg viewBox="0 0 24 24" width="15" height="15" fill="${p.favorite ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2">
                        <path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/>
                    </svg>
                </button>

                ${totalPhotos > 1 ? `
                    <button class="card-nav-arrow prev" data-id="${p.id}" data-dir="-1" title="Previous photo" aria-label="Previous photo">‹</button>
                    <button class="card-nav-arrow next" data-id="${p.id}" data-dir="1" title="Next photo" aria-label="Next photo">›</button>
                    <button type="button" class="card-photo-counter" title="Start tour here" id="counter-${p.id}">
                        <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h5l2-3h4l2 3h5v14H3ZM16 13a4 4 0 1 1-8 0 4 4 0 1 1 8 0"/></svg><span>${photoIdx + 1}/${totalPhotos}</span><span class="visually-hidden"> · Tour ${safeAddr}</span>
                    </button>
                ` : ''}
            </div>
            <div class="card-body">
                <div class="card-price-row">
                    <span class="card-price mono">$${fmt(p.price)}</span>
                    <button type="button" class="card-mortgage-badge mono" data-id="${p.id}" title="${hasHoa ? 'View payment assumptions and breakdown' : 'Estimate assumes $0 HOA because dues are unknown'}">Est. $${fmt(estMonthly.total)}/mo${hasHoa ? '' : '*'}</button>
                </div>
                <div class="card-address-block">
                    <div class="listing-observed">${observationLabel(p)}</div>
                    <span class="score-dial mono" style="--score:${p._score?.total ?? 0}%">
                        <span class="card-score-badge" title="Smart score: ${scoreVal}/100" aria-label="Smart score ${scoreVal}">${scoreVal}</span>
                        <span>Score</span>
                    </span>
                    ${p._changeLabel ? `<div class="listing-change">${p._changeLabel}</div>` : ''}
                    <strong class="card-street" title="${safeAddr}">${safeAddr}</strong>
                    <div class="card-city-row">
                        <span class="card-city-zip">${safeCity}, WA ${safeZip}</span>
                        <a class="listing-source-link" href="${safeUrl(p.url)}" target="_blank" rel="noopener noreferrer" aria-label="View ${safeAddr} on Realtor.com (opens in a new tab)">Realtor.com ↗</a>
                    </div>
                </div>

                <div class="card-specs-grid">
                    <div class="spec-item">
                        <svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M2 19V5m0 10h20v4m0-4v-4a2 2 0 0 0-2-2h-8v6M5 12h4V8H5Z"/></svg>
                        <span class="spec-val mono${hasListingMetric(p, 'beds') ? '' : ' is-unknown'}">${listingMetric(p, 'beds')}</span>
                        <span class="spec-lbl">Beds</span>
                    </div>
                    <div class="spec-item">
                        <svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12h20M4 12v3q0 4 4 4h8q4 0 4-4v-3M6 19v2m12-2v2M5 12V5a2 2 0 0 1 4 0l2 2-4 1"/></svg>
                        <span class="spec-val mono${hasListingMetric(p, 'baths') ? '' : ' is-unknown'}">${listingMetric(p, 'baths')}</span>
                        <span class="spec-lbl">Baths</span>
                    </div>
                    <div class="spec-item">
                        <svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M3 9V3h6m6 0h6v6m0 6v6h-6m-6 0H3v-6M7 17 17 7m-5 0h5v5"/></svg>
                        <span class="spec-val mono${hasSqft ? '' : ' is-unknown'}">${listingMetric(p, 'sqft')}</span>
                        <span class="spec-lbl">SqFt</span>
                    </div>
                    <div class="spec-item">
                        <svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M2 21V8l10-5 10 5v13M6 21V10h12v11M6 14h12M6 18h12"/></svg>
                        <span class="spec-val mono${hasGarage ? '' : ' is-unknown'}">${listingMetric(p, 'garage')}</span>
                        <span class="spec-lbl">Garage</span>
                    </div>
                </div>

                <dl class="card-research-facts">
                    <div><dt>Price / sqft</dt><dd class="mono${hasSqft ? '' : ' is-unknown'}">${hasSqft ? `$${ppsqft}` : 'Unknown'}</dd></div>
                    <div title="${listingMetric(p, 'lot_sqft', ' sqft')}"><dt>Lot size</dt><dd class="mono${hasLot ? '' : ' is-unknown'}">${hasLot ? `${acres} ac` : 'Unknown'}</dd></div>
                    <div><dt>Year built</dt><dd class="mono${hasYear ? '' : ' is-unknown'}">${listingMetric(p, 'year_built')}</dd></div>
                    <div><dt>HOA / mo</dt><dd class="mono${hasHoa ? '' : ' is-unknown'}">${hasHoa ? `$${fmt(p.hoa)}` : 'Unknown'}</dd></div>
                </dl>
                <div class="card-value-signals ${dealEval?.ppsqftPct > 0 ? 'below' : dealEval?.ppsqftPct < 0 ? 'above' : ''}" title="Price per square foot compared with the full city snapshot">${comparison}</div>

                <details class="listing-research">
                    <summary>${renderCardBroadbandHtml(p)}</summary>
                    <div class="research-links">
                        <a href="${safeFccUrl}" target="_blank" rel="noopener noreferrer" class="card-fcc-action-btn" title="Open ${safeAddr} on official FCC National Broadband Map">FCC ↗</a>
                        <a href="${safeUrl(svUrl)}" target="_blank" rel="noopener noreferrer" class="card-fcc-action-btn card-sv-action-btn" title="Inspect utility pole and exterior ONT in Google Street View">Street View ↗</a>
                    </div>
                </details>

                <div class="saved-research">${savedResearchHtml(p)}</div>
                <div class="card-actions">
                    <div class="card-star-rating" data-id="${p.id}" title="Set rating">
                        ${starsHtml}
                    </div>
                    <div class="card-utility-links">
                        <button class="card-note-trigger ${p.user_notes ? 'has-note' : ''}" data-id="${p.id}" title="Edit private notes">
                            <svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"></path><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"></path></svg>
                            <span>Note</span>
                        </button>
                    </div>
                    <label class="compare-checkbox-label">
                        <input type="checkbox" class="compare-check" data-id="${p.id}" ${isCompared ? 'checked' : ''}>
                        <span>Compare</span>
                    </label>
                    <button class="btn btn-sm card-view-drawer-btn" data-id="${p.id}">
                        Details →
                    </button>
                </div>
            </div>
        `;

        if (typeof card.querySelector === 'function') {
            const favBtn = card.querySelector('.card-favorite-btn');
            card._refs = {
                favorite: favBtn,
                favoriteSvg: favBtn?.querySelector?.('svg') || null,
                stars: card.querySelectorAll ? [...card.querySelectorAll('.star')] : [],
                note: card.querySelector('.card-note-trigger'),
                score: card.querySelector('.card-score-badge'),
                mortgage: card.querySelector('.card-mortgage-badge')
            };
        }

        return card;
    }

    function savedResearchHtml(p) {
        if (!filterState.favoritesOnly) return '';
        const notes = p.user_notes?.trim();
        return `<strong>${escapeHtml(p._stage || 'Not tracked')}</strong>${notes ? `<p>${escapeHtml(notes)}</p>` : ''}`;
    }

    function updateExistingCard(card, p) {
        const research = card.querySelector('.saved-research');
        const html = savedResearchHtml(p);
        if (html) research.innerHTML = html;
        else research.replaceChildren();
        if (card._broadbandVersion !== broadbandVersion || card._internet !== p._internet) {
            card._internet = p._internet;
            const bbEl = card.querySelector('.card-broadband-block');
            if (bbEl) bbEl.outerHTML = renderCardBroadbandHtml(p);
            card._broadbandVersion = broadbandVersion;
        }
        const refs = card._refs;
        const favorite = refs?.favorite || card.querySelector('.card-favorite-btn');
        if (favorite) {
            favorite.classList.toggle('favorited', !!p.favorite);
            favorite.setAttribute('aria-pressed', String(!!p.favorite));
            favorite.title = p.favorite ? 'Remove from shortlist' : 'Save to shortlist';
            const favSvg = refs?.favoriteSvg || favorite.querySelector('svg');
            if (favSvg) favSvg.setAttribute('fill', p.favorite ? 'currentColor' : 'none');
        }
        const stars = refs?.stars || card.querySelectorAll('.star');
        stars.forEach(star => {
            const filled = Number(star.dataset.rate) <= (p.rating || 0);
            star.classList.toggle('filled', filled);
            star.setAttribute('aria-pressed', String(Number(star.dataset.rate) === p.rating));
        });
        const noteBtn = refs?.note || card.querySelector('.card-note-trigger');
        if (noteBtn) noteBtn.classList.toggle('has-note', !!p.user_notes);
        const score = refs?.score || card.querySelector('.card-score-badge');
        if (score) {
            score.textContent = p._score?.total ?? '—';
            score.setAttribute('aria-label', `Smart score ${score.textContent}`);
            score.parentElement.style.setProperty('--score', `${p._score?.total ?? 0}%`);
            score.title = `Smart Shortlist Score: ${p._score?.total ?? '—'}/100`;
        }
        const mortgage = refs?.mortgage || card.querySelector('.card-mortgage-badge');
        if (mortgage) {
            const fmt = typeof fmtInt === 'function' ? fmtInt : (v => v.toLocaleString());
            mortgage.textContent = `Est. $${fmt(calculateEstimatedMonthly(p.price, p.hoa).total)}/mo${hasListingMetric(p, 'hoa') ? '' : '*'}`;
        }
    }

    function toggleComparison(propId, shouldAdd, checkboxEl = null) {
        if (shouldAdd) {
            if (comparisonSet.size >= 4 && !comparisonSet.has(propId)) {
                if (checkboxEl) checkboxEl.checked = false;
                showToast("You can compare up to 4 homes simultaneously.", "error");
                return false;
            }
            comparisonSet.add(propId);
        } else {
            comparisonSet.delete(propId);
        }
        document.querySelectorAll(`.compare-check[data-id="${CSS.escape(propId)}"]`).forEach(chk => {
            chk.checked = comparisonSet.has(propId);
        });
        updateCompareDock();
        return true;
    }

    function attachCardDelegatedEvents() {
        // Only consume a deliberate horizontal photo swipe. Leave scroll and pinch to the browser.
        let swipe;
        cardsGrid.addEventListener('touchstart', event => {
            const card = event.target.closest('.card-img')?.closest('.property-card');
            if (card && event.touches.length === 1 && card._listing.photos.length > 1) {
                const prop = card._listing;
                swipe = { id: prop.id, start: event.touches[0] };
                preloadAdjacentPhoto(prop.photos, activePhotoIndices[prop.id] || 0, 600);
            } else {
                swipe = null;
            }
        }, { passive: true });
        cardsGrid.addEventListener('pointerdown', event => {
            const card = event.target.closest('.property-card');
            if (!card || event.target.closest('.card-nav-arrow, .card-favorite-btn, .star, a, input, details, .compare-checkbox-label')) return;
            const prop = card._listing;
            const idx = activePhotoIndices[prop?.id] || 0;
            const hero = prop?.photos?.[idx];
            if (hero) cachePreloadedPhoto(safePhotoSrc(hero), { priority: 'auto', decode: true });
        }, { passive: true });
        cardsGrid.addEventListener('touchcancel', () => { swipe = null; });
        cardsGrid.addEventListener('touchend', event => {
            if (!swipe) return;
            const { id, start } = swipe;
            swipe = null;
            const end = event.changedTouches[0];
            const dx = end.clientX - start.clientX;
            if (event.touches.length || Math.abs(dx) < Math.max(42, 1.4 * Math.abs(end.clientY - start.clientY))) return;
            if (event.cancelable) event.preventDefault();
            cycleCardPhoto(id, dx < 0 ? 1 : -1);
        }, { passive: false });

        cardsGrid.addEventListener('click', event => {
            const target = event.target;
            if (target.closest('#btn-load-more-cards')) {
                currentCardLimit += 28;
                renderGalleryCards(false);
                return;
            }
            const card = target.closest('.property-card');
            if (!card) return;
            const id = card._listing.id;
            const arrow = target.closest('.card-nav-arrow');
            if (arrow) cycleCardPhoto(id, Number(arrow.dataset.dir));
            else if (target.closest('.card-photo-counter')) openTour(id);
            else if (target.closest('.card-favorite-btn')) toggleFavorite(id);
            else if (target.closest('.card-mortgage-badge')) openMortgageEstimator(id);
            else if (target.closest('.star')) updatePropertyRating(id, Number(target.closest('.star').dataset.rate));
            else if (target.closest('.card-note-trigger')) {
                openPropertyDrawer(id);
                drawerNotesTextarea.focus();
            } else if (!target.closest('a, input, details, .compare-checkbox-label')) openPropertyDrawer(id);
        });
        cardsGrid.addEventListener('change', event => {
            const checkbox = event.target.closest('.compare-check');
            if (checkbox) toggleComparison(checkbox.dataset.id, checkbox.checked, checkbox);
        });
        cardsGrid.addEventListener('keydown', event => {
            if (event.target.matches('.property-card') && ['Enter', ' '].includes(event.key)) {
                event.preventDefault();
                openPropertyDrawer(event.target._listing.id);
            }
        });
        cardsGrid.addEventListener('pointerover', event => {
            const arrow = event.target.closest('.card-nav-arrow');
            if (!arrow || arrow.contains(event.relatedTarget)) return;
            const card = arrow.closest('.property-card');
            const prop = card?._listing;
            if (!prop || !Array.isArray(prop.photos) || prop.photos.length <= 1) return;
            const current = activePhotoIndices[prop.id] || 0;
            preloadAdjacentPhoto(prop.photos, current, 600);
        });
        for (const name of ['mouseover', 'mouseout', 'focusin', 'focusout']) {
            cardsGrid.addEventListener(name, event => {
                const card = event.target.closest('.property-card');
                if (!card || card.contains(event.relatedTarget)) return;
                highlightMarker(card._listing.id, name === 'mouseover' || name === 'focusin');
            });
        }
    }

    function cycleCardPhoto(propId, direction) {
        const prop = getPropertyById(propId);
        if (!prop || !prop.photos || prop.photos.length <= 1) return;

        const index = activePhotoIndices[propId] || 0;
        selectListingPhoto(prop, (index + direction + prop.photos.length) % prop.photos.length);
    }

    function selectListingPhoto(prop, index, inDrawer = false) {
        activePhotoIndices[prop.id] = index;
        const image = document.getElementById(`img-${prop.id}`);
        const counter = document.getElementById(`counter-${prop.id}`)?.querySelector('span');
        if (image) {
            applySafeImgSrc(image, prop.photos[index], 600);
            image.closest('.property-card')._photoIndex = index;
        }
        if (counter) counter.textContent = `${index + 1}/${prop.photos.length}`;
        const syncDrawer = inDrawer || (typeof selectedPropId !== 'undefined' && selectedPropId === prop.id &&
            typeof propertyDetailDrawer !== 'undefined' && propertyDetailDrawer && !propertyDetailDrawer.classList?.contains?.('hidden'));
        if (!syncDrawer) {
            preloadAdjacentPhoto(prop.photos, index, 600);
            return;
        }
        if (drawerActiveImg) applySafeImgSrc(drawerActiveImg, prop.photos[index]);
        if (drawerImgCur) drawerImgCur.textContent = index + 1;
        if (drawerThumbnailsStrip) {
            const prevActive = drawerThumbnailsStrip.querySelector('.drawer-thumb.active');
            if (prevActive) {
                prevActive.classList.remove('active');
                prevActive.setAttribute('aria-pressed', 'false');
            }
            const nextActive = drawerThumbnailsStrip.children[index];
            if (nextActive) {
                nextActive.classList.add('active');
                nextActive.setAttribute('aria-pressed', 'true');
                nextActive.scrollIntoView?.({ behavior: 'auto', inline: 'center', block: 'nearest' });
            }
        }
        preloadAdjacentPhoto(prop.photos, index);
    }

    // -------------------------------------------------------------------------
    // Active Filters Summary & Tag Removal
    // -------------------------------------------------------------------------
    function renderActiveFilterTags() {
        if (!activeFilterTags) return;
        document.querySelectorAll('.pill-btn[data-beds], .pill-btn[data-baths], .pill-btn[data-garage]').forEach(button => {
            button.setAttribute('aria-pressed', String(button.classList.contains('active')));
        });
        activeFilterTags.innerHTML = '';

        const tags = [];

        Internet.sync(filterState.internet, allProperties);
        if (filterState.internet) tags.push({ label: Internet.label(filterState.internet), key: 'internet',
            reset: () => { filterState.internet = null; } });
        stageFilter.value = filterState.stage;
        if (filterState.stage) tags.push({
            label: filterState.stage, key: 'stage', reset: () => { filterState.stage = ''; }
        });
        changeFilter.value = filterState.change;
        if (filterState.change) tags.push({
            label: filterState.change === 'new' ? 'New to snapshot' : 'Price dropped',
            key: 'change', reset: () => { filterState.change = ''; }
        });
        filterHiddenToggle.checked = filterState.hiddenOnly;
        if (filterState.hiddenOnly) {
            tags.push({ label: 'Hidden homes only', key: 'hidden', reset: () => { filterState.hiddenOnly = false; } });
        }
        if (filterState.city !== 'all') {
            tags.push({ label: `City: ${filterState.city.toUpperCase()}`, key: 'city', reset: () => { filterState.city = 'all'; } });
        }
        if (filterState.minPrice > FILTER_DEFAULTS.minPrice || filterState.maxPrice < FILTER_DEFAULTS.maxPrice) {
            tags.push({ label: `$${Math.round(filterState.minPrice/1000)}k–$${Math.round(filterState.maxPrice/1000)}k`, key: 'price', reset: () => {
                filterState.minPrice = FILTER_DEFAULTS.minPrice; filterState.maxPrice = FILTER_DEFAULTS.maxPrice;
            }});
        }
        if (filterState.minBeds > 0) {
            tags.push({ label: `${filterState.minBeds}+ Beds`, key: 'beds', reset: () => { filterState.minBeds = 0; } });
        }
        if (filterState.minBaths > 0) {
            tags.push({ label: `${filterState.minBaths}+ Baths`, key: 'baths', reset: () => { filterState.minBaths = 0; } });
        }
        if (filterState.minGarage > 0) {
            tags.push({ label: `${filterState.minGarage}+ Garage`, key: 'garage', reset: () => { filterState.minGarage = 0; } });
        }
        if (filterState.minSqft > FILTER_DEFAULTS.minSqft || filterState.maxSqft < FILTER_DEFAULTS.maxSqft) {
            tags.push({ label: `${filterState.minSqft.toLocaleString()}–${filterState.maxSqft >= FILTER_DEFAULTS.maxSqft ? '6,000+' : filterState.maxSqft.toLocaleString()} sqft`, key: 'sqft', reset: () => {
                filterState.minSqft = FILTER_DEFAULTS.minSqft; filterState.maxSqft = FILTER_DEFAULTS.maxSqft;
            }});
        }
        if (filterState.maxMonthly) {
            tags.push({ label: `Est. ≤ $${filterState.maxMonthly.toLocaleString()}/mo`, key: 'payment', reset: () => { filterState.maxMonthly = 0; } });
        }
        if (filterState.maxHoa < FILTER_DEFAULTS.maxHoa) {
            tags.push({ label: `HOA ≤ $${filterState.maxHoa}/mo`, key: 'hoa', reset: () => { filterState.maxHoa = FILTER_DEFAULTS.maxHoa; } });
        }
        if (filterState.minLot > FILTER_DEFAULTS.minLot) {
            tags.push({ label: `Lot ≥ ${filterState.minLot.toLocaleString()} sqft`, key: 'lot', reset: () => { filterState.minLot = FILTER_DEFAULTS.minLot; } });
        }
        if (filterState.minYear > 0) {
            tags.push({ label: `Built ≥ ${filterState.minYear}`, key: 'year', reset: () => { filterState.minYear = 0; } });
        }
        if (filterState.maxPpsqft < FILTER_DEFAULTS.maxPpsqft) {
            tags.push({ label: `≤ $${filterState.maxPpsqft}/sqft`, key: 'ppsqft', reset: () => { filterState.maxPpsqft = FILTER_DEFAULTS.maxPpsqft; } });
        }
        if (!draftArea) paintBoundary();
        if (filterState.area) tags.push({ label: 'Drawn area', key: 'area', reset: () => { filterState.area = null; } });
        if (filterState.mapBoundsOnly) {
            tags.push({ label: 'Visible map area', key: 'map', reset: () => { filterState.mapBoundsOnly = false; } });
        }
        if (filterState.minRating > 0) {
            tags.push({ label: `${filterState.minRating}+ Stars`, key: 'rating', reset: () => { filterState.minRating = 0; } });
        }
        if (filterState.favoritesOnly) {
            tags.push({ label: 'Shortlist Only', key: 'favorites', reset: () => { filterState.favoritesOnly = false; } });
        }
        if (filterState.broadbandType === 'fiber') {
            tags.push({ label: 'City fiber coverage', key: 'fiber', reset: () => { filterState.broadbandType = 'all'; } });
        } else if (filterState.broadbandType === 'gigabit') {
            tags.push({ label: 'City gigabit coverage', key: 'broadband', reset: () => { filterState.broadbandType = 'all'; } });
        }
        if (filterState.search) {
            tags.push({ label: `"${filterState.search}"`, key: 'search', reset: () => { filterState.search = ''; } });
        }

        if (tags.length === 0) return;

        tags.forEach(t => {
            const tagEl = document.createElement('span');
            tagEl.className = 'filter-tag';
            tagEl.innerHTML = `${escapeHtml(t.label)} <button class="filter-tag-remove" aria-label="Remove filter ${escapeHtml(t.label)}">✕</button>`;
            tagEl.querySelector('.filter-tag-remove').addEventListener('click', () => {
                t.reset();
                syncFilterControls();
                applyFilters();
            });
            activeFilterTags.appendChild(tagEl);
        });

        const clearBtn = document.createElement('button');
        clearBtn.className = 'filter-tags-clear-btn';
        clearBtn.textContent = 'Clear all';
        clearBtn.addEventListener('click', resetAllFilters);
        activeFilterTags.appendChild(clearBtn);
    }

    function computeMarketStats(properties) {
        const prices = [];
        const sqfts = [];
        const lots = [];
        const ppsqfts = [];
        for (let i = 0; i < properties.length; i++) {
            const p = properties[i];
            const validPrice = Number.isFinite(p.price);
            if (validPrice) prices.push(p.price);
            if (hasListingMetric(p, 'sqft') && p.sqft > 0) {
                sqfts.push(p.sqft);
                if (validPrice) ppsqfts.push(p.price / p.sqft);
            }
            if (hasListingMetric(p, 'lot_sqft')) lots.push(p.lot_sqft);
        }

        return {
            medPrice: Math.round(medianOf(prices)),
            medPpsqft: Math.round(medianOf(ppsqfts)),
            medSqft: Math.round(medianOf(sqfts)),
            medLot: Math.round(medianOf(lots)),
            lotCount: lots.length,
            prices,
            sqfts,
            ppsqfts
        };
    }

    function formatMarketMedians(stats) {
        return {
            price: stats.prices.length ? `$${stats.medPrice.toLocaleString()}` : 'Unknown',
            ppsqft: stats.ppsqfts.length ? `$${stats.medPpsqft}/sqft` : 'Unknown',
            sqft: stats.sqfts.length ? `${stats.medSqft.toLocaleString()} sqft` : 'Unknown',
            lot: stats.lotCount ? `${stats.medLot.toLocaleString()} sqft` : 'Unknown'
        };
    }

    function renderAnalytics() {
        renderAnalyticsView(filteredProperties, computeMarketStats(filteredProperties));
    }

    function updateHeaderAndMarketStats() {
        tourStart.disabled = !filteredProperties.length;
        if (totalCountBadge) totalCountBadge.textContent = String(allProperties.length);
        if (matchedCountBadge) matchedCountBadge.textContent = String(filteredProperties.length);
        
        let favCount = 0, hidden = 0;
        for (let i = 0; i < allProperties.length; i++) {
            if (allProperties[i]._hidden) hidden++;
            else if (allProperties[i].favorite) favCount++;
        }
        hiddenCount.textContent = hidden.toLocaleString();
        if (favoritesCountBadge) favoritesCountBadge.textContent = favCount.toLocaleString();
        const summary = document.getElementById('shortlist-summary');
        summary.classList.toggle('hidden', !filterState.favoritesOnly);
        if (filterState.favoritesOnly) {
            const count = predicate => filteredProperties.filter(predicate).length.toLocaleString();
            document.getElementById('saved-matches').textContent = filteredProperties.length.toLocaleString();
            document.getElementById('saved-drops').textContent = count(p => p._change === 'drop');
            document.getElementById('saved-tours').textContent = count(p => p._stage === 'Tour scheduled');
            document.getElementById('saved-notes').textContent = count(p => p.user_notes?.trim());
        }
        const emptyShortlist = filterState.favoritesOnly && !filterState.hiddenOnly && !favCount;
        emptyStateNotice.querySelector('h3').textContent = emptyShortlist ? 'Your shortlist is empty' : 'No Matching Washington Homes';
        emptyStateNotice.querySelector('p').textContent = emptyShortlist
            ? 'Tap the heart on a home to save it here with your notes and tour progress.'
            : 'No listings match your active filter combination. Try adjusting your price range, reducing minimum square footage, or clearing city filters.';
        favoritesBadgeBtn?.setAttribute('aria-label', `Shortlist ${favCount.toLocaleString()} homes`);
        favoritesBadgeBtn?.setAttribute('aria-pressed', String(filterState.favoritesOnly));
        if (resultsCountLabel) resultsCountLabel.textContent = `${filteredProperties.length.toLocaleString()} ${filteredProperties.length === 1 ? "home" : "homes"}`;

        const stats = computeMarketStats(filteredProperties);
        const medians = formatMarketMedians(stats);
        toolbarMedian.textContent = medians.price;
        toolbarUnitPrice.textContent = medians.ppsqft === 'Unknown' ? 'Unknown $/sqft' : medians.ppsqft;
        if (marketAvgPrice) marketAvgPrice.textContent = medians.price;
        if (marketAvgPpsqft) marketAvgPpsqft.textContent = medians.ppsqft;
        if (marketAvgSqft) marketAvgSqft.textContent = medians.sqft;
        if (marketAvgLot) marketAvgLot.textContent = medians.lot;

        if (activeView === 'analytics') {
            renderAnalyticsView(filteredProperties, stats);
        }
    }

    // FCC city-level summaries are coverage statistics, not address-level service.
    // Verify individual properties using the FCC map or a provider.
    function getRegionalBroadbandDetails(prop) {
        const city = cityBroadband[(prop.city || '').trim().toLowerCase()];
        const fullAddress = `${prop.address}, ${prop.city}, WA ${prop.zip || ''}`.trim();
        const fccMapUrl = prop.latitude && prop.longitude
            ? `https://broadbandmap.fcc.gov/location-summary/fixed?zoom=17.5&vlat=${prop.latitude}&vlon=${prop.longitude}`
            : `https://broadbandmap.fcc.gov/home?addr=${encodeURIComponent(fullAddress)}`;
        return {
            city,
            hasFiber: !!city && city.fiber_100mbps_pct > 0,
            hasGigabit: !!city && city.wired_gigabit_pct > 0,
            fccMapUrl,
            fullAddress
        };
    }

    function nearbyProviders(data, technology) {
        return data.providers.filter(p => typeof p.technology === 'string' &&
            p.technology.toLowerCase().includes(technology));
    }

    function fastestReport(rows) {
        return rows.reduce((best,row) => !row.technology.includes(',') && row.download_mbps > (best?.download_mbps || 0)
            ? row : best, null);
    }

    function getCardBroadbandSummary(prop) {
        const regional = getRegionalBroadbandDetails(prop);
        const check = prop._internet;
        if (check) {
            const available = check.result !== 'unavailable';
            return {
                blockClass: available ? 'fiber-ready-block' : 'unverified-block',
                isCableOnly: false, badgeClass: available ? 'badge-fiber-ready' : 'badge-unverified',
                badgeText: Internet.names[check.result], badgeTitle: `${check.provider} · ${check.day}`,
                providersText: `${check.provider} · ${check.tech}`, fccUrl: regional.fccMapUrl,
                speedText: available && check.down ? `${check.down}↓ ${check.up || '?'}↑ Mbps` : check.day
            };
        }
        if (broadbandLoading) return {
            blockClass: 'unverified-block', isCableOnly: false, badgeClass: 'badge-unverified', badgeText: 'Loading coverage…',
            badgeTitle: 'Loading saved broadband coverage; address service remains unverified.',
            speedText: '', providersText: 'Saved coverage loading', fccUrl: regional.fccMapUrl
        };
        const nearby = Internet.nearby(prop);
        if (nearby) {
            const isMixed = r => typeof r.technology === 'string' && r.technology.includes(',');
            const byCoverage = (a, b) => (b.servedLocs ?? -1) - (a.servedLocs ?? -1) || (b.download_mbps || 0) - (a.download_mbps || 0);
            const pickTypical = rows => {
                const eligible = rows.filter(r => !isMixed(r) && (r.download_mbps || 0) > 0);
                if (!eligible.length) return fastestReport(rows);
                return [...eligible].sort(byCoverage)[0];
            };
            const fiberAll = nearbyProviders(nearby, 'fiber');
            const fiberPure = fiberAll.filter(r => !isMixed(r));
            const cableAll = nearbyProviders(nearby, 'cable');
            const cablePure = cableAll.filter(r => !isMixed(r));
            const mixedWireline = [...fiberAll, ...cableAll].filter(isMixed);
            const hasFiber = fiberPure.length > 0;
            const hasCable = cablePure.length > 0;
            const hasMixed = !hasFiber && !hasCable && mixedWireline.length > 0;
            const fmtSpeed = best => best ? `${best.download_mbps.toLocaleString()}↓ ${best.upload_mbps?.toLocaleString() || '?'}↑ Mbps` : (hasMixed ? 'Mixed technologies' : 'Speed unknown');
            const uniqNames = rows => [...new Set([...rows].sort(byCoverage).map(p => p.name))];

            // Coverage-aware badges when official FCC cell location ratios are present.
            if (nearby.totalLocs > 0 && nearby.anyFiberPct != null) {
                const fiberPct = nearby.anyFiberPct;
                const cablePct = hasCable ? Math.max(...cablePure.map(r => r.servedPct ?? 0)) : 0;
                const fiberBest = pickTypical(fiberPure);
                const cableBest = pickTypical(cablePure);
                const nonWireline = nearby.providers.filter(r => !isMixed(r) && r.technology !== 'Fiber' && r.technology !== 'Cable');
                const nonWireBest = pickTypical(nonWireline);
                if (hasFiber && fiberPct >= 80) {
                    return {
                        blockClass: 'fiber-ready-block', isCableOnly: false, badgeClass: 'badge-fiber-ready',
                        badgeText: `Fiber likely (${fiberPct}% cell)`,
                        badgeTitle: `FCC cell coverage (${nearby.totalLocs} locations); typical speed shown — verify at address`,
                        speedText: fmtSpeed(fiberBest),
                        providersText: uniqNames([...fiberPure, ...cablePure]).join(', '),
                        chipLabel: 'Nearby broadband', chipTitle: `FCC (${fiberPct}% fiber cell)`,
                        fccUrl: safeUrl(regional.fccMapUrl)
                    };
                }
                if (hasFiber && fiberPct >= 20) {
                    if (hasCable && cablePct >= 80) {
                        return {
                            blockClass: 'cable-only-block', isCableOnly: true, badgeClass: 'badge-cable-only',
                            badgeText: `Cable · ${fiberPct}% fiber cell`,
                            badgeTitle: `Cable covers ${cablePct}% and fiber covers ${fiberPct}% of this ~182-acre FCC cell (${nearby.totalLocs} locations); verify at address`,
                            speedText: fmtSpeed(cableBest),
                            providersText: uniqNames([...cablePure, ...fiberPure]).join(', '),
                            chipLabel: 'Nearby broadband', chipTitle: `FCC (${cablePct}% cable, ${fiberPct}% fiber cell)`,
                            fccUrl: safeUrl(regional.fccMapUrl)
                        };
                    }
                    return {
                        blockClass: 'cable-only-block', isCableOnly: true, badgeClass: 'badge-cable-only',
                        badgeText: `Partial fiber (${fiberPct}% cell)`,
                        badgeTitle: `Fiber covers ${fiberPct}% of this ~182-acre FCC cell (${nearby.totalLocs} locations); verify at address`,
                        speedText: fmtSpeed(fiberBest),
                        providersText: uniqNames([...fiberPure, ...cablePure]).join(', '),
                        chipLabel: 'Nearby broadband', chipTitle: `FCC (${fiberPct}% fiber cell)`,
                        fccUrl: safeUrl(regional.fccMapUrl)
                    };
                }
                // Trace fiber (<20%) or no fiber: lead with majority Cable or non-wireline tech instead of overpromising fiber.
                const traceNote = fiberPct > 0 ? ` · ${fiberPct}% trace fiber in cell` : '';
                if (hasCable) {
                    return {
                        blockClass: 'cable-only-block', isCableOnly: true, badgeClass: 'badge-cable-only',
                        badgeText: cablePct >= 80 ? 'Cable nearby' : `Cable (${cablePct}% cell)`,
                        badgeTitle: `FCC cell coverage (${nearby.totalLocs} locations${traceNote}); typical speed shown — verify at address`,
                        speedText: fmtSpeed(cableBest),
                        providersText: uniqNames(cablePure).join(', '),
                        chipLabel: 'Nearby broadband', chipTitle: `FCC (${cablePct}% cable cell${traceNote})`,
                        fccUrl: safeUrl(regional.fccMapUrl)
                    };
                }
                const fallbackRows = nonWireline.length ? nonWireline : nearby.providers;
                const fallbackTech = nonWireBest?.technology || (fiberPct > 0 ? `Trace fiber (${fiberPct}% cell)` : 'No wireline reported');
                return {
                    blockClass: 'unverified-block', isCableOnly: false, badgeClass: 'badge-unverified',
                    badgeText: nonWireBest ? `${fallbackTech.split(',')[0].trim()} nearby` : fallbackTech,
                    badgeTitle: `FCC cell coverage (${nearby.totalLocs} locations${traceNote}); typical speed shown — verify at address`,
                    speedText: fmtSpeed(nonWireBest || fiberBest),
                    providersText: uniqNames(fallbackRows).join(', ') || 'Verify at address',
                    chipLabel: 'Nearby broadband', chipTitle: `FCC coverage${traceNote}`,
                    fccUrl: safeUrl(regional.fccMapUrl)
                };
            }

            const displayRows = hasFiber ? [...fiberPure, ...cablePure]
                : hasCable ? cablePure
                : hasMixed ? mixedWireline
                : nearby.providers;
            const best = fastestReport(hasFiber ? fiberPure : hasCable ? cablePure : displayRows);
            const sources = [...new Set(displayRows.map(r => r.source).filter(Boolean))];
            const sourceLabel = sources.length ? sources.join(', ') : 'Neighborhood cell';
            const otherTech = !hasFiber && !hasCable && !hasMixed
                ? (best?.technology || [...new Set(displayRows.map(r => r.technology).filter(Boolean))][0] || '')
                : '';
            const badgeText = hasFiber ? 'Fiber nearby'
                : hasCable ? 'Cable nearby'
                : hasMixed ? 'Mixed wireline'
                : otherTech ? `${otherTech.split(',')[0].trim()} nearby`
                : 'Wireline unverified';
            return {
                blockClass: hasFiber ? 'fiber-ready-block' : hasCable ? 'cable-only-block' : 'unverified-block',
                isCableOnly: !hasFiber && hasCable,
                badgeClass: hasFiber ? 'badge-fiber-ready' : hasCable ? 'badge-cable-only' : 'badge-unverified',
                badgeText,
                badgeTitle: `${sourceLabel} report; service at this address is unverified`,
                speedText: fmtSpeed(best),
                providersText: displayRows.length ? uniqNames(displayRows).join(', ') : 'Verify at address',
                chipLabel: 'Nearby broadband', chipTitle: `${sourceLabel} coverage`,
                fccUrl: safeUrl(regional.fccMapUrl)
            };
        }
        const city = regional.city;
        const fiberPct = city ? Number(city.fiber_100mbps_pct || 0) : 0;
        const coverage = city ? `${fiberPct}% of city homes` : 'Not in FCC city table';
        const hasCityFiber = Boolean(city && fiberPct > 0);
        return {
            blockClass: hasCityFiber ? 'fiber-ready-block' : 'unverified-block',
            isCableOnly: !hasCityFiber,
            badgeClass: hasCityFiber ? 'badge-fiber-ready' : 'badge-unverified',
            badgeText: city ? (hasCityFiber ? 'City fiber coverage' : 'No city fiber reported') : 'City data unavailable',
            badgeTitle: 'FCC city-level residential coverage at 100 Mbps or faster; not address verification',
            speedText: coverage,
            providersText: 'Address service unverified',
            chipLabel: city ? (hasCityFiber ? 'City fiber coverage' : 'No city fiber reported') : 'Coverage unavailable',
            chipTitle: coverage,
            fccUrl: safeUrl(regional.fccMapUrl)
        };
    }

    // -------------------------------------------------------------------------
    // Property Detail Workstation Drawer
    // -------------------------------------------------------------------------
    function renderCardBroadbandHtml(prop) {
        const summary = getCardBroadbandSummary(prop);
        const blockClass = summary.blockClass || (summary.isCableOnly ? 'cable-only-block' : 'fiber-ready-block');
        return `<div class="card-broadband-block ${blockClass}">
            <div class="bb-card-top-row">
                <span class="bb-type-pill ${summary.badgeClass}" title="${escapeHtml(summary.badgeTitle)}">${escapeHtml(summary.badgeText)}</span>
                <span class="bb-speed-tag mono" title="${escapeHtml(summary.badgeTitle)}">${escapeHtml(summary.speedText)}</span>
            </div>
            <div class="bb-card-providers-row"><span class="bb-prov-prefix">Service:</span>
                <span class="bb-prov-names" title="${escapeHtml(summary.providersText)}">${escapeHtml(summary.providersText)}</span>
            </div>
        </div>`;
    }

    function renderDrawerBroadband(prop) {
        // Broadband & High-Speed Internet (FCC National Broadband Map & Carrier Verification)
        const bbInfo = getRegionalBroadbandDetails(prop);
        if (drawerFccBroadbandLink) drawerFccBroadbandLink.href = bbInfo.fccMapUrl;
        if (btnDrawerFccHeader) btnDrawerFccHeader.href = bbInfo.fccMapUrl;
        const drawerFccBottom = document.getElementById('drawer-fcc-btn-bottom');
        if (drawerFccBottom) drawerFccBottom.href = bbInfo.fccMapUrl;

        if (drawerBbMainStatus) {
            drawerBbMainStatus.textContent = 'Address availability unverified';
            drawerBbMainStatus.className = 'drawer-bb-status-pill';
        }
        if (drawerFiberCell) drawerFiberCell.classList.remove('cell-unavailable');
        if (drawerCableCell) drawerCableCell.classList.remove('cell-unavailable');
        if (drawerFiberAvail) { drawerFiberAvail.textContent = 'City coverage'; drawerFiberAvail.className = 'tech-avail-badge'; }
        if (drawerCableAvail) { drawerCableAvail.textContent = 'City coverage'; drawerCableAvail.className = 'tech-avail-badge'; }
        const city = bbInfo.city;
        if (drawerBbMainStatus) drawerBbMainStatus.textContent = city ? 'City only · address unverified' : 'Coverage unknown';
        if (drawerFiberDown) drawerFiberDown.textContent = city ? `${city.fiber_100mbps_pct}%` : 'Unknown';
        if (drawerFiberUp) drawerFiberUp.textContent = city ? `${city.fiber_gigabit_pct}%` : 'Unknown';
        if (drawerFiberProviders) drawerFiberProviders.textContent = 'Verify at address';
        if (drawerCableDown) drawerCableDown.textContent = city ? `${city.cable_100mbps_pct}%` : 'Unknown';
        if (drawerCableUp) drawerCableUp.textContent = city ? `${city.cable_gigabit_pct}%` : 'Unknown';

        // Carrier Verification Action Hub
        const btnVerifyFcc = document.getElementById('btn-verify-fcc');
        const btnVerifyStreetview = document.getElementById('btn-verify-streetview');
        const btnCopyAddress = document.getElementById('btn-copy-address');
        const btnCopyAddressLabel = document.getElementById('btn-copy-address-label');

        const cleanAddr = `${prop.address}, ${prop.city}, WA ${prop.zip || ''}`.trim();
        if (btnVerifyFcc) btnVerifyFcc.href = bbInfo.fccMapUrl;

        if (btnVerifyStreetview) {
            if (prop.latitude && prop.longitude) {
                btnVerifyStreetview.href = `https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${prop.latitude},${prop.longitude}`;
            } else {
                btnVerifyStreetview.href = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(cleanAddr)}`;
            }
        }

        if (btnCopyAddress && btnCopyAddressLabel) {
            btnCopyAddress.onclick = (e) => {
                e.preventDefault();
                e.stopPropagation();
                const copy = navigator.clipboard?.writeText
                    ? navigator.clipboard.writeText(cleanAddr)
                    : Promise.reject(new Error('Clipboard unavailable'));
                copy.then(() => {
                    btnCopyAddress.classList.add('copied');
                    btnCopyAddressLabel.textContent = '✓ Copied!';
                    setTimeout(() => {
                        btnCopyAddress.classList.remove('copied');
                        btnCopyAddressLabel.textContent = 'Copy Address';
                    }, 2000);
                }).catch(() => {
                    showToast('Address: ' + cleanAddr, 'info');
                });
            };
        }
        if (drawerCableProviders) drawerCableProviders.textContent = 'Verify at address';

        const nearby = Internet.nearby(prop);
        const notice = document.getElementById('drawer-broadband-notice');
        const fiberLabels = drawerFiberCell?.querySelectorAll('.speed-lbl');
        const cableLabels = drawerCableCell?.querySelectorAll('.speed-lbl');
        if (nearby) {
            const hasNonFiberSource = nearby.providers.some(r => r.source && r.source !== 'FCC fiber');
            const byCoverage = (a, b) => (b.servedLocs ?? -1) - (a.servedLocs ?? -1) || (b.download_mbps || 0) - (a.download_mbps || 0);
            const setNearby = (providers, avail, down, up, names, labels, { missingText = 'Not reported', cellPct = null } = {}) => {
                const ordered = [...providers].sort(byCoverage);
                const topPct = cellPct != null ? cellPct
                    : ordered.length && ordered[0].servedPct != null ? Math.max(...ordered.map(r => r.servedPct ?? 0))
                    : null;
                if (avail) {
                    if (!ordered.length) {
                        avail.textContent = missingText;
                        avail.className = `tech-avail-badge ${missingText === 'Not reported' ? 'avail-no' : ''}`.trim();
                    } else if (topPct != null) {
                        avail.textContent = topPct >= 80 ? `${topPct}% of cell`
                            : topPct >= 20 ? `${topPct}% of cell · Verify`
                            : `${topPct}% of cell · Unlikely`;
                        avail.className = `tech-avail-badge ${topPct >= 80 ? 'avail-yes' : topPct >= 20 ? 'avail-partial' : 'avail-no'}`;
                    } else {
                        avail.textContent = 'Reported nearby';
                        avail.className = 'tech-avail-badge avail-yes';
                    }
                }
                const eligible = ordered.filter(r => !r.technology.includes(',') && (r.download_mbps || 0) > 0);
                const rep = eligible.length ? eligible[0] : fastestReport(ordered);
                if (down) down.textContent = rep ? rep.download_mbps.toLocaleString() + ' Mbps' : 'Unknown';
                if (up) up.textContent = rep?.upload_mbps ? rep.upload_mbps.toLocaleString() + ' Mbps' : 'Unknown';
                if (names) names.textContent = ordered.length
                    ? [...new Set(ordered.map(p => p.name))].join(', ')
                    : (missingText === 'Not reported' ? 'None reported in cell' : 'Fiber-only dataset (no cable data)');
                if (labels?.length >= 2) {
                    labels[0].textContent = nearby.totalLocs > 0 ? 'Typical down:' : 'Top reported down:';
                    labels[1].textContent = nearby.totalLocs > 0 ? 'Typical upload:' : 'Paired upload:';
                }
            };
            const cableRows = nearbyProviders(nearby, 'cable');
            setNearby(nearbyProviders(nearby, 'fiber'), drawerFiberAvail, drawerFiberDown, drawerFiberUp, drawerFiberProviders, fiberLabels, {
                cellPct: nearby.anyFiberPct ?? null
            });
            if (hasNonFiberSource || cableRows.length) {
                setNearby(cableRows, drawerCableAvail, drawerCableDown, drawerCableUp, drawerCableProviders, cableLabels);
            } else {
                setNearby([], drawerCableAvail, drawerCableDown, drawerCableUp, drawerCableProviders, cableLabels, { missingText: 'Not in cell data' });
            }
            const sourceDates = [...new Set(nearby.providers.map(r => r.source && r.day ? `${r.source} ${r.day}` : r.source).filter(Boolean))];
            if (drawerBbMainStatus) drawerBbMainStatus.textContent = 'Nearby coverage · address unverified';
            if (notice) {
                notice.textContent = nearby.totalLocs > 0
                    ? `Neighborhood cell (~182 acres, ${nearby.totalLocs} FCC locations${sourceDates.length ? ` · ${sourceDates.join(' · ')}` : ''}) — speeds show the most common advertised tier per provider, not address-level confirmation. Confirm exact availability and installation costs with the provider.`
                    : 'Providers report service somewhere in this neighborhood' +
                      (sourceDates.length ? ` (${sourceDates.join(' · ')})` : '') +
                      ', not necessarily at this address. Speeds are advertised pairs from one report. ' +
                      (nearby.location_method ? 'ISPMap matched this address without verified coordinates.' : 'Confirm availability and installation costs with the provider.');
            }
        } else {
            for (const labels of [fiberLabels, cableLabels]) {
                if (labels?.length >= 2) { labels[0].textContent = '100 Mbps+ coverage:'; labels[1].textContent = 'Gigabit coverage:'; }
            }
            if (notice) notice.textContent = 'FCC city data · December 2025. A city percentage cannot confirm service at a specific address.';
        }
        Internet.render(prop);
    }

    function preloadAdjacentPhoto(photos, currentIndex, width = 0) {
        if (!Array.isArray(photos) || photos.length <= 1 || typeof Image !== 'function') return;
        const plan = photos.length === 2
            ? [[1, 'auto', true]]
            : photos.length === 3
                ? [[1, 'auto', true], [-1, 'low', true]]
                : [[1, 'auto', true], [-1, 'low', true], [2, 'low', false]];
        for (const [offset, priority, decode] of plan) {
            const targetIdx = (currentIndex + offset + photos.length) % photos.length;
            const rawUrl = photos[targetIdx];
            if (rawUrl) cachePreloadedPhoto(safePhotoSrc(rawUrl, width), { priority, decode });
        }
    }

    async function showListingHistory(p) {
        const events = document.getElementById('recent-events');
        const facts = document.getElementById('more-facts');
        document.getElementById('listing-evidence').open = false;
        const observed = p.last_observed || p.snapshot_date;
        events.textContent = observed ? 'Last observed ' + observed : 'Observation date unknown';
        facts.replaceChildren();
        for (const [key, value] of Object.entries(p.features || {})) {
            const line = document.createElement('p');
            line.textContent = key.replaceAll('_',' ') + ' · ' + value;
            facts.append(line);
        }
        // Quote context, including negations. Mentions never populate numeric facts.
        const mentions = (p.description || '').split(/(?<=[.!?])\s+/).filter(line =>
            /\b(garage|carport|heating|cooling|heat pump|furnace|air conditioning|septic|well water|private well|basement|workshop|shop)\b/i.test(line));
        if (mentions.length) {
            const text = document.createElement('p');
            text.textContent = 'From the listing · ' + mentions.join(' … ');
            facts.append(text);
        }
        if (location.protocol === 'file:') return;
        eventHistory ||= fetchJson('data/listing_events.json' + dataVersionQuery).catch(()=>({}));
        const history = (await eventHistory)[p.id] || [];
        if (selectedPropId !== p.id) return;
        for (const [day,kind,price] of history.slice(-10).reverse()) {
            const row = document.createElement('div');
            row.textContent = day + ' · ' + kind + (price ? ' · $' + price.toLocaleString() : '');
            events.append(row);
        }
    }

    function openPropertyDrawer(propId) {
        const prop = getPropertyById(propId);
        if (!prop) return;

        selectedPropId = propId;
        homeStage.value = prop._stage;
        drawerHideHome.textContent = prop._hidden ? 'Restore home' : 'Hide home';

        recordRecentlyViewed(propId);

        // Header
        if (drawerAddress) {
            drawerAddress.textContent = prop.address;
            drawerAddress.title = prop.address;
        }
        if (drawerCityZip) drawerCityZip.textContent = `${prop.city}, WA ${prop.zip || ''}`;
        updateDrawerFavorite(prop);

        Internet.open(prop);
        renderDrawerBroadband(prop);
        showListingHistory(prop);

        // Gallery Stage
        const photoIdx = activePhotoIndices[prop.id] || 0;
        const totalPhotos = prop.photos.length || 1;
        applySafeImgSrc(drawerActiveImg, prop.photos[photoIdx]);
        drawerImgCur.textContent = photoIdx + 1;
        drawerImgTot.textContent = totalPhotos;
        preloadAdjacentPhoto(prop.photos, photoIdx);

        const thumbFrag = document.createDocumentFragment();
        prop.photos.forEach((src, idx) => {
            const thumb = document.createElement('img');
            thumb.src = safePhotoSrc(src, 160);
            thumb.dataset.photoFallback = '1';
            thumb.loading = 'lazy';
            thumb.decoding = 'async';
            thumb.width = 100;
            thumb.height = 64;
            thumb.tabIndex = 0;
            thumb.setAttribute('role', 'button');
            thumb.dataset.idx = String(idx);
            thumb.className = `drawer-thumb ${idx === photoIdx ? 'active' : ''}`;
            thumb.setAttribute('aria-pressed', String(idx === photoIdx));
            thumb.alt = `Photo ${idx + 1}`;
            thumbFrag.appendChild(thumb);
        });
        drawerThumbnailsStrip.replaceChildren(thumbFrag);
        if (photoIdx > 0) {
            drawerThumbnailsStrip.children[photoIdx]?.scrollIntoView?.({ behavior: 'auto', inline: 'center', block: 'nearest' });
        }

        // Price & Monthly Estimation
        const comparisonDates = prop.last_observed && prop.last_observed !== prop.snapshot_date
            ? '' : ' · ' + document.getElementById('change-dates').textContent;
        document.getElementById('drawer-change').textContent = prop._changeLabel
            ? prop._changeLabel + comparisonDates : '';
        drawerPrice.textContent = `$${prop.price.toLocaleString()}`;
        document.getElementById('drawer-observed').textContent = observationLabel(prop)
            .replace('Verify listing', 'Verify price and availability on Realtor.com');
        const estMonthly = calculateEstimatedMonthly(prop.price, prop.hoa);
        const hoaKnown = hasListingMetric(prop, 'hoa');
        drawerEstMonthly.textContent = `~$${estMonthly.total.toLocaleString()}/mo${hoaKnown ? '' : '*'} est.`;

        // Value Signals
        drawerSignalsList.innerHTML = '';
        const signals = calculateValueSignals(prop);
        signals.forEach(s => {
            const span = document.createElement('span');
            span.className = `chip chip-signal-${s.type}`;
            span.textContent = s.label;
            drawerSignalsList.appendChild(span);
        });

        // Executive Deal & Comprehensive Valuation Card
        const dealEval = computeExecutiveDealEvaluation(prop);
        if (drawerDealEvalCard && dealEval) {
            if (drawerDealGradeText) drawerDealGradeText.textContent = dealEval.gradeLabel.toUpperCase();
            if (drawerDealScoreBadge) drawerDealScoreBadge.textContent = `Deal Score: ${dealEval.dealScore}/100`;
            if (drawerDealSummaryBox) drawerDealSummaryBox.textContent = dealEval.narrative;
            if (drawerDealMetricsGrid) {
                const lotKnown = hasListingMetric(prop, 'lot_sqft');
                const lotLabel = lotKnown ? `${dealEval.acres.toFixed(2)} Ac (${dealEval.factors.lot.score}/100)` : 'Unknown';
                const hoaGood = hoaKnown && prop.hoa <= 35;
                drawerDealMetricsGrid.innerHTML = `
                    <div class="deal-metric-cell">
                        <span class="dmc-label">$/SqFt Delta</span>
                        <strong class="dmc-val ${dealEval.ppsqftPct > 0 ? 'good' : ''} mono">${benchmarkLabel(dealEval)}</strong>
                    </div>
                    <div class="deal-metric-cell">
                        <span class="dmc-label">Gap at City Median $/SqFt</span>
                        <strong class="dmc-val ${dealEval.estDollarSavings > 0 ? 'good' : ''} mono">${!dealEval.hasBenchmark ? 'Benchmark unavailable' : dealEval.estDollarSavings === 0 ? 'At benchmark' : (dealEval.estDollarSavings > 0 ? '+' : '−') + '$' + Math.abs(dealEval.estDollarSavings).toLocaleString()}</strong>
                    </div>
                    <div class="deal-metric-cell">
                        <span class="dmc-label">Lot &amp; Acreage</span>
                        <strong class="dmc-val ${lotKnown && dealEval.factors.lot.score >= 70 ? 'good' : ''} mono">${lotLabel}</strong>
                    </div>
                    <div class="deal-metric-cell">
                        <span class="dmc-label">Carrying Dues</span>
                        <strong class="dmc-val ${hoaGood ? 'good' : ''} mono">${listingHoa(prop)}</strong>
                    </div>
                `;
            }
        }

        updateDrawerScore(prop);

        // Specs Grid
        dSpecBeds.textContent = listingMetric(prop, 'beds');
        dSpecBaths.textContent = listingMetric(prop, 'baths');
        dSpecSqft.textContent = listingMetric(prop, 'sqft', ' sqft');
        dSpecPpsqft.textContent = listingPpsqft(prop);
        dSpecLot.textContent = hasListingMetric(prop, 'lot_sqft') ? `${prop.lot_sqft.toLocaleString()} sqft (${(prop.lot_sqft/43560).toFixed(2)} ac)` : 'Unknown';
        dSpecGarage.textContent = listingMetric(prop, 'garage', ' Car');
        dSpecYear.textContent = listingMetric(prop, 'year_built');
        dSpecHoa.textContent = listingHoa(prop);

        // Description
        drawerDescription.textContent = prop.description || "Washington residential listing.";

        // Personal Rating & Notes
        updateDrawerStarPicker(prop.rating || 0);
        drawerNotesTextarea.value = prop.user_notes || '';
        drawerNoteStatus.textContent = prop.user_notes ? "Notes loaded" : "No notes yet";

        // Mortgage Breakdown
        updateDrawerMortgageBreakdown(prop);

        // Similar Homes
        renderSimilarHomesInDrawer(prop);

        // External Link
        drawerExternalLink.href = safeUrl(prop.url);

        // Reveal Drawer
        // Keep one same-URL entry for the full-screen mobile drawer. Safari's
        // edge gesture and Android Back then return to the untouched results.
        if (history.state?.whsListing || window.innerWidth <= 768) {
            const state = { ...history.state, whsListing: propId };
            if (history.state?.whsListing) history.replaceState(state, '');
            else history.pushState(state, '');
        }
        propertyDetailDrawer.classList.remove('hidden');
        propertyDetailDrawer.querySelector('.drawer-body').scrollTop = 0;
        propertyDetailDrawer.setAttribute('aria-hidden', 'false');
    }

    function setHomeHidden(prop, hidden) {
        prop._hidden = hidden;
        renderRecentHomes();
        persistUserData(prop.id, { hidden });
        if (selectedPropId === prop.id) closePropertyDrawer();
        applyFilters(false);
        if (hidden) {
            showToast(`Hidden on this device: ${prop.address}`, 'info', () => setHomeHidden(prop, false));
        } else {
            showToast(`Restored ${prop.address}`);
        }
    }

    async function shareHome() {
        const home = getPropertyById(selectedPropId);
        if (!home) return;
        // Only public listing data belongs in a share. Never include the search hash.
        const link = new URL(location.pathname, location.origin === 'null' ? location.href : location.origin);
        link.searchParams.set('home', home.id);
        const url = location.protocol === 'file:' ? safeUrl(home.url) : link.href;
        const title = `${home.address}, ${home.city}, WA`;
        if (navigator.share) {
            try {
                await navigator.share({ title, url });
                return;
            } catch (error) {
                if (error.name === 'AbortError') return;
            }
        }
        try {
            await navigator.clipboard.writeText(url);
            showToast('Listing link copied.');
        } catch (_) {
            window.prompt('Copy this listing link', url);
        }
    }

    function closePropertyDrawer() {
        if (!selectedPropId) return;
        propertyDetailDrawer.classList.add('hidden');
        propertyDetailDrawer.setAttribute('aria-hidden', 'true');
        selectedPropId = null;
        if (history.state?.whsListing) history.back();
    }

    function setupDrawerGestures(stepPhoto) {
        // Choose one gesture at touchdown. Leave the scrollable body, thumbnail
        // strip, inputs and multi-touch gestures to the browser.
        const panel = propertyDetailDrawer.querySelector('.drawer-panel');
        const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
        let start, mode;
        function cancel() {
            start = null;
            panel.style.removeProperty('translate');
        }
        propertyDetailDrawer.addEventListener('touchstart', event => {
            cancel();
            if (window.innerWidth > 768 || event.touches.length !== 1 ||
                event.target.closest('input, textarea, select, .drawer-thumbnails-strip, .drawer-jumps')) return;
            const point = event.touches[0];
            if (point.clientX <= 40) mode = 'back';
            else if (event.target === drawerActiveImg) mode = 'photo';
            else if (event.target.closest('button, a, .similar-homes-list, [contenteditable]')) return;
            else if (event.target.closest('.drawer-header')) mode = 'header';
            else if (event.target.closest('.drawer-body')) mode = 'home';
            else return;
            start = point;
        }, { passive: true });
        propertyDetailDrawer.addEventListener('touchmove', event => {
            if (!start) return;
            if (event.touches.length !== 1) return cancel();
            const dx = event.touches[0].clientX - start.clientX;
            const dy = event.touches[0].clientY - start.clientY;
            if (mode === 'header') {
                if (Math.max(Math.abs(dx), Math.abs(dy)) < 10) return;
                mode = Math.abs(dx) > Math.abs(dy) ? 'home' : 'down';
            }
            const along = mode === 'down' ? dy : mode === 'back' ? dx : Math.abs(dx);
            const across = Math.abs(mode === 'down' ? dx : dy);
            if (along < -10 || (across > 10 && across > along)) return cancel();
            if (along <= 8 || along < across * 1.5) return;
            if (event.cancelable) event.preventDefault();
            if (mode === 'down' && !reducedMotion.matches) panel.style.translate = `0 ${Math.min(dy, 160)}px`;
        }, { passive: false });
        propertyDetailDrawer.addEventListener('touchcancel', cancel);
        propertyDetailDrawer.addEventListener('touchend', event => {
            if (!start) return;
            const dx = event.changedTouches[0].clientX - start.clientX;
            const dy = event.changedTouches[0].clientY - start.clientY;
            cancel();
            if (event.touches.length || mode === 'header') return;
            if (mode === 'down') {
                if (dy < 80 || dy < Math.abs(dx) * 1.5) return;
            } else if (Math.abs(dx) < Math.abs(dy) * 1.5 ||
                (mode === 'back' ? dx < 72 : Math.abs(dx) < (mode === 'photo' ? 42 : 72))) return;
            if (event.cancelable) event.preventDefault();
            if (mode === 'photo') stepPhoto(dx < 0 ? 1 : -1);
            else if (mode === 'home') stepDrawerProperty(dx < 0 ? 1 : -1);
            else closePropertyDrawer();
        }, { passive: false });
    }

    function stepDrawerProperty(direction) {
        const homes = activeView === 'deals' ? currentDeals :
            activeView === 'odd' ? currentOddFinds.map(item => item.property) : filteredProperties;
        if (!homes.length) return;
        const selectedIndex = homes.findIndex(property => property.id === selectedPropId);
        const index = selectedIndex >= 0 ? selectedIndex : direction > 0 ? -1 : 0;
        const nextProp = homes[(index + direction + homes.length) % homes.length];
        if (nextProp) {
            openPropertyDrawer(nextProp.id);
            highlightCard(nextProp.id);
            const nextPos = homes.findIndex(property => property.id === nextProp.id);
            for (const offset of [1, -1]) {
                const neighbor = homes[(nextPos + offset + homes.length) % homes.length];
                const preview = neighbor?.photos?.[activePhotoIndices[neighbor.id] || 0] || neighbor?.photos?.[0];
                if (preview && typeof cachePreloadedPhoto === 'function') {
                    cachePreloadedPhoto(safePhotoSrc(preview), { priority: 'low', decode: true });
                }
            }
        }
    }

    function updateDrawerScore(prop) {
        const score = computeSmartScore(prop);
        drawerScoreVal.textContent = score.total;
        const factors = Object.values(score.factors);
        const totalWeight = factors.reduce((sum, factor) => sum + factor.weight, 0);
        drawerScoreBars.innerHTML = factors.map(f => `
            <div class="score-factor-row">
                <span>${f.label} <small class="mono">(${Math.round(f.weight * 1000 / totalWeight) / 10}%)</small></span>
                <span class="score-factor-bar" aria-hidden="true"><span style="width:${f.score}%"></span></span>
                <strong class="mono">${f.score}/100</strong>
            </div>`).join('');
    }

    function updateDrawerStarPicker(currentRating) {
        const stars = drawerStarPicker.querySelectorAll('.star-pick');
        stars.forEach(s => {
            const val = parseInt(s.getAttribute('data-val'), 10);
            s.classList.toggle('active', val <= currentRating);
            s.setAttribute('aria-pressed', String(val === currentRating));
        });

        const labels = ["Not rated", "1 Star - Basic Match", "2 Stars - Fair Option", "3 Stars - Good Contender", "4 Stars - High Priority", "5 Stars - Top Pick"];
        drawerRatingText.textContent = labels[currentRating] || "Not rated";
    }

    function renderMortgageSegments(segments, total) {
        if (!segments || !(total > 0)) return '';
        return segments.map(seg =>
            `<div class="${seg.className}" style="width: ${(seg.amount / total) * 100}%;" title="${seg.title}"></div>`
        ).join('\n                ');
    }

    function updateDrawerMortgageBreakdown(prop) {
        const est = calculateEstimatedMonthly(prop.price, prop.hoa);
        const hoaKnown = hasListingMetric(prop, 'hoa');
        if (dMortgageTotal) dMortgageTotal.innerHTML = `$${est.total.toLocaleString()}<span class="per-mo">/mo${hoaKnown ? '' : '*'}</span>`;
        if (dValPi) dValPi.textContent = `$${est.pi.toLocaleString()}/mo`;
        if (dValTax) dValTax.textContent = `$${est.tax.toLocaleString()}/mo`;
        if (dValIns) dValIns.textContent = `$${est.ins.toLocaleString()}/mo`;
        if (dValHoa) dValHoa.textContent = hoaKnown ? `$${est.hoa.toLocaleString()}/mo` : 'Unknown ($0 assumed)';

        if (dMortgageBar) {
            dMortgageBar.innerHTML = est.total > 0 ? renderMortgageSegments([
                { amount: est.pi, className: 'd-seg d-seg-pi', title: `P&I: $${est.pi}` },
                { amount: est.tax, className: 'd-seg d-seg-tax', title: `Tax: $${est.tax}` },
                { amount: est.ins, className: 'd-seg d-seg-ins', title: `Insurance: $${est.ins}` },
                { amount: est.hoa, className: 'd-seg d-seg-hoa', title: `HOA: $${est.hoa}` }
            ], est.total) : '';
        }
    }

    function renderSimilarHomesInDrawer(targetProp) {
        drawerSimilarHomes.innerHTML = '';
        const similar = findSimilarHomes(targetProp, 4);

        if (!similar.length) {
            drawerSimilarHomes.innerHTML = '<p style="font-size: 11.5px; color: var(--text-muted);">No similar homes found.</p>';
            return;
        }

        similar.forEach(p => {
            const item = document.createElement('div');
            item.className = 'similar-home-item';
            item.tabIndex = 0;
            item.setAttribute('role', 'button');
            const safeAddr = escapeHtml(p.address);
            const safeCity = escapeHtml(p.city);
            const safePhoto = safePhotoSrc(p.photos?.[0] || '', 400);
            item.innerHTML = `
                <img src="${safePhoto}" alt="${safeAddr}" class="sim-thumb" loading="lazy" data-photo-fallback="1">
                <div class="sim-info">
                    <span class="sim-price mono">$${p.price.toLocaleString()} • ${safeCity}</span>
                    <strong class="sim-address">${safeAddr}</strong>
                    <span style="font-size: 10.5px; color: var(--text-secondary);">${listingMetric(p, 'beds')}b / ${listingMetric(p, 'baths')}ba • ${listingMetric(p, 'sqft', ' sqft')}</span>
                </div>
            `;
            const open = () => { openPropertyDrawer(p.id); highlightCard(p.id); };
            item.addEventListener('click', open);
            item.addEventListener('keydown', e => {
                if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
            });
            drawerSimilarHomes.appendChild(item);
        });
    }

    // -------------------------------------------------------------------------
    // Persistence Actions (Notes, Ratings, Favorites)
    // -------------------------------------------------------------------------
    function updateDrawerFavorite(prop) {
        if (!btnDrawerFavorite) return;
        btnDrawerFavorite.classList.toggle('favorited', !!prop.favorite);
        btnDrawerFavorite.setAttribute('aria-pressed', String(!!prop.favorite));
        btnDrawerFavorite.querySelector('svg')?.setAttribute('fill', prop.favorite ? 'currentColor' : 'none');
    }

    async function toggleFavorite(propId) {
        const prop = getPropertyById(propId);
        if (!prop) return;

        prop.favorite = !prop.favorite;
        persistUserData(propId, { favorite: prop.favorite });

        try {
            queueUserUpdate(propId, { favorite: prop.favorite });

            showToast(prop.favorite ? `Saved "${prop.address}" to Shortlist` : `Removed "${prop.address}" from Shortlist`);
            applyFilters(false);

            if (selectedPropId === propId) updateDrawerFavorite(prop);
        } catch (e) {
            console.error("Favorite toggle error:", e);
        }
    }

    async function updatePropertyRating(propId, rating) {
        const prop = getPropertyById(propId);
        if (!prop) return;

        if (prop.rating === rating) rating = 0;
        prop.rating = rating;
        persistUserData(propId, { rating: rating });

        try {
            queueUserUpdate(propId, { rating });

            showToast(rating ? `Rated ${rating} ★ for ${prop.address}` : `Rating cleared for ${prop.address}`);
            applyFilters(false);

            if (selectedPropId === propId) {
                updateDrawerStarPicker(rating);
                updateDrawerScore(prop);
            }
        } catch (e) {
            console.error("Rating update error:", e);
        }
    }

    function saveDrawerNotesDebounced() {
        if (!selectedPropId) return;
        const prop = getPropertyById(selectedPropId);
        if (!prop) return;

        const val = drawerNotesTextarea.value;
        prop.user_notes = val;
        const saved = persistUserData(prop.id, { user_notes: val });
        prop._searchCorpus = `${prop.address || ''} ${prop.city || ''} ${prop.zip || ''} ${prop.description || ''} ${val}`.toLowerCase();
        drawerNoteStatus.textContent = saved === false ? 'Session only: export before closing' : API_WRITES_ENABLED ? 'Saved locally; syncing…' : 'Saved locally';
        clearTimeout(noteSaveTimers.get(prop.id));
        noteSaveTimers.set(prop.id, setTimeout(async () => {
            noteSaveTimers.delete(prop.id);
            const synced = await queueUserUpdate(prop.id, { user_notes: val });
            if (selectedPropId === prop.id && prop.user_notes === val) {
                drawerNoteStatus.textContent = synced ? 'Saved to server' : saved === false ? 'Session only: export before closing' : 'Saved locally';
            }
            // Refresh note indicators and searches without moving the results scroll.
            applyFilters(false);
        }, 300));
    }

    // -------------------------------------------------------------------------
    // Comparison Matrix
    // -------------------------------------------------------------------------
    function updateCompareDock() {
        syncComparisonControls();
        try { localStorage.setItem(STORAGE_COMPARE_KEY, JSON.stringify([...comparisonSet])); } catch (_) {}
        const count = comparisonSet.size;
        compareCountBadge.textContent = `${count} / 4`;
        compareDock.classList.toggle('hidden', count === 0);
        btnOpenComparisonMatrix.disabled = count < 2;

        compareThumbnailsRow.innerHTML = '';
        const propArray = Array.from(comparisonSet).map(id => getPropertyById(id)).filter(Boolean);

        for (let i = 0; i < 4; i++) {
            const slot = document.createElement('div');
            slot.className = 'dock-thumb-slot';
            if (i < propArray.length) {
                const p = propArray[i];
                const safeAddr = escapeHtml(p.address);
                const safePhoto = safePhotoSrc(p.photos?.[0] || '', 600);
                slot.classList.add('filled');
                slot.innerHTML = `
                    <img src="${safePhoto}" alt="${safeAddr}" class="dock-thumb-img" title="${safeAddr} ($${p.price.toLocaleString()})" decoding="async" data-photo-fallback="1">
                    <button class="dock-thumb-remove" data-id="${escapeHtml(p.id)}" title="Remove" aria-label="Remove">✕</button>
                `;
            } else {
                slot.innerHTML = `<span style="color: var(--text-muted); font-size: 10px;">+ Slot</span>`;
            }
            compareThumbnailsRow.appendChild(slot);
        }

        compareThumbnailsRow.querySelectorAll('.dock-thumb-remove').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const id = btn.getAttribute('data-id');
                toggleComparison(id, false);
            });
        });
    }

    function openComparisonMatrix() {
        const props = Array.from(comparisonSet).map(id => getPropertyById(id)).filter(Boolean);
        if (props.length < 2) return;

        const minPrice = Math.min(...props.map(p => p.price));
        const knownPpsqftValues = props.filter(p => hasListingMetric(p, 'sqft') && p.sqft > 0).map(p => Math.round(p.price / p.sqft));
        const minPpsqft = knownPpsqftValues.length ? Math.min(...knownPpsqftValues) : -1;
        const knownSqftValues = props.filter(p => hasListingMetric(p, 'sqft') && p.sqft > 0).map(p => p.sqft);
        const maxSqft = knownSqftValues.length ? Math.max(...knownSqftValues) : -1;
        const knownLotValues = props.filter(p => hasListingMetric(p, 'lot_sqft')).map(p => p.lot_sqft);
        const maxLot = knownLotValues.length ? Math.max(...knownLotValues) : -1;
        const knownYearValues = props.filter(p => hasListingMetric(p, 'year_built')).map(p => p.year_built);
        const maxYear = knownYearValues.length ? Math.max(...knownYearValues) : -1;
        const knownHoaValues = props.filter(p => hasListingMetric(p, 'hoa')).map(p => p.hoa);
        const minHoa = knownHoaValues.length ? Math.min(...knownHoaValues) : -1;
        const maxRating = Math.max(...props.map(p => p.rating || 0));

        let tableHtml = `
            <table class="comparison-table">
                <caption class="comparison-assumptions">Payment assumptions: ${mortgageAssumptions.downPct}% down, ${mortgageAssumptions.rate}% interest, ${mortgageAssumptions.termYears} years. Tax and insurance are assumed. *Unknown HOA uses $0. PMI, maintenance, utilities, and closing costs are excluded.</caption>
                <thead>
                    <tr>
                        <th scope="col">Property</th>
                        ${props.map(p => {
                            const safeAddr = escapeHtml(p.address);
                            const safeCity = escapeHtml(p.city);
                            const safeZip = escapeHtml(p.zip || '');
                            const cleanPhoto = safeUrl(thumbUrl(p.photos?.[0] || '', 600));
                            const safePhoto = cleanPhoto !== '#' ? cleanPhoto : PHOTO_PLACEHOLDER;
                            return `
                            <th scope="col">
                                <img src="${safePhoto}" class="comp-img-header" alt="${safeAddr}" decoding="async" data-photo-fallback="1">
                                <div class="comp-price">$${p.price.toLocaleString()}</div>
                                <strong>${safeAddr}</strong><br>
                                <span style="font-size: 11px; color: var(--text-secondary);">${safeCity}, WA ${safeZip}</span>
                            </th>
                        `}).join('')}
                    </tr>
                </thead>
                <tbody>
                    <tr>
                        <th>Price</th>
                        ${props.map(p => `<td class="${p.price === minPrice ? 'best-metric-cell' : ''}">$${p.price.toLocaleString()} ${p.price === minPrice ? '★ (Lowest)' : ''}</td>`).join('')}
                    </tr>
                    <tr>
                        <th>Monthly Est. Cost</th>
                        ${props.map(p => {
                            const hoaKnown = hasListingMetric(p, 'hoa');
                            return `<td><strong style="color: var(--accent-emerald);">~$${calculateEstimatedMonthly(p.price, p.hoa).total.toLocaleString()}/mo${hoaKnown ? '' : '*'}</strong></td>`;
                        }).join('')}
                    </tr>
                    <tr>
                        <th>Price / SqFt</th>
                        ${props.map(p => {
                            const knownSqft = hasListingMetric(p, 'sqft') && p.sqft > 0;
                            const ppsqft = knownSqft ? Math.round(p.price / p.sqft) : -1;
                            const isBest = knownSqft && ppsqft === minPpsqft;
                            return `<td class="${isBest ? 'best-metric-cell' : ''}">${knownSqft ? `$${ppsqft}/sqft` : 'Unknown'}${isBest ? ' ★ (Lowest)' : ''}</td>`;
                        }).join('')}
                    </tr>
                    <tr>
                        <th>Bedrooms / Baths</th>
                        ${props.map(p => `<td>${listingMetric(p, 'beds')} Beds • ${listingMetric(p, 'baths')} Baths</td>`).join('')}
                    </tr>
                    <tr>
                        <th>Living Area</th>
                        ${props.map(p => {
                            const isBest = hasListingMetric(p, 'sqft') && p.sqft > 0 && p.sqft === maxSqft;
                            return `<td class="${isBest ? 'best-metric-cell' : ''}">${listingMetric(p, 'sqft', ' sqft')}${isBest ? ' ★ (Largest)' : ''}</td>`;
                        }).join('')}
                    </tr>
                    <tr>
                        <th>Lot Size</th>
                        ${props.map(p => `<td class="${hasListingMetric(p, 'lot_sqft') && p.lot_sqft === maxLot ? 'best-metric-cell' : ''}">${hasListingMetric(p, 'lot_sqft') ? `${p.lot_sqft.toLocaleString()} sqft (${(p.lot_sqft / 43560).toFixed(2)} ac)` : 'Unknown'}</td>`).join('')}
                    </tr>
                    <tr>
                        <th>Garage Spaces</th>
                        ${props.map(p => `<td>${listingMetric(p, 'garage', ' Car')}</td>`).join('')}
                    </tr>
                    <tr>
                        <th>HOA Monthly</th>
                        ${props.map(p => `<td class="${hasListingMetric(p, 'hoa') && p.hoa === minHoa ? 'best-metric-cell' : ''}">${listingHoa(p)}</td>`).join('')}
                    </tr>
                    <tr>
                        <th>Year Built</th>
                        ${props.map(p => `<td class="${hasListingMetric(p, 'year_built') && p.year_built === maxYear ? 'best-metric-cell' : ''}">${listingMetric(p, 'year_built')}</td>`).join('')}
                    </tr>
                    <tr>
                        <th>Personal Rating</th>
                        ${props.map(p => `<td class="${(p.rating || 0) === maxRating && maxRating > 0 ? 'best-metric-cell' : ''}"><span style="color: var(--accent-amber);">${'★'.repeat(p.rating || 0)}${'☆'.repeat(5 - (p.rating || 0))}</span></td>`).join('')}
                    </tr>
                    <tr>
                        <th>Private Notes</th>
                        ${props.map(p => `<td><em style="color: var(--text-secondary); font-size: 11.5px;">${escapeHtml(p.user_notes || 'No notes added')}</em></td>`).join('')}
                    </tr>
                    <tr>
                        <th>Internet &amp; Speeds</th>
                        ${props.map(p => {
                            const bbSummary = getCardBroadbandSummary(p);
                            return `<td>
                                <strong style="color: ${bbSummary.isCableOnly ? 'var(--warning-ink)' : 'var(--info-ink)'}; font-size: 11.5px;">${escapeHtml(bbSummary.badgeText)}</strong><br>
                                <span style="font-size: 10.5px; font-weight: 700; color: var(--text-primary);" class="mono">${escapeHtml(bbSummary.speedText)}</span><br>
                                <span style="font-size: 10.5px; color: var(--text-secondary);">${escapeHtml(bbSummary.providersText)}</span><br>
                                <a href="${safeUrl(bbSummary.fccUrl)}" target="_blank" rel="noopener noreferrer" style="font-size: 10.5px; color: var(--brand-primary); font-weight: 700; text-decoration: underline;">
                                    FCC Map ↗
                                </a>
                            </td>`;
                        }).join('')}
                    </tr>
                    <tr>
                        <th>Action</th>
                        ${props.map(p => `
                            <td>
                                <button type="button" class="btn btn-secondary btn-sm matrix-view-home-btn" data-id="${escapeHtml(p.id)}">
                                    View home
                                </button>
                            </td>
                        `).join('')}
                    </tr>
                </tbody>
            </table>
        `;

        comparisonTableWrapper.innerHTML = tableHtml;
        comparisonTableWrapper.querySelectorAll('.matrix-view-home-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                comparisonModal?.classList.add('hidden');
                openPropertyDrawer(btn.dataset.id);
            });
        });
        // Compare the displayed values. Always retain property actions and source links.
        for (const row of comparisonTableWrapper.querySelectorAll('tbody tr')) {
            if (row.querySelector('button, a')) continue;
            const values = Array.from(row.querySelectorAll('td'), cell => cell.textContent.trim());
            row.classList.toggle('shared-fact', new Set(values).size === 1);
        }
        comparisonModal.classList.remove('hidden');
    }

    // -------------------------------------------------------------------------
    // Mortgage Estimator Modal
    // -------------------------------------------------------------------------
    function openMortgageEstimator(propId) {
        const prop = getPropertyById(propId);
        if (!prop) return;

        calcPropAddress.textContent = `Estimated monthly payment for ${prop.address}, ${prop.city}, WA`;
        calcHomePrice.value = prop.price;
        calcDownPct.value = mortgageAssumptions.downPct;
        calcLoanTerm.value = String(mortgageAssumptions.termYears);
        calcInterestRate.value = mortgageAssumptions.rate;
        calcTaxRate.value = mortgageAssumptions.taxRate;
        calcInsurance.value = mortgageAssumptions.insurance;
        calcHoaFee.value = prop.hoa || 0;
        document.getElementById('calc-assumptions-note').textContent = `${hasListingMetric(prop, 'hoa') ? '' : 'HOA is unknown; $0 is assumed. ' }Down payment, rate, term, tax, and insurance assumptions apply to all listing estimates. Price and HOA changes apply only to this calculation. Estimates exclude PMI, maintenance, utilities, and closing costs. Rates, tax, and insurance are editable assumptions.`;

        recalculateMortgageModal();
        mortgageModal.classList.remove('hidden');
    }

    function recalculateMortgageModal() {
        const readNumber = (input, fallback) => {
            const value = parseFloat(input.value);
            return Number.isFinite(value) ? value : fallback;
        };
        const price = Math.max(0, readNumber(calcHomePrice, 0));
        const hoa = Math.max(0, readNumber(calcHoaFee, 0));
        const assumptions = sanitizeMortgageAssumptions({
            downPct: readNumber(calcDownPct, 20), termYears: readNumber(calcLoanTerm, 30),
            rate: readNumber(calcInterestRate, 6.65), taxRate: readNumber(calcTaxRate, 1.02),
            insurance: readNumber(calcInsurance, 1200)
        });
        const estimate = calculateEstimatedMonthly(price, hoa, null, assumptions);
        const { pi: monthlyPi, tax: monthlyTax, ins: monthlyIns, total: totalMonthly } = estimate;
        calcDownAmount.value = `$${estimate.downAmount.toLocaleString()}`;
        calcLoanPrincipal.textContent = `$${estimate.principal.toLocaleString()}`;

        calcTotalMonthly.innerHTML = `$${Math.round(totalMonthly).toLocaleString()}<span class="per-mo">/mo</span>`;
        calcValPi.textContent = `$${Math.round(monthlyPi).toLocaleString()}/mo`;
        calcValTax.textContent = `$${Math.round(monthlyTax).toLocaleString()}/mo`;
        calcValIns.textContent = `$${Math.round(monthlyIns).toLocaleString()}/mo`;
        calcValHoa.textContent = `$${Math.round(hoa).toLocaleString()}/mo`;

        if (totalMonthly > 0) {
            calcVisualBar.innerHTML = renderMortgageSegments([
                { amount: monthlyPi, className: 'bar-segment seg-principal', title: 'Principal & Interest' },
                { amount: monthlyTax, className: 'bar-segment seg-tax', title: 'Property Taxes' },
                { amount: monthlyIns, className: 'bar-segment seg-ins', title: 'Insurance' },
                { amount: hoa, className: 'bar-segment seg-hoa', title: 'HOA Dues' }
            ], totalMonthly);
        } else calcVisualBar.replaceChildren();

        // Persist user assumptions
        const previousAssumptions = JSON.stringify(mortgageAssumptions);
        mortgageAssumptions = assumptions;
        try {
            localStorage.setItem(STORAGE_MORTGAGE_KEY, JSON.stringify(mortgageAssumptions));
        } catch (e) {}
        if (previousAssumptions !== JSON.stringify(mortgageAssumptions)) {
            if (filterState.maxMonthly) applyFilters(false);
            if (activeView === 'grid' || activeView === 'split') {
                renderGalleryCards(false);
                galleryDirty = false;
            } else {
                galleryDirty = true;
            }
            if (activeView === 'deals') renderDealsView();
            if (activeView === 'odd') renderOddFinds();
            if (selectedPropId) {
                const selected = getPropertyById(selectedPropId);
                updateDrawerMortgageBreakdown(selected);
                drawerEstMonthly.textContent = `~$${calculateEstimatedMonthly(selected.price, selected.hoa).total.toLocaleString()}/mo${hasListingMetric(selected, 'hoa') ? '' : '*'} est.`;
            }
            if (!comparisonModal.classList.contains('hidden')) openComparisonMatrix();
        }
        updatePaymentAssumptionsLabel();
    }

    function updatePaymentAssumptionsLabel() {
        const label = document.getElementById('payment-assumptions-label');
        if (label) label.textContent = `${mortgageAssumptions.downPct}% down · ${mortgageAssumptions.rate}% · ${mortgageAssumptions.termYears} yr`;
    }

    function syncComparisonControls() {
        document.querySelectorAll('.compare-check').forEach(checkbox => {
            checkbox.checked = comparisonSet.has(checkbox.dataset.id);
        });
    }

    // -------------------------------------------------------------------------
    // Photo Lightbox Modal
    // -------------------------------------------------------------------------
    function openPhotoLightbox(propId, startIdx = 0) {
        const prop = getPropertyById(propId);
        if (!prop || !prop.photos || prop.photos.length === 0) return;

        currentLightboxProp = prop;
        currentLightboxIndex = startIdx;

        lightboxAddress.textContent = `${prop.address}, ${prop.city}, WA`;
        lightboxSpecs.textContent = `${listingMetric(prop, 'beds')} Beds • ${listingMetric(prop, 'baths')} Baths • ${listingMetric(prop, 'sqft', ' sqft')} • Built ${listingMetric(prop, 'year_built')}`;
        lightboxPrice.textContent = `$${prop.price.toLocaleString()}`;
        lightboxExternalLink.href = safeUrl(prop.url);

        renderLightboxStage();
        photoLightboxModal.classList.remove('hidden');
    }

    function renderLightboxStage() {
        if (!currentLightboxProp) return;
        const photos = currentLightboxProp.photos;
        const total = photos.length;
        if (currentLightboxIndex >= total) currentLightboxIndex = 0;
        if (currentLightboxIndex < 0) currentLightboxIndex = total - 1;

        applySafeImgSrc(lightboxActiveImg, photos[currentLightboxIndex]);
        lightboxCurrentNum.textContent = currentLightboxIndex + 1;
        lightboxTotalNum.textContent = total;
        preloadAdjacentPhoto(photos, currentLightboxIndex);

        const rebuildThumbnails = lightboxThumbnailsStrip.dataset.propertyId !== currentLightboxProp.id;
        if (rebuildThumbnails) {
            lightboxThumbnailsStrip.innerHTML = '';
            lightboxThumbnailsStrip.dataset.propertyId = currentLightboxProp.id;
            photos.forEach((src, idx) => {
                const thumb = document.createElement('img');
                thumb.src = safePhotoSrc(src, 160);
                thumb.dataset.photoFallback = '1';
                thumb.loading = 'lazy';
                thumb.decoding = 'async';
                thumb.width = 100;
                thumb.height = 64;
                thumb.tabIndex = 0;
                thumb.setAttribute('role', 'button');
                thumb.addEventListener('keydown', event => {
                    if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); thumb.click(); }
                });
                thumb.className = `strip-thumb ${idx === currentLightboxIndex ? 'active' : ''}`;
                thumb.setAttribute('aria-pressed', String(idx === currentLightboxIndex));
                thumb.alt = `Photo ${idx + 1}`;
                thumb.addEventListener('click', () => {
                    currentLightboxIndex = idx;
                    renderLightboxStage();
                });
                lightboxThumbnailsStrip.appendChild(thumb);
            });
        }
        const prevActiveThumb = lightboxThumbnailsStrip.querySelector('.strip-thumb.active');
        if (prevActiveThumb) {
            prevActiveThumb.classList.remove('active');
            prevActiveThumb.setAttribute('aria-pressed', 'false');
        }
        const activeThumb = lightboxThumbnailsStrip.children[currentLightboxIndex];
        if (activeThumb) {
            activeThumb.classList.add('active');
            activeThumb.setAttribute('aria-pressed', 'true');
            activeThumb.scrollIntoView({ behavior: 'auto', inline: 'center', block: 'nearest' });
        }
    }

    function stepLightbox(direction) {
        if (!currentLightboxProp) return;
        currentLightboxIndex = (currentLightboxIndex + direction + currentLightboxProp.photos.length) % currentLightboxProp.photos.length;
        renderLightboxStage();
    }

    // -------------------------------------------------------------------------
    // Analytics View Renderer (Reactive to active filters)
    // -------------------------------------------------------------------------
    function renderCityComparison(body, byCity, total) {
        const order = document.getElementById('city-order').value;
        const groups = Array.from(byCity, ([city, homes]) => {
            const stats = computeMarketStats(homes);
            const rank = {
                count: -homes.length,
                price: stats.prices.length ? stats.medPrice : Infinity,
                unit: stats.ppsqfts.length ? stats.medPpsqft : Infinity,
                area: stats.sqfts.length ? -stats.medSqft : Infinity,
                name: 0
            }[order];
            return { city, homes, rank, median: formatMarketMedians(stats) };
        });
        groups.sort((a, b) => a.rank - b.rank || a.city.localeCompare(b.city));
        const maxCount = Math.max(1, ...groups.map(group => group.homes.length));
        body.innerHTML = groups.map(({ city, homes, median }) => {
            const share = (100 * homes.length / total).toFixed(1);
            const label = escapeHtml(city);
            return `<tr>
                <th scope="row"><button type="button" data-city="${escapeHtml(city.toLowerCase())}">${label} ↗</button></th>
                <td><span class="city-count"><span class="dist-track"><span class="dist-fill" style="width:${100 * homes.length / maxCount}%"></span></span>${homes.length.toLocaleString()}</span></td>
                <td>${share}%</td><td>${median.price}</td><td>${median.ppsqft}</td><td>${median.sqft}</td>
            </tr>`;
        }).join('') || '<tr><td colspan="6">No matching homes. Adjust the filters to compare cities.</td></tr>';
    }

    function renderAnalyticsView(filteredList, stats) {
        const anSampleSize = document.getElementById('an-sample-size');
        const anMedianPrice = document.getElementById('an-median-price');
        const anAvgPrice = document.getElementById('an-avg-price');
        const anPriceRange = document.getElementById('an-price-range');
        const anAvgPpsqft = document.getElementById('an-avg-ppsqft');
        const anMedianSqft = document.getElementById('an-median-sqft');
        const anMedianLot = document.getElementById('an-median-lot');
        const anFavCount = document.getElementById('an-fav-count');
        const anRatedCount = document.getElementById('an-rated-count');
        const priceDistributionBars = document.getElementById('price-distribution-bars');
        const cityDistributionList = document.getElementById('city-distribution-list');
        const garageDistributionList = document.getElementById('garage-distribution-list');
        const yearDistributionList = document.getElementById('year-distribution-list');

        const total = filteredList.length;
        let priceSum = 0;
        let minPrice = Infinity;
        let maxPrice = -Infinity;
        let favs = 0;
        let rated = 0;
        const brackets = { '< $375k': 0, '$375k–$425k': 0, '$425k–$475k': 0, '$475k–$550k': 0, '$550k+': 0 };
        const byCity = new Map();
        const garageCounts = { '2 Car': 0, '3+ Car': 0, 'Other': 0, 'Unknown': 0 };
        const yearCounts = { 'Pre-1990': 0, '1990–2009': 0, '2010+ (Modern)': 0, 'Unknown': 0 };

        for (let i = 0; i < total; i++) {
            const p = filteredList[i];
            const price = p.price;
            priceSum += price;
            if (price < minPrice) minPrice = price;
            if (price > maxPrice) maxPrice = price;
            if (p.favorite) favs++;
            if ((p.rating || 0) > 0) rated++;

            if (price < 375000) brackets['< $375k']++;
            else if (price < 425000) brackets['$375k–$425k']++;
            else if (price < 475000) brackets['$425k–$475k']++;
            else if (price < 550000) brackets['$475k–$550k']++;
            else brackets['$550k+']++;

            const city = p.city || 'Other';
            if (!byCity.has(city)) byCity.set(city, []);
            byCity.get(city).push(p);

            if (!hasListingMetric(p, 'garage')) garageCounts['Unknown']++;
            else if (p.garage >= 3) garageCounts['3+ Car']++;
            else if (p.garage === 2) garageCounts['2 Car']++;
            else garageCounts['Other']++;

            if (!hasListingMetric(p, 'year_built')) yearCounts['Unknown']++;
            else if (p.year_built < 1990) yearCounts['Pre-1990']++;
            else if (p.year_built < 2010) yearCounts['1990–2009']++;
            else yearCounts['2010+ (Modern)']++;
        }

        if (anSampleSize) anSampleSize.textContent = total.toLocaleString();
        const medians = formatMarketMedians(stats);
        if (anMedianPrice) anMedianPrice.textContent = medians.price;
        if (anAvgPrice) anAvgPrice.textContent = total ? `$${Math.round(priceSum / total).toLocaleString()}` : 'Unknown';
        if (anPriceRange) anPriceRange.textContent = total ? `$${minPrice.toLocaleString()} – $${maxPrice.toLocaleString()}` : 'Unknown';
        if (anAvgPpsqft) anAvgPpsqft.textContent = medians.ppsqft;
        if (anMedianSqft) anMedianSqft.textContent = medians.sqft;
        if (anMedianLot) anMedianLot.textContent = medians.lot;
        if (anFavCount) anFavCount.textContent = favs.toLocaleString();
        if (anRatedCount) anRatedCount.textContent = rated.toLocaleString();

        const renderBarList = (container, entries, unit = 'homes') => {
            if (!container) return;
            container.textContent = '';
            const maxVal = Math.max(...entries.map(([, count]) => count), 1);
            const frag = document.createDocumentFragment();
            for (const [label, count] of entries) {
                const barPct = Math.round((count / maxVal) * 100);
                const sharePct = total ? Math.round((count / total) * 100) : 0;
                const item = document.createElement('div');
                item.className = 'dist-bar-item';
                item.innerHTML = `
                    <div class="dist-bar-label">
                        <span>${escapeHtml(label)}</span>
                        <strong class="mono">${count.toLocaleString()} ${unit} <span class="dist-share-pct">(${sharePct}%)</span></strong>
                    </div>
                    <div class="dist-track">
                        <div class="dist-fill" style="width: ${barPct}%;"></div>
                    </div>
                `;
                frag.appendChild(item);
            }
            container.appendChild(frag);
        };

        renderBarList(priceDistributionBars, Object.entries(brackets));

        renderCityComparison(cityDistributionList, byCity, total);
        renderBarList(garageDistributionList, Object.entries(garageCounts));
        renderBarList(yearDistributionList, Object.entries(yearCounts));
    }

    // -------------------------------------------------------------------------
    // Command Palette (Ctrl+K)
    // -------------------------------------------------------------------------
    function openCommandPalette() {
        cmdPaletteInput.value = '';
        renderCommandPaletteResults('');
        cmdPaletteModal.classList.remove('hidden');
        cmdPaletteInput.focus();
    }

    function closeCommandPalette() {
        cmdPaletteModal.classList.add('hidden');
    }

    function renderCommandPaletteResults(query) {
        cmdPaletteResults.innerHTML = '';
        const q = query.trim().toLowerCase();

        const commands = [
            { category: 'Navigation', title: 'Switch to Split View (Cards + Map)', action: () => setViewMode('split'), badge: '1' },
            { category: 'Navigation', title: 'Switch to Listings Only View', action: () => setViewMode('grid'), badge: '2' },
            { category: 'Navigation', title: 'Switch to Full Map View', action: () => setViewMode('map'), badge: '3' },
            { category: 'Navigation', title: 'Open Top Value Deals Evaluation View', action: () => setViewMode('deals'), badge: '4' },
            { category: 'Navigation', title: 'Open Market Analytics Dashboard', action: () => setViewMode('analytics'), badge: '5' },
            { category: 'Navigation', title: 'Open Odd Finds: unusual homes and delightful plot twists', action: () => setViewMode('odd'), badge: '6' },
            { category: 'Filters', title: 'Show Saved Shortlist Properties Only', action: () => { filterState.favoritesOnly = true; filterFavoritesToggle.checked = true; applyFilters(); }, badge: 'F' },
            { category: 'Filters', title: 'Filter for Cities with Fiber Coverage', action: () => { filterState.broadbandType = 'fiber'; if (broadbandFilter) broadbandFilter.value = 'fiber'; applyFilters(); }, badge: 'FIBER' },
            { category: 'Filters', title: 'Reset All Search Filters to Default', action: () => resetAllFilters(), badge: 'R' },
            { category: 'Sorting', title: 'Sort by Smart Shortlist Score', action: () => { changeSort('smart_score'); } },
            { category: 'Sorting', title: 'Sort by Price: Low to High', action: () => { changeSort('price_asc'); } },
            { category: 'Sorting', title: 'Sort by Price/SqFt: Low to High', action: () => { changeSort('price_per_sqft_asc'); } },
            { category: 'Tools', title: 'Tune Smart Score Factor Weights', action: () => openScoringModal() },
            ...(scraperAvailable ? [{ category: 'Tools', title: 'Open Live MLS Scraper Utility', action: () => openScraperModal() }] : []),
            { category: 'Filters', title: 'Open Saved Searches and Presets', action: () => setPresetMenuOpen(true) },
            { category: 'Tools', title: 'Export Matching Listings to CSV', action: () => exportCsv() },
            { category: 'Tools', title: 'Toggle Layout Density (Compact/Comfortable)', action: () => toggleDensity() },
        ];

        if (q.length >= 3) {
            commands.push({ category: 'Appearance', title: 'Toggle dark mode / light mode (legacy theme)', action: toggleTheme });
        }

        // Add City Quick Filters
        const cities = [...new Set(allProperties.map(p => p.city))].sort();
        cities.forEach(c => {
            commands.push({
                category: 'Jump to City',
                title: `Filter by ${c}, WA`,
                action: () => { filterState.city = c.toLowerCase(); citySelect.value = c.toLowerCase(); applyFilters(); }
            });
        });

        // Add matching property addresses
        if (q.length >= 2) {
            allProperties.filter(p => p._hidden === filterState.hiddenOnly && (p.address.toLowerCase().includes(q) || p.city.toLowerCase().includes(q))).slice(0, 5).forEach(p => {
                commands.push({
                    category: 'Property Result',
                    title: `${p.address}, ${p.city} ($${p.price.toLocaleString()})`,
                    action: () => openPropertyDrawer(p.id)
                });
            });
        }

        const filteredCmds = commands.filter(c => !q || c.title.toLowerCase().includes(q) || c.category.toLowerCase().includes(q));

        let currentCat = '';
        filteredCmds.forEach((cmd, idx) => {
            if (cmd.category !== currentCat) {
                currentCat = cmd.category;
                const header = document.createElement('div');
                header.className = 'cmd-category-header';
                header.textContent = currentCat;
                cmdPaletteResults.appendChild(header);
            }

            const item = document.createElement('div');
            item.className = `cmd-item ${idx === 0 ? 'selected' : ''}`;
            item.setAttribute('role', 'option');
            item.setAttribute('aria-selected', String(idx === 0));
            item.innerHTML = `
                <div class="cmd-item-left">
                    <span>${escapeHtml(cmd.title)}</span>
                </div>
                ${cmd.badge ? `<kbd class="kbd-badge">${escapeHtml(cmd.badge)}</kbd>` : ''}
            `;
            item.addEventListener('click', () => {
                closeCommandPalette();
                cmd.action();
            });
            cmdPaletteResults.appendChild(item);
        });
    }

    // -------------------------------------------------------------------------
    // Saved Search Presets Manager
    // -------------------------------------------------------------------------
    function syncActivePresetUI(key = activePresetKey) {
        activePresetKey = key;
        btnPresetsMenu?.classList?.toggle('is-active', Boolean(key && key !== 'all'));
        if (!presetDropdownMenu?.querySelectorAll) return;
        presetDropdownMenu.querySelectorAll('.dropdown-item[data-preset]').forEach(el => {
            const match = el.getAttribute('data-preset') === key;
            el.classList.toggle('is-active', match);
            if (match) el.setAttribute('aria-current', 'true');
            else el.removeAttribute('aria-current');
        });
        presetDropdownMenu.querySelectorAll('.dropdown-item.is-custom-item').forEach(el => {
            const match = key === `custom:${el.dataset.customName || ''}`;
            el.classList.toggle('is-active', match);
            if (match) el.setAttribute('aria-current', 'true');
            else el.removeAttribute('aria-current');
        });
    }

    function positionPresetMenu() {
        if (!presetDropdownMenu || !btnPresetsMenu) return;
        const rect = btnPresetsMenu.getBoundingClientRect();
        const width = Math.min(340, window.innerWidth - 16);
        const left = window.innerWidth <= 520
            ? Math.max(8, Math.round((window.innerWidth - width) / 2))
            : Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8));
        const top = Math.max(8, Math.min(rect.bottom + 8, window.innerHeight - 80));
        presetDropdownMenu.style.left = `${left}px`;
        presetDropdownMenu.style.top = `${top}px`;
        presetDropdownMenu.style.maxHeight = `${Math.max(72, window.innerHeight - top - 12)}px`;
    }

    function setPresetMenuOpen(open, restoreFocus = false) {
        if (!presetDropdownMenu || !btnPresetsMenu) return;
        presetDropdownMenu.classList.toggle('hidden', !open);
        (typeof presetBackdrop !== 'undefined' ? presetBackdrop : document.getElementById('preset-backdrop'))?.classList?.toggle('hidden', !open);
        btnPresetsMenu.setAttribute('aria-expanded', String(open));
        if (open) {
            positionPresetMenu();
            const firstItem = presetDropdownMenu.querySelector('.preset-menu-body button') || presetDropdownMenu.querySelector('button');
            firstItem?.focus();
        } else {
            document.getElementById('preset-save-form')?.classList.add('hidden');
            btnSaveCurrentPreset?.classList.remove('hidden');
            if (restoreFocus) btnPresetsMenu.focus();
        }
    }

    function loadSavedPresets() {
        try {
            const raw = localStorage.getItem(STORAGE_PRESETS_KEY);
            const presets = raw ? JSON.parse(raw) : [];
            customPresetsList.innerHTML = '';

            if (!presets.length) {
                customPresetsList.innerHTML = '<div style="padding: 4px 12px; font-size: 11px; color: var(--text-muted);">No custom presets yet.</div>';
                syncActivePresetUI();
                return;
            }

            presets.forEach((p, idx) => {
                const item = document.createElement('div');
                item.className = 'dropdown-item is-custom-item';
                item.dataset.customName = p.name;
                const safeName = escapeHtml(p.name);
                item.innerHTML = `
                    <button type="button" class="saved-preset-load">${safeName}</button>
                    <button type="button" class="filter-tag-remove" data-idx="${idx}" title="Delete preset" aria-label="Delete ${safeName}">✕</button>
                `;
                item.addEventListener('click', (e) => {
                    if (e.target.classList.contains('filter-tag-remove')) {
                        e.stopPropagation();
                        deleteCustomPreset(idx);
                        return;
                    }
                    applyPresetState(p.state);
                    if (activePresetLabel) activePresetLabel.textContent = p.name;
                    syncActivePresetUI(`custom:${p.name}`);
                    setPresetMenuOpen(false, true);
                });
                customPresetsList.appendChild(item);
            });
            syncActivePresetUI();
        } catch (e) {}
    }

    function saveCurrentPreset() {
        const nameInput = document.getElementById('preset-name');
        const trimmedName = nameInput?.value.trim().slice(0, 80);
        if (!trimmedName) return;

        try {
            const raw = localStorage.getItem(STORAGE_PRESETS_KEY);
            const presets = raw ? JSON.parse(raw) : [];
            presets.push({ name: trimmedName, state: { ...filterState } });
            localStorage.setItem(STORAGE_PRESETS_KEY, JSON.stringify(presets));
            showToast(`Preset "${trimmedName}" saved!`);
            if (activePresetLabel) activePresetLabel.textContent = trimmedName;
            activePresetKey = `custom:${trimmedName}`;
            loadSavedPresets();
            nameInput.value = '';
            setPresetMenuOpen(false, true);
        } catch (e) {
            showToast("Could not save preset.", "error");
        }
    }

    function deleteCustomPreset(idx) {
        try {
            const raw = localStorage.getItem(STORAGE_PRESETS_KEY);
            let presets = raw ? JSON.parse(raw) : [];
            const removed = presets[idx];
            presets.splice(idx, 1);
            localStorage.setItem(STORAGE_PRESETS_KEY, JSON.stringify(presets));
            if (removed && activePresetKey === `custom:${removed.name}`) {
                if (activePresetLabel) activePresetLabel.textContent = 'Saved searches';
                activePresetKey = null;
            }
            loadSavedPresets();
            showToast("Preset deleted.");
            const nextButtons = customPresetsList?.querySelectorAll('.saved-preset-load');
            if (nextButtons && nextButtons.length > 0) {
                nextButtons[Math.min(idx, nextButtons.length - 1)]?.focus();
            } else {
                btnSaveCurrentPreset?.focus();
            }
        } catch (e) {}
    }

    function finiteNumberOrNull(value) {
        if (typeof value === 'string' && value.trim() !== '') value = Number(value);
        return Number.isFinite(value) ? value : null;
    }

    function normalizeFilterState(state = {}) {
        if (!state || typeof state !== 'object') state = {};
        const normalized = { ...FILTER_DEFAULTS };
        const ranges = {
            minPrice: [200000, 740000], maxPrice: [210000, 750000],
            minSqft: [0, 5900], maxSqft: [100, 6000], minBeds: [0, 5], minBaths: [0, 3],
            minGarage: [0, 3], minLot: [0, 35000], minYear: [0, 2100], maxHoa: [0, 300], maxMonthly: [0, 99999],
            maxPpsqft: [150, 500], minRating: [0, 5]
        };
        for (const [key, [min, max]] of Object.entries(ranges)) {
            const value = finiteNumberOrNull(state[key]);
            if (value !== null) normalized[key] = Math.max(min, Math.min(max, value));
        }
        normalized.maxPrice = Math.max(normalized.maxPrice, normalized.minPrice + 10000);
        normalized.maxSqft = Math.max(normalized.maxSqft, normalized.minSqft + 100);
        if (state.internet) normalized.internet = Internet.normalize(state.internet);
        if (state.area && validBoundary(state.area)) normalized.area = state.area;
        if (state.stage && validStage(state.stage)) normalized.stage = state.stage;
        if (['new', 'drop'].includes(state.change)) normalized.change = state.change;
        normalized.city = typeof state.city === 'string' && (state.city === 'all' || allProperties.some(p => p._cityLower === state.city.toLowerCase())) ? state.city.toLowerCase() : 'all';
        normalized.search = typeof state.search === 'string' ? state.search.slice(0, 1000) : '';
        for (const key of ['favoritesOnly', 'hiddenOnly']) normalized[key] = state[key] === true;
        if (['all', 'fiber', 'gigabit'].includes(state.broadbandType)) normalized.broadbandType = state.broadbandType;
        else if (state.fiberOnly === true) normalized.broadbandType = 'fiber';
        if (['smart_score', 'default', 'price_asc', 'price_desc', 'price_per_sqft_asc', 'sqft_desc', 'lot_desc', 'year_desc', 'rating_desc'].includes(state.sortBy)) normalized.sortBy = state.sortBy;
        return normalized;
    }

    function applyPresetState(state) {
        Object.assign(filterState, normalizeFilterState(state));
        syncFilterControls();
        applyFilters();
    }

    function syncFilterControls() {
        searchInput.value = filterState.search || '';
        citySelect.value = filterState.city || 'all';
        priceMinSlider.value = filterState.minPrice;
        priceMaxSlider.value = filterState.maxPrice;
        priceRangeDisplay.textContent = `$${Math.round(filterState.minPrice/1000)}k – $${Math.round(filterState.maxPrice/1000)}k`;
        sqftMinSlider.value = filterState.minSqft;
        sqftMaxSlider.value = filterState.maxSqft;
        sqftRangeDisplay.textContent = `${filterState.minSqft.toLocaleString()} – ${filterState.maxSqft >= FILTER_DEFAULTS.maxSqft ? '6,000+' : filterState.maxSqft.toLocaleString()} sqft`;
        monthlyLimit.value = filterState.maxMonthly || '';
        hoaSlider.value = filterState.maxHoa;
        hoaDisplay.textContent = filterState.maxHoa >= FILTER_DEFAULTS.maxHoa ? 'No Limit' : (filterState.maxHoa === 0 ? '$0/mo (known dues only)' : `≤ $${filterState.maxHoa}/mo`);
        lotSlider.value = filterState.minLot;
        lotDisplay.textContent = filterState.minLot <= 0 ? 'Any Lot' : `${filterState.minLot.toLocaleString()}+ sqft`;
        yearSelect.value = String(filterState.minYear || 0);
        ratingFilter.value = String(filterState.minRating || 0);
        filterFavoritesToggle.checked = !!filterState.favoritesOnly;
        if (broadbandFilter) broadbandFilter.value = filterState.broadbandType || 'all';

        bedsPillGroup.querySelectorAll('.pill-btn').forEach(b => b.classList.toggle('active', b.getAttribute('data-beds') === String(filterState.minBeds)));
        bathsPillGroup.querySelectorAll('.pill-btn').forEach(b => b.classList.toggle('active', b.getAttribute('data-baths') === String(filterState.minBaths)));
        garagePillGroup.querySelectorAll('.pill-btn').forEach(b => b.classList.toggle('active', b.getAttribute('data-garage') === String(filterState.minGarage)));

        maxPpsqftSlider.value = filterState.maxPpsqft;
        maxPpsqftDisplay.textContent = filterState.maxPpsqft >= FILTER_DEFAULTS.maxPpsqft ? 'No Limit' : `≤ $${filterState.maxPpsqft}/sqft`;
        sortDropdown.value = filterState.sortBy;
        clearSearchBtn.classList.toggle('hidden', !filterState.search);
        if (mapBoundsFilterToggle) mapBoundsFilterToggle.checked = filterState.mapBoundsOnly;
        document.querySelectorAll('.pill-btn[data-beds], .pill-btn[data-baths], .pill-btn[data-garage]').forEach(button => button.setAttribute('aria-pressed', String(button.classList.contains('active'))));
    }

    // -------------------------------------------------------------------------
    // Smart Score Weights Modal
    // -------------------------------------------------------------------------
    const DEFAULT_SCORE_WEIGHTS = Object.freeze({ ppsqft: 30, sqft: 15, lot: 15, garage: 10, year: 10, hoa: 10, rating: 10 });

    function updateScoringTotal() {
        const total = Object.keys(DEFAULT_SCORE_WEIGHTS).reduce((sum, key) => sum + (parseInt(document.getElementById(`w-${key}`)?.value, 10) || 0), 0);
        const totalEl = document.getElementById('scoring-total-val');
        if (totalEl) {
            totalEl.textContent = String(total);
            totalEl.classList.toggle('is-zero', total === 0);
        }
        return total;
    }

    function populateScoringModal(weights = scoreWeights) {
        for (const key of Object.keys(DEFAULT_SCORE_WEIGHTS)) {
            const el = document.getElementById(`w-${key}`);
            const valEl = document.getElementById(`w-${key}-val`);
            if (el) el.value = weights[key];
            if (el && valEl) valEl.textContent = el.value;
        }
        updateScoringTotal();
    }

    function openScoringModal() {
        populateScoringModal(scoreWeights);
        scoringModal.classList.remove('hidden');
    }

    function saveScoringWeights() {
        const next = {};
        let total = 0;
        for (const key of Object.keys(DEFAULT_SCORE_WEIGHTS)) {
            const val = parseInt(document.getElementById(`w-${key}`)?.value, 10) || 0;
            next[key] = Math.max(0, Math.min(100, val));
            total += next[key];
        }
        if (total <= 0) {
            showToast('Set at least one Smart Score weight above zero.', 'error');
            return;
        }
        scoreWeights = next;
        try {
            localStorage.setItem(STORAGE_WEIGHTS_KEY, JSON.stringify(scoreWeights));
        } catch (e) {}

        scoringModal.classList.add('hidden');
        showToast("Smart Score weights updated!");
        applyFilters();
        const selected = getPropertyById(selectedPropId);
        if (selected) updateDrawerScore(selected);
    }

    // -------------------------------------------------------------------------
    // URL Hash State Sync (Shareable & Bookmarkable Searches)
    // -------------------------------------------------------------------------
    function syncStateToUrl() {
        const params = new URLSearchParams();
        if (filterState.city !== 'all') params.set('city', filterState.city);
        if (filterState.minPrice > FILTER_DEFAULTS.minPrice) params.set('minPrice', filterState.minPrice);
        if (filterState.maxPrice < FILTER_DEFAULTS.maxPrice) params.set('maxPrice', filterState.maxPrice);
        if (filterState.minBeds > 0) params.set('beds', filterState.minBeds);
        if (filterState.minBaths > 0) params.set('baths', filterState.minBaths);
        if (filterState.minGarage > 0) params.set('garage', filterState.minGarage);
        if (filterState.minSqft > FILTER_DEFAULTS.minSqft) params.set('minSqft', filterState.minSqft);
        if (filterState.maxSqft < FILTER_DEFAULTS.maxSqft) params.set('maxSqft', filterState.maxSqft);
        if (filterState.internet) params.set('net',JSON.stringify(filterState.internet));
        if (filterState.area) params.set('area', JSON.stringify(filterState.area));
        if (filterState.stage) params.set('stage', filterState.stage);
        if (filterState.change) params.set('change', filterState.change);
        if (filterState.maxMonthly) params.set('maxMonthly', filterState.maxMonthly);
        if (filterState.maxHoa < FILTER_DEFAULTS.maxHoa) params.set('maxHoa', filterState.maxHoa);
        if (filterState.minLot > FILTER_DEFAULTS.minLot) params.set('minLot', filterState.minLot);
        if (filterState.minYear > 0) params.set('minYear', filterState.minYear);
        if (filterState.maxPpsqft < FILTER_DEFAULTS.maxPpsqft) params.set('maxPpsqft', filterState.maxPpsqft);
        if (filterState.minRating > 0) params.set('minRating', filterState.minRating);
        if (filterState.favoritesOnly) params.set('favorites', '1');
        if (filterState.hiddenOnly) params.set('hidden', '1');
        if (filterState.broadbandType && filterState.broadbandType !== 'all') params.set('broadband', filterState.broadbandType);
        if (filterState.sortBy !== 'smart_score') params.set('sort', filterState.sortBy);
        if (activeView !== 'grid') params.set('view', activeView);
        if (filterState.search) params.set('q', filterState.search);

        const hash = params.toString();
        if (window.location.hash.replace('#', '') !== hash) {
            history.replaceState(history.state, '', hash ? `#${hash}` : window.location.pathname);
        }
    }

    function loadStateFromUrl(applyView = true) {
        const params = new URLSearchParams(window.location.hash.replace('#', ''));
        const state = {};
        for (const key of ['minPrice', 'maxPrice', 'minSqft', 'maxSqft', 'maxMonthly', 'maxHoa', 'minLot', 'minYear', 'maxPpsqft', 'minRating']) {
            if (params.has(key)) state[key] = params.get(key);
        }
        for (const [key, param] of Object.entries({ stage: 'stage', change: 'change', minBeds: 'beds', minBaths: 'baths', minGarage: 'garage', city: 'city', search: 'q', sortBy: 'sort', broadbandType: 'broadband' })) {
            if (params.has(param)) state[key] = params.get(param);
        }
        if (params.has('net')) {
            try { state.internet = JSON.parse(params.get('net')); } catch (_) {}
        }
        if (params.has('area')) {
            try { state.area = JSON.parse(params.get('area')); } catch (_) {}
        }
        state.favoritesOnly = params.get('favorites') === '1';
        state.hiddenOnly = params.get('hidden') === '1';
        if (params.get('fiber') === '1' && !state.broadbandType) state.broadbandType = 'fiber';
        Object.assign(filterState, normalizeFilterState(state));
        syncFilterControls();
        const requestedView = params.get('view') || 'grid';
        const targetView = ['split', 'grid', 'map', 'deals', 'analytics', 'odd'].includes(requestedView) ? requestedView : 'grid';
        if (applyView) setViewMode(targetView);
        return targetView;
    }

    // -------------------------------------------------------------------------
    // Recently Viewed Tracking
    // -------------------------------------------------------------------------
    function renderRecentHomes() {
        const list = document.getElementById('recent-list');
        const homes = recentPropertyIds.map(id => propertyById.get(id)).filter(p => p && !p._hidden);
        document.getElementById('recent-count').textContent = homes.length || '';
        list.replaceChildren();
        if (!homes.length) list.textContent = 'Open a listing to find it here later.';
        for (const home of homes) {
            const item = document.createElement('button');
            const address = document.createElement('strong');
            address.textContent = home.address;
            item.append(address, `${home.city} · $${home.price.toLocaleString()}`);
            item.addEventListener('click', () => {
                closeMobileSidebar();
                openPropertyDrawer(home.id);
            });
            list.append(item);
        }
    }

    function recordRecentlyViewed(propId) {
        if (propertyById.get(propId)?._hidden) return;
        recentPropertyIds = recentPropertyIds.filter(id => id !== propId);
        recentPropertyIds.unshift(propId);
        if (recentPropertyIds.length > 12) recentPropertyIds.pop();
        renderRecentHomes();
        try {
            localStorage.setItem(STORAGE_RECENT_KEY, JSON.stringify(recentPropertyIds));
        } catch (e) {}
    }

    // -------------------------------------------------------------------------
    // Density Mode Toggle
    // -------------------------------------------------------------------------
    function toggleDensity() {
        const isComfort = document.body.classList.contains('density-comfortable');
        document.body.classList.toggle('density-comfortable', !isComfort);
        document.body.classList.toggle('density-compact', isComfort);
        const mode = isComfort ? 'compact' : 'comfortable';
        try { localStorage.setItem(STORAGE_DENSITY_KEY, mode); } catch (e) {}
        showToast(`Switched to ${mode} density.`);
    }

    // -------------------------------------------------------------------------
    // Top Value Deals & Excellent Finds Workstation View
    // -------------------------------------------------------------------------
    let currentDealCityFilter = 'all';

    function renderDealsFilterPills(cityFilter) {
        if (!dealsFilterPills) return;
        const counts = new Map();
        const triCities = new Set(['kennewick', 'pasco', 'richland']);
        let triCount = 0;
        for (const p of filteredProperties) {
            if (!p.city) continue;
            counts.set(p.city, (counts.get(p.city) || 0) + 1);
            if (triCities.has(p.city.toLowerCase())) triCount++;
        }
        const sortedCities = [...counts.entries()].sort((a, b) => b[1] - a[1]);
        const pills = [{ value: 'all', label: `All Markets (${filteredProperties.length})` }];
        if (triCount > 0) pills.push({ value: 'tri-cities', label: `Tri-Cities (${triCount})` });
        for (const [city, count] of sortedCities) pills.push({ value: city, label: `${city} (${count})` });
        const validValues = new Set(pills.map(p => p.value.toLowerCase()));
        const activeVal = validValues.has(cityFilter.toLowerCase()) ? cityFilter.toLowerCase() : 'all';
        const frag = document.createDocumentFragment();
        for (const pill of pills) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = `deal-pill${pill.value.toLowerCase() === activeVal ? ' active' : ''}`;
            btn.dataset.city = pill.value;
            btn.textContent = pill.label;
            frag.appendChild(btn);
        }
        dealsFilterPills.replaceChildren(frag);
        return activeVal;
    }

    function renderDealsView(cityFilter = currentDealCityFilter) {
        if (!dealsEvaluationGrid) return;
        if (typeof renderDealsFilterPills === 'function') {
            currentDealCityFilter = renderDealsFilterPills(cityFilter) || cityFilter;
        } else {
            currentDealCityFilter = cityFilter;
        }
        cityFilter = currentDealCityFilter;

        // Filter properties based on current global filters + deal city filter
        let candidates = filteredProperties;
        if (cityFilter !== 'all') {
            const filterLower = cityFilter.toLowerCase();
            if (filterLower === 'tri-cities') {
                const triCities = new Set(['kennewick', 'pasco', 'richland']);
                candidates = candidates.filter(p => triCities.has((p.city || '').toLowerCase()));
            } else {
                candidates = candidates.filter(p => (p.city || '').toLowerCase() === filterLower);
            }
        }

        // Evaluate all candidates
        const evaluated = candidates.map(p => ({
            property: p,
            eval: computeExecutiveDealEvaluation(p)
        }));

        // Sort by dealScore descending
        evaluated.sort((a, b) => b.eval.dealScore - a.eval.dealScore);

        // Limit to top 24 best deals
        const topDeals = evaluated.slice(0, 24);
        currentDeals = topDeals.map(item => item.property);

        // Calculate Summary Stats
        if (dealsTotalCount) dealsTotalCount.textContent = topDeals.length;
        if (topDeals.length > 0) {
            const benchmarkedDeals = topDeals.filter(d => d.eval.hasBenchmark);
            const avgDiscount = benchmarkedDeals.length ? Math.round(benchmarkedDeals.reduce((sum, d) => sum + Math.max(0, d.eval.ppsqftPct), 0) / benchmarkedDeals.length) : null;
            const avgSavings = benchmarkedDeals.length ? Math.round(benchmarkedDeals.reduce((sum, d) => sum + Math.max(0, d.eval.estDollarSavings), 0) / benchmarkedDeals.length) : null;
            if (dealsAvgDiscount) dealsAvgDiscount.textContent = avgDiscount === null ? 'Unavailable' : `${avgDiscount}%`;
            if (dealsAvgDollarSavings) dealsAvgDollarSavings.textContent = avgSavings === null ? 'Unavailable' : `~$${avgSavings.toLocaleString()}`;
            
            const cityCounts = {};
            topDeals.forEach(d => {
                const c = d.property.city;
                cityCounts[c] = (cityCounts[c] || 0) + 1;
            });
            const topC = Object.entries(cityCounts).sort((a, b) => b[1] - a[1])[0];
            if (dealsTopCity && topC) dealsTopCity.textContent = `${topC[0]} (${topC[1]} deals)`;
        } else {
            if (dealsAvgDiscount) dealsAvgDiscount.textContent = '0%';
            if (dealsAvgDollarSavings) dealsAvgDollarSavings.textContent = '$0';
            if (dealsTopCity) dealsTopCity.textContent = 'None';
        }

        // Render Cards Grid
        dealsEvaluationGrid.innerHTML = '';
        if (!topDeals.length) {
            const empty = document.createElement('p');
            empty.className = 'deals-empty-message';
            empty.textContent = 'No homes match these criteria. Adjust your filters or use Reset All.';
            dealsEvaluationGrid.appendChild(empty);
            return;
        }
        const fragment = document.createDocumentFragment();

        topDeals.forEach((item, index) => {
            const p = item.property;
            const ev = item.eval;
            const primaryPhoto = safePhotoSrc(p.photos?.[0] || '', 600);
            const estMonthly = calculateEstimatedMonthly(p.price, p.hoa);
            const hoaKnown = hasListingMetric(p, 'hoa');
            const safeAddr = escapeHtml(p.address);
            const safeCity = escapeHtml(p.city);
            const safeZip = escapeHtml(p.zip || '');
            const safeId = escapeHtml(p.id);

            const nearbyBb = Internet.nearby(p);
            const bbSummary = nearbyBb ? getCardBroadbandSummary(p) : null;
            const card = document.createElement('div');
            card.className = 'deal-eval-card-item';
            card.innerHTML = `
                <div class="deal-card-top">
                    <button type="button" class="deal-thumb-box deal-open-drawer-btn" data-id="${safeId}" aria-label="Open listing for ${safeAddr}, ${safeCity}">
                        <img src="${primaryPhoto}" alt="${safeAddr}" loading="lazy" data-photo-fallback="1">
                        <span class="deal-rank-badge">#${index + 1} TOP VALUE</span>
                    </button>
                    <div class="deal-top-info">
                        <div class="deal-price-line">
                            <span class="deal-card-price mono">$${p.price.toLocaleString()}</span>
                            <span class="deal-card-monthly mono">~$${estMonthly.total.toLocaleString()}/mo${hoaKnown ? '' : '*'}</span>
                        </div>
                        <span class="deal-card-addr" title="${safeAddr}">${safeAddr}</span>
                        <span class="deal-card-sub">${safeCity}, WA ${safeZip}</span>
                        <a class="listing-source-link" href="${safeUrl(p.url)}" target="_blank" rel="noopener noreferrer" aria-label="View home on Realtor.com ↗ · ${safeAddr} (opens in a new tab)">View home on Realtor.com ↗</a>
                        <div class="deal-card-specs-row mono">
                            <span>${listingMetric(p, 'beds')}b / ${listingMetric(p, 'baths')}ba</span>
                            <span>•</span>
                            <span>${listingMetric(p, 'sqft', ' sqft')}</span>
                            <span>•</span>
                            <span>${listingMetric(p, 'garage', ' Car')}</span>
                        </div>
                    </div>
                </div>

                <div class="deal-card-body">
                    <div class="deal-verdict-banner">
                        <div class="deal-verdict-title">
                            <svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><polygon points="6 2 18 2 22 8 12 22 2 8 6 2"></polygon></svg>
                            <span>${escapeHtml(ev.gradeLabel)}</span>
                        </div>
                        <span class="deal-score-pill mono">Deal Score: ${ev.dealScore}/100</span>
                    </div>

                    <div class="deal-savings-highlight-row">
                        <div class="savings-block">
                            <span class="savings-label">$/SqFt vs ${safeCity} Median</span>
                            <span class="savings-val mono">${benchmarkLabel(ev)}${ev.ppsqft === null ? '' : ` ($${ev.ppsqft}/sf)`}</span>
                        </div>
                        <div class="savings-block">
                            <span class="savings-label">Gap at City Median $/SqFt</span>
                            <span class="savings-val mono">${!ev.hasBenchmark ? 'Benchmark unavailable' : ev.estDollarSavings === 0 ? 'At benchmark' : (ev.estDollarSavings > 0 ? '+' : '−') + '$' + Math.abs(ev.estDollarSavings).toLocaleString() + ' gap'}</span>
                        </div>
                    </div>

                    <div class="deal-factor-bars-list">
                        <div class="deal-bar-row">
                            <div class="deal-bar-labels">
                                <span>$/SqFt Advantage (${ev.hasBenchmark ? `$${ev.ppsqft}/sf vs $${ev.cityMedPpsqft}/sf` : 'Benchmark unavailable'})</span>
                                <span class="mono">${ev.factors.price.score}/100</span>
                            </div>
                            <div class="deal-bar-track">
                                <div class="deal-bar-fill" style="width: ${ev.factors.price.score}%"></div>
                            </div>
                        </div>
                        <div class="deal-bar-row">
                            <div class="deal-bar-labels">
                                <span>Lot &amp; Land Value (${hasListingMetric(p, 'lot_sqft') ? `${ev.acres.toFixed(2)} Ac / ${p.lot_sqft.toLocaleString()} sf` : 'Unknown lot size'})</span>
                                <span class="mono">${ev.factors.lot.score}/100</span>
                            </div>
                            <div class="deal-bar-track">
                                <div class="deal-bar-fill" style="width: ${ev.factors.lot.score}%"></div>
                            </div>
                        </div>
                        <div class="deal-bar-row">
                            <div class="deal-bar-labels">
                                <span>Carrying Cost Savings (${listingHoa(p)})</span>
                                <span class="mono">${ev.factors.hoa.score}/100</span>
                            </div>
                            <div class="deal-bar-track">
                                <div class="deal-bar-fill" style="width: ${ev.factors.hoa.score}%"></div>
                            </div>
                        </div>
                    </div>

                    <p class="deal-narrative-text">${escapeHtml(ev.narrative)}</p>
                    ${bbSummary ? `<p class="deal-narrative-text"><strong>${escapeHtml(bbSummary.badgeText)}:</strong> ${escapeHtml(bbSummary.providersText)} · ${escapeHtml(bbSummary.speedText)}. Address unverified.</p>` : ''}
                </div>

                <div class="deal-card-footer">
                    <label class="compare-checkbox-label">
                        <input type="checkbox" class="compare-check" data-id="${safeId}" ${comparisonSet.has(p.id) ? 'checked' : ''}>
                        <span>Compare</span>
                    </label>
                    <button class="btn btn-primary btn-sm deal-open-drawer-btn" data-id="${safeId}">
                        Full Evaluation &rarr;
                    </button>
                </div>
            `;

            fragment.appendChild(card);
        });

        dealsEvaluationGrid.appendChild(fragment);
    }

    // -------------------------------------------------------------------------
    // Mobile Off-Canvas Drawer Control
    // -------------------------------------------------------------------------
    // A deliberately audited collection of verifiable clues from saved listing
    // descriptions. Generic marketing adjectives, speculative phrasing, and
    // numerical outliers do not qualify. Keep community facilities explicit and
    // retain verbatim source evidence.
    function classifyOddFind(property) {
        const description = String(property.description || '');
        const rules = [
            { key: 'shelter', label: 'Bomb shelter', title: 'The downstairs plot twist.', pattern: /\bbomb shelter downstairs\b/i },
            { key: 'silo', label: 'Silo entertaining area', title: 'Dinner at the silo?', pattern: /\ba unique silo entertaining area\b/i },
            { key: 'church', label: 'Church / meeting hall', title: 'Yes, it’s a church.', pattern: /\blong used as a church and meeting hall\b/i, note: 'Residential conversion and occupancy require City approval and buyer verification, per the listing.' },
            { key: 'speakeasy', label: 'Hidden speakeasy', title: 'Your house has a secret nightlife.', pattern: /\bhidden speakeasy lounge\b/i },
            { key: 'hidden-room', label: 'Hidden room', title: 'There’s another room. Somewhere.', pattern: /\bwall safes and a hidden room\b/i },
            { key: 'pool-room', label: 'Enclosed pool room', title: 'The pool gets its own room.', pattern: /\bpermitted [\d,]+ sq ft enclosed pool room\b/i },
            { key: 'treehouse', label: 'Backyard treehouse', title: 'The backyard has an upstairs.', pattern: /\b(?:magical|charming) treehouse\b/i },
            { key: 'climbing', label: 'Climbing wall', title: 'Permission to climb the walls.', pattern: /\bbasketball hoop, and climbing wall\b/i },
            { key: 'a-frame', label: 'A-frame architecture', title: 'A roof with main-character energy.', pattern: /\ba[- ]frame(?:-style)?\s+(?:home|retreat|cabin)\b/i },
            { key: 'airstrip', label: 'Community airstrip', title: 'The neighbors have a runway.', pattern: /\bcommunity(?:-owned)?\b[^.!?]{0,45}\bairstrip\b|\bairstrip within the community\b/i, allowCommunity: true, note: 'The airstrip is a community feature. Verify access and rules.' },
            { key: 'island', label: 'Hat Island ferry access', title: 'Getting home includes a boat.', pattern: /\b(?:private|passenger|foot|Hat Island)\b[^.!?]{0,65}\bferry\b/i, islandOnly: true, allowCommunity: true, note: 'Verify ferry access, schedules, dues and year-round logistics.' },
            { key: 'elevator', label: 'Indoor elevator', title: 'Take the elevator downstairs.', pattern: /\b(?:indoor|private|residential)\s+elevator\b/i },
            { key: 'pizza-oven', label: 'Wood-fired pizza oven', title: 'Backyard pizza night, escalated.', pattern: /\b(?:wood[- ]fired|brick|built[- ]in)\s+pizza\s+oven\b/i },
            { key: 'car-lift', label: 'Garage car lift', title: 'Your garage has its own mechanic bay.', pattern: /\b(?:\d[- ]post\s+)?(?:car|auto|vehicle|hydraulic)\s+lift\b/i },
            { key: 'putting-green', label: 'Private putting green', title: 'Par-3 practice before coffee.', pattern: /\b(?:own|private|backyard|pitching\s+and)\s+putting\s+green\b/i },
            { key: 'sauna', label: 'Private sauna', title: 'A backyard sweat session.', pattern: /\b(?:private|cedar|barrel|infrared|finnish)\s+sauna\b/i },
            { key: 'tiki-bar', label: 'Backyard tiki bar', title: 'Island time in the backyard.', pattern: /\btiki\s+bar\b/i },
            { key: 'root-cellar', label: 'Rock root cellar', title: 'Old-school cold storage.', pattern: /\b(?:rock\s+)?root\s+cellar\b/i },
            { key: 'catwalk', label: 'Loft catwalk', title: 'An upstairs runway indoors.', pattern: /\bloft\s+catwalk\b/i },
            { key: 'solarium', label: 'Solarium', title: 'A glass-wrapped sun retreat.', pattern: /\bsolarium\b|\bconservatory\b/i },
            { key: 'studio', label: 'Creative / soundproof studio', title: 'Built for loud hobbies.', pattern: /\bdetached\s+art\s+studio\b|\bsoundproof(?:ed)?\s+(?:studio|room|spaces)\b|\brecording\s+studio\b/i },
            { key: 'stained-glass', label: 'Custom stained glass', title: 'A window with a view of its own.', pattern: /\bstained[- ]glass\s+window\b/i },
            { key: 'log-home', label: 'Timber log home', title: 'Full timber cabin energy.', pattern: /\blog\s+(?:home|cabin)\b/i },
            { key: 'wine-cellar', label: 'Wine cellar', title: 'Downstairs bottle storage.', pattern: /\bwine\s+(?:cellar|cave|vault)\b/i },
            { key: 'spiral-stair', label: 'Spiral staircase', title: 'The scenic route between floors.', pattern: /\bspiral\s+stair(?:case|way)\b/i },
            { key: 'laundry-chute', label: 'Laundry chute', title: 'Gravity does the laundry.', pattern: /\blaundry\s+chute\b/i },
            { key: 'theater', label: 'Dedicated theater room', title: 'Movie night gets its own room.', pattern: /\b(?:dedicated|exclusive|in-home)\s+theater(?:\s+room)?\b|\btheater\s+room\s+(?:complete|with|behind)\b/i },
            { key: 'swim-spa', label: 'Swim spa / saltwater pool', title: 'Year-round lap swim at home.', pattern: /\b(?:built[- ]in|covered|oversized)\s+swim\s+spa\b|\bsaltwater\s+(?:in[- ]?ground\s+)?pool\b/i },
            { key: 'private-dock', label: 'Private dock', title: 'Step off the yard onto the dock.', pattern: /\b(?:your|a|with|\+)\s+private\s+dock\b/i, note: 'Verify waterfront rights, dock permits, and shoreline rules.' },
            { key: 'koi-pond', label: 'Koi pond', title: 'Comes with its own koi pond.', pattern: /\bkoi\s+pond\b/i },
            { key: 'chicken-coop', label: 'Backyard chicken coop', title: 'Fresh eggs on the property.', pattern: /\bchicken\s+coop\b/i },
        ];
        const speculativeBase = /\b(?:could|potential|future|build|imagine|envision|room for|space for)\b[^.!?]{0,65}$/i;
        const speculativePrivate = /\b(?:could|potential|future|build|imagine|envision|ideal for|room for|space for|double as|add a|transform|possibilities|opportunities|perfect for a|turn\b[^.!?]{0,20}\binto|ready for|wired for|support|near|close to|minutes away|steps away|community|clubhouse|lodge|hoa|neighborhood amenities)\b[^.!?]{0,135}$/i;
        for (const rule of rules) {
            if (rule.islandOnly && property.city !== 'Hat Island' && !/\bon private Hat Island\b/i.test(description)) continue;
            const match = rule.pattern.exec(description);
            if (!match) continue;
            const guard = rule.allowCommunity ? speculativeBase : speculativePrivate;
            const lookback = rule.allowCommunity ? 90 : 140;
            if (guard.test(description.slice(Math.max(0, match.index - lookback), match.index))) continue;
            // Quote the sentence containing the actual clue, with enough local
            // context for inspection. Trim long marketing sentences on both ends.
            const before = description.slice(0, match.index);
            const sentenceStart = Math.max(before.lastIndexOf('. '), before.lastIndexOf('! '), before.lastIndexOf('? '));
            let start = Math.max(sentenceStart < 0 ? 0 : sentenceStart + 2, match.index - 90);
            if (start > 0 && start !== sentenceStart + 2) {
                const wordStart = description.indexOf(' ', start);
                if (wordStart >= 0 && wordStart < match.index) start = wordStart + 1;
            }
            const after = description.slice(match.index + match[0].length);
            const stop = after.search(/[.!?](?:\s|$)/);
            let end = Math.min(description.length, match.index + match[0].length + (stop < 0 ? after.length : stop + 1), match.index + match[0].length + 180);
            if (end < description.length && !/[.!?]$/.test(description.slice(0, end))) {
                const wordEnd = description.lastIndexOf(' ', end);
                if (wordEnd > match.index + match[0].length) end = wordEnd;
            }
            return { key: rule.key, label: rule.label, title: rule.title, note: rule.note || '', evidence: description.slice(start, end).trim(), leadingTrim: start > 0 && start !== sentenceStart + 2, trailingTrim: end < description.length && !/[.!?]$/.test(description.slice(0, end)) };
        }
        return null;
    }

    function selectOddFinds(properties) {
        const counts = new Map();
        const finds = [];
        for (const property of properties) {
            const cached = oddFindsCache.get(property.id);
            const feature = cached && cached.description === property.description && cached.city === property.city
                ? cached.feature : classifyOddFind(property);
            if (!cached || cached.description !== property.description || cached.city !== property.city) oddFindsCache.set(property.id, { description: property.description, city: property.city, feature });
            if (!feature || (counts.get(feature.key) || 0) >= 3) continue;
            counts.set(feature.key, (counts.get(feature.key) || 0) + 1);
            finds.push({ property, feature });
        }
        return finds;
    }

    function rotateOddFindsForMonth(finds, { date = new Date(), limit = 12 } = {}) {
        const year = date.getFullYear();
        const month = date.getMonth();
        const monthKey = `${year}-${String(month + 1).padStart(2, '0')}`;
        const monthLabel = date.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
        if (!Array.isArray(finds) || finds.length === 0 || limit <= 0 || finds.length <= limit) {
            return { items: Array.isArray(finds) ? finds.slice() : [], total: Array.isArray(finds) ? finds.length : 0, rotated: false, monthLabel, monthKey };
        }
        const byKey = new Map();
        for (const item of finds) {
            const list = byKey.get(item.feature.key) || [];
            list.push(item);
            byKey.set(item.feature.key, list);
        }
        const sortedKeys = Array.from(byKey.keys()).sort();
        for (const key of sortedKeys) {
            byKey.get(key).sort((a, b) => String(a.property.id).localeCompare(String(b.property.id)));
        }
        const interleaved = [];
        let round = 0;
        while (interleaved.length < finds.length) {
            let added = false;
            for (const key of sortedKeys) {
                const list = byKey.get(key);
                if (round < list.length) {
                    interleaved.push(list[round]);
                    added = true;
                }
            }
            if (!added) break;
            round += 1;
        }
        const monthIndex = year * 12 + month;
        const offset = (monthIndex * limit) % interleaved.length;
        const selectedIds = new Set();
        for (let i = 0; i < limit; i++) {
            selectedIds.add(interleaved[(offset + i) % interleaved.length].property.id);
        }
        const items = finds.filter(item => selectedIds.has(item.property.id));
        return { items, total: finds.length, rotated: true, monthLabel, monthKey };
    }

    function renderOddFinds() {
        const allOddFinds = selectOddFinds(filteredProperties);
        const rotation = rotateOddFindsForMonth(allOddFinds, { limit: ODD_MONTHLY_BATCH_SIZE });
        currentOddFinds = showAllOddFinds ? allOddFinds : rotation.items;
        if (rotation.rotated && !showAllOddFinds) {
            oddFindsCount.textContent = `${rotation.monthLabel} picks · showing ${currentOddFinds.length} of ${allOddFinds.length} odd finds`;
        } else {
            oddFindsCount.textContent = `${currentOddFinds.length} odd find${currentOddFinds.length === 1 ? '' : 's'} in your results`;
        }
        if (oddRotationLabel) {
            oddRotationLabel.textContent = rotation.rotated
                ? (showAllOddFinds ? `Showing all matching odd finds · rotates monthly` : `Rotates automatically on the 1st · your filters and sort apply`)
                : `Your filters and sort apply.`;
        }
        if (btnOddToggleAll) {
            btnOddToggleAll.classList.toggle('hidden', !rotation.rotated);
            btnOddToggleAll.textContent = showAllOddFinds
                ? `Monthly picks (${rotation.items.length})`
                : `Show all (${allOddFinds.length})`;
            btnOddToggleAll.setAttribute('aria-pressed', String(showAllOddFinds));
        }
        oddFindsEmpty.classList.toggle('hidden', currentOddFinds.length > 0);
        btnOddSurprise.disabled = currentOddFinds.length === 0;
        oddFindsGrid.replaceChildren();
        const fragment = document.createDocumentFragment();
        currentOddFinds.forEach(({ property: p, feature }) => {
            const card = document.createElement('article');
            card.className = 'odd-find-card';
            const address = escapeHtml(p.address);
            const photo = safePhotoSrc(p.photos?.[0] || '', 600);
            const monthly = calculateEstimatedMonthly(p.price, p.hoa);
            card.innerHTML = `
                <button type="button" class="odd-photo odd-open-details" data-id="${escapeHtml(p.id)}" aria-label="Open listing for ${address}, ${escapeHtml(p.city)}">
                    <img src="${photo}" alt="${address}" loading="lazy" decoding="async" width="600" height="400" data-photo-fallback="1">
                    <span class="odd-feature-label">${escapeHtml(feature.label)}</span>
                </button>
                <div class="odd-card-body">
                    <h3>${escapeHtml(feature.title)}</h3>
                    <div class="odd-price mono">$${p.price.toLocaleString()} <span>${listingPpsqft(p)}</span></div>
                    <p class="odd-monthly mono">Est. $${monthly.total.toLocaleString()}/mo${hasListingMetric(p, 'hoa') ? '' : '*'}</p>
                    <p class="odd-address"><strong>${address}</strong><br>${escapeHtml(p.city)}, WA ${escapeHtml(p.zip || '')}</p>
                    <a class="listing-source-link" href="${safeUrl(p.url)}" target="_blank" rel="noopener noreferrer" aria-label="View home on Realtor.com ↗ · ${address} (opens in a new tab)">View home on Realtor.com ↗</a>
                    <p class="odd-specs">${listingMetric(p, 'beds')} beds · ${listingMetric(p, 'baths')} baths · ${listingMetric(p, 'sqft')} sqft · Built ${listingMetric(p, 'year_built')}<br>${hasListingMetric(p, 'lot_sqft') ? `${(p.lot_sqft / 43560).toFixed(2)} ac lot` : 'Lot unknown'} · ${hasListingMetric(p, 'garage') ? listingMetric(p, 'garage', '-car garage') : 'Garage unknown'} · ${listingHoa(p)}</p>
                    <div class="odd-evidence"><span>From the listing</span><blockquote>“${feature.leadingTrim ? '…' : ''}${escapeHtml(feature.evidence)}${feature.trailingTrim ? '…' : ''}”</blockquote></div>
                    ${feature.note ? `<p class="odd-feature-note">${escapeHtml(feature.note)}</p>` : ''}
                    <div class="odd-card-actions"><label class="compare-checkbox-label"><input type="checkbox" class="compare-check" data-id="${escapeHtml(p.id)}" aria-label="Compare ${address}" ${comparisonSet.has(p.id) ? 'checked' : ''}><span>Compare</span></label><button class="btn btn-secondary btn-sm odd-open-details" data-id="${escapeHtml(p.id)}">Take a look ↗</button></div>
                </div>`;
            fragment.appendChild(card);
        });
        oddFindsGrid.appendChild(fragment);
    }

    function openMobileSidebar() {
        if (appSidebar) {
            appSidebar.inert = false;
            appSidebar.classList.add('mobile-open');
        }
        if (sidebarBackdrop) sidebarBackdrop.classList.remove('hidden');
    }

    function closeMobileSidebar() {
        if (appSidebar) {
            const mobile = window.matchMedia('(max-width: 768px)').matches;
            if (mobile && appSidebar.contains(document.activeElement)) btnMobileFilters?.focus();
            appSidebar.classList.remove('mobile-open');
            appSidebar.inert = mobile;
        }
        if (sidebarBackdrop) sidebarBackdrop.classList.add('hidden');
    }

    // -------------------------------------------------------------------------
    // View Switcher
    // -------------------------------------------------------------------------
    function focusGridTab() {
        const grid = viewControls.find(control => control.mode === 'grid');
        (window.innerWidth <= 768 ? grid.mobile : grid.tab).focus();
    }

    function setViewMode(mode, shouldRenderView = true) {
        if (!viewControls.some(control => control.mode === mode)) return;
        if (draftArea) toggleDrawing(false);
        activeView = mode;
        workspaceTitle.textContent = ({
            deals: 'Top deals', analytics: 'Market analytics', odd: 'Odd finds'
        })[mode] || 'Washington homes';
        // Hidden map bounds must not silently restrict a listings-only search.
        const clearMapBounds = !isMapVisible() && filterState.mapBoundsOnly;
        if (clearMapBounds) {
            clearTimeout(mapBoundsDebounceTimer);
            filterState.mapBoundsOnly = false;
            if (mapBoundsFilterToggle) mapBoundsFilterToggle.checked = false;
        }
        for (const { mode: key, tab, mobile } of viewControls) {
            const selected = key === mode;
            tab.classList.toggle('active', selected);
            tab.setAttribute('aria-selected', String(selected));
            tab.tabIndex = selected ? 0 : -1;
            mobile.classList.toggle('active', selected);
            mobile.setAttribute('aria-pressed', String(selected));
        }
        workspaceViewport.className = `workspace-viewport view-${mode}`;
        if (shouldRenderView && (mode === 'grid' || mode === 'split') && galleryDirty && !clearMapBounds) {
            renderGalleryCards(galleryNeedsReset);
            galleryDirty = galleryNeedsReset = false;
        }

        if (shouldRenderView && !clearMapBounds) {
            if (mode === 'deals') renderDealsView();
            if (mode === 'analytics') renderAnalytics();
            if (mode === 'odd') renderOddFinds();
        }

        if (isMapVisible()) {
            initMap();
            if (map) requestAnimationFrame(() => map.invalidateSize({ debounceMoveend: true }));
            // Flush marker updates that were skipped while the map was hidden.
            if (mapMarkersDirty) {
                mapMarkersDirty = false;
                updateMapMarkers(filteredProperties);
            }
        }

        if (clearMapBounds) applyFilters();
        syncStateToUrl();
    }

    function setupMapResize() {
        const divider = document.getElementById('map-resize-handle');
        const mapPanel = document.getElementById('map-container-wrapper');
        const stacked = window.matchMedia('(max-width: 768px)');
        let dragPointer = null;
        let resizeFrame = null;
        let listingShare;
        let resized = false;
        const updateShare = (value, manual = true) => {
            resized = manual;
            listingShare = Math.max(30, Math.min(75, value));
            workspaceViewport.style.setProperty('--listing-share', `${listingShare}%`);
            divider.setAttribute('aria-valuenow', String(Math.round(listingShare)));
            divider.setAttribute('aria-valuetext', `Listings ${Math.round(listingShare)}%, map ${100 - Math.round(listingShare)}%`);
        };
        const updateOrientation = () => {
            divider.setAttribute('aria-orientation', stacked.matches ? 'horizontal' : 'vertical');
            if (!resized) updateShare(stacked.matches ? 46 : 58, false);
        };
        updateOrientation();
        listenMedia(stacked, updateOrientation);
        divider.addEventListener('pointerdown', (event) => {
            if (event.button !== 0 || activeView !== 'split') return;
            event.preventDefault();
            divider.focus();
            dragPointer = event.pointerId;
            divider.setPointerCapture(dragPointer);
            workspaceViewport.classList.add('resizing-map');
        });
        divider.addEventListener('pointermove', (event) => {
            if (event.pointerId !== dragPointer) return;
            const bounds = workspaceViewport.getBoundingClientRect();
            const position = stacked.matches ? event.clientY - bounds.top : event.clientX - bounds.left;
            const size = stacked.matches ? bounds.height : bounds.width;
            if (size > 0) updateShare(position / size * 100);
        });
        const stopDrag = () => {
            dragPointer = null;
            workspaceViewport.classList.remove('resizing-map');
        };
        divider.addEventListener('pointerup', stopDrag);
        divider.addEventListener('pointercancel', stopDrag);
        divider.addEventListener('lostpointercapture', stopDrag);
        divider.addEventListener('keydown', (event) => {
            const decrease = stacked.matches ? 'ArrowUp' : 'ArrowLeft';
            const increase = stacked.matches ? 'ArrowDown' : 'ArrowRight';
            if (![decrease, increase, 'Home', 'End'].includes(event.key)) return;
            event.preventDefault();
            updateShare(event.key === 'Home' ? 30 : event.key === 'End' ? 75 : listingShare + (event.key === increase ? 5 : -5));
        });
        // Leaflet needs its viewport updated when the divider changes either pane.
        const resizeMap = () => {
            if (!map || !isMapVisible() || resizeFrame !== null) return;
            resizeFrame = requestAnimationFrame(() => {
                resizeFrame = null;
                map.invalidateSize({ debounceMoveend: true });
            });
        };
        if (typeof ResizeObserver === 'function') new ResizeObserver(resizeMap).observe(mapPanel);
        else window.addEventListener('resize', resizeMap);
    }

    // -------------------------------------------------------------------------
    // Reset Filters
    // -------------------------------------------------------------------------
    function resetAllFilters(silent = false) {
        const isSilent = silent === true;
        if (draftArea) toggleDrawing(false);
        Object.assign(filterState, FILTER_DEFAULTS);
        if (activePresetLabel) activePresetLabel.textContent = 'Saved searches';
        syncActivePresetUI(null);
        syncFilterControls();
        if (!isSilent) {
            applyFilters();
            showToast("Filters reset to default.");
        }
    }

    // -------------------------------------------------------------------------
    // Instant Client-Side CSV Export (Works 100% on GitHub Pages & Localhost)
    // -------------------------------------------------------------------------
    function sanitizeCsvText(val) {
        let s = String(val ?? '').replace(/"/g, '""').replace(/\r?\n/g, ' ');
        if (/^[=+\-@\t\r]/.test(s)) {
            s = `'${s}`;
        }
        return `"${s}"`;
    }

    function validateBackup(data) {
        const record = value => value && typeof value === 'object' && !Array.isArray(value);
        if (data?.format !== 'whs-research-v1' || !record(data.homes) || !Array.isArray(data.searches)) throw Error();
        const fields = {
            favorite: v => typeof v === 'boolean',
            stage: validStage,
            internet: Internet.valid,
            hidden: v => typeof v === 'boolean',
            rating: v => Number.isInteger(v) && v >= 0 && v <= 5,
            user_notes: v => typeof v === 'string'
        };
        for (const [id, values] of Object.entries(data.homes)) {
            if (!/^prop_[a-zA-Z0-9_-]+$/.test(id) || !record(values)) throw Error();
            for (const [key, value] of Object.entries(values)) {
                if (!Object.prototype.hasOwnProperty.call(fields, key) || !fields[key](value)) throw Error();
            }
        }
        const searches = data.searches.map(item => {
            if (typeof item?.name !== 'string' || !item.name.trim() || item.name.length > 80 || !record(item.state)) throw Error();
            return { name: item.name, state: normalizeFilterState(item.state) };
        });
        return { homes: data.homes, searches };
    }

    function setupResearchBackup() {
        const input = document.getElementById('backup-file');
        const message = document.getElementById('backup-message');
        const readSearches = () => JSON.parse(localStorage.getItem(STORAGE_PRESETS_KEY) || '[]');
        document.getElementById('save-backup').addEventListener('click', () => {
            try {
                const data = { format: 'whs-research-v1', homes: getUserDataRegistry(), searches: readSearches() };
                validateBackup(data);
                const link = document.createElement('a');
                link.href = URL.createObjectURL(new Blob([JSON.stringify(data)], { type: 'application/json' }));
                link.download = `washington-research-${new Date().toISOString().slice(0, 10)}.json`;
                document.body.append(link);
                link.click();
                link.remove();
                setTimeout(() => URL.revokeObjectURL(link.href), 30000);
                message.textContent = 'Backup prepared. Keep the downloaded file private.';
            } catch (_) { message.textContent = 'Unable to read your browser research.'; }
        });
        document.getElementById('load-backup').addEventListener('click', () => input.click());
        input.addEventListener('change', async () => {
            const file = input.files[0];
            input.value = '';
            if (!file || API_WRITES_ENABLED) return;
            let backup;
            try {
                if (file.size > 16 * 1024 * 1024) throw Error();
                backup = validateBackup(JSON.parse(await file.text()));
            } catch (_) {
                message.textContent = 'Choose a valid Washington Home Search backup under 16 MB.';
                return;
            }
            const entries = Object.entries(backup.homes);
            const merged = { ...getUserDataRegistry() };
            const overlap = entries.filter(([id]) => merged[id]).length;
            if (!confirm(`Merge research for ${entries.length} homes and ${backup.searches.length} saved searches? Incoming fields take priority for ${overlap} existing homes. Other research stays intact. The page will reload.`)) {
                message.textContent = 'Restore cancelled.';
                return;
            }
            for (const [id, values] of entries) merged[id] = { ...merged[id], ...values };
            try {
                const raw = localStorage.getItem(STORAGE_PRESETS_KEY);
                const searches = readSearches();
                const seen = new Set(searches.map(item => JSON.stringify([item.name, normalizeFilterState(item.state)])));
                for (const item of backup.searches) {
                    const key = JSON.stringify([item.name, item.state]);
                    if (!seen.has(key)) searches.push(item);
                    seen.add(key);
                }
                localStorage.setItem(STORAGE_PRESETS_KEY, JSON.stringify(searches));
                try {
                    localStorage.setItem(STORAGE_USER_DATA_KEY, JSON.stringify(merged));
                } catch (error) {
                    if (raw === null) localStorage.removeItem(STORAGE_PRESETS_KEY);
                    else localStorage.setItem(STORAGE_PRESETS_KEY, raw);
                    throw error;
                }
                location.reload();
            } catch (_) { message.textContent = 'Restore failed. Check available browser storage.'; }
        });
    }

    function exportCsv() {
        if (!filteredProperties.length) {
            showToast("No matching properties to export.", "error");
            return;
        }

        const headers = [
            "Property ID", "Address", "City", "State", "Zip Code",
            "Price ($)", "Bedrooms", "Bathrooms", "Living SqFt", "Lot Size (sqft)",
            "Lot Size (acres)", "Price/SqFt ($)", "Year Built", "HOA Monthly ($)",
            "Garage Spaces", "Smart Score", "Deal Score", "User Rating", "Shortlist",
            "Progress Stage", "Private Notes", "Internet Check",
            "Latitude", "Longitude", "Listing URL"
        ];

        const rows = [headers];

        filteredProperties.forEach(p => {
            const ppsqftValue = listingPpsqftValue(p);
            const ppsqft = ppsqftValue === null ? '' : Math.round(ppsqftValue);
            const acres = (p.lot_sqft / 43560).toFixed(3);
            const deal = computeExecutiveDealEvaluation(p);
            const net = p._internet;
            const netText = net
                ? `${Internet.names[net.result]} · ${net.provider} (${net.tech})${net.down ? ` ${net.down}/${net.up || '?'} Mbps` : ''} · ${net.day}`
                : '';

            rows.push([
                sanitizeCsvText(p.id),
                sanitizeCsvText(p.address),
                sanitizeCsvText(p.city),
                sanitizeCsvText(p.state),
                sanitizeCsvText(p.zip || ''),
                p.price,
                hasListingMetric(p, 'beds') ? p.beds : '',
                hasListingMetric(p, 'baths') ? p.baths : '',
                hasListingMetric(p, 'sqft') ? p.sqft : '',
                hasListingMetric(p, 'lot_sqft') ? p.lot_sqft : '',
                hasListingMetric(p, 'lot_sqft') ? acres : '',
                hasListingMetric(p, 'sqft') && p.sqft > 0 ? ppsqft : '',
                hasListingMetric(p, 'year_built') ? p.year_built : '',
                hasListingMetric(p, 'hoa') ? p.hoa : '',
                hasListingMetric(p, 'garage') ? p.garage : '',
                p._score?.total ?? '',
                deal?.dealScore ?? '',
                p.rating || 0,
                p.favorite ? "Yes" : "No",
                sanitizeCsvText(p._stage || ''),
                sanitizeCsvText(p.user_notes || ''),
                sanitizeCsvText(netText),
                p.latitude || '',
                p.longitude || '',
                sanitizeCsvText(p.url || '')
            ]);
        });

        const csvContent = '\ufeff' + rows.map(r => r.join(',')).join('\n');
        const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.setAttribute('href', url);
        link.setAttribute('download', `washington_properties_export_${new Date().toISOString().slice(0, 10)}.csv`);
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        setTimeout(() => URL.revokeObjectURL(url), 30000);

        showToast(`Exported ${filteredProperties.length} listings to CSV!`);
    }

    // -------------------------------------------------------------------------
    // Live Scraper Progress
    // -------------------------------------------------------------------------
    function openScraperModal() {
        if (!scraperModal) {
            showToast("Live scraper controls are unavailable in this build.", "error");
            return;
        }

        if (!scraperAvailable) {
            if (btnStartLiveScrape) btnStartLiveScrape.disabled = true;
            if (scraperStatusText) scraperStatusText.textContent = "Python backend required for live scans";
            if (scraperPctText) scraperPctText.textContent = "STATIC";
            if (scraperTerminal) {
                scraperTerminal.innerHTML = `
                    <div class="term-line info">&gt; GitHub Pages is serving a historical listing snapshot; verify availability at the source.</div>
                    <div class="term-line">&gt; Automated refresh requires express written permission from the data provider.</div>
                `;
            }
        } else if (btnStartLiveScrape) {
            btnStartLiveScrape.disabled = false;
        }

        scraperModal.classList.remove('hidden');
    }

    async function startLiveScrapingJob() {
        if (!scraperAvailable) {
            openScraperModal();
            return;
        }

        btnStartLiveScrape.disabled = true;
        scraperStatusText.textContent = "Connecting to scraper backend...";

        try {
            const payload = {
                location: filterState.city !== 'all' ? filterState.city : "Washington",
                price_min: filterState.minPrice,
                price_max: filterState.maxPrice,
                sqft_min: filterState.minSqft,
                sqft_max: filterState.maxSqft,
                beds_min: filterState.minBeds,
                baths_min: filterState.minBaths,
                lot_size_min: filterState.minLot,
                garage_min: filterState.minGarage,
                year_built_min: filterState.minYear,
                hoa_max: filterState.maxHoa
            };

            const res = await fetch('/api/search', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });

            if (!res.ok) {
                const err = await res.json();
                throw new Error(err.detail || "Scraper backend unavailable.");
            }

            showToast("Live scraper started in background!");
            startScraperPolling();
        } catch (e) {
            console.warn("Scraper backend message:", e);
            scraperStatusText.textContent = "Live scraper runs via local Python backend (python app.py).";
            scraperTerminal.innerHTML += `<div class="term-line info">&gt; Live refresh requires permission from the data provider. Currently displaying ${allProperties.length} saved listings; verify current availability.</div>`;
            btnStartLiveScrape.disabled = false;
        }
    }

    function startScraperPolling() {
        if (scraperPollTimer) clearInterval(scraperPollTimer);

        scraperPollTimer = setInterval(async () => {
            try {
                const res = await fetch('/api/status');
                if (!res.ok) return;
                const status = await res.json();

                scraperProgressFill.style.width = `${status.progress}%`;
                scraperPctText.textContent = `${status.progress}%`;
                scraperStatusText.textContent = status.message;

                if (status.logs && status.logs.length > 0) {
                    scraperTerminal.innerHTML = status.logs.map(line => {
                        let cls = 'term-line';
                        if (line.includes('[MATCH]')) cls += ' match';
                        else if (line.includes('Error') || line.includes('[ERROR]')) cls += ' error';
                        else if (line.includes('Starting') || line.includes('Completed') || line.includes('Merged')) cls += ' info';
                        return `<div class="${cls}">&gt; ${escapeHtml(line)}</div>`;
                    }).join('');
                    scraperTerminal.scrollTop = scraperTerminal.scrollHeight;
                }

                if (!status.is_active && status.progress >= 100) {
                    clearInterval(scraperPollTimer);
                    scraperPollTimer = null;
                    btnStartLiveScrape.disabled = false;
                    showToast(status.message?.toLowerCase().includes('error') ? 'Refresh stopped. Existing listings were retained.' : 'Refresh finished. Updating saved listings…', status.message?.toLowerCase().includes('error') ? 'error' : 'info');
                    await loadProperties();
                }
            } catch (e) {
                console.warn("Polling error:", e);
            }
        }, 1000);
    }

    // -------------------------------------------------------------------------
    // Event Listeners Binding
    // -------------------------------------------------------------------------
    function setupDialogFocus() {
        const layers = [...document.querySelectorAll('.modal-backdrop'), propertyDetailDrawer, appSidebar];
        const opened = [];
        const returnFocus = new WeakMap();
        const inertRoots = new Map();
        const mobileDrawer = window.matchMedia('(max-width: 768px)');
        const isModal = layer => layer !== propertyDetailDrawer || mobileDrawer.matches;
        const syncInert = () => {
            inertRoots.forEach((value, node) => { node.inert = value; });
            inertRoots.clear();
            const top = opened[opened.length - 1];
            propertyDetailDrawer.setAttribute('aria-modal', String(mobileDrawer.matches));
            if (!top || !isModal(top)) return;
            let branch = top;
            while (branch.parentElement && branch !== document.body) {
                for (const sibling of branch.parentElement.children) {
                    if (sibling === branch || sibling === drawerBackdrop || sibling === sidebarBackdrop
                        || sibling === toastContainer || ['SCRIPT', 'LINK', 'STYLE'].includes(sibling.tagName)) continue;
                    inertRoots.set(sibling, sibling.inert);
                    sibling.inert = true;
                }
                branch = branch.parentElement;
            }
        };
        const focusables = layer => [...layer.querySelectorAll('button, a[href], input, select, textarea, [tabindex="0"]')]
            .filter(el => !el.disabled && el.getClientRects().length);
        const focusInitial = layer => {
            if (layer === propertyDetailDrawer || layer === appSidebar) {
                layer.focus({ preventScroll: true });
            } else {
                (focusables(layer)[0] || layer).focus();
            }
        };
        listenMedia(mobileDrawer, () => {
            syncInert();
            const top = opened[opened.length - 1];
            if (top && isModal(top) && !top.contains(document.activeElement)) focusInitial(top);
        });
        syncInert();
        const observer = new MutationObserver(records => {
            for (const { target } of records) {
                const index = opened.indexOf(target);
                const visible = target === appSidebar ? target.classList.contains('mobile-open')
                    && window.matchMedia('(max-width: 768px)').matches : !target.classList.contains('hidden');
                if (visible && index < 0) {
                    returnFocus.set(target, document.activeElement);
                    opened.push(target);
                    syncInert();
                    if (!target.contains(document.activeElement)) focusInitial(target);
                } else if (!visible && index >= 0) {
                    const wasTop = index === opened.length - 1;
                    opened.splice(index, 1);
                    syncInert();
                    const previous = returnFocus.get(target);
                    if (wasTop && previous?.isConnected && previous.getClientRects().length
                        && (!opened.length || opened[opened.length - 1].contains(previous))) previous.focus();
                }
            }
        });
        layers.filter(Boolean).forEach(layer => observer.observe(layer, { attributes: true, attributeFilter: ['class'] }));
        document.addEventListener('keydown', event => {
            if (document.getElementById?.('home-tour')?.open) return;
            const top = opened[opened.length - 1];
            if (!top) return;
            if (event.key === 'Tab' && isModal(top)) {
                const items = focusables(top);
                if (!items.length) return;
                if (!top.contains(document.activeElement)
                    || (event.shiftKey && (document.activeElement === items[0] || document.activeElement === top))
                    || (!event.shiftKey && document.activeElement === items[items.length - 1])) {
                    event.preventDefault();
                    (event.shiftKey ? items[items.length - 1] : items[0]).focus();
                }
            } else if (event.key === 'Escape') {
                event.preventDefault();
                event.stopImmediatePropagation();
                if (top === propertyDetailDrawer) closePropertyDrawer();
                else if (top === appSidebar) closeMobileSidebar();
                else if (top === cmdPaletteModal) closeCommandPalette();
                else top.classList.add('hidden');
            }
        }, true);
    }

    const openTour = createHomeTour({
        results: () => filteredProperties,
        snapshot: () => allProperties,
        evaluateDeal: computeExecutiveDealEvaluation,
        payment: p => calculateEstimatedMonthly(p.price, p.hoa).total,
        currentPhoto: id => activePhotoIndices[id] || 0,
        isCompared: id => comparisonSet.has(id),
        toggleComparison, toggleFavorite, openPropertyDrawer, listingMetric,
        listingPpsqftValue, hasListingMetric, applySafeImgSrc, preloadAdjacentPhoto,
        preloadPhoto: (url, width = 0) => cachePreloadedPhoto(safePhotoSrc(url, width)),
        fmtInt
    });

    function setupEventListeners() {
        tourStart.addEventListener('click', () => openTour());
        // Search Input
        if (searchInput) {
            searchInput.addEventListener('input', (e) => {
                const val = e.target.value;
                filterState.search = val;
                if (clearSearchBtn) clearSearchBtn.classList.toggle('hidden', !val);

                clearTimeout(searchDebounceTimer);
                searchDebounceTimer = setTimeout(applyFilters, 150);
            });
        }

        if (clearSearchBtn) {
            clearSearchBtn.addEventListener('click', () => {
                if (searchInput) searchInput.value = '';
                filterState.search = '';
                clearSearchBtn.classList.add('hidden');
                applyFilters();
            });
        }

        window.addEventListener('hashchange', () => { loadStateFromUrl(); applyFilters(); });
        document.getElementById('btn-payment-settings')?.addEventListener('click', () => {
            const property = getPropertyById(selectedPropId) || filteredProperties[0] || allProperties[0];
            if (property) openMortgageEstimator(property.id);
        });

        document.getElementById('city-order').addEventListener('change', renderAnalytics);
        document.querySelector('.drawer-jumps').addEventListener('click', event => {
            const section = event.target.closest('[data-section]')?.dataset.section;
            if (!section) return;
            const target = document.getElementById('drawer-' + section);
            target.scrollIntoView({ block: 'start' });
            if (section === 'notes') drawerNotesTextarea.focus({ preventScroll: true });
            else {
                target.tabIndex = -1;
                target.focus({ preventScroll: true });
            }
        });
        document.getElementById('city-distribution-list').addEventListener('click', event => {
            const city = event.target.closest('button[data-city]')?.dataset.city;
            if (!city) return;
            filterState.city = citySelect.value = city;
            setViewMode('grid', false);
            applyFilters();
            focusGridTab();
        });

        // City Selector
        if (citySelect) {
            citySelect.addEventListener('change', (e) => {
                filterState.city = e.target.value;
                applyFilters();
            });
        }

        let sliderRafId = null;
        function finishSliderChange() {
            if (sliderRafId !== null) {
                cancelAnimationFrame(sliderRafId);
                sliderRafId = null;
            }
            applyFilters(true, true);
        }
        function scheduleSliderUpdate() {
            if (sliderRafId !== null) return;
            sliderRafId = requestAnimationFrame(() => {
                sliderRafId = null;
                applyFilters(true, false);
            });
        }

        function bindDualRange(minEl, maxEl, displayEl, minKey, maxKey, gap, zMid, format) {
            if (!minEl || !maxEl) return;
            const handle = (isMin) => {
                let min = parseInt(minEl.value, 10);
                let max = parseInt(maxEl.value, 10);
                if (isMin && min > max - gap) { min = max - gap; minEl.value = min; }
                else if (!isMin && max < min + gap) { max = min + gap; maxEl.value = max; }
                filterState[minKey] = min;
                filterState[maxKey] = max;
                if (displayEl) displayEl.textContent = format(min, max);
                minEl.style.zIndex = min > zMid ? '3' : '2';
                updateDualRangeTracks();
                scheduleSliderUpdate();
            };
            minEl.addEventListener('input', () => handle(true));
            maxEl.addEventListener('input', () => handle(false));
            minEl.addEventListener('change', finishSliderChange);
            maxEl.addEventListener('change', finishSliderChange);
        }

        bindDualRange(priceMinSlider, priceMaxSlider, priceRangeDisplay, 'minPrice', 'maxPrice', 10000, 500000,
            (min, max) => `$${Math.round(min / 1000)}k – $${Math.round(max / 1000)}k`);
        bindDualRange(sqftMinSlider, sqftMaxSlider, sqftRangeDisplay, 'minSqft', 'maxSqft', 100, 2400,
            (min, max) => `${min.toLocaleString()} – ${max >= FILTER_DEFAULTS.maxSqft ? '6,000+' : max.toLocaleString()} sqft`);

        function bindPillGroup(group, attr, stateKey, parse) {
            if (!group) return;
            group.addEventListener('click', (e) => {
                const btn = e.target.closest('.pill-btn');
                if (!btn) return;
                group.querySelectorAll('.pill-btn').forEach(b => {
                    const active = b === btn;
                    b.classList.toggle('active', active);
                    b.setAttribute('aria-pressed', String(active));
                });
                filterState[stateKey] = parse(btn.getAttribute(attr));
                applyFilters();
            });
        }
        bindPillGroup(bedsPillGroup, 'data-beds', 'minBeds', v => parseInt(v, 10));
        bindPillGroup(bathsPillGroup, 'data-baths', 'minBaths', v => parseFloat(v));
        bindPillGroup(garagePillGroup, 'data-garage', 'minGarage', v => parseInt(v, 10));

        // HOA Slider
        changeFilter.addEventListener('change', () => {
            filterState.change = changeFilter.value;
            applyFilters();
        });
        monthlyLimit.addEventListener('input', () => {
            filterState.maxMonthly = Math.max(0, Math.min(99999, Math.floor(monthlyLimit.valueAsNumber || 0)));
            applyFilters();
        });
        monthlyLimit.addEventListener('change', () => { monthlyLimit.value = filterState.maxMonthly || ''; });
        if (hoaSlider) {
            hoaSlider.addEventListener('input', () => {
                const val = parseInt(hoaSlider.value, 10);
                filterState.maxHoa = val;
                if (hoaDisplay) hoaDisplay.textContent = val >= FILTER_DEFAULTS.maxHoa ? 'No Limit' : (val === 0 ? '$0/mo (known dues only)' : `≤ $${val}/mo`);
                scheduleSliderUpdate();
            });
            hoaSlider.addEventListener('change', finishSliderChange);
        }

        // Advanced Accordion Toggle
        if (btnToggleAdvanced && advancedFiltersBody) {
            btnToggleAdvanced.addEventListener('click', () => {
                const isHidden = advancedFiltersBody.classList.contains('hidden');
                advancedFiltersBody.classList.toggle('hidden', !isHidden);
                btnToggleAdvanced.setAttribute('aria-expanded', String(isHidden));
            });
        }

        // Advanced: Lot Slider
        if (lotSlider) {
            lotSlider.addEventListener('input', () => {
                const val = parseInt(lotSlider.value, 10);
                filterState.minLot = val;
                if (lotDisplay) lotDisplay.textContent = val <= 0 ? 'Any Lot' : `${val.toLocaleString()}+ sqft`;
                scheduleSliderUpdate();
            });
            lotSlider.addEventListener('change', finishSliderChange);
        }

        // Advanced: Year Select
        if (yearSelect) {
            yearSelect.addEventListener('change', (e) => {
                filterState.minYear = parseInt(e.target.value, 10);
                applyFilters();
            });
        }

        // Advanced: Max $/sqft Slider
        if (maxPpsqftSlider) {
            maxPpsqftSlider.addEventListener('input', () => {
                const val = parseInt(maxPpsqftSlider.value, 10);
                filterState.maxPpsqft = val;
                if (maxPpsqftDisplay) maxPpsqftDisplay.textContent = val >= 500 ? 'No Limit' : `≤ $${val}/sqft`;
                scheduleSliderUpdate();
            });
            maxPpsqftSlider.addEventListener('change', finishSliderChange);
        }

        // Advanced: Star Rating Filter
        if (ratingFilter) {
            ratingFilter.addEventListener('change', (e) => {
                filterState.minRating = parseInt(e.target.value, 10);
                applyFilters();
            });
        }

        // Shortlist Filter Toggle
        filterHiddenToggle.addEventListener('change', () => {
            filterState.hiddenOnly = filterHiddenToggle.checked;
            if (filterState.hiddenOnly && activeView !== 'grid') setViewMode('grid', false);
            applyFilters();
        });
        if (filterFavoritesToggle) {
            filterFavoritesToggle.addEventListener('change', (e) => {
                filterState.favoritesOnly = e.target.checked;
                applyFilters();
            });
        }
        if (favoritesBadgeBtn && filterFavoritesToggle) {
            favoritesBadgeBtn.addEventListener('click', () => {
                filterFavoritesToggle.checked = !filterFavoritesToggle.checked;
                filterState.hiddenOnly = false;
                filterState.favoritesOnly = filterFavoritesToggle.checked;
                if (filterState.favoritesOnly && activeView !== 'grid') setViewMode('grid', false);
                applyFilters();
            });
        }

        // Broadband Dropdown
        if (broadbandFilter) {
            broadbandFilter.addEventListener('change', (e) => {
                filterState.broadbandType = e.target.value;
                applyFilters();
            });
        }

        // Sort Dropdown
        if (sortDropdown) {
            sortDropdown.addEventListener('change', e => changeSort(e.target.value));
        }

        // Reset Filter Buttons
        if (btnResetFilters) btnResetFilters.addEventListener('click', resetAllFilters);
        if (btnEmptyReset) btnEmptyReset.addEventListener('click', resetAllFilters);

        // Preset Menu
        if (btnPresetsMenu && presetDropdownMenu) {
            btnPresetsMenu.addEventListener('click', (e) => {
                e.stopPropagation();
                setPresetMenuOpen(presetDropdownMenu.classList.contains('hidden'));
            });
            presetBackdrop?.addEventListener('click', () => setPresetMenuOpen(false));
            btnClosePresets?.addEventListener('click', () => setPresetMenuOpen(false, true));
            document.addEventListener('click', (e) => {
                if (!presetDropdownMenu.classList.contains('hidden') && !presetDropdownMenu.contains(e.target) && !btnPresetsMenu.contains(e.target)) {
                    setPresetMenuOpen(false);
                }
            });
            window.addEventListener('resize', () => {
                if (!presetDropdownMenu.classList.contains('hidden')) positionPresetMenu();
            });
            document.addEventListener('keydown', (e) => {
                if (e.key === 'Escape' && !presetDropdownMenu.classList.contains('hidden')) {
                    e.preventDefault();
                    e.stopImmediatePropagation();
                    setPresetMenuOpen(false, true);
                }
            }, true);
            presetDropdownMenu.addEventListener('keydown', (e) => {
                if (e.key === 'Escape') {
                    e.stopPropagation();
                    setPresetMenuOpen(false, true);
                } else if (e.target.tagName !== 'INPUT' && ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) {
                    e.preventDefault();
                    const buttons = [...presetDropdownMenu.querySelectorAll('button')].filter(button => button.getClientRects().length);
                    const index = buttons.indexOf(document.activeElement);
                    const next = e.key === 'Home' ? 0 : e.key === 'End' ? buttons.length - 1
                        : (index + (e.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
                    buttons[next]?.focus();
                } else if (e.key === 'Tab') {
                    setTimeout(() => {
                        if (!presetDropdownMenu.contains(document.activeElement)) setPresetMenuOpen(false);
                    }, 0);
                }
            });

            presetDropdownMenu.querySelectorAll('.dropdown-item[data-preset]').forEach(item => {
                item.addEventListener('click', () => {
                    const presetKey = item.getAttribute('data-preset');
                    setPresetMenuOpen(false, true);

                    const builtinPresets = {
                        'best-value': { maxPpsqft: 275, sortBy: 'price_per_sqft_asc' },
                        'large-lots': { minLot: 8000, sortBy: 'lot_desc' },
                        'three-garage': { minGarage: 3 },
                        'low-hoa': { maxHoa: 25 },
                        'newer-homes': { minYear: 2000, sortBy: 'year_desc' }
                    };
                    if (presetKey === 'all') {
                        resetAllFilters();
                        syncActivePresetUI('all');
                    } else if (builtinPresets[presetKey]) {
                        resetAllFilters(true);
                        Object.assign(filterState, builtinPresets[presetKey]);
                        syncFilterControls();
                        applyFilters();
                        const labelText = item.querySelector('.preset-item-label')?.textContent || item.textContent;
                        if (activePresetLabel) activePresetLabel.textContent = labelText.trim();
                        syncActivePresetUI(presetKey);
                    }
                });
            });
        }

        if (btnSaveCurrentPreset) {
            btnSaveCurrentPreset.addEventListener('click', (e) => {
                e.stopPropagation();
                const saveForm = document.getElementById('preset-save-form');
                saveForm?.classList.remove('hidden');
                btnSaveCurrentPreset.classList.add('hidden');
                const nameInput = document.getElementById('preset-name');
                nameInput?.focus();
                saveForm?.scrollIntoView({ block: 'nearest' });
            });
        }
        document.getElementById('preset-save-form')?.addEventListener('submit', (event) => {
            event.preventDefault();
            saveCurrentPreset();
        });
        document.getElementById('btn-cancel-preset-save')?.addEventListener('click', () => {
            document.getElementById('preset-save-form').classList.add('hidden');
            btnSaveCurrentPreset.classList.remove('hidden');
            btnSaveCurrentPreset.focus();
        });

        // Density Switcher
        if (btnDensityToggle) btnDensityToggle.addEventListener('click', toggleDensity);

        // Command Palette Trigger & Input
        if (btnOpenCmdPalette) btnOpenCmdPalette.addEventListener('click', openCommandPalette);
        if (cmdPaletteInput) {
            cmdPaletteInput.addEventListener('input', (e) => renderCommandPaletteResults(e.target.value));
            cmdPaletteInput.addEventListener('keydown', (e) => {
                const items = Array.from(cmdPaletteResults.querySelectorAll('.cmd-item'));
                if (!items.length) return;
                let currentIdx = items.findIndex(item => item.classList.contains('selected'));
                if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                    e.preventDefault();
                    if (currentIdx >= 0) {
                        items[currentIdx].classList.remove('selected');
                        items[currentIdx].setAttribute('aria-selected', 'false');
                    }
                    currentIdx = e.key === 'ArrowDown'
                        ? (currentIdx + 1) % items.length
                        : (currentIdx - 1 + items.length) % items.length;
                    items[currentIdx].classList.add('selected');
                    items[currentIdx].setAttribute('aria-selected', 'true');
                    items[currentIdx].scrollIntoView({ block: 'nearest' });
                } else if (e.key === 'Enter') {
                    e.preventDefault();
                    if (currentIdx >= 0 && items[currentIdx]) {
                        items[currentIdx].click();
                    }
                }
            });
        }

        // Smart Scoring Trigger & Weight Sliders
        if (btnOpenScoring) btnOpenScoring.addEventListener('click', openScoringModal);
        if (btnCloseScoring) btnCloseScoring.addEventListener('click', () => scoringModal && scoringModal.classList.add('hidden'));
        Object.keys(DEFAULT_SCORE_WEIGHTS).forEach(key => {
            const el = document.getElementById(`w-${key}`);
            const valEl = document.getElementById(`w-${key}-val`);
            if (el && valEl) {
                el.addEventListener('input', () => {
                    valEl.textContent = el.value;
                    updateScoringTotal();
                });
            }
        });
        if (btnSaveWeights) btnSaveWeights.addEventListener('click', saveScoringWeights);
        if (btnResetWeights) {
            btnResetWeights.addEventListener('click', () => populateScoringModal(DEFAULT_SCORE_WEIGHTS));
        }

        const panelToggle = document.getElementById('toggle-filter-panel');
        function showFilterPanel(expanded) {
            appSidebar.classList.toggle('collapsed', !expanded);
            panelToggle.setAttribute('aria-expanded', String(expanded));
            panelToggle.title = expanded ? 'Hide filters' : 'Show filters';
            if (map && isMapVisible()) requestAnimationFrame(() => map.invalidateSize({ debounceMoveend: true }));
        }
        panelToggle.addEventListener('click', () => showFilterPanel(appSidebar.classList.contains('collapsed')));

        // View Tabs
        viewControls.forEach(({ mode, tab, mobile }, index) => {
            const activate = () => setViewMode(mode);
            tab.addEventListener('click', activate);
            mobile.addEventListener('click', activate);
            tab.addEventListener('keydown', event => {
                const count = viewControls.length;
                const next = {
                    ArrowLeft: (index + count - 1) % count,
                    ArrowRight: (index + 1) % count,
                    Home: 0,
                    End: count - 1
                }[event.key];
                if (typeof next !== 'number') return;
                event.preventDefault();
                viewControls[next].tab.focus();
                setViewMode(viewControls[next].mode);
            });
        });
        btnOddSurprise.addEventListener('click', () => {
            if (!currentOddFinds.length) return;
            const pick = currentOddFinds[Math.floor(Math.random() * currentOddFinds.length)];
            openPropertyDrawer(pick.property.id);
        });
        if (btnOddToggleAll) {
            btnOddToggleAll.addEventListener('click', () => {
                showAllOddFinds = !showAllOddFinds;
                renderOddFinds();
            });
        }
        document.getElementById('btn-odd-reset').addEventListener('click', resetAllFilters);
        document.getElementById('btn-close-map').addEventListener('click', () => {
            setViewMode('grid');
            focusGridTab();
        });

        // Deals Area Filter Pills (delegated for dynamic city list)
        if (dealsFilterPills) {
            dealsFilterPills.addEventListener('click', (e) => {
                const btn = e.target.closest('.deal-pill');
                if (!btn) return;
                renderDealsView(btn.dataset.city || 'all');
            });
        }

        // Map Overlays
        if (mapBoundsFilterToggle) {
            mapBoundsFilterToggle.addEventListener('change', (e) => {
                filterState.mapBoundsOnly = e.target.checked;
                if (filterState.mapBoundsOnly && filterState.area) filterState.area = null;
                applyFilters();
            });
        }
        if (btnMapFitResults) btnMapFitResults.addEventListener('click', fitMapToResults);
        if (btnMapResetView) btnMapResetView.addEventListener('click', resetWashingtonView);

        // Drawer Controls
        stageFilter.addEventListener('change', () => {
            filterState.stage = stageFilter.value;
            applyFilters();
        });
        document.getElementById('share-home').addEventListener('click', shareHome);
        homeStage.addEventListener('change', () => {
            const home = getPropertyById(selectedPropId);
            if (!home) return;
            home._stage = homeStage.value;
            persistUserData(home.id, { stage: home._stage });
            applyFilters(false);
        });
        drawerHideHome.addEventListener('click', () => {
            const prop = getPropertyById(selectedPropId);
            if (prop) setHomeHidden(prop, !prop._hidden);
        });
        setupDrawerGestures(stepDrawerPhoto);
        window.addEventListener('popstate', event => {
            if (event.state?.whsListing) openPropertyDrawer(event.state.whsListing);
            else closePropertyDrawer();
        });
        if (btnCloseDrawer) btnCloseDrawer.addEventListener('click', closePropertyDrawer);
        if (drawerBackdrop) drawerBackdrop.addEventListener('click', closePropertyDrawer);
        if (btnDrawerPrev) btnDrawerPrev.addEventListener('click', () => stepDrawerProperty(-1));
        if (btnDrawerNext) btnDrawerNext.addEventListener('click', () => stepDrawerProperty(1));
        if (btnDrawerFavorite) {
            btnDrawerFavorite.addEventListener('click', () => {
                if (selectedPropId) toggleFavorite(selectedPropId);
            });
        }

        // Drawer Photo Navigation
        function stepDrawerPhoto(direction) {
            if (!selectedPropId) return;
            const prop = getPropertyById(selectedPropId);
            if (!prop || !prop.photos || prop.photos.length <= 1) return;
            let photoIdx = activePhotoIndices[prop.id] || 0;
            photoIdx = (photoIdx + direction + prop.photos.length) % prop.photos.length;
            selectListingPhoto(prop, photoIdx, true);
        }

        if (btnDrawerImgPrev) {
            btnDrawerImgPrev.addEventListener('click', () => stepDrawerPhoto(-1));
        }
        if (btnDrawerImgNext) {
            btnDrawerImgNext.addEventListener('click', () => stepDrawerPhoto(1));
        }
        if (drawerThumbnailsStrip) {
            const selectDrawerThumb = (thumb) => {
                if (!thumb || !selectedPropId) return;
                const prop = getPropertyById(selectedPropId);
                const idx = parseInt(thumb.dataset.idx, 10);
                if (!prop || !Array.isArray(prop.photos) || !Number.isInteger(idx) || !prop.photos[idx]) return;
                selectListingPhoto(prop, idx, true);
            };
            drawerThumbnailsStrip.addEventListener('click', (e) => {
                selectDrawerThumb(e.target.closest('.drawer-thumb'));
            });
            drawerThumbnailsStrip.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                    const thumb = e.target.closest('.drawer-thumb');
                    if (thumb) {
                        e.preventDefault();
                        selectDrawerThumb(thumb);
                    }
                }
            });
        }
        if (dealsEvaluationGrid) {
            dealsEvaluationGrid.addEventListener('click', (e) => {
                const btn = e.target.closest('.deal-open-drawer-btn');
                if (btn?.dataset.id) openPropertyDrawer(btn.dataset.id);
            });
            dealsEvaluationGrid.addEventListener('change', (e) => {
                const chk = e.target.closest('.compare-check');
                if (chk?.dataset.id) toggleComparison(chk.dataset.id, chk.checked, chk);
            });
        }
        if (oddFindsGrid) {
            oddFindsGrid.addEventListener('click', (e) => {
                const btn = e.target.closest('.odd-open-details');
                if (btn?.dataset.id) openPropertyDrawer(btn.dataset.id);
            });
            oddFindsGrid.addEventListener('change', (e) => {
                const chk = e.target.closest('.compare-check');
                if (chk?.dataset.id) toggleComparison(chk.dataset.id, chk.checked, chk);
            });
        }
        if (btnDrawerFullscreen) {
            btnDrawerFullscreen.addEventListener('click', () => {
                if (selectedPropId) {
                    const idx = activePhotoIndices[selectedPropId] || 0;
                    openPhotoLightbox(selectedPropId, idx);
                }
            });
        }

        // Drawer Star Picker
        if (drawerStarPicker) {
            drawerStarPicker.querySelectorAll('.star-pick').forEach(star => {
                star.addEventListener('click', () => {
                    if (!selectedPropId) return;
                    const val = parseInt(star.getAttribute('data-val'), 10);
                    updatePropertyRating(selectedPropId, val);
                });
            });
        }

        // Drawer Notes
        if (drawerNotesTextarea) drawerNotesTextarea.addEventListener('input', saveDrawerNotesDebounced);

        // Drawer Mortgage Customize Link
        if (btnDrawerCustomizeMortgage) {
            btnDrawerCustomizeMortgage.addEventListener('click', () => {
                if (selectedPropId) openMortgageEstimator(selectedPropId);
            });
        }

        // Comparison Dock & Matrix
        differencesOnly.addEventListener('change', () => {
            comparisonTableWrapper.classList.toggle('differences-only', differencesOnly.checked);
        });
        if (btnOpenComparisonMatrix) btnOpenComparisonMatrix.addEventListener('click', () => {
            openComparisonMatrix();
            comparisonTableWrapper.scrollTo(0, 0);
            differencesOnly.focus();
        });
        if (btnCloseComparison) btnCloseComparison.addEventListener('click', () => comparisonModal && comparisonModal.classList.add('hidden'));
        if (btnCompareClear) {
            btnCompareClear.addEventListener('click', () => {
                comparisonSet.clear();
                updateCompareDock();
            });
        }

        // Mortgage Modal
        if (btnCloseMortgage) btnCloseMortgage.addEventListener('click', () => mortgageModal && mortgageModal.classList.add('hidden'));
        [calcHomePrice, calcDownPct, calcLoanTerm, calcInterestRate, calcTaxRate, calcInsurance, calcHoaFee].filter(Boolean).forEach(input => {
            input.addEventListener('input', recalculateMortgageModal);
        });

        // Lightbox Modal
        if (btnCloseLightbox) btnCloseLightbox.addEventListener('click', () => photoLightboxModal && photoLightboxModal.classList.add('hidden'));
        if (btnLightboxPrev) btnLightboxPrev.addEventListener('click', () => stepLightbox(-1));
        if (btnLightboxNext) btnLightboxNext.addEventListener('click', () => stepLightbox(1));

        // Scraper Modal (Guarded)
        if (btnOpenScraper) btnOpenScraper.addEventListener('click', openScraperModal);
        if (btnCloseScraper) btnCloseScraper.addEventListener('click', () => scraperModal && scraperModal.classList.add('hidden'));
        if (btnCancelScraper) btnCancelScraper.addEventListener('click', () => scraperModal && scraperModal.classList.add('hidden'));
        if (btnStartLiveScrape) btnStartLiveScrape.addEventListener('click', startLiveScrapingJob);

        // CSV Export
        if (btnExportCsv) btnExportCsv.addEventListener('click', exportCsv);

        // Global Modal Backdrop Click to Close
        [comparisonModal, mortgageModal, photoLightboxModal, scraperModal, scoringModal, cmdPaletteModal].filter(Boolean).forEach(modal => {
            modal.addEventListener('click', (e) => {
                if (e.target === modal) modal.classList.add('hidden');
            });
        });

        // Keyboard Shortcuts
        document.addEventListener('keydown', (e) => {
            const isTyping = ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName);

            // Ctrl/Cmd + K opens command palette
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
                e.preventDefault();
                openCommandPalette();
                return;
            }

            if (e.key === 'Escape') {
                setPresetMenuOpen(false);
                return;
            }

            // Ignore typing shortcuts inside inputs or with modifier keys (never hijack Ctrl+F / Ctrl+1..6)
            if (isTyping || e.ctrlKey || e.metaKey || e.altKey) return;
            const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
            if (key === '?' && !document.querySelector('.modal-backdrop:not(.hidden)')) {
                const help = document.getElementById('shortcuts-popover');
                if (help?.togglePopover) { e.preventDefault(); help.togglePopover(); }
                return;
            }
            if (key === 't' && !selectedPropId && !document.querySelector('.modal-backdrop:not(.hidden), .mobile-open')) {
                openTour();
                return;
            }

            // Slash '/' key focuses search
            if (e.key === '/' && searchInput) {
                e.preventDefault();
                if (window.innerWidth <= 768) openMobileSidebar();
                else showFilterPanel(true);
                searchInput.focus();
                return;
            }

            // Lightbox Arrow Keys
            if (photoLightboxModal && !photoLightboxModal.classList.contains('hidden')) {
                if (e.key === 'ArrowLeft') { e.preventDefault(); stepLightbox(-1); }
                if (e.key === 'ArrowRight') { e.preventDefault(); stepLightbox(1); }
                return;
            }

            // Drawer Navigation (J/K or Up/Down for properties, Left/Right for photos)
            if (propertyDetailDrawer && !propertyDetailDrawer.classList.contains('hidden')) {
                if (e.key === 'ArrowLeft') {
                    e.preventDefault();
                    stepDrawerPhoto(-1);
                    return;
                }
                if (e.key === 'ArrowRight') {
                    e.preventDefault();
                    stepDrawerPhoto(1);
                    return;
                }
                if (key === 'j' || e.key === 'ArrowDown') {
                    e.preventDefault();
                    stepDrawerProperty(1);
                    return;
                }
                if (key === 'k' || e.key === 'ArrowUp') {
                    e.preventDefault();
                    stepDrawerProperty(-1);
                    return;
                }
                if (key === 'f' && selectedPropId) {
                    toggleFavorite(selectedPropId);
                    return;
                }
                if (key === 'c' && selectedPropId) {
                    toggleComparison(selectedPropId, !comparisonSet.has(selectedPropId));
                    return;
                }
                return;
            }

            if (key === 'f') {
                favoritesBadgeBtn?.click();
                return;
            }

            // Quick View mode numbers
            const viewKeys = { '1': 'split', '2': 'grid', '3': 'map', '4': 'deals', '5': 'analytics', '6': 'odd' };
            if (viewKeys[key]) setViewMode(viewKeys[key]);
        });

        // Capture-phase fallback for broken listing photos (replaces repeated inline SVG onerror strings)
        document.addEventListener('error', (e) => {
            const img = e.target;
            if (img instanceof HTMLImageElement && img.dataset.photoFallback && !img.dataset.fallback) {
                img.dataset.fallback = '1';
                img.src = PHOTO_PLACEHOLDER;
            }
        }, true);

        // Mobile & iPhone Navigation & Drawer Handlers
        if (btnMobileFilters) btnMobileFilters.addEventListener('click', openMobileSidebar);
        if (btnMobileSidebarClose) btnMobileSidebarClose.addEventListener('click', closeMobileSidebar);
        if (sidebarBackdrop) sidebarBackdrop.addEventListener('click', closeMobileSidebar);
        if (mobNavFilters) mobNavFilters.addEventListener('click', openMobileSidebar);
        if (btnCloseMobilePreview) btnCloseMobilePreview.addEventListener('click', hideMobileMapPreview);

    }

    // -------------------------------------------------------------------------
    // Global API Expose for popups & matrix
    // -------------------------------------------------------------------------
    window.HouseFinderApp = {
        openDrawerById: (id) => openPropertyDrawer(id),
        openLightboxById: (id) => openPhotoLightbox(id)
    };

    // -------------------------------------------------------------------------
    // Initial Boot
    // -------------------------------------------------------------------------
    try {
        const savedDensity = localStorage.getItem(STORAGE_DENSITY_KEY);
        if (savedDensity === 'compact') {
            document.body.classList.remove('density-comfortable');
            document.body.classList.add('density-compact');
        }
        const savedWeights = localStorage.getItem(STORAGE_WEIGHTS_KEY);
        if (savedWeights) {
            const parsed = JSON.parse(savedWeights);
            const weights = { ...scoreWeights };
            for (const key of Object.keys(weights)) {
                if (Number.isFinite(parsed?.[key]) && parsed[key] >= 0 && parsed[key] <= 100) weights[key] = parsed[key];
            }
            if (Object.values(weights).some(value => value > 0)) scoreWeights = weights;
        }

        const savedMortgage = localStorage.getItem(STORAGE_MORTGAGE_KEY);
        if (savedMortgage) mortgageAssumptions = sanitizeMortgageAssumptions(JSON.parse(savedMortgage));
    } catch (e) {}

    attachCardDelegatedEvents();
    setupEventListeners();
    setupResearchBackup();
    Internet.setup(query => {
        filterState.internet = query;
        applyFilters();
    }, () => getPropertyById(selectedPropId), check => {
        const p = getPropertyById(selectedPropId);
        if (!p) return;
        p._internet = check;
        const saved = persistUserData(p.id,{internet:check});
        Internet.open(p);
        renderDrawerBroadband(p);
        applyFilters(false);
        showToast(saved ? (check ? 'Address check saved in this browser.' : 'Address check cleared.') : 'Session only. Storage unavailable.');
    });

    const installTools = document.getElementById('install-tools');
    const installButton = document.getElementById('install-app');
    installTools.hidden = !window.isSecureContext || location.protocol === 'file:' ||
        navigator.standalone || matchMedia('(display-mode: standalone)').matches;
    window.addEventListener('beforeinstallprompt', event => {
        event.preventDefault();
        installButton.classList.remove('hidden');
        installButton.onclick = async () => {
            installButton.classList.add('hidden');
            await event.prompt();
        };
    });
    window.addEventListener('appinstalled', () => { installTools.hidden = true; });
    setupDialogFocus();
    const mobileLayout = matchMedia('(max-width: 768px)');
    const syncSidebarAccess = () => {
        if (!mobileLayout.matches && appSidebar?.classList.contains('mobile-open')) closeMobileSidebar();
        if (appSidebar) appSidebar.inert = mobileLayout.matches && !appSidebar.classList.contains('mobile-open');
    };
    listenMedia(mobileLayout, syncSidebarAccess);
    syncSidebarAccess();
    window.addEventListener('storage', (event) => {
        if (event.key === STORAGE_USER_DATA_KEY) {
            userDataCache = null;
            const registry = getUserDataRegistry();
            allProperties.forEach(property => {
                const data = registry[property.id];
                const check = data?.internet;
                const previousCheck = property._internet;
                property._internet = check && Internet.valid(check) && check.id === Internet.identity(property) ? check : null;
                const selected = selectedPropId === property.id;
                if (selected && JSON.stringify(previousCheck) !== JSON.stringify(property._internet)) {
                    Internet.open(property, { sync: true });
                    renderDrawerBroadband(property);
                }
                property._stage = data?.stage || '';
                if (selected) homeStage.value = property._stage;
                property._hidden = data?.hidden === true;
                if (selected) drawerHideHome.textContent = property._hidden ? 'Restore home' : 'Hide home';
                if (!data) return;
                if (typeof data.favorite === 'boolean' && property.favorite !== data.favorite) {
                    property.favorite = data.favorite;
                    if (selected) updateDrawerFavorite(property);
                }
                if (Number.isInteger(data.rating) && data.rating >= 0 && data.rating <= 5 && property.rating !== data.rating) {
                    property.rating = data.rating;
                    if (selected) {
                        updateDrawerStarPicker(property.rating);
                        updateDrawerScore(property);
                    }
                }
                if (typeof data.user_notes === 'string') property.user_notes = data.user_notes;
                delete property._searchCorpus;
            });
            Internet.markDirty();
            renderRecentHomes();
            applyFilters(false);
        }
    });
    backendCapabilitiesPromise = detectBackendCapabilities();
    setupMapResize();
    loadProperties();
});
