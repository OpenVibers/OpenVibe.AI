'use strict';
// Every seeded workflow: schemas compile, a realistic input validates and runs end to end on the
// stub provider, the output matches the versioned output schema, product workflows store their
// sources as citations, and bad input is refused with the schema errors.

const assert = require('assert');
const nodeHttp = require('http');
const { boot, request, token, suite, ALL } = require('./helpers');
const schemas = require('../server/schemas');
const { KIND_TO_WORKFLOW } = require('../server/workflows/live');
require('../server/api/runs'); // the run route this test posts to (and its citations beside the run)

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const SRC = (n) => Array.from({ length: n }, (_, i) => ({ source_type: 'news.article', source_id: `a${i}`, title: `Source ${i}`, url: `https://example.org/${i}`, content: `Fact number ${i} happened on day ${i}.`, published_at: '2026-09-20' }));
const PASS = { role: 'chat', kind: 'chat_global', system: [{ text: 'You summarize chat.', cache: true }], user: 'Summarize: hi all', max_tokens: 80 };

const EXAMPLES = {
    'blog.changelog.tag': { entries: [
        { id: '1', service: 'live', subject: 'Recent changes card: show the newest devblog with its art (#714)' },
        { id: '2', service: 'chat', subject: 'Fix scroll jump when a message arrives while reading history (#361)' },
    ] },
    'content.devblog': require('./fixtures/devblog').input,
    'meme.caption': { format: 'Two choices', topic: 'choosing whether to fix the bug before lunch' },
    'ai.messages': { max_tokens: 64, messages: [{ role: 'user', content: 'Say hello' }] },
    'live.translate': { text: 'こんにちは、みなさん', from: 'ja', to: 'en', context: 'chat' },
    'live.paste.describe_image': { title: 'my screenshot', image: { data_url: PNG } },
    'live.paste.summarize_text': { title: 'notes', content: 'A list of things to buy: eggs, milk.' },
    'live.stream.describe_frame': { image: { data_url: PNG } },
    'network.avatar_tune': { image: { data_url: PNG } },
    'live.stream.summarize': { observations: ['Streamer opens a code editor', 'Streamer fixes a bug'], speech: [{ start_sec: 12, text: 'ok so this function is broken' }], sounds: [{ start_sec: 30, label: 'Laughter', confidence: 0.8 }] },
    'live.streamer.overview': { streamer: { username: 'ann', display_name: 'Ann', bio: 'I code', category: 'desktop', category_inferred: true }, memories: ['coding in rust'], vods: [{ title: 'Rust night', category: 'desktop' }], pastes: [{ title: 'snippet', summary: 'a rust snippet' }] },
    'live.media.overview': { frames: ['a desk', 'a keyboard'], transcript: 'hello chat' },
    'live.stream.recap': { facts: { streamer: 'Ann', title: 'Rust night', duration: '2h 1m', viewers: { peak: 4, avg: 2 } } },
    'live.media.transcribe': { media_url: '__MEDIA__/v/1', language: 'en' },
    'media.analyze': { media_url: '__MEDIA__/fixture.mp4', language: 'en' },
    'network.site_copy': { sites: [{ id: 'live', name: 'OpenVibe.Live', what: 'live streaming' }], links: [{ id: 'tools', name: 'Tools', about: 'online tools' }] },
    'network.guest_answer': { question: 'How do I go live from my browser?', context: 'The Go live page', site: 'live' },
    'network.term_discovery': { site: 'blog', url: 'https://openvibe.blog/p/nat', revision: 'rev-1', title: 'NAT traversal', text: 'Tailscale Funnel and WebRTC help with NAT traversal.' },
    'ai.chat': { messages: [{ role: 'user', content: 'hello' }] },
    'ai.complete': { messages: [{ role: 'user', content: 'hello' }], tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: { q: { type: 'string' } } } } }] },
    'ai.generate': { prompt: 'Write a haiku about SQLite.' },
    'ai.summarize': { text: 'SQLite is an embedded database engine. It is small and fast.', max_words: 20 },
    'ai.classify': { text: 'I love this!', labels: ['positive', 'negative', 'neutral'] },
    'ai.extract': { text: 'Order 42 ships to Berlin.', schema: { type: 'object', additionalProperties: false, required: ['order', 'city'], properties: { order: { type: 'string' }, city: { type: 'string' } } } },
    'ai.enrich': { record: { name: 'Widget' }, instructions: 'normalise the name' },
    'ai.embed': { input: ['one', 'two'] },
    'ai.speak': { voice: 'gc_neural_chad', text: 'The build finally compiles.' },
    'ai.image': { prompt: 'A goose eating croutons, watercolour.', size: '1024x1024', n: 1 },
    'image.picture': { mode: 'find', query: 'SQLite', media_app: 'ai' },
    'wiki.generate_space': { topic: 'SQLite', max_pages: 6, sources: SRC(2) },
    'content.wiki': { title: 'SQLite', topic: 'SQLite', space: 'SQLite', query: 'SQLite', instruction: 'Write the article from its sources.', outline: ['History'], pages: ['SQLite'], sources: SRC(2) },
    'wiki.generate_page': { title: 'WAL mode', topic: 'SQLite', pages: ['SQLite', 'WAL mode', 'Journal'], images: [{ title: 'WAL diagram', description: 'How WAL writes' }], sources: SRC(3) },
    'research.gather': { query: 'SQLite', max_images: 4 },
    'design.deep_dive': { question: 'a phone-first robot control panel', depth: 'quick' },
    'research.deep_dive': { question: 'Are heat pumps worth it in a cold climate?', depth: 'quick', kind: 'research' },
    'video.analyze': { url: '__MEDIA__/fixture.mp4', depth: 'quick' },
    'blog.draft_post': { topic: 'Why we self-host', sources: SRC(1) },
    'blog.write_digest': { desk: 'News digest', about: 'Government and space agency announcements', period: '14 October 2026', sources: SRC(3) },
    'blog.write_satire': { topic: 'Is it safe to let your air fryer vote?', angle: 'a consumer safety explainer' },
    'news.summarize_story': { topic: 'Example', sources: SRC(3) },
    'news.compare_perspectives': { topic: 'Example', sources: SRC(2) },
    'news.review_brief': { topic: 'Example', headline: 'Example', paragraphs: [{ text: 'Source 0 reports an example.', citations: [0] }], sources: SRC(2) },
    'publishing.review_cited': { site: 'OpenVibe.Wiki', kind: 'wiki page', title: 'Example', paragraphs: [{ text: 'Source 0 reports an example.', citations: [0] }], sources: SRC(2) },
    'reviews.summarize_entity': { entity: { name: 'Widget', type: 'product' }, sources: SRC(2) },
    'deals.enrich_deal': { offer: { title: 'Widget 50% off', merchant: 'Shop' }, sources: SRC(1) },
    'coupons.extract_coupon': { merchant: { name: 'Shop', domain: 'shop.example' }, sources: SRC(1) },
    'trade.summarize_market_context': { instrument: { symbol: 'XYZ', name: 'XYZ Corp' }, stale_after_hours: 24, sources: SRC(2) },
    'trade.summarize_person': { person: { name: 'Jane Roe', role: 'Chief Executive Officer of XYZ Corp', kind: 'insider' }, sources: SRC(2) },
    'codes.generate_docs': { project: 'demo', sources: [{ source_type: 'code.file', title: 'index.js', content: 'module.exports = 1;' }] },
    'games.generate_lore': { world: 'Hobo Quest', prompt: 'The origin of the tin-can knights', sources: SRC(1) },
    'moderation.classify': { text: 'you absolute potato, gg', context: 'arena chat' },
    'ai.describe': { object_id: 'obj_example', lang: 'en', texts: ['A door opens onto a bright room.'] },
    'ai.translate': { object_id: 'obj_example', lang: 'es', texts: ['Hello world.'] },
    'ai.moderate': { text: 'you absolute potato, gg', context: 'arena chat' },
    'ai.transcribe': { audio: { data_url: 'data:audio/ogg;base64,T2dnUw==', mime: 'audio/ogg' }, language: 'en' },
    'rent.screen_listing': { listing: { title: 'Bright room near the river', kind: 'room', price: 650, currency: 'EUR', period: 'month', city: 'Porto', country: 'PT', description: 'I am abroad for work; send the deposit by wire and I will mail the keys.' } },
    'food.suggest_recipes': { pantry: ['rice', 'onions', 'canned tomatoes'], people: 2, sources: [{ source_type: 'food.food', source_id: 'lentils', title: 'Lentils, dried', content: '{"id":"lentils","unit":"kg"}' }] },
    'chat.vibe.listen': { audio: { data_url: 'data:audio/ogg;base64,T2dnUw==', mime: 'audio/ogg' }, language: 'en' },
    'chat.member.reply': { ai_name: 'Pantry', persona: 'A cheerful cook who keeps it cheap.', room: 'Kim and Lee\'s kitchen', memory: 'Lee is vegetarian.', context: 'Pantry: rice, onions, canned tomatoes, lentils.', context_source: 'OpenVibe.Food household', transcript: 'kim: home late tonight\nlee: same', asked_by: 'kim', message: '@Pantry what can we cook in 20 minutes?' },
    'food.read_pantry_photo': { image: { data_url: PNG }, kind: 'receipt', foods: ['Large Eggs (1 dozen)', 'Whole Milk (1 gallon)'] },
    'pics.describe_image': { image: { data_url: PNG }, title: 'The coast' },
    'ai.cover_brief': { image: { data_url: PNG }, title: 'Game night on Space', text: 'We made a sign-up sheet for game night.', count: 1 },
    'pics.orientation': { image: { data_url: PNG } },
    'chat.member.turn': { messages: [{ role: 'system', content: 'You are Pantry.' }, { role: 'user', content: 'kim: @Pantry roll a die' }], tools: [{ type: 'function', function: { name: 'roll_dice', parameters: { type: 'object', properties: { sides: { type: 'integer' } } } } }] },
    'chat.persona.image': { prompt: 'A small square avatar for a chat called Keyboard Scout about mechanical keyboards: one bold keyboard, flat vector, no text.', size: '256x256', n: 1 },
    'tools.describe': { tool: 'img.convert', sources: [{ source_type: 'tools.tool', title: 'img.convert descriptor', content: '{"id":"img.convert","inputs":["file","format"]}' }] },
};
for (const k of new Set(Object.values(KIND_TO_WORKFLOW).concat('live.complete'))) EXAMPLES[k] = PASS;
// Moved from passthrough to a versioned template (WS-O task 2): structured input.
EXAMPLES['live.viewers.plan'] = { stable: 'Stream: Rust night by ann. Roster: goosebot (a goose who loves croutons), bytebot (a pedantic compiler).', volatile: 'Transcript [1:34] it compiles!\nChat: bob: LETS GO', max_lines: 2, temperature: 0.9 };
const viewerV3 = require('./fixtures/viewer-plan-v3');
EXAMPLES[viewerV3.KEY] = viewerV3.scheduled;
EXAMPLES['live.viewers.reply'] = { stable: 'Stream: Rust night by ann. Roster: goosebot.', situation: 'ann is celebrating a build.', bot: 'goosebot', streamer_line: 'goosebot what do you think', max_words: 18 };
EXAMPLES['live.viewers.fold'] = { channel_memory: 'croutons', personas: [{ username: 'goosebot', memory: '', lines: ['honk', 'croutons are soup confetti', 'compile faster'] }] };
EXAMPLES['live.viewers.clone'] = { name: 'bob', overview: 'Hypes every build.', memory: '', samples: ['LETS GO', 'W'] };
EXAMPLES['live.rundown.segment'] = { streamer: 'goosely', title: 'Tech news', category: 'Science & Technology', topics: ['Supermarket fridges hacked in France'], earlier: 'Opened with a router rant.', lines: [{ t: 1081, text: 'The person that deals with refrigeration, I am not going to say is stupid.' }, { t: 1096, text: 'Having the internet inside of a refrigerator is a bad idea.' }] };
EXAMPLES['live.rundown.episode'] = { streamer: 'goosely', title: 'Tech news', category: 'Science & Technology', minutes: 140, peak_viewers: 6, chat_messages: 210, segments: [{ t: 1081, topic: 'Supermarket fridges hacked in France', title: 'Fridges on the internet', what: 'They read about hacked supermarket fridges.', take: 'Internet fridges are a bad idea.', quotes: ['Having the internet inside of a refrigerator is a bad idea.'] }] };
EXAMPLES['live.rundown.topic'] = { topic: 'Supermarket fridges hacked in France', takes: [{ streamer: 'goosely', when: '2026-10-18', what: 'They read about hacked supermarket fridges.', take: 'Internet fridges are a bad idea.', quote: 'Having the internet inside of a refrigerator is a bad idea.' }] };
EXAMPLES['live.rundown.today'] = { date: '2026-11-11', takes: [
    { take_id: 41, streamer: 'goosely', when: '2026-11-11T10:00:00Z', topic: 'Supermarket fridges hacked in France', what: 'They read about hacked supermarket fridges.', take: 'Internet fridges are a bad idea.', quote: 'Having the internet inside of a refrigerator is a bad idea.' },
    { take_id: 42, streamer: 'ann', when: '2026-11-11T12:00:00Z', topic: 'Rust builds', what: 'They fixed a borrow checker bug live.', take: 'The compiler was right all along.', quote: 'It compiles!' },
] };
EXAMPLES['live.clips.confirm'] = { scene: ['streamer jumps up cheering'], transcript: [{ t: 94, text: 'IT COMPILES' }], sounds: [{ t: 95, label: 'Cheering', confidence: 0.8 }], chat: ['LETS GO', 'poggers'] };
EXAMPLES['live.chat.global'] = { window_label: 'past 3 hours', prior_memory: 'croutons are a running joke', recent_labels: ['the crouton war'], messages: [{ mins_ago: 12, where: 'global', author: 'goosely', kind: null, text: 'croutons are soup confetti' }, { mins_ago: 3, where: '#ann', author: 'bob', kind: 'emote', text: 'waves' }] };
EXAMPLES['live.chat.profile'] = { subject_kind: 'relay', name: 'KickFan', platform: 'kick', recent_24h: false, seen: 0, prior_memory: '', messages: [{ mins_ago: 2000, author: 'KickFan', text: 'hello from kick' }] };
// Chat runs the same two workflows under its own namespace (plan T3).
EXAMPLES['chat.global'] = EXAMPLES['live.chat.global'];
EXAMPLES['chat.profile'] = EXAMPLES['live.chat.profile'];
EXAMPLES['chat.person-memory'] = { level: 'day', period: '2026-11-10', prior_summary: '', sources_text: '[{"message":"hello chat","timestamp":"2026-11-10 12:00:00","stream_id":1}]' };
EXAMPLES['live.person.overview'] = { as_streamer: 'Codes rust late at night.', as_chatter: 'Jokes about croutons.' };
EXAMPLES['live.stream.titles'] = { summaries: ['Fixed a borrow checker bug live', 'Built a robot arm and it waved'] };
EXAMPLES['live.clip.title'] = { draft: 'cat falls off desk lol', context: 'Stream: Cozy desk setup Friday (games) · Said in the clip: the cat walked across the desk and knocked a mug over · On screen: a cat on a desk next to a fallen mug' };
EXAMPLES['live.moments.rank'] = { vods: [{ title: 'Rust night', overview: 'the build finally compiles', views: 30, clips: 2, peak_viewers: 5 }, { title: 'Chill', overview: 'sitting at a desk', views: 3, clips: 0, peak_viewers: 1 }], want: 2 };
EXAMPLES['live.hero.slogans'] = { global: 'Chat argued about croutons all day.', users: [{ name: 'goosely', text: 'always defends croutons' }], streamers: [{ name: 'ann', text: 'codes rust at night' }], vods: [{ name: 'Rust night', text: 'the build finally compiles' }], usernames: ['goosely', 'ann'], count: 20 };
EXAMPLES['live.easter_egg'] = { vibe: 'croutons' };
// Space's spaces (server/workflows/space.js): the builder, changing a space, and a space's own AI.
EXAMPLES['space.app.build'] = { prompt: 'A guestbook where people sign in and leave a one-line note', name: 'Guestbook', current: [{ path: 'index.html', content: '<!doctype html><title>Guestbook</title><script src="/_openvibe/sdk.js"></script>' }] };
EXAMPLES['space.app.ask'] = { space: 'Pirate helper', instructions: 'Talk like a pirate.', transcript: 'visitor: hi\nai: Ahoy!', message: 'What is a good name for a parrot?' };
EXAMPLES['live.home.star'] = { recent_stars: ['bob'], previous_star: 'bob', candidates: [{ username: 'ann', name: 'Ann', language: 'en', last_14d: { sessions: 5, hours: 12 } }] };
// People's own controls (2026-11-11): the fake surface is deliberately small; the stub's answer is
// refused by the layout validator, which is still a schema-valid suggestion and exercises that path.
EXAMPLES['decide.fallback'] = { input: 'Could the menu remember my last tab?', questions: { is_question: { type: 'noul', instructions: 'Is it a question?' }, kind: { type: 'choice', instructions: 'What is it?', criteria: { bug: 'Something is broken.', idea: 'A wish.' } } } };
EXAMPLES['ui.layout.suggest'] = {
    catalog: {
        id: 'bot.controls', version: 1, name: 'Robot controls', devices: ['phone'],
        grid: { columns: { phone: 4, tablet: 8, computer: 12 }, cell_px: { phone: 44, tablet: 44, computer: 44 } },
        theme_tokens: ['danger', 'surface'],
        parts: [
            { id: 'stop', name: 'Stop', kind: 'button', required: true, pressed: true, min: { w: 2, h: 2, px: 64 }, styles: { tints: ['danger'], shapes: ['round'] }, bindings: { keys: ['Space'], gamepad: ['south'] } },
            { id: 'stick', name: 'Drive stick', kind: 'stick', required: false, pressed: true, min: { w: 2, h: 2 }, styles: { tints: ['surface'], shapes: ['round'] }, bindings: { keys: ['W', 'A', 'S', 'D'], gamepad: ['left-stick'] }, never_covers: ['stop'] },
        ],
    },
    layout: null,
    words: 'put Stop on the left and make it huge',
    device: 'phone',
};
EXAMPLES['live.moments.verify'] = { title: 'Rust night', clip_title: 'It Compiles At Last', clip_desc: 'The streamer jumps up cheering when the build passes.', t: 95, timeline: [{ t: 95, text: 'streamer jumps up cheering' }], transcript: [{ t: 94, text: 'IT COMPILES' }], sounds: [{ t: 96, label: 'Cheering' }], chat: { peak: 22, avg: 3, people: 7 } };
EXAMPLES['live.moments.pick'] = { title: 'Rust night', flavor: 'clip', timeline: [{ t: 12, text: 'the build fails' }, { t: 95, text: 'streamer jumps up cheering' }], transcript: [{ t: 94, text: 'IT COMPILES' }], sounds: [{ t: 96, label: 'Cheering' }], clipped: [95], spikes: [96], avoid: [300] };

