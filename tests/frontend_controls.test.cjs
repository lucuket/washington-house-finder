// Run with: node --test tests/frontend_controls.test.cjs
// Exercise the vanilla app's functions without a browser or external packages.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');
const source = readFileSync(join(__dirname, '..', 'app.js'), 'utf8');

function appFunction(name) {
    const start = source.indexOf(`    function ${name}(`);
    assert.ok(start >= 0, `Missing app function: ${name}`);
    const end = source.indexOf('\n    function ', start + 1);
    return source.slice(start, end < 0 ? undefined : end);
}

function element(view) {
    const classes = new Set();
    return {
        dataset: { view }, attributes: {}, listeners: {}, properties: {},
        classList: {
            add: value => classes.add(value), remove: value => classes.delete(value),
            toggle: (value, enabled) => enabled ? classes.add(value) : classes.delete(value),
            contains: value => classes.has(value),
        },
        setAttribute(name, value) { this.attributes[name] = value; },
        addEventListener(name, fn) { this.listeners[name] = fn; },
        style: { setProperty(name, value) { this[name] = value; } },
        focus() {}, setPointerCapture() {},
        getBoundingClientRect: () => ({ left: 100, top: 50, width: 1000, height: 600 }),
    };
}

test('years have no grouping while quantities retain grouping and unknowns stay unknown', () => {
    const ctx = vm.createContext({});
    vm.runInContext(appFunction('hasListingMetric') + appFunction('listingMetric'), ctx);
    assert.equal(ctx.listingMetric({ year_built: 1957 }, 'year_built'), '1957');
    assert.equal(ctx.listingMetric({ year_built: 1951 }, 'year_built'), '1951');
    assert.equal(ctx.listingMetric({ sqft: 1957 }, 'sqft', ' sqft'), '1,957 sqft');
    assert.equal(ctx.listingMetric({ year_built: 0 }, 'year_built'), 'Unknown');
    assert.equal(ctx.listingMetric({ year_built: 1957, unknown_fields: ['year_built'] }, 'year_built'), 'Unknown');
});

test('map opens on demand, flushes deferred markers, and closing clears its bounds filter', () => {
    const ctx = vm.createContext({
        activeView: 'grid', galleryDirty: false, galleryNeedsReset: false, workspaceViewport: element(), workspaceTitle: element(),
        filterState: { mapBoundsOnly: false }, mapBoundsFilterToggle: { checked: false },
        mapBoundsDebounceTimer: null, clearTimeout() {},
        filteredProperties: [{ id: 'a' }], mapMarkersDirty: true,
        map: null, initCalls: 0, filterCalls: 0, markerCalls: 0,
        requestAnimationFrame: fn => fn(), renderDealsView() {}, renderAnalytics() {}, renderOddFinds() {}, syncStateToUrl() {},
    });
    ctx.viewControls = ['grid', 'split', 'map', 'deals', 'analytics', 'odd'].map(mode => ({
        mode, tab: element(mode), mobile: element(mode)
    }));
    const [, split, , , , odd] = ctx.viewControls;
    vm.runInContext(`
        function initMap() { if (!map) { initCalls++; map = { invalidateSize() {} }; } }
        function applyFilters() { filterCalls++; }
        function updateMapMarkers() { markerCalls++; }
        ${appFunction('isMapVisible')}
        ${appFunction('setViewMode')}
    `, ctx);
    ctx.setViewMode('grid');
    assert.equal(ctx.workspaceTitle.textContent, 'Washington homes');
    assert.equal(ctx.initCalls, 0);
    ctx.setViewMode('split');
    assert.equal(ctx.initCalls, 1);
    assert.equal(ctx.markerCalls, 1);
    assert.equal(ctx.mapMarkersDirty, false);
    assert.equal(split.tab.attributes['aria-selected'], 'true');
    ctx.setViewMode('map');
    assert.equal(ctx.initCalls, 1);
    assert.equal(ctx.markerCalls, 1);
    ctx.filterState.mapBoundsOnly = ctx.mapBoundsFilterToggle.checked = true;
    ctx.setViewMode('grid');
    assert.equal(ctx.workspaceTitle.textContent, 'Washington homes');
    assert.equal(ctx.filterState.mapBoundsOnly, false);
    assert.equal(ctx.mapBoundsFilterToggle.checked, false);
    assert.equal(ctx.filterCalls, 1);
    assert.equal(ctx.workspaceViewport.className, 'workspace-viewport view-grid');
    ctx.setViewMode('odd');
    assert.equal(ctx.workspaceTitle.textContent, 'Odd finds');
    assert.equal(odd.tab.tabIndex, 0);
    assert.equal(split.tab.tabIndex, -1);
    assert.equal(odd.mobile.attributes['aria-pressed'], 'true');
    assert.equal(odd.tab.attributes['aria-selected'], 'true');
    assert.equal(odd.mobile.classList.contains('active'), true);
    assert.equal(ctx.initCalls, 1);
    ctx.setViewMode('invalid');
    assert.equal(ctx.activeView, 'odd');
});

