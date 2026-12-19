'use strict';
/**
 * The direct operations (POST /api/v1/{chat,generate,summarize,classify,extract,enrich,embed,image}).
 * Each one IS a workflow (ai.<op>) so a direct call gets the same run record, quota, cache, audit
 * and attribution as any product workflow — the convenience routes are thin, not a second engine.
 */
const { PASSTHROUGH_OUTPUT } = require('./live');
const { CITES } = require('./common-schemas');

const STR = (n) => ({ type: 'string', maxLength: n });
const OBJ = (props, required = []) => ({ type: 'object', additionalProperties: false, required, properties: props });
// A file on a turn (ai.file@1): a Media reference, never inline bytes. The full contract shape is
// accepted (the SDK returns it); a caller that has only the object id may send just { id } / { media_id }.
const FILE_REF = { type: 'object', additionalProperties: false, properties: {
    id: STR(200), media_id: STR(80), name: STR(255), media_type: STR(255), size: { type: 'integer', minimum: 0 },
    storage: { type: 'object', additionalProperties: false, required: ['provider', 'key'], properties: { provider: { const: 'media' }, key: STR(500) } },
    access: { type: 'object', additionalProperties: false, properties: { readers: { type: 'array', minItems: 1, uniqueItems: true, items: STR(200) } } },
    read: { type: 'object' }, role: { enum: ['input', 'artifact'] },
} };
const TURN_FILES = { type: 'array', maxItems: 10, items: FILE_REF };
const OUTPUT_FILE = OBJ({ name: STR(255), media_type: { enum: ['text/plain', 'text/markdown', 'text/csv', 'application/json'] } }, ['name', 'media_type']);
const COMMON = { max_tokens: { type: 'integer', minimum: 1, maximum: 16000 }, temperature: { type: ['number', 'null'], minimum: 0, maximum: 2 },
    // AI Exchange F: a liability cap on the Balance hold for this request (optional; nothing when unset).
    max_cost_usd: { type: ['number', 'string', 'null'] } };

