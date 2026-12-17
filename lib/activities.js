const client = require('./db');
const database = 'activitypub';

const { CONTEXT, OPEN_POLICY } = require('./interactionPolicy');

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
            object = create ? { interactionPolicy: OPEN_POLICY, ...create.object, "@context": CONTEXT } : null;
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

        // Find all replies, shares and likes for this object
        const repliesCollection = client.db(database).collection('comment');
        const sharesCollection = client.db(database).collection('announce');
        const likesCollection = client.db(database).collection('like');
        const quotesCollection = client.db(database).collection('quoteauthorization');

        // Only public replies. Direct messages and followers-only replies must never be shown here.
        const publicAddresses = ['https://www.w3.org/ns/activitystreams#Public', 'as:Public', 'Public'];
        // Approved quotes (FEP-044f): the quoting posts, so the blog can show them and the replies they get
        const quotes = (await quotesCollection.find({ interactionTarget: id }, { projection: { _id: 0, interactingObject: 1 } }).toArray())
            .map(quote => quote.interactingObject)
            .filter(Boolean);

        // The whole thread: replies to the note, and replies to those replies (a few levels down)
        const replies = [];
        // Replies to the quotes of the note belong to the conversation too
        let frontier = [id, ...quotes];
        for (let depth = 0; depth < 6 && frontier.length > 0; depth++) {
            const found = await repliesCollection.find({
                'inReplyTo': { $in: frontier },
                $or: [{ to: { $in: publicAddresses } }, { cc: { $in: publicAddresses } }]
            }, { projection: { _id: 0 } }).sort({ published: 1 }).toArray();
            const fresh = found.filter(reply => !replies.some(r => r.id === reply.id));
            replies.push(...fresh);
            frontier = fresh.map(reply => reply.id);
        }
        replies.sort((a, b) => String(a.published).localeCompare(String(b.published)));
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
