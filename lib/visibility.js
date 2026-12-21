// Who a note is for, the way Mastodon sees it from to and cc:
// public (Public in to), unlisted (Public in cc), followers (a followers collection) or direct (only those named).
// A reply gets the visibility of the post it answers, so a reply to a followers-only post is not made public.
const client = require('./db');
const { fetchObject } = require('./sign');
const database = 'activitypub';

const ACTOR = 'https://www.sneaas.no/u/trondss';
const FOLLOWERS = `${ACTOR}/followers`;
const PUBLIC = 'https://www.w3.org/ns/activitystreams#Public';
const PUBLIC_ADDRESSES = [PUBLIC, 'as:Public', 'Public'];

const list = (value) => [].concat(value || []).map(a => typeof a === 'string' ? a : a?.id).filter(Boolean);

function visibilityOf(object) {
    const to = list(object?.to);
    const cc = list(object?.cc);
    if (to.some(a => PUBLIC_ADDRESSES.includes(a))) return 'public';
    if (cc.some(a => PUBLIC_ADDRESSES.includes(a))) return 'unlisted';
    if ([...to, ...cc].some(a => a.endsWith('/followers'))) return 'followers';
    return 'direct';
}

function isPublic(object) {
    // The first test notes from 2024 have no to or cc on the note at all; they were always public
    if (!object?.to && !object?.cc) return true;
    const v = visibilityOf(object);
    return v === 'public' || v === 'unlisted';
}

// The visibility of the post a reply answers: stored here (my own notes, replies, the timeline) or fetched.
// null when it cannot be found out.
async function visibilityOfParent(parentId) {
    const db = client.db(database);
    const own = await db.collection('create').findOne({ 'object.id': parentId }, { projection: { 'object.to': 1, 'object.cc': 1 } });
    if (own) return visibilityOf(own.object);
    for (const name of ['comment', 'notes']) {
        const stored = await db.collection(name).findOne({ id: parentId }, { projection: { to: 1, cc: 1 } });
        if (stored && (stored.to || stored.cc)) return visibilityOf(stored);
    }
    try {
        const parent = await fetchObject(parentId);
        return parent && (parent.to || parent.cc) ? visibilityOf(parent) : null;
    } catch (err) {
        console.error(`Visibility: could not fetch ${parentId}: ${err.message}`);
        return null;
    }
}

// to and cc for a note of mine, with the actor it mentions (if any)
function addressing(visibility, mentionIds = null) {
    const mention = [].concat(mentionIds || []).filter(Boolean);
    switch (visibility) {
        case 'unlisted': return { to: [FOLLOWERS], cc: [PUBLIC, ...mention] };
        case 'followers': return { to: [FOLLOWERS], cc: mention };
        case 'direct': return { to: mention, cc: [] };
        default: return { to: [PUBLIC], cc: [FOLLOWERS, ...mention] };
    }
}

// The actors a note is addressed to by name (not Public, not a followers collection)
function namedRecipients(object) {
    return [...new Set([...list(object?.to), ...list(object?.cc)])]
        .filter(a => !PUBLIC_ADDRESSES.includes(a) && !a.endsWith('/followers') && a !== ACTOR && a.startsWith('https://'));
}

module.exports = { visibilityOf, isPublic, visibilityOfParent, addressing, namedRecipients, PUBLIC_ADDRESSES };
