const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { performance } = require('node:perf_hooks');
const vm = require('node:vm');
const domain = require('../domain.js');
const source = readFileSync(join(__dirname, '..', 'app.js'), 'utf8');
function fn(name) {
    const functions = [...source.matchAll(/^    (?:async )?function (\w+)\(/gm)];
    const index = functions.findIndex(match => match[1] === name);
    assert.ok(index >= 0, name);
    const start = functions[index].index;
    return source.slice(start, source.indexOf('\n    }', start) + 6);
}
function context(names, values = {}) {
    const ctx = vm.createContext({ ...domain, DOMAIN: domain, Promise, Map, Set, performance, URLSearchParams, ...values });
    const appNames = names.filter(name => !Object.prototype.hasOwnProperty.call(domain, name));
    if (appNames.length) vm.runInContext(appNames.map(fn).join('\n'), ctx);
    return ctx;
}

test('older, carried-forward and undated prices prompt verification', () => {
    const label = p => domain.observationLabel(p, '2026-12-17');
    assert.equal(label({ snapshot_date: '2026-12-11' }), 'Seen 2026-12-11');
    assert.equal(label({ snapshot_date: '2026-12-10' }), 'Seen 2026-12-10 · Verify listing');
    assert.equal(label({ snapshot_date: '2026-12-17', last_observed: '2026-12-16' }), 'Seen 2026-12-16 · Verify listing');
    assert.equal(label({ snapshot_date: '2026-12-09', last_observed: '2026-12-17' }), 'Seen 2026-12-17');
    for (const day of [undefined, '2026-02-30', '2026-12-18', '<img>']) {
        assert.equal(label({snapshot_date: day}), 'Date unknown · Verify listing');
    }
});

function filterStateContext() {
    const defaults = source.match(/const FILTER_DEFAULTS = Object.freeze\((\{[\s\S]*?\})\)/)[1];
    const ctx = context(['normalizeFilterState', 'syncStateToUrl', 'loadStateFromUrl', 'applyPresetState'], {
        applyFilters() { ctx.syncStateToUrl(); },
        window: { location: { hash: '', pathname: '/' } }, activeView: 'grid',
        allProperties: [{ _cityLower: 'everett' }],
        syncFilterControls() {}, setViewMode(view) { ctx.activeView = view; },
        history: { replaceState(_, __, url) { ctx.window.location.hash = url.startsWith('#') ? url : ''; } }
    });
    vm.runInContext(`var FILTER_DEFAULTS = ${defaults}; var filterState = { ...FILTER_DEFAULTS };`, ctx);
    return ctx;
}

test('bookmarked numeric filters ignore empty values and round-trip an explicit zero HOA cap', () => {
    const ctx = filterStateContext();
    for (const value of ['', '%20', 'oops', 'Infinity', '0', '25']) {
        ctx.window.location.hash = `#maxHoa=${value}&maxPrice=&maxSqft=%20&maxPpsqft=oops`;
        ctx.loadStateFromUrl();
        ctx.syncStateToUrl();
        const expected = ['0', '25'].includes(value) ? Number(value) : 300;
        assert.equal(ctx.filterState.maxHoa, expected);
        assert.equal(ctx.window.location.hash, expected === 300 ? '' : `#maxHoa=${expected}`);
    }
});

test('saved filters distinguish malformed numbers from zero and numeric strings', () => {
    const ctx = filterStateContext();
    for (const value of [null, '', '  ', false, [], 'oops', Infinity]) {
        ctx.applyPresetState({ maxHoa: value, maxPrice: value, maxSqft: value, maxPpsqft: value });
        assert.deepEqual({ ...ctx.filterState }, { ...ctx.FILTER_DEFAULTS });
    }
    for (const maxHoa of [0, '0']) {
        ctx.applyPresetState({ maxHoa, maxPrice: ' 450000 ' });
        assert.equal(ctx.filterState.maxHoa, 0);
        assert.equal(ctx.filterState.maxPrice, 450000);
    }
});

test('bookmarked filters round-trip rating and price per sqft and reject malformed state', () => {
    const ctx = filterStateContext();
    Object.assign(ctx.filterState, { maxPpsqft: 270, minRating: 4, city: 'everett', search: 'roof yard', sortBy: 'price_asc' });
    ctx.syncStateToUrl();
    const hash = ctx.window.location.hash;
    assert.match(hash, /maxPpsqft=270/);
    assert.match(hash, /minRating=4/);
    Object.assign(ctx.filterState, ctx.FILTER_DEFAULTS);
    ctx.loadStateFromUrl();
    assert.equal(ctx.filterState.maxPpsqft, 270);
    assert.equal(ctx.filterState.minRating, 4);
    assert.equal(ctx.filterState.search, 'roof yard');
    assert.equal(ctx.filterState.city, 'everett');
    const bad = ctx.normalizeFilterState({ minPrice: Infinity, maxPrice: -50, minRating: 100,
        city: 'does not exist', sortBy: 'invalid', maxPpsqft: 'oops', mapBoundsOnly: true });
    assert.ok(bad.minPrice < bad.maxPrice);
    assert.equal(bad.minRating, 5);
    assert.equal(bad.city, 'all');
    assert.equal(bad.sortBy, 'smart_score');
    assert.equal(bad.maxPpsqft, 500);
    assert.equal(bad.mapBoundsOnly, false);
});

test('note timers for different homes both sync and never report another home as saved', async () => {
    const properties = { a: { id: 'a' }, b: { id: 'b' } }, callbacks = new Map(), sent = [];
    let nextTimer = 0;
    const ctx = context(['saveDrawerNotesDebounced'], {
        selectedPropId: 'a', drawerNotesTextarea: { value: '  First note\n' }, drawerNoteStatus: {},
        getPropertyById: id => properties[id], persistUserData: () => true,
        API_WRITES_ENABLED: true, noteSaveTimers: new Map(),
        clearTimeout: id => callbacks.delete(id), setTimeout: callback => { callbacks.set(++nextTimer, callback); return nextTimer; },
        queueUserUpdate: async (id, update) => { sent.push([id, update.user_notes]); return true; }, applyFilters() {}
    });
    ctx.saveDrawerNotesDebounced();
    ctx.selectedPropId = 'b'; ctx.drawerNotesTextarea.value = 'Second note';
    ctx.saveDrawerNotesDebounced();
    assert.equal(callbacks.size, 2);
    await callbacks.get(1)();
    assert.equal(ctx.drawerNoteStatus.textContent, 'Saved locally; syncing…');
    await callbacks.get(2)();
    assert.equal(ctx.drawerNoteStatus.textContent, 'Saved to server');
    assert.deepEqual(sent, [['a', '  First note\n'], ['b', 'Second note']]);
});

test('server saves for one home are serialized, including after a failed request', async () => {
    const requests = [], completions = [];
    const ctx = context(['queueUserUpdate'], {
        API_WRITES_ENABLED: true, apiSaveQueues: new Map(), AbortSignal,
        showToast() {}, fetch: (_, options) => {
            requests.push(JSON.parse(options.body));
            return new Promise(resolve => completions.push(resolve));
        }
    });
    const first = ctx.queueUserUpdate('a', { rating: 1 });
    const second = ctx.queueUserUpdate('a', { rating: 5 });
    await Promise.resolve();
    assert.equal(requests.length, 1);
    completions[0]({ ok: false, status: 500 });
    assert.equal(await first, false);
    await Promise.resolve();
    assert.equal(requests.length, 2);
    completions[1]({ ok: true });
    assert.equal(await second, true);
    assert.deepEqual(requests, [{ rating: 1 }, { rating: 5 }]);
    assert.equal(ctx.apiSaveQueues.size, 0);
});

test('legacy server-save deadlines abort stalled requests and always clear their timers', async () => {
    for (const outcome of ['success', 'failure', 'timeout']) {
        const timers = new Map();
        let signal, warnings = 0;
        const ctx = context(['queueUserUpdate'], {
            API_WRITES_ENABLED: true, apiSaveQueues: new Map(), AbortSignal: {}, AbortController,
            setTimeout(callback, ms) { assert.equal(ms, 10000); timers.set(1, callback); return 1; },
            clearTimeout(id) { timers.delete(id); }, showToast() { warnings++; },
            fetch: async (_, options) => {
                signal = options.signal;
                if (outcome === 'timeout') {
                    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('timeout'))));
                }
                return { ok: outcome === 'success', status: 500 };
            }
        });
        const result = ctx.queueUserUpdate('a', { user_notes: 'Keep this note' });
        await Promise.resolve();
        assert.ok(signal instanceof AbortSignal);
        if (outcome === 'timeout') { timers.get(1)(); assert.equal(signal.aborted, true); }
        assert.equal(await result, outcome === 'success');
        assert.equal(timers.size, 0);
        assert.equal(ctx.apiSaveQueues.size, 0);
        assert.equal(warnings, outcome === 'success' ? 0 : 1);
    }
});

