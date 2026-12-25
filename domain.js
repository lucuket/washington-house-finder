/* ==========================================================================
   Washington Home Search — Pure Domain Logic
   Offline-compatible (ordinary deferred script + conditional CommonJS export)
   Zero DOM or global state dependencies.
   ========================================================================== */
(function (root, factory) {
    const api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    if (root) root.WHS_DOMAIN = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';

    const DEFAULT_SCORE_WEIGHTS = Object.freeze({
        ppsqft: 30,
        sqft: 15,
        lot: 15,
        garage: 10,
        year: 10,
        hoa: 10,
        rating: 10
    });

    const DEFAULT_MORTGAGE_ASSUMPTIONS = Object.freeze({
        downPct: 20,
        termYears: 30,
        rate: 6.65,
        taxRate: 1.02,
        insurance: 1200
    });

    // -------------------------------------------------------------------------
    // Numeric, Metric & Formatting Helpers
    // -------------------------------------------------------------------------
    function finiteNumberOrNull(value) {
        if (typeof value === 'string' && value.trim() !== '') value = Number(value);
        return Number.isFinite(value) ? value : null;
    }

    function hasListingMetric(property, field) {
        if (!property || !Number.isFinite(property[field])) return false;
        const unknown = property.unknown_fields;
        if (Array.isArray(unknown)) return unknown.length === 0 || !unknown.includes(field);
        return property[field] > 0;
    }

    function quickselect(arr, k) {
        let left = 0, right = arr.length - 1;
        while (left < right) {
            const pivot = arr[(left + right) >>> 1];
            let i = left, j = right;
            while (i <= j) {
                while (arr[i] < pivot) i++;
                while (arr[j] > pivot) j--;
                if (i <= j) {
                    const tmp = arr[i]; arr[i] = arr[j]; arr[j] = tmp;
                    i++; j--;
                }
            }
            if (j < k) left = i;
            if (k < i) right = j;
        }
        return arr[k];
    }

    function medianOf(values) {
        const n = values ? values.length : 0;
        if (!n) return 0;
        const mid = n >>> 1;
        const hi = quickselect(values, mid);
        if (n & 1) return hi;
        let lo = values[0];
        for (let i = 1; i < mid; i++) if (values[i] > lo) lo = values[i];
        return (lo + hi) / 2;
    }

    // Exact price per sqft, or null when sqft is unknown / price is not positive.
    function listingPpsqftValue(p) {
        return (!hasListingMetric(p, 'sqft') || !(p.sqft > 0) || !(p.price > 0)) ? null : p.price / p.sqft;
    }

    function listingMetric(property, field, suffix = '') {
        if (!hasListingMetric(property, field)) return 'Unknown';
        const value = field === 'year_built' ? String(property[field]) : property[field].toLocaleString();
        return `${value}${suffix}`;
    }

    function listingHoa(property) {
        if (!hasListingMetric(property, 'hoa')) return 'HOA unknown';
        return property.hoa === 0 ? 'No HOA ($0)' : `$${property.hoa}/mo HOA`;
    }

    function listingPpsqft(property) {
        return hasListingMetric(property, 'sqft') && property.sqft > 0
            ? `$${Math.round(property.price / property.sqft)}/sqft` : '$/sqft unknown';
    }

    function escapeHtml(str) {
        if (str === null || str === undefined) return '';
        return String(str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#039;');
    }

    function safeUrl(url) {
        if (!url || typeof url !== 'string') return '#';
        const trimmed = url.trim();
        // Reject attribute-breaking characters so interpolated src/href values
        // cannot escape their quotes (dataset URLs are always encoded).
        if (/["'<>\s`]/.test(trimmed)) return '#';
        if (/^(https?:\/\/|mailto:|\/|\.\/)/i.test(trimmed)) {
            return trimmed;
        }
        return '#';
    }

    // Downsizes Realtor CDN photos for small surfaces (cards, popups, deal tiles).
    function thumbUrl(url, width = 600) {
        if (!url || typeof url !== 'string') return url;
        if (/(?:^|\/\/)(?:ap|nh)\.rdcpix\.com\//i.test(url)) {
            return url.replace(/w\d+_h\d+_x\d+(?=\.(?:webp|jpe?g|png))/i,
                `w${width}_h${Math.round(width * 0.75)}_x1`).replace(/([?&])w=\d+/, '$1w=' + width);
        }
        return url;
    }

    function sanitizeCsvText(val) {
        let s = String(val ?? '').replace(/"/g, '""').replace(/\r?\n/g, ' ');
        if (/^[=+\-@\t\r]/.test(s)) {
            s = `'${s}`;
        }
        return `"${s}"`;
    }

    function priceBuckets(listings, minimum, maximum, count) {
        const bins = Array(count).fill(0);
        const width = (maximum - minimum) / count;
        for (const { price } of listings) {
            if (!Number.isFinite(price) || price < minimum) continue;
            // The maximum slider position includes higher-priced listings.
            bins[Math.min(count - 1, Math.floor((price - minimum) / width))]++;
        }
        return bins;
    }

    function observationLabel(p, today = new Date().toISOString().slice(0, 10)) {
        const day = p.last_observed || p.snapshot_date;
        const stamp = Date.parse(day + 'T00:00:00Z');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(stamp)
            || new Date(stamp).toISOString().slice(0, 10) !== day || day > today) {
            return 'Date unknown · Verify listing';
        }
        const retained = p.snapshot_date && day < p.snapshot_date;
        const overdue = Date.parse(today) - stamp >= 7 * 86400000;
        return 'Seen ' + day + (retained || overdue ? ' · Verify listing' : '');
    }

    // -------------------------------------------------------------------------
    // Mortgage Math
    // -------------------------------------------------------------------------
    function sanitizeMortgageAssumptions(values) {
        const bounded = (value, fallback, max) => value !== null && value !== '' && Number.isFinite(Number(value))
            ? Math.max(0, Math.min(max, Number(value))) : fallback;
        return {
            downPct: bounded(values?.downPct, 20, 100),
            termYears: [15, 20, 30].includes(Number(values?.termYears)) ? Number(values.termYears) : 30,
            rate: bounded(values?.rate, 6.65, 25),
            taxRate: bounded(values?.taxRate, 1.02, 5),
            insurance: bounded(values?.insurance, 1200, 100000)
        };
    }

    function calculateEstimatedMonthly(price, hoa = 0, customDownPct = null, assumptions = DEFAULT_MORTGAGE_ASSUMPTIONS) {
        price = Number.isFinite(price) ? Math.max(0, price) : 0;
        hoa = Number.isFinite(hoa) ? Math.max(0, hoa) : 0;
        const downPct = customDownPct !== null ? Math.max(0, Math.min(100, customDownPct)) : assumptions.downPct;
        const downAmount = price * (downPct / 100);
        const principal = Math.max(0, price - downAmount);
        const monthlyRate = (assumptions.rate / 100) / 12;
        const totalPayments = assumptions.termYears * 12;

        let monthlyPi = 0;
        if (monthlyRate > 0 && principal > 0) {
            monthlyPi = principal * (monthlyRate * Math.pow(1 + monthlyRate, totalPayments)) / (Math.pow(1 + monthlyRate, totalPayments) - 1);
        } else if (principal > 0) {
            monthlyPi = principal / totalPayments;
        }

        const monthlyTax = (price * (assumptions.taxRate / 100)) / 12;
        const monthlyIns = assumptions.insurance / 12;
        const total = monthlyPi + monthlyTax + monthlyIns + hoa;

        return {
            total: Math.round(total),
            pi: Math.round(monthlyPi),
            tax: Math.round(monthlyTax),
            ins: Math.round(monthlyIns),
            hoa: Math.round(hoa),
            principal: Math.round(principal),
            downAmount: Math.round(downAmount)
        };
    }

    // -------------------------------------------------------------------------
    // Web Mercator Boundary Geometry
    // -------------------------------------------------------------------------
    function projectedY(latitude) {
        return Math.asinh(Math.tan(latitude * Math.PI / 180));
    }

    function validBoundary(points) {
        if (!Array.isArray(points) || points.length < 3 || points.length > 64) return false;
        if (!points.every(p => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite)
            && Math.abs(p[0]) <= 85 && Math.abs(p[1]) <= 180)) return false;
        points = points.map(([lat, lng]) => [projectedY(lat), lng]);
        const side = (a, b, c) => (b[1] - a[1]) * (c[0] - a[0]) - (b[0] - a[0]) * (c[1] - a[1]);
        let area = 0;
        for (let i = 0; i < points.length; i++) {
            const a = points[i], b = points[(i + 1) % points.length];
            if (a[0] === b[0] && a[1] === b[1]) return false;
            area += side(points[0], a, b);
            for (let j = i + 2; j < points.length; j++) {
                if (i === 0 && j === points.length - 1) continue;
                const c = points[j], d = points[(j + 1) % points.length];
                if (side(a, b, c) * side(a, b, d) <= 0 && side(c, d, a) * side(c, d, b) <= 0 &&
                    [0, 1].every(k => Math.max(a[k], b[k]) >= Math.min(c[k], d[k]) &&
                        Math.max(c[k], d[k]) >= Math.min(a[k], b[k]))) return false;
            }
        }
        return Math.abs(area) > 1e-12;
    }

    function insideBoundary(points, latitude, lng) {
        if (!Number.isFinite(latitude) || !Number.isFinite(lng)) return false;
        const lat = projectedY(latitude);
        let inside = false;
        for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
            const [y, x] = points[i], [y2, x2] = points[j];
            if (lat >= Math.min(y, y2) && lat <= Math.max(y, y2) && lng >= Math.min(x, x2) && lng <= Math.max(x, x2)
                && Math.abs((lat - y) * (x2 - x) - (lng - x) * (y2 - y)) < 1e-14) return true;
            if ((y > lat) !== (y2 > lat) && lng < x + (lat - y) * (x2 - x) / (y2 - y)) inside = !inside;
        }
        return inside;
    }

    // -------------------------------------------------------------------------
    // Market Benchmarks, Value Signals, Smart Score & Deal Evaluation
    // -------------------------------------------------------------------------
    function computeCityAndMarketMedians(properties) {
        const cityMedians = {};
        const marketMedians = { price: 0, ppsqft: 0, sqft: 0, lot: 0 };
        if (!properties || !properties.length) return { cityMedians, marketMedians };

        const cityBuckets = {};
        const allPrices = [];
        const allSqfts = [];
        const allLots = [];
        const allPpsqfts = [];

        for (let i = 0; i < properties.length; i++) {
            const p = properties[i];
            const city = p.city || 'Other';
            let bucket = cityBuckets[city];
            if (!bucket) bucket = cityBuckets[city] = { prices: [], ppsqfts: [], sqfts: [], lots: [] };
            bucket.prices.push(p.price);
            allPrices.push(p.price);
            if (hasListingMetric(p, 'sqft') && p.sqft > 0) {
                const ppsqft = p.price / p.sqft;
                bucket.sqfts.push(p.sqft);
                bucket.ppsqfts.push(ppsqft);
                allSqfts.push(p.sqft);
                allPpsqfts.push(ppsqft);
            }
            if (hasListingMetric(p, 'lot_sqft') && p.lot_sqft > 0) {
                bucket.lots.push(p.lot_sqft);
                allLots.push(p.lot_sqft);
            }
        }

        for (const [city, data] of Object.entries(cityBuckets)) {
            cityMedians[city] = {
                price: Math.round(medianOf(data.prices)),
                ppsqft: Math.round(medianOf(data.ppsqfts)),
                sqft: Math.round(medianOf(data.sqfts)),
                lot: Math.round(medianOf(data.lots)),
                count: data.prices.length
            };
        }

        marketMedians.price = Math.round(medianOf(allPrices));
        marketMedians.ppsqft = Math.round(medianOf(allPpsqfts));
        marketMedians.sqft = Math.round(medianOf(allSqfts));
        marketMedians.lot = Math.round(medianOf(allLots));
        return { cityMedians, marketMedians };
    }

    function computeMarketStats(properties) {
        const prices = [];
        const sqfts = [];
        const lots = [];
        const ppsqfts = [];
        for (let i = 0; i < properties.length; i++) {
            const p = properties[i];
            const validPrice = Number.isFinite(p.price);
            if (validPrice) prices.push(p.price);
            if (hasListingMetric(p, 'sqft') && p.sqft > 0) {
                sqfts.push(p.sqft);
                if (validPrice) ppsqfts.push(p.price / p.sqft);
            }
            if (hasListingMetric(p, 'lot_sqft')) lots.push(p.lot_sqft);
        }

        return {
            medPrice: Math.round(medianOf(prices)),
            medPpsqft: Math.round(medianOf(ppsqfts)),
            medSqft: Math.round(medianOf(sqfts)),
            medLot: Math.round(medianOf(lots)),
            lotCount: lots.length,
            prices,
            sqfts,
            ppsqfts
        };
    }

    function formatMarketMedians(stats) {
        return {
            price: stats.prices.length ? `$${stats.medPrice.toLocaleString()}` : 'Unknown',
            ppsqft: stats.ppsqfts.length ? `$${stats.medPpsqft}/sqft` : 'Unknown',
            sqft: stats.sqfts.length ? `${stats.medSqft.toLocaleString()} sqft` : 'Unknown',
            lot: stats.lotCount ? `${stats.medLot.toLocaleString()} sqft` : 'Unknown'
        };
    }

    function benchmarkLabel(evaluation) {
        if (!evaluation.hasBenchmark) return 'Benchmark unavailable';
        if (evaluation.ppsqftPct > 0) return `↓ ${evaluation.ppsqftPct}% below median`;
        if (evaluation.ppsqftPct < 0) return `↑ ${Math.abs(evaluation.ppsqftPct)}% above median`;
        return 'At median';
    }

    function calculateValueSignals(p, cityMedians = {}, marketMedians = {}) {
        const cityMed = cityMedians[p.city] || marketMedians;
        const unkKey = Array.isArray(p.unknown_fields) ? p.unknown_fields.join(',') : '';
        const sigKey = `${p.price}|${p.sqft}|${p.lot_sqft}|${p.hoa}|${p.garage}|${p.year_built}|${cityMed?.ppsqft || 0}|${unkKey}`;
        if (p._signalsKey === sigKey && p._valueSignals) return p._valueSignals;

        const signals = [];
        const ppsqftValue = listingPpsqftValue(p);
        const ppsqft = ppsqftValue === null ? 0 : Math.round(ppsqftValue);

        if (hasListingMetric(p, 'sqft') && p.sqft > 0 && cityMed?.ppsqft > 0) {
            const deltaPct = Math.round(((ppsqft - cityMed.ppsqft) / cityMed.ppsqft) * 100);
            if (deltaPct <= -8) {
                signals.push({ label: `↓ ${Math.abs(deltaPct)}% below median $/sqft`, type: 'good' });
            } else if (deltaPct >= 15) {
                signals.push({ label: `↑ ${deltaPct}% above median $/sqft`, type: 'amber' });
            }
        }

        if (hasListingMetric(p, 'lot_sqft') && p.lot_sqft >= 10000) {
            const acres = (p.lot_sqft / 43560).toFixed(2);
            signals.push({ label: `★ ${acres} Ac Lot`, type: 'good' });
        }

        if (hasListingMetric(p, 'garage') && p.garage >= 3) {
            signals.push({ label: `★ ${p.garage}-Car Garage`, type: 'good' });
        }

        if (hasListingMetric(p, 'hoa') && p.hoa > 0 && p.hoa <= 35) {
            signals.push({ label: `★ Low HOA ($${p.hoa}/mo)`, type: 'good' });
        }

        if (hasListingMetric(p, 'year_built') && p.year_built >= 2018) {
            signals.push({ label: `★ Built ${p.year_built}`, type: 'good' });
        }

        p._signalsKey = sigKey;
        p._valueSignals = signals;
        return signals;
    }

    function computeSmartScore(p, scoreWeights = DEFAULT_SCORE_WEIGHTS, cityMedians = {}, marketMedians = {}, currentYear = new Date().getFullYear()) {
        const ppsqft = listingPpsqftValue(p);
        const cityMed = cityMedians[p.city] || marketMedians;

        let scorePpsqft = 50;
        if (hasListingMetric(p, 'sqft') && p.sqft > 0 && cityMed?.ppsqft > 0) {
            const ratio = (ppsqft || 0) / cityMed.ppsqft;
            scorePpsqft = Math.max(0, Math.min(100, Math.round(100 - (ratio - 0.7) * 100)));
        }

        const scoreSqft = hasListingMetric(p, 'sqft') && p.sqft > 0 ? Math.max(0, Math.min(100, Math.round(((p.sqft - 1000) / 1500) * 100))) : 50;
        const scoreLot = hasListingMetric(p, 'lot_sqft') ? Math.max(0, Math.min(100, Math.round(((p.lot_sqft - 4000) / 16000) * 100))) : 50;
        const scoreGarage = !hasListingMetric(p, 'garage') ? 50 : p.garage >= 3 ? 100 : (p.garage === 2 ? 75 : 40);
        const age = Math.max(0, currentYear - (p.year_built || 1980));
        const scoreYear = hasListingMetric(p, 'year_built') ? Math.max(0, Math.min(100, Math.round(100 - (age / 50) * 100))) : 50;
        const scoreHoa = !hasListingMetric(p, 'hoa') ? 50 : Math.max(0, Math.min(100, Math.round(100 - (p.hoa / 100) * 100)));
        const scoreRating = (p.rating || 0) > 0 ? (p.rating / 5) * 100 : 50;

        const w = scoreWeights;
        const totalWeight = w.ppsqft + w.sqft + w.lot + w.garage + w.year + w.hoa + w.rating;
        const composite = (
            scorePpsqft * w.ppsqft +
            scoreSqft * w.sqft +
            scoreLot * w.lot +
            scoreGarage * w.garage +
            scoreYear * w.year +
            scoreHoa * w.hoa +
            scoreRating * w.rating
        ) / Math.max(1, totalWeight);

        return {
            total: Math.round(composite),
            factors: {
                ppsqft: { score: scorePpsqft, weight: w.ppsqft, label: '$/sqft vs Median' },
                sqft: { score: scoreSqft, weight: w.sqft, label: 'Living Area' },
                lot: { score: scoreLot, weight: w.lot, label: 'Lot Size' },
                garage: { score: scoreGarage, weight: w.garage, label: 'Garage Spaces' },
                year: { score: scoreYear, weight: w.year, label: 'Construction Age' },
                hoa: { score: scoreHoa, weight: w.hoa, label: 'Low HOA Benefit' },
                rating: { score: Math.round(scoreRating), weight: w.rating, label: 'Personal Rating' }
            }
        };
    }

    function computeExecutiveDealEvaluation(p, cityMedians = {}, marketMedians = {}, totalListings = 0) {
        if (!p) return null;
        const cityMed = cityMedians[p.city] || marketMedians;
        const cityMedPpsqft = cityMed?.ppsqft || 0;
        const cityCount = cityMed?.count || totalListings;
        const unkKey = Array.isArray(p.unknown_fields) ? p.unknown_fields.join(',') : '';
        const cacheKey = `${p.price}|${p.sqft}|${p.lot_sqft}|${p.hoa}|${p.garage}|${p.year_built}|${p.city}|${cityMedPpsqft}|${cityCount}|${unkKey}`;
        if (p._dealEvalKey === cacheKey && p._dealEval) return p._dealEval;

        const knownSqft = hasListingMetric(p, 'sqft') && p.sqft > 0;
        const ppsqft = knownSqft ? Math.round(p.price / p.sqft) : null;
        const hasBenchmark = knownSqft && cityMedPpsqft > 0;
        const ppsqftDiff = hasBenchmark ? cityMedPpsqft - ppsqft : 0;
        const ppsqftPct = hasBenchmark ? Math.round((ppsqftDiff / cityMedPpsqft) * 100) : 0;
        const estDollarSavings = hasBenchmark ? Math.round(ppsqftDiff * p.sqft) : 0;

        let priceScore = hasBenchmark ? 60 + Math.round(ppsqftPct * 1.3) : 50;
        priceScore = Math.max(10, Math.min(100, priceScore));

        const acres = p.lot_sqft / 43560;
        let lotScore = 50;
        if (hasListingMetric(p, 'lot_sqft')) {
            if (acres >= 0.5) lotScore = 100;
            else if (acres >= 0.25) lotScore = 85 + Math.round((acres - 0.25) * 60);
            else if (acres >= 0.15) lotScore = 70 + Math.round((acres - 0.15) * 150);
            else lotScore = Math.max(20, Math.round(acres * 400));
        }
        lotScore = Math.min(100, lotScore);

        let hoaScore = 50;
        if (hasListingMetric(p, 'hoa')) {
            if (p.hoa <= 35) hoaScore = 85;
            else if (p.hoa <= 75) hoaScore = 70;
            else if (p.hoa <= 150) hoaScore = 50;
            else hoaScore = Math.max(10, 50 - Math.round((p.hoa - 150) / 5));
        }

        let garageScore = 50;
        if (hasListingMetric(p, 'garage')) {
            if (p.garage >= 3) garageScore = 100;
            else if (p.garage === 2) garageScore = 85;
            else if (p.garage === 1) garageScore = 60;
        }

        let spaceScore = 50;
        if (knownSqft) {
            if (p.sqft >= 2400) spaceScore = 98;
            else if (p.sqft >= 1800) spaceScore = 85 + Math.round((p.sqft - 1800) / 40);
            else if (p.sqft >= 1400) spaceScore = 70 + Math.round((p.sqft - 1400) / 26);
            else spaceScore = Math.max(30, 40 + Math.round((p.sqft - 800) / 20));
        }
        spaceScore = Math.min(100, spaceScore);

        let ageScore = 50;
        if (hasListingMetric(p, 'year_built')) {
            if (p.year_built >= 2015) ageScore = 100;
            else if (p.year_built >= 2000) ageScore = 85 + Math.round((p.year_built - 2000));
            else if (p.year_built >= 1980) ageScore = 65 + Math.round((p.year_built - 1980));
            else ageScore = Math.max(30, 40 + Math.round((p.year_built - 1940) / 2));
        }
        ageScore = Math.min(100, ageScore);

        const dealScore = Math.round(
            (priceScore * 0.35) +
            (lotScore * 0.20) +
            (hoaScore * 0.15) +
            (spaceScore * 0.15) +
            (garageScore * 0.10) +
            (ageScore * 0.05)
        );

        const ppsqftText = !hasBenchmark ? 'with no reliable price-per-square-foot benchmark' : ppsqftPct > 0
            ? `priced ${ppsqftPct}% below the ${p.city} median ($${cityMedPpsqft}/sqft)`
            : `priced at $${ppsqft}/sqft in ${p.city}`;
        const lotText = !hasListingMetric(p, 'lot_sqft') ? 'an unreported lot size' : acres >= 0.2 ? `a substantial ${acres.toFixed(2)}-acre (${p.lot_sqft.toLocaleString()} sqft) parcel` : `a ${p.lot_sqft.toLocaleString()} sqft lot`;
        const hoaText = hasListingMetric(p, 'hoa') ? `$${p.hoa}/mo in reported HOA dues` : `unverified HOA dues`;
        const garageText = !hasListingMetric(p, 'garage') ? 'unreported garage capacity' : p.garage >= 2 ? `a ${p.garage}-car garage` : `${p.garage} garage space`;

        const narrative = `This ${p.city} property offers ${listingMetric(p, 'sqft', ' sqft')} ${ppsqftText}, paired with ${lotText}, ${hoaText}, and ${garageText}. The benchmark uses ${cityCount} listings in this snapshot; it does not estimate condition or resale value.`;

        let grade = "C";
        let gradeLabel = "Fair Value";
        if (dealScore >= 90) { grade = "A+"; gradeLabel = "Exceptional Value Score"; }
        else if (dealScore >= 82) { grade = "A"; gradeLabel = "Strong Value Find"; }
        else if (dealScore >= 74) { grade = "B+"; gradeLabel = "Above Average Value"; }
        else if (dealScore >= 65) { grade = "B"; gradeLabel = "Market Parity"; }

        const result = {
            dealScore,
            hasBenchmark,
            grade,
            gradeLabel,
            ppsqft,
            cityMedPpsqft,
            ppsqftDiff,
            ppsqftPct,
            estDollarSavings,
            acres,
            factors: {
                price: { label: "$/SqFt Advantage", score: priceScore, desc: hasBenchmark ? `${ppsqftPct > 0 ? '-' + ppsqftPct + '%' : '+' + Math.abs(ppsqftPct) + '%'} vs median` : 'Benchmark unavailable' },
                lot: { label: "Lot & Acreage Space", score: lotScore, desc: hasListingMetric(p, 'lot_sqft') ? `${acres.toFixed(2)} Acres (${p.lot_sqft.toLocaleString()} sf)` : 'Lot size unknown' },
                hoa: { label: "Carrying Cost Efficiency", score: hoaScore, desc: listingHoa(p) },
                space: { label: "Living Area Usability", score: spaceScore, desc: knownSqft ? `${p.sqft.toLocaleString()} SqFt` : 'Unknown SqFt' },
                garage: { label: "Garage & Workshop", score: garageScore, desc: listingMetric(p, 'garage', '-Car Garage') },
                age: { label: "Construction & Era", score: ageScore, desc: `Built ${listingMetric(p, 'year_built')}` }
            },
            narrative
        };
        p._dealEvalKey = cacheKey;
        p._dealEval = result;
        return result;
    }

    // -------------------------------------------------------------------------
    // Odd Finds Classification & Monthly Rotation
    // -------------------------------------------------------------------------
    const ODD_FIND_RULES = [
        { key: 'shelter', label: 'Bomb shelter', title: 'The downstairs plot twist.', pattern: /\bbomb shelter downstairs\b/i },
        { key: 'silo', label: 'Silo entertaining area', title: 'Dinner at the silo?', pattern: /\ba unique silo entertaining area\b/i },
        { key: 'church', label: 'Church / meeting hall', title: 'Yes, it’s a church.', pattern: /\blong used as a church and meeting hall\b/i, note: 'Residential conversion and occupancy require City approval and buyer verification, per the listing.' },
        { key: 'speakeasy', label: 'Hidden speakeasy', title: 'Your house has a secret nightlife.', pattern: /\bhidden speakeasy lounge\b/i },
        { key: 'hidden-room', label: 'Hidden room', title: 'There’s another room. Somewhere.', pattern: /\bwall safes and a hidden room\b/i },
        { key: 'pool-room', label: 'Enclosed pool room', title: 'The pool gets its own room.', pattern: /\bpermitted [\d,]+ sq ft enclosed pool room\b/i },
        { key: 'treehouse', label: 'Backyard treehouse', title: 'The backyard has an upstairs.', pattern: /\b(?:magical|charming) treehouse\b/i },
        { key: 'climbing', label: 'Climbing wall', title: 'Permission to climb the walls.', pattern: /\bbasketball hoop, and climbing wall\b/i },
        { key: 'a-frame', label: 'A-frame architecture', title: 'A roof with main-character energy.', pattern: /\ba[- ]frame(?:-style)?\s+(?:home|retreat|cabin)\b/i },
        { key: 'airstrip', label: 'Community airstrip', title: 'The neighbors have a runway.', pattern: /\bcommunity(?:-owned)?\b[^.!?]{0,45}\bairstrip\b|\bairstrip within the community\b/i, allowCommunity: true, note: 'The airstrip is a community feature. Verify access and rules.' },
        { key: 'island', label: 'Hat Island ferry access', title: 'Getting home includes a boat.', pattern: /\b(?:private|passenger|foot|Hat Island)\b[^.!?]{0,65}\bferry\b/i, islandOnly: true, allowCommunity: true, note: 'Verify ferry access, schedules, dues and year-round logistics.' },
        { key: 'elevator', label: 'Indoor elevator', title: 'Take the elevator downstairs.', pattern: /\b(?:indoor|private|residential)\s+elevator\b/i },
        { key: 'pizza-oven', label: 'Wood-fired pizza oven', title: 'Backyard pizza night, escalated.', pattern: /\b(?:wood[- ]fired|brick|built[- ]in)\s+pizza\s+oven\b/i },
        { key: 'car-lift', label: 'Garage car lift', title: 'Your garage has its own mechanic bay.', pattern: /\b(?:\d[- ]post\s+)?(?:car|auto|vehicle|hydraulic)\s+lift\b/i },
        { key: 'putting-green', label: 'Private putting green', title: 'Par-3 practice before coffee.', pattern: /\b(?:own|private|backyard|pitching\s+and)\s+putting\s+green\b/i },
        { key: 'sauna', label: 'Private sauna', title: 'A backyard sweat session.', pattern: /\b(?:private|cedar|barrel|infrared|finnish)\s+sauna\b/i },
        { key: 'tiki-bar', label: 'Backyard tiki bar', title: 'Island time in the backyard.', pattern: /\btiki\s+bar\b/i },
        { key: 'root-cellar', label: 'Rock root cellar', title: 'Old-school cold storage.', pattern: /\b(?:rock\s+)?root\s+cellar\b/i },
        { key: 'catwalk', label: 'Loft catwalk', title: 'An upstairs runway indoors.', pattern: /\bloft\s+catwalk\b/i },
        { key: 'solarium', label: 'Solarium', title: 'A glass-wrapped sun retreat.', pattern: /\bsolarium\b|\bconservatory\b/i },
        { key: 'studio', label: 'Creative / soundproof studio', title: 'Built for loud hobbies.', pattern: /\bdetached\s+art\s+studio\b|\bsoundproof(?:ed)?\s+(?:studio|room|spaces)\b|\brecording\s+studio\b/i },
        { key: 'stained-glass', label: 'Custom stained glass', title: 'A window with a view of its own.', pattern: /\bstained[- ]glass\s+window\b/i },
        { key: 'log-home', label: 'Timber log home', title: 'Full timber cabin energy.', pattern: /\blog\s+(?:home|cabin)\b/i },
        { key: 'wine-cellar', label: 'Wine cellar', title: 'Downstairs bottle storage.', pattern: /\bwine\s+(?:cellar|cave|vault)\b/i },
        { key: 'spiral-stair', label: 'Spiral staircase', title: 'The scenic route between floors.', pattern: /\bspiral\s+stair(?:case|way)\b/i },
        { key: 'laundry-chute', label: 'Laundry chute', title: 'Gravity does the laundry.', pattern: /\blaundry\s+chute\b/i },
        { key: 'theater', label: 'Dedicated theater room', title: 'Movie night gets its own room.', pattern: /\b(?:dedicated|exclusive|in-home)\s+theater(?:\s+room)?\b|\btheater\s+room\s+(?:complete|with|behind)\b/i },
        { key: 'swim-spa', label: 'Swim spa / saltwater pool', title: 'Year-round lap swim at home.', pattern: /\b(?:built[- ]in|covered|oversized)\s+swim\s+spa\b|\bsaltwater\s+(?:in[- ]?ground\s+)?pool\b/i },
        { key: 'private-dock', label: 'Private dock', title: 'Step off the yard onto the dock.', pattern: /\b(?:your|a|with|\+)\s+private\s+dock\b/i, note: 'Verify waterfront rights, dock permits, and shoreline rules.' },
        { key: 'koi-pond', label: 'Koi pond', title: 'Comes with its own koi pond.', pattern: /\bkoi\s+pond\b/i },
        { key: 'chicken-coop', label: 'Backyard chicken coop', title: 'Fresh eggs on the property.', pattern: /\bchicken\s+coop\b/i }
    ];
    const ODD_SPECULATIVE_BASE = /\b(?:could|potential|future|build|imagine|envision|room for|space for)\b[^.!?]{0,65}$/i;
    const ODD_SPECULATIVE_PRIVATE = /\b(?:could|potential|future|build|imagine|envision|ideal for|room for|space for|double as|add a|transform|possibilities|opportunities|perfect for a|turn\b[^.!?]{0,20}\binto|ready for|wired for|support|near|close to|minutes away|steps away|community|clubhouse|lodge|hoa|neighborhood amenities)\b[^.!?]{0,135}$/i;

    function classifyOddFind(property) {
        const description = String(property.description || '');
        for (const rule of ODD_FIND_RULES) {
            if (rule.islandOnly && property.city !== 'Hat Island' && !/\bon private Hat Island\b/i.test(description)) continue;
            const match = rule.pattern.exec(description);
            if (!match) continue;
            const guard = rule.allowCommunity ? ODD_SPECULATIVE_BASE : ODD_SPECULATIVE_PRIVATE;
            const lookback = rule.allowCommunity ? 90 : 140;
            if (guard.test(description.slice(Math.max(0, match.index - lookback), match.index))) continue;
            const before = description.slice(0, match.index);
            const sentenceStart = Math.max(before.lastIndexOf('. '), before.lastIndexOf('! '), before.lastIndexOf('? '));
            let start = Math.max(sentenceStart < 0 ? 0 : sentenceStart + 2, match.index - 90);
            if (start > 0 && start !== sentenceStart + 2) {
                const wordStart = description.indexOf(' ', start);
                if (wordStart >= 0 && wordStart < match.index) start = wordStart + 1;
            }
            const after = description.slice(match.index + match[0].length);
            const stop = after.search(/[.!?](?:\s|$)/);
            let end = Math.min(description.length, match.index + match[0].length + (stop < 0 ? after.length : stop + 1), match.index + match[0].length + 180);
            if (end < description.length && !/[.!?]$/.test(description.slice(0, end))) {
                const wordEnd = description.lastIndexOf(' ', end);
                if (wordEnd > match.index + match[0].length) end = wordEnd;
            }
            return {
                key: rule.key,
                label: rule.label,
                title: rule.title,
                note: rule.note || '',
                evidence: description.slice(start, end).trim(),
                leadingTrim: start > 0 && start !== sentenceStart + 2,
                trailingTrim: end < description.length && !/[.!?]$/.test(description.slice(0, end))
            };
        }
        return null;
    }

    function selectOddFinds(properties, cache = null) {
        const counts = new Map();
        const finds = [];
        for (const property of properties) {
            const cached = cache?.get(property.id);
            const feature = cached && cached.description === property.description && cached.city === property.city
                ? cached.feature : classifyOddFind(property);
            if (cache && (!cached || cached.description !== property.description || cached.city !== property.city)) {
                cache.set(property.id, { description: property.description, city: property.city, feature });
            }
            if (!feature || (counts.get(feature.key) || 0) >= 3) continue;
            counts.set(feature.key, (counts.get(feature.key) || 0) + 1);
            finds.push({ property, feature });
        }
        return finds;
    }

    function rotateOddFindsForMonth(finds, { date = new Date(), limit = 12 } = {}) {
        const year = date.getFullYear();
        const month = date.getMonth();
        const monthKey = `${year}-${String(month + 1).padStart(2, '0')}`;
        const monthLabel = date.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
        if (!Array.isArray(finds) || finds.length === 0 || limit <= 0 || finds.length <= limit) {
            return { items: Array.isArray(finds) ? finds.slice() : [], total: Array.isArray(finds) ? finds.length : 0, rotated: false, monthLabel, monthKey };
        }
        const byKey = new Map();
        for (const item of finds) {
            const list = byKey.get(item.feature.key) || [];
            list.push(item);
            byKey.set(item.feature.key, list);
        }
        const sortedKeys = Array.from(byKey.keys()).sort();
        for (const key of sortedKeys) {
            byKey.get(key).sort((a, b) => String(a.property.id).localeCompare(String(b.property.id)));
        }
        const interleaved = [];
        let round = 0;
        while (interleaved.length < finds.length) {
            let added = false;
            for (const key of sortedKeys) {
                const list = byKey.get(key);
                if (round < list.length) {
                    interleaved.push(list[round]);
                    added = true;
                }
            }
            if (!added) break;
            round += 1;
        }
        const monthIndex = year * 12 + month;
        const offset = (monthIndex * limit) % interleaved.length;
        const selectedIds = new Set();
        for (let i = 0; i < limit; i++) {
            selectedIds.add(interleaved[(offset + i) % interleaved.length].property.id);
        }
        const items = finds.filter(item => selectedIds.has(item.property.id));
        return { items, total: finds.length, rotated: true, monthLabel, monthKey };
    }

    return {
        DEFAULT_SCORE_WEIGHTS,
        DEFAULT_MORTGAGE_ASSUMPTIONS,
        finiteNumberOrNull,
        hasListingMetric,
        quickselect,
        medianOf,
        listingPpsqftValue,
        listingMetric,
        listingHoa,
        listingPpsqft,
        escapeHtml,
        safeUrl,
        thumbUrl,
        sanitizeCsvText,
        priceBuckets,
        observationLabel,
        sanitizeMortgageAssumptions,
        calculateEstimatedMonthly,
        projectedY,
        validBoundary,
        insideBoundary,
        computeCityAndMarketMedians,
        computeMarketStats,
        formatMarketMedians,
        benchmarkLabel,
        calculateValueSignals,
        computeSmartScore,
        computeExecutiveDealEvaluation,
        classifyOddFind,
        selectOddFinds,
        rotateOddFindsForMonth
    };
});
