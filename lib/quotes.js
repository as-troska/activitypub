// Quoting other people's posts (FEP-044f, as Mastodon 4.5+ does it). My note names the post in `quote`, and a
// QuoteRequest goes to its author. When their server answers with Accept, the note gets their stamp
// (quoteAuthorization) and an Update goes out, so other servers show the quoted post inside mine.
const client = require('./db');
const { fetchObject } = require('./sign');
const { visibilityOf } = require('./visibility');
const database = 'activitypub';

const ACTOR = 'https://www.sneaas.no/u/trondss';
const PUBLIC_ADDRESSES = ['https://www.w3.org/ns/activitystreams#Public', 'as:Public', 'Public'];

const https = (value) => typeof value === 'string' && value.startsWith('https://') ? value : null;
const idOf = (value) => typeof value === 'string' ? value : value?.id;
const requests = () => client.db(database).collection('quoterequest');

function host(url) {
    try {
        return new URL(url).host;
    } catch {
        return null;
    }
}

function escapeHtml(text) {
    return String(text).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

// Whether the post's policy lets me ask to quote it. Posts without a policy (other software) say nothing about it.
function mayQuote(object, author, following) {
    if (author === ACTOR) return true;
    const policy = object.interactionPolicy?.canQuote;
    if (!policy) return true;
    const allowed = [policy.automaticApproval, policy.manualApproval, policy.always, policy.approvalRequired]
        .flatMap(value => [].concat(value || [])).map(idOf).filter(Boolean);
    return allowed.some(entry => PUBLIC_ADDRESSES.includes(entry) || entry === ACTOR ||
        (entry.endsWith('/followers') && following) || entry.endsWith('/following'));
}

// The post to quote: { id, url, author }, or { error } saying why it cannot be quoted
async function resolve(id) {
    if (!https(id)) return { error: 'invalid' };
    const db = client.db(database);
    const own = await db.collection('create').findOne({ 'object.id': id });
    let object = own?.object;
    if (!object) {
        try {
            object = await fetchObject(id);
        } catch (err) {
            console.error(`Quote: could not fetch ${id}: ${err.message}`);
            return { error: 'not found' };
        }
    }
    const author = https(idOf([].concat(object?.attributedTo || [])[0]));
    if (!https(object?.id) || host(object.id) !== host(id) || !author || host(author) !== host(object.id)) return { error: 'not found' };
    if (!['public', 'unlisted'].includes(visibilityOf(object))) return { error: 'not public' };
    const following = Boolean(await db.collection('following').findOne({ id: author }, { projection: { _id: 1 } }));
    if (!mayQuote(object, author, following)) return { error: 'not allowed' };
    const url = [].concat(object.url || []).map(u => https(typeof u === 'string' ? u : u?.href)).find(Boolean);
    return { id: object.id, url: url || object.id, author };
}

// The quote on my note, with the older names other software reads, and a link for those that show neither
function addQuote(note, quoted) {
    note.quote = quoted.id;
    note.quoteUri = quoted.id;
    note._misskey_quote = quoted.id;
    const url = escapeHtml(quoted.url);
    note.content = `<p class="quote-inline">RE: <a href="${url}">${url}</a></p>${note.content}`;
}

// Remembers the request, so the answer can be matched to the note and the author
async function remember(request, noteId, author) {
    await requests().insertOne({ id: request.id, type: request.type, actor: ACTOR, object: request.object, instrument: noteId, author });
}

// The note a QuoteRequest of mine was about, when the answer comes from the author I asked
async function answered(requestId, actor) {
    return https(requestId) ? requests().findOne({ id: requestId, author: actor }) : null;
}

async function setAuthorization(request, authorization) {
    await requests().updateOne({ id: request.id }, authorization ? { $set: { authorization } } : { $unset: { authorization: '' } });
    const field = 'object.quoteAuthorization';
    await client.db(database).collection('create').updateOne({ 'object.id': request.instrument },
        authorization ? { $set: { [field]: authorization } } : { $unset: { [field]: '' } });
}

async function byAuthorization(authorization, actor) {
    return https(authorization) ? requests().findOne({ authorization, author: actor }) : null;
}

async function forget(noteId) {
    await requests().deleteMany({ instrument: noteId });
}

module.exports = { resolve, addQuote, mayQuote, remember, answered, setAuthorization, byAuthorization, forget, host };