test('unavailable storage preserves research for the session and reports the failure', () => {
    let warnings = 0;
    const ctx = context(['getUserDataRegistry', 'persistUserData'], {
        STORAGE_USER_DATA_KEY: 'test', userDataCache: null, storageWarningShown: false,
        localStorage: { getItem: () => null, setItem() { throw new Error('quota'); } },
        showToast() { warnings++; }
    });
    assert.equal(ctx.persistUserData('a', { favorite: true }), false);
    ctx.persistUserData('a', { user_notes: 'Keep my note' });
    assert.equal(ctx.getUserDataRegistry().a.favorite, true);
    assert.equal(ctx.getUserDataRegistry().a.user_notes, 'Keep my note');
    assert.equal(warnings, 1);
});

test('mortgage calculations handle zero interest, all cash and invalid stored assumptions', () => {
    const assumptions = { downPct: 20, rate: 6, termYears: 30, taxRate: 1, insurance: 1200 };
    assert.equal(domain.calculateEstimatedMonthly(375000, 0, null, assumptions).pi, 1799);
    assumptions.rate = 0;
    assert.equal(domain.calculateEstimatedMonthly(375000, 0, null, assumptions).pi, 833);
    assert.equal(domain.calculateEstimatedMonthly(375000, 0, 100, assumptions).pi, 0);
    assert.equal(domain.calculateEstimatedMonthly(0, 0, null, assumptions).total, 100);
    const bounded = domain.sanitizeMortgageAssumptions({ downPct: 120, rate: -5, taxRate: Infinity, insurance: -20, termYears: 0 });
    assert.equal(bounded.downPct, 100); assert.equal(bounded.rate, 0);
    assert.equal(bounded.taxRate, 1.02); assert.equal(bounded.termYears, 30);
    assert.equal(bounded.insurance, 0);
});

