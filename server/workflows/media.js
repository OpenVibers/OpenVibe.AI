'use strict';
/**
 * Media workflows (roadmap WS-O task 5).
 *
 *   media.analyze  local-first analysis of a VOD, clip or audio file (server/workflows/media-analysis.js): FFmpeg
 *                  signals, scenes, local speech-to-text, highlights with their evidence, and an overview from a local
 *                  model, or extractive; a paid provider only when the caller allows it and a budget covers it.
 *                  Media owns media; Live calls it for its VOD and clip overviews (its grant names media.analyze).
 */
const { MEDIA_REF } = require('./common-schemas');

const NUM = { type: 'number' };
const SPAN = { type: 'object', additionalProperties: false, required: ['start', 'end'], properties: { start: NUM, end: NUM } };
const ARR = (items, max) => ({ type: 'array', items, maxItems: max });
const STR = (n) => ({ type: 'string', maxLength: n });

const templates = [
    {
        key: 'media.analyze.overview', name: 'Media: overview from signals and a transcript',
        description: 'The overview step of media.analyze, for a local model (media.local) or, with a budget, a paid one (media.paid).',
        input_schema: { type: 'object' }, output_schema: { type: 'object' },
        system_prompt: 'You describe a video or audio recording for its creator, from facts a machine measured, from what a vision model saw in a few of its frames, and from a speech transcript. Use only what is given. Say what is on screen only from the frames described, and never invent names, numbers or events. Write 2 to 4 plain sentences in English (at most 500 characters): what the recording is about and what happens in it, with the times of the highlights that matter. Do not retell or translate the transcript; quote at most one short phrase (under 60 characters). No markup, no emoji, no preamble.',
        user_prompt: 'Measured facts:\n{{facts}}\n\nWhat the picture shows (time, what a vision model saw):\n{{seen}}\n\nHighlights (time, why, what was said):\n{{highlights}}\n\nTranscript:\n{{transcript}}',
        default_route: 'media.local', owner: 'media', metadata: {},
    },
    {
        // 12-12 (the owner: uploads should have "all the AI analysis … like our live shit does"): media.analyze looks at a
        // frame of each scene, as Live's stream frames are looked at (live.stream.describe_frame), on the same route.
        key: 'media.analyze.frame', name: 'Media: what one frame of a video shows',
        description: 'The vision step of media.analyze (input vision: true): one frame of a scene, described with a few tags.',
        input_schema: { type: 'object' }, output_schema: { type: 'object' },
        system_prompt: 'You describe one frame of a video for the person who made it, so the video can be summarised and found. Say plainly what is visible: people (by what they are doing, never by name), animals, objects, places, text on screen, the activity or game. One or two short sentences, no guessing beyond the picture.',
        user_prompt: 'This frame is at {{at}} of a {{length}} video. Reply ONLY with JSON: {"description":"what the frame shows, one or two sentences","tags":["3 to 6 short lowercase tags"]}',
        default_route: 'background.vision', owner: 'media', metadata: { json_name: 'frame' },
    },
];

