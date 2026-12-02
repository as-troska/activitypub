const client = require('./db');
const { sendSignedRequest, KEY_ID } = require('./sign');
const { v4: uuidv4 } = require('uuid');
const database = "activitypub";
const { CONTEXT, OPEN_POLICY } = require('./interactionPolicy');

const ACTOR = 'https://www.sneaas.no/u/trondss';
const FOLLOWERS = `${ACTOR}/followers`;
const PUBLIC = 'https://www.w3.org/ns/activitystreams#Public';

async function getOutbox(req, res) {
	try {
		const collection = client.db(database).collection("create");

		const page = parseInt(req.query.page) || 1;
		const pageSize = parseInt(req.query.pageSize) || 50;
		const sortOrder = req.query.sortOrder === 'asc' ? 1 : -1;

		const skip = (page - 1) * pageSize;

		const docs = await collection.find({}).sort({ published: sortOrder }).skip(skip).limit(pageSize).toArray();
        const totalItems = await collection.countDocuments({});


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

// Sends an activity to every follower, grouped by shared inbox where possible.
// One failing server should not stop delivery to the rest.
async function deliverToFollowers(activity) {
    const followers = await client.db(database).collection("followers").find().toArray();

    const inboxes = new Set();
    for (const follower of followers) {
        const inbox = follower.endpoints?.sharedInbox || follower.inbox;
        if (inbox) {
            inboxes.add(inbox);
        }
    }

    let delivered = 0;
    for (const inbox of inboxes) {
        try {
            const response = await sendSignedRequest(inbox, KEY_ID, activity);
            if (response.ok) {
                delivered++;
            } else {
                console.error(`Delivery to ${inbox} failed with HTTP ${response.status}`);
            }
        } catch (err) {
            console.error(`Delivery to ${inbox} failed: ${err.message}`);
        }
    }

    return { delivered, total: inboxes.size };
}

function buildNote(body, noteId, published) {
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

    return note;
}

async function postOutbox(req, res) {
    try {
        const activityType = req.body.type;
        const uuid = uuidv4();
        const createCollection = client.db(database).collection("create");

        let activity;

        switch (activityType) {
            case 'Create': {
                const published = new Date().toISOString();
                const note = buildNote(req.body, `${ACTOR}/notes/${uuid}`, published);

                activity = {
                    "@context": CONTEXT,
                    "id": `${ACTOR}/create/${uuid}`,
                    "type": "Create",
                    "actor": ACTOR,
                    "published": published,
                    "to": note.to,
                    "cc": note.cc,
                    "object": note
                };

                await createCollection.insertOne({ ...activity });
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

                await createCollection.updateOne({ _id: existing._id }, { $set: { object: note } });

                activity = {
                    "@context": CONTEXT,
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

                await createCollection.deleteOne({ _id: existing._id });

                activity = {
                    "@context": CONTEXT,
                    "id": `${ACTOR}/delete/${uuid}`,
                    "type": "Delete",
                    "actor": ACTOR,
                    "published": new Date().toISOString(),
                    "to": [PUBLIC],
                    "cc": [FOLLOWERS],
                    "object": {
                        "id": existing.object.id,
                        "type": "Tombstone"
                    }
                };
                break;
            }
            case 'Like':
            case 'Announce':
                activity = {
                    "@context": "https://www.w3.org/ns/activitystreams",
                    "id": `${ACTOR}/${activityType.toLowerCase()}/${uuid}`,
                    "type": activityType,
                    "actor": ACTOR,
                    "published": new Date().toISOString(),
                    "object": req.body.object
                };
                await client.db(database).collection(activityType.toLowerCase()).insertOne({ ...activity });
                break;
            default:
                res.status(400).json({ error: 'Invalid activity type' });
                return;
        }

        const delivery = await deliverToFollowers(activity);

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