test('unchanged map markers survive sorting and only changed pins are updated', () => {
    let created = 0, added = 0, removed = 0, iconUpdates = 0;
    let drawerHidden = false, openedId = null, previewId = null;
    const ctx = context(['updateMapMarkers'], {
        map: {}, mobileMapPreviewCard: null, markerInstances: {}, mapMarkerCount: { dataset: {} },
        document: { getElementById: () => ({ dataset: {} }) },
        markersLayer: { addLayers: markers => { added += markers.length; }, removeLayers: markers => { removed += markers.length; } },
        escapeHtml: value => value, highlightCard() {}, buildMarkerPopupHtml() {},
        window: { innerWidth: 1280 }, propertyDetailDrawer: { classList: { contains: () => drawerHidden } },
        openPropertyDrawer(id) { openedId = id; }, showMobileMapPreview(p) { previewId = p.id; },
        getPropertyById: id => ({ id }),
        L: { divIcon: data => data, marker: () => {
            created++;
            return { bindPopup(content) { this.popup = content; }, getPopup() { return this.popup; },
                openPopup() {}, unbindPopup() { this.popup = null; },
                on(event, handler) { this[event] = handler; }, setLatLng() {}, setIcon() { iconUpdates++; } };
        } }
    });
    const a = { id: 'a', address: 'A', price: 400000, latitude: 47, longitude: -122 }, b = { ...a, id: 'b' };
    ctx.updateMapMarkers([a, b]);
    const original = ctx.markerInstances.a;
    ctx.updateMapMarkers([b, a]);
    assert.equal(created, 2); assert.equal(added, 2); assert.equal(removed, 0);
    assert.equal(ctx.markerInstances.a, original);
    a.favorite = true;
    ctx.updateMapMarkers([a]);
    assert.equal(created, 2); assert.equal(iconUpdates, 1); assert.equal(removed, 1);
    assert.match(ctx.mapMarkerCount.textContent, /1 mapped/);
    original.click();
    assert.equal(openedId, 'a', 'clicking another pin updates the open desktop drawer');
    openedId = null; drawerHidden = true;
    original.click();
    assert.equal(openedId, null, 'a closed drawer stays closed when browsing pins');
    ctx.window.innerWidth = 375;
    original.click();
    assert.equal(previewId, 'a', 'mobile pins retain the compact preview');
});

test('desktop details leave the map interactive while mobile and nested dialogs contain focus', () => {
    let observe, keydown, resize;
    const media = { matches: false, addEventListener(_, callback) { resize = callback; } };
    const body = { children: [] };
    const layer = () => {
        const node = { hidden: true, inert: false, parentElement: body, attributes: {}, isConnected: true,
            getClientRects: () => [1], setAttribute(k, v) { this.attributes[k] = v; },
            focus() { document.activeElement = this; },
            contains(el) { return el === this || el === this.button || el === this.lastButton; },
            querySelectorAll() { return this.lastButton ? [this.button, this.lastButton] : [this.button]; } };
        node.classList = {
            contains: cls => cls === 'mobile-open' ? !node.hidden : node.hidden,
            add() { node.hidden = true; }
        };
        node.button = { isConnected: true, getClientRects: () => [1], focus() { document.activeElement = this; } };
        body.children.push(node);
        return node;
    };
    const workspace = layer(), drawer = layer(), modal = layer(), sidebar = layer();
    drawer.lastButton = { isConnected: true, getClientRects: () => [1], focus() { document.activeElement = this; } };
    const document = { body, activeElement: workspace.button, querySelectorAll: () => [modal],
        addEventListener(_, callback) { keydown = callback; } };
    const ctx = context(['listenMedia', 'setupDialogFocus'], { document, window: { matchMedia: () => media },
        propertyDetailDrawer: drawer, appSidebar: sidebar, drawerBackdrop: null, sidebarBackdrop: null,
        toastContainer: null, cmdPaletteModal: null,
        MutationObserver: class { constructor(callback) { observe = callback; } observe() {} },
        closePropertyDrawer() { drawer.hidden = true; }, closeMobileSidebar() { sidebar.hidden = true; }, closeCommandPalette() {} });
    ctx.setupDialogFocus();
    const flush = node => observe([{ target: node }]);
    drawer.hidden = false; flush(drawer);
    assert.equal(document.activeElement, drawer, 'drawer receives initial focus instead of highlighting prev arrow');
    assert.equal(workspace.inert, false);
    assert.equal(drawer.attributes['aria-modal'], 'false');
    let trapped = false;
    document.activeElement = workspace.button;
    keydown({ key: 'Tab', preventDefault() { trapped = true; } });
    assert.equal(trapped, false, 'desktop map and filters remain keyboard accessible');
    document.activeElement = drawer.button;
    modal.hidden = false; flush(modal);
    assert.equal(document.activeElement, modal.button, 'standard modals still focus their first control');
    assert.equal(workspace.inert, true);
    assert.equal(drawer.inert, true);
    keydown({ key: 'Escape', preventDefault() {}, stopImmediatePropagation() {} });
    flush(modal);
    assert.equal(drawer.hidden, false);
    assert.equal(workspace.inert, false);
    assert.equal(drawer.inert, false);
    assert.equal(document.activeElement, drawer.button);
    media.matches = true; resize();
    assert.equal(workspace.inert, true);
    assert.equal(drawer.attributes['aria-modal'], 'true');
    // Shift+Tab from the drawer container wraps to the last focusable control.
    document.activeElement = drawer;
    let wrapped = false;
    keydown({ key: 'Tab', shiftKey: true, preventDefault() { wrapped = true; } });
    assert.equal(wrapped, true);
    assert.equal(document.activeElement, drawer.lastButton);
    media.matches = false; resize();
    assert.equal(workspace.inert, false, 'resizing back to desktop re-enables the map');
    drawer.hidden = true; flush(drawer);
    assert.equal(workspace.inert, false);
    // Mobile sidebar focuses container on open and restores focus to its trigger on close.
    const trigger = { isConnected: true, getClientRects: () => [1], focus() { document.activeElement = this; } };
    media.matches = true;
    document.activeElement = trigger;
    sidebar.hidden = false; flush(sidebar);
    assert.equal(document.activeElement, sidebar);
    sidebar.hidden = true; flush(sidebar);
    assert.equal(document.activeElement, trigger);
});

