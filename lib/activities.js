const client = require('./db');
const database = 'activitypub';

const { contextOf, OPEN_POLICY } = require('./interactionPolicy');
const { contextFor } = require('./context');
const { isPublic } = require('./visibility');
const { mayRead } = require('./fetchAuth');

async function serveActivity (req, res) {
    try {
        const activityType = req.params.activityType;
        const uuid = req.params.uuid;
        const id = `https://www.sneaas.no/u/trondss/${activityType}/${uuid}`;

        let object;

        if (activityType === 'notes') {
            // Notes live inside their Create activity. Serve the Note itself, so other servers can resolve it.
            const create = await client.db(database).collection('create').findOne({ 'object.id': id });
            // Older notes have no policy stored, so they get the open policy when served
            object = create ? { interactionPolicy: OPEN_POLICY, ...create.object, "@context": contextOf(create.object) } : null;
        } else {
            object = await client.db(database).collection(activityType).findOne({ 'id': id });
        }

        if (!object) {
            res.status(404).send('Activity not found');
            return;
        }

        delete object._id;

        // Quote authorizations and other plain objects are served as they are
        if (activityType !== 'notes' && activityType !== 'create') {
            res.setHeader('Content-Type', 'application/activity+json');
            res.send(JSON.stringify(object));
            return;
        }

        const note = activityType === 'notes' ? object : object.object;
        // Replies to followers-only posts and direct replies are served only to those they are for, on a signed
        // request. Anyone else gets 404, as Mastodon does, so they are not even known to exist.
        if (note && typeof note === 'object' && !isPublic(note) && !(await mayRead(req, note))) {
            res.status(404).send('Activity not found');
            return;
        }

        // The conversation the note belongs to (FEP-7888). Older notes were stored without it.
        if (note && typeof note === 'object' && !note.context) {
            const context = await contextFor(note);
            if (context) note.context = context;
        }

        // Find all replies, shares and likes for this object
        const repliesCollection = client.db(database).collection('comment');
        const sharesCollection = client.db(database).collection('announce');
        const likesCollection = client.db(database).collection('like');
        const quotesCollection = client.db(database).collection('quoteauthorization');

        // Only public replies. Direct messages and followers-only replies must never be shown here.
        const publicAddresses = ['https://www.w3.org/ns/activitystreams#Public', 'as:Public', 'Public'];
        // Approved quotes (FEP-044f): the quoting posts, so the blog can show them
        const quotes = (await quotesCollection.find({ interactionTarget: id }, { projection: { _id: 0, interactingObject: 1 } }).toArray())
            .map(quote => quote.interactingObject)
            .filter(Boolean);

        // Direct replies only, as in ActivityStreams: each reply points to its own replies through inReplyTo.
        // Replies further down the thread, and replies to the quotes, are not replies to this note; the blog
        // reads the whole thread through /intern/svar.
        const replies = await repliesCollection.find({
            'inReplyTo': id,
            $or: [{ to: { $in: publicAddresses } }, { cc: { $in: publicAddresses } }]
        }, { projection: { _id: 0 } }).sort({ published: 1 }).toArray();
        const shares = await sharesCollection.find({ 'object': id }, { projection: { _id: 0 } }).toArray();
        const likes = await likesCollection.find({ 'object': id }, { projection: { _id: 0 } }).toArray();

        object.replies = {
            id: `${id}#replies`,
            type: 'OrderedCollection',
            totalItems: replies.length,
            orderedItems: replies
        };

        object.shares = {
            id: `${id}#shares`,
            type: 'OrderedCollection',
            totalItems: shares.length,
            orderedItems: shares
        };

        object.likes = {
            id: `${id}#likes`,
            type: 'OrderedCollection',
            totalItems: likes.length,
            orderedItems: likes
        };

        // Not standard ActivityStreams: the approved quotes of the note (FEP-044f), for the blog
        object.quotes = {
            id: `${id}#quotes`,
            type: 'Collection',
            totalItems: quotes.length,
            items: quotes
        };

        res.setHeader('Content-Type', 'application/activity+json');
        res.send(JSON.stringify(object));
    } catch (error) {
        console.error(error);
        res.status(500).send('Server Error');
    }
};


exports.serve = serveActivity;
