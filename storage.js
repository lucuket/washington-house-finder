/**
 * Washington Home Search — Storage, Payload Codec & Sync Queue
 * Offline-compatible plain script (attaches window.WHS_STORAGE and exports for Node).
 */
(function (root) {
    'use strict';

    // Use AbortController instead of requiring the newer AbortSignal.timeout.
    // Keep the deadline active through body decoding, and release every timer.
    async function fetchJson(url, timeout = 10000, deps = {}) {
        const AbortCtrl = deps.AbortController || (typeof AbortController === 'function' ? AbortController : null);
        const fetchImpl = deps.fetch || (typeof fetch === 'function' ? fetch : null);
        const setTimeoutImpl = deps.setTimeout || setTimeout;
        const clearTimeoutImpl = deps.clearTimeout || clearTimeout;
        if (!fetchImpl) throw new Error('fetch is unavailable');
        const controller = AbortCtrl ? new AbortCtrl() : null;
        const timer = controller ? setTimeoutImpl(() => controller.abort(), timeout) : null;
        try {
            const response = await fetchImpl(url, controller ? { signal: controller.signal } : undefined);
            if (!response.ok) throw new Error(`Request failed (${response.status})`);
            return await response.json();
        } finally {
            if (timer !== null) clearTimeoutImpl(timer);
        }
    }

    function listenMedia(media, listener) {
        if (typeof media.addEventListener === 'function') media.addEventListener('change', listener);
        else if (typeof media.addListener === 'function') media.addListener(listener);
    }

    function decodeListingPayload(payload) {
        const packed = payload?.format === 'whs-photos-v1';
        const records = packed ? payload.listings : payload;
        if (!Array.isArray(records)) throw new Error('Invalid listing payload');
        return records.map(record => {
            if (!record || typeof record !== 'object' || typeof record.id !== 'string') {
                throw new Error('Invalid listing record');
            }
            const property = { ...record, photos: Array.isArray(record.photos) ? record.photos : [] };
            const photos = property.photos;
            if (packed && photos.length === 3 && Array.isArray(photos[2])) {
                const [prefix, suffix, parts] = photos;
                if (typeof prefix !== 'string' || typeof suffix !== 'string' || !parts.every(part => typeof part === 'string')) {
                    throw new Error('Invalid packed gallery');
                }
                // Expand a gallery only when a card/drawer actually uses it.
                // Off-screen homes retain short URL parts until then.
                Object.defineProperty(property, 'photos', {
                    enumerable: true,
                    configurable: true,
                    get() {
                        const urls = parts.map(part => prefix + part + suffix);
                        Object.defineProperty(property, 'photos', {
                            value: urls,
                            enumerable: true,
                            configurable: true,
                            writable: true
                        });
                        return urls;
                    }
                });
            }
            return property;
        });
    }

    function createResearchStore({
        storage = undefined,
        userDataKey = 'wa_home_search_userdata_v1',
        pendingSyncKey = 'wa_home_search_pending_sync_v1',
        onStorageError = null
    } = {}) {
        let userDataCache = null;
        let storageWarningShown = false;

        function resolveStorage() {
            if (storage !== undefined) return storage;
            try {
                return typeof localStorage !== 'undefined' ? localStorage : null;
            } catch (_) {
                return null;
            }
        }

        function getUserDataRegistry() {
            if (userDataCache) return userDataCache;
            try {
                const store = resolveStorage();
                const raw = store ? store.getItem(userDataKey) : null;
                const parsed = raw ? JSON.parse(raw) : {};
                userDataCache = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
            } catch (_) {
                userDataCache = {};
            }
            return userDataCache;
        }

        function persistUserData(propId, updates) {
            const data = getUserDataRegistry();
            data[propId] = { ...data[propId], ...updates };
            try {
                const store = resolveStorage();
                if (!store) throw new Error('Storage unavailable');
                store.setItem(userDataKey, JSON.stringify(data));
                return true;
            } catch (err) {
                if (!storageWarningShown) {
                    storageWarningShown = true;
                    if (typeof onStorageError === 'function') onStorageError(err);
                }
                return false;
            }
        }

        function getPendingSyncRegistry() {
            try {
                const store = resolveStorage();
                const raw = store ? store.getItem(pendingSyncKey) : null;
                const parsed = raw ? JSON.parse(raw) : {};
                return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
            } catch (_) {
                return {};
            }
        }

        function setPendingSyncRegistry(registry) {
            try {
                const store = resolveStorage();
                if (!store) return;
                if (Object.keys(registry).length === 0) store.removeItem(pendingSyncKey);
                else store.setItem(pendingSyncKey, JSON.stringify(registry));
            } catch (_) {}
        }

        function recordPendingSync(propId, updates) {
            const pending = getPendingSyncRegistry();
            pending[propId] = { ...pending[propId], ...updates };
            setPendingSyncRegistry(pending);
        }

        function clearPendingSync(propId, syncedUpdates) {
            const pending = getPendingSyncRegistry();
            const entry = pending[propId];
            if (!entry) return;
            for (const [key, value] of Object.entries(syncedUpdates)) {
                if (entry[key] === value) delete entry[key];
            }
            if (Object.keys(entry).length === 0) delete pending[propId];
            setPendingSyncRegistry(pending);
        }

        function resetCache() {
            userDataCache = null;
        }

        return {
            getUserDataRegistry,
            persistUserData,
            getPendingSyncRegistry,
            setPendingSyncRegistry,
            recordPendingSync,
            clearPendingSync,
            resetCache
        };
    }

    function createServerSaveQueue({
        isEnabled = () => true,
        fetchImpl = null,
        AbortSignalCtor = undefined,
        AbortControllerCtor = undefined,
        setTimeoutImpl = setTimeout,
        clearTimeoutImpl = clearTimeout,
        timeoutMs = 10000,
        onRecordPending = null,
        onClearPending = null,
        onFailure = null,
        queues = new Map()
    } = {}) {
        function queueUserUpdate(propId, updates) {
            if (!isEnabled()) return Promise.resolve(false);
            if (typeof onRecordPending === 'function') onRecordPending(propId, updates);
            // Keep writes for each home in order, including rapid rating/favorite changes.
            const pending = (queues.get(propId) || Promise.resolve()).then(async () => {
                const activeFetch = fetchImpl || (typeof fetch === 'function' ? fetch : null);
                const ActiveAbortSignal = AbortSignalCtor !== undefined
                    ? AbortSignalCtor
                    : (typeof AbortSignal !== 'undefined' ? AbortSignal : undefined);
                const ActiveAbortController = AbortControllerCtor !== undefined
                    ? AbortControllerCtor
                    : (typeof AbortController === 'function' ? AbortController : undefined);
                let timer;
                let signal;
                if (ActiveAbortSignal && typeof ActiveAbortSignal.timeout === 'function') {
                    signal = ActiveAbortSignal.timeout(timeoutMs);
                } else if (typeof ActiveAbortController === 'function') {
                    const controller = new ActiveAbortController();
                    timer = setTimeoutImpl(() => controller.abort(), timeoutMs);
                    signal = controller.signal;
                }
                try {
                    const response = await activeFetch(`/api/properties/${encodeURIComponent(propId)}/note`, {
                        method: 'PATCH',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify(updates),
                        signal
                    });
                    if (!response.ok) throw new Error(`Save failed (${response.status})`);
                    if (typeof onClearPending === 'function') onClearPending(propId, updates);
                    return true;
                } catch (err) {
                    if (typeof onFailure === 'function') onFailure(err, propId, updates);
                    return false;
                } finally {
                    if (timer !== undefined) clearTimeoutImpl(timer);
                }
            });
            queues.set(propId, pending);
            pending.finally(() => {
                if (queues.get(propId) === pending) queues.delete(propId);
            });
            return pending;
        }

        return { queueUserUpdate, queues };
    }

    function validateBackup(data, { validStage, validInternet, normalizeFilterState }) {
        const record = value => value && typeof value === 'object' && !Array.isArray(value);
        if (data?.format !== 'whs-research-v1' || !record(data.homes) || !Array.isArray(data.searches)) throw Error();
        const fields = {
            favorite: v => typeof v === 'boolean',
            stage: validStage,
            internet: validInternet,
            hidden: v => typeof v === 'boolean',
            rating: v => Number.isInteger(v) && v >= 0 && v <= 5,
            user_notes: v => typeof v === 'string'
        };
        for (const [id, values] of Object.entries(data.homes)) {
            if (!/^prop_[a-zA-Z0-9_-]+$/.test(id) || !record(values)) throw Error();
            for (const [key, value] of Object.entries(values)) {
                if (!Object.prototype.hasOwnProperty.call(fields, key) || !fields[key](value)) throw Error();
            }
        }
        const searches = data.searches.map(item => {
            if (typeof item?.name !== 'string' || !item.name.trim() || item.name.length > 80 || !record(item.state)) throw Error();
            return { name: item.name, state: normalizeFilterState(item.state) };
        });
        return { homes: data.homes, searches };
    }

    function buildResearchBackupPayload({
        userDataRegistry,
        allProperties = [],
        serverBacked = false,
        searches = [],
        validators
    }) {
        const homes = {};
        for (const [id, values] of Object.entries(userDataRegistry || {})) {
            if (values && typeof values === 'object' && !Array.isArray(values)) {
                homes[id] = { ...values };
            }
        }
        if (serverBacked) {
            for (const p of allProperties) {
                const hasServerResearch = p.favorite === true || (p.rating || 0) > 0 || Boolean(p.user_notes);
                if (hasServerResearch || homes[p.id]) {
                    homes[p.id] = {
                        ...homes[p.id],
                        favorite: !!p.favorite,
                        rating: p.rating || 0,
                        user_notes: p.user_notes || ''
                    };
                }
            }
        }
        const data = { format: 'whs-research-v1', homes, searches };
        validateBackup(data, validators);
        return data;
    }

    function mergeRestoredHomes(existingRegistry, incomingHomes, serverBacked) {
        const browserOnlyFields = ['stage', 'hidden', 'internet'];
        const merged = { ...existingRegistry };
        for (const [id, values] of Object.entries(incomingHomes)) {
            if (!serverBacked) {
                merged[id] = { ...merged[id], ...values };
                continue;
            }
            const localPatch = {};
            for (const key of browserOnlyFields) {
                if (Object.prototype.hasOwnProperty.call(values, key)) localPatch[key] = values[key];
            }
            if (Object.keys(localPatch).length) merged[id] = { ...merged[id], ...localPatch };
        }
        return merged;
    }

    const api = {
        fetchJson,
        listenMedia,
        decodeListingPayload,
        createResearchStore,
        createServerSaveQueue,
        validateBackup,
        buildResearchBackupPayload,
        mergeRestoredHomes
    };

    if (root && typeof root === 'object') root.WHS_STORAGE = api;
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
