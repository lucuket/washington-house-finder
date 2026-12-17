#!/usr/bin/env node
/* Capture visual UI history screenshots and generate README.md + index.html gallery.
 *
 * Environment variables:
 *   WHS_PLAYWRIGHT          Path to installed playwright module (default: 'playwright')
 *   WHS_BROWSER_EXECUTABLE  Optional path to Chrome/Chromium executable
 *
 * Usage:
 *   node scripts/ui_history.cjs --backfill --out <dir>
 *   node scripts/ui_history.cjs --current --out <dir>
 *   node scripts/ui_history.cjs --commits sha1,sha2 --out <dir>
 *   node scripts/ui_history.cjs --rebuild-pages --out <dir>
 */

'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { execFileSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..');

const DEFAULT_MILESTONES = [
  { sha: 'de8958a', label: 'Initial House Finder Release' },
  { sha: '2a2dcca', label: 'Washington Home Search Workstation' },
  { sha: '82342df', label: 'Top Value Deals & Scorecard' },
  { sha: '1cad6ee', label: 'FCC Broadband Badges & Mobile Layout' },
  { sha: '1fecff8', label: 'Keyless Esri GIS Maps & Modernized Topbar' },
  { sha: '5c0f5a3', label: 'UI/UX Overhaul & Badge Polish' },
  { sha: '89cc95d', label: 'Listings-First Layout & Resizable Map' },
  { sha: 'eb721dc', label: 'Odd Finds Collection' },
  { sha: 'bca96ae', label: 'Complete Dark Mode & Research UI Polish' },
  { sha: 'c8c718d', label: 'Workstation UI & Dark Mode Overhaul' },
  { sha: 'ec283dd', label: 'Interactive Tours & Market Comparisons' },
  { sha: 'aa61c22', label: 'Coastal Artwork Redesign' },
  { sha: '7766abb', label: 'Current Workstation & Fiber Verification' },
];

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.cjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

function loadPlaywright() {
  const candidates = [
    process.env.WHS_PLAYWRIGHT,
    'playwright',
    path.join(os.tmpdir(), 'whs-browser', 'node_modules', 'playwright'),
  ].filter(Boolean);

  for (const mod of candidates) {
    try {
      return require(mod);
    } catch {
      // try next candidate
    }
  }
  throw new Error(
    'Playwright not found. Set WHS_PLAYWRIGHT or install playwright.'
  );
}

function resolveBrowserExecutable() {
  if (process.env.WHS_BROWSER_EXECUTABLE) {
    return process.env.WHS_BROWSER_EXECUTABLE;
  }
  if (process.platform === 'win32') {
    const winChrome = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
    if (fs.existsSync(winChrome)) return winChrome;
  }
  return undefined;
}

function git(args, cwd = REPO_ROOT) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function getCommitMeta(sha) {
  const fullSha = git(['rev-parse', sha]);
  const shortSha = git(['rev-parse', '--short=7', fullSha]);
  const raw = git(['show', '-s', '--format=%cI%x1f%cs%x1f%s', fullSha]);
  const [isoDate, date, subject] = raw.split('\x1f');
  return { sha: shortSha, fullSha, isoDate, date, subject };
}

function parseArgs(argv) {
  const opts = {
    mode: 'current',
    outDir: null,
    commits: null,
    quality: 82,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--backfill') opts.mode = 'backfill';
    else if (arg === '--current') opts.mode = 'current';
    else if (arg === '--rebuild-pages') opts.mode = 'rebuild';
    else if (arg === '--out' && argv[i + 1]) opts.outDir = path.resolve(argv[++i]);
    else if (arg === '--commits' && argv[i + 1]) {
      opts.mode = 'commits';
      opts.commits = argv[++i].split(',').map(s => s.trim()).filter(Boolean);
    } else if (arg === '--quality' && argv[i + 1]) {
      opts.quality = Math.max(50, Math.min(95, Number(argv[++i]) || 82));
    }
  }
  if (!opts.outDir) {
    throw new Error('Missing required --out <directory> argument.');
  }
  return opts;
}