test('divider handles pointer drag, cancellation, bounds, keyboard, and mobile orientation', () => {
    const divider = element();
    const viewport = element();
    const media = { matches: false, addEventListener(name, fn) { this.change = fn; } };
    const ctx = vm.createContext({
        document: { getElementById: id => id === 'map-resize-handle' ? divider : element() },
        workspaceViewport: viewport, window: { matchMedia: () => media }, activeView: 'split', map: null,
        ResizeObserver: class { observe() {} }, requestAnimationFrame() {},
        listenMedia: (media, listener) => media.addEventListener('change', listener),
    });
    vm.runInContext(appFunction('setupMapResize'), ctx);
    ctx.setupMapResize();
    const event = { button: 0, pointerId: 1, clientX: 800, clientY: 350, preventDefault() {} };
    divider.listeners.pointerdown(event);
    divider.listeners.pointermove(event);
    assert.equal(viewport.style['--listing-share'], '70%');
    assert.equal(divider.attributes['aria-valuetext'], 'Listings 70%, map 30%');
    divider.listeners.pointermove({ ...event, clientX: 2000 });
    assert.equal(viewport.style['--listing-share'], '75%');
    divider.listeners.pointercancel();
    divider.listeners.pointermove({ ...event, clientX: 100 });
    assert.equal(viewport.style['--listing-share'], '75%');
    assert.equal(viewport.classList.contains('resizing-map'), false);
    divider.listeners.keydown({ key: 'Home', preventDefault() {} });
    assert.equal(viewport.style['--listing-share'], '30%');
    divider.listeners.keydown({ key: 'ArrowRight', preventDefault() {} });
    assert.equal(viewport.style['--listing-share'], '35%');
    media.matches = true;
    media.change();
    assert.equal(divider.attributes['aria-orientation'], 'horizontal');
    divider.listeners.keydown({ key: 'ArrowDown', preventDefault() {} });
    assert.equal(viewport.style['--listing-share'], '40%');
    divider.listeners.pointerdown(event);
    divider.listeners.pointermove(event);
    assert.equal(viewport.style['--listing-share'], '50%');
    divider.listeners.pointerup();
    assert.equal(viewport.classList.contains('resizing-map'), false);
});

function oddContext() {
    const ctx = vm.createContext({ oddFindsCache: new Map() });
    vm.runInContext(appFunction('classifyOddFind') + appFunction('selectOddFinds') + appFunction('rotateOddFindsForMonth'), ctx);
    return ctx;
}

