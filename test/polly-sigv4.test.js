'use strict';
// Amazon Polly refused every request from AI with "The request signature we calculated does not match" (12-05):
// the canonical request had no signed-headers line. Check the signature against SigV4 written out step by step.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { pollyHeaders } = require('../server/providers/speech');

const sha = (x) => crypto.createHash('sha256').update(x).digest('hex');
const hmac = (k, x) => crypto.createHmac('sha256', k).update(x).digest();
const region = 'us-east-2';
const accessKey = 'AKIDEXAMPLE';
const secretKey = 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY';
const body = JSON.stringify({ OutputFormat: 'mp3', Text: 'OpenVibe is ready.', TextType: 'text', VoiceId: 'Joanna', Engine: 'neural' });

const { host, headers } = pollyHeaders({ region, accessKey, secretKey, body });
assert.equal(host, 'polly.us-east-2.amazonaws.com');
const amz = headers['x-amz-date'];
const date = amz.slice(0, 8);
const canonical = [
    'POST', '/v1/speech', '',
    `content-type:application/json\nhost:${host}\nx-amz-date:${amz}\n`,
    'content-type;host;x-amz-date',
    sha(body),
].join('\n');
const scope = `${date}/${region}/polly/aws4_request`;
const toSign = ['AWS4-HMAC-SHA256', amz, scope, sha(canonical)].join('\n');
const key = hmac(hmac(hmac(hmac(`AWS4${secretKey}`, date), region), 'polly'), 'aws4_request');
const expected = `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=content-type;host;x-amz-date, Signature=${crypto.createHmac('sha256', key).update(toSign).digest('hex')}`;
assert.equal(headers.Authorization, expected, 'the SigV4 signature covers the signed header names');
console.log('polly sigv4: the canonical request has its signed-headers line: passed');