const t = suite('workflows');
const HAS_FFMPEG = require('child_process').spawnSync('ffprobe', ['-version']).status === 0;
let h;
let media;
const requestToken = () => token('live', ALL);

t.test('boot seeds every required workflow key', async () => {
    const fixture = require('fs').readFileSync(require('path').join(__dirname, 'fixtures', 'media-analysis.mp4'));
    media = nodeHttp.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'video/mp4' }); res.end(req.url === '/fixture.mp4' ? fixture : Buffer.alloc(2048, 1)); });
    await new Promise(r => media.listen(0, '127.0.0.1', r));
    const mediaBase = `http://127.0.0.1:${media.address().port}`;
    EXAMPLES['live.media.transcribe'].media_url = `${mediaBase}/v/1`;
    EXAMPLES['media.analyze'].media_url = `${mediaBase}/fixture.mp4`;
    EXAMPLES['video.analyze'].url = `${mediaBase}/fixture.mp4`;
    // AI_IMAGE_MODEL seeds default.image, so ai.image runs end to end on the stub's PNG like every other workflow.
    h = await boot({ env: { OV_MEDIA_INTERNAL_URL: mediaBase, AI_IMAGE_MODEL: 'gpt-image-1', AI_VIDEO_ANALYSIS_DIR: require('path').join(require('os').tmpdir(), 'ov-ai-video-workflows'), AI_VIDEO_ANALYSIS_DISK_RESERVE_BYTES: '0' } });
    const keys = (await h.registry.listWorkflows()).map(w => w.key);
    for (const k of ['content.wiki', 'wiki.generate_space', 'wiki.generate_page', 'blog.draft_post', 'blog.write_digest', 'blog.write_satire', 'news.summarize_story', 'news.compare_perspectives', 'news.review_brief', 'publishing.review_cited', 'reviews.summarize_entity', 'deals.enrich_deal',
        'coupons.extract_coupon', 'trade.summarize_market_context', 'trade.summarize_person', 'codes.generate_docs', 'games.generate_lore', 'moderation.classify', 'tools.describe', 'food.suggest_recipes', 'food.read_pantry_photo', 'pics.describe_image', 'rent.screen_listing', 'chat.member.reply', 'chat.member.turn', 'chat.vibe.listen', 'chat.persona.image',
        'live.translate', 'live.stream.describe_frame', 'live.stream.summarize', 'live.viewers.reply', 'live.chat.insight', 'live.hero.slogans', 'live.stream.recap', 'live.clip.title', 'network.site_copy', 'network.guest_answer', 'network.term_discovery']) {
        assert.ok(keys.includes(k), `missing ${k}`);
    }
    for (const k of ['default.chat', 'default.json', 'default.embedding', 'default.image', 'wiki.generate', 'blog.draft', 'news.summarize', 'reviews.summarize', 'deals.enrich', 'coupons.extract', 'trade.summarize', 'codes.generate_docs', 'games.generate_lore', 'tools.describe', 'moderation.classify', 'food.suggest', 'food.vision', 'rent.screen', 'chat.member']) {
        assert.ok(await h.registry.getRoute(k), `missing historical route ${k}`);
    }
});