const templates = [
    {
        key: 'ai.generate', name: 'Generate text', input_schema: { type: 'object' }, output_schema: { type: 'object' },
        system_prompt: '{{system}}', user_prompt: '{{prompt}}', default_route: 'default.chat',
    },
    {
        key: 'ai.summarize', name: 'Summarize text', input_schema: { type: 'object' }, output_schema: { type: 'object' },
        system_prompt: 'You summarize text faithfully and plainly. Never add facts, names, numbers or claims that are not in the text.',
        user_prompt: 'Summarize the following{{#style}} ({{style}}){{/style}} in at most {{max_words}} words.\n\n---\n{{text}}',
        default_route: 'default.chat',
    },
    {
        key: 'ai.classify', name: 'Classify text into given labels', input_schema: { type: 'object' }, output_schema: { type: 'object' },
        system_prompt: 'You classify text into exactly one of the given labels. If none fits, choose the closest and give a low confidence. Output only JSON.',
        user_prompt: 'Labels: {{json labels}}{{#instructions}}\nInstructions: {{instructions}}{{/instructions}}\n\nText:\n{{text}}',
        default_route: 'default.json', metadata: { json_name: 'classification' },
    },
    {
        key: 'ai.extract', name: 'Extract structured data', input_schema: { type: 'object' }, output_schema: { type: 'object' },
        system_prompt: 'You extract structured data from text. Use only what the text states; use null for anything it does not state. Never guess. Output only JSON matching the schema.',
        user_prompt: '{{#instructions}}Instructions: {{instructions}}\n\n{{/instructions}}Text:\n{{text}}',
        default_route: 'default.json', metadata: { json_name: 'extraction' },
    },
    {
        key: 'ai.enrich', name: 'Enrich a record', input_schema: { type: 'object' }, output_schema: { type: 'object' },
        system_prompt: 'You enrich a record by normalising and filling fields that follow directly from the record itself. Never invent facts that are not derivable from the record; leave them null and say so in notes. Output only JSON.',
        user_prompt: 'Instructions: {{instructions}}\n\nRecord:\n{{json record}}',
        default_route: 'default.json', metadata: { json_name: 'enrichment' },
    },
    {
        // POST /v1/audio/translate (server/api/audio-lines.js): caption/transcript segments of one Media
        // object, translated as a JSON array so count and order survive. Same rules as live.translate.
        key: 'ai.translate-segments', name: 'Translate caption segments', input_schema: { type: 'object' }, output_schema: { type: 'object' },
        system_prompt: 'You translate lines of live-stream speech and captions. Keep the tone, slang, jokes, profanity and emoji as they are; keep names, URLs, :emotes:, !commands and @mentions unchanged; never add explanations, notes, quotes or brackets. Output only JSON: {"translations": ["...", ...]} with exactly one string per input line, in order.',
        user_prompt: 'Translate into {{to_name}} ({{to}}){{#from_name}} from {{from_name}}{{/from_name}}. Lines (JSON array of strings):\n{{json texts}}',
        default_route: 'default.json', metadata: { json_name: 'translations' },
    },
    {
        // POST /v1/audio/translate-voice (server/api/speech.js): one line of text translated for
        // reading aloud and then spoken. No cache: the caller's text is not kept between requests.
        key: 'ai.translate-line', name: 'Translate one line for voice translation', input_schema: { type: 'object' }, output_schema: { type: 'object' },
        system_prompt: 'You translate one line of text into the target language. Keep the tone, slang, jokes, profanity and emoji as they are; keep names, URLs, :emotes:, !commands and @mentions unchanged; never add explanations, notes, quotes or brackets; if it is already in the target language, return it unchanged. Output only the translation.',
        user_prompt: 'Translate this text into {{to}}{{#from}} from {{from}}{{/from}}:\n{{text}}',
        default_route: 'default.chat',
    },
    {
        // POST /v1/audio/descriptions (server/api/audio-lines.js): scene notes rewritten as short
        // audio-description lines. Only what the notes say; an empty line keeps the caller's note.
        key: 'ai.describe', name: 'Write audio-description lines', input_schema: { type: 'object' }, output_schema: { type: 'object' },
        system_prompt: 'You write audio-description lines for blind and low-vision listeners. Rewrite each note as one short present-tense line of at most 110 characters saying only what the note says: never invent people, actions, reasons or feelings, and never describe sexual acts or pornography (return an empty string for such a note). Keep names. Output only JSON: {"lines": ["...", ...]} with exactly one string per note, in order.',
        user_prompt: 'Language: {{lang_name}} ({{lang}})\nNotes (JSON array of strings):\n{{json texts}}',
        default_route: 'default.json', metadata: { json_name: 'descriptions' },
    },
];

