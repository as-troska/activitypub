const client = require('./db');
const deliveryQueue = require('./deliveryQueue');
const { v4: uuidv4 } = require('uuid');
const database = "activitypub";
const { contextOf, OPEN_POLICY } = require('./interactionPolicy');
const { getActorProfile } = require('./middleware');
const { contextFor } = require('./context');
const quotes = require('./quotes');
const { visibilityOf, isPublic, visibilityOfParent, addressing, namedRecipients, PUBLIC_ADDRESSES } = require('./visibility');

const ACTOR = 'https://www.sneaas.no/u/trondss';
const FOLLOWERS = `${ACTOR}/followers`;
const PUBLIC = 'https://www.w3.org/ns/activitystreams#Public';
// Pixelfed shows up to ten pictures. Mastodon keeps the first four and ignores the rest.
const MAX_ATTACHMENTS = 10;

async function getOutbox(req, res) {
	try {
		const collection = client.db(database).collection("create");

		const page = parseInt(req.query.page) || 1;
		const pageSize = parseInt(req.query.pageSize) || 50;
		const sortOrder = req.query.sortOrder === 'asc' ? 1 : -1;

		const skip = (page - 1) * pageSize;

		// Notes sent only to BookWyrm (older books from the blog) are in the outbox too, at the date they were read
		// Replies to followers-only posts and direct replies are not for everyone, so not in the outbox
		const onlyPublic = { $or: [
			{ 'object.to': { $in: PUBLIC_ADDRESSES } },
			{ 'object.cc': { $in: PUBLIC_ADDRESSES } },
			{ 'object.to': { $exists: false }, 'object.cc': { $exists: false } }
		] };
		const docs = await collection.find(onlyPublic, { projection: { bookwyrm: 0, bookwyrmOnly: 0, quiet: 0 } }).sort({ published: sortOrder }).skip(skip).limit(pageSize).toArray();
        const totalItems = await collection.countDocuments(onlyPublic);


		res.json({
			"@context": "https://www.w3.org/ns/activitystreams",
			"type": "OrderedCollectionPage",
			"totalItems": totalItems,
			"first": "https://www.sneaas.no/u/trondss/outbox?page=1",
			"next": `https://www.sneaas.no/u/trondss/outbox?page=${page + 1}`,
			"orderedItems": docs
		});

	} catch (err) {
		console.error(err);
		res.status(500).send('Internal server error');
	}
}

// Inboxes of the actors a non-public note names, so a Delete or Update reaches the same people as the note
async function inboxesOf(actorIds) {
    const profiles = await Promise.all(actorIds.map(id => getActorProfile(id)));
    return profiles.map(p => p?.endpoints?.sharedInbox || p?.inbox).filter(Boolean);
}

// Sends to the given inboxes only (a direct reply, or what changes it)
async function deliverOnly(activity, inboxes) {
    let delivered = 0;
    let queued = 0;
    const unique = [...new Set(inboxes.filter(Boolean))];
    for (const inbox of unique) {
        const result = await deliveryQueue.deliver(inbox, activity);
        if (result === 'delivered') delivered++;
        if (result === 'queued') queued++;
    }
    return { delivered, queued, total: unique.length };
}

// Sends an activity to every follower, grouped by shared inbox where possible.
// One failing server should not stop delivery to the rest. Temporary failures are retried later.
// BookWyrm followers get `bookwyrmActivity` instead, when there is one (a Review of a book, see bookwyrmVariant).
// With bookwyrmOnly, only BookWyrm followers get anything (the blog's older books, sent once).
async function deliverToFollowers(activity, extraInboxes = [], bookwyrmActivity = null, bookwyrmOnly = false) {
    const followers = await client.db(database).collection("followers").find().toArray();

    // Also deliver to the people a reply mentions, so they are notified even if they don't follow me
    const inboxes = new Map(extraInboxes.filter(Boolean).map(inbox => [inbox, activity]));
    for (const follower of followers) {
        const inbox = follower.endpoints?.sharedInbox || follower.inbox;
        if (bookwyrmOnly && follower.bookwyrmUser !== true) continue;
        if (inbox) {
            inboxes.set(inbox, bookwyrmActivity && follower.bookwyrmUser === true ? bookwyrmActivity : activity);
        }
    }

    let delivered = 0;
    let queued = 0;
    for (const [inbox, variant] of inboxes) {
        const result = await deliveryQueue.deliver(inbox, variant);
        if (result === 'delivered') delivered++;
        if (result === 'queued') queued++;
    }

    return { delivered, queued, total: inboxes.size };
}

