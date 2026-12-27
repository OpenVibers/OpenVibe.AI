'use strict';
/**
 * Universal offer penalties (plan item 124): one pure function every evidence-based choice applies, so a
 * candidate that cannot hold the request, or serves a heavily quantized build, is priced as less likely to
 * succeed — everywhere, the same way, instead of per-surface judgement.
 *
 * Truncation: when prompt + wanted output exceed the candidate's context window, the effective success
 * chance falls with the overage — 25% per doubling of the excess, capped at a 50% cut. It never reaches
 * zero: a truncated request can still be answered, it is just less likely to be answered well (and the
 * hard context gates upstream still exclude what truly cannot run).
 *
 * Quantization: a declared q4-class build is 0.92, q5-q7 0.95, q8+ 0.98. Unquantized, unknown, and
 * quality-preserving methods (AWQ/GPTQ/GGUF containers without a q4-class level) carry no penalty — an
 * unmeasured fact is never invented as a defect (the same rule fidelity uses: null, never zero).
 *
 * The constants are defaults the owner can override (`routingEvidence.penalties` in config); the shape is
 * the mechanism, the numbers are a recorded starting point, not a verdict on any provider.
 */
const DEFAULTS = { quantMax: 0.92, quantMid: 0.95, quantHigh: 0.98, truncationMaxCut: 0.5, truncationPerDoubling: 0.25 };

function quantFactorOf(quant, cfg = DEFAULTS) {
    if (quant == null) return 1;
    const m = String(quant).toLowerCase().match(/q(\d+(?:\.\d+)?)/);
    if (!m) return 1;
    const n = Number(m[1]);
    if (n <= 4) return cfg.quantMax;
    if (n < 8) return cfg.quantMid;
    return cfg.quantHigh;
}

function offerPenalty({ promptTokens = 0, outputTokens = 0, contextWindow = null, quant = null, config = {} } = {}) {
    const cfg = { ...DEFAULTS, ...(config || {}) };
    const needed = Math.max(0, Number(promptTokens) || 0) + Math.max(0, Number(outputTokens) || 0);
    const limit = Number(contextWindow) || 0;
    let truncation = 1;
    let overageRatio = 1;
    if (needed > 0 && limit > 0 && needed > limit) {
        overageRatio = needed / limit;
        truncation = 1 - Math.min(cfg.truncationMaxCut, cfg.truncationPerDoubling * Math.log2(overageRatio));
    }
    const quantFactor = quantFactorOf(quant, cfg);
    return { multiplier: truncation * quantFactor, truncation, quant: quantFactor, overageRatio };
}

module.exports = { offerPenalty, quantFactorOf, DEFAULTS };