test('Odd Finds identify actual unusual features and retain verbatim supporting evidence', () => {
    const ctx = oddContext();
    const fixtures = [
        [{ id: 'fx-shelter', description: "There's a bomb shelter downstairs that's perfect for a wine cellar." }, 'shelter'],
        [{ id: 'fx-silo', description: 'Property includes animal pastures and a unique silo entertaining area.' }, 'silo'],
        [{ id: 'fx-church', description: 'Long used as a church and meeting hall, conversion requires city approval.' }, 'church'],
        [{ id: 'fx-speakeasy', description: 'Tucked away is a hidden speakeasy lounge with a brick bar.' }, 'speakeasy'],
        [{ id: 'fx-hidden', description: 'Wall safes and a hidden room add unexpected features to explore.' }, 'hidden-room'],
        [{ id: 'fx-pool', description: 'Single-level living with a permitted 816 sq ft enclosed pool room.' }, 'pool-room'],
        [{ id: 'fx-treehouse', description: 'Backyard includes a charming treehouse nestled in the pines.' }, 'treehouse'],
        [{ id: 'fx-climbing', description: 'Enjoy the backyard patio, basketball hoop, and climbing wall.' }, 'climbing'],
        [{ id: 'fx-aframe', description: 'Quintessential 1981 A-frame retreat nestled among evergreens.' }, 'a-frame'],
        [{ id: 'fx-airstrip', description: 'Gated community featuring a 2,400-ft paved community airstrip.' }, 'airstrip'],
        [{ id: 'fx-island', city: 'Hat Island', description: '48 passenger private Hat Island ferry runs 6 days per week.' }, 'island'],
    ];
    for (const [property, key] of fixtures) {
        const feature = ctx.classifyOddFind(property);
        assert.equal(feature?.key, key, property.id);
        assert.ok(property.description.includes(feature.evidence), `Evidence must come from ${property.id}`);
    }
    const church = ctx.classifyOddFind(fixtures[2][0]);
    assert.match(church.note, /City approval/);
    const runway = ctx.classifyOddFind(fixtures[9][0]);
    assert.match(runway.label, /Community/);

    const listings = JSON.parse(readFileSync(join(__dirname, '..', 'properties.json'), 'utf8'));
    const liveMatches = listings.map(p => [p, ctx.classifyOddFind(p)]).filter(([, f]) => f);
    assert.ok(liveMatches.length >= 10, `Expected at least 10 live odd finds, got ${liveMatches.length}`);
    for (const [property, feature] of liveMatches) {
        assert.ok(property.description.includes(feature.evidence), `Evidence must come from ${property.id}`);
    }
});

test('Odd Finds reject community pools, nearby churches, landmarks, and treehouse metaphors', () => {
    const ctx = oddContext();
    const descriptions = [
        'Unique luxury home with incredible charm.',
        'The community lodge offers an indoor pool and climbing wall.',
        'Backs to a church-owned field.',
        'Enjoy views of the Capitol dome and Tacoma Dome.',
        'A deck where you feel like you are living in a treehouse.',
        'Welcome to The Treehouse Retreat, a hidden gem.',
        'Space for a potential indoor pool, a future treehouse, or an A-frame shed.',
        'Imagine building an A-frame home on the neighboring lot.',
    ];
    for (const description of descriptions) assert.equal(ctx.classifyOddFind({ description }), null, description);
    assert.equal(ctx.classifyOddFind({ city: 'Spokane', description: 'Take a private ferry to nearby Hat Island.' }), null);
});

test('Odd Finds respect supplied filtered order, cap repeats, and refresh cached descriptions', () => {
    const ctx = oddContext();
    const properties = Array.from({ length: 5 }, (_, i) => ({ id: `s${i}`, description: 'There is a bomb shelter downstairs.' }));
    const selection = ctx.selectOddFinds(properties);
    assert.equal(selection.length, 3);
    assert.deepEqual(Array.from(selection, x => x.property.id), ['s0', 's1', 's2']);
    assert.deepEqual(Array.from(ctx.selectOddFinds(properties.slice(3)), x => x.property.id), ['s3', 's4']);
    assert.equal(ctx.selectOddFinds([]).length, 0);
    properties[0].description = 'An ordinary house.';
    assert.equal(ctx.selectOddFinds(properties.slice(0, 1)).length, 0);
    properties[0].description = 'A hidden speakeasy lounge awaits.';
    assert.equal(ctx.selectOddFinds(properties.slice(0, 1))[0].feature.key, 'speakeasy');
});