// BookWyrm ignores plain Notes from accounts on other software (unless they mention a local user),
// but keeps Reviews, Comments and Quotations of a book. The blog sends { bookwyrm: { type, inReplyToBook, rating, name, html } }
// with a book note; BookWyrm followers get this variant, everyone else the Note (Mastodon drops unknown types).
// inReplyToBook is the Edition on the blog, which BookWyrm fetches (with its Work and Authors).
// A Quotation carries the quote (html) in `quote`, my comment (html, may be empty) as content, and the page as position.
function bookwyrmVariant(note, spec) {
    if (!spec || typeof spec.inReplyToBook !== 'string' || !spec.inReplyToBook.startsWith('https://')) {
        return null;
    }
    const type = ['Review', 'Comment', 'Quotation'].includes(spec.type) ? spec.type : 'Review';
    if (type === 'Quotation' && (typeof spec.quote !== 'string' || !spec.quote)) return null;
    const variant = { ...note, type, inReplyToBook: spec.inReplyToBook };
    // BookWyrm shows the cover from the book itself, and the Mastodon hashtags only got in the way
    // (reviews with hashtags were not stored)
    delete variant.attachment;
    delete variant.tag;
    if (typeof spec.html === 'string' && spec.html) variant.content = spec.html;
    if (type === 'Quotation') {
        variant.quote = spec.quote;
        // The Note shows the quote itself; in BookWyrm the content is only my comment
        variant.content = typeof spec.html === 'string' ? spec.html : '';
        const position = parseInt(spec.position, 10);
        if (position > 0) {
            variant.position = position;
            variant.positionMode = spec.positionMode === 'PCT' ? 'PCT' : 'PG';
        }
    }
    if (type === 'Review') {
        const rating = Number(spec.rating);
        // BookWyrm allows 0.5 to 5 stars
        if (rating >= 0.5 && rating <= 5) variant.rating = Math.round(rating * 2) / 2;
        if (typeof spec.name === 'string' && spec.name) variant.name = spec.name;
    }
    return variant;
}

function withVariant(activity, variant) {
    return variant ? { ...activity, object: variant } : null;
}

function buildNote(body, noteId, published, mention = null) {
    // Plain text from the old form is wrapped in a paragraph, HTML from the blog is used as-is
    const content = body.html ? body.html : `<p>${body.content}</p>`;

    const note = {
        "id": noteId,
        "type": "Note",
        "attributedTo": ACTOR,
        "published": published,
        "to": [PUBLIC],
        "cc": [FOLLOWERS],
        "content": content,
        "sensitive": false,
        "interactionPolicy": OPEN_POLICY
    };

    if (body.url) {
        note.url = body.url;
    }

    if (Array.isArray(body.tags) && body.tags.length > 0) {
        note.tag = body.tags.map(tag => ({
            "type": "Hashtag",
            "href": tag.href,
            "name": `#${tag.name}`
        }));
    }

    // Images and videos (e.g. the cover of a record, or a picture post), only https
    if (Array.isArray(body.attachment)) {
        const images = body.attachment.filter(a =>
            typeof a?.url === 'string' && a.url.startsWith('https://') &&
            typeof a.mediaType === 'string' && (a.mediaType.startsWith('image/') || a.mediaType.startsWith('video/'))
        ).slice(0, MAX_ATTACHMENTS);
        if (images.length > 0) {
            note.attachment = images.map(a => ({
                "type": "Document",
                "mediaType": a.mediaType,
                "url": a.url,
                "name": typeof a.name === 'string' ? a.name : ''
            }));
        }
    }

    // A reply (a comment on the blog): the note it answers, and the author it mentions
    if (typeof body.inReplyTo === 'string' && body.inReplyTo.startsWith('https://')) {
        note.inReplyTo = body.inReplyTo;
    }
    for (const m of [].concat(mention || [])) {
        note.cc = [...note.cc, m.id];
        note.tag = [...(note.tag || []), { "type": "Mention", "href": m.id, "name": m.name }];
    }

    // A content warning (or a subject): the text is hidden behind it in Mastodon
    if (typeof body.summary === 'string' && body.summary.trim()) {
        note.summary = body.summary.trim().slice(0, 500);
        note.sensitive = true;
    }

    return note;
}