t.test("a retired workflow (the Arena's, Live#264) is never seeded and what is stored is archived", async () => {
    const { retire, RETIRED } = require('../server/workflows/seed');
    const keys = (await h.registry.listWorkflows()).map((w) => w.key);
    assert.ok(!RETIRED.some((k) => keys.includes(k)), 'a fresh database has none of them');
    const calls = [];
    const db = { prepare: (sql) => ({ all: async (key) => (/FROM workflows/.test(sql) && key === 'live.arena.drama' ? [{ version: 1 }, { version: 2 }] : []) }) };
    assert.strictEqual(await retire({ registry: { setStatus: async (...a) => calls.push(a.slice(0, 4)) }, db }), 2);
    assert.deepStrictEqual(calls, [['workflow', 'live.arena.drama', 1, 'archived'], ['workflow', 'live.arena.drama', 2, 'archived']], 'every stored version is archived');
});

t.test('every workflow has compiling, versioned input and output schemas and an example', async () => {
    for (const w of await h.registry.listWorkflows()) {
        assert.strictEqual(w.version, 1);
        schemas.assertSchema(w.input_schema, `${w.key} input`);
        schemas.assertSchema(w.output_schema, `${w.key} output`);
        assert.ok(EXAMPLES[w.key], `no example input for ${w.key}`);
        const v = schemas.validate(w.input_schema, EXAMPLES[w.key]);
        assert.ok(v.valid, `${w.key} example invalid: ${JSON.stringify(v.errors)}`);
    }
});

