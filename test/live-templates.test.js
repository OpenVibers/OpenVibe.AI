'use strict';
// Live prompts moved to versioned templates (roadmap WS-O task 2); each renders as Live rendered it.
//   live.moments.pick: the prepare hook formats the timeline, transcript and sounds as [m:ss] lines, names clip and
//     chat signals, adds the flavor hint, and writes the "already used" line only when there is something to avoid;
//     nothing to work from is no run; the model answers with the moment's [m:ss] as written ("at"), since asked for
//     seconds beside [m:ss] lines it wrote the minutes (11-03); the postprocess refuses an answer without a time;
//     lines within two minutes of a used moment are not shown (11-03: told only to avoid 0:06, it picked 0:01).
const assert = require('assert');
const { suite } = require('./helpers');
const { PREPARE, POSTPROCESS } = require('../server/workflows/hooks');
const { render } = require('../server/templates');
const live = require('../server/workflows/live');
const schemas = require('../server/schemas');

const t = suite('live-templates');
const tpl = (live.templates || []).find((x) => x.key === 'live.moments.pick');

t.test('Chat person memory has an authorized workflow and an evidence-only prompt', () => {
    const workflow = live.workflows.find(x => x.key === 'chat.person-memory');
    const template = live.templates.find(x => x.key === 'chat.person-memory');
    assert.strictEqual(workflow.namespace, 'chat');
    assert.strictEqual(workflow.steps[0].params.max_tokens, 450);
    const prompt = render(template.user_prompt, { level: 'day', period: '2026-11-11', prior_summary: 'A game', sources_text: '[{"message":"hello"}]' });
    assert.match(prompt, /Sources, with zero-based indexes/);
    assert.match(template.system_prompt, /Do not infer appearance/);
    assert.ok(!prompt.includes('{{'));
});

t.test('the prompt renders as Live rendered it', () => {
    assert.ok(tpl, 'the template exists');
    const prep = PREPARE['live.moments.pick']({ title: 'Rust night', flavor: 'clip', timeline: [{ t: 95, text: 'streamer   jumps up' }], transcript: [{ t: 94, text: 'IT COMPILES' }], sounds: [{ t: 96, label: 'Cheering' }], clipped: [95, 3605], spikes: [96], avoid: [300, 600] });
    const out = render(tpl.user_prompt, prep.vars);
    assert.match(out, /titled "Rust night"/);
    assert.match(out, /TIMELINE:\n\[1:35\] streamer jumps up/);
    assert.match(out, /TRANSCRIPT:\n\[1:34\] IT COMPILES/);
    assert.match(out, /\[1:36\] Cheering/);
    assert.match(out, /CLIPPED these timestamps .*: 1:35, 60:05/);
    assert.match(out, /25-SECOND VIDEO CLIP/);
    assert.match(out, /ALREADY USED .*: 5:00, 10:00\. Find a DIFFERENT moment\./);
    const none = render(tpl.user_prompt, PREPARE['live.moments.pick']({ title: 'x', timeline: [{ t: 1, text: 'a' }] }).vars);
    assert.ok(!/ALREADY USED/.test(none), 'no avoid line without anything to avoid');
    assert.match(none, /SCREENSHOT paste/, 'paste is the default flavor');
    assert.match(none, /TRANSCRIPT:\n\(none\)/);
    assert.deepStrictEqual(PREPARE['live.moments.pick']({ title: 'x' }), { output: null }, 'nothing to work from: no run');
});

t.test('what is next to a used moment is not shown (11-03: it picked 0:01 beside a used 0:06)', () => {
    const prep = PREPARE['live.moments.pick']({ title: 'x', flavor: 'paste',
        timeline: [{ t: 1, text: 'stream starts' }, { t: 125, text: 'still setting up' }, { t: 126, text: 'a cat walks in' }, { t: 560, text: 'big crash' }],
        transcript: [{ t: 4, text: 'hello' }, { t: 300, text: 'no way' }], sounds: [{ t: 7, label: 'Laughter' }, { t: 301, label: 'Gasp' }],
        clipped: [10, 900], spikes: [20, 302], avoid: [6, 470] });
    const out = render(tpl.user_prompt, prep.vars);
    assert.ok(!/stream starts|still setting up|hello|Laughter/.test(out), 'nothing within two minutes of 0:06');
    assert.ok(!/big crash/.test(out), 'nor of 7:50');
    assert.match(out, /TIMELINE:\n\[2:06\] a cat walks in\n\nTRANSCRIPT/, 'exactly two minutes away is free');
    assert.match(out, /TRANSCRIPT:\n\[5:00\] no way/);
    assert.match(out, /\[5:01\] Gasp/);
    assert.match(out, /CLIPPED these timestamps .*: 15:00\n/);
    assert.match(out, /SPIKED around: 5:02\n/);
    assert.match(out, /ALREADY USED .*: 0:06, 7:50\./, 'the used moments are still named');
    const none = PREPARE['live.moments.pick']({ title: 'x', flavor: 'clip', timeline: [{ t: 30, text: 'a' }], transcript: [{ t: 500, text: 'b' }], avoid: [60, 520] });
    assert.deepStrictEqual(none.output, { t: null, title: '', desc: '', abstain: true, why: 'every moment shown is within two minutes of one already used' }, 'nothing left to pick from: no run, an answer');
});

