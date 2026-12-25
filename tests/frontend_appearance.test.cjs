// Run: node --test tests/frontend_*.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');
const storageMod = require('../storage.js');
const source = readFileSync(join(__dirname, '..', 'app.js'), 'utf8');
function fn(name) {
    const functions = [...source.matchAll(/^    (?:async )?function (\w+)\(/gm)];
    const index = functions.findIndex(m => m[1] === name);
    assert.ok(index >= 0, name);
    return source.slice(functions[index].index, functions[index + 1]?.index);
}
function context(functions, globals) {
    const ctx = vm.createContext(globals);
    vm.runInContext(functions.map(fn).join('\n'), ctx);
    return ctx;
}

test('light mode is the only supported appearance with no dark-mode toggle or CSS', () => {
    const html = readFileSync(join(__dirname, '..', 'index.html'), 'utf8');
    const themeCss = readFileSync(join(__dirname, '..', 'theme.css'), 'utf8');
    const stylesCss = readFileSync(join(__dirname, '..', 'styles.css'), 'utf8');
    const tourCss = readFileSync(join(__dirname, '..', 'tour.css'), 'utf8');
    assert.match(html, /<html [^>]*data-theme="light"/);
    assert.doesNotMatch(html + source, /btn-theme-toggle|wa_home_search_theme_v1|prefers-color-scheme|toggleTheme/);
    assert.doesNotMatch(themeCss + stylesCss + tourCss, /data-theme="dark"/);
});

test('static hosting never probes or advertises the scraper', async () => {
    const ctx = context(['detectBackendCapabilities'], {
        API_CANDIDATE: false, fetch() { assert.fail('static site must not probe the API'); },
    });
    await ctx.detectBackendCapabilities();
});

test('backend capability detection requires a writable, authorized, healthy server', async () => {
    for (const [health, expected] of [
        [{ status: 'ok', read_only: false, scraping_authorized: true }, true],
        [{ status: 'ok', read_only: true, scraping_authorized: true }, false],
        [{ status: 'ok', read_only: false, scraping_authorized: false }, false],
        [{ status: 'something-else', read_only: false, scraping_authorized: true }, false],
    ]) {
        let hidden = true;
        const ctx = context(['detectBackendCapabilities'], {
            API_CANDIDATE: true, API_WRITES_ENABLED: false, scraperAvailable: false,
            fetchJson: (url, timeout) => storageMod.fetchJson(url, timeout, {
                AbortController, setTimeout, clearTimeout,
                fetch: async () => ({ ok: true, json: async () => health })
            }),
            document: { getElementById: () => ({ classList: { toggle: (_, value) => { hidden = value; } } }) },
        });
        await ctx.detectBackendCapabilities();
        assert.equal(ctx.scraperAvailable, expected);
        assert.equal(hidden, !expected);
        assert.equal(ctx.API_WRITES_ENABLED, health.status === 'ok' && !health.read_only);
    }
});

test('preset panel stays inside mobile, tablet, desktop and short viewports', () => {
    for (const [width, height, right, bottom] of [[375, 812, 370, 56], [768, 500, 600, 56],
        [1280, 900, 800, 56], [320, 160, 315, 140]]) {
        const panel = { style: {}, classList: { toggle() {} }, querySelector: () => ({ focus() {} }) };
        const attrs = {};
        const ctx = context(['positionPresetMenu', 'setPresetMenuOpen'], {
            presetDropdownMenu: panel, window: { innerWidth: width, innerHeight: height },
            document: { getElementById: () => null }, btnSaveCurrentPreset: null,
            btnPresetsMenu: { setAttribute: (k, v) => { attrs[k] = v; },
                getBoundingClientRect: () => ({ right, bottom }), focus() {} },
        });
        ctx.setPresetMenuOpen(true);
        const left = parseFloat(panel.style.left), top = parseFloat(panel.style.top);
        assert.ok(left >= 8);
        assert.ok(left + Math.min(320, width - 16) <= width - 8);
        assert.ok(top + parseFloat(panel.style.maxHeight) <= height - 8);
        ctx.setPresetMenuOpen(false);
        assert.equal(attrs['aria-expanded'], 'false');
    }
});

test('rapid note editing across homes saves both local notes before the debounce fires', () => {
    const a = { id: 'a' }, b = { id: 'b' }, saved = {};
    const ctx = context(['saveDrawerNotesDebounced'], {
        selectedPropId: 'a', getPropertyById: id => id === 'a' ? a : b,
        drawerNotesTextarea: { value: 'First private note' }, drawerNoteStatus: {},
        persistUserData: (id, patch) => { saved[id] = patch; }, API_WRITES_ENABLED: false,
        noteSaveTimers: new Map(), clearTimeout() {}, setTimeout() { return 1; },
    });
    ctx.saveDrawerNotesDebounced();
    ctx.selectedPropId = 'b';
    ctx.drawerNotesTextarea.value = 'Second private note';
    ctx.saveDrawerNotesDebounced();
    assert.equal(saved.a.user_notes, 'First private note');
    assert.equal(saved.b.user_notes, 'Second private note');
    assert.ok(a._searchCorpus.includes('first private note'));
});

test('semantic text colors meet AA contrast on both primary and tinted surfaces', () => {
    const css = readFileSync(join(__dirname, '..', 'theme.css'), 'utf8');
    const sections = css.split(':root[data-theme="dark"]');
    const base = { '--bg-surface': '#ffffff', '--bg-page': '#f8fafc', '--bg-surface-secondary': '#f1f5f9',
        '--text-primary': '#0f172a', '--text-secondary': '#334155', '--brand-primary': '#24547a' };
    const tokens = section => Object.fromEntries([...section.matchAll(/(--[\w-]+):\s*(#[a-fA-F0-9]{6})/g)].map(m => [m[1], m[2]]));
    const theme = { ...base, ...tokens(sections[0]) };
    const luminance = hex => hex.slice(1).match(/../g).map(c => parseInt(c, 16) / 255)
        .map(c => c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4)
        .reduce((sum, c, i) => sum + c * [.2126, .7152, .0722][i], 0);
    const pairs = ['positive', 'warning', 'info', 'negative', 'violet', 'odd'].map(c => [`--${c}-ink`, `--${c}-bg`]);
    for (const ink of ['--text-primary', '--text-secondary', '--text-muted', '--brand-primary']) {
        pairs.push([ink, '--bg-surface'], [ink, '--bg-surface-secondary']);
    }
    for (const [ink, bg] of pairs) {
        const a = luminance(theme[ink]), b = luminance(theme[bg]);
        const ratio = (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
        assert.ok(ratio >= 4.5, `${ink} on ${bg}: ${ratio.toFixed(2)}`);
    }
});

test('saved searches overlay lives outside topbar stacking context and layers above workspace', () => {
    const html = readFileSync(join(__dirname, '..', 'index.html'), 'utf8');
    const css = readFileSync(join(__dirname, '..', 'styles.css'), 'utf8');
    const themeCss = readFileSync(join(__dirname, '..', 'theme.css'), 'utf8');
    const tokens = Object.fromEntries([...themeCss.matchAll(/(--z-[\w-]+):\s*(\d+)/g)].map(m => [m[1], Number(m[2])]));
    const resolveZ = selector => {
        const raw = css.match(new RegExp(`${selector}\\s*\\{[^}]*z-index:\\s*([^;\\n]+)`))?.[1]?.trim();
        const varMatch = raw?.match(/^var\((--z-[\w-]+)\)$/);
        return varMatch ? tokens[varMatch[1]] : Number(raw);
    };
    const headerEnd = html.indexOf('</header>');
    const menuIndex = html.indexOf('id="preset-dropdown-menu"');
    const backdropIndex = html.indexOf('id="preset-backdrop"');
    assert.ok(headerEnd > 0 && menuIndex > headerEnd, 'preset-dropdown-menu must live outside <header class="app-topbar">');
    assert.ok(backdropIndex > headerEnd, 'preset-backdrop must live outside <header class="app-topbar">');
    const menuZ = resolveZ('\\.preset-dropdown-menu');
    const backdropZ = resolveZ('\\.preset-backdrop');
    assert.ok(menuZ >= 2600, `expected .preset-dropdown-menu z-index >= 2600, got ${menuZ}`);
    assert.ok(backdropZ === menuZ - 1, `expected .preset-backdrop z-index (${backdropZ}) directly below menu (${menuZ})`);
});