t.test('every workflow runs end to end on the stub and returns schema-valid output', async () => {
    for (const w of await h.registry.listWorkflows()) {
        // Both of these need ffprobe on the host; without it the run cannot read a video at all.
        if ((w.key === 'media.analyze' || w.key === 'video.analyze') && !HAS_FFMPEG) { console.log('workflow ' + w.key + ' end to end: skipped (no ffprobe)'); continue; }
        // A deep dive captures real sites: its own test brings a fake capture, search, research and registers.
        if (w.key === 'design.deep_dive') { console.log('workflow design.deep_dive end to end: covered by test/deep-dive.test.js (no live capture)'); continue; }
        if (w.key === 'research.deep_dive') { console.log('workflow research.deep_dive end to end: covered by test/deep-dive-research.test.js (no live page reads)'); continue; }
        // image.picture reads Commons/Openverse and writes Media: its own test brings a fake researcher and store.
        if (w.key === 'image.picture') { console.log('workflow image.picture end to end: covered by test/image-picture.test.js (no live fetch)'); continue; }
        const r = await request(h.base, 'POST', '/api/v1/runs?wait=10000', { tok: requestToken(), body: { workflow: w.key, input: EXAMPLES[w.key] } });
        assert.strictEqual(r.status, 201, `${w.key}: ${r.status} ${r.text.slice(0, 300)}`);
        const run = r.body.run;
        if (w.key === 'content.devblog') { assert.strictEqual(run.status, 'failed', 'synthetic prose fails the evidence gate'); continue; }
        assert.strictEqual(run.status, 'succeeded', `${w.key}: ${JSON.stringify(run.error)}`);
        // Research calls no model: it reads (here, the canned web of test/fixtures/research-fetch.js) and is never synthetic.
        const researchOnly = w.steps.length === 1 && w.steps[0].kind === 'research';
        assert.strictEqual(run.synthetic, !researchOnly, `${w.key} should ${researchOnly ? 'not ' : ''}be marked synthetic`);
        assert.strictEqual(run.provenance.origin, 'ai');
        assert.strictEqual(run.provenance.workflow, w.key);
        assert.ok(run.provenance.model, `${w.key} has a model`);
        assert.ok(schemas.validate(w.output_schema, run.output).valid, `${w.key} output invalid`);
        if (researchOnly) { assert.ok(run.output.sources.length && Array.isArray(run.grounding.gaps)); continue; }
        // WS-O task 3: every output says what backs it: cited sources, or explicit gaps.
        assert.ok(run.grounding && Array.isArray(run.grounding.cited) && Array.isArray(run.grounding.gaps), `${w.key} has grounding`);
        assert.ok(run.grounding.cited.length || run.grounding.gaps.length, `${w.key}: citations or explicit gaps`);
        if (EXAMPLES[w.key].sources) {
            // A research step adds what it read to the caller's sources; a writing run's list only grows.
            const researches = w.steps.some((s) => s.kind === 'research');
            if (researches) assert.ok(run.citations_count >= EXAMPLES[w.key].sources.length, `${w.key} citations`);
            else assert.strictEqual(run.citations_count, EXAMPLES[w.key].sources.length, `${w.key} citations`);
            const d = await request(h.base, 'GET', `/api/v1/runs/${run.id}`, { tok: requestToken() });
            assert.ok(d.body.citations.length >= EXAMPLES[w.key].sources.length);
            assert.ok(d.body.citations.every(c => c.source_type && c.content_hash), 'citations carry type and content hash');
        }
    }
});