const workflows = [
    {
        key: 'media.analyze', name: 'Local-first media analysis: signals, scenes, speech, highlights, overview', namespace: 'media',
        description: 'FFmpeg signals (scene changes, black and frozen picture, silence, loudness), scenes, whisper.cpp speech-to-text and scored highlights, all on this host; the overview from a local model, else extractive. Paid providers only with allow_paid and a media.paid cost budget.',
        input_schema: {
            type: 'object', additionalProperties: false, required: [],
            properties: {
                media: MEDIA_REF, media_url: STR(2048),
                media_sha256: { type: 'string', pattern: '^[0-9a-f]{64}$', description: 'expected sha256 of the bytes at media_url: when given, the file is downloaded and hashed at ingest and a mismatch refuses the run; the output names the hash actually ingested' },
                language: { type: 'string', pattern: '^(auto|[a-z]{2})$' },
                seconds: { type: 'integer', minimum: 0, maximum: 36000, description: 'analyse at most this many seconds from the start (0: all)' },
                allow_paid: { type: 'boolean', description: 'a paid provider may write the overview when no local model can and a budget allows it' },
                vision: { type: 'boolean', description: 'look at the picture: a frame of each scene (4 under a minute, else 6) described by the vision route (background.vision); a few cents a hundred videos' },
            },
        },
        output_schema: {
            type: 'object', additionalProperties: false,
            required: ['duration_seconds', 'analyzed_seconds', 'streams', 'signals', 'scenes', 'transcript', 'speech_ratio', 'highlights', 'overview', 'gaps'],
            properties: {
                duration_seconds: NUM, analyzed_seconds: NUM,
                media_sha256: { type: ['string', 'null'], description: 'sha256 of the bytes actually ingested (only when media_sha256 was supplied)' },
                streams: { type: 'object', additionalProperties: false, required: ['video', 'audio'], properties: { video: { type: 'boolean' }, audio: { type: 'boolean' } } },
                signals: {
                    type: 'object', additionalProperties: false, required: ['scene_changes', 'black', 'frozen', 'silence', 'loudness'],
                    properties: {
                        scene_changes: ARR({ type: 'object', additionalProperties: false, required: ['t', 'score'], properties: { t: NUM, score: NUM } }, 300),
                        black: ARR(SPAN, 200), frozen: ARR(SPAN, 200), silence: ARR(SPAN, 500),
                        loudness: {
                            type: 'object', additionalProperties: false, required: ['integrated_lufs', 'range_lu', 'typical_lufs', 'peaks', 'per_minute'],
                            properties: {
                                integrated_lufs: { type: ['number', 'null'] }, range_lu: { type: ['number', 'null'] }, typical_lufs: { type: ['number', 'null'], description: 'the median second: the programme\'s usual level' },
                                peaks: ARR({ type: 'object', additionalProperties: false, required: ['start', 'end', 'lufs'], properties: { start: NUM, end: NUM, lufs: NUM } }, 50),
                                per_minute: ARR({ type: ['number', 'null'] }, 600),
                            },
                        },
                    },
                },
                scenes: ARR(SPAN, 300),
                transcript: {
                    type: 'object', additionalProperties: false, required: ['available', 'language', 'text', 'segments'],
                    properties: { available: { type: 'boolean' }, language: STR(8), text: { type: 'string', maxLength: 200000 }, segments: ARR({ type: 'object', additionalProperties: false, required: ['start', 'end', 'text'], properties: { start: NUM, end: NUM, text: { type: 'string' } } }, 5000) },
                },
                speech_ratio: { type: ['number', 'null'], minimum: 0, maximum: 1 },
                highlights: ARR({ type: 'object', additionalProperties: false, required: ['start', 'end', 'score', 'reasons', 'excerpt'], properties: { start: NUM, end: NUM, score: NUM, reasons: ARR({ type: 'string', enum: ['loud', 'scene changes', 'speech'] }, 3), excerpt: STR(300) } }, 10),
                overview: { type: 'object', additionalProperties: false, required: ['text', 'source'], properties: { text: STR(1500), source: { type: 'string', enum: ['local_model', 'paid', 'extractive'] }, provider: { type: ['string', 'null'] }, model: { type: ['string', 'null'] } } },
                gaps: ARR(STR(300), 20),
                // With vision: what each looked-at frame shows, and their tags, most seen first.
                seen: ARR({ type: 'object', additionalProperties: false, required: ['t', 'description', 'tags'], properties: { t: NUM, description: STR(400), tags: ARR(STR(40), 8) } }, 8),
                tags: ARR(STR(40), 16),
            },
        },
        steps: [{ kind: 'media_analysis', stt_route: 'live.stt', template: 'media.analyze.overview', local_route: 'media.local', paid_route: 'media.paid', vision_route: 'background.vision', frame_template: 'media.analyze.frame' }],
        // BA1: the route this workflow runs on, and with it the class it may wait in. The step resolves its
        // own routes (the local model, the paid one, speech-to-text); this is the run's own route and the
        // class the router reads: nobody watches a VOD's overview arrive, so it is background work.
        default_route: 'media.analysis',
        // Not cached: a result made while the local model was down (or before a budget) must not outlive that, and
        // callers keep what they asked for (Live's vod_ai_state/clip_ai_state).
        cache_mode: 'none',
        metadata: {
            creation: {
                id: 'recording-analysis', product: 'media', name: 'Analyse a recording', workflow: 'media.analyze',
                gives: 'A video, clip or audio file.',
                returns: 'Its scenes, speech, highlights and a short overview, measured on our own machines first.',
                access: { guest: false, signed_in: true, floor_18: false }, costs_coins: true,
                start_url: 'https://openvibe.media/',
                artifact_type: 'analysis', destination: { product: 'media', lands_as: 'saved' },
                evidence: { status: 'verified', check: 'OpenVibe.AI test/media-analysis.test.js' },
            },
        },
    },
];

module.exports = { templates, workflows };
