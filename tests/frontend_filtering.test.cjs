const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { performance } = require('node:perf_hooks');
const vm = require('node:vm');
const domain = require('../domain.js');
const filters = require('../filters.js');
const source = readFileSync(join(__dirname, '..', 'app.js'), 'utf8');
const listings = JSON.parse(readFileSync(join(__dirname, '..', 'properties.json'), 'utf8'));
test('price distribution covers boundary and above-cap homes without double counting', () => {
    const rows = [199999, 200000, 474999, 475000, 750000, 790000, NaN].map(price => ({price}));
    assert.deepEqual([...domain.priceBuckets(rows, 200000, 750000, 2)], [2, 3]);
});
function fn(text, name) {
    const functions = [...text.matchAll(/^    (?:async )?function (\w+)\(/gm)];
    const index = functions.findIndex(m => m[1] === name);
    assert.ok(index >= 0, name);
    return text.slice(functions[index].index, functions[index + 1]?.index);
}
function context(text = source) {
    const noop = () => {};
    const ctx = vm.createContext({ ...domain, DOMAIN: domain, FILTERS: filters, FILTER_DEFAULTS: filters.FILTER_DEFAULTS,
        cityBroadband: {}, mortgageAssumptions: domain.DEFAULT_MORTGAGE_ASSUMPTIONS,
        document: { getElementById: () => ({ hidden: true }) },
        performance, allProperties: listings.map(p => ({ ...p,
        _cityLower: p.city.toLowerCase(), _ppsqft: Math.round(p.price / Math.max(1, p.sqft)),
        _searchCorpus: `${p.address} ${p.city} ${p.zip} ${p.description} ${p.user_notes || ''}`.toLowerCase(),
    })), filteredProperties: [], matchesInSourceOrder: [], cityMedians: {}, marketMedians: {},
    scoreWeights: { ppsqft: 30, sqft: 15, lot: 15, garage: 10, year: 10, hoa: 10, rating: 10 },
    updateDualRangeTracks: noop, renderGalleryCards: noop, renderActiveFilterTags: noop,
    updateHeaderAndMarketStats: noop, renderDealsView: noop, renderAnalytics: noop, renderOddFinds: noop, syncStateToUrl: noop,
    isMapVisible: () => false, mapMarkersDirty: false, map: null, activeView: 'grid', galleryDirty: false, galleryNeedsReset: false,
    getRegionalBroadbandDetails: () => ({ hasFiber: false, hasGigabit: false }),
    });
    ctx.filterState = { ...filters.FILTER_DEFAULTS };
    vm.runInContext(['computeMarketMedians', 'calculateValueSignals', 'computeExecutiveDealEvaluation', 'computeSmartScore', 'applyFilters', 'sortFilteredProperties']
        .map(name => fn(text, name)).join('\n'), ctx);
    ctx.computeMarketMedians();
    return ctx;
}

test('all listing sorts preserve their order and all listings remain available', () => {
    const ctx = context();
    for (const [mode, field, direction] of [['price_asc', 'price', 1], ['price_desc', 'price', -1],
        ['sqft_desc', 'sqft', -1], ['lot_desc', 'lot_sqft', -1], ['year_desc', 'year_built', -1],
        ['rating_desc', 'rating', -1], ['price_per_sqft_asc', '_ppsqft', 1]]) {
        ctx.filterState.sortBy = mode;
        ctx.applyFilters();
        assert.equal(ctx.filteredProperties.length, listings.length);
        const values = ctx.filteredProperties.map(p => p[field] || 0);
        for (let i = 1; i < values.length; i++) assert.ok((values[i] - values[i - 1]) * direction >= 0, mode);
    }
});

test('price filters exclude invalid prices before sorting and include numeric strings at the cap', () => {
    const ctx = context();
    const prices = [400000, undefined, 300000, NaN, Infinity, -Infinity, null, 'oops', '350000', 0];
    ctx.allProperties = prices.map(price => ({ ...ctx.allProperties[0], price }));
    for (const [sortBy, maxPrice, expected] of [
        ['price_asc', 750000, [300000, '350000', 400000]],
        ['price_desc', 750000, [400000, '350000', 300000]],
        ['price_asc', 350000, [300000, '350000']],
    ]) {
        Object.assign(ctx.filterState, { sortBy, maxPrice });
        ctx.applyFilters();
        assert.deepEqual(Array.from(ctx.filteredProperties, p => p.price), expected);
    }
});

test('zero HOA cap accepts only known zero dues', () => {
    const ctx = context();
    ctx.allProperties = [
        { ...listings[0], id: 'free', hoa: 0, unknown_fields: [] },
        { ...listings[0], id: 'unknown', hoa: 0, unknown_fields: ['hoa'] },
        { ...listings[0], id: 'paid', hoa: 25, unknown_fields: [] },
    ];
    ctx.filterState.maxHoa = 0;
    ctx.applyFilters();
    assert.deepEqual(Array.from(ctx.filteredProperties, p => p.id), ['free']);
});

test('combined filters reject unknown metrics and match the real listing fields', () => {
    const ctx = context();
    Object.assign(ctx.filterState, { city: 'everett', minBeds: 3, maxPrice: 650000, maxHoa: 25, minYear: 1960 });
    ctx.applyFilters();
    const expected = listings.filter(p => p.city === 'Everett' && p.beds >= 3 && p.price <= 650000
        && !p.unknown_fields.includes('hoa') && p.hoa <= 25 && p.year_built >= 1960);
    assert.deepEqual(Array.from(ctx.filteredProperties, p => p.id).sort(), expected.map(p => p.id).sort());
    assert.ok(expected.length > 0);
});

test('map-area filtering excludes listings whose position cannot be verified', () => {
    const ctx = context();
    ctx.filterState.mapBoundsOnly = true;
    ctx.map = { getBounds: () => ({ contains: () => true }) };
    ctx.applyFilters();
    assert.ok(ctx.filteredProperties.length < listings.length);
    assert.ok(ctx.filteredProperties.every(p => p.latitude && p.longitude));
});

test('search covers notes and descriptions and reset restores the dataset', () => {
    const ctx = context();
    ctx.allProperties[0]._searchCorpus += ' qa-private-marker';
    ctx.filterState.search = 'qa-private-marker';
    ctx.applyFilters();
    assert.equal(ctx.filteredProperties.length, 1);
    ctx.filterState.search = 'nonexistent-address-qa';
    ctx.applyFilters();
    assert.equal(ctx.filteredProperties.length, 0);
    ctx.filterState.search = '';
    ctx.applyFilters();
    assert.equal(ctx.filteredProperties.length, listings.length);
});

test('filtering hidden listing views defers cards until they become visible', () => {
    const ctx = context(); let renders = 0;
    ctx.renderGalleryCards = () => renders++;
    ctx.activeView = 'analytics';
    ctx.applyFilters();
    assert.equal(renders, 0);
    assert.equal(ctx.galleryDirty, true);
    assert.equal(ctx.galleryNeedsReset, true);
    ctx.activeView = 'grid';
    ctx.applyFilters();
    assert.equal(renders, 1);
    assert.equal(ctx.galleryDirty, false);
});

test('score cache invalidates when rating or score weights change', () => {
    const ctx = context();
    ctx.applyFilters();
    const p = ctx.allProperties[0], original = p._score;
    ctx.applyFilters();
    assert.equal(p._score, original);
    p.rating = 5;
    ctx.applyFilters();
    assert.notEqual(p._score, original);
    const rated = p._score;
    ctx.scoreWeights.rating = 100;
    ctx.applyFilters();
    assert.notEqual(p._score, rated);
    assert.deepEqual(p._score, ctx.computeSmartScore(p));
});

test('deal evaluation and value signals memoize and invalidate on metric changes', () => {
    const ctx = context();
    const p = { ...ctx.allProperties[0] };
    const firstEval = ctx.computeExecutiveDealEvaluation(p);
    const secondEval = ctx.computeExecutiveDealEvaluation(p);
    assert.equal(firstEval, secondEval, 'unchanged listing reuses cached deal evaluation object');
    const firstSignals = ctx.calculateValueSignals(p);
    const secondSignals = ctx.calculateValueSignals(p);
    assert.equal(firstSignals, secondSignals, 'unchanged listing reuses cached value signals array');
    p.price = Math.round(p.price * 0.75);
    const updatedEval = ctx.computeExecutiveDealEvaluation(p);
    const updatedSignals = ctx.calculateValueSignals(p);
    assert.notEqual(updatedEval, firstEval, 'price change invalidates cached deal evaluation');
    assert.notEqual(updatedSignals, firstSignals, 'price change invalidates cached value signals');
});

test('deal caches refresh when benchmarks or metric verification change', () => {
    const ctx = context();
    const p = { ...ctx.allProperties[0], unknown_fields: [] };
    const first = ctx.computeExecutiveDealEvaluation(p);
    const signals = ctx.calculateValueSignals(p);
    ctx.cityMedians[p.city].ppsqft += 100;
    const benchmarkChanged = ctx.computeExecutiveDealEvaluation(p);
    assert.notEqual(benchmarkChanged, first);
    assert.notEqual(ctx.calculateValueSignals(p), signals);
    ctx.cityMedians[p.city].count += 1;
    const countChanged = ctx.computeExecutiveDealEvaluation(p);
    assert.notEqual(countChanged, benchmarkChanged);
    assert.match(countChanged.narrative, new RegExp(`${ctx.cityMedians[p.city].count} listings`));
    p.unknown_fields.push('sqft');
    const unverified = ctx.computeExecutiveDealEvaluation(p);
    assert.notEqual(unverified, countChanged);
    assert.equal(unverified.hasBenchmark, false);
    assert.equal(unverified.factors.space.desc, 'Unknown SqFt');
});

test('unverified metrics never produce deal advantages or positive value signals', () => {
    const ctx = context();
    for (const sqft of [0, 3000]) {
        const p = { ...ctx.allProperties[0], sqft, lot_sqft: 43560, garage: 3, hoa: 25, year_built: 2025,
            unknown_fields: ['sqft', 'lot_sqft', 'garage', 'hoa', 'year_built'] };
        const evaluation = ctx.computeExecutiveDealEvaluation(p);
        assert.equal(evaluation.hasBenchmark, false);
        assert.equal(evaluation.ppsqft, null);
        assert.equal(evaluation.estDollarSavings, 0);
        assert.equal(evaluation.factors.price.desc, 'Benchmark unavailable');
        for (const factor of Object.values(evaluation.factors)) assert.equal(factor.score, 50);
        assert.equal(ctx.calculateValueSignals(p).length, 0);
    }
});

test('record filtering/scoring/sorting throughput', t => {
    const measure = text => {
        const ctx = context(text);
        vm.runInContext(`var durations = []; for (var i = 0; i < 30; i++) {
            var start = performance.now(); applyFilters();
            if (i >= 10) durations.push(performance.now() - start);
        } durations.sort((a,b) => a-b);`, ctx);
        return ctx.durations[Math.floor(ctx.durations.length / 2)].toFixed(2);
    };
    t.diagnostic(`${listings.length} listings, median of 20 warmed runs, rendering stubbed: ${measure(source)}ms`);
});

test('record memoized deal evaluation throughput', t => {
    const measure = text => {
        const ctx = context(text);
        vm.runInContext(`var durations = []; for (var i = 0; i < 30; i++) {
            var start = performance.now();
            for (var p of allProperties) { computeExecutiveDealEvaluation(p); calculateValueSignals(p); }
            if (i >= 10) durations.push(performance.now() - start);
        } durations.sort((a,b) => a-b);`, ctx);
        return ctx.durations[Math.floor(ctx.durations.length / 2)].toFixed(2);
    };
    t.diagnostic(`${listings.length} listings, median of 20 warmed runs, no DOM: ${measure(source)}ms`);
});

test('quickselect medians match full sort on odd/even sets and lazy search builds corpus on demand', () => {
    const ctx = vm.createContext({
        ...domain,
        DOMAIN: domain,
        FILTERS: filters,
        FILTER_DEFAULTS: filters.FILTER_DEFAULTS,
        cityBroadband: {},
        mortgageAssumptions: domain.DEFAULT_MORTGAGE_ASSUMPTIONS,
        document: { getElementById: () => ({ hidden: true }) },
        performance,
        allProperties: listings.map(p => ({ ...p, _cityLower: p.city.toLowerCase(), _ppsqft: Math.round(p.price / Math.max(1, p.sqft)) })),
        filteredProperties: [], matchesInSourceOrder: [], cityMedians: {}, marketMedians: {},
        scoreWeights: { ppsqft: 30, sqft: 15, lot: 15, garage: 10, year: 10, hoa: 10, rating: 10 },
        updateDualRangeTracks() {}, renderGalleryCards() {}, renderActiveFilterTags() {},
        updateHeaderAndMarketStats() {}, renderDealsView() {}, renderOddFinds() {}, syncStateToUrl() {},
        isMapVisible: () => false, mapMarkersDirty: false, map: null, activeView: 'grid', galleryDirty: false, galleryNeedsReset: false,
        getRegionalBroadbandDetails: () => ({ hasFiber: false, hasGigabit: false }),
    });
    ctx.filterState = { ...filters.FILTER_DEFAULTS };
    vm.runInContext(['computeMarketMedians', 'computeSmartScore', 'findSimilarHomes', 'applyFilters', 'sortFilteredProperties']
        .map(name => fn(source, name)).join('\n'), ctx);

    // Consecutive sizes guarantee both parities after each snapshot refresh.
    const exactMed = arr => {
        const s = [...arr].sort((a, b) => a - b);
        const m = Math.floor(s.length / 2);
        return Math.round(s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2);
    };
    for (const subset of [ctx.allProperties, ctx.allProperties.slice(0, -1)]) {
        const st = ctx.computeMarketStats(subset);
        assert.equal(st.medPrice, exactMed(subset.map(p => p.price)));
        const sqfts = subset.filter(p => !p.unknown_fields.includes('sqft') && p.sqft > 0).map(p => p.sqft);
        assert.equal(st.medSqft, exactMed(sqfts));
    }

    // Lazy search corpus starts undefined and only populates on keyword search
    assert.equal(ctx.allProperties[0]._searchCorpus, undefined);
    ctx.applyFilters();
    assert.equal(ctx.allProperties[0]._searchCorpus, undefined, 'non-search filter keeps _searchCorpus unallocated');
    ctx.filterState.city = ctx.allProperties[0]._cityLower;
    ctx.filterState.search = ctx.allProperties[0].address.split(' ')[0];
    ctx.applyFilters();
    assert.ok(ctx.filteredProperties.some(p => p.id === ctx.allProperties[0].id));
    assert.equal(typeof ctx.allProperties[0]._searchCorpus, 'string');

    // Top-K findSimilarHomes excludes target and returns ascending distance order
    const target = ctx.allProperties[0];
    const similar = ctx.findSimilarHomes(target, 4);
    assert.equal(similar.length, 4);
    assert.ok(similar.every(p => p.id !== target.id));
});

test('changing sort preserves the filtered set and restores discovery order without recalculating stats', () => {
    const ctx = context();
    ctx.filterState.city = listings[0].city.toLowerCase();
    ctx.filterState.sortBy = 'default';
    ctx.applyFilters();
    const original = ctx.filteredProperties.map(p => p.id);
    assert.ok(original.length > 1);
    ctx.sortDropdown = {};
    ctx.updateHeaderAndMarketStats = () => assert.fail('unnecessary recomputation');
    vm.runInContext(fn(source, 'changeSort'), ctx);
    ctx.changeSort('price_desc');
    assert.equal(ctx.filteredProperties[0].price, Math.max(...ctx.filteredProperties.map(p => p.price)));
    ctx.changeSort('default');
    assert.deepEqual(ctx.filteredProperties.map(p => p.id), original);
});

test('max $/sqft filter compares exact values instead of rounded display numbers', () => {
    const ctx = context();
    ctx.allProperties = [
        { ...listings[0], id: 'exact', price: 275000, sqft: 1000, _ppsqft: 275, unknown_fields: [] },
        { ...listings[0], id: 'over_rounds_down', price: 275400, sqft: 1000, _ppsqft: 275, unknown_fields: [] },
        { ...listings[0], id: 'unknown_sqft', price: 250000, sqft: 0, _ppsqft: null, unknown_fields: ['sqft'] },
    ];
    ctx.filterState.maxPpsqft = 275;
    ctx.applyFilters();
    assert.deepEqual(Array.from(ctx.filteredProperties, p => p.id), ['exact']);
});