test('existing cards are reused without rebuilding or moving unchanged DOM', () => {
    const a = { id: 'a' }, b = { id: 'b' };
    const cards = [a, b].map(p => ({ id: `card-${p.id}`, _listing: p, _renderKey: 'false:0:false:undefined:{}:0' }));
    let patched = 0;
    const ctx = context(['renderGalleryCards'], {
        filterState: { favoritesOnly: false },
        cardsGrid: { dataset: {}, children: cards, querySelectorAll: () => cards, querySelector: () => null,
            classList: { remove() {} }, insertBefore() { throw new Error('unchanged card moved'); } },
        emptyStateNotice: { classList: { add() {} } }, mortgageAssumptions: {}, broadbandVersion: 0,
        filteredProperties: [a, b], currentCardLimit: 28, recentCards: new Map(),
        updateExistingCard() { patched++; },
        document: { createElement() { throw new Error('existing card rebuilt'); } }
    });
    ctx.renderGalleryCards(false);
    assert.equal(patched, 0);
    a.favorite = true;
    ctx.renderGalleryCards(false);
    assert.equal(patched, 1);
    assert.equal(ctx.cardsGrid.children[0], cards[0]);
});

test('Top Deals respects zero matches instead of falling back to all listings', () => {
    let evaluated = 0;
    const grid = { appendChild(node) { this.child = node; } };
    const ctx = context(['renderDealsView'], {
        currentDeals: [], currentDealCityFilter: 'all', filteredProperties: [], allProperties: [{ id: 'unmatched' }],
        dealsEvaluationGrid: grid, dealsTotalCount: {}, dealsAvgDiscount: {}, dealsAvgDollarSavings: {}, dealsTopCity: {},
        computeExecutiveDealEvaluation() { evaluated++; return { dealScore: 99 }; },
        document: { createElement: () => ({}) }
    });
    ctx.renderDealsView();
    assert.equal(evaluated, 0);
    assert.equal(ctx.dealsTotalCount.textContent, 0);
    assert.match(grid.child.textContent, /No homes match/);
});

test('property drawer distinguishes unavailable, equal and signed city median gaps', () => {
    const template = fn('openPropertyDrawer').match(/drawerDealMetricsGrid\.innerHTML = (`[\s\S]*?`);/)[1];
    const ctx = context(['benchmarkLabel'], {
        lotKnown: false, lotLabel: 'Unknown', hoaGood: false, listingHoa: () => 'Unknown', prop: {}
    });
    const amount = '$' + (10000).toLocaleString();
    for (const [hasBenchmark, estDollarSavings, expected] of [
        [false, 0, 'Benchmark unavailable'],
        [true, 0, 'At benchmark'],
        [true, 10000, '+' + amount],
        [true, -10000, '−' + amount]
    ]) {
        ctx.dealEval = { hasBenchmark, estDollarSavings, ppsqftPct: estDollarSavings / 1000 };
        const html = vm.runInContext(template, ctx);
        assert.equal(html.match(/Gap at City Median[^<]*<\/span>\s*<strong[^>]*>([^<]*)/)[1], expected);
    }
});

test('market benchmark labels distinguish above, below, equal and unavailable', () => {
    assert.match(domain.benchmarkLabel({ hasBenchmark: true, ppsqftPct: -12 }), /12% above/);
    assert.match(domain.benchmarkLabel({ hasBenchmark: true, ppsqftPct: 12 }), /12% below/);
    assert.equal(domain.benchmarkLabel({ hasBenchmark: true, ppsqftPct: 0 }), 'At median');
    assert.equal(domain.benchmarkLabel({ hasBenchmark: false }), 'Benchmark unavailable');
});

test('clearing comparison updates retained checkboxes on every listing surface', () => {
    const checkboxes = ['a', 'b', 'a'].map(id => ({ dataset: { id }, checked: true }));
    const ctx = context(['syncComparisonControls'], {
        comparisonSet: new Set(['a', 'b']), document: { querySelectorAll: () => checkboxes }
    });
    ctx.comparisonSet.clear();
    ctx.syncComparisonControls();
    assert.ok(checkboxes.every(checkbox => !checkbox.checked));
    ctx.comparisonSet.add('a');
    ctx.syncComparisonControls();
    assert.deepEqual(checkboxes.map(checkbox => checkbox.checked), [true, false, true]);
});

