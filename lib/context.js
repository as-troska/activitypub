// Conversation context (FEP-7888): every note says which conversation it belongs to.
// A note that starts a thread owns its conversation, served at <note>/context as a collection of the
// note and all public replies further down. A reply joins the conversation of the post it answers,
// when that is known; otherwise it has no context, which is allowed.
const client = require('./db');
const { fetchObject } = require('./sign');
const database = 'activitypub';

const ACTOR = 'https://www.sneaas.no/u/trondss';
const NOTES = `${ACTOR}/notes/`;
const PUBLIC_ADDRESSES = ['https://www.w3.org/ns/activitystreams#Public', 'as:Public', 'Public'];
const MAX_DEPTH = 20;
const MAX_ITEMS = 1000;

function https(value) {
    return typeof value === 'string' && value.startsWith('https://') ? value : null;
}

function idOf(value) {
    return typeof value === 'string' ? value : value?.id;
}

async function ownNote(id) {
    const create = await client.db(database).collection('create').findOne({ 'object.id': id }, { projection: { object: 1 } });
    return create?.object || null;
}

// The context of a note. With fetch, a parent this server has not seen is fetched from its server.
async function contextFor(note, { fetch = false } = {}, depth = 0) {
    if (!note || depth > MAX_DEPTH) return null;
    if (https(note.context)) return note.context;

    const parentId = https(idOf(note.inReplyTo));
    if (!parentId) {
        // Only my own notes start a conversation here; a remote post without a context has none we know
        return typeof note.id === 'string' && note.id.startsWith(NOTES) ? `${note.id}/context` : null;
    }

    if (parentId.startsWith(NOTES)) {
        return contextFor(await ownNote(parentId), { fetch }, depth + 1);
    }

    const stored = await client.db(database).collection('comment').findOne({ id: parentId }, { projection: { _id: 0, id: 1, context: 1, inReplyTo: 1 } });
    if (stored) {
        if (https(stored.context)) return stored.context;
        // A reply in a thread that starts with one of my notes, from a server that does not send a context
        return contextFor({ id: stored.id, inReplyTo: stored.inReplyTo }, { fetch: false }, depth + 1);
    }

    if (fetch) {
        try {
            const parent = await fetchObject(parentId);
            if (https(parent?.context)) return parent.context;
        } catch (err) {
            console.error(`Context: could not fetch ${parentId}: ${err.message}`);
        }
    }
    return null;
}

// GET /u/trondss/notes/:uuid/context: the conversation that starts with the note, oldest first
async function serve(req, res) {
    try {
        const rootId = `${NOTES}${req.params.uuid}`;
        const root = await ownNote(rootId);
        if (!root || root.inReplyTo || (root.context && root.context !== `${rootId}/context`)) {
            res.status(404).send('Not found');
            return;
        }

        const comments = client.db(database).collection('comment');
        const items = [{ id: rootId, published: root.published }];
        const seen = new Set([rootId]);
        let frontier = [rootId];
        for (let depth = 0; depth < MAX_DEPTH && frontier.length > 0 && items.length < MAX_ITEMS; depth++) {
            const found = await comments.find({
                inReplyTo: { $in: frontier },
                $or: [{ to: { $in: PUBLIC_ADDRESSES } }, { cc: { $in: PUBLIC_ADDRESSES } }]
            }, { projection: { _id: 0, id: 1, published: 1 } }).toArray();
            const fresh = found.filter(reply => https(reply.id) && !seen.has(reply.id));
            fresh.forEach(reply => seen.add(reply.id));
            items.push(...fresh);
            frontier = fresh.map(reply => reply.id);
        }
        items.sort((a, b) => String(a.published).localeCompare(String(b.published)));
        const orderedItems = items.slice(0, MAX_ITEMS).map(item => item.id);

        res.setHeader('Content-Type', 'application/activity+json');
        res.send(JSON.stringify({
            '@context': 'https://www.w3.org/ns/activitystreams',
            id: `${rootId}/context`,
            type: 'OrderedCollection',
            attributedTo: ACTOR,
            totalItems: orderedItems.length,
            orderedItems
        }));
    } catch (err) {
        console.error(err);
        res.status(500).send('Server Error');
    }
}

exports.contextFor = contextFor;
exports.serve = serve;