t.test('grounding: cited sources, the output\'s own gaps, or a gap written for it (WS-O task 3)', async () => {
    const { groundingOf } = require('../server/workflows/engine');
    assert.deepStrictEqual(groundingOf({ summary: 'x', citations: [1, 0, 1, 7] }, 2, true), { cited: [0, 1], gaps: [] }, 'cited ordinals in range, sorted, once');
    assert.deepStrictEqual(groundingOf({ items: [{ gaps: ['no price given'] }], gaps: ['no price given', 'date unclear'] }, 1, true).gaps, ['no price given', 'date unclear'], 'the output\'s gaps, once each');
    assert.match(groundingOf({ text: 'hola' }, 0, false).gaps[0], /No sources were given/);
    assert.match(groundingOf({ summary: 'x', citations: [] }, 3, true).gaps[0], /None of the given sources is cited/);
    assert.match(groundingOf({ summary: 'x' }, 2, false).gaps[0], /does not cite them/);
    // (A cached run carrying its source run's grounding: test/cache.test.js; stub output is never cached.)
});

t.test('citations index only the provided sources', async () => {
    const r = await request(h.base, 'POST', '/api/v1/runs?wait=5000', { tok: requestToken(), body: { workflow: 'news.summarize_story', input: { sources: SRC(2) } } });
    assert.ok(Array.isArray(r.body.citations) && r.body.citations.length === 2, 'the run answer carries its numbered sources');
    const seen = JSON.stringify(r.body.run.output).match(/"citations":\[([0-9,]*)\]/g) || [];
    for (const m of seen) for (const n of m.replace(/\D+/g, ' ').trim().split(' ').filter(Boolean)) assert.ok(Number(n) < 2, `citation ${n} out of range`);
});

