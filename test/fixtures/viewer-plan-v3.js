'use strict';

const KEY = 'live.viewers.plan.v3';
const scheduled = {
    stable: {
        bots: [
            { bot: 'goosebot', persona: 'a goose that loves croutons', style: 'brief' },
            { bot: 'byte', persona: 'a pedantic compiler', style: 'dry' },
        ],
        channel: { max_words: 18, tone: 'casual' },
    },
    volatile: {
        moment: { source: 'speech', kind: 'exclamation', salience: 0.85 },
        transcript_last_minute: [{ age_sec: 3, text: 'it compiles!' }],
        human_chat_style: { median_words: 4, emote_rate: 0.2, question_rate: 0.1 },
        bot_prior_lines: [{ bot: 'goosebot', lines: ['more croutons'] }],
        rundown: [{ topic: 'Rust builds', take: 'the compiler was right', salience: 0.8 }],
        recent_sound: null,
        local_wake_kinds: [],
        budget: { mode: 'normal', max_lines: 2, bot_share: 0.04 },
        banned_topics: ['lighting'],
        highlight_salience: null,
    },
    max_lines: 2, temperature: 0.9,
};
const preview = { ...scheduled, volatile: { ...scheduled.volatile, moment: null } };

module.exports = { KEY, scheduled, preview };