async function startStaticServer(rootDir) {
  let cachedProps = null;
  async function loadProps() {
    if (cachedProps !== null) return cachedProps;
    try {
      const text = await fsp.readFile(path.join(rootDir, 'properties.json'), 'utf8');
      cachedProps = JSON.parse(text);
    } catch {
      cachedProps = [];
    }
    return cachedProps;
  }

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url, 'http://127.0.0.1');
    const pathname = decodeURIComponent(urlObj.pathname);

    // Compatibility API shims for early commits (e.g. de8958a) that fetched /api/properties and /api/stats
    if (pathname === '/api/properties') {
      const props = await loadProps();
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(props));
      return;
    }
    if (pathname === '/api/stats') {
      const props = await loadProps();
      const prices = props.map(p => Number(p.price)).filter(n => Number.isFinite(n) && n > 0);
      const sqfts = props.map(p => Number(p.sqft)).filter(n => Number.isFinite(n) && n > 0);
      const ppsqfts = props
        .map(p => (p.price && p.sqft ? Number(p.price) / Number(p.sqft) : NaN))
        .filter(n => Number.isFinite(n) && n > 0);
      const avg = arr => (arr.length ? Math.round(arr.reduce((a, b) => a + b, 0) / arr.length) : 0);
      const stats = {
        total_listings: props.length,
        favorites_count: props.filter(p => p.favorite).length,
        avg_price: avg(prices),
        avg_price_per_sqft: avg(ppsqfts),
        avg_sqft: avg(sqfts),
        cities: {},
      };
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(stats));
      return;
    }
    if (pathname === '/api/health') {
      const props = await loadProps();
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ status: 'ok', read_only: true, listings: props.length }));
      return;
    }

    const rel = pathname.replace(/^\/+/, '') || 'index.html';
    const filePath = path.resolve(rootDir, rel);
    if (!filePath.startsWith(rootDir + path.sep) && filePath !== rootDir) {
      res.writeHead(403);
      res.end();
      return;
    }
    try {
      const data = await fsp.readFile(filePath);
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Cache-Control': 'no-store',
      });
      res.end(data);
    } catch {
      res.writeHead(404);
      res.end();
    }
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

async function waitForPageReady(page) {
  // Wait for property cards to appear (up to 15s)
  try {
    await page.waitForFunction(
      () => document.querySelectorAll('.property-card').length > 0,
      { timeout: 15000 }
    );
  } catch {
    // Some very early commits might still be settling; continue gracefully
  }

  // Wait for web fonts
  await page.evaluate(() => document.fonts ? document.fonts.ready : Promise.resolve()).catch(() => {});

  // Wait for visible images in the viewport to either load or error (bounded to 5s)
  await page.evaluate(() => {
    const imgs = [...document.querySelectorAll('img')].filter(img => {
      const rect = img.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && rect.top < window.innerHeight + 200;
    });
    const pending = imgs.filter(img => !img.complete).map(
      img => new Promise(res => {
        img.addEventListener('load', res, { once: true });
        img.addEventListener('error', res, { once: true });
      })
    );
    return Promise.race([
      Promise.all(pending),
      new Promise(res => setTimeout(res, 5000)),
    ]);
  }).catch(() => {});

  // Let layout/transitions settle
  await page.waitForTimeout(500);
}