t.test('invalid input is refused with the schema errors; unknown workflows are 404', async () => {
    let r = await request(h.base, 'POST', '/api/v1/runs', { tok: requestToken(), body: { workflow: 'news.summarize_story', input: { sources: [] } } });
    assert.strictEqual(r.status, 422);
    assert.strictEqual(r.body.code, 'input.invalid');
    assert.ok(Array.isArray(r.body.errors) && r.body.errors.length);
    r = await request(h.base, 'POST', '/api/v1/runs', { tok: requestToken(), body: { workflow: 'nope.nothing', input: {} } });
    assert.strictEqual(r.status, 404);
    assert.strictEqual(r.body.code, 'workflow.not_found');
});

t.test('a workflow with nothing to work from fails explicitly (no fabricated output)', async () => {
    const r = await request(h.base, 'POST', '/api/v1/runs?wait=5000', { tok: requestToken(), body: { workflow: 'live.media.overview', input: { frames: [] } } });
    assert.strictEqual(r.body.run.status, 'failed');
    assert.strictEqual(r.body.run.error.code, 'input.insufficient');
    assert.strictEqual(r.body.run.output, null);
});

t.test('translation of non-text short-circuits without a provider call', async () => {
    const before = h.pool.stats.stub ? h.pool.stats.stub.calls : 0;
    const r = await request(h.base, 'POST', '/api/v1/runs?wait=5000', { tok: requestToken(), body: { workflow: 'live.translate', input: { text: ':kek: !sr', to: 'ja' } } });
    assert.strictEqual(r.body.run.status, 'succeeded');
    assert.strictEqual(r.body.run.output.reason, 'not_translatable');
    assert.strictEqual(r.body.run.provenance.provider, null);
    assert.strictEqual(h.pool.stats.stub.calls, before);
});

