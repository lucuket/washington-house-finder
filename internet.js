// Matching is per report. Never join separate provider, technology or date rows.
const Internet = (() => {
    const byId = id => document.getElementById(id);
    const fields = ['evidence','tech','provider','down','up','symmetric'];
    const technologies = ['Fiber','Cable','DSL','Fixed Wireless','5G Internet','Satellite'];
    const identity = p => JSON.stringify([p.address, p.city, p.zip]);
    const names = {provider:'Provider confirmed', fcc:'FCC address report', unavailable:'Provider declined'};
    const speed = n => Number.isFinite(n) && n > 0 && n <= 100000;
    let cache = new Map();
    let providerNames = new Set();
    let knownProviders = new Set();
    let providersDirty = true;
    let editingCheck = false;

    function valid(check) {
        return check === null || (check && Object.hasOwn(names,check.result) &&
            typeof check.id === 'string' && typeof check.provider === 'string' && check.provider.trim().length > 0 &&
            check.provider.length <= 80 && (check.tech === 'Unknown' || technologies.includes(check.tech)) &&
            typeof check.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(check.day) &&
            Number.isFinite(Date.parse(check.day)) &&
            [check.unit,check.notes].every(x=>typeof x === 'string' && x.length <= 1000) &&
            [check.down,check.up].every(x=>x === null || speed(x)));
    }

    function index(data) {
        cache = new Map();
        providerNames = new Set();
        const pctOf = (served, total) => served >= total ? 100 : Math.floor((served * 100) / total);
        for (const [key, [hex,...location]] of Object.entries(data.lookup || {})) {
            const providers = [];
            const blockId = data.block_lookup?.[key];
            const blockRows = blockId ? (data.block_fcc?.[blockId] || []) : [];
            const useBlock = blockRows.length > 0;
            const fccRows = useBlock ? blockRows : (data.fcc?.[hex] || []);
            const locMeta = useBlock ? data.block_fcc_locs?.[blockId] : data.fcc_locs?.[hex];
            const scope = useBlock ? 'block' : (fccRows.length ? 'cell' : null);
            const totalLocs = locMeta?.[0] || null;
            const servedList = locMeta?.[1] || [];
            const anyFiberLocs = locMeta?.[2] ?? null;
            const maxOverrides = locMeta?.[3] || {};
            function add([name,technology,download_mbps,upload_mbps], source, day, servedLocs = null, maxSpeed = null) {
                const hasLocs = servedLocs != null && totalLocs > 0;
                const servedPct = hasLocs ? pctOf(servedLocs, totalLocs) : null;
                providers.push({
                    name,technology,download_mbps,upload_mbps,source,day,
                    servedLocs: hasLocs ? servedLocs : null,
                    totalLocs: hasLocs ? totalLocs : null,
                    servedPct,
                    max_download_mbps: maxSpeed ? maxSpeed[0] : null,
                    max_upload_mbps: maxSpeed ? maxSpeed[1] : null
                });
                providerNames.add(name);
            }
            if (fccRows.length) {
                // Direct official FCC BDC supersedes speedless fiber footprint and older ISPMap rows.
                // Prefer Census-block aggregation when available and tighter than the H3 cell.
                fccRows.forEach((row, i) => add(row, 'FCC', data.fcc_date, servedList[i] ?? null, maxOverrides[String(i)] || null));
            } else {
                for (const name of data.fiber?.[hex] || []) add([name,'Fiber',null,null], 'FCC fiber', data.fiber_date);
                for (const row of data.isp?.[hex] || []) add(row,'ISPMap',data.isp_date);
            }
            const anyFiberPct = totalLocs > 0 && anyFiberLocs != null ? pctOf(anyFiberLocs, totalLocs) : null;
            if (providers.length) cache.set(key, {
                location, providers, location_method: !location[3], scope,
                totalLocs: fccRows.length ? totalLocs : null,
                anyFiberLocs: fccRows.length ? anyFiberLocs : null,
                anyFiberPct: fccRows.length ? anyFiberPct : null
            });
        }
        providersDirty = true;
        const dates = [
            data.fiber_date && 'Fiber footprint ' + data.fiber_date,
            data.fcc_date && 'FCC fixed ' + data.fcc_date,
            data.isp_date && 'ISPMap ' + data.isp_date
        ].filter(Boolean);
        byId('net-info').textContent = data.lookup
            ? (dates.length ? dates.join(' · ') + '. ' : '') + 'Missing speeds are unknown.'
            : 'Neighborhood reports unavailable.';
    }

    function nearby(p) {
        const row = cache.get(p.id);
        if (!row) return null;
        const [address,city,zip,lat,lng] = row.location;
        return address === p.address && city === p.city && zip === p.zip &&
            lat === (p.latitude ?? null) && lng === (p.longitude ?? null) ? row : null;
    }

    function normalize(input) {
        const q = {};
        if (['nearby','provider','fcc','verified','unknown'].includes(input?.evidence)) q.evidence = input.evidence;
        if (technologies.includes(input?.tech)) q.tech = input.tech;
        if (typeof input?.provider === 'string' && input.provider.trim()) q.provider = input.provider.trim().slice(0,80);
        for (const key of ['down','up']) if (speed(+input?.[key])) q[key] = +input[key];
        if (input?.symmetric === true) q.symmetric = true;
        if (q.evidence === 'unknown') return {evidence:'unknown'};
        return Object.keys(q).length ? q : null;
    }

    function matchesRow(row, q) {
        if (q.provider && row.name !== q.provider) return false;
        if (q.tech && !row.technology.split(', ').includes(q.tech)) return false;
        if (!q.down && !q.up && !q.symmetric) return true;
        if (row.technology.includes(',')) return false;
        const {download_mbps: down, upload_mbps: up} = row;
        if ((q.down && !(down >= q.down)) || (q.up && !(up >= q.up))) return false;
        return !q.symmetric || (down >= 1000 && down === up);
    }

    function matches(p,q) {
        const check = p._internet;
        const rows = nearby(p)?.providers || [];
        if (q.evidence === 'unknown') return !check && !rows.length && Object.keys(q).length === 1;
        if (check && check.result !== 'unavailable' && (!q.evidence || q.evidence === 'verified' || q.evidence === check.result) &&
            matchesRow({name:check.provider,technology:check.tech,download_mbps:check.down,upload_mbps:check.up},q)) return true;
        return (!q.evidence || q.evidence === 'nearby') && rows.some(row=>matchesRow(row,q));
    }

    function sync(query, homes) {
        if (providersDirty || (query?.provider && !knownProviders.has(query.provider))) {
            const providers = new Set(providerNames);
            for (const p of homes) if (p._internet) providers.add(p._internet.provider);
            if (query?.provider) providers.add(query.provider);
            knownProviders = providers;
            providersDirty = false;
            const select = byId('net-provider');
            const sorted = [...providers].sort();
            const key = JSON.stringify(sorted);
            if (select.dataset.key !== key) {
                select.replaceChildren(new Option('Any provider',''), ...sorted.map(name=>new Option(name,name)));
                select.dataset.key = key;
            }
        }
        for (const name of fields) {
            const el = byId('net-'+name);
            el.disabled = name !== 'evidence' && query?.evidence === 'unknown';
            if (name === 'symmetric') el.checked = !!query?.symmetric;
            else if (document.activeElement !== el) el.value = query?.[name] || '';
        }
    }

    function label(q) {
        const evidence = q.evidence && byId('net-evidence').selectedOptions[0]?.textContent;
        return [evidence, q.tech, q.provider, q.down && q.down+'↓', q.up && q.up+'↑', q.symmetric && '1G symmetric'].filter(Boolean).join(' · ');
    }

    const portals = {
        'Ziply Fiber':'https://ziplyfiber.com/', Xfinity:'https://www.xfinity.com/',
        'Quantum Fiber':'https://www.quantumfiber.com/', 'AT&T':'https://www.att.com/internet/', 'AT&T / Quantum Fiber':'https://www.att.com/internet/fiber/',
        'Astound Broadband':'https://www.astound.com/check-for-service/', Spectrum:'https://www.spectrum.com/',
        'TDS Telecom':'https://tdstelecom.com/', CenturyLink:'https://www.centurylink.com/',
        Lightcurve:'https://www.golightcurve.com/', 'T-Mobile':'https://www.t-mobile.com/home-internet',
        Verizon:'https://www.verizon.com/home/internet/', Starlink:'https://www.starlink.com/',
        HughesNet:'https://www.hughesnet.com/', 'Viasat Inc':'https://www.viasat.com/'
    };
    function providerName(name) {
        const url = Object.hasOwn(portals, name) && portals[name];
        const el = document.createElement(url ? 'a' : 'strong');
        if (url) {
            el.href = url;
            el.target = '_blank';
            el.rel = 'noopener noreferrer';
        }
        el.textContent = name + (url ? ' ↗' : '');
        return el;
    }

    function render(p, summary, city) {
        const area = nearby(p);
        const rows = area?.providers || [];
        const check = p._internet;
        const service = byId('net-service');
        const rate = byId('net-rate');
        const status = byId('drawer-bb-main-status');
        const details = byId('net-nearby');
        const list = byId('provider-reports');
        const notice = byId('drawer-broadband-notice');
        service.replaceChildren();
        rate.textContent = '';
        list.replaceChildren();
        notice.textContent = '';
        details.ontoggle = null;
        details.hidden = !rows.length && !city;

        if (check) {
            service.append(providerName(check.provider));
            if (check.tech !== 'Unknown') service.append(' · ' + check.tech);
            if (check.result !== 'unavailable' && (check.down || check.up)) {
                rate.textContent = `${check.down ?? '?'}↓ ${check.up ?? '?'}↑ Mbps`;
            }
            status.textContent = `${names[check.result]} · ${check.day}`;
        } else if (rows.length) {
            service.append(providerName(summary.providersText), ' · ' + summary.badgeText);
            rate.textContent = summary.speedText;
            status.textContent = area.totalLocs
                ? 'Typical advertised speeds · Address unverified'
                : 'Neighborhood report · Address unverified';
        } else {
            service.textContent = city ? 'Citywide data only' : summary.badgeText;
            status.textContent = 'Address unverified';
        }

        const label = details.querySelector('summary');
        if (!rows.length) {
            if (city) {
                label.textContent = 'FCC city coverage';
                const pct = n => Number.isFinite(n) ? n + '%' : 'Unknown';
                for (const tech of ['Fiber', 'Cable']) {
                    const key = tech.toLowerCase();
                    const line = document.createElement('p');
                    line.textContent = `${tech} · 100 Mbps+ ${pct(city[key + '_100mbps_pct'])} · Gigabit ${pct(city[key + '_gigabit_pct'])}`;
                    list.append(line);
                }
                notice.textContent = 'Share of residential units across the city.';
            }
            return;
        }

        const count = new Set(rows.map(row => row.name)).size;
        label.textContent = `${count} nearby provider${count === 1 ? '' : 's'}`;
        // Avoid building a table on every home switch when the section is closed.
        details.ontoggle = () => {
            if (details.open && !list.childElementCount) renderProviders(area, list, notice);
        };
        if (details.open) renderProviders(area, list, notice);
    }

    function renderProviders(area, list, notice) {
        const rows = area.providers;
        const table = document.createElement('table');
        table.setAttribute('aria-label', 'Neighborhood internet reports');
        const head = table.createTHead().insertRow();
        for (const title of ['Provider', 'Coverage', area.totalLocs ? 'Typical Mbps' : 'Mbps']) {
            const th = document.createElement('th');
            th.scope = 'col';
            th.textContent = title;
            head.append(th);
        }
        const body = table.createTBody();
        const rank = ['Fiber', 'Cable', 'Fixed Wireless', 'DSL', 'Satellite'];
        for (const row of [...rows].sort((a,b) =>
            (b.servedLocs ?? -1) - (a.servedLocs ?? -1) ||
            rank.indexOf(a.technology) - rank.indexOf(b.technology) ||
            (b.download_mbps || 0) - (a.download_mbps || 0))) {
            const tr = body.insertRow();
            const tech = document.createElement('small');
            tech.textContent = row.technology;
            tr.insertCell().append(providerName(row.name), ' ', tech);
            const share = tr.insertCell();
            share.textContent = row.servedPct == null ? '—' : row.servedPct + '%';
            if (share && row.servedPct != null) share.title = `${row.servedLocs} of ${row.totalLocs} ${area.scope === 'block' ? 'Census block' : 'nearby'} locations`;
            const speed = tr.insertCell();
            speed.textContent = row.technology.includes(',') ? 'Mixed' :
                row.download_mbps || row.upload_mbps ? `${(row.download_mbps ?? '?').toLocaleString()}↓ ${(row.upload_mbps ?? '?').toLocaleString()}↑` : 'Unknown';
            tr.title = [row.source, row.day, share.title,
                row.max_download_mbps && `Up to ${row.max_download_mbps.toLocaleString()}↓ ${(row.max_upload_mbps ?? '?').toLocaleString()}↑ Mbps`
            ].filter(Boolean).join(' · ');
        }
        list.append(table);
        const sources = [...new Set(rows.map(r => [r.source, r.day].filter(Boolean).join(' ')))];
        const notes = sources.length ? [sources.join(' · ') + '.'] : [];
        if (area.totalLocs) {
            const scopeLabel = area.scope === 'block' ? 'locations in this Census block' : 'nearby locations';
            notes.push(`Coverage is the share of ${area.totalLocs} ${scopeLabel}. Speeds show each provider’s most common advertised plan.`);
            if (area.anyFiberLocs != null) notes.push(`Fiber was reported at ${area.anyFiberLocs} of ${area.totalLocs} locations (${area.anyFiberPct}%).`);
        } else {
            notes.push('Providers reported service somewhere in the neighborhood. Coverage percentages are unknown.');
            if (area.location_method) notes.push('ISPMap matched this address without verified coordinates.');
        }
        notice.textContent = notes.filter(Boolean).join(' ');
    }

    function syncSpeedInputs(form) {
        const declined = form.elements.result.value === 'unavailable';
        form.elements.down.disabled = declined;
        form.elements.up.disabled = declined;
    }

    function open(p, { sync = false } = {}) {
        byId('net-clear').hidden = !p._internet;
        if (sync && editingCheck) return;
        editingCheck = false;
        const form = byId('net-form');
        form.reset();
        const day = new Date();
        day.setMinutes(day.getMinutes()-day.getTimezoneOffset());
        form.elements.day.max = form.elements.day.value = day.toISOString().slice(0,10);
        byId('net-address').textContent = p.address+', '+p.city;
        for (const key of ['provider','tech','result','down','up','day','unit','notes']) {
            if (p._internet?.[key] != null) form.elements[key].value = p._internet[key];
        }
        syncSpeedInputs(form);
        if (!sync) {
            byId('net-record').open = false;
            byId('net-nearby').open = false;
        }
    }

    function setup(onFilter,selected,onCheck) {
        const form = byId('net-form');
        form.addEventListener('input', () => { editingCheck = true; });
        form.elements.tech.replaceChildren(new Option('Unknown','Unknown'), ...technologies.map(x=>new Option(x,x)));
        form.elements.result.addEventListener('change', () => syncSpeedInputs(form));
        const update = () => onFilter(normalize(Object.fromEntries(fields.map(k=>{
            const el=byId('net-'+k);
            return [k,k==='symmetric'?el.checked:el.value];
        }))));
        for (const key of fields) byId('net-'+key).addEventListener('change',update);
        form.onsubmit = e => {
            e.preventDefault();
            const data = Object.fromEntries(new FormData(form));
            data.id = identity(selected());
            data.provider = data.provider.trim();
            for (const key of ['down','up']) data[key] = data.result === 'unavailable' ? null : +data[key] || null;
            if (!valid(data)) { form.elements.provider.focus(); return; }
            providersDirty = true;
            onCheck(data);
        };
        byId('net-clear').onclick = () => { providersDirty = true; onCheck(null); };
    }
    return {index,nearby,valid,identity,matches,matchesRow,normalize,sync,markDirty:()=>{providersDirty=true;},label,render,open,setup,names};
})();