test('photo thumbnails resize the CDN filename instead of relying on ignored query parameters', () => {
    assert.equal(domain.thumbUrl('https://ap.rdcpix.com/abcod-w480_h360_x2.webp?w=600&q=75', 160),
        'https://ap.rdcpix.com/abcod-w160_h120_x1.webp?w=160&q=75');
    assert.equal(domain.thumbUrl('https://nh.rdcpix.com/abcod-w480_h360_x2.webp?w=1080&q=75', 600),
        'https://nh.rdcpix.com/abcod-w600_h450_x1.webp?w=600&q=75');
    assert.equal(domain.thumbUrl('https://other.example/photo.jpg', 160), 'https://other.example/photo.jpg');
});

test('drawer navigation follows the current sort after a rating moves the selected home', () => {
    const opened = [];
    const ctx = context(['stepDrawerProperty'], {
        filteredProperties: [{ id: 'c' }, { id: 'a' }, { id: 'b' }], selectedPropId: 'a',
        activeView: 'grid', openPropertyDrawer: id => opened.push(id), highlightCard() {}
    });
    ctx.stepDrawerProperty(1);
    assert.deepEqual(opened, ['b']);
    ctx.selectedPropId = 'excluded';
    ctx.stepDrawerProperty(1);
    assert.deepEqual(opened, ['b', 'c']);
    ctx.activeView = 'deals';
    ctx.currentDeals = [{id:'a'}, {id:'c'}];
    ctx.selectedPropId = 'a';
    ctx.stepDrawerProperty(1);
    ctx.activeView = 'odd';
    ctx.currentOddFinds = [{property:{id:'a'}}, {property:{id:'b'}}];
    ctx.stepDrawerProperty(-1);
    assert.deepEqual(opened, ['b', 'c', 'c', 'b']);
});

test('comparison matrix excludes unknown sqft from best-metric highlights and displays Unknown', () => {
    const wrapper = { innerHTML: '', querySelectorAll: () => [] };
    const modal = { classList: { remove() {} } };
    const items = {
        a: { id: 'a', address: '100 Main St', city: 'Spokane', zip: '99201', price: 450000, beds: 3, baths: 2, sqft: 0, lot_sqft: 8000, garage: 2, hoa: 0, year_built: 2005, rating: 0, user_notes: '', photos: [], unknown_fields: ['sqft'] },
        b: { id: 'b', address: '200 Oak Ave', city: 'Tacoma', zip: '98402', price: 500000, beds: 4, baths: 2.5, sqft: 2000, lot_sqft: 7500, garage: 2, hoa: 25, year_built: 2010, rating: 4, user_notes: '', photos: [], unknown_fields: [] }
    };
    const ctx = context(['hasListingMetric', 'listingMetric', 'listingHoa', 'escapeHtml', 'safeUrl', 'thumbUrl', 'calculateEstimatedMonthly', 'openComparisonMatrix'], {
        comparisonSet: new Set(['a', 'b']),
        getPropertyById: id => items[id],
        mortgageAssumptions: { downPct: 20, rate: 6.65, termYears: 30, taxRate: 1.02, insurance: 1200 },
        PHOTO_PLACEHOLDER: 'placeholder.svg',
        getCardBroadbandSummary: () => ({ isCableOnly: false, badgeText: 'Fiber', speedText: '1 Gbps', providersText: 'ISP', fccUrl: 'https://broadbandmap.fcc.gov' }),
        comparisonTableWrapper: wrapper,
        comparisonModal: modal
    });
    ctx.openComparisonMatrix();
    assert.ok(!wrapper.innerHTML.includes('$450000/sqft'), 'unknown sqft must not divide price by 1');
    assert.ok(wrapper.innerHTML.includes('<td class="">Unknown</td>'), 'unknown sqft must render as Unknown without best-metric highlight');
    assert.ok(wrapper.innerHTML.includes('$250/sqft ★ (Lowest)'), 'known sqft listing receives the lowest $/sqft highlight');
    assert.ok(wrapper.innerHTML.includes('2,000 sqft ★ (Largest)'), 'known sqft listing receives the largest area highlight');
});

test('drawn areas round-trip, include edges and exclude unmapped or outside homes', () => {
    const ctx = filterStateContext();
    const area = [[46,-123],[48,-123],[48,-121],[46,-121]];
    ctx.applyPresetState({area});
    ctx.loadStateFromUrl();
    assert.equal(JSON.stringify(ctx.filterState.area),JSON.stringify(area));
    const shape = area.map(([y,x]) => [ctx.projectedY(y),x]);
    assert.equal(ctx.insideBoundary(shape,47,-122),true);
    assert.equal(ctx.insideBoundary(shape,47,-123),true);
    assert.equal(ctx.insideBoundary(shape,47,-120),false);
    assert.equal(ctx.insideBoundary(shape,null,null),false);
    for (const invalid of [[],[null,1,2],area.slice(0,2),[area[0],area[2],area[1],area[3]]]) {
        assert.equal(ctx.normalizeFilterState({area:invalid}).area,null);
    }
});

