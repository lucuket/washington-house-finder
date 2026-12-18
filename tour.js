// A tour follows the current result order. Keep the selected home in view
// when removing a favorite also removes it from the underlying shortlist.
function createHomeTour(app) {
    'use strict';
    const dialog = document.getElementById('home-tour');
    const el = name => document.getElementById('tour-' + name);
    const money = value => '$' + app.fmtInt(Math.round(value));
    const text = (key, value) => { el(key).textContent = value; };
    const pricesByCity = new Map();
    let homes = [], index = 0, photo = 0;

    function showPhoto(next) {
        const p = homes[index];
        const count = p.photos.length;
        photo = count ? (next + count) % count : 0;
        el('image').alt = p.address + (count ? `, photo ${photo + 1}` : ', photo unavailable');
        app.applySafeImgSrc(el('image'), p.photos[photo]);
        text('count', count ? `${photo + 1} / ${count}` : 'No photos');
        el('left').hidden = el('right').hidden = count < 2;
        el('progress').style.width = count ? `${100 * (photo + 1) / count}%` : '0%';
        app.preloadAdjacentPhoto(p.photos, photo);
    }

    function showBenchmark(p) {
        const unit = app.listingPpsqftValue(p);
        const { cityMedPpsqft: median, ppsqftPct } = app.evaluateDeal(p);
        const chart = el('chart');
        chart.replaceChildren();
        chart.hidden = el('unit').parentElement.hidden = !unit || !median;
        if (!unit || !median) {
            text('delta', 'No price comparison');
            text('sample', 'A reported living area and a city benchmark are required.');
            return;
        }
        if (!pricesByCity.has(p.city)) {
            const values = app.snapshot().filter(row => row.city === p.city)
                .map(app.listingPpsqftValue).filter(n => Number.isFinite(n) && n > 0);
            pricesByCity.set(p.city, values);
        }
        const values = pricesByCity.get(p.city);
        // Use the same rounded price per square foot as the listing and detail views.
        const pct = -ppsqftPct;
        text('delta', pct ? `${Math.abs(pct)}% ${pct < 0 ? 'below' : 'above'} city median` : 'Near the city median');
        text('unit', `Home ${money(unit)}/ft²`);
        text('median', `Median ${money(median)}/ft²`);
        text('sample', `Price per square foot across ${app.fmtInt(values.length)} ${p.city} listings with reported area.`);
        const low = Math.min(unit, median, ...values);
        const high = Math.max(unit, median, ...values);
        const position = n => high === low ? 0.5 : (n - low) / (high - low);
        const bins = Array(32).fill(0);
        for (const n of values) bins[Math.min(31, Math.floor(position(n) * 32))]++;
        const peak = Math.max(...bins, 1);
        for (const count of bins) {
            const bar = document.createElement('span');
            bar.style.height = `${100 * count / peak}%`;
            chart.appendChild(bar);
        }
        chart.style.setProperty('--home', position(unit) * 100 + '%');
        chart.style.setProperty('--median', position(median) * 100 + '%');
    }

    function showActions() {
        const p = homes[index];
        const compared = app.isCompared(p.id);
        el('save').setAttribute('aria-pressed', String(p.favorite));
        el('compare').setAttribute('aria-pressed', String(compared));
        text('save', p.favorite ? '♥ Saved' : '♡ Save');
        text('compare', compared ? '✓ Comparing' : '＋ Compare');
    }

    function showReel() {
        const rail = el('homes');
        const count = Math.min(homes.length, Math.max(2, Math.floor(rail.clientWidth / 138)));
        const start = Math.max(0, Math.min(index - Math.floor(count / 2), homes.length - count));
        const focused = rail.contains(document.activeElement);
        // Reuse existing thumbnails until the visible window shifts.
        if (rail.childElementCount !== count || Number(rail.firstChild?.dataset.index) !== start) {
            rail.replaceChildren(...homes.slice(start, start + count).map((p, offset) => {
                const button = document.createElement('button');
                button.dataset.index = start + offset;
                button.title = p.address;
                const image = new Image();
                image.alt = '';
                app.applySafeImgSrc(image, p.photos[0], 200);
                const label = document.createElement('span');
                label.textContent = p.city + ' · ' + money(p.price);
                button.append(image, label);
                return button;
            }));
        }
        for (const button of rail.children) {
            const current = Number(button.dataset.index) === index;
            button.setAttribute('aria-current', String(current));
            if (focused && current) button.focus();
        }
    }

    function showHome(next) {
        index = Math.max(0, Math.min(next, homes.length - 1));
        const p = homes[index];
        text('position', `${app.fmtInt(index + 1)} of ${app.fmtInt(homes.length)}`);
        text('address', p.address);
        text('city', `${p.city}, WA ${p.zip || ''}`);
        text('price', money(p.price));
        text('payment', `Est. ${money(app.payment(p))}/mo${app.hasListingMetric(p, 'hoa') ? '' : ' · Assumes $0 HOA'} · Excludes PMI`);
        text('score', p._score?.total ?? '—');
        el('score').parentElement.style.setProperty('--score', (p._score?.total ?? 0) + '%');
        const fields = [
            ['Beds', 'beds'], ['Baths', 'baths'], ['Living area', 'sqft', ' ft²'],
            ['Garage', 'garage'], ['Built', 'year_built'], ['Lot', 'lot_sqft', ' ft²']
        ];
        el('specs').replaceChildren(...fields.map(([label, field, suffix]) => {
            const group = document.createElement('div');
            const dt = document.createElement('dt');
            const dd = document.createElement('dd');
            dt.textContent = label;
            dd.textContent = app.listingMetric(p, field, suffix);
            group.append(dt, dd);
            return group;
        }));
        text('feedback', '');
        el('prev').disabled = index === 0;
        el('next').disabled = index === homes.length - 1;
        showPhoto(app.currentPhoto(p.id));
        showBenchmark(p);
        showActions();
        showReel();
        for (const offset of [1, -1]) {
            const neighbor = homes[index + offset];
            if (neighbor?.photos?.length) {
                const startIdx = app.currentPhoto(neighbor.id);
                const preview = neighbor.photos[startIdx] || neighbor.photos[0];
                if (preview) app.preloadPhoto(preview);
            }
        }
        dialog.querySelector('.tour-sheet').scrollTop = 0;
    }

    el('fit').onclick = () => {
        const fit = dialog.classList.toggle('fit-photo');
        el('fit').setAttribute('aria-pressed', String(fit));
    };
    el('exit').onclick = () => dialog.close();
    el('prev').onclick = () => showHome(index - 1);
    el('next').onclick = () => showHome(index + 1);
    el('left').onclick = () => showPhoto(photo - 1);
    el('right').onclick = () => showPhoto(photo + 1);
    el('homes').onclick = event => {
        const target = event.target.closest('button[data-index]');
        if (target) showHome(Number(target.dataset.index));
    };
    el('save').onclick = () => {
        app.toggleFavorite(homes[index].id);
        showActions();
    };
    el('compare').onclick = () => {
        const id = homes[index].id;
        const ok = app.toggleComparison(id, !app.isCompared(id));
        text('feedback', ok ? '' : 'Comparison is full. Remove a home to add another.');
        showActions();
    };
    el('details').onclick = () => {
        const p = homes[index];
        dialog.close();
        app.openPropertyDrawer(p.id);
    };
    const shortcuts = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'prev', ArrowDown: 'next', f: 'save', c: 'compare', i: 'fit' };
    dialog.addEventListener('keydown', event => {
        event.stopPropagation();
        if (event.altKey || event.ctrlKey || event.metaKey) return;
        const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
        const target = shortcuts[key];
        if (typeof target !== 'string' || event.repeat && ['save', 'compare', 'fit'].includes(target)) return;
        event.preventDefault();
        el(target).click();
    });
    let touchStart = null;
    el('image').addEventListener('touchstart', e => { touchStart = e.touches[0]; }, { passive: true });
    el('image').addEventListener('touchcancel', () => { touchStart = null; }, { passive: true });
    el('image').addEventListener('touchend', e => {
        const start = touchStart;
        touchStart = null;
        if (!start || e.touches.length) return;
        const dx = e.changedTouches[0].clientX - start.clientX;
        const dy = e.changedTouches[0].clientY - start.clientY;
        if (Math.abs(dx) > Math.max(45, Math.abs(dy))) showPhoto(photo + (dx < 0 ? 1 : -1));
    });
    window.addEventListener('resize', () => { if (dialog.open) showReel(); });
    dialog.addEventListener('close', () => {
        if (dialog.open) return;
        homes = [];
        pricesByCity.clear();
        el('homes').replaceChildren();
    });
    return id => {
        if (dialog.open || !app.results().length) return;
        homes = app.results().slice();
        dialog.showModal();
        showHome(id ? homes.findIndex(p => p.id === id) : 0);
    };
}
