// Internal feed of what has happened to the account: follows, likes, boosts, replies, quotes, mentions,
// and notes from accounts I follow. Used by the blog's admin page and private RSS feed.
// Only reachable on localhost (nginx does not route /intern/), and protected by the outbox password.
const crypto = require('crypto');
const { visibilityOf } = require('./visibility');
const client = require('./db');
const database = 'activitypub';

const ME = 'https://www.sneaas.no/u/trondss';
const MY_PREFIX = `${ME}/`;

function time(doc) {
    return doc._id.getTimestamp().toISOString();
}

function publishedTime(doc) {
    const published = new Date(doc.published);
    return Number.isNaN(published.getTime()) ? time(doc) : published.toISOString();
}

// Images and videos attached to a post (Pixelfed, Mastodon), only https
function media(doc) {
    return [].concat(doc.attachment || []).map(a => {
        const url = typeof a?.url === 'string' ? a.url : [].concat(a?.url || []).map(u => u?.href || u).find(u => typeof u === 'string');
        const type = String(a?.mediaType || '');
        if (typeof url !== 'string' || !url.startsWith('https://')) return null;
        if (!type.startsWith('image/') && !type.startsWith('video/') && a?.type !== 'Image') return null;
        return { url, type: type || 'image/jpeg', alt: typeof a.name === 'string' ? a.name : '' };
    }).filter(Boolean).slice(0, 4);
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

// Public replies to any of the given objects, and replies to those, for threads the blog shows that
// start outside this server (for example under a quote on mastodon.social)
async function getReplies(req, res) {
    if (!isAuthorized(req)) {
        res.sendStatus(401);
        return;
    }

    try {
        const publicAddresses = ['https://www.w3.org/ns/activitystreams#Public', 'as:Public', 'Public'];
        const comments = client.db(database).collection('comment');
        const found = [];
        const seen = new Set();
        let frontier = [].concat(req.query.id || []).map(String).filter(id => id.startsWith('https://')).slice(0, 200);
        for (let depth = 0; depth < 6 && frontier.length > 0; depth++) {
            const replies = await comments.find({
                inReplyTo: { $in: frontier },
                $or: [{ to: { $in: publicAddresses } }, { cc: { $in: publicAddresses } }]
            }, { projection: { _id: 0 } }).toArray();
            const fresh = replies.filter(reply => !seen.has(reply.id));
            fresh.forEach(reply => seen.add(reply.id));
            found.push(...fresh);
            frontier = fresh.map(reply => reply.id);
        }
        res.json(found);
    } catch (err) {
        console.error(err);
        res.status(500).send('Internal server error');
    }
}

// The post a post quotes. In BookWyrm's Quotation `quote` is the quoted text, not an address.
function quoteOf(doc) {
    return [doc.quote, doc.quoteUri, doc._misskey_quote, doc.quoteUrl].map(objectId)
        .find(value => typeof value === 'string' && value.startsWith('https://')) || null;
}

// A post from the timeline as an event in the feed
function noteEvent(doc) {
    const mentionsMe = [].concat(doc.tag || []).some(tag => tag?.type === 'Mention' && tag.href === ME);
    return {
        // Posts fetched from an outbox after following are older than when they were stored
        type: mentionsMe ? 'mention' : 'note', time: publishedTime(doc), actor: doc.attributedTo,
        id: doc.id, url: typeof doc.url === 'string' ? doc.url : doc.id, content: doc.content || '',
        summary: doc.summary || null,
        objectType: doc.type, name: typeof doc.name === 'string' ? doc.name : null,
        rating: Number(doc.rating) || null, book: doc.book || null, media: media(doc),
        visibility: visibilityOf(doc), quote: quoteOf(doc)
    };
}

// Posts with a hashtag from the accounts I follow, already stored here: ?tagg=name&for=ISO time, newest first
async function getTag(req, res) {
    if (!isAuthorized(req)) {
        res.sendStatus(401);
        return;
    }
    const tag = String(req.query.tagg || '').replace(/^#/, '');
    if (!/^[\p{L}\p{N}_]{1,100}$/u.test(tag)) {
        res.status(400).json({ error: 'Invalid tag' });
        return;
    }
    try {
        const filter = {
            attributedTo: { $ne: ME },
            // Only letters, digits and _ (checked above), so the tag needs no escaping in the expression
            tag: { $elemMatch: { type: 'Hashtag', name: { $regex: `^#${tag}$`, $options: 'i' } } }
        };
        const before = new Date(String(req.query.for || ''));
        if (!Number.isNaN(before.getTime())) filter.published = { $lt: before.toISOString() };
        const limit = Math.min(parseInt(req.query.limit) || 20, 100);
        const docs = await client.db(database).collection('notes').find(filter).sort({ published: -1 }).limit(limit).toArray();
        res.json(docs.map(noteEvent));
    } catch (err) {
        console.error(err);
        res.status(500).send('Internal server error');
    }
}

// The posts the notifications are about (my own, or someone's in a thread), by id, so the blog can show which one it was
async function targetPosts(db, ids) {
    const [mine, others] = await Promise.all([
        db.collection('create').find({ 'object.id': { $in: ids } }, { projection: { object: 1 } }).toArray(),
        db.collection('comment').find({ id: { $in: ids } }).toArray()
    ]);
    return new Map([...others, ...mine.map(doc => doc.object)].map(post => [post.id, {
        content: typeof post.content === 'string' ? post.content : '',
        summary: post.summary || null,
        name: typeof post.name === 'string' ? post.name : null,
        media: media(post),
        own: post.attributedTo === ME,
        isReply: Boolean(post.inReplyTo)
    }]));
}

async function getFeed(req, res) {
    if (!isAuthorized(req)) {
        res.sendStatus(401);
        return;
    }

    try {
        const db = client.db(database);
        const limit = Math.min(parseInt(req.query.limit) || 100, 500);
        // ?vis=varsel: only what concerns me, so posts from everyone I follow do not push it out of the feed
        const onlyNotifications = req.query.vis === 'varsel';
        const newest = (collection, filter = {}, sort = { _id: -1 }) =>
            db.collection(collection).find(filter).sort(sort).limit(limit).toArray();

        const [follows, likes, announces, replies, quotes, accepts, notes, mine] = await Promise.all([
            newest('followActivities', { object: ME }),
            newest('like', { object: { $regex: `^${MY_PREFIX}` } }),
            newest('announce', { actor: { $ne: ME }, object: { $regex: `^${MY_PREFIX}` } }),
            // Replies to my notes, and replies further down a thread that mention me. Not my own.
            newest('comment', {
                attributedTo: { $ne: ME },
                $or: [{ inReplyTo: { $regex: `^${MY_PREFIX}` } }, { 'tag.type': 'Mention', 'tag.href': ME }]
            }),
            newest('quoteauthorization'),
            newest('accept', { 'object.type': 'QuoteRequest' }),
            // By when they were published, not when they came in: following someone fetches their older posts,
            // which would otherwise push the newest posts out of the feed
            newest('notes', {
                attributedTo: { $ne: ME },
                ...(onlyNotifications && { tag: { $elemMatch: { type: 'Mention', href: ME } } })
            }, { published: -1 }),
            // My own posts written in Admin, so the timeline is like Mastodon's home
            onlyNotifications ? [] : newest('create', { composed: true }, { published: -1 })
        ]);

        const quoteActors = new Map(accepts.map(accept => [accept.result, accept.object?.actor]));

        const events = [
            ...follows.map(doc => ({ type: 'follow', time: time(doc), actor: doc.actor })),
            ...likes.map(doc => ({ type: 'like', time: time(doc), actor: doc.actor, target: objectId(doc.object) })),
            ...announces.map(doc => ({ type: 'boost', time: time(doc), actor: doc.actor, target: objectId(doc.object) })),
            ...replies.map(doc => ({
                type: 'reply', time: time(doc), actor: doc.attributedTo, target: doc.inReplyTo,
                id: doc.id, url: typeof doc.url === 'string' ? doc.url : doc.id, content: doc.content || '',
                visibility: visibilityOf(doc)
            })),
            ...quotes.map(doc => ({
                type: 'quote', time: time(doc), actor: quoteActors.get(doc.id) || null,
                target: doc.interactionTarget, url: doc.interactingObject
            })),
            // A mention can arrive long after it was written, so the notifications go by when it came in
            ...notes.map(doc => onlyNotifications ? { ...noteEvent(doc), received: time(doc) } : noteEvent(doc)),
            ...mine.map(doc => ({ ...noteEvent(doc.object), own: true }))
        ];

        const when = event => event.received || event.time;
        events.sort((a, b) => when(b).localeCompare(when(a)));
        const feed = events.slice(0, limit);

        if (onlyNotifications) {
            // The posts I have replied to, wherever the reply was written
            const postId = event => event.type === 'quote' ? event.url : event.id;
            const answers = await db.collection('comment').find({
                attributedTo: ME, inReplyTo: { $in: feed.map(postId).filter(id => typeof id === 'string') }
            }, { projection: { inReplyTo: 1 } }).toArray();
            const answered = new Set(answers.map(doc => doc.inReplyTo));
            for (const event of feed) {
                if (answered.has(postId(event))) event.answered = true;
            }

            const posts = await targetPosts(db, [...new Set(feed.map(event => event.target).filter(id => typeof id === 'string'))]);
            for (const event of feed) {
                if (posts.has(event.target)) event.targetPost = posts.get(event.target);
            }
        }
        res.json(feed);
    } catch (err) {
        console.error(err);
        res.status(500).send('Internal server error');
    }
}

// The accounts I follow, the ones that have not answered my Follow yet (and since when), and my followers. Newest first.
async function getFollowing(req, res) {
    if (!isAuthorized(req)) {
        res.sendStatus(401);
        return;
    }

    try {
        const db = client.db(database);
        const [following, follows, olderFollows, followers] = await Promise.all([
            db.collection('following').find({}, { projection: { id: 1 } }).sort({ _id: -1 }).toArray(),
            db.collection('follow').find({ actor: ME }, { projection: { object: 1 } }).sort({ _id: -1 }).toArray(),
            db.collection('follows').find({ actor: ME }, { projection: { object: 1 } }).sort({ _id: -1 }).toArray(),
            db.collection('followers').find({}, { projection: { id: 1 } }).sort({ _id: -1 }).toArray()
        ]);
        const accepted = new Set(following.map(doc => doc.id).filter(id => typeof id === 'string'));
        const pending = new Map();
        for (const doc of [...follows, ...olderFollows]) {
            if (typeof doc.object === 'string' && !accepted.has(doc.object)) pending.set(doc.object, time(doc));
        }
        res.json({
            following: [...accepted],
            pending: [...pending.keys()],
            pendingSince: Object.fromEntries(pending),
            followers: [...new Set(followers.map(doc => doc.id).filter(id => typeof id === 'string'))]
        });
    } catch (err) {
        console.error(err);
        res.status(500).send('Internal server error');
    }
}

// Fetch the latest posts from everyone I follow (once, after following many accounts)
async function backfillFollowing(req, res) {
    if (!isAuthorized(req)) {
        res.sendStatus(401);
        return;
    }
    try {
        res.json(await require('./timeline').backfillAll());
    } catch (err) {
        console.error(err);
        res.status(500).send('Internal server error');
    }
}

// A book on the blog changed (more data, page count): tell the BookWyrm servers that follow me, so their copy follows.
// Only the blog's own book objects, fetched from the blog itself.
async function updateBook(req, res) {
    if (!isAuthorized(req)) {
        res.sendStatus(401);
        return;
    }
    const url = String(req.body?.object || '');
    // The profile too: BookWyrm only fetches a remote user's avatar when it first sees them, or on an Update
    if (url !== ME && !/^https:\/\/www\.sneaas\.no\/boker\/[a-z0-9-]+(\/verk)?$/.test(url)) {
        res.status(400).json({ error: 'Not a book on the blog' });
        return;
    }
    try {
        const { sendSignedRequest, KEY_ID } = require('./sign');
        const svar = await fetch(url, { headers: { Accept: 'application/activity+json' }, signal: AbortSignal.timeout(10000) });
        const object = await svar.json();
        if (!svar.ok || object.id !== url) throw new Error(`Could not fetch ${url}`);

        // A book goes to the BookWyrm servers; the profile (name, bio, avatar) to every follower
        const followers = await client.db(database).collection('followers').find(url === ME ? {} : { bookwyrmUser: true }).toArray();
        const inboxes = [...new Set(followers.map(f => f.endpoints?.sharedInbox || f.inbox).filter(i => typeof i === 'string'))];
        const update = {
            '@context': 'https://www.w3.org/ns/activitystreams',
            id: `${ME}/update/${crypto.randomUUID()}`,
            type: 'Update',
            actor: ME,
            to: ['https://www.w3.org/ns/activitystreams#Public'],
            object
        };
        let delivered = 0;
        for (const inbox of inboxes) {
            const r = await sendSignedRequest(inbox, KEY_ID, update).catch(err => ({ status: err.message }));
            if (r.status >= 200 && r.status < 300) delivered++;
            else console.log(`Book update ${url} to ${inbox}: ${r.status}`);
        }
        res.json({ delivered, total: inboxes.length });
    } catch (err) {
        console.error(err);
        res.status(500).send('Internal server error');
    }
}

exports.updateBook = updateBook;
exports.backfillFollowing = backfillFollowing;
exports.getFeed = getFeed;
exports.getFollowing = getFollowing;
exports.getReplies = getReplies;
exports.getTag = getTag;
