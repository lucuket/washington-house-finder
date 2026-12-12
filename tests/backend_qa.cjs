// Invoked by backend_qa.py only. Use a disposable loopback server and a fresh browser.
const assert = require('node:assert/strict');
const { chromium } = require(process.env.WHS_PLAYWRIGHT || 'playwright');
const base = 'http://127.0.0.1:' + Number(process.argv[2]);
const readOnly = process.argv[3] === 'public';

(async () => {
    const browser = await chromium.launch({ executablePath: process.env.WHS_BROWSER_EXECUTABLE });
    try {
        const page = await browser.newPage();
        const errors = [], writes = [];
        page.on('pageerror', err => errors.push(err.message));
        page.on('request', req => { if (req.method() !== 'GET') writes.push(req.url()); });
        await page.route(/^https?:\/\/(?!127\.0\.0\.1)/, route => route.abort());
        const health = page.waitForResponse(base + '/api/health');
        await page.goto(base);
        assert.equal((await (await health).json()).read_only, readOnly);
        const card = page.locator('.property-card').first();
        await card.waitFor();
        assert.equal(await page.locator('.property-card').count(), 8);
        assert.equal(await page.locator('#btn-open-scraper').isVisible(), false);
        const endpoint = base + '/api/properties/' + (await card.getAttribute('id')).slice(5);
        const record = async () => (await page.request.get(endpoint)).json();
        assert.equal((await record()).user_notes, '');
        await card.locator('.card-note-trigger').click();
        const note = readOnly ? 'browser-only' : 'isolated-browser-note';
        const saved = !readOnly && page.waitForResponse(r => r.url() === endpoint + '/note' && r.ok());
        await page.fill('#drawer-notes-textarea', note);
        if (saved) await saved;
        else await page.getByText('Saved locally', {exact:true}).waitFor();
        assert.equal((await record()).user_notes, readOnly ? '' : note);
        assert.equal(writes.length, readOnly ? 0 : 1);
        if (!readOnly) await page.evaluate(() => localStorage.clear());
        await page.reload();
        await card.locator('.card-note-trigger').click();
        assert.equal(await page.inputValue('#drawer-notes-textarea'), note);
        assert.deepEqual(errors, []);
        console.log('PASS', readOnly ? 'public browser-only notes and isolation' : 'writable notes survive local storage clearing');
    } finally {
        await browser.close();
    }
})().catch(error => { console.error(error); process.exitCode = 1; });
