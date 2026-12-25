/* ==========================================================================
   Washington Home Search — Pure Filtering, Sorting & URL Hash State Engine
   Offline-compatible (deferred browser script + conditional CommonJS export).
   Zero DOM dependencies.
   ========================================================================== */
(function (root, factory) {
    const domain = (typeof module === 'object' && module.exports)
        ? require('./domain.js')
        : root.WHS_DOMAIN;
    const api = factory(domain);
    if (typeof module === 'object' && module.exports) module.exports = api;
    if (root) root.WHS_FILTERS = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (domain) {
    'use strict';

    const {
        finiteNumberOrNull,
        hasListingMetric,
        listingPpsqftValue,
        calculateEstimatedMonthly,
        projectedY,
        validBoundary,
        insideBoundary
    } = domain;

    const VALID_VIEWS = Object.freeze(['split', 'grid', 'map', 'deals', 'analytics', 'odd']);
    const VALID_SORTS = Object.freeze([
        'smart_score', 'default', 'price_asc', 'price_desc',
        'price_per_sqft_asc', 'sqft_desc', 'lot_desc', 'year_desc', 'rating_desc'
    ]);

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

    const NUMERIC_RANGES = Object.freeze({
        minPrice: [200000, 740000],
        maxPrice: [210000, 750000],
        minSqft: [0, 5900],
        maxSqft: [100, 6000],
        minBeds: [0, 5],
        minBaths: [0, 3],
        minGarage: [0, 3],
        minLot: [0, 35000],
        minYear: [0, 2100],
        maxHoa: [0, 300],
        maxMonthly: [0, 99999],
        maxPpsqft: [150, 500],
        minRating: [0, 5]
    });

    function normalizeFilterState(state = {}, { allProperties = [], validStage = null, internetNormalize = null } = {}) {
        if (!state || typeof state !== 'object') state = {};
        const normalized = { ...FILTER_DEFAULTS };
        for (const [key, [min, max]] of Object.entries(NUMERIC_RANGES)) {
            const value = finiteNumberOrNull(state[key]);
            if (value !== null) normalized[key] = Math.max(min, Math.min(max, value));
        }
        normalized.maxPrice = Math.max(normalized.maxPrice, normalized.minPrice + 10000);
        normalized.maxSqft = Math.max(normalized.maxSqft, normalized.minSqft + 100);
        if (state.internet && typeof internetNormalize === 'function') {
            normalized.internet = internetNormalize(state.internet);
        }
        if (state.area && validBoundary(state.area)) normalized.area = state.area;
        if (state.stage && (!validStage || validStage(state.stage))) normalized.stage = state.stage;
        if (['new', 'drop'].includes(state.change)) normalized.change = state.change;
        normalized.city = typeof state.city === 'string'
            && (state.city === 'all' || allProperties.some(p => (p._cityLower || (p.city || '').toLowerCase()) === state.city.toLowerCase()))
            ? state.city.toLowerCase()
            : 'all';
        normalized.search = typeof state.search === 'string' ? state.search.slice(0, 1000) : '';
        for (const key of ['favoritesOnly', 'hiddenOnly']) normalized[key] = state[key] === true;
        if (['all', 'fiber', 'gigabit'].includes(state.broadbandType)) normalized.broadbandType = state.broadbandType;
        else if (state.fiberOnly === true) normalized.broadbandType = 'fiber';
        if (VALID_SORTS.includes(state.sortBy)) normalized.sortBy = state.sortBy;
        return normalized;
    }

    function serializeFilterHash(filterState, activeView = 'grid') {
        const params = new URLSearchParams();
        if (filterState.city !== 'all') params.set('city', filterState.city);
        if (filterState.minPrice > FILTER_DEFAULTS.minPrice) params.set('minPrice', filterState.minPrice);
        if (filterState.maxPrice < FILTER_DEFAULTS.maxPrice) params.set('maxPrice', filterState.maxPrice);
        if (filterState.minBeds > 0) params.set('beds', filterState.minBeds);
        if (filterState.minBaths > 0) params.set('baths', filterState.minBaths);
        if (filterState.minGarage > 0) params.set('garage', filterState.minGarage);
        if (filterState.minSqft > FILTER_DEFAULTS.minSqft) params.set('minSqft', filterState.minSqft);
        if (filterState.maxSqft < FILTER_DEFAULTS.maxSqft) params.set('maxSqft', filterState.maxSqft);
        if (filterState.internet) params.set('net', JSON.stringify(filterState.internet));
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
        return params.toString();
    }

    function parseFilterHash(hash = '') {
        const params = new URLSearchParams(String(hash || '').replace(/^#/, ''));
        const state = {};
        for (const key of ['minPrice', 'maxPrice', 'minSqft', 'maxSqft', 'maxMonthly', 'maxHoa', 'minLot', 'minYear', 'maxPpsqft', 'minRating']) {
            if (params.has(key)) state[key] = params.get(key);
        }
        for (const [key, param] of Object.entries({
            stage: 'stage', change: 'change', minBeds: 'beds', minBaths: 'baths',
            minGarage: 'garage', city: 'city', search: 'q', sortBy: 'sort', broadbandType: 'broadband'
        })) {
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
        const requestedView = params.get('view') || 'grid';
        const view = VALID_VIEWS.includes(requestedView) ? requestedView : 'grid';
        return { state, view };
    }

    function filterListings(allProperties, filterState, {
        cityBroadband = {},
        mapBounds = null,
        mortgageAssumptions = domain.DEFAULT_MORTGAGE_ASSUMPTIONS,
        internetMatches = null
    } = {}) {
        const searchTerms = filterState.search.trim().toLowerCase().split(/\s+/).filter(Boolean);
        const boundary = filterState.area && filterState.area.map(([lat, lng]) => [projectedY(lat), lng]);

        return allProperties.filter(p => {
            if (filterState.stage && p._stage !== filterState.stage) return false;
            if (!!p._hidden !== !!filterState.hiddenOnly) return false;
            if (filterState.change && filterState.change !== p._change) return false;
            if (filterState.city !== 'all' && (p._cityLower || (p.city || '').toLowerCase()) !== filterState.city) return false;

            const price = finiteNumberOrNull(p.price);
            if (price === null || price < filterState.minPrice ||
                (filterState.maxPrice < FILTER_DEFAULTS.maxPrice && price > filterState.maxPrice)) return false;

            if (filterState.maxMonthly && calculateEstimatedMonthly(price, p.hoa, null, mortgageAssumptions).total > filterState.maxMonthly) return false;

            if (filterState.minBeds > 0 && (!hasListingMetric(p, 'beds') || p.beds < filterState.minBeds)) return false;
            if (filterState.minBaths > 0 && (!hasListingMetric(p, 'baths') || p.baths < filterState.minBaths)) return false;
            if (filterState.minGarage > 0 && (!hasListingMetric(p, 'garage') || p.garage < filterState.minGarage)) return false;

            if (filterState.minSqft > 0 && (!hasListingMetric(p, 'sqft') || p.sqft < filterState.minSqft)) return false;
            if (filterState.maxSqft < FILTER_DEFAULTS.maxSqft && (!hasListingMetric(p, 'sqft') || p.sqft > filterState.maxSqft)) return false;

            if (filterState.maxHoa < FILTER_DEFAULTS.maxHoa && (!hasListingMetric(p, 'hoa') || p.hoa > filterState.maxHoa)) return false;
            if (filterState.minLot > 0 && (!hasListingMetric(p, 'lot_sqft') || p.lot_sqft < filterState.minLot)) return false;
            if (filterState.minYear > 0 && (!hasListingMetric(p, 'year_built') || p.year_built < filterState.minYear)) return false;

            if (filterState.maxPpsqft < FILTER_DEFAULTS.maxPpsqft) {
                const ppsqft = listingPpsqftValue(p);
                if (ppsqft === null || ppsqft > filterState.maxPpsqft) return false;
            }

            if (filterState.minRating > 0 && (p.rating || 0) < filterState.minRating) return false;
            if (filterState.favoritesOnly && !p.favorite) return false;

            if (filterState.internet && typeof internetMatches === 'function' && !internetMatches(p, filterState.internet)) return false;

            if (filterState.broadbandType === 'fiber') {
                const city = cityBroadband[p._cityLower || (p.city || '').trim().toLowerCase()];
                if (!city || !(city.fiber_100mbps_pct > 0)) return false;
            } else if (filterState.broadbandType === 'gigabit') {
                const city = cityBroadband[p._cityLower || (p.city || '').trim().toLowerCase()];
                if (!city || !(city.wired_gigabit_pct > 0)) return false;
            }

            if (boundary && !insideBoundary(boundary, p.latitude, p.longitude)) return false;
            if (mapBounds && (!p.latitude || !p.longitude || !mapBounds.contains([p.latitude, p.longitude]))) return false;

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
    }

    function sortListings(listings, sortBy) {
        const compareMetricDesc = (a, b, field) => {
            const av = hasListingMetric(a, field) ? a[field] : -Infinity;
            const bv = hasListingMetric(b, field) ? b[field] : -Infinity;
            return bv === av ? 0 : (bv - av);
        };
        switch (sortBy) {
            case 'smart_score':
                listings.sort((a, b) => (b._score?.total || 0) - (a._score?.total || 0));
                break;
            case 'price_asc':
                listings.sort((a, b) => a.price - b.price);
                break;
            case 'price_desc':
                listings.sort((a, b) => b.price - a.price);
                break;
            case 'price_per_sqft_asc':
                listings.sort((a, b) => {
                    const av = hasListingMetric(a, 'sqft') && a.sqft > 0 ? a.price / a.sqft : Infinity;
                    const bv = hasListingMetric(b, 'sqft') && b.sqft > 0 ? b.price / b.sqft : Infinity;
                    return av === bv ? 0 : (av - bv);
                });
                break;
            case 'sqft_desc':
                listings.sort((a, b) => compareMetricDesc(a, b, 'sqft'));
                break;
            case 'lot_desc':
                listings.sort((a, b) => compareMetricDesc(a, b, 'lot_sqft'));
                break;
            case 'year_desc':
                listings.sort((a, b) => compareMetricDesc(a, b, 'year_built'));
                break;
            case 'rating_desc':
                listings.sort((a, b) => (b.rating || 0) - (a.rating || 0));
                break;
            default:
                break;
        }
        return listings;
    }

    return {
        VALID_VIEWS,
        VALID_SORTS,
        FILTER_DEFAULTS,
        normalizeFilterState,
        serializeFilterHash,
        parseFilterHash,
        filterListings,
        sortListings
    };
});
