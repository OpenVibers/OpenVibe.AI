'use strict';

const SCENE_HOOK = 'live.stream.describe_frame';
const sceneTagProperties = {
    scene_tags: { type: ['array', 'null'], items: { type: 'string', pattern: '\\S' } },
    scene_tags_status: { type: 'string', enum: ['valid', 'missing', 'malformed', 'truncated'] },
};

/** Released/owner-pinned workflow schemas must accept the code-defined hook's optional fields too. */
function sceneTagOutputSchema(key, steps, schema) {
    if (key !== SCENE_HOOK || !Array.isArray(steps) || steps.at(-1)?.postprocess !== SCENE_HOOK || schema?.type !== 'object') return schema;
    return { ...schema, properties: { ...schema.properties, ...sceneTagProperties } };
}

/** Count the top-level tags key, not key-like strings nor nested keys. Only used for valid JSON. */
function countTagKeys(json) {
    let depth = 0;
    let count = 0;
    for (let i = 0; i < json.length; i++) {
        const c = json[i];
        if (c === '{' || c === '[') depth++;
        else if (c === '}' || c === ']') depth--;
        else if (c === '"') {
            const start = i++;
            while (json[i] !== '"') i += json[i] === '\\' ? 2 : 1;
            if (depth === 1 && /^\s*:/.test(json.slice(i + 1)) && JSON.parse(json.slice(start, i + 1)) === 'tags') count++;
        }
    }
    return count;
}

const TRUNCATED = new Set(['length', 'max_tokens', 'max_output_tokens', 'max_completion_tokens', 'model_context_window_exceeded', 'incomplete']);
function sceneTags(result) {
    const unknown = (status) => ({ scene_tags: null, scene_tags_status: status });
    const reason = typeof result.finishReason === 'string' ? result.finishReason.toLowerCase() : '';
    if (TRUNCATED.has(reason)) return unknown('truncated');
    if (reason === 'content_filter' || reason === 'refusal') return unknown('malformed');
    if (typeof result.text !== 'string' || !result.text.trim()) return unknown('missing');
    let source = result.text.trim();
    if (/^```(?:json)?[^\S\r\n]*(?:\r?\n|$)/i.test(source)) {
        const fenced = /^```(?:json)?[^\S\r\n]*\r?\n([\s\S]*?)\r?\n```[^\S\r\n]*$/i.exec(source);
        if (!fenced) return unknown(/\r?\n```/.test(source) ? 'malformed' : 'truncated');
        source = fenced[1].trim();
    }
    let parsed;
    try {
        parsed = JSON.parse(source);
    } catch (error) {
        // A name clipped mid-string or a document cut before its closing delimiters is different
        // from invalid content in the middle; neither is repaired as new scene evidence.
        const at = /\bat position (\d+)\b/.exec(error.message);
        const atEnd = /^Unexpected end of JSON input/.test(error.message) || (at && Number(at[1]) === source.length);
        return unknown(atEnd ? 'truncated' : 'malformed');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return unknown('malformed');
    if (!Object.hasOwn(parsed, 'tags')) return unknown('missing');
    if (countTagKeys(source) !== 1 || !Array.isArray(parsed.tags)
        || parsed.tags.some((tag) => typeof tag !== 'string' || !tag.replace(/[\u0000-\u001f\u007f]/g, ' ').trim())) return unknown('malformed');
    return { scene_tags: parsed.tags, scene_tags_status: 'valid' };
}

module.exports = { SCENE_HOOK, sceneTagProperties, sceneTagOutputSchema, sceneTags };