async function detectCapabilities(worktreeDir) {
  let html = '';
  let css = '';
  try { html = await fsp.readFile(path.join(worktreeDir, 'index.html'), 'utf8'); } catch {}
  try { css = await fsp.readFile(path.join(worktreeDir, 'styles.css'), 'utf8'); } catch {}
  const hasDarkToggle = /id=["']btn-theme-toggle["']/.test(html);
  const hasMobileLayout =
    /mobile-nav|mobile-filter|bottom-nav/i.test(html) ||
    /@media\s*\([^)]*max-width:\s*(768|640|600|480)px/i.test(css);
  return { hasDarkToggle, hasMobileLayout };
}

async function captureCommit(browser, worktreeDir, meta, label, outDir, quality) {
  const { server, baseUrl } = await startStaticServer(worktreeDir);
  const { hasDarkToggle, hasMobileLayout } = await detectCapabilities(worktreeDir);
  const folderName = `${meta.date}_${meta.sha}`;
  const shotDir = path.join(outDir, 'screenshots', folderName);
  await fsp.mkdir(shotDir, { recursive: true });

  const screenshots = {};
  try {
    // 1. Desktop Light (1280x800)
    const desktopCtx = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      deviceScaleFactor: 1,
      colorScheme: 'light',
    });
    const page = await desktopCtx.newPage();
    await page.addInitScript(() => {
      try { localStorage.setItem('whs_theme', 'light'); } catch {}
    });
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await waitForPageReady(page);

    const lightRel = `screenshots/${folderName}/desktop-light.jpg`;
    await page.screenshot({
      path: path.join(outDir, lightRel),
      type: 'jpeg',
      quality,
    });
    screenshots.desktopLight = lightRel;

    // 2. Desktop Dark (1280x800) if supported
    if (hasDarkToggle) {
      const toggled = await page.evaluate(() => {
        const btn = document.getElementById('btn-theme-toggle');
        if (btn) {
          btn.click();
          return true;
        }
        return false;
      });
      if (toggled) {
        await page.waitForTimeout(400);
        const darkRel = `screenshots/${folderName}/desktop-dark.jpg`;
        await page.screenshot({
          path: path.join(outDir, darkRel),
          type: 'jpeg',
          quality,
        });
        screenshots.desktopDark = darkRel;
      }
    }
    await desktopCtx.close();

    // 3. Mobile Light (375x812) if supported
    if (hasMobileLayout) {
      const mobileCtx = await browser.newContext({
        viewport: { width: 375, height: 812 },
        deviceScaleFactor: 2,
        isMobile: true,
        hasTouch: true,
        colorScheme: 'light',
      });
      const mPage = await mobileCtx.newPage();
      await mPage.addInitScript(() => {
        try { localStorage.setItem('whs_theme', 'light'); } catch {}
      });
      await mPage.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await waitForPageReady(mPage);
      const mobileRel = `screenshots/${folderName}/mobile-light.jpg`;
      await mPage.screenshot({
        path: path.join(outDir, mobileRel),
        type: 'jpeg',
        quality,
      });
      screenshots.mobileLight = mobileRel;
      await mobileCtx.close();
    }
  } finally {
    await new Promise(resolve => server.close(resolve));
  }

  return {
    sha: meta.sha,
    fullSha: meta.fullSha,
    date: meta.date,
    isoDate: meta.isoDate,
    subject: meta.subject,
    label: label || meta.subject,
    screenshots,
  };
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function generateReadme(manifest) {
  const entries = [...manifest.entries].sort((a, b) => a.isoDate.localeCompare(b.isoDate));
  const repoUrl = manifest.repoUrl || 'https://github.com/lucuket/washington-house-finder';

  const lines = [
    '# Washington Home Search — UI Visual History',
    '',
    'Automated visual timeline of the Washington Home Search frontend across milestones and ongoing `master` updates.',
    '',
    `- **Snapshots tracked:** ${entries.length}`,
    `- **Date range:** ${entries[0]?.date || 'n/a'} → ${entries[entries.length - 1]?.date || 'n/a'}`,
    `- **Last updated:** ${manifest.updatedAt}`,
    `- **Interactive gallery:** open [index.html](index.html) locally or via raw/GitHub Pages`,
    '',
    '---',
    '',
  ];

  // Reverse chronological in README so newest UI appears at the top? Or chronological?
  // Chronological tells the evolution story from v1 to today, with a quick table of contents!
  lines.push('## Timeline Index', '');
  lines.push('| # | Date | Commit | Milestone | Views |');
  lines.push('|---:|---|---|---|---|');
  entries.forEach((e, idx) => {
    const views = [
      e.screenshots.desktopLight ? 'Desktop Light' : null,
      e.screenshots.desktopDark ? 'Desktop Dark' : null,
      e.screenshots.mobileLight ? 'Mobile' : null,
    ].filter(Boolean).join(', ');
    lines.push(
      `| ${idx + 1} | ${e.date} | [\`${e.sha}\`](${repoUrl}/commit/${e.fullSha}) | ${e.label} | ${views} |`
    );
  });
  lines.push('', '---', '');

  entries.forEach((e, idx) => {
    lines.push(`## ${idx + 1}. ${e.label}`);
    lines.push('');
    lines.push(`**Date:** ${e.date} · **Commit:** [\`${e.sha}\`](${repoUrl}/commit/${e.fullSha}) — ${e.subject}`);
    lines.push('');

    if (e.screenshots.desktopLight && e.screenshots.desktopDark) {
      lines.push('| Desktop Light (`1280×800`) | Desktop Dark (`1280×800`) |');
      lines.push('|---|---|');
      lines.push(`| ![${e.sha} Desktop Light](${e.screenshots.desktopLight}) | ![${e.sha} Desktop Dark](${e.screenshots.desktopDark}) |`);
      lines.push('');
    } else if (e.screenshots.desktopLight) {
      lines.push(`![${e.sha} Desktop Light](${e.screenshots.desktopLight})`);
      lines.push('');
    }

    if (e.screenshots.mobileLight) {
      lines.push('<details>');
      lines.push('<summary>Mobile (375×812)</summary>');
      lines.push('');
      lines.push(`<img src="${e.screenshots.mobileLight}" alt="${e.sha} Mobile Light" width="320" />`);
      lines.push('');
      lines.push('</details>');
      lines.push('');
    }
  });

  return lines.join('\n');
}