async function requestQuote(note, quoted) {
    const request = {
        "@context": contextOf(note),
        "id": `${ACTOR}/quoterequest/${uuidv4()}`,
        "type": "QuoteRequest",
        "actor": ACTOR,
        "to": quoted.author,
        "object": quoted.id,
        "instrument": note
    };
    await quotes.remember(request, note.id, quoted.author);
    await deliveryQueue.deliver(quoted.profile.inbox, request);
}

// The author approved my quote (or took the approval back): the note is stored with or without their stamp,
// and sent again to those who have it. Not marked as edited, since the text is the same.
async function quoteAnswered(request, authorization) {
    await quotes.setAuthorization(request, authorization);
    const stored = await client.db(database).collection('create').findOne({ 'object.id': request.instrument });
    if (!stored) return;
    const note = stored.object;
    const update = {
        "@context": contextOf(note),
        "id": `${ACTOR}/update/${uuidv4()}`,
        "type": "Update",
        "actor": ACTOR,
        "published": new Date().toISOString(),
        "to": note.to,
        "cc": note.cc,
        "object": note
    };
    const named = await inboxesOf([...namedRecipients(note), ...(isPublic(note) ? [request.author] : [])]);
    if (visibilityOf(note) === 'direct') await deliverOnly(update, named);
    else await deliverToFollowers(update, named);
}

