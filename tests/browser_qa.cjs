/* Optional real-browser regression runner. No production dependencies.
 * WHS_PLAYWRIGHT: installed Playwright module; WHS_BROWSER_EXECUTABLE: browser.
 * Run: node tests/browser_qa.cjs
 */
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const http = require('node:http');
const { chromium, firefox, webkit } = require(process.env.WHS_PLAYWRIGHT || 'playwright');
const root = path.resolve(__dirname, '..');
const out = path.join(root, 'qa-artifacts', 'performance-review');
const mime = { '.webmanifest':'application/manifest+json', '.html':'text/html', '.js':'application/javascript', '.css':'text/css', '.json':'application/json', '.svg':'image/svg+xml', '.png':'image/png', '.woff2':'font/woff2' };
const errors = [], failedLocalRequests = [], checks = [];
let server, browser;
let listingCount;
const image = '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="375"><rect width="600" height="375" fill="#dce3e8"/></svg>';
async function ready(page) { await page.waitForFunction(count => document.querySelectorAll('.property-card').length > 0 && Number(document.querySelector('#total-count-badge').textContent) === count, listingCount); }
async function visible(page, selector) { await page.locator(selector).waitFor({state:'visible'}); }
async function hidden(page, selector) { await page.locator(selector).waitFor({state:'hidden'}); }
async function openPage(context, scenario, init) {
  const page = await context.newPage();
  page.on('pageerror', e => {errors.push({scenario, message:e.message});console.error('PAGE ERROR',scenario,e.message);});
  page.on('response', r => { if (r.url().startsWith('http://127.0.0.1:') && r.status() >= 400) failedLocalRequests.push({scenario,url:r.url(),status:r.status()}); });
  if (init) await page.addInitScript(init);
  return page;
}
async function check(name, run) { await run(); checks.push(name); console.log('PASS', name); }
(async () => {
  await fs.mkdir(out, {recursive:true});
  const listings = JSON.parse(await fs.readFile(path.join(root,'properties.json'),'utf8'));
  listingCount = listings.length;
  server = http.createServer(async (req,res) => {
    const name = decodeURIComponent(new URL(req.url,'http://localhost').pathname).replace(/^\//,'') || 'index.html';
    const file = path.resolve(root,name);
    if (!file.startsWith(root + path.sep)) { res.writeHead(403);res.end();return; }
    try { const body = await fs.readFile(file);res.writeHead(200, {'Content-Type':mime[path.extname(file)] || 'text/plain','Cache-Control':'no-store'});res.end(body); }
    catch { res.writeHead(404);res.end(); }
  });
  await new Promise(resolve => server.listen(Number(process.env.WHS_QA_PORT || 0), '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const engine = process.env.WHS_BROWSER || 'chromium';
  browser = await ({chromium,firefox,webkit})[engine].launch({headless:true, ...(process.env.WHS_BROWSER_EXECUTABLE ? {executablePath:process.env.WHS_BROWSER_EXECUTABLE} : {})});
  const context = await browser.newContext({viewport:{width:1280,height:900}});
  // Keep regression tests deterministic. A separate smoke run checks live images.
  await context.route(/^https?:\/\/(?!127\.0\.0\.1)/, route => route.fulfill({status:200,contentType:'image/svg+xml',body:image}));
  const page = await openPage(context, 'workflows');
  await page.goto(base); await ready(page);
  await check('compact source loads once; no full JSON or offline bundle downloaded', async () => {
    assert.equal(await page.locator('.property-card').count(),28);
    assert.match(await page.locator('.card-address-block .listing-observed').first().innerText(), /^Seen \d{4}-\d{2}-\d{2}/);
    const names=await page.evaluate(()=>performance.getEntriesByType('resource').map(r=>r.name));
    assert.equal(names.filter(n=>n.includes('properties.compact.json')).length,1);
    assert.ok(!names.some(n=>/\/(properties\.json|data\.js)(\?|$)/.test(n)));
    assert.ok(await page.evaluate(()=>typeof L.markerClusterGroup === 'function'));
    assert.ok(!names.some(n=>n.includes('/api/health')), 'static sites do not probe API routes');
    await page.evaluate(()=>document.fonts.ready);
    assert.ok(await page.evaluate(()=>['Manrope','Fraunces'].every(f=>[...document.fonts].some(face=>face.family===f&&face.status==='loaded'))));
  });
  await check('tour follows sorted results, cycles photos, saves, compares and opens details', async () => {
    await page.selectOption('#sort-dropdown','price_desc');
    const cards=page.locator('.property-card');
    const addresses=await cards.locator('.card-street').allTextContents();
    await page.click('#start-tour');
    await visible(page,'#home-tour');
    assert.equal(await page.textContent('#tour-address'),addresses[0]);
    await page.keyboard.press('ArrowDown');
    assert.equal(await page.textContent('#tour-address'),addresses[1]);
    await page.keyboard.press('f');
    await page.keyboard.press('c');
    assert.equal(await page.getAttribute('#tour-save','aria-pressed'),'true');
    assert.equal(await page.getAttribute('#tour-compare','aria-pressed'),'true');
    await page.keyboard.press('Escape');
    await hidden(page,'#home-tour');
    assert.equal(await cards.nth(1).locator('.card-favorite-btn').getAttribute('aria-pressed'),'true');
    assert.ok(await cards.nth(1).locator('.compare-check').isChecked());
    await page.click('#start-tour');
    await page.click('#tour-next');
    await page.click('#tour-save');
    await page.click('#tour-compare');
    await page.click('#tour-exit');
    await page.selectOption('#sort-dropdown','smart_score');
    await cards.first().locator('.card-photo-counter').click();
    await page.keyboard.press('ArrowRight');
    assert.match(await page.textContent('#tour-count'),/^2 /);
    await page.setViewportSize({width:375,height:812});
    assert.ok(await page.evaluate(()=>document.querySelector('#home-tour').scrollWidth<=innerWidth));
    // The resize event can run after setViewportSize resolves in WebKit.
    await page.waitForFunction(() => document.querySelectorAll('#tour-homes button').length === 2);
    await page.click('#tour-details');
    await hidden(page,'#home-tour');
    await visible(page,'#property-detail-drawer');
    assert.match(await page.innerText('#drawer-observed'), /^Seen \d{4}-\d{2}-\d{2}/);
    await page.keyboard.press('Escape');
    await page.setViewportSize({width:1280,height:900});
  });
  await check('tour fit shows the whole image and toggles back without changing homes', async () => {
    await page.click('#start-tour');
    const photo = page.locator('#tour-image');
    const src = await photo.getAttribute('src');
    const delta = await page.locator('.card-value-signals').first().innerText();
    const tourDelta = await page.textContent('#tour-delta');
    assert.equal(tourDelta.match(/\d+% (?:above|below)/)?.[0],delta.match(/\d+% (?:above|below)/)?.[0]);
    await page.click('#tour-fit');
    assert.equal(await photo.evaluate(img => getComputedStyle(img).objectFit),'contain');
    assert.equal(await page.getAttribute('#tour-fit','aria-pressed'),'true');
    await page.keyboard.press('i');
    assert.equal(await photo.evaluate(img => getComputedStyle(img).objectFit),'cover');
    assert.equal(await photo.getAttribute('src'),src);
    await page.keyboard.press('Escape');
  });
  await check('filter panel, keyboard navigation, coverage disclosure and snapshot context', async () => {
    await page.click('#toggle-filter-panel');
    await hidden(page,'#app-sidebar');
    await page.keyboard.press('/');
    await visible(page,'#app-sidebar');
    assert.equal(await page.evaluate(()=>document.activeElement.id),'search-input');
    await page.focus('#view-tab-grid');
    await page.keyboard.press('ArrowRight');
    assert.equal(await page.getAttribute('#view-tab-split','aria-selected'),'true');
    await page.keyboard.press('Home');
    assert.equal(await page.getAttribute('#view-tab-grid','aria-selected'),'true');
    const research=page.locator('.listing-research').first();
    await research.locator('summary').press('Enter');
    assert.ok(await research.locator('.card-sv-action-btn').isVisible());
    await hidden(page,'#property-detail-drawer');
    await research.locator('summary').press('Enter');
    await page.click('[popovertarget="snapshot-info"]');
    await visible(page,'#snapshot-info');
    await page.keyboard.press('Escape');
    await hidden(page,'#snapshot-info');
  });
  await check('every city has a filtered median and opens its listings', async () => {
    await page.click('#view-tab-analytics');
    const cities=page.locator('#city-distribution-list tr');
    assert.equal(await cities.count(),new Set(listings.map(p=>p.city)).size);
    const city=await cities.first().locator('button').getAttribute('data-city');
    const prices=listings.filter(p=>p.city.toLowerCase()===city).map(p=>p.price).sort((a,b)=>a-b);
    const mid=Math.floor(prices.length/2);
    const median=Math.round((prices[mid]+prices[Math.floor((prices.length-1)/2)])/2);
    assert.equal(await cities.first().locator('td').nth(2).textContent(),'$'+median.toLocaleString('en-US'));
    await page.click('[data-beds="3"]');
    await cities.first().locator('button').click();
    assert.equal(await page.getAttribute('#view-tab-grid','aria-selected'),'true');
    const selected=await page.inputValue('#city-select');
    assert.equal(Number(await page.textContent('#matched-count-badge')),listings.filter(p=>p.city.toLowerCase()===selected&&p.beds>=3).length);
    await page.click('#btn-reset-filters');
  });
  await check('city order follows numeric medians and filters without changing the results', async () => {
    await page.click('#view-tab-analytics');
    for(const [key,column,direction] of [['price',3,1],['unit',4,1],['area',5,-1],['count',1,-1]]) {
      await page.selectOption('#city-order',key);
      const values = await page.locator('#city-distribution-list tr').evaluateAll((rows,i) =>
        rows.map(row => row.cells[i].textContent).filter(text => text !== 'Unknown')
          .map(text => Number(text.replace(/[^0-9]/g,''))),column);
      assert.deepEqual(values,[...values].sort((a,b) => (a-b)*direction));
    }
    assert.equal(Number(await page.textContent('#matched-count-badge')),listingCount);
    await page.click('#view-tab-grid');
  });
  await check('city filters, all sort controls, keyword search and reset', async () => {
    await page.selectOption('#city-select','everett');
    assert.equal(Number(await page.locator('#matched-count-badge').textContent()),listings.filter(p=>p.city.toLowerCase()==='everett').length);
    for(const value of await page.locator('#sort-dropdown option').evaluateAll(opts=>opts.map(o=>o.value))) await page.selectOption('#sort-dropdown',value);
    await page.fill('#search-input','no-such-address-performance-review');
    await visible(page,'#empty-state-notice');
    await page.click('#btn-empty-reset');await ready(page);
    assert.equal(Number(await page.locator('#matched-count-badge').textContent()),listingCount);
  });
  await check('combined filters match known metrics, chips reset individually and sliders cannot cross', async () => {
    const count = async () => Number(await page.textContent('#matched-count-badge'));
    const slide = (id, value) => page.locator('#'+id+'-slider').evaluate((input, v) => {
      input.value = v;
      for (const type of ['input','change']) input.dispatchEvent(new Event(type, {bubbles:true}));
      return Number(input.value);
    }, value);
    for (const selector of ['[data-beds="3"]','[data-baths="2"]','[data-garage="2"]']) {
      await page.click(selector);
      assert.equal(await page.getAttribute(selector,'aria-pressed'),'true');
    }
    await slide('hoa', 100);
    const matches = p => p.beds>=3 && p.baths>=2 && p.garage>=2 && !p.unknown_fields?.includes('hoa') && p.hoa<=100;
    assert.equal(await count(), listings.filter(matches).length);
    await slide('price-max', 550000);
    await slide('sqft-min', 1800);
    assert.equal(await count(), listings.filter(p=>matches(p)&&p.price<=550000&&p.sqft>=1800).length);
    await page.getByRole('button',{name:/Remove filter .*sqft/}).click();
    assert.equal(await count(), listings.filter(p=>matches(p)&&p.price<=550000).length);
    assert.equal(await slide('price-min', 740000), 540000);
    await slide('sqft-min', 2000);
    assert.equal(await slide('sqft-max', 500), 2100);
    await page.click('#btn-reset-filters');
    assert.equal(await count(), listingCount);
  });
  await check('returning cards retain their photo, clear removed comparisons and support paging', async () => {
    const first = page.locator('.property-card').first();
    const original = await first.elementHandle();
    const originalId = await first.getAttribute('id');
    const city = listings.find(p=>'card-'+p.id===originalId)?.city;
    await first.hover();
    await first.locator('.card-nav-arrow.next').click();
    const photo = await first.locator('.card-img').getAttribute('src');
    await first.locator('.compare-check').check();
    await page.selectOption('#city-select',city==='Everett'?'cheney':'everett');
    assert.equal(await original.evaluate(el=>el.isConnected),false);
    await page.click('#btn-compare-clear');
    await page.selectOption('#city-select','all');
    assert.ok(await original.evaluate(el=>el.isConnected));
    assert.equal(await first.locator('.compare-check').isChecked(),false);
    assert.equal(await first.locator('.card-img').getAttribute('src'),photo);
    await first.hover();
    await first.locator('.card-nav-arrow.prev').click();
    const viewport = page.viewportSize();
    for (const width of [viewport.width, 1440, 2560]) {
      await page.setViewportSize({width,height:viewport.height});
      for (const count of [56,84]) {
        await page.click('#btn-load-more-cards');
        assert.equal(await page.locator('.property-card').count(),count);
      }
      await page.click('#btn-reset-filters');
      assert.equal(await page.locator('.property-card').count(),28);
    }
    await page.setViewportSize(viewport);
  });
  let id;
  await check('favorites, notes and ratings survive reload and remain searchable', async () => {
    id=(await page.locator('.property-card').first().getAttribute('id')).replace('card-','');
    await page.locator(`#card-${id} .card-favorite-btn`).click();
    await page.locator(`#card-${id} .card-view-drawer-btn`).click();
    await visible(page,'#property-detail-drawer');
    await page.fill('#drawer-notes-textarea','qa-performance-private-note');
    await page.locator('.star-picker-interactive [data-val="4"]').click();
    assert.equal(await page.textContent('#drawer-score-val'), await page.textContent(`#card-${id} .card-score-badge`));
    assert.equal(await page.locator('.score-factor-row').filter({hasText:'Personal Rating'}).locator('strong').textContent(),'80/100');
    await page.keyboard.press('Escape');
    await page.reload();await ready(page);
    await page.fill('#search-input','qa-performance-private-note');
    await page.waitForFunction(()=>document.querySelectorAll('.property-card').length===1);
    assert.equal(await page.locator('.card-favorite-btn').getAttribute('aria-pressed'),'true');
    assert.equal(await page.locator('.card-star-rating .star[aria-pressed="true"]').getAttribute('data-rate'),'4');
    await page.click('#btn-reset-filters');
  });
  await check('gallery, nested lightbox, Escape and focused notes are stable', async () => {
    const cardImage=page.locator('.property-card').first().locator('.card-img');
    await page.locator('.card-view-drawer-btn').first().click();
    await page.click('#btn-drawer-img-next');
    assert.equal(await page.locator('#drawer-img-cur').textContent(),'2');
    assert.match(await cardImage.getAttribute('src'),/-w600_h450_x1\./,'drawer steps retain a thumbnail-sized card image');
    await page.locator('.drawer-thumb').nth(2).click();
    assert.equal(await page.locator('#drawer-img-cur').textContent(),'3');
    assert.match(await cardImage.getAttribute('src'),/-w600_h450_x1\./,'thumbnail clicks retain a thumbnail-sized card image');
    const counter=page.locator('.card-photo-counter').first();
    assert.ok(await counter.locator('svg').isVisible());
    assert.match(await counter.textContent(),/3\//);
    await page.click('#btn-drawer-fullscreen');await visible(page,'#photo-lightbox-modal');
    await page.click('#btn-lightbox-next');
    await page.keyboard.press('Escape');await hidden(page,'#photo-lightbox-modal');
    await visible(page,'#property-detail-drawer');
    await page.keyboard.press('Escape');await hidden(page,'#property-detail-drawer');
  });
  await check('drawer section shortcuts reveal the section and notes accept focus', async () => {
    await page.locator('.card-view-drawer-btn').first().click();
    for (const section of ['specs','payment','internet-card','deal-eval-card','photos','notes']) {
      await page.click(`.drawer-jumps [data-section="${section}"]`);
      assert.ok(await page.locator('#drawer-'+section).evaluate(el => {
        const panel = el.parentElement.getBoundingClientRect();
        const rect = el.getBoundingClientRect();
        return rect.top >= panel.top - 1 && rect.top < panel.bottom - 25;
      }),section);
    }
    assert.equal(await page.evaluate(()=>document.activeElement.id),'drawer-notes-textarea');
    await page.keyboard.press('Escape');
  });
  await check('compare matrix, clearing comparison and global mortgage assumptions', async () => {
    await page.locator('.compare-check').nth(0).check();await page.locator('.compare-check').nth(1).check();
    await page.click('#btn-open-comparison-matrix');await visible(page,'#comparison-modal');
    assert.ok((await page.locator('#comparison-table-wrapper').textContent()).includes('Private Notes'));
    await page.keyboard.press('Escape');
    await page.click('#btn-compare-clear');
    assert.equal(await page.locator('.compare-check:checked').count(),0);
    await page.locator('.card-mortgage-badge').first().click();
    await page.fill('#calc-interest-rate','0');await page.fill('#calc-down-pct','100');
    assert.equal((await page.locator('#calc-val-pi').textContent()).trim(),'$0/mo');
    await page.keyboard.press('Escape');
    await page.reload();await ready(page);
    await page.locator('.card-mortgage-badge').first().click();
    assert.equal(await page.inputValue('#calc-interest-rate'),'0');
    await page.fill('#calc-interest-rate','6.65');await page.fill('#calc-down-pct','20');
    await page.keyboard.press('Escape');
  });
  await check('map/listing synchronization, bounds, all views and hidden gallery deferral', async () => {
    await page.click('#view-tab-split');await visible(page,'.leaflet-container');
    const address = await page.locator('.card-street').first().textContent();
    await page.fill('#search-input',address);
    await page.waitForFunction(()=>document.querySelector('#matched-count-badge').textContent==='1');
    await page.click('#btn-map-fit-results');
    await page.locator('.realtor-price-pin').first().click();
    await visible(page,'.property-card.active-highlight');
    await visible(page,'.realtor-map-popup');
    await page.check('#map-bounds-filter-toggle');
    await page.fill('#search-input','');
    await page.waitForFunction(()=>Number(document.querySelector('#matched-count-badge').textContent)>1);
    assert.ok(Number(await page.textContent('#matched-count-badge'))<listingCount);
    await page.uncheck('#map-bounds-filter-toggle');
    await ready(page);
    await page.click('#btn-map-reset-view');
    await page.selectOption('#city-select','everett');
    await page.click('#btn-map-fit-results');
    await page.locator('.property-card').first().hover();
    assert.ok(await page.locator('.leaflet-marker-icon').count()>0);
    await page.click('#view-tab-map');
    await page.click('[data-basemap=topo]');
    assert.equal(await page.getAttribute('[data-basemap=topo]','aria-pressed'),'true');
    await page.click('[data-basemap=streets]');
    assert.equal(await page.getAttribute('[data-basemap=topo]','aria-pressed'),'false');
    const before=await page.locator('#cards-grid').getAttribute('data-render-ms');
    await page.selectOption('#city-select','spokane');
    assert.equal(await page.locator('#cards-grid').getAttribute('data-render-ms'),before);
    await page.click('#view-tab-grid');
    assert.ok((await page.locator('.card-city-zip').first().textContent()).includes('Spokane'));
    for(const view of ['deals','analytics','odd','grid']) await page.click('#view-tab-'+view);
    await page.click('#btn-reset-filters');
  });
  await check('deal photos open the matching listing by click and keyboard', async () => {
    await page.click('#view-tab-deals');
    const deal=page.locator('.deal-eval-card-item').nth(1);
    const photo=deal.locator('.deal-thumb-box');
    const address=await deal.locator('.deal-card-addr').textContent();
    for (const open of [()=>photo.locator('img').click(),()=>photo.press('Enter'),()=>deal.locator('.deal-card-footer button').click()]) {
      await open();
      await visible(page,'#property-detail-drawer');
      assert.equal(await page.textContent('#drawer-address'),address);
      await page.keyboard.press('Escape');
      await hidden(page,'#property-detail-drawer');
    }
    await page.click('#view-tab-grid');
  });
  await check('Odd Finds photos open the correct home by click and keyboard', async () => {
    await page.click('#view-tab-odd');
    const card=page.locator('.odd-find-card').first();
    const photo=card.locator('.odd-photo');
    const address=await card.locator('.odd-address strong').textContent();
    for (const open of [()=>photo.locator('img').click(),()=>photo.press('Enter')]) {
      await open();
      await visible(page,'#property-detail-drawer');
      assert.equal(await page.textContent('#drawer-address'),address);
      await page.keyboard.press('Escape');
      await hidden(page,'#property-detail-drawer');
    }
    await page.click('#view-tab-grid');
  });
  await check('hide, undo and restore preserve notes, favorites and ratings across reloads', async () => {
    const research=await openPage(context,'hidden homes');
    await research.goto(base); await ready(research);
    const target=research.locator('#card-'+id);
    const count=async()=>Number(await research.textContent('#matched-count-badge'));
    for (const undo of [true,false]) {
      await target.locator('.card-view-drawer-btn').click();
      await research.click('#drawer-hide-home');
      await hidden(research,'#property-detail-drawer');
      assert.equal(await count(),listingCount-1);
      assert.equal(await target.count(),0);
      if(undo) {
        await research.click('.toast-undo');
        assert.equal(await count(),listingCount);
      }
    }
    await research.reload();await ready(research);
    assert.equal(await count(),listingCount-1);
    assert.equal(await research.textContent('#hidden-count'),'1');
    await research.click('#view-tab-deals');
    await research.click('label[for="filter-hidden-toggle"]');
    assert.equal(await count(),1);
    await target.locator('.card-view-drawer-btn').click();
    assert.equal(await research.inputValue('#drawer-notes-textarea'),'qa-performance-private-note');
    assert.equal(await research.textContent('#drawer-hide-home'),'Restore home');
    await research.click('#drawer-hide-home');
    await research.click('#btn-reset-filters');
    assert.equal(await count(),listingCount);
    assert.equal(await target.locator('.card-favorite-btn').getAttribute('aria-pressed'),'true');
    assert.equal(await target.locator('.star[aria-pressed=true]').getAttribute('data-rate'),'4');
    await research.close();
  });
  await check('dashboard reflects private progress and shared links contain only the listing ID', async () => {
    const t=await openPage(context,'shortlist',()=>{
      Object.defineProperty(navigator,'share',{value:async data=>{window.shared=data;}});
    });
    await t.goto(base);await ready(t);
    await t.click('#favorites-badge-btn');
    await visible(t,'#shortlist-summary');
    const saved=t.locator('#card-'+id);
    await saved.locator('.card-view-drawer-btn').click();
    await t.selectOption('#home-stage','Tour scheduled');
    const address=await t.textContent('#drawer-address');
    await t.click('#share-home');
    const link=await t.evaluate(()=>window.shared.url);
    assert.equal(link,base+'/?home='+id);
    await t.click('#btn-close-drawer');
    await t.selectOption('#stage-filter','Tour scheduled');
    await t.reload();await ready(t);
    assert.equal(await t.textContent('#saved-tours'),'1');
    assert.equal(await t.textContent('#saved-notes'),'1');
    assert.equal(await saved.locator('.saved-research strong').textContent(),'Tour scheduled');
    assert.equal(await saved.locator('.saved-research p').textContent(),'qa-performance-private-note');
    await t.goto(link);await visible(t,'#property-detail-drawer');
    assert.equal(await t.textContent('#drawer-address'),address);
    assert.equal(await t.inputValue('#home-stage'),'Tour scheduled');
    await t.click('#btn-close-drawer');
    assert.equal(await t.locator('.saved-research').first().textContent(),'');
    await t.close();
  });
  await check('drawn areas support undo, cancel, reload, list filtering and removal', async () => {
    const t=await openPage(context,'boundary');
    await t.goto(base);await ready(t);
    await t.click('#view-tab-map');await t.locator('.leaflet-marker-icon').first().waitFor();
    await t.click('#draw-area');
    const box=await t.locator('#leaflet-map').boundingBox();
    for(const [x,y] of [[.05,.2],[.5,.2],[.5,.83],[.05,.83]]) {
      await t.mouse.click(box.x+x*box.width,box.y+y*box.height);
    }
    assert.equal(await t.textContent('#area-instructions'),'4 corners');
    await t.click('#undo-corner');
    assert.equal(await t.textContent('#area-instructions'),'3 corners');
    await t.mouse.click(box.x+.05*box.width,box.y+.83*box.height);
    await t.click('#apply-area');
    const count=Number(await t.textContent('#matched-count-badge'));
    assert.ok(count>0 && count<listingCount);
    await t.click('#draw-area');await t.click('#cancel-area');
    await t.click('#view-tab-grid');
    await t.reload();await ready(t);
    assert.equal(Number(await t.textContent('#matched-count-badge')),count);
    await t.click('[aria-label="Remove filter Drawn area"]');
    assert.equal(Number(await t.textContent('#matched-count-badge')),listingCount);
    await t.close();
  });
  await check('monthly limits, change filters and recently viewed survive reload', async () => {
    const t=await openPage(context,'research filters');
    await t.goto(base); await ready(t);
    await t.fill('#monthly-limit','2500');
    await t.waitForFunction(total => {
      const n = Number(document.querySelector('#matched-count-badge').textContent);
      return n > 0 && n < total && location.hash.includes('maxMonthly=2500');
    }, listingCount);
    const count=Number(await t.textContent('#matched-count-badge'));
    assert.ok(count>0 && count<listingCount);
    for(const payment of await t.locator('.card-mortgage-badge').allTextContents())
      assert.ok(Number(payment.replace(/[^0-9]/g,''))<=2500);
    await t.reload(); await ready(t);
    assert.equal(await t.inputValue('#monthly-limit'),'2500');
    assert.equal(Number(await t.textContent('#matched-count-badge')),count);
    await t.click('#btn-reset-filters');
    assert.equal(await t.inputValue('#monthly-limit'),'');
    const previous=await t.evaluate(()=>window.WHS_PREVIOUS.prices);
    for(const mode of ['new','drop']){
      await t.selectOption('#change-filter',mode);
      const expected=listings.filter(p=>mode==='new'?previous[p.id]===undefined:previous[p.id]>p.price);
      assert.equal(Number(await t.textContent('#matched-count-badge')),expected.length);
      if(expected.length) assert.ok((await t.locator('.listing-change').first().textContent()).includes(mode==='new'?'New':'was'));
    }
    await t.click('#btn-reset-filters');
    await t.locator('.card-view-drawer-btn').first().click();
    const address=await t.textContent('#drawer-address');
    await t.click('#btn-close-drawer');
    await t.reload(); await ready(t);
    await t.click('#recent-homes summary');
    await t.locator('#recent-list button').first().click();
    assert.equal(await t.textContent('#drawer-address'),address);
    await t.close();
  });
  await check('private research backup rejects invalid files and restores across browsers', async () => {
    await page.evaluate(()=>localStorage.setItem('wa_home_search_presets_v1',JSON.stringify([
      {name:'Budget',state:{maxMonthly:2400,change:'drop'}}
    ])));
    await page.click('#research-backup summary');
    const event=page.waitForEvent('download');
    await page.click('#save-backup');
    const file=await (await event).path();
    const data=JSON.parse(await fs.readFile(file,'utf8'));
    assert.equal(data.homes[id].user_notes,'qa-performance-private-note');
    const fresh=await browser.newContext({viewport:{width:1280,height:900}});
    await fresh.route(/^https:/,r=>r.abort());
    const t=await openPage(fresh,'restore');
    await t.goto(base); await ready(t);
    await t.click('#research-backup summary');
    await t.setInputFiles('#backup-file',{name:'bad.json',mimeType:'application/json',buffer:Buffer.from('{}')});
    await t.waitForFunction(()=>document.querySelector('#backup-message').textContent.includes('valid'));
    t.once('dialog',d=>d.dismiss());
    await t.setInputFiles('#backup-file',file);
    await t.waitForFunction(()=>document.querySelector('#backup-message').textContent.includes('cancelled'));
    assert.equal(await t.evaluate(()=>localStorage.getItem('wa_home_search_userdata_v1')),null);
    t.once('dialog',d=>d.accept());
    await Promise.all([t.waitForEvent('load'),t.setInputFiles('#backup-file',file)]);
    await ready(t);
    assert.deepEqual(await t.evaluate(()=>JSON.parse(localStorage.getItem('wa_home_search_userdata_v1'))),data.homes);
    await t.click('#btn-presets-menu');
    await t.locator('.saved-preset-load').filter({hasText:'Budget'}).click();
    assert.equal(await t.inputValue('#monthly-limit'),'2400');
    assert.equal(await t.inputValue('#change-filter'),'drop');
    await fresh.close();
    await page.click('#research-backup summary');
  });
  await check('install manifest and icons resolve under the site root', async () => {
    const result=await page.evaluate(async()=>{
      const manifest=await (await fetch(document.querySelector('link[rel=manifest]').href)).json();
      const icons=[...manifest.icons.map(i=>i.src),document.querySelector('link[rel=apple-touch-icon]').href];
      const sizes=await Promise.all(icons.map(async src=>{const img=new Image();img.src=src;await img.decode();return img.naturalWidth;}));
      return [manifest.display,manifest.start_url,manifest.scope,...sizes];
    });
    assert.deepEqual(result,['standalone','./','./',192,512,180]);
  });
  await check('saved searches, command palette, keyboard focus and CSV export', async () => {
    const prevView = await page.locator('.view-tab-btn.active').getAttribute('data-view');
    await page.click('[data-view="map"]');
    await page.click('#btn-presets-menu');await visible(page,'#preset-dropdown-menu');
    assert.equal(await page.evaluate(() => {
      const m = document.getElementById('preset-dropdown-menu'), r = m.getBoundingClientRect();
      for (let y = r.top + 10; y < r.bottom - 5; y += 24)
        for (let x = r.left + 10; x < r.right - 5; x += 48)
          if (!m.contains(document.elementFromPoint(x, y))) return false;
      return true;
    }), true, 'saved searches overlay must not be occluded by map controls');
    await page.click('[data-preset="three-garage"]');
    assert.ok(Number(await page.locator('#matched-count-badge').textContent())<listingCount);
    assert.equal(await page.locator('#btn-presets-menu').evaluate(el => el.classList.contains('is-active')), true);
    await page.click('#btn-presets-menu');await visible(page,'#preset-dropdown-menu');
    await page.click('#btn-save-current-preset');await visible(page,'#preset-save-form');
    await page.fill('#preset-name','QA Garage Search');
    await page.click('#preset-save-form button[type="submit"]');
    await hidden(page,'#preset-dropdown-menu');
    assert.equal(await page.textContent('#active-preset-label'),'QA Garage Search');
    await page.click('#btn-presets-menu');await visible(page,'#preset-dropdown-menu');
    await page.locator('.is-custom-item .filter-tag-remove').last().click();
    assert.ok(await page.evaluate(() => document.getElementById('preset-dropdown-menu').contains(document.activeElement)));
    await page.keyboard.press('Escape');await hidden(page,'#preset-dropdown-menu');
    await page.click(`[data-view="${prevView || 'grid'}"]`);
    await page.click('#btn-reset-filters');
    await page.keyboard.press('Control+k');await visible(page,'#cmd-palette-modal');
    await page.fill('#cmd-palette-input','Everett');
    assert.ok((await page.locator('#cmd-palette-results').textContent()).includes('Everett'));
    await page.keyboard.press('Escape');
    const download=page.waitForEvent('download');await page.click('#btn-export-csv');
    assert.ok((await download).suggestedFilename().endsWith('.csv'));
  });
  await check('Rainier retains its proportions and the summit stays clear of header text', async () => {
    const heading = page.locator('.market-heading');
    const compact = await page.locator('body').evaluate(el => el.classList.contains('density-compact'));
    for (const [width, height] of [[320,568],[375,812],[430,932],[768,1024],[769,900],[1001,900],[1024,768],[1280,800],[1440,900],[1920,1080],[2560,1440]]) {
      await page.setViewportSize({width,height});
      for (const dense of [false,true]) {
        const result = await heading.evaluate(async (el, dense) => {
          document.body.classList.toggle('density-compact', dense);
          const layer = getComputedStyle(el, '::before');
          const art = new Image();
          art.src = layer.backgroundImage.match(/url\(["']?([^"')]+)/)[1];
          await art.decode();
          const box = el.getBoundingClientRect();
          const w = parseFloat(layer.width);
          const h = parseFloat(layer.height);
          const renderedWidth = h * art.naturalWidth / art.naturalHeight;
          const left = box.right - w + (w - renderedWidth) * parseFloat(layer.backgroundPositionX) / 100;
          // Landmark positions come from the 900-unit panorama (sun center 366, radius 35).
          const sunLeft = left + renderedWidth * (366 - 35) / 900;
          const peak = left + renderedWidth * 514 / 900;
          const textRight = el.querySelector('h2').getBoundingClientRect().right;
          return {size:layer.backgroundSize, ratio:art.naturalWidth / art.naturalHeight,
            fits:w <= renderedWidth + 1 && Math.abs(h - box.height) < 1,
            visible:sunLeft > el.querySelector('h2').getBoundingClientRect().right && peak > textRight && peak < box.right - 12 && peak > box.right - w,
            overflow:el.scrollHeight > el.clientHeight + 1 || document.documentElement.scrollWidth > innerWidth};
        }, dense);
        assert.deepEqual(result, {size:'auto 100%',ratio:900/128,fits:true,visible:true,overflow:false}, JSON.stringify({width,dense,result}));
        await heading.screenshot({path:path.join(out,`${engine}-rainier-${width}${dense?'-compact':''}.png`),animations:'disabled'});
      }
    }
    await page.locator('body').evaluate((el, value) => el.classList.toggle('density-compact', value), compact);
    await page.setViewportSize({width:1280,height:900});
  });
  if (engine !== 'firefox') await check('phone touch navigation filters listings, opens a home and map, and resets', async () => {
    const phone = await browser.newContext({ viewport:{width:320,height:640}, isMobile:true, hasTouch:true });
    await phone.route(/^https?:\/\/(?!127\.0\.0\.1)/, route => route.fulfill({status:200,contentType:'image/svg+xml',body:image}));
    const mobile = await openPage(phone,'phone touch');
    mobile.setDefaultTimeout(7000);
    await mobile.goto(base);
    await ready(mobile);
    await mobile.evaluate(() => document.fonts.ready);
    assert.ok(await mobile.locator('#results-count-label').evaluate(el=>el.scrollWidth<=el.clientWidth+1));
    await mobile.tap('.snapshot-button');
    await visible(mobile,'#snapshot-info');
    assert.match(await mobile.textContent('#snapshot-info'),/cities .*Partial snapshot/);
    await mobile.keyboard.press('Escape');
    await hidden(mobile,'#snapshot-info');
    const photo = mobile.locator('.card-img').first();
    const counter = mobile.locator('.card-photo-counter span').first();
    const before = await counter.textContent();
    if (engine === 'chromium') {
      const touch = await phone.newCDPSession(mobile);
      const box = await photo.boundingBox();
      const send = (type, x) => touch.send('Input.dispatchTouchEvent', {
        type, touchPoints: x ? [{x:box.x + box.width*x, y:box.y + box.height/2}] : []
      });
      await send('touchStart',.7);
      // End the drag at rest, so Chromium doesn't interpret it as a fling
      // and consume the next tap to stop scrolling.
      for (const x of [.6,.5,.4,.32,.3]) await send('touchMove',x);
      await mobile.waitForTimeout(120);
      await send('touchEnd');
      await touch.detach();
    } else {
      // WebKit on Windows lacks a constructible Touch. Exercise the same delegated handler.
      await photo.evaluate(img => {
        const fire = (type,x) => {
          const point = {clientX:x,clientY:280};
          img.dispatchEvent(Object.assign(new Event(type,{bubbles:true,cancelable:true}), {
            touches:type === 'touchstart' ? [point] : [],changedTouches:[point]}));
        };
        fire('touchstart',212);
        fire('touchend',62);
      });
    }
    assert.notEqual(await counter.textContent(),before);
    await hidden(mobile,'#property-detail-drawer');
    await mobile.tap('#mob-nav-split');
    await visible(mobile,'#leaflet-map');
    await hidden(mobile,'.market-heading');
    assert.ok(await mobile.locator('#leaflet-map').evaluate(el=>el.clientHeight>=120),'a usable map remains below the listings');
    await mobile.tap('#mob-nav-grid');
    await mobile.tap('#mob-nav-filters');
    await visible(mobile,'#app-sidebar.mobile-open');
    await mobile.selectOption('#city-select','everett');
    await mobile.tap('#btn-mobile-sidebar-close');
    const expected = listings.filter(p => p.city.toLowerCase() === 'everett').length;
    assert.equal(Number(await mobile.textContent('#matched-count-badge')),expected);
    await mobile.locator('.card-view-drawer-btn').first().tap();
    await visible(mobile,'#property-detail-drawer');
    await mobile.tap('#btn-close-drawer');
    await mobile.tap('#mob-nav-deals');
    const deal=mobile.locator('.deal-eval-card-item').first();
    await deal.locator('.deal-thumb-box img').tap();
    await visible(mobile,'#property-detail-drawer');
    assert.equal(await mobile.textContent('#drawer-address'),await deal.locator('.deal-card-addr').textContent());
    await mobile.tap('#btn-close-drawer');
    await mobile.tap('#mob-nav-map');
    await visible(mobile,'.leaflet-marker-icon');
    await mobile.tap('#mob-nav-grid');
    await mobile.tap('#btn-mobile-filters');
    await mobile.tap('#btn-reset-filters');
    assert.equal(Number(await mobile.textContent('#matched-count-badge')),listingCount);
    await phone.close();
  });
  if (engine !== 'firefox') await check('mobile Odd Finds preserves the list on edge swipe and browser Back', async () => {
    const ctx=await browser.newContext({viewport:{width:430,height:932},isMobile:true,hasTouch:true});
    await ctx.route(/^https?:\/\/(?!127\.0\.0\.1)/, route=>route.fulfill({contentType:'image/svg+xml',body:image}));
    const phone=await openPage(ctx,'drawer back');
    phone.setDefaultTimeout(7000);
    await phone.goto(base); await ready(phone);
    await phone.tap('#mob-nav-odd');
    const card=phone.locator('.odd-find-card').nth(2);
    const photo=card.locator('.odd-photo img');
    await photo.evaluate(el=>el.scrollIntoView({behavior:'instant',block:'center'}));
    const position=()=>phone.locator('#odd-finds-view').evaluate(el=>el.scrollTop);
    await photo.tap();
    await visible(phone,'#property-detail-drawer');
    const before=await position();
    assert.ok(before>0);
    assert.equal(await phone.textContent('#drawer-address'),await card.locator('.odd-address strong').textContent());
    await phone.locator('.drawer-panel').evaluate(el=>Promise.all(el.getAnimations().map(a=>a.finished)));
    const swipe=async (x,y,dx,dy)=>{
      if(engine==='chromium') {
        const touch=await ctx.newCDPSession(phone);
        for(let i=0;i<=5;i++) await touch.send('Input.dispatchTouchEvent',{
          type:i?'touchMove':'touchStart', touchPoints:[{x:x+dx*i/5,y:y+dy*i/5}]
        });
        await touch.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
        await touch.detach();
      } else {
        await phone.evaluate(([x,y,dx,dy])=>{
          const target=document.elementFromPoint(x,y);
          for(const type of ['touchstart','touchmove','touchend']){
            const point={clientX:type==='touchstart'?x:x+dx,clientY:type==='touchstart'?y:y+dy};
            target.dispatchEvent(Object.assign(new Event(type,{bubbles:true,cancelable:true}),
              {touches:type==='touchend'?[]:[point],changedTouches:[point]}));
          }
        },[x,y,dx,dy]);
      }
    };
    await swipe(265,8,-155,2);
    assert.equal(await phone.textContent('#drawer-address'),await phone.locator('.odd-find-card').nth(3).locator('.odd-address strong').textContent());
    await swipe(110,8,155,2);
    assert.equal(await phone.textContent('#drawer-address'),await card.locator('.odd-address strong').textContent());
    const imageBox=await phone.locator('#drawer-active-img').boundingBox();
    const y=imageBox.y+imageBox.height/2;
    const initial=await phone.textContent('#drawer-img-cur');
    await swipe(300,y,-155,0);
    assert.notEqual(await phone.textContent('#drawer-img-cur'),initial);
    await swipe(150,y,155,0);
    assert.equal(await phone.textContent('#drawer-img-cur'),initial);
    await swipe(18,300,32,0);
    await visible(phone,'#property-detail-drawer');
    await swipe(18,300,150,4);
    await hidden(phone,'#property-detail-drawer');
    await phone.waitForFunction(()=>!history.state?.whsListing);
    assert.equal(await position(),before);
    await photo.tap();
    await phone.locator('.similar-home-item').first().tap();
    const next=await phone.textContent('#drawer-address');
    await phone.goBack();
    await hidden(phone,'#property-detail-drawer');
    await visible(phone,'#odd-finds-view');
    await phone.goForward();
    await visible(phone,'#property-detail-drawer');
    assert.equal(await phone.textContent('#drawer-address'),next);
    await phone.locator('.drawer-panel').evaluate(el=>Promise.all(el.getAnimations().map(a=>a.finished)));
    await swipe(210,8,2,30);
    await visible(phone,'#property-detail-drawer');
    await swipe(210,8,2,135);
    await hidden(phone,'#property-detail-drawer');
    await phone.waitForFunction(()=>!history.state?.whsListing);
    await ctx.close();
  });
  await check('430px phone map uses the full height and clears previews outside the region', async () => {
    const phone=await openPage(context,'phone map');
    await phone.setViewportSize({width:430,height:932});
    // Isolate one real pin so clustering and keyword matches cannot affect the pan test.
    const home=listings.find(p=>p.city==='Everett' && p.latitude && p.longitude);
    assert.ok(home);
    await phone.route('**/properties.compact.json*',route=>route.fulfill({json:[home]}));
    await phone.goto(base);
    await visible(phone,'.property-card');
    await phone.click('#mob-nav-map');
    await hidden(phone,'.market-heading');
    await hidden(phone,'.map-search-area-toggle');
    await hidden(phone,'#snapshot-info');
    const bar=await phone.locator('.app-topbar').boundingBox();
    const toolbar=await phone.locator('.workspace-toolbar').boundingBox();
    assert.ok(Math.abs(toolbar.y-bar.y-bar.height)<2);
    await phone.locator('.realtor-price-pin').click();
    await visible(phone,'#mobile-map-preview-card');
    await hidden(phone,'.realtor-map-popup');
    await phone.click('[data-region="spokane"]');
    await hidden(phone,'#mobile-map-preview-card');
    await visible(phone,'.map-search-area-toggle');
    await phone.click('.map-search-area-toggle');
    await phone.waitForFunction(()=>document.querySelector('#matched-count-badge').textContent==='0');
    await hidden(phone,'.map-search-area-toggle');
    assert.ok((await phone.locator('.workspace-toolbar').boundingBox()).height<115);
    await phone.getByRole('button',{name:'Remove filter Visible map area'}).click();
    assert.equal(await phone.textContent('#matched-count-badge'),'1');
    await phone.screenshot({path:path.join(out,`${engine}-430-map.png`)});
    await phone.close();
  });
  for(const width of [320,360,375,768,769,1024,1280,1360,1440,1920,2560]) await check(`responsive light layout at ${width}px`, async () => {
    await page.setViewportSize({width,height:width===2560?1440:900});
    assert.equal(await page.getAttribute('html','data-theme'), 'light');
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    assert.ok(await page.locator('.property-card').first().locator('.spec-val').evaluateAll(
      values=>values.every(el=>el.scrollWidth<=el.clientWidth+1)), 'specifications must be readable');
    assert.ok(await page.evaluate(()=>['.app-topbar','.workspace-toolbar','.card-body'].every(selector=>{
      const el=document.querySelector(selector);
      return el.scrollWidth<=el.clientWidth+1;
    })));
    if(width<=768) {
      await page.click('#btn-mobile-filters');await visible(page,'#app-sidebar.mobile-open');await page.click('#btn-mobile-sidebar-close');
      await page.locator('#app-sidebar').evaluate(el=>Promise.all(el.getAnimations().map(a=>a.finished.catch(()=>{}))));
      assert.ok(await page.locator('#app-sidebar').evaluate(el=>el.getBoundingClientRect().right<=1));
      assert.equal(await page.locator('#app-sidebar').evaluate(el=>getComputedStyle(el).boxShadow),'none');
    }
    else await page.click('#view-tab-grid');
    await page.screenshot({path:path.join(out,`${engine}-${width}-light.png`)});
    if(width===2560 || width===1440) {
      await page.click('#view-tab-split');
      await page.locator('.leaflet-marker-icon:visible').first().waitFor();
      const grid=await page.locator('#cards-grid').boundingBox();
      const map=await page.locator('#leaflet-map').boundingBox();
      assert.ok(grid.x+grid.width<=map.x && map.x+map.width<=width+1 && map.height>400);
      await page.locator('.card-view-drawer-btn').first().click();
      await visible(page,'#property-detail-drawer');
      await page.locator('.drawer-panel').evaluate(el=>Promise.all(el.getAnimations().map(a=>a.finished)));
      assert.ok(await page.locator('#property-detail-drawer').evaluate(el=>{
        const r=el.getBoundingClientRect();
        return r.left>=0 && r.right<=innerWidth+1 && r.bottom<=innerHeight+1 && el.scrollWidth<=el.clientWidth+1;
      }), 'drawer should fit the viewport');
      await page.keyboard.press('Escape');
      await hidden(page,'#property-detail-drawer');
      await page.click('#view-tab-grid');
    }
  });
  await check('simulated authorized refresh sends criteria, renders progress and escapes logs', async () => {
    const scan = await openPage(context,'simulated refresh');
    const html = await fs.readFile(path.join(root,'index.html'),'utf8');
    await scan.route(base+'/', route=>route.fulfill({contentType:'text/html',
      body:html.replace('<head>','<head><meta name="whs-api" content="enabled">')}));
    await scan.route('**/api/health', route=>route.fulfill({json:{status:'ok',read_only:false,scraping_authorized:true}}));
    let payload, polls=0;
    await scan.route('**/api/search', route=>{
      payload=route.request().postDataJSON();
      return route.fulfill({json:{status:'started'}});
    });
    await scan.route('**/api/status', route=>{
      const active=++polls===1;
      return route.fulfill({json:{is_active:active,progress:active?50:100,
        message:active?'Checking listings':'Completed',logs:['[MATCH] <b>Sample</b>']}});
    });
    await scan.goto(base);
    await ready(scan);
    await scan.selectOption('#city-select','everett');
    await scan.click('#btn-open-scraper');
    await scan.click('#btn-start-live-scrape');
    await scan.locator('#scraper-pct-text').filter({hasText:'50%'}).waitFor({timeout:5000});
    assert.equal(payload.location,'everett');
    assert.equal(await scan.locator('#scraper-terminal b').count(),0);
    assert.match(await scan.textContent('#scraper-terminal'),/<b>Sample/);
    await scan.waitForFunction(()=>document.querySelector('#scraper-pct-text').textContent==='100%');
    assert.ok(await scan.isEnabled('#btn-start-live-scrape'));
    await scan.keyboard.press('Escape');
    await hidden(scan,'#scraper-modal');
    await scan.close();
  });
  await check('legacy browser APIs and denied storage preserve core research', async () => {
    const legacy=await openPage(context,'legacy APIs',()=>{
      AbortSignal.timeout=undefined;
      Array.prototype.at=undefined;
      window.ResizeObserver=undefined;
      const native=window.matchMedia.bind(window);
      window.matchMedia=query=>{const media=native(query);media.addEventListener=undefined;return media;};
      Object.defineProperty(window,'localStorage',{get(){throw new DOMException('Storage denied','SecurityError');}});
      Object.defineProperty(navigator,'clipboard',{value:undefined,configurable:true});
    });
    await legacy.goto(base);
    await ready(legacy).catch(async error => { console.error('Legacy load status', await legacy.locator('#results-count-label').textContent()); throw error; });
    await legacy.locator('.card-view-drawer-btn').first().click();
    await legacy.click('#btn-copy-address');
    await legacy.fill('#drawer-notes-textarea','session note');
    await legacy.keyboard.press('Escape');
    await legacy.click('#view-tab-split');await visible(legacy,'.leaflet-container');
    await legacy.close();
  });
  await check('unknown area stays unranked in comparison, lightbox and Top Deals', async () => {
    const unknown=await openPage(context,'unknown area');
    // Test fixtures only; leave the source dataset untouched.
    const fixtures=listings.map((p,i)=>i<2 ? {...p, address:`${i+1} QA-unreported-area`, price:450000,
      sqft:0, unknown_fields:[...new Set([...(p.unknown_fields||[]),'sqft'])]} : p);
    await unknown.route('**/properties.compact.json*',r=>r.fulfill({contentType:'application/json',body:JSON.stringify(fixtures)}));
    await unknown.goto(base);await ready(unknown);
    await unknown.fill('#search-input','qa-unreported-area');
    await unknown.waitForFunction(()=>document.querySelectorAll('.property-card').length===2);
    await unknown.click('#start-tour');
    assert.equal(await unknown.textContent('#tour-delta'),'No price comparison');
    await hidden(unknown,'#tour-chart');
    await unknown.click('#tour-exit');
    await unknown.click('#view-tab-analytics');
    assert.equal(await unknown.textContent('#an-avg-ppsqft'),'Unknown');
    await unknown.click('#view-tab-grid');
    await unknown.locator('.compare-check').nth(0).check();await unknown.locator('.compare-check').nth(1).check();
    await unknown.click('#btn-open-comparison-matrix');await visible(unknown,'#comparison-modal');
    for(const label of ['Price / SqFt','Living Area']) {
      const row=unknown.locator('.comparison-table tr').filter({has:unknown.locator('th',{hasText:label})});
      assert.equal(await row.locator('.best-metric-cell').count(),0);
      assert.deepEqual(await row.locator('td').allTextContents(),['Unknown','Unknown']);
    }
    await unknown.check('#differences-only');
    assert.equal(await unknown.locator('.comparison-table tbody tr.shared-fact:visible').count(),0);
    assert.ok(await unknown.locator('.comparison-table tbody tr.shared-fact').count()>=2);
    assert.ok(await unknown.locator('.comparison-table tbody button').first().isVisible());
    await unknown.uncheck('#differences-only');
    await unknown.setViewportSize({width:375,height:900});
    const matrix = unknown.locator('#comparison-table-wrapper');
    assert.ok(await matrix.evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'two columns fit at 375px');
    await unknown.setViewportSize({width:320,height:640});
    const position=await unknown.locator('#comparison-table-wrapper').evaluate(wrapper=>{
      wrapper.scrollLeft=200;
      wrapper.scrollTop=220;
      return {vertical:wrapper.scrollTop,top:wrapper.getBoundingClientRect().top,
        heading:wrapper.querySelector('thead th:nth-child(2)').getBoundingClientRect().top,
        scroll:wrapper.scrollLeft, wrapper:wrapper.getBoundingClientRect().left,
        label:wrapper.querySelector('tbody th').getBoundingClientRect().left};
    });
    assert.ok(position.vertical>0 && Math.abs(position.heading-position.top)<2,'home headings stay pinned');
    assert.ok(position.scroll>0,'comparison should scroll horizontally on mobile');
    assert.ok(Math.abs(position.label-position.wrapper)<=25,'row label stays pinned inside the padded wrapper');
    await unknown.screenshot({path:path.join(out,`${engine}-320-comparison-unknown.png`),animations:'disabled'});
    await unknown.keyboard.press('Escape');
    await unknown.setViewportSize({width:1280,height:900});
    await unknown.locator('.card-view-drawer-btn').first().click();
    await unknown.click('#btn-drawer-fullscreen');await visible(unknown,'#photo-lightbox-modal');
    assert.match(await unknown.locator('#lightbox-specs').textContent(),/Unknown/);
    assert.doesNotMatch(await unknown.locator('#lightbox-specs').textContent(),/0 sqft/);
    await unknown.keyboard.press('Escape');await unknown.keyboard.press('Escape');
    await unknown.click('#view-tab-deals');
    assert.equal(await unknown.locator('.deal-eval-card-item').count(),2);
    const deals=await unknown.locator('#deals-evaluation-grid').textContent();
    assert.match(deals,/Benchmark unavailable/);
    assert.doesNotMatch(deals,/At benchmark|\$450000\/sf|\$null|NaN/);
    assert.equal(await unknown.locator('#deals-avg-discount').textContent(),'Unavailable');
    assert.equal(await unknown.locator('#deals-avg-dollar-savings').textContent(),'Unavailable');
    await unknown.close();
  });
  await check('malformed compact payload falls back to the original JSON', async () => {
    const fallback=await openPage(context,'fallback');
    await fallback.route('**/properties.compact.json*',r=>r.fulfill({contentType:'application/json',body:'{"format":"unknown"}'}));
    await fallback.goto(base);await ready(fallback);await fallback.close();
  });
  await check('nearby filters use paired speeds and private address checks survive reload', async () => {
    const net=await openPage(context,'internet');
    await net.goto(base);await ready(net);
    await net.click('#internet-tools summary');
    await net.waitForFunction(()=>document.querySelector('#net-provider').options.length>1);
    await net.selectOption('#net-tech','Fiber');
    const fiber=Number(await net.textContent('#matched-count-badge'));
    assert.ok(fiber>0 && fiber<listingCount);
    await net.check('#net-symmetric');
    const symmetric=Number(await net.textContent('#matched-count-badge'));
    assert.ok(symmetric>0 && symmetric<fiber);
    await net.locator('.card-view-drawer-btn').first().click();
    await net.click('[data-section=internet-card]');
    assert.ok(await net.isHidden('#provider-reports'));
    assert.match(await net.innerText('#net-overview'), /Address unverified/);
    assert.equal(await net.locator('#property-detail-drawer a[href*="broadbandmap.fcc.gov"]').count(), 1);
    await net.locator('#net-nearby summary').press('Enter');
    await visible(net,'#provider-reports table');
    assert.ok(await net.locator('#provider-reports tbody tr').count() > 0);
    await net.click('#net-nearby summary');
    await net.click('#net-record summary');
    await net.selectOption('#net-form [name=result]','unavailable');
    assert.ok(await net.isDisabled('#net-form [name=down]') && await net.isDisabled('#net-form [name=up]'));
    await net.selectOption('#net-form [name=result]','provider');
    await net.fill('#net-form [name=provider]','Test & check');
    await net.selectOption('#net-form [name=tech]','Fiber');
    await net.fill('#net-form [name=down]','1000');
    await net.fill('#net-form [name=up]','1000');
    await net.fill('#net-form [name=notes]','private verification');
    await net.click('#net-form button[type=submit]');
    assert.match(await net.textContent('#drawer-bb-main-status'),/Provider confirmed/);
    assert.equal(await net.textContent('#net-service'),'Test & check · Fiber');
    assert.equal(await net.textContent('#net-rate'),'1000↓ 1000↑ Mbps');
    assert.doesNotMatch(await net.innerText('#net-overview'),/unverified|nearby/i);
    await net.click('#btn-close-drawer');
    await net.selectOption('#net-evidence','verified');
    assert.equal(await net.textContent('#matched-count-badge'),'1');
    await net.reload();await ready(net);
    assert.equal(await net.textContent('#matched-count-badge'),'1');
    assert.equal(await net.locator('.bb-type-pill').first().textContent(),'Provider confirmed');
    await net.locator('.card-view-drawer-btn').first().click();
    assert.equal(await net.inputValue('#net-form [name=notes]'),'private verification');
    await net.click('#net-record summary');
    await net.fill('#net-form [name=notes]','unfinished edit');
    const peer=await openPage(context,'internet sync');
    await peer.goto(net.url());await ready(peer);
    const saved=await net.getAttribute('#btn-drawer-favorite','aria-pressed');
    await peer.locator('.card-favorite-btn').click();
    await net.waitForFunction(old=>document.querySelector('#btn-drawer-favorite').getAttribute('aria-pressed')!==old,saved);
    assert.ok(await net.isVisible('#net-form'));
    assert.equal(await net.inputValue('#net-form [name=notes]'),'unfinished edit');
    await peer.click('.card-view-drawer-btn');
    await peer.click('[data-section=internet-card]');
    await peer.click('#net-record summary');
    await peer.fill('#net-form [name=provider]','Updated provider');
    await peer.click('#net-form button[type=submit]');
    await net.waitForFunction(()=>document.querySelector('#net-service').textContent.includes('Updated provider'));
    assert.equal(await net.inputValue('#net-form [name=notes]'),'unfinished edit');
    await peer.close();
    await net.click('#net-clear');
    assert.equal(await net.textContent('#matched-count-badge'),'0');
    await net.close();
  });
  await check('slow optional coverage never blocks listings or interrupts note editing', async () => {
    const delayed=await openPage(context,'delayed coverage');
    let release;
    const gate=new Promise(resolve=>release=resolve);
    await delayed.route('**/data/coverage.json*',async route=>{await gate;await route.continue();});
    await delayed.goto(base);await ready(delayed);
    assert.ok((await delayed.locator('.card-broadband-block').first().textContent()).includes('Loading coverage'));
    await delayed.evaluate(()=>window.__firstCard=document.querySelector('.property-card'));
    await delayed.locator('.card-view-drawer-btn').first().click();
    await delayed.fill('#drawer-notes-textarea','qa-delayed-coverage-note');
    release();
    await delayed.waitForFunction(()=>!document.querySelector('.card-broadband-block').textContent.includes('Loading coverage'));
    assert.equal(await delayed.inputValue('#drawer-notes-textarea'),'qa-delayed-coverage-note');
    assert.equal(await delayed.evaluate(()=>document.activeElement.id),'drawer-notes-textarea');
    assert.ok(await delayed.evaluate(()=>window.__firstCard===document.querySelector('.property-card')));
    await delayed.close();
  });
  await check('file preview loads the complete offline bundle with external services blocked', async () => {
    const file=await openPage(context,'file preview');
    await file.goto(pathToFileURL(path.join(root,'index.html')).href);await ready(file);
    await file.locator('.card-view-drawer-btn').first().click();await visible(file,'#property-detail-drawer');await file.close();
  });
  assert.deepEqual(errors,[],'unhandled application errors');
  assert.deepEqual(failedLocalRequests,[],'failed local requests');
  await fs.writeFile(path.join(out,`browser-${engine}.json`),JSON.stringify({engine,browserVersion:browser.version(),listingCount,checks,errors,failedLocalRequests},null,2));
  console.log(`${checks.length} browser checks passed in ${engine}`);
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(async()=>{if(browser)await browser.close();if(server)await new Promise(r=>server.close(r));});
