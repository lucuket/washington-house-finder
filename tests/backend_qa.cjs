// Invoked by backend_qa.py only. Use a disposable loopback server and a fresh browser.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { chromium } = require(process.env.WHS_PLAYWRIGHT || 'playwright');
const base = 'http://127.0.0.1:' + Number(process.argv[2]);
const readOnly = process.argv[3] === 'public';

(async () => {
    const browser = await chromium.launch({ executablePath: process.env.WHS_BROWSER_EXECUTABLE });
    try {
        const page = await browser.newPage({ acceptDownloads: true });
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
        const propId = (await card.getAttribute('id')).slice(5);
        const endpoint = base + '/api/properties/' + propId;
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
        if (!readOnly) {
            // Browser-local research (stage) must be exportable and restorable in writable mode
            // without overwriting server-saved notes/favorites/ratings.
            await page.selectOption('#home-stage', 'Interested');
            await page.click('#btn-close-drawer');
            assert.equal(await page.locator('#research-backup').isVisible(), true);
            await page.click('#research-backup summary');
            const downloadPromise = page.waitForEvent('download');
            await page.click('#save-backup');
            const backupPath = await (await downloadPromise).path();
            const backupData = JSON.parse(await fs.readFile(backupPath, 'utf8'));
            assert.equal(backupData.homes[propId].stage, 'Interested');
            assert.equal(backupData.homes[propId].user_notes, note);

            // Clearing localStorage keeps server note; restoring backup recovers stage while preserving server note.
            await page.evaluate(() => localStorage.clear());
            await page.reload();
            await card.locator('.card-note-trigger').click();
            assert.equal(await page.inputValue('#drawer-notes-textarea'), note);
            assert.equal(await page.inputValue('#home-stage'), '');
            await page.click('#btn-close-drawer');

            backupData.homes[propId].user_notes = 'stale-backup-note-must-not-win';
            await page.click('#research-backup summary');
            page.once('dialog', d => d.accept());
            await Promise.all([
                page.waitForEvent('load'),
                page.setInputFiles('#backup-file', {
                    name: 'backup.json',
                    mimeType: 'application/json',
                    buffer: Buffer.from(JSON.stringify(backupData))
                })
            ]);
            await card.locator('.card-note-trigger').click();
            assert.equal(await page.inputValue('#home-stage'), 'Interested');
            assert.equal(await page.inputValue('#drawer-notes-textarea'), note);

            // A failed PATCH save on a second listing must remain queued in pending sync,
            // survive reload, and retry automatically without disturbing the first listing.
            await page.click('#btn-close-drawer');
            const secondCard = page.locator('.property-card').nth(1);
            const secondId = (await secondCard.getAttribute('id')).slice(5);
            const secondEndpoint = base + '/api/properties/' + secondId;
            const secondRecord = async () => (await page.request.get(secondEndpoint)).json();
            await secondCard.locator('.card-note-trigger').click();
            let failOnce = true;
            await page.route(secondEndpoint + '/note', route => {
                if (failOnce && route.request().method() === 'PATCH') {
                    failOnce = false;
                    return route.fulfill({ status: 500, contentType: 'application/json', body: '{"detail":"transient"}' });
                }
                return route.continue();
            });
            const failedSave = page.waitForResponse(r => r.url() === secondEndpoint + '/note' && r.status() === 500);
            await page.fill('#drawer-notes-textarea', 'recovered-after-failure');
            await failedSave;
            assert.equal((await secondRecord()).user_notes, '');

            const retrySync = page.waitForResponse(r => r.url() === secondEndpoint + '/note' && r.ok());
            await page.reload();
            await retrySync;
            await secondCard.locator('.card-note-trigger').click();
            assert.equal(await page.inputValue('#drawer-notes-textarea'), 'recovered-after-failure');
            assert.equal((await secondRecord()).user_notes, 'recovered-after-failure');
            assert.equal((await record()).user_notes, note);
        } else {
            await page.reload();
            await card.locator('.card-note-trigger').click();
            assert.equal(await page.inputValue('#drawer-notes-textarea'), note);
        }
        assert.deepEqual(errors, []);
        console.log('PASS', readOnly ? 'public browser-only notes and isolation' : 'writable notes, backup restore, and failed-save recovery');
    } finally {
        await browser.close();
    }
})().catch(error => { console.error(error); process.exitCode = 1; });
