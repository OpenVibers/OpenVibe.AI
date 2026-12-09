'use strict';
/**
 * The HTTP Basic header for a key that is "login:password" (12-08: DataForSEO's key was saved as the base64 of
 * login:password, ready to send, and encoding it again made a 401 though the key was good). A value that is already the
 * base64 of a "login:password" pair is sent as it is; anything else is encoded, as before.
 *
 *   basicAuthOf('ada@example.com:s3cret')            → 'Basic YWRhQGV4YW1wbGUuY29tOnMzY3JldA=='
 *   basicAuthOf('YWRhQGV4YW1wbGUuY29tOnMzY3JldA==')  → the same
 */
function basicAuthOf(key) {
    const k = String(key == null ? '' : key).trim();
    if (!k.includes(':') && k.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(k)) {
        const decoded = Buffer.from(k, 'base64').toString('utf8');
        // a real pair, printable, and the exact encoding of it (so an ordinary key that happens to be valid base64 is not mistaken)
        if (decoded.includes(':') && /^[\x20-\x7e]+$/.test(decoded) && Buffer.from(decoded, 'utf8').toString('base64') === k) return `Basic ${k}`;
    }
    return `Basic ${Buffer.from(k, 'utf8').toString('base64')}`;
}

module.exports = { basicAuthOf };
