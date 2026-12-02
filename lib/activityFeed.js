// Internal feed of what has happened to the account: follows, likes, boosts, replies, quotes, mentions,
// and notes from accounts I follow. Used by the blog's admin page and private RSS feed.
// Only reachable on localhost (nginx does not route /intern/), and protected by the outbox password.
const crypto = require('crypto');
const client = require('./db');
const database = 'activitypub';

const ME = 'https://www.sneaas.no/u/trondss';
const MY_PREFIX = `${ME}/`;

function time(doc) {
    return doc._id.getTimestamp().toISOString();
}

function objectId(value) {
    return typeof value === 'string' ? value : value?.id;
}

function isAuthorized(req) {
    const given = String(req.get('Authorization') || '').replace(/^Bearer /, '');
    const expected = process.env.PASSWORD || '';
    return expected.length > 0 &&
        given.length === expected.length &&
        crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

async function getFeed(req, res) {
    if (!isAuthorized(req)) {
        res.sendStatus(401);
        return;
    }

    try {
        const db = client.db(database);
        const limit = Math.min(parseInt(req.query.limit) || 100, 500);
        const newest = (collection, filter = {}) =>
            db.collection(collection).find(filter).sort({ _id: -1 }).limit(limit).toArray();

        const [follows, likes, announces, replies, quotes, accepts, notes] = await Promise.all([
            newest('followActivities', { object: ME }),
            newest('like', { object: { $regex: `^${MY_PREFIX}` } }),
            newest('announce', { object: { $regex: `^${MY_PREFIX}` } }),
            newest('comment', { inReplyTo: { $regex: `^${MY_PREFIX}` } }),
            newest('quoteauthorization'),
            newest('accept', { 'object.type': 'QuoteRequest' }),
            newest('notes', { attributedTo: { $ne: ME } })
        ]);

        const quoteActors = new Map(accepts.map(accept => [accept.result, accept.object?.actor]));

        const events = [
            ...follows.map(doc => ({ type: 'follow', time: time(doc), actor: doc.actor })),
            ...likes.map(doc => ({ type: 'like', time: time(doc), actor: doc.actor, target: objectId(doc.object) })),
            ...announces.map(doc => ({ type: 'boost', time: time(doc), actor: doc.actor, target: objectId(doc.object) })),
            ...replies.map(doc => ({
                type: 'reply', time: time(doc), actor: doc.attributedTo, target: doc.inReplyTo,
                id: doc.id, url: typeof doc.url === 'string' ? doc.url : doc.id, content: doc.content || ''
            })),
            ...quotes.map(doc => ({
                type: 'quote', time: time(doc), actor: quoteActors.get(doc.id) || null,
                target: doc.interactionTarget, url: doc.interactingObject
            })),
            ...notes.map(doc => {
                const mentionsMe = [].concat(doc.tag || []).some(tag => tag?.type === 'Mention' && tag.href === ME);
                return {
                    type: mentionsMe ? 'mention' : 'note', time: time(doc), actor: doc.attributedTo,
                    id: doc.id, url: typeof doc.url === 'string' ? doc.url : doc.id, content: doc.content || '',
                    summary: doc.summary || null
                };
            })
        ];

        events.sort((a, b) => b.time.localeCompare(a.time));
        res.json(events.slice(0, limit));
    } catch (err) {
        console.error(err);
        res.status(500).send('Internal server error');
    }
}

exports.getFeed = getFeed;
