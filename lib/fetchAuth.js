// Who is asking for a non-public note: a signed GET (as Mastodon sends with "authorized fetch"), checked like
// the inbox checks deliveries. The signer may read the note when they wrote it, when it is named in to/cc, or when the note is for
// my followers and the signer follows me. Everyone else gets 404 (ActivityPub 3.2: a server that does not want
// to disclose a private object may answer 404), as Mastodon does.
const httpSignature = require('http-signature');
const crypto = require('crypto');
const client = require('./db');
const { fetchObject, keyBelongsTo } = require('./sign');
const database = 'activitypub';

const FOLLOWERS = 'https://www.sneaas.no/u/trondss/followers';
const list = (value) => [].concat(value || []).map(a => typeof a === 'string' ? a : a?.id).filter(Boolean);

// The actor that signed the request, or null
async function signer(req) {
    if (!req.get('Signature') && !req.get('Authorization')) return null;
    try {
        // Checks that date is signed and not more than five minutes off
        const parsed = httpSignature.parseRequest(req, { headers: ['(request-target)', 'host', 'date'], clockSkew: 300 });
        const keyDocument = await fetchObject(parsed.params.keyId);
        const publicKey = keyDocument?.publicKey;
        if (!publicKey?.owner || !publicKey.publicKeyPem || !keyBelongsTo(parsed.params.keyId, publicKey.owner)) return null;
        const verified = crypto.createVerify('RSA-SHA256')
            .update(parsed.signingString)
            .verify(publicKey.publicKeyPem, parsed.params.signature, 'base64');
        return verified ? publicKey.owner : null;
    } catch {
        return null;
    }
}

async function mayRead(req, note) {
    const actor = await signer(req);
    if (!actor) return false;
    // The author, reading it back in the blog's admin page
    if (actor === note.attributedTo) return true;
    const recipients = [...list(note.to), ...list(note.cc)];
    if (recipients.includes(actor)) return true;
    if (recipients.includes(FOLLOWERS)) {
        return Boolean(await client.db(database).collection('followers').findOne({ id: actor }, { projection: { _id: 1 } }));
    }
    return false;
}

module.exports = { mayRead };
