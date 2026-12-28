'use strict';
/**
 * Chat already checks equip-able voice IDs across Chat, Live and Inventory and its AI
 * snapshot in test/tts-catalog-sync.test.js. Run the reciprocal check here so an AI-only
 * edit cannot remove or remap a voice that Chat sends to AI. No provider or HTTP calls.
 *
 * The fixture is distilled from the source commits/blob IDs recorded in it; refresh it
 * from Chat's VOICE_CATALOG, Live's voice COSMETICS and Inventory's live.voice definitions
 * when those catalogs change. Chat's espeak-ng and browser voices are local, not AI IDs.
 */
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { VOICES } = require('../server/providers/speech');
const catalogs = require('./fixtures/equipped-voice-catalogs.json');

function voiceMapping(v) {
    if (v.provider === 'google-tts') {
        return {
            provider: v.provider, voice: v.voice, locale: v.locale,
            ...(v.pitch != null ? { pitch: v.pitch } : {}),
            ...(v.speakingRate != null ? { speakingRate: v.speakingRate } : {}),
        };
    }
    if (v.provider === 'polly') return { provider: v.provider, voiceId: v.voiceId, engine: v.engine, locale: v.locale };
    return { provider: v.provider };
}

function checkCatalogs(snapshot, voices) {
    const chatIds = Object.keys(snapshot.chat.voices).sort();
    assert.ok(chatIds.length > 0, 'Chat must list equip-able voices');
    for (const name of ['live', 'inventory']) {
        const ids = snapshot[name].ids;
        assert.deepEqual([...ids].sort(), chatIds, `${name} equip-able voice IDs disagree with Chat`);
    }
    let cloud = 0;
    for (const [id, expected] of Object.entries(snapshot.chat.voices)) {
        if (Object.hasOwn(expected, 'localEngine')) {
            assert.ok(['espeak-ng', 'browser'].includes(expected.localEngine), `${id}: unrecognized local engine`);
            continue;
        }
        assert.ok(['google-tts', 'polly'].includes(expected.provider), `${id}: unrecognized Chat cloud provider`);
        cloud++;
        assert.ok(Object.hasOwn(voices, id), `${id}: equipped Chat cloud voice missing from AI`);
        assert.equal(voices[id].id, id, `${id}: AI's voice identity disagrees with Chat`);
        assert.deepEqual(voiceMapping(voices[id]), expected, `${id}: AI maps equipped Chat voice to a different voice`);
    }
    assert.ok(cloud > 0, 'Chat must list cloud voices');
}

test('every equipped Chat voice agrees with Live and Inventory, and AI speaks every cloud ID as named', () => {
    checkCatalogs(catalogs, VOICES);
});

test('the catalog check rejects a lost or renamed equip-able ID in either sibling', () => {
    for (const name of ['live', 'inventory']) {
        const changed = structuredClone(catalogs);
        changed[name].ids[0] = 'not-an-equipped-voice';
        assert.throws(() => checkCatalogs(changed, VOICES), new RegExp(name + ' equip-able voice IDs disagree with Chat'));
    }
});

test('the catalog check rejects missing and remapped AI cloud voices for either provider', () => {
    for (const provider of ['google-tts', 'polly']) {
        const id = Object.keys(catalogs.chat.voices).find((key) => catalogs.chat.voices[key].provider === provider);
        const missing = { ...VOICES };
        delete missing[id];
        assert.throws(() => checkCatalogs(catalogs, missing), new RegExp(id + ': equipped Chat cloud voice missing'));
        // Same catalog key and same number of voices, but a different provider voice.
        const other = Object.keys(catalogs.chat.voices).find((key) => key !== id && catalogs.chat.voices[key].provider === provider);
        const remapped = { ...VOICES, [id]: { ...VOICES[other], id } };
        assert.throws(() => checkCatalogs(catalogs, remapped), new RegExp(id + ': AI maps equipped Chat voice to a different voice'));
    }
});

test('the catalog check also catches a changed pitch or rate, not just a changed provider name', () => {
    const id = Object.keys(catalogs.chat.voices).find((key) => catalogs.chat.voices[key].pitch != null);
    const original = VOICES[id];
    for (const field of ['pitch', 'speakingRate']) {
        const remapped = { ...VOICES, [id]: { ...original, [field]: original[field] + 0.1 } };
        assert.throws(() => checkCatalogs(catalogs, remapped), new RegExp(id + ': AI maps equipped Chat voice to a different voice'));
    }
});

test('Chat-only voices remain local and an unknown engine cannot silently bypass the AI check', () => {
    const id = Object.keys(catalogs.chat.voices).find((key) => catalogs.chat.voices[key].localEngine);
    const changed = structuredClone(catalogs);
    changed.chat.voices[id].localEngine = 'unknown';
    assert.throws(() => checkCatalogs(changed, VOICES), new RegExp(id + ': unrecognized local engine'));
    // AI may offer its own extra IDs; those are not equip-able Chat voices.
    checkCatalogs(catalogs, { ...VOICES, extra_ai_voice: { id: 'extra_ai_voice' } });
});