test('broadband card rendering escapes provider ampersands once, never double-escaping', () => {
    const ctx = context(['escapeHtml', 'safeUrl', 'getRegionalBroadbandDetails', 'nearbyProviders', 'fastestReport', 'getCardBroadbandSummary', 'renderCardBroadbandHtml'], {
        cityBroadband: {},
        broadbandLoading: false,
        Internet: {
            names: { provider: 'Provider confirmed' },
            nearby: () => ({ providers: [{ name: 'AT&T / Quantum Fiber', technology: 'Fiber', download_mbps: 1000, upload_mbps: 1000 }] })
        }
    });
    const html = ctx.renderCardBroadbandHtml({ id: 'p1', address: '1 Main', city: 'Camas', zip: '98607', latitude: 45.58, longitude: -122.4 });
    assert.ok(html.includes('AT&amp;T / Quantum Fiber'));
    assert.ok(!html.includes('AT&amp;amp;T'));
});

test('broadband card summary attributes actual provider sources instead of hardcoding ISPMap', () => {
    const ctx = context(['escapeHtml', 'safeUrl', 'getRegionalBroadbandDetails', 'nearbyProviders', 'fastestReport', 'getCardBroadbandSummary'], {
        cityBroadband: {},
        broadbandLoading: false,
        Internet: {
            names: { provider: 'Provider confirmed' },
            nearby: () => ({ providers: [{ name: 'Ziply Fiber', technology: 'Fiber', download_mbps: null, upload_mbps: null, source: 'FCC fiber' }] })
        }
    });
    const summary = ctx.getCardBroadbandSummary({ id: 'p1', address: '1 Main', city: 'Everett', zip: '98201', latitude: 47.98, longitude: -122.2 });
    assert.match(summary.badgeTitle, /FCC fiber/);
    assert.doesNotMatch(summary.badgeTitle, /ISPMap/);
    assert.match(summary.chipTitle, /FCC fiber/);
});

test('broadband card summary distinguishes mixed-tech and non-wireline cells accurately', () => {
    const mixedCtx = context(['escapeHtml', 'safeUrl', 'getRegionalBroadbandDetails', 'nearbyProviders', 'fastestReport', 'getCardBroadbandSummary'], {
        cityBroadband: {},
        broadbandLoading: false,
        Internet: {
            names: { provider: 'Provider confirmed' },
            nearby: () => ({ providers: [{ name: 'Xfinity', technology: 'Fiber, Cable', download_mbps: 2000, upload_mbps: 300, source: 'ISPMap' }] })
        }
    });
    const mixed = mixedCtx.getCardBroadbandSummary({ id: 'p1', address: '1 Main', city: 'Tacoma', zip: '98422', latitude: 47.3, longitude: -122.4 });
    assert.equal(mixed.badgeText, 'Mixed wireline');
    assert.equal(mixed.speedText, 'Mixed technologies');

    const fwCtx = context(['escapeHtml', 'safeUrl', 'getRegionalBroadbandDetails', 'nearbyProviders', 'fastestReport', 'getCardBroadbandSummary'], {
        cityBroadband: {},
        broadbandLoading: false,
        Internet: {
            names: { provider: 'Provider confirmed' },
            nearby: () => ({ providers: [{ name: 'T-Mobile', technology: 'Fixed Wireless', download_mbps: 100, upload_mbps: 20, source: 'FCC' }] })
        }
    });
    const fw = fwCtx.getCardBroadbandSummary({ id: 'p2', address: '2 Main', city: 'Yakima', zip: '98901', latitude: 46.6, longitude: -120.5 });
    assert.equal(fw.badgeText, 'Fixed Wireless nearby');
    assert.equal(fw.providersText, 'T-Mobile');
    assert.equal(fw.speedText, '100↓ 20↑ Mbps');
});