t.test('unversioned scheduled/Preview and explicit old pins keep viewer replies, threads and near-tick streamer intent', async () => {
    const key = 'live.viewers.plan';
    const wf = await h.registry.activeWorkflow(key);
    const tpl = await h.registry.getTemplate(key);
    assert.strictEqual(wf.steps[0].template, key);
    assert.strictEqual(tpl.output_schema.properties.lines.items.properties.target.enum[0], 'viewer');
    const saved = h.pool.execute;
    const seen = [];
    const line = { bot: 'goosebot', target: 'viewer', reply_to: 'fixtureviewer', thread: '23', topic: 'compiles', delay_ms: 200, text: 'the build did it!', reason: 'asked in chat' };
    const reply = { ...line, target: 'streamer', reply_to: null, text: 'yes, the build passed!' };
    h.pool.execute = async (route, op, req, ctx) => {
        const exec = await saved(route, op, req, ctx);
        if (!req.cacheKey?.startsWith(key + ':')) return exec;
        seen.push(req);
        const next = req.messages[0].content.includes('Must handle now') ? [reply, line] : [line];
        return { ...exec, result: { ...exec.result, json: { skip: false, notes: '', lines: next, threads_close: [19] } } };
    };
    try {
        for (const [path, pinned] of [['Scheduled', false], ['Preview', false], ['Explicit legacy pin', true], ['Deferred near-tick', false]]) {
            const regular = path !== 'Deferred near-tick';
            const input = { ...EXAMPLES[key], volatile: [
                path, 'New chat since last look:\nfixtureviewer: did it compile?',
                'Open conversations:\n- thread #23 (bot to viewer, goosebot & fixtureviewer)',
                !regular ? 'Must handle now:\n- streamer: goosebot, did the build pass?' : '',
            ].filter(Boolean).join('\n\n') };
            const r = await request(h.base, 'POST', '/api/v1/runs?wait=5000', { tok: requestToken(), body: { workflow: key, ...(pinned ? { version: wf.version } : {}), input } });
            assert.strictEqual(r.status, 201, r.text);
            assert.strictEqual(r.body.run.status, 'succeeded', r.text);
            assert.deepStrictEqual(r.body.run.output, { skip: false, notes: '', lines: regular ? [line] : [reply, line], threads_close: ['19'] }, path);
            assert.match(seen.at(-1).system[0].text, /streamer addressed chat or named an AI viewer, answer that first/);
            assert.match(seen.at(-1).messages[0].content, /fixtureviewer: did it compile/);
        }
        // Fully shaped V3 JSON still cannot opt into the new director via a legacy task key.
        const stillOld = await request(h.base, 'POST', '/api/v1/runs?wait=5000', { tok: requestToken(), body: { workflow: key, input: {
            stable: JSON.stringify(viewerV3.scheduled.stable), volatile: JSON.stringify(viewerV3.scheduled.volatile), max_lines: 2,
        } } });
        assert.strictEqual(stillOld.status, 201, stillOld.text);
        assert.strictEqual(stillOld.body.run.output.lines[0].target, 'viewer');
        assert.strictEqual(seen.length, 5);
    } finally { h.pool.execute = saved; }
});