const workflows = [
    {
        key: 'ai.chat', name: 'Chat completion', namespace: 'ai',
        input_schema: OBJ({ system: STR(200000), messages: { type: 'array', minItems: 1, maxItems: 200, items: { type: 'object', required: ['role', 'content'], properties: { role: { enum: ['user', 'assistant'] }, content: STR(200000) } } }, files: TURN_FILES, ...COMMON }, ['messages']),
        output_schema: PASSTHROUGH_OUTPUT,
        steps: [{ kind: 'passthrough', route: 'default.chat' }], cache_mode: 'none',
    },
    {
        key: 'ai.generate', name: 'Generate text', namespace: 'ai',
        input_schema: OBJ({ prompt: STR(200000), system: STR(200000), ...COMMON }, ['prompt']),
        output_schema: OBJ({ text: { type: 'string' } }, ['text']),
        steps: [{ kind: 'llm', template: 'ai.generate', operation: 'generate', output: 'text', wrap: 'text', params: { max_tokens: 800 } }], cache_mode: 'private',
    },
    {
        key: 'ai.summarize', name: 'Summarize text', namespace: 'ai',
        input_schema: OBJ({ text: STR(400000), max_words: { type: 'integer', minimum: 10, maximum: 2000 }, style: STR(100), ...COMMON }, ['text']),
        output_schema: OBJ({ summary: { type: 'string' } }, ['summary']),
        steps: [{ kind: 'llm', template: 'ai.summarize', operation: 'summarize', output: 'text', wrap: 'summary', prepare: 'ai.summarize', params: { max_tokens: 600, temperature: 0.2 } }], cache_mode: 'private',
    },
    {
        key: 'ai.classify', name: 'Classify text', namespace: 'ai',
        input_schema: OBJ({ text: STR(100000), labels: { type: 'array', minItems: 2, maxItems: 50, items: STR(80), uniqueItems: true }, instructions: STR(2000), ...COMMON }, ['text', 'labels']),
        output_schema: OBJ({ label: STR(80), confidence: { type: 'number', minimum: 0, maximum: 1 }, rationale: STR(1000) }, ['label', 'confidence']),
        steps: [{ kind: 'llm', template: 'ai.classify', operation: 'classify', output: 'json', prepare: 'ai.classify', postprocess: 'ai.classify', params: { max_tokens: 200, temperature: 0 } }], cache_mode: 'private',
    },
    {
        key: 'ai.extract', name: 'Extract structured data', namespace: 'ai',
        input_schema: OBJ({ text: STR(200000), schema: { type: 'object' }, instructions: STR(2000), ...COMMON }, ['text', 'schema']),
        output_schema: OBJ({ data: {} }, ['data']),
        steps: [{ kind: 'llm', template: 'ai.extract', operation: 'extract', output: 'json', wrap: 'data', prepare: 'ai.extract', params: { max_tokens: 1200, temperature: 0 } }], cache_mode: 'private',
    },
    {
        key: 'ai.enrich', name: 'Enrich a record', namespace: 'ai',
        input_schema: OBJ({ record: { type: 'object' }, instructions: STR(4000), schema: { type: 'object' }, ...COMMON }, ['record', 'instructions']),
        output_schema: OBJ({ data: { type: 'object' }, notes: { type: 'array', items: { type: 'string' } } }, ['data']),
        steps: [{ kind: 'llm', template: 'ai.enrich', operation: 'enrich', output: 'json', prepare: 'ai.enrich', params: { max_tokens: 1200, temperature: 0.2 } }], cache_mode: 'private',
    },
    {
        // The Exchange speech route (POST /v1/audio/speech, server/api/speech.js): the caller's text spoken in the
        // named voice (a Chat voice id, one per provider voice — server/providers/speech.js). Metered per
        // character like the providers bill: usage.input carries the characters and the voice models' rate
        // cards price `in_per_mtok` as dollars per million characters. The run keeps its usage, cost, quota,
        // free allowance and receipt exactly like ai.complete; the answer is the audio, base64 inline (as images).
        key: 'ai.speak', name: 'Synthesize speech (Exchange TTS)', namespace: 'ai',
        input_schema: OBJ({
            voice: STR(80),
            text: STR(4096),
            response_format: { enum: ['mp3', 'ogg_opus', 'wav'] },
            speed: { type: ['number', 'null'], minimum: 0.25, maximum: 4 },
            ...COMMON,
        }, ['voice', 'text']),
        output_schema: OBJ({
            audio: STR(8000000),
            mime_type: STR(80),
            voice: STR(80),
            // The voice that read it when the asked one's provider could not (12-05): never silent.
            stand_in: STR(80),
            characters: { type: 'integer', minimum: 1 },
        }, ['audio', 'mime_type', 'voice', 'characters']),
        steps: [{ kind: 'speak', route: 'default.speech' }], cache_mode: 'none',
    },
    {
        key: 'ai.embed', name: 'Embed text', namespace: 'ai',
        // An item may also be {text} or {image: base64} (plan 3.3b, 12-11): with an image the run takes
        // default.image_embedding (CLIP on the shared node), texts and images in one space; at most 8 images.
        input_schema: OBJ({ compat_routing: { type: 'object' }, max_cost_usd: COMMON.max_cost_usd, modality: { enum: ['text', 'image'] }, input: { anyOf: [STR(32000), { type: 'array', minItems: 1, maxItems: 64, items: { anyOf: [
            STR(32000),
            { type: 'object', required: ['text'], additionalProperties: false, properties: { text: STR(32000) } },
            { type: 'object', required: ['image'], additionalProperties: false, properties: { image: { type: 'string', minLength: 4, maxLength: 2796300, pattern: '^(data:image/[a-zA-Z0-9.+-]+;base64,)?[A-Za-z0-9+/=]+$' } } },
        ] }, maxContains: 8, contains: { type: 'object', required: ['image'] }, minContains: 0 }] } }, ['input']),
        output_schema: OBJ({ vectors: { type: 'array', items: { type: 'array', items: { type: 'number' } } }, dimensions: { type: 'integer' } }, ['vectors', 'dimensions']),
        steps: [{ kind: 'embed', route: 'default.embedding' }], cache_mode: 'private',
    },
    {
        // POST /v1/audio/transcriptions (server/api/compat-extra.js): the caller's audio (multipart, a base64
        // data: URL here) spoken to text by the router's transcribe route. The prompt and temperature are the
        // caller's, passed to the provider that supports them; the audio is never kept (retain_input false).
        key: 'ai.transcribe', name: 'Speech-to-text (OpenAI-compatible)', namespace: 'ai',
        input_schema: OBJ({
            audio: OBJ({ data_url: STR(6 * 1024 * 1024), mime: STR(80) }, ['data_url']),
            language: STR(8),
            prompt: STR(1000),
            temperature: { type: ['number', 'null'], minimum: 0, maximum: 1 },
            max_cost_usd: COMMON.max_cost_usd,
        }, ['audio']),
        output_schema: OBJ({
            text: STR(400000),
            language: STR(8),
            floor: { type: 'object', additionalProperties: false, properties: { rule: { type: ['string', 'null'] }, detail: { type: ['string', 'null'] } } },
            segments: { type: 'array', maxItems: 10000, items: OBJ({ start: { type: 'number' }, end: { type: 'number' }, text: STR(10000) }, ['start', 'end', 'text']) },
        }, ['text']),
        steps: [{ kind: 'transcribe', route: 'live.stt' }],
        cache_mode: 'none', metadata: { seed: true, retain_input: false },
    },
    {
        // POST /v1/moderations (server/api/compat-extra.js): the moderation.classify template's fixed
        // classification prompt, under its own key so the caller's text is not kept (retain_input false).
        key: 'ai.moderate', name: 'Moderation (OpenAI-compatible)', namespace: 'ai',
        input_schema: OBJ({ text: STR(8000), context: STR(1000) }, ['text']),
        output_schema: OBJ({
            labels: { type: 'array', maxItems: 8, items: { enum: ['threat', 'minors', 'doxxing', 'harassment', 'spam', 'sexual', 'self_harm', 'none'] } },
            action: { enum: ['allow', 'review', 'block'] },
            severity: { enum: ['none', 'low', 'medium', 'high'] },
            rationale: STR(1000),
            spans: { type: 'array', maxItems: 20, items: OBJ({ quote: STR(500), label: STR(40) }, ['quote', 'label']) },
            citations: CITES,
        }, ['labels', 'action', 'severity']),
        default_route: 'moderation.classify',
        steps: [{ kind: 'llm', template: 'moderation.classify', operation: 'classify', output: 'json', prepare: 'sources', cite: true, params: { max_tokens: 2400, temperature: 0.3 } }],
        cache_mode: 'none', metadata: { seed: true, internal: true, retain_input: false },
    },
    {
        // The OpenAI-compatible endpoint (POST /v1/chat/completions, server/api/openai.js): the caller's Chat Completions
        // request, tools included, passed to an upstream that speaks it; the run keeps its usage, cost and explain but not
        // the prompt (passthrough). The output is the completion's choices.
        key: 'ai.complete', name: 'Chat completion (OpenAI-compatible)', namespace: 'ai',
        input_schema: OBJ({
            // CHECKPOINT D3: an exact id or a dynamic alias, when AI_MODEL_CATALOG is on (server/api/openai.js).
            model: STR(256),
            compat_routing: { type: 'object' },
            messages: { type: 'array', minItems: 1, maxItems: 500, items: { type: 'object', required: ['role'], properties: {
                role: { enum: ['system', 'developer', 'user', 'assistant', 'tool'] },
                content: { anyOf: [{ type: 'string', maxLength: 400000 }, { type: 'array', maxItems: 100 }, { type: 'null' }] },
                name: STR(64), tool_calls: { type: 'array', maxItems: 64 }, tool_call_id: STR(128),
            } } },
            tools: { type: 'array', maxItems: 128, items: { type: 'object', required: ['type', 'function'], properties: { type: { const: 'function' }, function: { type: 'object', required: ['name'], properties: { name: { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,64}$' }, description: STR(4000), parameters: { type: 'object' }, strict: { type: 'boolean' } } } } } },
            tool_choice: { anyOf: [{ enum: ['none', 'auto', 'required'] }, { type: 'object' }] },
            parallel_tool_calls: { type: 'boolean' },
            response_format: { type: 'object' },
            stop: { anyOf: [STR(200), { type: 'array', maxItems: 4, items: STR(200) }, { type: 'null' }] },
            seed: { type: ['integer', 'null'] },
            top_p: { type: ['number', 'null'], minimum: 0, maximum: 1 },
            presence_penalty: { type: ['number', 'null'], minimum: -2, maximum: 2 },
            frequency_penalty: { type: ['number', 'null'], minimum: -2, maximum: 2 },
            files: TURN_FILES,
            output_file: OUTPUT_FILE,
            ...COMMON,
        }, ['messages']),
        output_schema: OBJ({ choices: { type: 'array', minItems: 1, maxItems: 8, items: { type: 'object' } }, system_fingerprint: { type: ['string', 'null'] }, model: { type: ['string', 'null'] }, artifacts: { type: 'array', maxItems: 10, items: { type: 'object' } } }, ['choices']),
        metadata: { passthrough: true },
        steps: [{ kind: 'complete', route: 'default.chat' }], cache_mode: 'none',
    },
    {
        // The Anthropic-compatible endpoint (POST /v1/messages, server/api/messages.js): the caller's Messages API request,
        // tools and streaming included, passed to an upstream that speaks Anthropic's format; the run keeps its usage,
        // cost and explain but not the prompt (passthrough). The output is the message it answered with.
        key: 'ai.messages', name: 'Messages API (Anthropic-compatible)', namespace: 'ai',
        input_schema: OBJ({
            // CHECKPOINT D3: an exact id or a dynamic alias, when AI_MODEL_CATALOG is on (server/api/messages.js).
            model: STR(256),
            compat_routing: { type: 'object' },
            // 12-11 (plan 8.9: hosted Claude Code was refused for everyone, 422 on its first call): Claude Code puts a
            // role "system" message in `messages` (a captured request: /messages/1/role). The engine sends it on as a user
            // turn (normMessages), which every provider takes. A long Claude Code task passes 500 messages and a job
            // with its MCP servers can pass 128 tools: both have room now; tokens and the cost cap still bound a run.
            messages: { type: 'array', minItems: 1, maxItems: 2000, items: { type: 'object', required: ['role'], properties: {
                role: { enum: ['user', 'assistant', 'system'] },
                content: { anyOf: [STR(400000), { type: 'array', maxItems: 500 }, { type: 'null' }] },
            } } },
            system: { anyOf: [STR(400000), { type: 'array', maxItems: 500, items: { type: 'object' } }] },
            tools: { type: 'array', maxItems: 512, items: { type: 'object' } },
            tool_choice: { type: 'object' },
            max_tokens: { type: 'integer', minimum: 1, maximum: 64000 },
            max_cost_usd: { type: ['number', 'string', 'null'] },
            stop_sequences: { type: 'array', maxItems: 8, items: STR(200) },
            temperature: { type: ['number', 'null'], minimum: 0, maximum: 1 },
            top_p: { type: ['number', 'null'], minimum: 0, maximum: 1 },
            top_k: { type: ['integer', 'null'], minimum: 0 },
            metadata: { type: 'object' },
            files: TURN_FILES,
            output_file: OUTPUT_FILE,
        }, ['messages', 'max_tokens']),
        // The upstream's message as Anthropic sends it (12-11: with the anthropic provider on, every real reply was
        // refused "output does not match ai.messages v6": today's responses carry fields this list did not name, and a
        // reply may have no content block, e.g. one that stops at max_tokens while thinking). Fields beyond these pass
        // through; the content array may be empty.
        output_schema: { ...OBJ({
            id: STR(200), type: STR(20), role: STR(20), model: { type: ['string', 'null'] },
            content: { type: 'array', minItems: 0, maxItems: 500, items: { type: 'object' } },
            stop_reason: { type: ['string', 'null'] }, stop_sequence: { type: ['string', 'null'] }, usage: { type: 'object' },
            artifacts: { type: 'array', maxItems: 10, items: { type: 'object' } },
        }, ['content']), additionalProperties: true },
        metadata: { passthrough: true },
        steps: [{ kind: 'messages', route: 'default.messages' }], cache_mode: 'none',
    },
    {
        // Off until AI_IMAGE_MODEL seeds route default.image: without it a run answers 503 route.unavailable.
        key: 'ai.image', name: 'Generate an image', namespace: 'ai',
        input_schema: OBJ({ compat_routing: { type: 'object' }, max_cost_usd: COMMON.max_cost_usd, prompt: STR(4000), size: { type: 'string', pattern: '^[0-9]{3,4}x[0-9]{3,4}$' }, n: { type: 'integer', minimum: 1, maximum: 4 } }, ['prompt']),
        output_schema: OBJ({ images: { type: 'array', minItems: 1, items: OBJ({ b64: { type: ['string', 'null'] }, url: { type: ['string', 'null'] } }) }, count: { type: 'integer', minimum: 1 } }, ['images', 'count']),
        // No cache: several MB of base64 per run, and a fresh image is what a caller asks for.
        steps: [{ kind: 'image', route: 'default.image' }], cache_mode: 'none',
        metadata: {
            creation: {
                id: 'image', product: 'pics', name: 'Make an image', workflow: 'ai.image',
                gives: 'A description of the image, its size and how many you want.',
                returns: 'One to four images.',
                access: { guest: false, signed_in: true, floor_18: false }, costs_coins: true,
                start_url: 'https://openvibe.pics/',
            },
        },
    },
    {
        // POST /v1/audio/translate: one object's segments in one target language, cached per object and
        // language (the input carries object_id + lang + texts; identical repeats hit the service cache).
        key: 'ai.translate', name: 'Translate caption segments (Exchange)', namespace: 'ai',
        input_schema: OBJ({
            object_id: STR(80),
            lang: STR(12),
            source_lang: STR(12),
            texts: { type: 'array', minItems: 1, maxItems: 200, items: STR(2000) },
        }, ['object_id', 'lang', 'texts']),
        output_schema: OBJ({ translations: { type: 'array', minItems: 1, maxItems: 200, items: STR(4000) } }, ['translations']),
        steps: [{ kind: 'llm', template: 'ai.translate-segments', operation: 'generate', output: 'json', prepare: 'ai.translate-segments', postprocess: 'ai.translate-segments', params: { temperature: 0.2 } }],
        cache_mode: 'service', cache_ttl_sec: 30 * 24 * 3600,
    },
    {
        // POST /v1/audio/translate-voice: a line translated for reading aloud (then spoken by ai.speak).
        key: 'ai.translate-line', name: 'Translate a line (voice translation)', namespace: 'ai',
        input_schema: OBJ({ text: STR(4096), to: STR(12), from: STR(12) }, ['text', 'to']),
        output_schema: OBJ({ text: { type: 'string' } }, ['text']),
        steps: [{ kind: 'llm', template: 'ai.translate-line', operation: 'generate', output: 'text', wrap: 'text', params: { temperature: 0.2, timeout_ms: 15000 } }],
        cache_mode: 'none',
    },
    {
        // POST /v1/audio/descriptions (the scene half): notes rewritten as description lines, cached
        // per object and language like ai.translate. The grounded sound cues need no model (the route).
        key: 'ai.describe', name: 'Audio-description lines (Exchange)', namespace: 'ai',
        input_schema: OBJ({
            object_id: STR(80),
            lang: STR(12),
            texts: { type: 'array', minItems: 1, maxItems: 120, items: STR(500) },
        }, ['object_id', 'lang', 'texts']),
        output_schema: OBJ({ lines: { type: 'array', minItems: 1, maxItems: 120, items: STR(200) } }, ['lines']),
        steps: [{ kind: 'llm', template: 'ai.describe', operation: 'generate', output: 'json', prepare: 'ai.describe', postprocess: 'ai.describe', params: { temperature: 0.3, max_tokens: 2000 } }],
        cache_mode: 'service', cache_ttl_sec: 30 * 24 * 3600,
    },
];

module.exports = { templates, workflows };