test('broadband summaries pair one nearby provider with its speeds and never imply address service', () => {
    const makeSummary = (anyFiberPct, providers) => {
        const ctx = context(['escapeHtml', 'safeUrl', 'getRegionalBroadbandDetails', 'nearbyProviders', 'fastestReport', 'getCardBroadbandSummary'], {
            cityBroadband: {},
            broadbandLoading: false,
            Internet: {
                names: { provider: 'Provider confirmed' },
                nearby: () => ({ totalLocs: 222, anyFiberPct, providers })
            }
        });
        return ctx.getCardBroadbandSummary({ id: 'p', address: '7706 N Cedar Rd', city: 'Spokane', zip: '99208', latitude: 47.728, longitude: -117.431 });
    };
    // High-confidence fiber (>=80%)
    const high = makeSummary(92, [
        { name: 'Ziply Fiber', technology: 'Fiber', download_mbps: 2000, upload_mbps: 2000, servedLocs: 204, servedPct: 92 },
        { name: 'Xfinity', technology: 'Cable', download_mbps: 1200, upload_mbps: 35, servedLocs: 222, servedPct: 100 }
    ]);
    assert.equal(high.badgeText, 'Fiber nearby');
    assert.match(high.badgeTitle, /Ziply Fiber · 92%/);
    assert.equal(high.providersText, 'Ziply Fiber');
    assert.equal(high.isCableOnly, false);

    // Single fiber provider at 61% + widespread cable (100%) -> surface fiber share alongside cable
    const majority = makeSummary(61, [
        { name: 'Ziply Fiber', technology: 'Fiber', download_mbps: 6000, upload_mbps: 6000, servedLocs: 328, servedPct: 61 },
        { name: 'Xfinity', technology: 'Cable', download_mbps: 2000, upload_mbps: 250, servedLocs: 538, servedPct: 99 }
    ]);
    assert.equal(majority.badgeText, 'Cable · 61% fiber');
    assert.equal(majority.providersText, 'Xfinity');
    assert.match(majority.badgeTitle, /Ziply Fiber fiber covers 61%/);
    assert.equal(majority.isCableOnly, true);

    // Partial fiber (36%) + widespread cable (100%) -> 7706 N Cedar Rd case!
    const partial = makeSummary(36, [
        { name: 'TDS Telecom', technology: 'Fiber', download_mbps: 8000, upload_mbps: 8000, servedLocs: 76, servedPct: 34 },
        { name: 'Quantum Fiber', technology: 'Fiber', download_mbps: 8000, upload_mbps: 8000, servedLocs: 10, servedPct: 5 },
        { name: 'Xfinity', technology: 'Cable', download_mbps: 1200, upload_mbps: 35, servedLocs: 222, servedPct: 100 }
    ]);
    assert.equal(partial.badgeText, 'Cable nearby');
    assert.equal(partial.providersText, 'Xfinity');
    assert.doesNotMatch(partial.badgeTitle, /fiber/i);
    assert.equal(partial.speedText, '1,200↓ 35↑ Mbps');
    assert.equal(partial.isCableOnly, true);

    // Trace fiber (5%) + widespread cable (100%) -> lead with Cable, never blue fiber
    const trace = makeSummary(5, [
        { name: 'Quantum Fiber', technology: 'Fiber', download_mbps: 8000, upload_mbps: 8000, servedLocs: 10, servedPct: 5 },
        { name: 'Xfinity', technology: 'Cable', download_mbps: 1200, upload_mbps: 35, servedLocs: 222, servedPct: 100 }
    ]);
    assert.equal(trace.badgeText, 'Cable nearby');
    assert.match(trace.badgeTitle, /Xfinity · 100%/);
    assert.equal(trace.speedText, '1,200↓ 35↑ Mbps');
    assert.equal(trace.isCableOnly, true);

    // A broad union is not evidence that either fiber provider covers the whole area.
    const split = makeSummary(90, [
        { name: 'A', technology: 'Fiber', download_mbps: 8000, upload_mbps: 8000, servedLocs: 100, servedPct: 45 },
        { name: 'B', technology: 'Fiber', download_mbps: 1000, upload_mbps: 1000, servedLocs: 100, servedPct: 45 },
        { name: 'C', technology: 'Cable', download_mbps: 500, upload_mbps: 20, servedLocs: 210, servedPct: 95 }
    ]);
    assert.equal(split.providersText, 'C');
    assert.equal(split.speedText, '500↓ 20↑ Mbps');
});

test('photo preloader caches +1, -1, +2, deduplicates, decodes, evicts errors, and bounds memory', () => {
    const created = [];
    class FakeImage {
        constructor() {
            this.decoded = false;
            this.fetchPriority = 'auto';
            created.push(this);
        }
        decode() {
            this.decoded = true;
            return Promise.resolve();
        }
    }
    const ctx = context(['safeUrl', 'thumbUrl', 'safePhotoSrc', 'cachePreloadedPhoto', 'preloadAdjacentPhoto'], {
        PHOTO_PLACEHOLDER: 'placeholder.svg',
        PHOTO_PRELOAD_LIMIT: 3,
        photoPreloadCache: new Map(),
        Image: FakeImage
    });
    const photos = [
        'https://ap.rdcpix.com/aod-w480_h360_x2.webp?w=1080&q=75',
        'https://ap.rdcpix.com/bod-w480_h360_x2.webp?w=1080&q=75',
        'https://ap.rdcpix.com/cod-w480_h360_x2.webp?w=1080&q=75',
        'https://ap.rdcpix.com/dod-w480_h360_x2.webp?w=1080&q=75',
        'https://ap.rdcpix.com/eod-w480_h360_x2.webp?w=1080&q=75'
    ];
    ctx.preloadAdjacentPhoto(photos, 1, 600);
    assert.equal(created.length, 3);
    assert.equal(created[0].fetchPriority, 'auto');
    assert.equal(created[0].decoded, true);
    assert.equal(created[1].fetchPriority, 'low');
    assert.equal(created[1].decoded, true);
    assert.equal(created[2].fetchPriority, 'low');
    assert.equal(created[2].decoded, false);
    assert.ok(created.every(img => img.decoding === 'async' && img.src.includes('w600_h450_x1.webp')));
    // Repeating the same call reuses cached entries without creating new Image instances.
    ctx.preloadAdjacentPhoto(photos, 1, 600);
    assert.equal(created.length, 3);
    // Transient failure removes the poisoned key so a retry can succeed.
    created[0].onerror();
    assert.equal(ctx.photoPreloadCache.size, 2);
    // Advancing past the cache limit evicts the oldest entry.
    ctx.preloadAdjacentPhoto(photos, 3, 600);
    assert.equal(ctx.photoPreloadCache.size, 3);
});

