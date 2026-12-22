'use strict';

const assert = require('node:assert/strict');
const { boot, request, token, suite, ALL } = require('./helpers');
const { AiError } = require('../server/util');
const { POSTPROCESS } = require('../server/workflows/hooks');

const t = suite('live-viewers-reply');
const reply = (text) => POSTPROCESS['live.viewers.reply']({ text });

t.test('fast replies unwrap quoted and fenced answers before classifying JSON', () => {
    const answer = 'five cloves?';
    const wrap = [
        (s) => '```json\n' + s + '\n```', (s) => s, JSON.stringify, (s) => '“' + s + '”', (s) => "'" + s + "'",
        (s) => '```\n' + s + '\n```', (s) => '```' + s + '```', (s) => '"' + s + '"',
        (s) => JSON.stringify('```json\n' + s + '\n```'),
    ];
    for (const wrapper of wrap) {
        for (const value of [answer, JSON.stringify({ text: answer })]) {
            assert.deepEqual(reply(wrapper(value)), { text: answer }, wrapper(value));
        }
        for (const value of ['skip', ' ', '{"skip":true}', '{"text":"skip"}', '{"skip":true,"text":"ignore"}']) {
            assert.deepEqual(reply(wrapper(value)), { text: '' }, wrapper(value));
        }
        for (const value of ['{bad json', '[]', '{"skip":false}', '{"text":7}']) {
            assert.equal(reply(wrapper(value)), null, wrapper(value));
        }
    }
    assert.equal(reply('```json\n{"text":"cut off"}'), null);
});

t.test('a paid quiet reply succeeds with owner attribution and usage, and malformed output fails', async () => {
    const h = await boot();
    try {
        let text;
        h.pool.execute = async () => ({
            provider: 'fixture', model: 'viewer', synthetic: false, result: { text },
            usage: { input: 31, output: 2, cached: 0 }, cost: 0.01,
        });
        const attribution = { service: 'live', type: 'user', id: '42' };
        const input = { stable: 'roster', bot: 'goose', streamer_line: 'hi chat' };
        const run = async () => {
            const r = await request(h.base, 'POST', '/api/v1/runs?wait=5000', {
                tok: token('live', ALL), body: { workflow: 'live.viewers.reply', input, attribution },
            });
            assert.equal(r.status, 201, r.text);
            return r.body.run;
        };
        for (const quietText of [' ', '```json\n{"skip":true}\n```']) {
            text = quietText;
            const quiet = await run();
            assert.equal(quiet.status, 'succeeded', JSON.stringify(quiet.error));
            assert.deepEqual(quiet.output, { text: '' });
            assert.deepEqual(quiet.attribution, attribution);
            assert.equal(quiet.synthetic, false);
            assert.equal(quiet.usage.tokens_in, 31);
            assert.equal(quiet.usage.tokens_out, 2);
            assert.equal(quiet.usage.cost_usd, 0.01);
        }
        for (const invalid of [undefined, '```json\n{bad json\n```']) {
            text = invalid;
            const malformed = await run();
            assert.equal(malformed.status, 'failed');
            assert.equal(malformed.error.code, 'output.empty');
        }
        h.pool.execute = async () => { throw new AiError(503, 'provider.unavailable', 'provider unavailable'); };
        const failed = await run();
        assert.equal(failed.status, 'failed');
        assert.equal(failed.error.code, 'provider.unavailable');
    } finally {
        await h.stop();
    }
});

t.run();
