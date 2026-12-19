// Posts from the accounts I follow, for the timeline on the blog's admin page.
// Mastodon sends Notes, BookWyrm sends Articles (reviews) and Notes to non-BookWyrm followers,
// and its own types (Review, Comment, Quotation, GeneratedNote) in its outbox.
const client = require('./db');
const { fetchObject } = require('./sign');
const database = 'activitypub';

const ME = 'https://www.sneaas.no/u/trondss';
const PUBLIC = ['https://www.w3.org/ns/activitystreams#Public', 'as:Public', 'Public'];
const TYPES = new Set(['Note', 'Article', 'Page', 'Question', 'Review', 'Comment', 'Quotation', 'GeneratedNote']);

function notes() {
    return client.db(database).collection('notes');
}

function isPublic(object) {
    return [].concat(object.to || [], object.cc || []).some(address => PUBLIC.includes(address));
}

function escapeHtml(text) {
    return String(text).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

// A post worth showing: a known type, not a reply, written by the one who sent it
function accepts(object, actor) {
    return Boolean(object && typeof object === 'object' && TYPES.has(object.type) && !object.inReplyTo &&
        typeof object.id === 'string' && (!actor || object.attributedTo === actor));
}

// Stores a post once. Articles and reviews get their title in front of the text, so it is not lost.
async function store(object) {
    const doc = { ...object };
    delete doc._id;
    if (typeof doc.name === 'string' && doc.name && doc.type !== 'Note') {
        doc.content = `<p><strong>${escapeHtml(doc.name)}</strong></p>${doc.content || ''}`;
    }
    await notes().updateOne({ id: doc.id }, { $setOnInsert: doc }, { upsert: true });
}

// The latest public posts from an account's outbox, so the timeline is not empty until they post again.
async function backfill(actorId, limit = 20) {
    if (typeof actorId !== 'string' || !actorId.startsWith('https://') || actorId === ME) return 0;
    const actor = await fetchObject(actorId);
    if (typeof actor.outbox !== 'string') return 0;

    const outbox = await fetchObject(actor.outbox);
    let page = outbox.orderedItems || outbox.items ? outbox : outbox.first;
    if (typeof page === 'string') page = await fetchObject(page);
    const items = (page?.orderedItems || page?.items || []).slice(0, limit);

    let stored = 0;
    for (const item of items) {
        if (item?.type !== 'Create' || typeof item.object !== 'object') continue;
        if (!accepts(item.object, actorId) || !isPublic(item.object)) continue;
        await store(item.object);
        stored++;
    }
    return stored;
}

async function backfillAll() {
    const following = await client.db(database).collection('following').find({}, { projection: { id: 1 } }).toArray();
    const result = {};
    for (const { id } of following) {
        try {
            result[id] = await backfill(id);
        } catch (err) {
            result[id] = `failed: ${err.message}`;
        }
    }
    return result;
}

module.exports = { accepts, store, backfill, backfillAll, TYPES };