test('selectListingPhoto preloads at card width and updates drawer thumbnail aria-pressed in O(1)', () => {
    const preloads = [];
    const makeThumb = active => ({
        classes: new Set(active ? ['active'] : []),
        attrs: { 'aria-pressed': String(active) },
        scrolled: false,
        classList: {
            add(c) { this._s.add(c); },
            remove(c) { this._s.delete(c); }
        },
        setAttribute(k, v) { this.attrs[k] = v; },
        scrollIntoView(opts) { this.scrolled = opts.behavior; }
    });
    const t0 = makeThumb(true); t0.classList._s = t0.classes;
    const t1 = makeThumb(false); t1.classList._s = t1.classes;
    const imgEl = { closest: () => ({}) };
    const ctx = context(['selectListingPhoto'], {
        activePhotoIndices: {},
        document: { getElementById: id => id.startsWith('img-') ? imgEl : null },
        applySafeImgSrc() {},
        preloadAdjacentPhoto: (photos, idx, width) => preloads.push({ idx, width }),
        drawerActiveImg: {},
        drawerImgCur: {},
        drawerThumbnailsStrip: {
            children: [t0, t1],
            querySelector: sel => sel === '.drawer-thumb.active' ? t0 : null,
            querySelectorAll() { throw new Error('must not scan all thumbnails'); }
        }
    });
    const prop = { id: 'p1', photos: ['https://example.com/0.jpg', 'https://example.com/1.jpg'] };
    ctx.selectListingPhoto(prop, 1, false);
    assert.deepEqual(preloads, [{ idx: 1, width: 600 }]);
    ctx.selectListingPhoto(prop, 1, true);
    assert.equal(t0.classes.has('active'), false);
    assert.equal(t0.attrs['aria-pressed'], 'false');
    assert.equal(t1.classes.has('active'), true);
    assert.equal(t1.attrs['aria-pressed'], 'true');
    assert.equal(t1.scrolled, 'auto');
    assert.deepEqual(preloads[1], { idx: 1, width: undefined });
});

test('failed server saves remain tracked in pending sync and clear once synced', async () => {
    const store = new Map();
    const storage = {
        getItem: k => store.has(k) ? store.get(k) : null,
        setItem: (k, v) => store.set(k, String(v)),
        removeItem: k => store.delete(k)
    };
    let shouldFail = true;
    const ctx = context(['getPendingSyncRegistry', 'setPendingSyncRegistry', 'recordPendingSync', 'clearPendingSync', 'queueUserUpdate'], {
        STORAGE_PENDING_SYNC_KEY: 'pending',
        localStorage: storage,
        API_WRITES_ENABLED: true,
        apiSaveQueues: new Map(),
        AbortSignal,
        showToast() {},
        fetch: async () => ({ ok: !shouldFail, status: shouldFail ? 500 : 200 })
    });
    assert.equal(await ctx.queueUserUpdate('prop_a', { rating: 4, user_notes: 'keep me' }), false);
    assert.deepEqual(JSON.parse(JSON.stringify(ctx.getPendingSyncRegistry())), { prop_a: { rating: 4, user_notes: 'keep me' } });
    shouldFail = false;
    assert.equal(await ctx.queueUserUpdate('prop_a', { rating: 4, user_notes: 'keep me' }), true);
    assert.deepEqual(JSON.parse(JSON.stringify(ctx.getPendingSyncRegistry())), {});
});

test('writable-mode backup includes server research while restore preserves server authority', () => {
    const ctx = context(['validateBackup', 'buildResearchBackupPayload', 'mergeRestoredHomes'], {
        API_WRITES_ENABLED: true,
        validStage: s => ['', 'Interested', 'Toured'].includes(s),
        Internet: { valid: v => v === null || typeof v === 'object' },
        normalizeFilterState: s => s,
        getUserDataRegistry: () => ({ prop_a: { stage: 'Interested', hidden: false } }),
        allProperties: [{ id: 'prop_a', favorite: true, rating: 5, user_notes: 'server note' }]
    });
    const backup = ctx.buildResearchBackupPayload(() => []);
    assert.deepEqual(JSON.parse(JSON.stringify(backup.homes.prop_a)), { stage: 'Interested', hidden: false, favorite: true, rating: 5, user_notes: 'server note' });

    const writableMerged = ctx.mergeRestoredHomes(
        { prop_a: { favorite: false, stage: '' } },
        { prop_a: { favorite: true, rating: 5, user_notes: 'overwrite?', stage: 'Toured', hidden: true } },
        true
    );
    assert.equal(writableMerged.prop_a.stage, 'Toured');
    assert.equal(writableMerged.prop_a.hidden, true);
    assert.equal(writableMerged.prop_a.favorite, false, 'writable restore must not clobber server-backed fields');
    assert.equal(writableMerged.prop_a.rating, undefined);
    assert.equal(writableMerged.prop_a.user_notes, undefined);

    const staticMerged = ctx.mergeRestoredHomes(
        { prop_a: { favorite: false } },
        { prop_a: { favorite: true, rating: 5, stage: 'Toured' } },
        false
    );
    assert.deepEqual(JSON.parse(JSON.stringify(staticMerged.prop_a)), { favorite: true, rating: 5, stage: 'Toured' });
});
