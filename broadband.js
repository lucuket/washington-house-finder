/* ==========================================================================
   Washington Home Search — Pure Broadband Summary & Card Formatting Helpers
   Offline-compatible (deferred browser script + conditional CommonJS export).
   Zero DOM dependencies.
   ========================================================================== */
(function (root, factory) {
    const domain = (typeof module === 'object' && module.exports)
        ? require('./domain.js')
        : root.WHS_DOMAIN;
    const api = factory(domain);
    if (typeof module === 'object' && module.exports) module.exports = api;
    if (root) root.WHS_BROADBAND = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (domain) {
    'use strict';

    const { escapeHtml, safeUrl } = domain;

    // FCC city-level summaries are coverage statistics, not address-level service.
    // Verify individual properties using the FCC map or a provider.
    function getRegionalBroadbandDetails(prop, cityBroadband = {}) {
        const city = cityBroadband[(prop.city || '').trim().toLowerCase()];
        const fullAddress = `${prop.address}, ${prop.city}, WA ${prop.zip || ''}`.trim();
        const fccMapUrl = prop.latitude && prop.longitude
            ? `https://broadbandmap.fcc.gov/location-summary/fixed?zoom=17.5&vlat=${prop.latitude}&vlon=${prop.longitude}`
            : `https://broadbandmap.fcc.gov/home?addr=${encodeURIComponent(fullAddress)}`;
        return {
            city,
            hasFiber: !!city && city.fiber_100mbps_pct > 0,
            hasGigabit: !!city && city.wired_gigabit_pct > 0,
            fccMapUrl,
            fullAddress
        };
    }

    function nearbyProviders(data, technology) {
        return data.providers.filter(p => typeof p.technology === 'string' &&
            p.technology.toLowerCase().includes(technology));
    }

    function fastestReport(rows) {
        return rows.reduce((best, row) => !row.technology.includes(',') && row.download_mbps > (best?.download_mbps || 0)
            ? row : best, null);
    }

    function getCardBroadbandSummary(prop, { cityBroadband = {}, broadbandLoading = false, internet = null } = {}) {
        const regional = getRegionalBroadbandDetails(prop, cityBroadband);
        const check = prop._internet;
        if (check) {
            const available = check.result !== 'unavailable';
            const names = internet?.names || { provider: 'Provider confirmed', fcc: 'FCC address report', unavailable: 'Provider declined' };
            return {
                blockClass: available ? 'fiber-ready-block' : 'unverified-block',
                isCableOnly: false,
                badgeClass: available ? 'badge-fiber-ready' : 'badge-unverified',
                badgeText: names[check.result],
                badgeTitle: `${check.provider} · ${check.day}`,
                providersText: `${check.provider} · ${check.tech}`,
                fccUrl: regional.fccMapUrl,
                speedText: available && check.down ? `${check.down}↓ ${check.up || '?'}↑ Mbps` : check.day
            };
        }
        if (broadbandLoading) return {
            blockClass: 'unverified-block',
            isCableOnly: false,
            badgeClass: 'badge-unverified',
            badgeText: 'Loading coverage…',
            badgeTitle: 'Loading saved broadband coverage; address service remains unverified.',
            speedText: '',
            providersText: 'Saved coverage loading',
            fccUrl: regional.fccMapUrl
        };
        const nearby = internet?.nearby ? internet.nearby(prop) : null;
        if (nearby) {
            const isMixed = r => typeof r.technology === 'string' && r.technology.includes(',');
            const byCoverage = (a, b) => (b.servedLocs ?? -1) - (a.servedLocs ?? -1) || (b.download_mbps || 0) - (a.download_mbps || 0);
            const pickTypical = rows => {
                const eligible = rows.filter(r => !isMixed(r) && (r.download_mbps || 0) > 0);
                if (!eligible.length) return fastestReport(rows);
                return [...eligible].sort(byCoverage)[0];
            };
            const fiberAll = nearbyProviders(nearby, 'fiber');
            const fiberPure = fiberAll.filter(r => !isMixed(r));
            const cableAll = nearbyProviders(nearby, 'cable');
            const cablePure = cableAll.filter(r => !isMixed(r));
            const mixedWireline = [...fiberAll, ...cableAll].filter(isMixed);
            const hasFiber = fiberPure.length > 0;
            const hasCable = cablePure.length > 0;
            const hasMixed = !hasFiber && !hasCable && mixedWireline.length > 0;
            const fmtSpeed = best => best ? `${best.download_mbps.toLocaleString()}↓ ${best.upload_mbps?.toLocaleString() || '?'}↑ Mbps` : (hasMixed ? 'Mixed technologies' : 'Speed unknown');
            const uniqNames = rows => [...new Set([...rows].sort(byCoverage).map(p => p.name))];

            // Use one provider's coverage and paired tier for both the card and drawer.
            // A high combined fiber share can hide several small, disjoint footprints.
            if (nearby.totalLocs > 0) {
                const areaUnit = nearby.scope === 'block' ? 'Census block' : 'nearby';
                const fiber = pickTypical(fiberPure);
                const cable = pickTypical(cablePure);
                const fiberMajority = fiber?.servedPct >= 50 && fiber.servedPct < 80;
                const best = fiber?.servedPct >= 80 ? fiber
                    : cable?.servedPct >= 80 ? cable
                    : fiberMajority ? fiber
                    : pickTypical(nearby.providers);
                if (best) {
                    const isFiber = best.technology === 'Fiber';
                    const isCable = best.technology === 'Cable';
                    const share = best.servedPct != null ? `${best.servedPct}% of ${areaUnit} locations` : 'Coverage share unknown';
                    const badgeText = isCable && fiberMajority
                        ? `Cable · ${fiber.servedPct}% fiber`
                        : isFiber && fiberMajority
                            ? `Fiber (${fiber.servedPct}% ${nearby.scope === 'block' ? 'block' : 'cell'})`
                            : `${best.technology} nearby`;
                    const extra = isCable && fiberMajority ? ` ${fiber.name} fiber covers ${fiber.servedPct}%.` : '';
                    return {
                        blockClass: isFiber && !fiberMajority ? 'fiber-ready-block' : isCable || fiberMajority ? 'cable-only-block' : 'unverified-block',
                        isCableOnly: isCable || fiberMajority,
                        badgeClass: isFiber && !fiberMajority ? 'badge-fiber-ready' : isCable || fiberMajority ? 'badge-cable-only' : 'badge-unverified',
                        badgeText,
                        badgeTitle: `FCC · ${best.name} · ${share}.${extra} Typical advertised speeds. Verify this address.`,
                        speedText: fmtSpeed(best),
                        providersText: best.name,
                        chipLabel: 'Nearby broadband',
                        chipTitle: `FCC · ${share}${extra}`,
                        fccUrl: safeUrl(regional.fccMapUrl)
                    };
                }
            }

            const displayRows = hasFiber ? [...fiberPure, ...cablePure]
                : hasCable ? cablePure
                : hasMixed ? mixedWireline
                : nearby.providers;
            const best = fastestReport(hasFiber ? fiberPure : hasCable ? cablePure : displayRows);
            const sources = [...new Set(displayRows.map(r => r.source).filter(Boolean))];
            const sourceLabel = sources.length ? sources.join(', ') : 'Neighborhood cell';
            const otherTech = !hasFiber && !hasCable && !hasMixed
                ? (best?.technology || [...new Set(displayRows.map(r => r.technology).filter(Boolean))][0] || '')
                : '';
            const badgeText = hasFiber ? 'Fiber nearby'
                : hasCable ? 'Cable nearby'
                : hasMixed ? 'Mixed wireline'
                : otherTech ? `${otherTech.split(',')[0].trim()} nearby`
                : 'Wireline unverified';
            return {
                blockClass: hasFiber ? 'fiber-ready-block' : hasCable ? 'cable-only-block' : 'unverified-block',
                isCableOnly: !hasFiber && hasCable,
                badgeClass: hasFiber ? 'badge-fiber-ready' : hasCable ? 'badge-cable-only' : 'badge-unverified',
                badgeText,
                badgeTitle: `${sourceLabel} report; service at this address is unverified`,
                speedText: fmtSpeed(best),
                providersText: best?.name || uniqNames(displayRows).join(', '),
                chipLabel: 'Nearby broadband',
                chipTitle: `${sourceLabel} coverage`,
                fccUrl: safeUrl(regional.fccMapUrl)
            };
        }
        const city = regional.city;
        const fiberPct = city ? Number(city.fiber_100mbps_pct || 0) : 0;
        const coverage = city ? `${fiberPct}% of city homes` : 'Not in FCC city table';
        const hasCityFiber = Boolean(city && fiberPct > 0);
        return {
            blockClass: hasCityFiber ? 'fiber-ready-block' : 'unverified-block',
            isCableOnly: !hasCityFiber,
            badgeClass: hasCityFiber ? 'badge-fiber-ready' : 'badge-unverified',
            badgeText: city ? (hasCityFiber ? 'City fiber coverage' : 'No city fiber reported') : 'City data unavailable',
            badgeTitle: 'FCC city-level residential coverage at 100 Mbps or faster; not address verification',
            speedText: coverage,
            providersText: 'Address service unverified',
            chipLabel: city ? (hasCityFiber ? 'City fiber coverage' : 'No city fiber reported') : 'Coverage unavailable',
            chipTitle: coverage,
            fccUrl: safeUrl(regional.fccMapUrl)
        };
    }

    function renderCardBroadbandHtml(prop, opts = {}) {
        const summary = getCardBroadbandSummary(prop, opts);
        const blockClass = summary.blockClass || (summary.isCableOnly ? 'cable-only-block' : 'fiber-ready-block');
        return `<div class="card-broadband-block ${blockClass}">
            <div class="bb-card-top-row">
                <span class="bb-type-pill ${summary.badgeClass}" title="${escapeHtml(summary.badgeTitle)}">${escapeHtml(summary.badgeText)}</span>
                <span class="bb-speed-tag mono" title="${escapeHtml(summary.badgeTitle)}">${escapeHtml(summary.speedText)}</span>
            </div>
            <div class="bb-card-providers-row"><span class="bb-prov-prefix">Service:</span>
                <span class="bb-prov-names" title="${escapeHtml(summary.providersText)}">${escapeHtml(summary.providersText)}</span>
            </div>
        </div>`;
    }

    return {
        getRegionalBroadbandDetails,
        nearbyProviders,
        fastestReport,
        getCardBroadbandSummary,
        renderCardBroadbandHtml
    };
});
