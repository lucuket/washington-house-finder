/**
 * Washington Home Search — Listing Photo Safety & Adjacent Preloader
 * Offline-compatible plain script (attaches window.WHS_MEDIA and exports for Node).
 */
(function (root) {
    'use strict';

    const domain = (typeof module !== 'undefined' && module.exports)
        ? require('./domain.js')
        : (root && root.WHS_DOMAIN) || {};
    const { safeUrl, thumbUrl } = domain;

    // Neutral inline placeholder for missing or broken listing photos.
    // Preserves zero-fabrication data integrity without displaying arbitrary stock homes.
    const PHOTO_PLACEHOLDER = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 250" fill="none">' +
        '<rect width="400" height="250" fill="#f1f5f9"/>' +
        '<path d="M160 145l40-32 40 32v40h-80z" stroke="#94a3b8" stroke-width="3" stroke-linejoin="round" fill="none"/>' +
        '<path d="M150 145l50-40 50 40" stroke="#94a3b8" stroke-width="3" stroke-linecap="round"/>' +
        '<circle cx="230" cy="115" r="8" fill="#94a3b8"/>' +
        '<text x="200" y="210" font-family="system-ui, -apple-system, sans-serif" font-size="12" font-weight="600" fill="#64748b" text-anchor="middle">No Photo Available</text>' +
        '</svg>'
    );

    function safePhotoSrc(url, width = 0, placeholder = PHOTO_PLACEHOLDER) {
        const candidate = width > 0 ? thumbUrl(url, width) : url;
        const clean = safeUrl(candidate);
        return clean !== '#' ? clean : placeholder;
    }

    function handleSafeImgError(event) {
        const imgEl = event.currentTarget;
        if (imgEl && !imgEl.dataset.fallback) {
            imgEl.dataset.fallback = '1';
            imgEl.src = PHOTO_PLACEHOLDER;
        }
    }

    function applySafeImgSrc(imgEl, url, width = 0) {
        if (!imgEl) return;
        const nextSrc = safePhotoSrc(url, width);
        if (imgEl.dataset.photoSrc === nextSrc && !imgEl.dataset.fallback) return;
        delete imgEl.dataset.fallback;
        imgEl.dataset.photoSrc = nextSrc;
        imgEl.onerror = handleSafeImgError;
        imgEl.src = nextSrc;
    }

    function createPhotoPreloader({
        limit = 24,
        ImageCtor = typeof Image === 'function' ? Image : null,
        placeholder = PHOTO_PLACEHOLDER,
        cache = new Map()
    } = {}) {
        function cachePreloadedPhoto(src, { priority = 'low', decode = true } = {}) {
            if (!src || src === placeholder || typeof ImageCtor !== 'function') return;
            if (cache.has(src)) {
                const existing = cache.get(src);
                cache.delete(src);
                cache.set(src, existing);
                return;
            }
            const img = new ImageCtor();
            img.decoding = 'async';
            if ('fetchPriority' in img) img.fetchPriority = priority;
            img.onerror = () => {
                if (cache.get(src) === img) cache.delete(src);
            };
            img.src = src;
            if (decode && typeof img.decode === 'function') img.decode().catch(() => {});
            cache.set(src, img);
            while (cache.size > limit) {
                const oldestKey = cache.keys().next().value;
                cache.delete(oldestKey);
            }
        }

        function preloadAdjacentPhoto(photos, currentIndex, width = 0) {
            if (!Array.isArray(photos) || photos.length <= 1 || typeof ImageCtor !== 'function') return;
            const plan = photos.length === 2
                ? [[1, 'auto', true]]
                : photos.length === 3
                    ? [[1, 'auto', true], [-1, 'low', true]]
                    : [[1, 'auto', true], [-1, 'low', true], [2, 'low', false]];
            for (const [offset, priority, decode] of plan) {
                const targetIdx = (currentIndex + offset + photos.length) % photos.length;
                const rawUrl = photos[targetIdx];
                if (rawUrl) cachePreloadedPhoto(safePhotoSrc(rawUrl, width, placeholder), { priority, decode });
            }
        }

        return {
            cache,
            cachePreloadedPhoto,
            preloadAdjacentPhoto
        };
    }

    const api = {
        PHOTO_PLACEHOLDER,
        safePhotoSrc,
        handleSafeImgError,
        applySafeImgSrc,
        createPhotoPreloader
    };

    if (root && typeof root === 'object') root.WHS_MEDIA = api;
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