async function postOutbox(req, res) {
    try {
        const activityType = req.body.type;
        const uuid = uuidv4();
        const createCollection = client.db(database).collection("create");

        let activity;
        let extraInboxes = [];
        let bookwyrm = null;
        let bookwyrmOnly = false;
        // Quiet notes (old pictures from the blog) are stored and can be fetched, liked and replied to, but sent to nobody
        let quiet = false;
        // Who the note is for. Only followers or only those named means no delivery to anyone else.
        let visibility = 'public';
        // The post a new note quotes, and its author's inbox
        let quoted = null;

        switch (activityType) {
            case 'Create': {
                // Older books sent only to BookWyrm keep the date they were read, so they don't all look new
                const wanted = new Date(req.body.published);
                const published = (req.body.bookwyrmOnly === true || req.body.quiet === true) && !Number.isNaN(wanted.getTime()) && wanted < new Date()
                    ? wanted.toISOString()
                    : new Date().toISOString();

                // Replies mention the author they answer: { mention: actorId }. A post written in Admin
                // can mention several: { mentions: [actorId, …] }
                const wantedMentions = [...new Set([
                    ...(typeof req.body.mention === 'string' ? [req.body.mention] : []),
                    ...(Array.isArray(req.body.mentions) ? req.body.mentions : [])
                ])].filter(m => typeof m === 'string' && m.startsWith('https://') && m !== ACTOR).slice(0, 20);
                const mentions = [];
                for (const actor of wantedMentions) {
                    const profile = await getActorProfile(actor);
                    if (!profile?.inbox) {
                        res.status(400).json({ error: `Could not fetch the mentioned actor ${actor}` });
                        return;
                    }
                    mentions.push({
                        id: profile.id,
                        name: `@${profile.preferredUsername}@${new URL(profile.id).host}`,
                        inbox: profile.endpoints?.sharedInbox || profile.inbox
                    });
                }
                const mention = mentions[0] || null;

                if (req.body.quote !== undefined) {
                    quoted = await quotes.resolve(req.body.quote);
                    if (!quoted.error && quoted.author !== ACTOR) {
                        quoted.profile = await getActorProfile(quoted.author);
                        if (!quoted.profile?.inbox) quoted = { error: 'not found' };
                    }
                    if (quoted.error) {
                        res.status(422).json({ error: quoted.error });
                        return;
                    }
                }

                const note = buildNote(req.body, `${ACTOR}/notes/${uuid}`, published, mentions);
                if (quoted) quotes.addQuote(note, quoted);
                // A reply gets the visibility of the post it answers, as in Mastodon. If that cannot be found
                // out, nothing is sent: better no reply than a public reply to a followers-only post.
                if (note.inReplyTo) {
                    visibility = await visibilityOfParent(note.inReplyTo);
                    if (!visibility) {
                        res.status(409).json({ error: 'Could not find out who the post replied to is for' });
                        return;
                    }
                    Object.assign(note, addressing(visibility, mentions.map(m => m.id)));
                } else if (['public', 'unlisted', 'followers', 'direct'].includes(req.body.visibility)) {
                    // A post written in Admin says who it is for. Direct needs someone to be for.
                    if (req.body.visibility === 'direct' && !mentions.length) {
                        res.status(400).json({ error: 'A direct post must mention someone' });
                        return;
                    }
                    visibility = req.body.visibility;
                    Object.assign(note, addressing(visibility, mentions.map(m => m.id)));
                }
                // The conversation the note starts, or the one of the post it answers (FEP-7888)
                const context = await contextFor(note, { fetch: true });
                if (context) note.context = context;
                extraInboxes = [...new Set(mentions.map(m => m.inbox))];
                // The author's server gets a quote too, unless it is only for my followers or those named
                if (quoted?.profile && ['public', 'unlisted'].includes(visibility)) {
                    extraInboxes.push(quoted.profile.endpoints?.sharedInbox || quoted.profile.inbox);
                }

                activity = {
                    "@context": contextOf(note),
                    "id": `${ACTOR}/create/${uuid}`,
                    "type": "Create",
                    "actor": ACTOR,
                    "published": published,
                    "to": note.to,
                    "cc": note.cc,
                    "object": note
                };

                bookwyrm = bookwyrmVariant(note, req.body.bookwyrm);
                // BookWyrm-only needs a BookWyrm variant, otherwise it would reach nobody
                bookwyrmOnly = req.body.bookwyrmOnly === true && Boolean(bookwyrm);
                quiet = req.body.quiet === true && !note.inReplyTo;
                // Written in Admin as an ordinary post: shown in my own timeline too
                const composed = req.body.composed === true && !note.inReplyTo;
                await createCollection.insertOne({ ...activity, ...(bookwyrm ? { bookwyrm } : {}), ...(bookwyrmOnly ? { bookwyrmOnly } : {}), ...(quiet ? { quiet } : {}), ...(composed ? { composed } : {}) });
                // My own replies are part of the threads the blog shows, next to the replies from others
                if (note.inReplyTo) {
                    await client.db(database).collection("comment").insertOne({ ...note });
                }
                break;
            }
            case 'Update': {
                const existing = await createCollection.findOne({ "object.id": req.body.object });

                if (!existing) {
                    res.status(404).json({ error: 'Note not found' });
                    return;
                }

                const note = buildNote(req.body, existing.object.id, existing.object.published || existing.published);
                note.updated = new Date().toISOString();
                // The same people as before
                visibility = visibilityOf(existing.object);
                if (!isPublic(existing.object)) {
                    note.to = existing.object.to;
                    note.cc = existing.object.cc;
                    if (existing.object.tag) note.tag = existing.object.tag;
                    if (existing.object.inReplyTo) note.inReplyTo = existing.object.inReplyTo;
                }
                extraInboxes = await inboxesOf(namedRecipients(existing.object));
                // An edited quote still quotes the same post, with the same approval
                if (existing.object.quote) {
                    for (const field of ['quote', 'quoteUri', '_misskey_quote', 'quoteAuthorization']) {
                        if (existing.object[field]) note[field] = existing.object[field];
                    }
                    const link = String(existing.object.content).match(/^<p class="quote-inline">.*?<\/p>/s);
                    if (link) note.content = link[0] + note.content;
                }
                const context = existing.object.context || await contextFor(note, { fetch: true });
                if (context) note.context = context;

                bookwyrm = bookwyrmVariant(note, req.body.bookwyrm);
                bookwyrmOnly = existing.bookwyrmOnly === true && Boolean(bookwyrm);
                quiet = existing.quiet === true;
                await createCollection.updateOne({ _id: existing._id }, bookwyrm
                    ? { $set: { object: note, bookwyrm } }
                    : { $set: { object: note }, $unset: { bookwyrm: '' } });

                activity = {
                    "@context": contextOf(note),
                    "id": `${ACTOR}/update/${uuid}`,
                    "type": "Update",
                    "actor": ACTOR,
                    "published": note.updated,
                    "to": note.to,
                    "cc": note.cc,
                    "object": note
                };
                break;
            }
            case 'Delete': {
                const existing = await createCollection.findOne({ "object.id": req.body.object });

                if (!existing) {
                    res.status(404).json({ error: 'Note not found' });
                    return;
                }

                bookwyrmOnly = existing.bookwyrmOnly === true;
                quiet = existing.quiet === true;
                visibility = visibilityOf(existing.object);
                extraInboxes = await inboxesOf(namedRecipients(existing.object));
                await createCollection.deleteOne({ _id: existing._id });
                await client.db(database).collection("comment").deleteOne({ id: existing.object.id });
                await quotes.forget(existing.object.id);

                activity = {
                    "@context": contextOf(existing.object),
                    "id": `${ACTOR}/delete/${uuid}`,
                    "type": "Delete",
                    "actor": ACTOR,
                    "published": new Date().toISOString(),
                    "to": isPublic(existing.object) ? [PUBLIC] : existing.object.to,
                    "cc": isPublic(existing.object) ? [FOLLOWERS] : existing.object.cc,
                    "object": {
                        "id": existing.object.id,
                        "type": "Tombstone"
                    }
                };
                break;
            }
            case 'Like':
            case 'Undo': {
                // A heart on a comment: { object, author }. Sent only to the author, like Mastodon does.
                const object = req.body.object;
                if (typeof object !== 'string' || !object.startsWith('https://') ||
                    typeof req.body.author !== 'string' || !req.body.author.startsWith('https://')) {
                    res.status(400).json({ error: 'object and author must be https addresses' });
                    return;
                }
                const likes = client.db(database).collection('like');
                const existing = await likes.findOne({ actor: ACTOR, object });

                if (activityType === 'Like' && existing) {
                    res.status(200).json({ id: existing.id, object, delivery: { delivered: 0, queued: 0, total: 0 } });
                    return;
                }
                if (activityType === 'Undo' && !existing) {
                    res.status(404).json({ error: 'Not liked' });
                    return;
                }

                const profile = await getActorProfile(req.body.author);
                const authorInbox = profile?.endpoints?.sharedInbox || profile?.inbox;

                if (activityType === 'Like') {
                    activity = {
                        "@context": "https://www.w3.org/ns/activitystreams",
                        "id": `${ACTOR}/like/${uuid}`,
                        "type": "Like",
                        "actor": ACTOR,
                        "published": new Date().toISOString(),
                        "to": [req.body.author],
                        "object": object
                    };
                    await likes.insertOne({ ...activity });
                } else {
                    delete existing._id;
                    activity = {
                        "@context": "https://www.w3.org/ns/activitystreams",
                        "id": `${ACTOR}/undo/${uuid}`,
                        "type": "Undo",
                        "actor": ACTOR,
                        "published": new Date().toISOString(),
                        "to": [req.body.author],
                        "object": existing
                    };
                    await likes.deleteOne({ id: existing.id });
                }

                let delivery = { delivered: 0, queued: 0, total: 0 };
                if (authorInbox) {
                    const result = await deliveryQueue.deliver(authorInbox, activity);
                    delivery = { delivered: result === 'delivered' ? 1 : 0, queued: result === 'queued' ? 1 : 0, total: 1 };
                } else {
                    console.error(`Could not find the inbox of ${req.body.author}, ${activityType} not delivered`);
                }
                res.status(200).json({ id: activity.id, object, delivery });
                return;
            }
            case 'Follow':
            case 'Unfollow': {
                // Follow an account from the blog's admin page: { object: actorId }. Unfollow sends Undo of the Follow.
                const object = req.body.object;
                if (typeof object !== 'string' || !object.startsWith('https://') || object === ACTOR) {
                    res.status(400).json({ error: 'object must be the https address of another actor' });
                    return;
                }
                const follows = client.db(database).collection('follow');
                // Older Follows were stored in 'follows'
                const existing = await follows.findOne({ actor: ACTOR, object }) ||
                    await client.db(database).collection('follows').findOne({ actor: ACTOR, object });

                if (activityType === 'Follow' && existing) {
                    res.status(200).json({ id: existing.id, object, delivery: { delivered: 0, queued: 0, total: 0 } });
                    return;
                }

                const profile = await getActorProfile(object);
                const inbox = profile?.inbox || profile?.endpoints?.sharedInbox;

                if (activityType === 'Follow') {
                    if (!inbox) {
                        res.status(400).json({ error: 'Could not fetch the actor' });
                        return;
                    }
                    activity = {
                        "@context": "https://www.w3.org/ns/activitystreams",
                        "id": `${ACTOR}/follow/${uuid}`,
                        "type": "Follow",
                        "actor": ACTOR,
                        "published": new Date().toISOString(),
                        "object": object
                    };
                    await follows.insertOne({ ...activity });
                } else {
                    // Clean up even if the Follow is gone, so a half-finished state can always be undone
                    await client.db(database).collection('following').deleteMany({ id: object });
                    if (!existing) {
                        res.status(200).json({ id: null, object, delivery: { delivered: 0, queued: 0, total: 0 } });
                        return;
                    }
                    delete existing._id;
                    activity = {
                        "@context": "https://www.w3.org/ns/activitystreams",
                        "id": `${ACTOR}/undo/${uuid}`,
                        "type": "Undo",
                        "actor": ACTOR,
                        "published": new Date().toISOString(),
                        "object": existing
                    };
                    await follows.deleteOne({ id: existing.id });
                    await client.db(database).collection('follows').deleteOne({ id: existing.id });
                    await client.db(database).collection('followActivities').deleteOne({ id: existing.id });
                }

                let delivery = { delivered: 0, queued: 0, total: 0 };
                if (inbox) {
                    const result = await deliveryQueue.deliver(inbox, activity);
                    delivery = { delivered: result === 'delivered' ? 1 : 0, queued: result === 'queued' ? 1 : 0, total: 1 };
                } else {
                    console.error(`Could not find the inbox of ${object}, ${activityType} not delivered`);
                }
                res.status(200).json({ id: activity.id, object, delivery });
                return;
            }
            case 'Announce':
            case 'Unannounce': {
                // A boost: { object, author }. Goes to my followers and to the author. Unannounce sends Undo.
                const object = req.body.object;
                const author = req.body.author;
                if (typeof object !== 'string' || !object.startsWith('https://') ||
                    typeof author !== 'string' || !author.startsWith('https://')) {
                    res.status(400).json({ error: 'object and author must be https addresses' });
                    return;
                }
                const announces = client.db(database).collection('announce');
                const existing = await announces.findOne({ actor: ACTOR, object });

                if (activityType === 'Announce' ? existing : !existing) {
                    res.status(200).json({ id: existing?.id || null, object, delivery: { delivered: 0, queued: 0, total: 0 } });
                    return;
                }
                if (activityType === 'Announce' && !['public', 'unlisted'].includes(await visibilityOfParent(object))) {
                    res.status(422).json({ error: 'not public' });
                    return;
                }
                if (author !== ACTOR) extraInboxes = await inboxesOf([author]);

                const announceTo = { "to": [PUBLIC], "cc": [FOLLOWERS, ...(author !== ACTOR ? [author] : [])] };
                if (activityType === 'Announce') {
                    activity = {
                        "@context": "https://www.w3.org/ns/activitystreams",
                        "id": `${ACTOR}/announce/${uuid}`,
                        "type": "Announce",
                        "actor": ACTOR,
                        "published": new Date().toISOString(),
                        ...announceTo,
                        "object": object
                    };
                    await announces.insertOne({ ...activity });
                } else {
                    delete existing._id;
                    activity = {
                        "@context": "https://www.w3.org/ns/activitystreams",
                        "id": `${ACTOR}/undo/${uuid}`,
                        "type": "Undo",
                        "actor": ACTOR,
                        "published": new Date().toISOString(),
                        ...announceTo,
                        "object": existing
                    };
                    await announces.deleteOne({ id: existing.id });
                }
                break;
            }
            default:
                res.status(400).json({ error: 'Invalid activity type' });
                return;
        }

        const delivery = quiet
            ? { delivered: 0, queued: 0, total: 0 }
            : visibility === 'direct'
                ? await deliverOnly(activity, extraInboxes)
                : await deliverToFollowers(activity, extraInboxes, withVariant(activity, bookwyrm), bookwyrmOnly);

        // Ask the author to approve the quote. After the note, which their server may want to look at first.
        if (quoted?.profile) await requestQuote(activity.object, quoted);

        const status = activity.type === 'Create' ? 201 : 200;
        res.status(status).json({
            id: activity.id,
            object: activity.object?.id || activity.object,
            delivery: delivery
        });
    } catch (err) {
        console.error(err);
        res.status(500).send('Internal server error');
    }
}



exports.get = getOutbox;
exports.post = postOutbox;
exports.quoteAnswered = quoteAnswered;
exports.bookwyrmVariant = bookwyrmVariant;
