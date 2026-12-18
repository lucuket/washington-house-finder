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
        for (const [key, [hex,...location]] of Object.entries(data.lookup || {})) {
            const providers = [];
            const fccRows = data.fcc?.[hex] || [];
            const locMeta = data.fcc_locs?.[hex];
            const totalLocs = locMeta?.[0] || null;
            const servedList = locMeta?.[1] || [];
            const anyFiberLocs = locMeta?.[2] ?? null;
            const maxOverrides = locMeta?.[3] || {};
            function add([name,technology,download_mbps,upload_mbps], source, day, servedLocs = null, maxSpeed = null) {
                const hasLocs = servedLocs != null && totalLocs > 0;
                const servedPct = hasLocs ? Math.round((servedLocs * 100) / totalLocs) : null;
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
                // Direct official FCC BDC supersedes speedless fiber footprint and older ISPMap rows for this cell.
                fccRows.forEach((row, i) => add(row, 'FCC', data.fcc_date, servedList[i] ?? null, maxOverrides[String(i)] || null));
            } else {
                for (const name of data.fiber?.[hex] || []) add([name,'Fiber',null,null], 'FCC fiber', data.fiber_date);
                for (const row of data.isp?.[hex] || []) add(row,'ISPMap',data.isp_date);
            }
            const anyFiberPct = totalLocs > 0 && anyFiberLocs != null ? Math.round((anyFiberLocs * 100) / totalLocs) : null;
            if (providers.length) cache.set(key, {
                location, providers, location_method: !location[3],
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
    function render(p) {
        const rows = nearby(p)?.providers || [];
        const check = p._internet;
        const list = byId('provider-reports');
        list.replaceChildren();
        const status = byId('drawer-bb-main-status');
        if (check) status.textContent = names[check.result]+' · '+check.provider+' · '+check.day;
        const techRank = row => row.technology === 'Fiber' ? 0 : row.technology === 'Cable' ? 1 : row.technology === 'Fixed Wireless' ? 2 : row.technology === 'DSL' ? 3 : 4;
        const orderedRows = [...rows].sort((a, b) =>
            (b.servedLocs ?? -1) - (a.servedLocs ?? -1) ||
            techRank(a) - techRank(b) ||
            (b.download_mbps || 0) - (a.download_mbps || 0)
        );
        const makeRow = row => {
            const line = document.createElement('div');
            line.className = 'pr-row';
            const left = document.createElement('span');
            left.className = 'pr-main';
            const url = Object.hasOwn(portals, row.name) && portals[row.name];
            const name = document.createElement(url ? 'a' : 'strong');
            if (url) { name.href = url; name.target = '_blank'; name.rel = 'noopener noreferrer'; }
            name.textContent = row.name + (url ? ' ↗' : '');
            const tech = document.createElement('small');
            tech.className = 'pr-tech';
            tech.textContent = row.technology === 'Fixed Wireless' ? 'Fixed WL' : row.technology;
            if (row.technology === 'Fixed Wireless') tech.title = 'Fixed Wireless';
            left.append(name, tech);

            const cov = document.createElement('span');
            cov.className = 'pr-cov mono';
            if (row.servedPct != null && row.totalLocs) {
                cov.textContent = `${row.servedPct}%`;
                cov.title = `${row.servedLocs} of ${row.totalLocs} FCC cell locations`;
                if (row.servedPct < 20) cov.classList.add('pr-cov-trace');
                else if (row.servedPct < 50) cov.classList.add('pr-cov-partial');
            } else {
                cov.textContent = '—';
                cov.title = [row.source, row.day].filter(Boolean).join(' · ') || 'Cell share unknown';
            }

            const rate = document.createElement('span');
            rate.className = 'pr-speed mono';
            rate.textContent = row.technology.includes(',') ? 'Mixed' :
                row.download_mbps || row.upload_mbps ? `${(row.download_mbps || '?').toLocaleString()}↓ / ${(row.upload_mbps || '?').toLocaleString()}↑` : 'Unknown';
            const tips = [
                row.technology,
                row.source && row.day ? `${row.source} ${row.day}` : (row.source || row.day),
                row.servedLocs != null && row.totalLocs ? `${row.servedLocs}/${row.totalLocs} cell locs` : '',
                row.max_download_mbps ? `up to ${row.max_download_mbps.toLocaleString()}/${(row.max_upload_mbps ?? '?').toLocaleString()} Mbps` : ''
            ].filter(Boolean);
            rate.title = tips.join(' · ');
            line.title = tips.join(' · ');
            line.append(left, cov, rate);
            return line;
        };

        const hasPct = orderedRows.some(r => r.servedPct != null);
        let primary = orderedRows;
        let secondary = [];
        if (hasPct) {
            primary = orderedRows.filter(r => r.servedPct == null || r.servedPct >= 50);
            secondary = orderedRows.filter(r => r.servedPct != null && r.servedPct < 50);
            if (!primary.length) {
                primary = orderedRows.slice(0, 3);
                secondary = orderedRows.slice(3);
            }
        }
        if (primary.length) {
            const head = document.createElement('div');
            head.className = 'pr-head';
            head.innerHTML = '<span>Provider</span><span>Cell</span><span>Typical Mbps</span>';
            list.append(head);
            for (const row of primary) list.append(makeRow(row));
        }
        if (secondary.length) {
            const more = document.createElement('details');
            more.className = 'pr-more';
            const sum = document.createElement('summary');
            const label = secondary.length === 1 ? '1 partial/edge provider (<50% of cell)' : `${secondary.length} partial/edge providers (<50% of cell)`;
            sum.textContent = label;
            more.append(sum);
            for (const row of secondary) more.append(makeRow(row));
            list.append(more);
        }
        const portalRank = row => {
            if (row.servedPct != null) {
                if (row.technology === 'Fiber' && row.servedPct >= 50) return 0;
                if (row.technology === 'Cable' && row.servedPct >= 50) return 1;
                return 2 + techRank(row);
            }
            return techRank(row);
        };
        const portal = orderedRows.filter(row=>Object.hasOwn(portals,row.name))
            .sort((a,b) => portalRank(a) - portalRank(b) || (b.servedLocs ?? -1) - (a.servedLocs ?? -1) || (b.download_mbps || 0) - (a.download_mbps || 0))[0];
        const btn = byId('btn-verify-carrier');
        btn.classList.toggle('hidden',!portal);
        if (portal) {
            btn.href=portals[portal.name];
            byId('btn-verify-carrier-label').textContent='Check '+portal.name+' ↗';
        }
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
        if (!sync) byId('net-record').open = false;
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
