'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { buildBody, createOpenAiProvider } = require('../server/providers/openai');
const { buildBody: anthropicBody } = require('../server/providers/anthropic');
const { templates } = require('../server/workflows/live');
const { PREPARE } = require('../server/workflows/hooks');
const { render } = require('../server/templates');

const gateway = 'https://openrouter.ai/api/v1';

function request(kind, variant) {
    const key = `live.rundown.${kind}`;
    const template = templates.find((item) => item.key === key);
    const text = `Fixture ${variant} describes tools that made the repair easier.`;
    const input = kind === 'segment'
        ? { streamer: 'Creator', title: 'Repairs', lines: [{ t: variant, text }] }
        : { topic: 'Repairs', takes: [{ streamer: 'Creator', what: text }] };
    const { vars } = PREPARE[key](input);
    return {
        model: 'anthropic/claude-sonnet-5.5', baseUrl: gateway, timeoutMs: 1000, maxTokens: 700,
        system: [{ text: render(template.system_prompt, vars), cache: true }, { text: `Preference ${variant}` }],
        messages: [{ role: 'user', content: render(template.user_prompt, vars) }],
        json: { name: template.metadata.json_name, schema: template.output_schema },
        cacheKey: `${key}:1`,
    };
}

for (const kind of ['segment', 'topic']) {
    test(`${kind}: only the identical prefix has a cache marker; wire text is unchanged`, () => {
        for (const mode of ['schema', 'object', null]) {
            const first = buildBody(request(kind, 1), mode);
            const second = buildBody(request(kind, 2), mode);
            const [system, user] = second.messages;
            assert.deepEqual(system.content[0], first.messages[0].content[0]);
            assert.deepEqual(system.content[0].cache_control, { type: 'ephemeral' });
            assert.match(system.content[1].text, /Preference 2/);
            assert.equal(system.content[1].cache_control, undefined);
            assert.notEqual(user.content, first.messages[1].content);
            assert.match(user.content, /Fixture 2/);
            const normal = buildBody({ ...request(kind, 2), cacheKey: undefined }, mode);
            assert.equal(system.content.map((part) => part.text).join(''), normal.messages[0].content);
            assert.deepEqual(user, normal.messages[1]);
            assert.deepEqual(second.response_format, normal.response_format);
        }
    });
}

test('no new markers with economy off, on other origins or models, or on other workflows', () => {
    const req = request('segment', 1);
    const off = { ...req, cacheKey: undefined, system: req.system.map((part) => ({ ...part, cache: false })) };
    for (const variation of [off, { ...req, model: 'openai/gpt-6-luna' },
        { ...req, cacheKey: 'live.rundown.episode:1' }, { ...req, baseUrl: 'https://openrouter.ai.example.test/api/v1' },
        { ...req, baseUrl: 'https://example.test/openrouter.ai' }, { ...req, baseUrl: 'http://openrouter.ai/api/v1' },
        { ...req, system: [{ text: 'Dynamic' }, ...req.system] }]) {
        assert.equal(typeof buildBody(variation, 'schema').messages[0].content, 'string');
    }
    assert.deepEqual(anthropicBody({ ...req, model: 'claude-sonnet-5-5' }).system[0].cache_control, { type: 'ephemeral' });
});

test('fixture upstream reports a cold write and warm provider read on different Rundown inputs', async () => {
    const seen = new Map();
    const provider = createOpenAiProvider({ key: 'fixture', base_url: gateway }, {
        async fetchImpl(url, init) {
            assert.equal(String(url), `${gateway}/chat/completions`);
            const body = JSON.parse(init.body);
            const [system, user] = body.messages;
            assert.deepEqual(system.content[0].cache_control, { type: 'ephemeral' });
            const prefix = system.content[0].text;
            const warm = seen.has(prefix);
            if (warm) assert.notEqual(user.content, seen.get(prefix), 'do not satisfy the second call with an identical answer cache');
            seen.set(prefix, user.content);
            return new Response(JSON.stringify({
                choices: [{ message: { content: '{}' }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 850, completion_tokens: 10, prompt_tokens_details: {
                    cached_tokens: warm ? 600 : 0, cache_write_tokens: warm ? 0 : 600,
                } },
            }), { headers: { 'Content-Type': 'application/json' } });
        },
    });
    for (const kind of ['segment', 'topic']) {
        const cold = await provider.chat(request(kind, 1));
        const warm = await provider.chat(request(kind, 2));
        assert.equal(cold.usage.input, 850);
        assert.equal(cold.usage.cached, 0);
        assert.equal(cold.usage.cache_write, 600);
        assert.equal(cold.usage.cache_write_ttl, '5m');
        assert.equal(warm.usage.cached, 600);
        assert.equal(warm.usage.cache_write, 0);
    }
    assert.equal(seen.size, 2);
});