t.test('V3 is used only on explicit scoped calls; quiet and rejected inputs do not reach a provider', async () => {
    const { KEY, scheduled, preview } = viewerV3;
    const run = (input) => request(h.base, 'POST', '/api/v1/runs?wait=5000', { tok: requestToken(), body: { workflow: KEY, input } });
    const saved = h.pool.execute;
    const prompts = [];
    h.pool.execute = async (route, op, req, ctx) => {
        assert.ok(req.cacheKey.startsWith(KEY + ':'));
        prompts.push(req);
        const exec = await saved(route, op, req, ctx);
        return { ...exec, result: { ...exec.result, json: { skip: false, notes: '', lines: [
            { bot: 'goosebot', target: 'ambient', reply_to: null, thread: '23', delay_ms: 800, text: 'it compiled!', reason: 'fresh speech' },
        ], threads_close: ['23'] } } };
    };
    try {
        for (const mode of ['Scheduled', 'Preview with deliberate local moment']) {
            const input = mode === 'Scheduled' ? scheduled : { ...scheduled, volatile: { ...scheduled.volatile, moment: { source: 'manual', kind: 'nudge', salience: 0.8 } } };
            const result = await run(input);
            assert.strictEqual(result.status, 201, result.text);
            assert.strictEqual(result.body.run.status, 'succeeded', result.text);
            assert.strictEqual(result.body.run.output.lines[0].text, 'it compiled!');
            assert.strictEqual(result.body.run.output.lines[0].thread, null);
            assert.deepStrictEqual(result.body.run.output.threads_close, []);
            const text = prompts.at(-1).messages[0].content;
            assert.ok(text.includes(JSON.stringify(input.volatile)));
            assert.match(prompts.at(-1).system[0].text, /aggregate message length, emote and question rates/);
            assert.doesNotMatch(text, /fixtureviewer|Open conversations:/);
        }
        const before = h.pool.stats.stub.calls;
        const zero = { ...scheduled, max_lines: 0, volatile: { ...scheduled.volatile, budget: { ...scheduled.volatile.budget, max_lines: 0 } } };
        const emptyRoster = { ...preview, stable: { ...preview.stable, bots: [] }, volatile: { ...scheduled.volatile, bot_prior_lines: [], human_chat_style: null } };
        for (const input of [preview, zero, emptyRoster]) {
            const r = await run(input);
            assert.strictEqual(r.status, 201, r.text);
            assert.strictEqual(r.body.run.status, 'succeeded', r.text);
            assert.deepStrictEqual(r.body.run.output, { skip: true, notes: '', lines: [], threads_close: [] });
            assert.strictEqual(r.body.run.provenance.provider, null);
            assert.strictEqual(Number(r.body.run.usage.cost_usd), 0);
        }
        const malformed = (changes) => ({ ...scheduled, volatile: { ...scheduled.volatile, ...changes } });
        for (const input of [EXAMPLES['live.viewers.plan'], { ...scheduled, max_lines: 9 },
            malformed({ human_chat_style: undefined }), malformed({ human_chat_style: { median_words: 4, emote_rate: 0.2 } }),
            malformed({ local_wake_kinds: ['streamer'] }), malformed({ messages: [{ name: 'fictional', text: 'a fixture' }] }),
        ]) {
            const bad = await run(input);
            assert.strictEqual(bad.status, 422, bad.text);
            assert.strictEqual(bad.body.code, 'input.invalid');
        }
        assert.strictEqual(h.pool.stats.stub.calls, before);
        assert.strictEqual(prompts.length, 2);
    } finally { h.pool.execute = saved; }
});

t.test('direct operations are runs of ai.<op>', async () => {
    const r = await request(h.base, 'POST', '/api/v1/classify', { tok: requestToken(), body: { text: 'great', labels: ['good', 'bad'] } });
    assert.strictEqual(r.status, 201);
    assert.strictEqual(r.body.run.workflow.key, 'ai.classify');
    assert.ok(['good', 'bad'].includes(r.body.run.output.label));
    const e = await request(h.base, 'POST', '/api/v1/embed', { tok: requestToken(), body: { input: 'x' } });
    assert.strictEqual(e.body.run.output.vectors.length, 1);
    assert.strictEqual(e.body.run.output.dimensions, 64);
    const again = await request(h.base, 'POST', '/api/v1/embed', { tok: requestToken(), body: { input: 'x' } });
    assert.deepStrictEqual(again.body.run.output, e.body.run.output, 'stub is deterministic');
});

t.test('publishing.review_cited: a problem may say what is wrong at some length (12-15: 600 characters failed a review)', async () => {
    const w = require('../server/workflows/products').workflows.find((x) => x.key === 'publishing.review_cited');
    const out = (len) => ({ decision: 'rejected', problems: [{ text: 'x'.repeat(len), citations: [0] }], note: 'One claim goes beyond its sources.', citations: [0], gaps: [] });
    assert.ok(schemas.validate(w.output_schema, out(1200)).valid, 'a 1,200-character problem');
    assert.ok(!schemas.validate(w.output_schema, out(1600)).valid, 'still bounded');
});

t.test('shutdown', async () => { await h.stop(); media.close(); });

t.run();
