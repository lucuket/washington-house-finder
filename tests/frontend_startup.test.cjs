const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { decodeListingPayload, fetchJson, listenMedia } = require('../storage.js');

test('compact startup expands galleries on first use and retains every source field/photo', () => {
    const packed = JSON.parse(readFileSync(join(__dirname, '..', 'properties.compact.json'), 'utf8'));
    const source = JSON.parse(readFileSync(join(__dirname, '..', 'properties.json'), 'utf8'));
    const decoded = decodeListingPayload(packed);
    const i = packed.listings.findIndex(p => Array.isArray(p.photos[2]));
    assert.equal(typeof Object.getOwnPropertyDescriptor(decoded[i], 'photos').get, 'function');
    const photos = decoded[i].photos;
    assert.equal(decoded[i].photos, photos, 'gallery expansion is memoized');
    assert.equal(Object.getOwnPropertyDescriptor(decoded[i], 'photos').get, undefined);
    assert.deepEqual(decoded, source);
    decoded[0].favorite = !source[0].favorite;
    assert.equal(packed.listings[0].favorite, source[0].favorite, 'research never mutates the source');
    assert.deepEqual(decodeListingPayload(source), source);
});

test('malformed compact data is rejected so the loader can try the legacy source', () => {
    for (const input of [null, {}, { format: 'future', listings: [] }, [null],
        { format: 'whs-photos-v1', listings: [{ id: 'a', photos: [null, 'suffix', ['part']] }] }]) {
        assert.throws(() => decodeListingPayload(input));
    }
});

test('JSON deadlines work without AbortSignal.timeout and clear timers after decoding/failure', async () => {
    for (const mode of ['ok', 'http-error', 'body-error', 'timeout']) {
        let deadline, cleared = 0, signal;
        const deps = {
            AbortController,
            setTimeout(fn) { deadline = fn; return 7; },
            clearTimeout(id) { assert.equal(id, 7); cleared++; },
            fetch: async (_, options) => {
                signal = options.signal;
                return {
                    ok: mode !== 'http-error',
                    status: 503,
                    json: async () => {
                        assert.equal(cleared, 0, 'deadline covers JSON body consumption');
                        if (mode === 'timeout') { deadline(); throw new Error('aborted'); }
                        if (mode === 'body-error') throw new Error('invalid JSON');
                        return { loaded: true };
                    }
                };
            }
        };
        if (mode === 'ok') assert.equal((await fetchJson('data', 10000, deps)).loaded, true);
        else await assert.rejects(fetchJson('data', 10000, deps));
        assert.equal(cleared, 1);
        assert.equal(signal.aborted, mode === 'timeout');
    }
});

test('responsive listeners support modern and older Safari MediaQueryList APIs', () => {
    let modern = 0, legacy = 0;
    const listener = () => {};
    listenMedia({ addEventListener(type, fn) { assert.equal(type, 'change'); assert.equal(fn, listener); modern++; } }, listener);
    listenMedia({ addListener(fn) { assert.equal(fn, listener); legacy++; } }, listener);
    assert.equal(modern, 1); assert.equal(legacy, 1);
});
