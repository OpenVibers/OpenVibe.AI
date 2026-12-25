'use strict';

// Keep the terminal status when an adapter extracts prose from a provider envelope.
// A viewer decision needs a complete reply even when the visible fragment is a valid control word.
// A turn that ends by calling a tool is complete: the model finished, and its answer is the call.
const OPENAI_COMPLETE = ['stop', 'tool_calls', 'function_call'];
const ANTHROPIC_COMPLETE = ['end_turn', 'stop_sequence', 'tool_use'];

function openAi(choice) {
    return choice?.message?.refusal || (choice?.finish_reason && !OPENAI_COMPLETE.includes(choice.finish_reason))
        ? { incomplete: true } : {};
}

function anthropic(message) {
    return message?.stop_reason && !ANTHROPIC_COMPLETE.includes(message.stop_reason)
        ? { incomplete: true } : {};
}

function gemini(response) {
    const reason = response?.candidates?.[0]?.finishReason;
    return response?.promptFeedback?.blockReason || (reason && reason !== 'STOP') ? { incomplete: true } : {};
}

function responses(response) {
    const refused = Array.isArray(response.output) && response.output.some(item =>
        item?.status === 'incomplete' || (Array.isArray(item?.content) && item.content.some(part => part?.type === 'refusal')));
    return refused || (response.status && response.status !== 'completed') ? { incomplete: true } : {};
}

// Why a batch answer stopped early, for the customer's item: truncated, refused or stopped for another reason.
function stopOf(reason, { truncated = [], refused = [] } = {}) {
    const why = String(reason || '').slice(0, 40);
    if (!why) return 'truncated or refused';
    if (truncated.includes(why)) return `truncated (${why})`;
    if (refused.some(r => why.includes(r))) return `refused (${why})`;
    return `stopped early (${why})`;
}

const stopReason = {
    openAi: (choice) => (choice?.message?.refusal ? 'refused (refusal)' : stopOf(choice?.finish_reason, { truncated: ['length'], refused: ['content_filter'] })),
    anthropic: (message) => stopOf(message?.stop_reason, { truncated: ['max_tokens'], refused: ['refusal'] }),
    gemini: (response) => (response?.promptFeedback?.blockReason ? `refused (${String(response.promptFeedback.blockReason).slice(0, 40)})`
        : stopOf(response?.candidates?.[0]?.finishReason, { truncated: ['MAX_TOKENS'], refused: ['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED', 'SPII'] })),
};

module.exports = { openAi, anthropic, gemini, responses, stopReason };
