'use strict';
/**
 * Transfer limits for the public reads (plan 238): the Exchange catalogue and its other public lists, the
 * measured metrics and the prices. Two bounds, and normal reads stay as they were:
 *
 *   - The largest page: a reader who pages (?limit=, ?cursor=) asks for at most MAX_PAGE rows, in key order
 *     (the slug), the cursor naming the last key sent. A larger or malformed page is a 422, never quietly a
 *     different page. A reader who does not page gets the full answer, in its own order, as before.
 *   - The largest answer: a 2xx JSON answer longer than the ceiling (8 MiB by default,
 *     AI_PUBLIC_MAX_ANSWER_BYTES) is not sent. The reader gets a 503 problem that says how to ask for less,
 *     and the log names the route and its size, so the operator sees the list outgrow its bound. Today's
 *     largest public answer (the directory) is about 0.6 MiB.
 *
 *   r.get('/x', conditional(), bounded({ maxBytes, log, hint }), handler)   // after conditional(): checked first
 */
const { http } = require('openvibe-contracts');
const { AiError } = require('./util');

const MAX_PAGE = 500;
const DEFAULT_PAGE = 100;
const MAX_ANSWER_BYTES = 8 * 1024 * 1024;

const given = (v) => v !== undefined && v !== null && v !== '';

/** The cursor of the page after the row with this key: opaque to the reader (base64url of the key). */
const cursorOf = (key) => Buffer.from(String(key), 'utf8').toString('base64url');

/**
 * ?limit= and ?cursor= → { limit, after, cursor }, or null when the reader asks for the whole list. `after` is the
 * key of the last row of the page before (null on the first page). A repeated, non-numeric, zero or over-MAX_PAGE
 * limit, or a cursor that is not one this service gave, is a 422.
 */
function pageOf(query = {}) {
    if (!given(query.limit) && !given(query.cursor)) return null;
    const fail = (detail) => { throw new AiError(422, 'exchange.page_invalid', detail); };
    let limit = DEFAULT_PAGE;
    if (given(query.limit)) {
        if (typeof query.limit !== 'string' || !/^\d{1,4}$/.test(query.limit)) fail(`limit must be a whole number from 1 to ${MAX_PAGE}`);
        limit = Number(query.limit);
        if (limit < 1 || limit > MAX_PAGE) fail(`limit must be a whole number from 1 to ${MAX_PAGE}`);
    }
    let after = null;
    if (given(query.cursor)) {
        const bad = 'cursor must be the next_cursor of the page before';
        if (typeof query.cursor !== 'string' || !/^[A-Za-z0-9_-]{1,1024}$/.test(query.cursor)) fail(bad);
        after = Buffer.from(query.cursor, 'base64url').toString('utf8');
        if (!after || cursorOf(after) !== query.cursor) fail(bad);
    }
    return { limit, after, cursor: after === null ? null : query.cursor };
}

/**
 * One page of a list: its rows and the cursor of the next page (null on the last one). A page is in the order of
 * the rows' keys (unique), and the cursor names the last key sent, never a position: a list whose order moves
 * between two pages (the catalogue sorts by live traffic) neither repeats a row nor skips one that was there all along.
 */
function pageList(rows, { limit, after }, keyOf = (row) => row.slug) {
    const keyed = rows.map((row) => [String(keyOf(row)), row]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const rest = after === null || after === undefined ? keyed : keyed.filter(([k]) => k > after);
    const page = rest.slice(0, limit);
    return { rows: page.map(([, row]) => row), next_cursor: rest.length > limit ? cursorOf(page[page.length - 1][0]) : null };
}

/** Middleware: refuse to send a 2xx JSON answer to GET or HEAD longer than maxBytes. */
function bounded({ maxBytes = MAX_ANSWER_BYTES, log = console, hint = 'Ask for a page with ?limit= and ?cursor= where the list has them, or narrow it with its filters.' } = {}) {
    return function boundedJson(req, res, next) {
        if (req.method !== 'GET' && req.method !== 'HEAD') return next();
        const json = res.json.bind(res);
        res.json = (body) => {
            if (res.statusCode < 200 || res.statusCode >= 300) return json(body);
            const text = JSON.stringify(body);
            const bytes = text === undefined ? 0 : Buffer.byteLength(text);
            if (bytes <= maxBytes) return json(body);
            (log.warn || log.log).call(log, `[transfer] ${req.method} ${String(req.path).slice(0, 200)}: a ${bytes}-byte answer is over the ${maxBytes}-byte limit and was not sent`);
            res.removeHeader('ETag');
            res.set('Cache-Control', 'no-store');
            http.sendProblem(res, 503, 'exchange.answer_too_large', {
                detail: `This answer is larger than this service sends at once. ${hint}`, ctx: req.ov,
                extra: { max_bytes: maxBytes },
            });
            return res;
        };
        return next();
    };
}

module.exports = { bounded, pageOf, pageList, cursorOf, MAX_PAGE, DEFAULT_PAGE, MAX_ANSWER_BYTES };
