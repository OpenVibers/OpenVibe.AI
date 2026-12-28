'use strict';
/**
 * Cap control for a Setup account row (plan item 36, "Set and verify provider spending limits").
 *
 * An account row (Vertex AI: a Google Cloud service account, project and region) can pass its Setup test while no
 * AI provider sends a single call through it. AI's spend caps are held per provider (provider_spend_caps) and per
 * route (task_kind_caps), so an account with no provider has no cap control in AI at all: anything it spends is
 * spent outside AI and only the company's own limits hold it. A healthy test must never be read as cap coverage.
 *
 * A provider is counted when it is switched on and the address the pool calls it at has a host that is one of the row's
 * provider_hosts (or a regional name of one, us-central1-aiplatform.googleapis.com). That address is the owner's own
 * endpoint when one is saved (provider_controls.base_url), else the catalogue row's base_url: the same choice as the
 * pool's adapter() in server/providers/index.js. That a provider exists says only where a cap in AI
 * could be set: it is not a claim that a cap is set, nor that the provider charges this same project.
 * Only names and addresses are read here, never a key.
 */

/** The host of a URL, lower case and without the trailing dot of a fully qualified name, or '' when it is not one. */
function hostOf(url) {
    try { return new URL(String(url || '')).hostname.toLowerCase().replace(/\.$/, ''); } catch { return ''; }
}

/**
 * Where the pool sends a provider's calls: the owner's saved endpoint when there is one, else the catalogue row's
 * base_url (server/providers/index.js adapter()).
 */
function callAddress(provider, control) {
    return control && control.base_url ? control.base_url : provider && provider.base_url;
}

/** True when the host is the account's host or a regional or sub name of it. */
function hostMatches(host, accountHost) {
    const h = String(accountHost || '').toLowerCase();
    if (!host || !h) return false;
    return host === h || host.endsWith('.' + h) || host.endsWith('-' + h);
}

/**
 * What AI can do to hold the account's spend.
 * @param account    a row of setup/hosts ACCOUNTS
 * @param providers  registry.listProviders() rows (key, status, base_url)
 * @param controls   provider_controls rows (provider_key, base_url): the owner's saved endpoints
 * @returns { state: 'none' | 'provider', providers: [key], note, message }: note is short enough to follow a Setup
 *          test's own line (the answer is one line of 200 characters), message is the whole sentence.
 */
function accountCapControl(account, providers = [], controls = []) {
    const name = (account && account.name) || 'This account';
    const where = (account && account.billed_by) || 'the account itself';
    const hosts = (account && account.provider_hosts) || [];
    const saved = new Map((controls || []).filter((c) => c && c.provider_key).map((c) => [c.provider_key, c]));
    const keys = (providers || [])
        .filter((p) => p && p.status === 'active' && hosts.some((h) => hostMatches(hostOf(callAddress(p, saved.get(p.key))), h)))
        .map((p) => p.key)
        .sort();
    if (!keys.length) {
        return {
            state: 'none',
            providers: [],
            note: 'No cap control in AI: no AI provider sends calls here, so no AI spend cap covers it.',
            message: `No cap control in AI: no AI provider sends calls to ${name}, so no spend cap in AI covers it. A working test is not a cap. Any limit has to be set on ${where}.`,
        };
    }
    const list = keys.join(', ');
    return {
        state: 'provider',
        providers: keys,
        note: `AI sends its calls through ${list}; only a cap set there holds them.`,
        message: `AI sends ${name} calls through ${list}. A spend cap in AI holds only what ${keys.length === 1 ? 'that provider sends' : 'those providers send'}, and only if one is set.`,
    };
}

/** The answer when the providers or the saved endpoints could not be read: unknown, never "none" and never a provider. */
const UNKNOWN = Object.freeze({
    state: 'unknown',
    providers: [],
    note: 'AI could not read its providers, so it cannot say whether any AI spend cap covers it.',
    message: 'AI could not read its providers, so it cannot say whether any spend cap in AI covers this account.',
});

/**
 * Read the providers and the owner's saved endpoints, then say what AI can hold of the account's spend. The one reader
 * of both the Setup account test (server/app.js) and the console's spend caps read (server/api/console-data.js), so the
 * two never disagree. Either read failing answers unknown.
 * @param account    a row of setup/hosts ACCOUNTS
 * @param read       { listProviders: () => registry rows, listControls: () => provider_controls rows }
 */
async function readAccountCap(account, { listProviders, listControls }) {
    const providers = await Promise.resolve().then(listProviders).catch(() => null);
    const controls = providers ? await Promise.resolve().then(listControls).catch(() => null) : null;
    if (!Array.isArray(providers) || !Array.isArray(controls)) return { ...UNKNOWN };
    return accountCapControl(account, providers, controls);
}

module.exports = { accountCapControl, readAccountCap, callAddress, hostMatches, hostOf };
