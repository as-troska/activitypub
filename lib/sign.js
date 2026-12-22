const fs = require('fs');
const crypto = require('crypto');
const { assertSafeUrl, safeFetch } = require('./safeUrl');

const privateKey = fs.readFileSync('private.pem', 'utf8');
const KEY_ID = 'https://www.sneaas.no/u/trondss#main-key';

function signHeaders(method, url, headers) {
    const headerNames = Object.keys(headers).map(name => name.toLowerCase());
    const lines = [`(request-target): ${method} ${url.pathname}${url.search}`];

    for (const name of Object.keys(headers)) {
        lines.push(`${name.toLowerCase()}: ${headers[name]}`);
    }

    const signer = crypto.createSign('sha256');
    signer.update(lines.join('\n'));
    const signature = signer.sign(privateKey, 'base64');

    return `keyId="${KEY_ID}",algorithm="rsa-sha256",headers="(request-target) ${headerNames.join(' ')}",signature="${signature}"`;
}

async function sendSignedRequest(inboxUrl, publicKeyId, body) {
    const url = await assertSafeUrl(inboxUrl);
    const json = JSON.stringify(body);
    const digest = `SHA-256=${crypto.createHash('sha256').update(json).digest('base64')}`;

    const signedHeaders = {
        'Host': url.host,
        'Date': new Date().toUTCString(),
        'Digest': digest,
        'Content-Type': 'application/activity+json'
    };

    const headers = {
        ...signedHeaders,
        'Signature': signHeaders('post', url, signedHeaders),
        'Accept': 'application/activity+json'
    };

    const response = await safeFetch(inboxUrl, {
        method: 'POST',
        headers: headers,
        body: json
    }, 0);

    const logData = `${new Date().toISOString()} POST ${inboxUrl} -> ${response.status} ${body.type} ${body.id}\n`;
    fs.appendFile('outgoingPosts.log', logData, (err) => {
        if (err) {
            console.error(`Failed to log outgoing post: ${err}`);
        }
    });

    return response;
}

// Signed GET, needed for servers running in "authorized fetch"/secure mode
async function signedGet(targetUrl) {
    const url = await assertSafeUrl(targetUrl);

    const signedHeaders = {
        'Host': url.host,
        'Date': new Date().toUTCString()
    };

    return safeFetch(targetUrl, {
        headers: {
            ...signedHeaders,
            'Signature': signHeaders('get', url, signedHeaders),
            'Accept': 'application/activity+json, application/ld+json; profile="https://www.w3.org/ns/activitystreams"'
        }
    }, 0);
}

// Fetch an ActivityPub object, first unsigned, then signed if the server demands it
async function fetchObject(targetUrl) {
    let response = await safeFetch(targetUrl, {
        headers: {
            'Accept': 'application/activity+json, application/ld+json; profile="https://www.w3.org/ns/activitystreams"'
        }
    });

    // Mastodon answers 404 (not 401) for followers-only posts without a signature, so as not to reveal them
    if (response.status === 401 || response.status === 403 || response.status === 404) {
        response = await signedGet(targetUrl);
    }

    if (!response.ok) {
        throw new Error(`Could not fetch ${targetUrl}: HTTP ${response.status}`);
    }

    return response.json();
}

// A key document names its own owner, so anyone could publish a key and claim it is someone else's.
// Only the server the account lives on can speak for it: the key must be served from the same host.
function keyBelongsTo(keyId, owner) {
    try {
        const [key, actor] = [new URL(keyId), new URL(owner)];
        return key.protocol === 'https:' && actor.protocol === 'https:' && key.host === actor.host;
    } catch {
        return false;
    }
}

exports.keyBelongsTo = keyBelongsTo;
exports.KEY_ID = KEY_ID;
exports.sendSignedRequest = sendSignedRequest;
exports.signedGet = signedGet;
exports.fetchObject = fetchObject;