test('Odd Finds classify expanded audited features and reject speculative or community mentions', () => {
    const ctx = oddContext();
    const expandedFixtures = [
        [{ id: 'fx-elevator', description: 'Travel downstairs with the indoor elevator to a second kitchen.' }, 'elevator'],
        [{ id: 'fx-pizza', description: 'Back patio features a stainless-steel THOR wood-fired pizza oven.' }, 'pizza-oven'],
        [{ id: 'fx-lift', description: 'Massive 40x60 shop with a car lift and air compressor.' }, 'car-lift'],
        [{ id: 'fx-putting', description: 'Practice golf on the private putting green out back.' }, 'putting-green'],
        [{ id: 'fx-sauna', description: 'Main bedroom opens to a cedar sauna and hot tub.' }, 'sauna'],
        [{ id: 'fx-tiki', description: 'Fenced backyard features a wood deck, tiki bar area, and hot tub.' }, 'tiki-bar'],
        [{ id: 'fx-root', description: 'Stamped concrete walkway and a rock root cellar round it out.' }, 'root-cellar'],
        [{ id: 'fx-catwalk', description: 'Living room with fireplace and a loft catwalk above.' }, 'catwalk'],
        [{ id: 'fx-solarium', description: 'A permitted 12x14 solarium overlooks the garden.' }, 'solarium'],
        [{ id: 'fx-studio', description: 'A detached art studio immediately out back adds room to work.' }, 'studio'],
        [{ id: 'fx-stained', description: 'Features a beautiful stained glass window showcasing Mt Rainier.' }, 'stained-glass'],
        [{ id: 'fx-log', description: 'Incredible log home on 5.3 acres with mountain views.' }, 'log-home'],
        [{ id: 'fx-wine', description: 'Includes a fun wine cellar and generous RV parking.' }, 'wine-cellar'],
        [{ id: 'fx-spiral', description: 'A striking spiral staircase leads to the attic retreat.' }, 'spiral-stair'],
        [{ id: 'fx-chute', description: 'Upstairs bath includes a convenient laundry chute.' }, 'laundry-chute'],
        [{ id: 'fx-theater', description: 'Includes a dedicated theater room that provides total blackout.' }, 'theater'],
        [{ id: 'fx-swimspa', description: 'Oversized built-in swim spa with a surrounding deck.' }, 'swim-spa'],
        [{ id: 'fx-dock', description: 'Cast a line from your private dock on Lake Loma.' }, 'private-dock'],
        [{ id: 'fx-koi', description: 'Deck overlooking a beautifully established koi pond.' }, 'koi-pond'],
        [{ id: 'fx-coop', description: 'Backyard includes your very own chicken coop with chickens.' }, 'chicken-coop'],
    ];
    for (const [property, key] of expandedFixtures) {
        const feature = ctx.classifyOddFind(property);
        assert.equal(feature?.key, key, property.id);
        assert.ok(property.description.includes(feature.evidence), `Evidence must come from ${property.id}`);
    }

    const rejected = [
        'Envision a game room, a wet bar, or a dedicated theater for movie nights.',
        'Outbuilding ideal for tack, storage, or a chicken coop.',
        'Community clubhouse offers a cedar sauna and fitness center.',
        'Plenty of potential to add a car lift in the detached shop.',
        'A lush lawn that could double as a private putting green.',
    ];
    for (const description of rejected) assert.equal(ctx.classifyOddFind({ description }), null, description);
});

test('Odd Finds rotate deterministically every month while preserving caller sort order', () => {
    const ctx = oddContext();
    const listings = JSON.parse(readFileSync(join(__dirname, '..', 'properties.json'), 'utf8'));
    const allFinds = ctx.selectOddFinds(listings);
    assert.ok(allFinds.length >= 36, `Expected at least 36 unique odd finds for rotation, got ${allFinds.length}`);

    const dec = ctx.rotateOddFindsForMonth(allFinds, { date: new Date(2026, 11, 15), limit: 12 });
    const jan = ctx.rotateOddFindsForMonth(allFinds, { date: new Date(2027, 0, 1), limit: 12 });
    const feb = ctx.rotateOddFindsForMonth(allFinds, { date: new Date(2027, 1, 1), limit: 12 });

    assert.equal(dec.rotated, true);
    assert.equal(dec.items.length, 12);
    assert.equal(jan.items.length, 12);
    assert.equal(feb.items.length, 12);
    assert.equal(dec.monthKey, '2026-12');
    assert.equal(jan.monthKey, '2027-01');

    const decIds = new Set(dec.items.map(x => x.property.id));
    const janIds = new Set(jan.items.map(x => x.property.id));
    const febIds = new Set(feb.items.map(x => x.property.id));
    assert.equal([...decIds].filter(id => janIds.has(id)).length, 0, 'Consecutive months should not repeat listings');
    assert.equal([...janIds].filter(id => febIds.has(id)).length, 0, 'Consecutive months should not repeat listings');

    // Reversing input order keeps the same monthly cohort but reflects the new sort order
    const reversedDec = ctx.rotateOddFindsForMonth(allFinds.slice().reverse(), { date: new Date(2026, 11, 15), limit: 12 });
    assert.deepEqual(reversedDec.items.map(x => x.property.id), dec.items.map(x => x.property.id).reverse());

    // Small filtered subsets do not rotate
    const small = ctx.rotateOddFindsForMonth(allFinds.slice(0, 5), { date: new Date(2026, 11, 15), limit: 12 });
    assert.equal(small.rotated, false);
    assert.equal(small.items.length, 5);
});