function generateGalleryHtml(manifest) {
  const entries = [...manifest.entries].sort((a, b) => a.isoDate.localeCompare(b.isoDate));
  const repoUrl = manifest.repoUrl || 'https://github.com/lucuket/washington-house-finder';
  const payload = JSON.stringify({ ...manifest, entries }).replace(/</g, '\\u003c');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Washington Home Search — UI Visual History</title>
  <style>
    :root {
      --bg: #f6f7f9;
      --surface: #ffffff;
      --text: #16202a;
      --muted: #5a6774;
      --border: #dce2e8;
      --accent: #1d5b4f;
      --radius: 10px;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0f1419;
        --surface: #182026;
        --text: #e8eef3;
        --muted: #9aa7b4;
        --border: #2a3640;
        --accent: #4db69f;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.45;
    }
    header {
      position: sticky;
      top: 0;
      z-index: 10;
      background: var(--surface);
      border-bottom: 1px solid var(--border);
      padding: 14px 20px;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }
    header h1 { margin: 0; font-size: 1.1rem; }
    header .meta { font-size: 0.85rem; color: var(--muted); }
    .controls { display: flex; gap: 8px; flex-wrap: wrap; }
    .controls button {
      border: 1px solid var(--border);
      background: var(--bg);
      color: var(--text);
      padding: 6px 12px;
      border-radius: 6px;
      cursor: pointer;
      font-size: 0.85rem;
    }
    .controls button.active {
      background: var(--accent);
      border-color: var(--accent);
      color: #fff;
    }
    main { max-width: 1440px; margin: 0 auto; padding: 20px; display: grid; gap: 20px; }
    .milestone {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 16px;
    }
    .milestone-head {
      display: flex;
      flex-wrap: wrap;
      align-items: baseline;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 12px;
    }
    .milestone-head h2 { margin: 0; font-size: 1rem; }
    .milestone-head a { color: var(--accent); text-decoration: none; font-family: ui-monospace, monospace; font-size: 0.85rem; }
    .milestone-head .subject { width: 100%; color: var(--muted); font-size: 0.85rem; }
    .shots {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(320px, 1fr));
      gap: 14px;
      align-items: start;
    }
    figure { margin: 0; }
    figure img {
      width: 100%;
      height: auto;
      display: block;
      border-radius: 6px;
      border: 1px solid var(--border);
      cursor: zoom-in;
      background: #00000010;
    }
    figure.mobile img { max-width: 280px; }
    figcaption { font-size: 0.78rem; color: var(--muted); margin-top: 6px; }
    dialog#lightbox {
      max-width: 96vw;
      max-height: 94vh;
      padding: 8px;
      border: 1px solid var(--border);
      border-radius: 8px;
      background: var(--surface);
      color: var(--text);
    }
    dialog#lightbox::backdrop { background: rgba(0, 0, 0, 0.75); }
    dialog#lightbox img { max-width: 92vw; max-height: 85vh; display: block; }
  </style>