t.test('only a clip is offered the way out (C09): a paste always names its frame', () => {
    const clip = render(tpl.user_prompt, PREPARE['live.moments.pick']({ title: 'x', flavor: 'clip', timeline: [{ t: 1, text: 'a' }] }).vars);
    const paste = render(tpl.user_prompt, PREPARE['live.moments.pick']({ title: 'x', flavor: 'paste', timeline: [{ t: 1, text: 'a' }] }).vars);
    assert.match(clip, /If NOTHING here is clearly worth a clip[\s\S]*"at": null[\s\S]*Otherwise: Return STRICT JSON only/);
    assert.ok(!/"at": null/.test(paste) && !/NOTHING here/.test(paste), 'no way out for a paste');
    assert.match(paste, /Return STRICT JSON only, nothing else: \{"at": "<the m:ss timestamp of the moment, exactly as written in the lines above>"/);
    assert.ok(!/seconds into the vod/i.test(tpl.user_prompt), 'never asked for seconds beside [m:ss] lines');
    assert.deepStrictEqual(tpl.output_schema.required, ['at', 'title', 'desc'], 'the provider is held to the timestamp');
    assert.ok(!/\{\{|\$\{/.test(clip + paste), 'nothing left unrendered');
});

t.test('the answer is read like Live read it', () => {
    const post = POSTPROCESS['live.moments.pick'];
    assert.deepStrictEqual(post({ text: 'Sure! {"t": 95.7, "title": "\\"It Compiles\\"", "desc": "He  jumps."}' }), { t: 95, title: 'It Compiles', desc: 'He jumps.' });
    assert.strictEqual(post({ text: '{"title": "no time"}' }), null);
    // Nothing worth it is an answer (C09), not a malformed one.
    assert.deepStrictEqual(post({ text: '{"t": null, "title": "", "desc": "", "why": "only   routine talk"}' }), { t: null, title: '', desc: '', abstain: true, why: 'only routine talk' });
    assert.deepStrictEqual(post({ json: { abstain: true } }), { t: null, title: '', desc: '', abstain: true, why: '' });
    assert.strictEqual(post({ text: '{"t": "soon"}' }), null, 'a t that is neither a second nor null is still no answer');
    assert.strictEqual(post({ text: 'no json at all' }), null);
});

t.test('the moment comes back as the lines show it (11-03: "t": 2 for 2:14)', () => {
    const post = POSTPROCESS['live.moments.pick'];
    const input = { title: 'x', timeline: [{ t: 95, text: 'a' }, { t: 3600, text: 'b' }], transcript: [{ t: 3700, text: 'c' }] };
    const at = (v) => { const r = post({ json: { at: v, title: 'T', desc: 'D' } }, input); return r && r.t; };
    assert.strictEqual(at('1:35'), 95);
    assert.strictEqual(at('[1:35]'), 95, 'copied with its brackets');
    assert.strictEqual(at('60:05'), 3605, 'minutes past the hour, as the hook writes them');
    assert.strictEqual(at('1:00:05'), 3605, 'or with hours');
    assert.strictEqual(at('2:14.5'), 134);
    assert.strictEqual(at('12'), null, 'a bare number could be minutes or seconds: no answer');
    assert.strictEqual(at('1:75'), null);
    assert.strictEqual(at('soon'), null);
    assert.strictEqual(at('70:00'), null, 'past everything it was shown (plus two minutes): made up');
    assert.strictEqual(at('63:40'), 3820, 'within two minutes of the last line');
    assert.deepStrictEqual(post({ json: { at: null, title: '', desc: '', why: 'only  talk' } }, input), { t: null, title: '', desc: '', abstain: true, why: 'only talk' });
    assert.deepStrictEqual(post({ text: '{"at": "1:35", "title": "\\"Up\\"", "desc": "He  jumps."}' }, input), { t: 95, title: 'Up', desc: 'He jumps.' });
});

t.test('the verifier (C09) reads the minute around the moment and only answers from its set', () => {
    const vt = (live.templates || []).find((x) => x.key === 'live.moments.verify');
    assert.ok(vt, 'the template exists');
    const input = { title: 'Rust night', clip_title: 'It Compiles At Last', clip_desc: 'He jumps up cheering.', t: 95,
        timeline: [{ t: 95, text: 'streamer   jumps up' }, { t: 400, text: 'far away' }], transcript: [{ t: 94, text: 'IT COMPILES' }], sounds: [{ t: 96, label: 'Cheering' }], chat: { peak: 22, avg: 3.2, people: 7 } };
    const out = render(vt.user_prompt, PREPARE['live.moments.verify'](input).vars);
    assert.match(out, /about the moment at \[1:35\]/);
    assert.match(out, /PROPOSED TITLE: It Compiles At Last\nPROPOSED DESCRIPTION: He jumps up cheering\./);
    assert.match(out, /SCENE NOTES:\n\[1:35\] streamer jumps up\n\nSPEECH/);
    assert.ok(!/far away/.test(out), 'only the minute around the moment');
    assert.match(out, /CHAT: 22 messages in the busiest 30 s \(the stream averages 3\) from 7 people/);
    assert.ok(!/\{\{|\$\{/.test(out), 'nothing left unrendered');
    assert.match(out, /a claim missing from the lines is unsupported, not unsure\. Answer "unsure" only when there are too few lines to judge at all/, 'a missing event is unsupported (11-03: a dragon fight came back unsure)');
    assert.deepStrictEqual(PREPARE['live.moments.verify']({ clip_title: 'x', t: 10, timeline: [{ t: 500, text: 'later' }] }), { output: { verdict: 'unsure', unsupported: [], why: 'nothing recorded near the moment to check against' } }, 'nothing to check: unsure, no model');
    const post = POSTPROCESS['live.moments.verify'];
    assert.deepStrictEqual(post({ json: { verdict: 'supported', unsupported: [], why: 'he cheers' } }), { verdict: 'supported', unsupported: [], why: 'he cheers' });
    assert.deepStrictEqual(post({ text: '{"verdict":"unsupported","unsupported":["a dragon  explodes"],"why":"no dragon"}' }), { verdict: 'unsupported', unsupported: ['a dragon explodes'], why: 'no dragon' });
    assert.strictEqual(post({ json: { verdict: 'supported', unsupported: ['a cat'], why: '' } }).verdict, 'unsure', 'a yes with unbacked claims is not a yes');
    assert.strictEqual(post({ json: { verdict: 'probably', unsupported: [] } }), null, 'a verdict outside the set is no answer');
    assert.strictEqual(post({ text: 'Looks fine to me!' }), null);
    assert.strictEqual(live.workflows.find((w) => w.key === 'live.moments.verify').cache_mode, 'none');
});

t.test('hero activities are grounded, constrained and additive to existing slogan outputs', () => {
    const template = live.templates.find((x) => x.key === 'live.hero.slogans');
    const workflow = live.workflows.find((x) => x.key === template.key);
    const input = { global: 'Chat: coding and chatting. Public Rundown topics: robotics', streamers: [{ name: 'fixture', text: 'Robot racing' }] };
    assert.strictEqual(schemas.validate(workflow.input_schema, input).valid, true, 'the old Live input shape still works');
    const prompt = render(template.user_prompt, PREPARE[template.key](input).vars);
    assert.match(prompt, /Public Rundown topics: robotics/);
    assert.match(prompt, /Robot racing/);
    assert.match(prompt, /"activities": \[ 12–24 distinct/);
    assert.match(prompt, /1–4 words[^.]+first word Title-case/);
    assert.match(prompt, /not brands, named games, companies, people, usernames, or places/);
    const legacy = { audiences: ['curious neighbors'], quips: ['Something new is on.'] };
    const phrases = ['Live coding', 'Robot racing', 'Late-night chatting', 'Speedrunning', 'Retro games', 'Wood carving', 'Trail hiking', 'Street photography', 'Music making', 'Keyboard building', 'Cooking dinner', 'Creative writing'];
    const reply = { ...legacy, activities: phrases };
    assert.strictEqual(schemas.validate(template.output_schema, reply).valid, true);
    assert.strictEqual(schemas.validate(template.output_schema, { ...legacy, activities: null }).valid, true, 'strict provider schema lets evidence be insufficient');
    assert.strictEqual(schemas.validate(workflow.output_schema, reply).valid, true);
    assert.strictEqual(schemas.validate(workflow.output_schema, legacy).valid, true, 'legacy results do not become invalid');
    for (const activities of [phrases.slice(0, 11), [...phrases, ...phrases, 'Drawing'], [...phrases.slice(1), 'a lowercase phrase'], [...phrases.slice(1), 'Making too many words here']]) {
        assert.strictEqual(schemas.validate(workflow.output_schema, { ...legacy, activities }).valid, false);
    }
    const process = POSTPROCESS[template.key];
    assert.deepStrictEqual(process({ json: { ...reply, activities: [...phrases, 'LIVE CODING'] } }), reply, 'case-independent duplicate activity is removed');
    assert.deepStrictEqual(process({ json: { ...legacy, activities: phrases.slice(0, 11) } }), legacy, 'an undersized optional list does not discard working copy');
    assert.deepStrictEqual(process({ json: legacy }), legacy);
});

t.test('slogans, the daily secret and the star render as Live rendered them', () => {
    const tp = (k) => live.templates.find((x) => x.key === k);
    const sl = render(tp('live.hero.slogans').user_prompt, PREPARE['live.hero.slogans']({ users: [{ name: 'goosely', text: 'loves   croutons' }], usernames: ['goosely'], count: 20 }).vars);
    assert.match(sl, /=== GLOBAL CHAT VIBE \(overview \+ memory \+ timeline\) ===\n\(quiet\)/);
    assert.match(sl, /PER-USER CHAT ANALYSIS \(running jokes \/ personalities\) ===\n- goosely: loves croutons/);
    assert.match(sl, /STREAMERS \(what they stream\) ===\n\(none yet\)/);
    assert.match(sl, /"audiences": \[ 20 noun phrases/);
    assert.ok(!/\{\{|\$\{/.test(sl), 'nothing left unrendered');
    const egg = tp('live.easter_egg').user_prompt;
    assert.match(render(egg, PREPARE['live.easter_egg']({ vibe: 'croutons' }).vars), /site\.\nToday's community vibe \(for flavour only\): croutons\nReturn STRICT JSON/);
    assert.match(render(egg, PREPARE['live.easter_egg']({}).vars), /site\.\nReturn STRICT JSON/, 'no vibe line without a vibe');
    const star = { recent_stars: ['bob'], previous_star: null, candidates: [{ username: 'ann' }] };
    assert.strictEqual(render(tp('live.home.star').user_prompt, PREPARE['live.home.star'](star).vars), JSON.stringify(star));
    assert.deepStrictEqual(POSTPROCESS['live.easter_egg']({ json: { title: 'T', code: ['up', 'g'], clues: ['sky', "'goose'"], effect: 'lava', reward: 'yay' } }).effect, 'confetti');
    assert.strictEqual(POSTPROCESS['live.home.star']({ json: { headline: 'x' } }), null);
});

t.test('Chat Global accepts, prompts for, and returns verified source IDs and kinds', () => {
    const workflow = live.workflows.find(x => x.key === 'chat.global');
    const template = live.templates.find(x => x.key === 'live.chat.global');
    const input = { messages: [{ message_id: 42, mins_ago: 5, where: 'global', author: 'Ada', kind: 'clip', text: 'A cooking clip' }] };
    assert.deepStrictEqual(schemas.validate(workflow.input_schema, input), { valid: true, errors: [] });
    assert.equal(schemas.validate(workflow.input_schema, { messages: [{ ...input.messages[0], message_id: -1 }] }).valid, false);
    const prompt = render(template.user_prompt, PREPARE[workflow.steps[0].prepare](input).vars);
    assert.match(prompt, /return message_id/);
    assert.ok(prompt.includes('[5m ago] [global] [message 42] Ada: (clip) A cooking clip'));
    const output = POSTPROCESS[workflow.steps[0].postprocess]({ json: {
        recent_overview: 'Cooking', memory: '', timeline: [
            { label: 'The clip', detail: 'From Global', mins_ago: 0, message_id: 42, kind: 'ai' },
            { label: 'Unverified reference', mins_ago: 1, message_id: 43, kind: 'clip' },
            { label: 'Missing source', mins_ago: 1 },
        ],
    } }, input);
    assert.deepStrictEqual(output.timeline, [{ label: 'The clip', detail: 'From Global', mins_ago: 5, message_id: 42, kind: 'clip' }]);
    for (const schema of [workflow.output_schema, template.output_schema]) {
        assert.deepStrictEqual(schemas.validate(schema, output), { valid: true, errors: [] });
    }
});

t.test('Chat Global accepts only fully rendered sources, one card per source before the cap', () => {
    const prepare = PREPARE['live.chat.global'];
    const post = POSTPROCESS['live.chat.insight'];
    const row = (message_id, data = {}) => ({ author: 'Ada', mins_ago: 96, text: 'Chat message', message_id, ...data });
    const input = { messages: [
        ...Array.from({ length: 100 }, (_, i) => row(i + 100, { text: 'x'.repeat(200) })),
        row(1), row(2, { text: 'y'.repeat(221) }), row(3.5), row('3'), row(4, { mins_ago: null }),
        { author: 'Legacy', text: 'No ID' }, row(5, { kind: 'clip', mins_ago: 0 }),
        row(6, { where: '#ada' }), row(7), row(8), row(9),
    ] };
    const prep = prepare(input);
    assert.ok(prep.vars.messages.length <= 9000 && prep.vars.messages.startsWith('[96m ago]'));
    for (const id of [100, 2, 3, 3.5, 4]) assert.ok(!prep.vars.messages.includes(`[message ${id}]`));
    for (const id of [1, 5, 6, 7, 8, 9]) assert.ok(prep.vars.messages.includes(`[message ${id}]`));
    const answer = (ids) => ({ json: { recent_overview: 'A recap', timeline: ids.map((id, n) => ({
        label: 'Card ' + n, ...(id === undefined ? {} : { message_id: id }), mins_ago: n, kind: 'clip',
        href: 'https://example.invalid/invented',
    })) } });
    const out = post(answer([100, 2, 3.5, '3', 4, 999, undefined, 1, 1, 1, 1, 1, 5, 6, 7, 8, 9]), input, prep);
    assert.deepStrictEqual(out.timeline.map(t => [t.message_id, t.mins_ago, t.kind]), [
        [1, 96, 'ai'], [5, 0, 'clip'], [6, 96, 'room'], [7, 96, 'ai'], [8, 96, 'ai'],
    ]);
    assert.ok(out.timeline.every(t => !Object.hasOwn(t, 'href')));
    const cut = { messages: [row(1), ...Array.from({ length: 70 }, () => ({ author: 'Legacy', text: 'x'.repeat(210) }))] };
    assert.equal(prepare(cut).vars.no_sources, true);
    assert.deepStrictEqual(post(answer([undefined, 1]), cut).timeline, []);
    assert.deepStrictEqual(post(answer([undefined]), { messages: [{ author: 'Legacy', text: 'x' }] }).timeline,
        [{ label: 'Card 0', detail: '', mins_ago: 0 }]);
});

t.test('each Chat Global provider schema requires every property and matches its prompt', () => {
    const prepare = PREPARE['live.chat.global'];
    const template = live.templates.find(x => x.key === 'live.chat.global');
    for (const sourced of [false, true]) {
        const prep = prepare({ messages: [{ author: 'Ada', text: 'Chat', mins_ago: 2, ...(sourced ? { message_id: 1 } : {}) }] });
        const prompt = render(template.user_prompt, prep.vars);
        const schema = prep.jsonSchema;
        for (const shape of [schema, schema.properties.timeline.items]) {
            assert.equal(shape.additionalProperties, false);
            assert.deepStrictEqual(shape.required, Object.keys(shape.properties));
        }
        assert.equal(prep.jsonStrict, true);
        assert.equal(prompt.includes('"message_id"'), sourced);
        assert.equal(prompt.includes('"mins_ago"'), !sourced);
        assert.equal(schemas.validate(schema, { recent_overview: 'Overview', memory: '', timeline: [
            { label: 'Title', detail: 'Detail', ...(sourced ? { message_id: 1 } : { mins_ago: 2 }) },
        ] }).valid, true);
    }
});

t.test('chat analysis, person overviews, session titles and VOD ranking render as Live rendered them', () => {
    const tp = (k) => live.templates.find((x) => x.key === k).user_prompt;
    const g = render(tp('live.chat.global'), PREPARE['live.chat.global']({ window_label: 'past 3 hours', prior_memory: 'notes', recent_labels: ['a', 'b'], messages: [{ mins_ago: 12, where: 'global', author: 'goosely', text: ' hi ' }, { mins_ago: 3, where: '#ann', author: 'bob', kind: 'emote', text: 'waves' }] }).vars);
    assert.match(g, /roughly the past 3 hours\)\. Work only/);
    assert.match(g, /TWO short sentences, plain prose, no label or preamble\. The FIRST says the room.s vibe/);
    assert.match(g, /never invent a topic, a person or an event/);
    assert.match(g, /"""notes"""/);
    assert.match(g, /avoid duplicating these\):\n- a\n- b\n/);
    assert.match(g, /RECENT CHAT \(2 messages, oldest first\):\n\[12m ago\] \[global\] goosely: hi\n\[3m ago\] \[#ann\] bob: \(emote\) waves$/);
    const p = (x) => render(tp('live.chat.profile'), PREPARE['live.chat.profile'](x).vars);
    const user = p({ subject_kind: 'user', name: 'goosely', recent_24h: true, seen: 42, messages: [{ mins_ago: 1, where: 'global', author: 'goosely', text: 'x' }] });
    assert.match(user, /^You profile an individual chatter \("goosely"\)/);
    assert.match(user, /"overview_24h": "2-3 sentences on what this user has been chatting about/);
    assert.match(user, /all-time gist so far; ~42 messages seen previously\)/);
    assert.match(user, /MESSAGES FROM THIS USER IN THE LAST 24H \(oldest first\):\n\[1m ago\] goosely: x$/, 'no channel tag in a profile');
    const anon = p({ subject_kind: 'anon', name: 'anon_7', recent_24h: false, seen: 9, messages: [{ author: 'anon_7', text: 'y' }] });
    assert.match(anon, /an ANONYMOUS chatter \("anon_7", not logged in\)/);
    assert.match(anon, /They have not chatted in the last 24h; write 1 sentence/);
    assert.match(anon, /THIS ANON'S MOST RECENT MESSAGES \(oldest first\):\nanon_7: y$/);
    assert.ok(!/messages seen previously/.test(anon));
    assert.match(p({ subject_kind: 'relay', name: 'KickFan', platform: 'kick', messages: [{ author: 'KickFan', text: 'z' }] }), /an external chatter \("KickFan", bridged in from kick\)/);
    const long = PREPARE['live.chat.global']({ messages: Array.from({ length: 300 }, (_, i) => ({ mins_ago: 300 - i, author: 'u', text: 'x'.repeat(200) + i })) }).vars.messages;
    assert.ok(long.length <= 9000 && long.startsWith('[') && long.endsWith('x299'), 'only complete lines in the latest window');
    assert.match(render(tp('live.person.overview'), { as_streamer: 'S', as_chatter: 'C' }), /AS A STREAMER:\nS\n\nAS A CHATTER:\nC$/);
    assert.match(render(tp('live.stream.titles'), PREPARE['live.stream.titles']({ summaries: ['one  two', 'three'] }).vars), /\n\n0\. one two\n1\. three\n\n/);
    const rank = render(tp('live.moments.rank'), PREPARE['live.moments.rank']({ vods: [{ title: 'Rust', overview: '', views: 3, clips: 1, peak_viewers: 2 }], want: 8 }).vars);
    assert.match(rank, /\n\n0\. \[3 views · 1 clips · peak 2\] "Rust" — \(no summary\)\n\n/);
    assert.match(rank, /for the top 1, best first\.$/);
    assert.deepStrictEqual(POSTPROCESS['live.moments.rank']({ text: '[{"index": 0, "score": 140, "why": "x"}, {"index": 0, "score": 3}, {"index": 9}]' }, { vods: [{}] }).ranked, [{ index: 0, score: 100, why: 'x' }]);
    assert.deepStrictEqual(POSTPROCESS['live.chat.insight']({ json: { overview_24h: 'a', timeline: [{ label: 'L', mins_ago: '5' }] } }, { subject_kind: 'user' }), { overview_24h: 'a', overview_alltime: '', memory: '', timeline: [{ label: 'L', detail: '', mins_ago: 5 }] });
    assert.strictEqual(POSTPROCESS['live.person.overview']({ text: 'Overview: A coder.' }).overview, 'A coder.');
});

t.test('clip confirmation renders as Live rendered it', () => {
    const tp = (k) => live.templates.find((x) => x.key === k);
    const clip = render(tp('live.clips.confirm').user_prompt, PREPARE['live.clips.confirm']({ scene: ['a  jump'], transcript: [{ t: 94, text: 'IT COMPILES' }], sounds: [{ t: 95, label: 'Cheering', confidence: 0.8 }], chat: [] }).vars);
    assert.match(clip, /ON SCREEN \(recent scene notes\):\n- a jump\n\nWHAT WAS SAID \(recent transcript\):\n- \[1:34\] IT COMPILES\n\nWHAT WAS HEARD \(non-speech sounds detected\):\n- \[1:35\] Cheering \(0\.80\)\n\nCHAT \(recent messages\):\n\(none\)\n\nReturn STRICT JSON only/);
    assert.deepStrictEqual(POSTPROCESS['live.clips.confirm']({ text: '{"clip": "yes", "title": " A  B "}' }), { clip: false, title: 'A B', desc: '' });
});

t.test('the AI viewers render as Live rendered them', () => {
    const tp = (k) => live.templates.find((x) => x.key === k);
    const plan = tp('live.viewers.plan');
    assert.match(render(plan.system_prompt, PREPARE['live.viewers.plan']({ stable: 'STABLE', volatile: 'V' }).vars), /^You are the DIRECTOR of a small cast of AI viewers[\s\S]*unless it is a callback\.\n\nSTABLE$/);
    // 12-19 (the owner: better than ailala, which hears, sees, hosts, takes direction and matches the mood): the rules say so
    for (const rule of [/Concrete or nothing/, /The host \(the roster viewer marked host/, /Take direction\./, /See and hear together\./,
        /Match the mood\./, /never to agree with, echo or compliment each other/, /return skip=true and an empty lines array/]) {
        assert.match(plan.system_prompt, rule);
    }
    assert.strictEqual(render(plan.user_prompt, PREPARE['live.viewers.plan']({ stable: 'S', volatile: 'VOL', max_lines: 4 }).vars), 'VOL\n\nPlan the next pass now (at most 4 lines). Return JSON only.');
    assert.strictEqual(PREPARE['live.viewers.plan']({ stable: 'S', volatile: 'V', max_lines: 4 }).params.max_tokens, 400);
    assert.strictEqual(render(tp('live.viewers.reply').user_prompt, PREPARE['live.viewers.reply']({ stable: 'S', situation: 'SIT', bot: 'goosebot', streamer_line: 'hi chat', max_words: 12 }).vars), 'SIT\n\nThe streamer just said: "hi chat"\n\nWrite ONE chat line as goosebot answering the streamer directly and specifically (max 12 words, plain text, in character). Return only the line, or SKIP if there is nothing specific to say.');
    const fold = PREPARE['live.viewers.fold']({ personas: [{ username: 'goosebot', lines: ['a', 'b  c'] }] });
    assert.strictEqual(render(tp('live.viewers.fold').user_prompt, fold.vars), 'You maintain the memories of AI chat personas for one streaming channel.\n\n### goosebot\nCurrent memory: (none)\nRecent lines:\n- a\n- b c\n\nFor each persona, write an updated memory: a tight paragraph (max 90 words) of durable facts — running jokes, who they talk to, opinions they formed, recurring topics. Keep the useful old stuff, drop the trivial. Also update the channel memory (running bits everyone shares).');
    assert.strictEqual(fold.params.max_tokens, 320);
    const clone = render(tp('live.viewers.clone').user_prompt, PREPARE['live.viewers.clone']({ name: 'bob', samples: ['W', 'LETS GO'] }).vars);
    assert.strictEqual(clone, 'You are profiling a chat viewer named "bob" so an AI can role-play as them.\n\nSample messages they\'ve sent:\n- W\n- LETS GO\n\nWrite a tight 2-3 sentence character brief capturing their vibe, interests, and how they type (tone, casing, slang, length). Second person ("You are ..."). No preamble.');
    const p = POSTPROCESS['live.viewers.plan']({ json: { skip: true, notes: 'n', lines: [{ bot: 'goosebot', target: 'weird', text: 'honk', delay_ms: 99999 }, { text: 'no bot' }], threads_close: [3] } });
    assert.deepStrictEqual([p.skip, p.lines.length, p.lines[0].target, p.lines[0].delay_ms, p.threads_close], [false, 1, 'ambient', 45000, ['3']]);
});

t.test('V3 is a separate, strict aggregate director: no legacy activation or addressed-streamer deferral', () => {
    const { KEY, scheduled, preview } = require('./fixtures/viewer-plan-v3');
    const schemas = require('../server/schemas');
    const plan = live.templates.find((x) => x.key === KEY);
    const workflow = live.workflows.find((x) => x.key === KEY);
    const legacy = live.workflows.find((x) => x.key === 'live.viewers.plan');
    assert.strictEqual(live.KIND_TO_WORKFLOW.ai_viewers_director, legacy.key);
    assert.deepStrictEqual(workflow.input_schema, plan.input_schema);
    assert.deepStrictEqual(workflow.output_schema, plan.output_schema);
    assert.deepStrictEqual([legacy.steps[0].template, legacy.steps[0].prepare, legacy.steps[0].postprocess], Array(3).fill(legacy.key));
    assert.deepStrictEqual([workflow.steps[0].template, workflow.steps[0].prepare, workflow.steps[0].postprocess], Array(3).fill(KEY));
    assert.deepStrictEqual(legacy.output_schema.properties.lines.items.properties.target.enum, ['viewer', 'bot', 'streamer', 'ambient']);
    assert.deepStrictEqual([plan.output_schema.properties.lines.minItems, plan.output_schema.properties.lines.maxItems], [0, 8]);
    const attach = (changes) => ({ ...scheduled, volatile: { ...scheduled.volatile, ...changes } });
    for (const input of [scheduled, preview, attach({ human_chat_style: null }), { ...scheduled, stable: { ...scheduled.stable, bots: [] }, volatile: { ...scheduled.volatile, bot_prior_lines: [] } }]) {
        assert.ok(schemas.validate(workflow.input_schema, input).valid, JSON.stringify(input));
    }
    for (const input of [
        { stable: JSON.stringify(scheduled.stable), volatile: JSON.stringify(scheduled.volatile), max_lines: 2 },
        attach({ human_chat_style: undefined }),
        attach({ human_chat_style: { median_words: 4, emote_rate: 0.2 } }),
        attach({ human_chat_style: { median_words: 4, emote_rate: 1.1, question_rate: 0.1 } }),
        attach({ human_chat_style: { ...scheduled.volatile.human_chat_style, names: ['fictional viewer'] } }),
        attach({ messages: [{ author: 'fictional viewer', text: 'sample text' }] }),
        attach({ local_wake_kinds: ['streamer'] }),
        attach({ moment: { source: 'vision', kind: 'story', salience: 0.85 } }),
        { ...scheduled, max_lines: 9 },
    ]) assert.strictEqual(schemas.validate(workflow.input_schema, input).valid, false, JSON.stringify(input));
    const prep = PREPARE[KEY](scheduled);
    const rules = render(plan.system_prompt, prep.vars);
    for (const rule of [/Zero lines is normal/, /1–6 words/, /No screen description/, /Praise is rare and specific/, /aggregate message length, emote and question rates/, /banned topic/]) assert.match(rules, rule);
    assert.ok(rules.endsWith(JSON.stringify(scheduled.stable)));
    assert.match(render(plan.user_prompt, prep.vars), /"human_chat_style":\{"median_words":4,"emote_rate":0.2,"question_rate":0.1\}/);
    assert.strictEqual(prep.params.max_tokens, 260);
    assert.deepStrictEqual(PREPARE[KEY](preview).output, { skip: true, notes: '', lines: [], threads_close: [] });
    assert.strictEqual(PREPARE[KEY](attach({ budget: { ...scheduled.volatile.budget, max_lines: 0 } })).output, null);
    assert.strictEqual(PREPARE[KEY](attach({ bot_prior_lines: [{ bot: 'unknown', lines: ['not part of roster'] }] })).output, null);
    const line = { bot: 'goosebot', target: 'ambient', text: 'honk', delay_ms: 99999 };
    const post = (lines, input = scheduled, skip = false) => POSTPROCESS[KEY]({ json: { skip, lines, threads_close: ['old-id'] } }, input);
    const out = post([{ ...line, reply_to: 'unknown', thread: 'old-id' }, { ...line, target: 'viewer' }]);
    assert.deepStrictEqual(out, { skip: false, notes: '', lines: [{ bot: 'goosebot', target: 'ambient', text: 'honk', delay_ms: 45000, reply_to: null, thread: null, topic: null, reason: '' }], threads_close: [] });
    assert.strictEqual(post([{ ...line, target: 'bot', reply_to: 'goosebot' }]).skip, true);
    assert.strictEqual(post([{ ...line, target: 'bot', reply_to: 'byte', thread: 'new' }]).lines[0].thread, 'new');
    assert.strictEqual(post([line, line, line]).skip, true);
    assert.strictEqual(post([line], scheduled, 'true').skip, true);
    assert.strictEqual(post([]).skip, true);
});

t.test("AI text may describe people: no looks ban in the public prose prompts", () => {
    const tp = (key) => live.templates.find((x) => x.key === key);
    const prompt = tp('live.streamer.overview').user_prompt;
    assert.match(prompt, /public description/);
    assert.doesNotMatch(prompt, /Never describe anyone's appearance|never about what people look like/);
    assert.doesNotMatch(prompt, /pronoun/i, 'no pronoun rules (owner, 11-09)');
    assert.doesNotMatch(tp('live.media.overview').user_prompt, /Never describe anyone's appearance/);
    assert.doesNotMatch(tp('live.stream.describe_frame').user_prompt, /never mention anyone's body/);
    assert.doesNotMatch(tp('live.stream.summarize').user_prompt, /never about what people look like/);
    assert.doesNotMatch(tp('live.moments.pick').user_prompt, /never about what people look like/);
    assert.doesNotMatch(tp('live.stream.recap').system_prompt, /Never describe anyone's looks/);
    assert.doesNotMatch(tp('live.hero.slogans').user_prompt, /Never mention anyone's looks/);
    assert.match(tp('live.hero.slogans').user_prompt, /nothing crude or sexual/);
    assert.doesNotMatch(tp('live.stream.titles').user_prompt, /never what anyone looks like or wears/);
});

t.test('The Rundown: the segment prompt lists the lines and known topics; its output is clamped, kept to the lines and stripped of empty segments', () => {
    const tp = (k) => live.templates.find((x) => x.key === k);
    const seg = tp('live.rundown.segment');
    assert.strictEqual(seg.default_route, 'background.creative', 'BA1: nobody watches a rundown arrive, so it runs in the background');
    assert.match(seg.system_prompt, /announcer or character lines/);
    assert.doesNotMatch(seg.system_prompt, /pronoun/i, 'no pronoun rules (owner, 11-09)');
    assert.match(seg.system_prompt, /call people by their name\./);
    assert.match(seg.system_prompt, /never a sentence they read out from an article/, 'a line read aloud is not theirs');
    assert.match(seg.system_prompt, /never "the streamer" or "Streamer"/);
    assert.match(seg.system_prompt, /theatrical one-liners in another/, 'a game character\'s English lines in a Greek stream are not the streamer');
    assert.match(seg.system_prompt, /commentators/);
    assert.match(seg.system_prompt, /never one of the kinds below/);
    assert.match(seg.system_prompt, /never invent a meaning for them/);
    assert.match(seg.system_prompt, /Play-by-play is not a segment/, 'a night of in-game reactions is the recap, not a take each stretch');
    assert.match(seg.system_prompt, /never a mood or a description of the stream/, '"Frustration and chaos in the match" gathered 106 takes');
    assert.match(seg.system_prompt, /in-game reactions are 2 at most/);
    for (const k of ['live.rundown.segment', 'live.rundown.episode', 'live.rundown.topic']) {
        assert.match(tp(k).system_prompt, /Privacy: never write or quote where anyone is, lives or will be/, `${k}: no places, schools or time zones`);
        assert.match(tp(k).system_prompt, /seems to be under 18/, `${k}: kind to minors`);
    }
    const input = { streamer: 'goosely', title: 'News', category: 'Tech', topics: ['Supermarket fridges hacked in France'], lines: [{ t: 1081, text: 'The person that deals with refrigeration, I\'m not going to say is stupid.' }, { t: 1096.6, text: 'This is why having the internet inside of a refrigerator is a bad idea.' }] };
    const user = render(seg.user_prompt, PREPARE['live.rundown.segment'](input).vars);
    assert.ok(user.includes('Streamer: goosely') && user.includes('- Supermarket fridges hacked in France') && user.includes('[1097] This is why having the internet'), user);
    assert.ok(user.includes('Earlier in this stream: (this is the start)'));
    const out = POSTPROCESS['live.rundown.segment']({ json: { segments: [
        { start: 900, end: 5000, topic: 'Supermarket fridges hacked in France', kind: 'tech', title: 'Fridges on the internet', what: 'They read about fridges.', take: 'Internet fridges are a bad idea.', quip: 'Cold take.', score: 9, quotes: [{ t: 1096.6, text: 'a bad idea', en: '' }, { t: 1, text: '' }] },
        { start: 1000, end: 1001, topic: '', title: 'x', what: 'y' },
        { start: 1000, end: 1001, topic: 'T', title: 'x', what: 'y', kind: 'weird' },
    ] } }, input);
    assert.strictEqual(out.segments.length, 2, 'a segment with no topic is dropped');
    assert.deepStrictEqual([out.segments[0].start, out.segments[0].end, out.segments[0].score], [1081, 1096.6, 5], 'times inside the lines, score 1-5');
    assert.deepStrictEqual(out.segments[0].quotes, [{ t: 1096.6, text: 'a bad idea', en: null }]);
    assert.strictEqual(out.segments[1].kind, 'other');
    assert.strictEqual(POSTPROCESS['live.rundown.segment']({ text: 'nope' }, input), null);
    assert.deepStrictEqual(POSTPROCESS['live.rundown.segment']({ json: { others: [], segments: [] } }, input), { others: [], segments: [] }, 'nothing said is an answer');
    assert.deepStrictEqual(POSTPROCESS['live.rundown.segment']({ json: { others: [1096.6, 5, 'x', 1096.6], segments: [] } }, input).others, [1096.6], 'others: only the times of lines given, once');
    assert.match(seg.system_prompt, /list in others the t of every line that is NOT the streamer/);
});

t.test('The Rundown: an episode keeps chapters that name a real segment once; a topic is clamped', () => {
    const ep = POSTPROCESS['live.rundown.episode']({ json: { title: 'The Fridge Files', logline: 'A night of cold takes.', recap: 'One.\n\nTwo.\n\n\nThree.', chapters: [{ index: 0, title: 'Fridges' }, { index: 0, title: 'Again' }, { index: 7, title: 'Nope' }, { index: 1, title: '' }] } }, { segments: [{}, {}] });
    assert.deepStrictEqual(ep, { title: 'The Fridge Files', logline: 'A night of cold takes.', recap: 'One.\n\nTwo.\n\nThree.', chapters: [{ index: 0, title: 'Fridges' }] });
    assert.strictEqual(POSTPROCESS['live.rundown.episode']({ json: { title: 'x' } }, { segments: [] }), null, 'no recap, no episode');
    assert.deepStrictEqual(POSTPROCESS['live.rundown.topic']({ json: { headline: ' Fridges ', summary: 'Two streamers agree.' } }), { headline: 'Fridges', summary: 'Two streamers agree.' });
    const tp = (k) => live.templates.find((x) => x.key === k);
    const payload = { topic: 'T', takes: [{ streamer: 'a', what: 'b' }] };
    assert.strictEqual(render(tp('live.rundown.topic').user_prompt, PREPARE['live.rundown.topic'](payload).vars), JSON.stringify(payload));
    for (const k of ['live.rundown.segment', 'live.rundown.episode', 'live.rundown.topic']) assert.ok(live.workflows.find((w) => w.key === k && w.steps[0].template === k), k);
});

t.test("The Rundown's Today card: the prompt carries the takes and the ids, and only real takes become highlights", () => {
    const tp = (k) => live.templates.find((x) => x.key === k);
    const today = tp('live.rundown.today');
    assert.ok(today, 'the today template exists');
    assert.strictEqual(today.default_route, 'background.creative');
    assert.match(today.system_prompt, /warm, concrete and a little funny/);
    assert.match(today.system_prompt, /No stock words or filler/);
    assert.match(today.system_prompt, /copied from the input, never invented/);
    assert.match(today.system_prompt, /never guess a pronoun/);
    assert.match(today.system_prompt, /Privacy: never write or quote where anyone is/);
    assert.match(today.system_prompt, /seems to be under 18/);
    const input = { date: '2026-11-11', takes: [
        { take_id: 41, streamer: 'goosely', when: '2026-11-11T10:00:00Z', topic: 'Supermarket fridges hacked in France', what: 'They read about hacked fridges.', take: 'Internet fridges are a bad idea.', quote: 'A bad idea.' },
        { take_id: 42, streamer: 'ann', when: '2026-11-11T12:00:00Z', topic: 'Rust builds', what: 'They fixed a bug live.', take: null, quote: 'It compiles!' },
    ] };
    const user = render(today.user_prompt, PREPARE['live.rundown.today'](input).vars);
    assert.match(user, /^Today is 2026-11-11\. The day's takes \(2\), oldest first/);
    assert.match(user, /1\. \[take:41\] goosely at 2026-11-11T10:00:00Z on Supermarket fridges hacked in France — what: They read about hacked fridges\. — their take: Internet fridges are a bad idea\. — their words: "A bad idea\."/);
    assert.match(user, /2\. \[take:42\] ann .*— their words: "It compiles!"/);
    assert.match(user, /Return JSON only/);
    const out = POSTPROCESS['live.rundown.today']({ json: {
        headline: ' Fridges, compilers and one stubborn bug ',
        summary: '## Summary\n- **The day:** goosely read about hacked fridges and ann fixed a build.\nIt ended with a working compiler.',
        highlights: [
            { take_id: 41, line: 'The fridge take that started it all.' },
            { take_id: 41, line: 'A repeat of the same take.' },
            { take_id: 999, line: 'Not one of the input takes.' },
            { take_id: 42, line: '**It compiles!**' },
            { take_id: 42, line: 'Again.' },
            { take_id: 'nope', line: 'No id.' },
        ],
    } }, input);
    assert.strictEqual(out.headline, 'Fridges, compilers and one stubborn bug');
    assert.strictEqual(out.summary, 'The day: goosely read about hacked fridges and ann fixed a build. It ended with a working compiler.');
    assert.deepStrictEqual(out.highlights, [
        { take_id: 41, line: 'The fridge take that started it all.' },
        { take_id: 42, line: 'It compiles!' },
    ], 'one highlight per real take, in order, at most three');
    assert.deepStrictEqual(POSTPROCESS['live.rundown.today']({ json: { headline: 'x', summary: 'y' } }, input).highlights, [], 'no highlights is an answer');
    assert.strictEqual(POSTPROCESS['live.rundown.today']({ json: { summary: 'no headline' } }, input), null);
    assert.strictEqual(POSTPROCESS['live.rundown.today']({ text: 'not json' }, input), null);
    assert.strictEqual(POSTPROCESS['live.rundown.today']({ json: { headline: 'Quiet shift', summary: 'No takes were submitted today, so there are no updates.' } }, input), null, 'a card that denies the takes it was given is no card');
    assert.deepStrictEqual(PREPARE['live.rundown.today']({ date: '2026-11-11', takes: [{ take_id: 41, streamer: 'goosely', what: 'Fridges.' }] }).vars, { date: '2026-11-11', count: 1, takes: '1. [take:41] goosely — what: Fridges.' });
    const many = { json: { headline: 'h', summary: 's', highlights: [41, 42, 43, 44].map((id) => ({ take_id: id, line: `line ${id}` })) } };
    assert.strictEqual(POSTPROCESS['live.rundown.today'](many, { takes: [41, 42, 43, 44].map((id) => ({ take_id: id })) }).highlights.length, 3, 'up to three');
    assert.ok(live.workflows.find((w) => w.key === 'live.rundown.today' && w.steps[0].template === 'live.rundown.today'));
});

t.test('live.clip.title uses only a complete wire object and preserves complete, genuine titles', async () => {
    const { createEngine } = require('../server/workflows/engine');
    const workflow = live.workflows.find((w) => w.key === 'live.clip.title');
    const template = live.templates.find((t) => t.key === workflow.key);
    const wire = (title) => JSON.stringify({ title });
    const three = 'Cat Glides Away';
    const eight = 'One two three four five six seven eight';
    const prefix = ['A'.repeat(25), 'B'.repeat(25), 'C'.repeat(29)].join(' '); // 81 with the last word
    const long = ['A'.repeat(25), 'B'.repeat(25), 'C'.repeat(28)].join(' '); // exactly 80
    const cases = [
        [wire(three), three],
        ['\x60\x60\x60json\r\n' + wire(eight) + '\r\n\x60\x60\x60', eight],
        ['~~~\n' + wire(three) + '\n~~~', three],
        ['\x60\x60\x60json\n' + wire(three) + '\n~~~', null],
        [wire('"Cat falls off desk."'), 'Cat falls off desk'],
        [wire(' “   I Can’t Stop Laughing  ”. '), 'I Can’t Stop Laughing'],
        [wire('‘My cat’s warm keyboard.’'), 'My cat’s warm keyboard'],
        [wire("'Cat naps on desk'."), 'Cat naps on desk'],
        [wire('“I Won’t Stop Building”'), 'I Won’t Stop Building'],
        [wire("I Can't Stop Laughing"), "I Can't Stop Laughing"],
        [wire('As an AI I Built A Camera'), 'As an AI I Built A Camera'],
        [wire('I am sorry I missed dinner'), 'I am sorry I missed dinner'],
        [wire('I can’t help laughing today'), 'I can’t help laughing today'],
        [wire('I cannot generate electricity'), 'I cannot generate electricity'],
        [wire('猫 video deuxième jour'), '猫 video deuxième jour'],
        [wire('Cat - naps'), null],
        [wire('Cat'), null],
        [wire('Cat falls'), null],
        [wire('Cat falls off'), 'Cat falls off'],
        [wire(eight), eight],
        [wire(eight + ' nine'), null],
        [wire(eight + ' nine'), eight, null, true],
        [wire(long), long],
        [wire(long + ' ending'), long],
        [wire(prefix), null],
        ['', null],
        ['  ', null],
        [wire('  '), null],
        ['{"title":', null],
        ['{"title":"Cat naps on desk"', null, { title: 'Cat naps on desk' }],
        ['{"title":"Cat naps on desk",}', null, { title: 'Cat naps on desk' }],
        ['Here you go: ' + wire(three), null, { title: three }],
        [wire(three) + '\nExplanation follows.', null, { title: three }],
        ['Here:\n\x60\x60\x60json\n' + wire(three) + '\n\x60\x60\x60', null],
        [wire(three) + '\n' + wire(three), null],
        ['{"title":"Cat naps on desk","note":"extra"}', null],
        ['{"title":"Cat naps on desk","title":"Cat knocked over mug"}', null],
        ['["Cat naps on desk"]', null],
        ['"Cat naps on desk"', null],
        ['{"name":"Cat naps on desk"}', null],
        ['{"title":42}', null],
        ['{"title":null}', null],
        ['bare prose that sounds like a title', null],
        ['', null, { title: three }],
        [wire('I cannot help with that request today'), null],
        [wire('I’m sorry, I can’t do that'), null],
        [wire('I’m unable to generate a title'), null],
        [wire('As an AI I can’t help'), null],
        [wire('As an AI language model'), null],
        [wire('I don’t have enough context'), null],
        [wire('Sorry, unable to provide a title'), null],
        [wire('I am not allowed to comply'), null],
        ['Sorry, I cannot generate a title for that.', null],
        // Match task refusals, not first-person titles, including localized quote and stop marks.
        [wire("I cannot write a suitable title"), null],
        [wire("I don’t have enough context to help"), null],
        [wire("Sorry, I cannot title this clip"), null],
        [wire("I apologize, I cannot help"), null],
        [wire("I can’t help with this clip"), null],
        [wire("I’m sorry—I can’t assist with this video!"), null],
        [wire("I do not have enough information to craft a title"), null],
        [wire("I can’t answer. I don’t have enough context."), null],
        [wire("I can't answer without more details"), null],
        [wire("I cannot help, sorry."), null],
        [wire("« I cannot write an appropriate clip title。 »"), null],
        [wire("＂I can’t name this clip．＂"), null],
        [wire("I Can’t Answer, Then I Win"), "I Can’t Answer, Then I Win"],
        [wire("I Can’t Answer? Watch Me Win"), "I Can’t Answer? Watch Me Win"],
        [wire("“I Can’t Help Laughing!”"), "I Can’t Help Laughing!"],
        [wire("I Don’t Have Enough Context To Win"), "I Don’t Have Enough Context To Win"],
        [wire("I Can’t Answer The Door"), "I Can’t Answer The Door"],
        [wire("I Apologize, Then I Win"), "I Apologize, Then I Win"],
        [wire("«Le chat gagne encore。»"), "Le chat gagne encore"],
        [wire("„Die Katze gewinnt heute.“"), "Die Katze gewinnt heute"],
        [wire("『猫 video deuxième jour』｡"), "猫 video deuxième jour"],
        [wire("«“La fête commence ici…”»"), "La fête commence ici"],
        [wire("‹هذه أفضل لقطة اليوم۔›"), "هذه أفضل لقطة اليوم"],
        [wire('I need more context to write a title'), null],
        [wire('Unfortunately, I can’t generate a title'), null],
        [wire('I’m very sorry, I cannot generate a title'), null],
        [wire('I cannot generate titles'), null],
        [wire('I’m afraid I can’t generate a clip title'), null],
        [wire('I need additional information to suggest a title'), null],
        [wire('I Need More Context To Win'), 'I Need More Context To Win'],
        [wire('Unfortunately He Lost Again'), 'Unfortunately He Lost Again'],
        [wire('»I cannot help with this clip«'), null],
        [wire('›I need more context to write a title‹'), null],
        [wire('»Le chat gagne encore«'), 'Le chat gagne encore'],
        [wire('›Le chat gagne encore.‹'), 'Le chat gagne encore'],
        [wire('»›Le chat gagne encore‹«'), 'Le chat gagne encore'],
        // Review points: "be able to", a terminal "can't", impersonal / imperative missing-context lines, decline verbs.
        [wire("I won't be able to help with this"), null],
        [wire("I won't be able to help you"), null],
        [wire("I'm sorry, but I can't"), null],
        [wire("I’m sorry, but I can’t."), null],
        [wire("There's not enough context to generate a title"), null],
        [wire("Please provide more context"), null],
        [wire("I must decline this request"), null],
        [wire("I need a bit more context to help"), null],
        [wire('I need more context, please'), null],
        [wire('I need more context please.'), null],
        [wire('Please provide more context, thanks!'), null],
        [wire("There's not enough information — please"), null],
        // Review of 76e69962: a stop mark before the polite tail is still the missing-context refusal.
        [wire('I need more context. Thanks!'), null],
        [wire('I need more context. Please.'), null],
        [wire('There is not enough context. Thanks!'), null],
        [wire('Please provide more context. Thanks!'), null],
        [wire('I need more context。 Thanks!'), null],
        [wire('I need more context… please'), null],
        [wire('I need more context... thank you.'), null],
        [wire('I need more context! Thanks'), null],
        [wire('We need more details？ Please'), null],
        [wire('I need more context.Thanks'), null],
        [wire('I Need More Context. Thanks, Chat!'), 'I Need More Context. Thanks, Chat!'],
        // A kept title is at most 80 characters; a longer field is refused before the (quadratic) quote/stop stripping.
        [wire('Cat falls off ' + 'x'.repeat(400)), null],
        [wire('“'.repeat(300) + 'Cat falls off desk' + '”'.repeat(300)), null],
        [wire('Cat falls off ' + '.'.repeat(200000) + 'x'), null],
        [wire('Cat falls off ' + '!'.repeat(200000) + 'x'), null],
        [wire('Cat falls off desk ' + ' '.repeat(5000)), 'Cat falls off desk'],
        [wire("I'll have to decline to answer"), null],
        [wire("I Won't Be Able To Stop Laughing"), "I Won't Be Able To Stop Laughing"],
        [wire("I Must Decline The Last Slice"), "I Must Decline The Last Slice"],
        [wire("I Refuse To Lose Again"), "I Refuse To Lose Again"],
        [wire("There Is Not Enough Context For This"), "There Is Not Enough Context For This"],
        [wire("«猫 本日。»"), null],
        [wire("«One two three four five six seven eight nine。»"), null],
    ];
    let result, synthetic, calls = 0;
    const engine = createEngine({
        registry: {
            activeTemplate: async (key) => key === template.key ? template : null,
            resolveRoute: async (key) => ({ key, version: 1 }),
        },
        pool: { async execute(route, operation, req) {
            calls++;
            assert.strictEqual(route.key, 'live.legacy');
            assert.strictEqual(operation, 'generate');
            assert.deepStrictEqual(req.json.schema.required, ['title']);
            return { result, synthetic, usage: {}, cost: 0 };
        } },
    });
    const direct = POSTPROCESS['live.clip.title'];
    for (const [text, expected, json, isSynthetic = false] of cases) {
        result = { text, ...(json ? { json } : {}) };
        synthetic = isSynthetic;
        const started = Date.now();
        assert.deepStrictEqual(direct({ ...result, synthetic }), expected === null ? null : { title: expected }, JSON.stringify(result).slice(0, 200));
        // 200k stop marks took tens of seconds while the stripping was quadratic; bounded it is milliseconds.
        assert.ok(Date.now() - started < 2000, 'bounded parse: ' + JSON.stringify(result).slice(0, 80));
        const pending = engine.execute(workflow, {}, { draft: 'Original human draft', context: 'The cat is on a desk.' }, {});
        if (expected === null) await assert.rejects(pending, { code: 'output.empty' }, JSON.stringify(result));
        else assert.deepStrictEqual((await pending).output, { title: expected });
    }
    assert.strictEqual(calls, cases.length);
    console.log('live.clip.title: ' + cases.length + ' raw/engine cases (including repaired JSON, refusals and full words)');
});

t.test('the fast reply is its own prompt, grounded, and quiet when it has nothing (review of AI #964)', () => {
    const tpl2 = (key) => (live.templates || []).find((x) => x.key === key);
    const reply = tpl2('live.viewers.reply').system_prompt, plan = tpl2('live.viewers.plan').system_prompt;
    assert.notStrictEqual(reply, plan, 'the reply does not inherit the director');
    assert.ok(!/DIRECTOR of a small cast|return skip=true|delay_ms|target "/.test(reply), 'no director planning rules in the reply');
    assert.ok(/\{\{stable\}\}$/.test(reply) && /\{\{stable\}\}$/.test(plan), 'both render the stable context last');
    assert.ok(/only from the facts given below\. Never invent a link, a name or a fact/.test(reply), 'host answers stay grounded');
    assert.match(reply, /return exactly SKIP/i);
});

t.run();