</head>
<body>
  <header>
    <div>
      <h1>Washington Home Search — UI Visual History</h1>
      <div class="meta">${entries.length} snapshots · ${escapeHtml(entries[0]?.date || '')} to ${escapeHtml(entries[entries.length - 1]?.date || '')}</div>
    </div>
    <div class="controls" role="group" aria-label="View filter">
      <button type="button" data-view="all" class="active">All Views</button>
      <button type="button" data-view="desktopLight">Desktop Light</button>
      <button type="button" data-view="desktopDark">Desktop Dark</button>
      <button type="button" data-view="mobileLight">Mobile</button>
      <button type="button" id="toggle-order">Newest First</button>
    </div>
  </header>
  <main id="timeline"></main>
  <dialog id="lightbox"><img alt="" /></dialog>
  <script>
    const DATA = ${payload};
    const REPO = ${JSON.stringify(repoUrl)};
    const timeline = document.getElementById('timeline');
    const lightbox = document.getElementById('lightbox');
    const lightboxImg = lightbox.querySelector('img');
    let activeView = 'all';
    let newestFirst = false;

    function render() {
      const list = newestFirst ? [...DATA.entries].reverse() : DATA.entries;
      timeline.innerHTML = '';
      for (const entry of list) {
        const shots = [];
        if ((activeView === 'all' || activeView === 'desktopLight') && entry.screenshots.desktopLight) {
          shots.push({ key: 'desktopLight', label: 'Desktop Light (1280×800)', src: entry.screenshots.desktopLight, cls: '' });
        }
        if ((activeView === 'all' || activeView === 'desktopDark') && entry.screenshots.desktopDark) {
          shots.push({ key: 'desktopDark', label: 'Desktop Dark (1280×800)', src: entry.screenshots.desktopDark, cls: '' });
        }
        if ((activeView === 'all' || activeView === 'mobileLight') && entry.screenshots.mobileLight) {
          shots.push({ key: 'mobileLight', label: 'Mobile Light (375×812)', src: entry.screenshots.mobileLight, cls: 'mobile' });
        }
        if (!shots.length) continue;

        const sec = document.createElement('section');
        sec.className = 'milestone';
        sec.innerHTML = \`
          <div class="milestone-head">
            <h2>\${entry.date} — \${entry.label}</h2>
            <a href="\${REPO}/commit/\${entry.fullSha}" target="_blank" rel="noopener">\${entry.sha}</a>
            <div class="subject">\${entry.subject}</div>
          </div>
          <div class="shots"></div>
        \`;
        const grid = sec.querySelector('.shots');
        for (const s of shots) {
          const fig = document.createElement('figure');
          if (s.cls) fig.className = s.cls;
          const img = document.createElement('img');
          img.src = s.src;
          img.loading = 'lazy';
          img.alt = \`\${entry.sha} \${s.label}\`;
          img.addEventListener('click', () => {
            lightboxImg.src = s.src;
            lightboxImg.alt = img.alt;
            lightbox.showModal();
          });
          const cap = document.createElement('figcaption');
          cap.textContent = s.label;
          fig.append(img, cap);
          grid.append(fig);
        }
        timeline.append(sec);
      }
    }

    document.querySelectorAll('.controls button[data-view]').forEach(btn => {
      btn.addEventListener('click', () => {
        activeView = btn.dataset.view;
        document.querySelectorAll('.controls button[data-view]').forEach(b => b.classList.toggle('active', b === btn));
        render();
      });
    });
    document.getElementById('toggle-order').addEventListener('click', e => {
      newestFirst = !newestFirst;
      e.target.textContent = newestFirst ? 'Oldest First' : 'Newest First';
      render();
    });
    lightbox.addEventListener('click', () => lightbox.close());
    render();
  </script>
</body>
</html>
`;
}

async function readManifest(outDir) {
  const file = path.join(outDir, 'manifest.json');
  try {
    const raw = await fsp.readFile(file, 'utf8');
    return JSON.parse(raw);
  } catch {
    return {
      repoUrl: 'https://github.com/lucuket/washington-house-finder',
      updatedAt: new Date().toISOString(),
      entries: [],
    };
  }
}

async function writeOutputs(outDir, manifest) {
  manifest.updatedAt = new Date().toISOString();
  manifest.entries.sort((a, b) => a.isoDate.localeCompare(b.isoDate));
  await fsp.mkdir(outDir, { recursive: true });
  await fsp.writeFile(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  await fsp.writeFile(path.join(outDir, 'README.md'), generateReadme(manifest), 'utf8');
  await fsp.writeFile(path.join(outDir, 'index.html'), generateGalleryHtml(manifest), 'utf8');
}

function upsertEntry(manifest, entry) {
  const idx = manifest.entries.findIndex(e => e.sha === entry.sha || e.fullSha === entry.fullSha);
  if (idx >= 0) manifest.entries[idx] = entry;
  else manifest.entries.push(entry);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const manifest = await readManifest(opts.outDir);

  if (opts.mode === 'rebuild') {
    await writeOutputs(opts.outDir, manifest);
    console.log(`Rebuilt README.md and index.html (${manifest.entries.length} entries) in ${opts.outDir}`);
    return;
  }

  const { chromium } = loadPlaywright();
  const executablePath = resolveBrowserExecutable();
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
  });

  try {
    if (opts.mode === 'current') {
      const meta = getCommitMeta('HEAD');
      console.log(`Capturing current HEAD (${meta.sha} ${meta.date}): ${meta.subject}`);
      const entry = await captureCommit(browser, REPO_ROOT, meta, meta.subject, opts.outDir, opts.quality);
      upsertEntry(manifest, entry);
    } else {
      const list =
        opts.mode === 'backfill'
          ? DEFAULT_MILESTONES
          : opts.commits.map(sha => ({ sha, label: null }));

      const tmpBase = await fsp.mkdtemp(path.join(os.tmpdir(), 'whs-ui-history-'));
      try {
        for (const item of list) {
          const meta = getCommitMeta(item.sha);
          const wtDir = path.join(tmpBase, meta.sha);
          console.log(`[${meta.date}] Checking out ${meta.sha} — ${item.label || meta.subject}`);
          git(['worktree', 'add', '--detach', '--force', wtDir, meta.fullSha]);
          try {
            const entry = await captureCommit(browser, wtDir, meta, item.label, opts.outDir, opts.quality);
            upsertEntry(manifest, entry);
            console.log(`  Captured: ${Object.keys(entry.screenshots).join(', ')}`);
          } finally {
            try {
              git(['worktree', 'remove', '--force', wtDir]);
            } catch {
              await fsp.rm(wtDir, { recursive: true, force: true }).catch(() => {});
            }
          }
        }
      } finally {
        await fsp.rm(tmpBase, { recursive: true, force: true }).catch(() => {});
        try { git(['worktree', 'prune']); } catch {}
      }
    }

    await writeOutputs(opts.outDir, manifest);
    console.log(`Done! Generated manifest.json, README.md, and index.html in ${opts.outDir}`);
  } finally {
    await browser.close();
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
