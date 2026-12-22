const client = require('./db');
const crypto = require('crypto');
const { getActorProfile } = require('./middleware');
const { v4: uuidv4 } = require('uuid');

const database = "activitypub";

const { sendSignedRequest } = require('./sign');
const { CONTEXT } = require('./interactionPolicy');
const timeline = require('./timeline');
const quotes = require('./quotes');
const { quoteAnswered } = require('./outbox');

const ME = 'https://www.sneaas.no/u/trondss';

// One follower per account, and one Follow from each. Some servers send the same Follow twice at once,
// and both would pass a "does it exist" check before either was stored.
const indexes = Promise.all([
    client.db(database).collection('followers').createIndex({ id: 1 }, { unique: true }),
    client.db(database).collection('followActivities').createIndex(
        { actor: 1, object: 1 },
        { unique: true, partialFilterExpression: { object: ME } }
    )
]).catch(err => console.error(`Could not create follower indexes: ${err.message}`));

function isDuplicate(err) {
    return err?.code === 11000;
}

async function getInbox(req, res) {
    try {
        const collection = client.db(database).collection("inbox");
        const docs = await collection.find({ "to": "https://www.w3.org/ns/activitystreams#Public" }).toArray();
        res.json({
            "@context": "https://www.w3.org/ns/activitystreams", 
            "type": "OrderedCollection", 
            "totalItems": docs.length, 
            "first": "https://www.sneaas.no/u/trondss/inbox?page=true", 
            "orderedItems": docs
        });
    } catch (err) {
        console.error(err);
        res.status(500).send('Internal server error');
    }
}

async function postInbox(req, res) {
    try {
        const activity = req.body;

        const followersCollection = client.db(database).collection("followers");
        const followActivitiesCollection = client.db(database).collection("followActivities");
        const notesCollection = client.db(database).collection("notes");
        const likesCollection = client.db(database).collection("like");
        const followsCollection = client.db(database).collection("follow");
        const announcesCollection = client.db(database).collection("announce");
        const acceptCollection = client.db(database).collection("accept");
        const commentsCollection = client.db(database).collection("comment");
        const outboxCollection = client.db(database).collection("outbox");
        const createCollection = client.db(database).collection("create");
        
        switch (activity.type) {
            case 'Follow': {
                const followerExists = await followersCollection.findOne({id: activity.actor});
                const actorProfile = await getActorProfile(activity.actor);

                if (!actorProfile || !actorProfile.inbox) {
                    console.log(`Could not fetch profile for follower ${activity.actor}`);
                    break;
                }

                const acceptActivity = {
                    '@context': 'https://www.w3.org/ns/activitystreams',
                    type: 'Accept',
                    id: `https://www.sneaas.no/u/trondss/accept/${uuidv4()}`,
                    published: new Date().toISOString(),
                    actor: 'https://www.sneaas.no/u/trondss',
                    object: activity
                };

                await sendSignedRequest(actorProfile.inbox, 'https://www.sneaas.no/u/trondss#main-key', acceptActivity);

                await acceptCollection.insertOne({ ...acceptActivity });

                // Upserts, so a repeated Follow (or two at the same time) leaves one of each. The newest Follow
                // replaces the old one; _id, and so the time in the activity feed, is from the first.
                await indexes;
                try {
                    await followersCollection.replaceOne({ id: activity.actor }, actorProfile, { upsert: true });
                    await followActivitiesCollection.replaceOne({ actor: activity.actor, object: ME }, { ...activity, object: ME }, { upsert: true });
                } catch (err) {
                    if (!isDuplicate(err)) throw err;
                }
                if (followerExists) console.log(`Follow from ${activity.actor} again; already a follower`);
                break;
            }

            case 'Undo': {
                // The undone activity is usually embedded, but may also be just its id
                const undoneId = typeof activity.object === 'string' ? activity.object : activity.object.id;
                const undoneType = typeof activity.object === 'string' ? null : activity.object.type;
                // Only the actor who did something may undo it
                const filter = {id: undoneId, actor: activity.actor};

                switch (undoneType) {
                    case 'Follow':
                        await followersCollection.deleteMany({id: activity.actor});
                        await followActivitiesCollection.deleteMany({actor: activity.actor, object: ME});
                        break;
                    case 'Like':
                        await likesCollection.deleteOne(filter);
                        break;
                    case 'Announce':
                        await announcesCollection.deleteOne(filter);
                        break;
                    case null: {
                        const like = await likesCollection.deleteOne(filter);
                        const announce = await announcesCollection.deleteOne(filter);
                        const follow = await followActivitiesCollection.deleteOne(filter);
                        if (follow.deletedCount > 0) {
                            await followersCollection.deleteMany({id: activity.actor});
                        }
                        if (like.deletedCount === 0 && announce.deletedCount === 0 && follow.deletedCount === 0) {
                            console.log(`Undo from ${activity.actor}: nothing found for ${undoneId}`);
                        }
                        break;
                    }
                    default:
                        console.log(`Received unknown Undo object type: ${undoneType}`);
                }
                break;
            }

            case 'Create':
                if (activity.object?.type === 'Note' && activity.object.inReplyTo) {
                    // Replies/comments. The blog reads these through the replies collection on each note.
                    if (activity.object.attributedTo !== activity.actor) {
                        console.log(`Reply ${activity.object.id} not attributed to sender ${activity.actor}`);
                        break;
                    }

                    const alreadyStored = await commentsCollection.findOne({id: activity.object.id});
                    if (!alreadyStored) {
                        await commentsCollection.insertOne(activity.object);
                    }
                } else if (timeline.accepts(activity.object, activity.actor)) {
                    // Posts from the accounts I follow: Notes from Mastodon, Articles (reviews) and Notes from BookWyrm
                    await timeline.store(activity.object);
                }
                break;
            case 'Delete': {
                // Mastodon sends a Tombstone (or just the id) when a post is deleted
                const deletedId = typeof activity.object === 'string' ? activity.object : activity.object.id;

                if (deletedId === activity.actor) {
                    // The account itself was deleted
                    await commentsCollection.deleteMany({attributedTo: activity.actor});
                    await followersCollection.deleteOne({id: activity.actor});
                    break;
                }

                // The author took back the approval of a quote of mine
                const revoked = await quotes.byAuthorization(deletedId, activity.actor);
                if (revoked) {
                    quoteAnswered(revoked, null).catch(err => console.error(`Quote ${revoked.instrument}: ${err.message}`));
                    break;
                }

                const comment = await commentsCollection.deleteOne({id: deletedId, attributedTo: activity.actor});
                const note = await notesCollection.deleteOne({id: deletedId, attributedTo: activity.actor});

                if (comment.deletedCount === 0 && note.deletedCount === 0) {
                    console.log(`Delete from ${activity.actor}: nothing found for ${deletedId}`);
                }
                break;
            }
            case 'Like':
                // Likes seems to be working as intended
                const like = await likesCollection.findOne({id: activity.id});

                if (!like) {
                    await likesCollection.insertOne({
                        id: activity.id,
                        actor: activity.actor,
                        object: activity.object
                    });
                    // No counters on the note: the likes collection is counted when the note is served
                } else {
                    console.log(`Like ${activity.id} already exists`);
                }
                break;
            case 'Update':
                if (activity.object.type === 'Note') {
                    // Edited notes or edited comments
                    const filter = {id: activity.object.id, attributedTo: activity.actor};
                    const changes = {
                        $set: {
                            content: activity.object.content,
                            updated: activity.object.updated || new Date().toISOString()
                        }
                    };

                    const comment = await commentsCollection.updateOne(filter, changes);
                    const note = await notesCollection.updateOne(filter, changes);

                    if (comment.matchedCount === 0 && note.matchedCount === 0) {
                        console.log(`Actor ${activity.actor} tried to update a note they didn't create or note not found`);
                    }
                }
                break;

            case 'Announce':
                // Announce seems to be working as intended
                const announce = await announcesCollection.findOne({id: activity.id});

                if (!announce) {
                    await announcesCollection.insertOne({
                        id: activity.id,
                        actor: activity.actor,
                        object: activity.object
                    });
                    // No counters: the shares collection is counted when the note is served. ($inc on the
                    // shares collection stored with a post from the timeline failed and stopped the inbox.)
                } else {
                    console.log(`Announce ${activity.id} already exists`);
                }
                break;

            case 'Block': {
                const follower = await followersCollection.findOne({id: activity.actor});
                const following = await client.db(database).collection("following").findOne({id: activity.actor});

                if (follower) {
                    await followersCollection.updateOne({
                        id: activity.actor
                    }, {
                        $addToSet: {
                            blocked: activity.object.id
                        }
                    });
                } else if (following) {
                    await followsCollection.updateOne({
                        id: activity.actor
                    }, {
                        $addToSet: {
                            blocked: activity.object.id
                        }
                    });
                } else {
                    console.log(`User ${activity.actor} not found`);
                }
                break;
            }
            case 'QuoteRequest': {
                // Someone wants to quote one of my notes. The policy allows everyone, so approve automatically
                // with a QuoteAuthorization stamp that the quoting server can fetch and verify (FEP-044f).
                const quotedId = typeof activity.object === 'string' ? activity.object : activity.object?.id;
                const quotingId = typeof activity.instrument === 'string' ? activity.instrument : activity.instrument?.id;
                const quoted = await createCollection.findOne({'object.id': quotedId});

                if (!quoted || !quotingId) {
                    console.log(`QuoteRequest for unknown note ${quotedId}`);
                    break;
                }

                const actorProfile = await getActorProfile(activity.actor);
                if (!actorProfile || !actorProfile.inbox) {
                    console.log(`Could not fetch profile for quoter ${activity.actor}`);
                    break;
                }

                const authorizationsCollection = client.db(database).collection('quoteauthorization');
                let authorization = await authorizationsCollection.findOne({interactingObject: quotingId, interactionTarget: quotedId});

                if (!authorization) {
                    authorization = {
                        '@context': CONTEXT,
                        type: 'QuoteAuthorization',
                        id: `https://www.sneaas.no/u/trondss/quoteauthorization/${uuidv4()}`,
                        attributedTo: 'https://www.sneaas.no/u/trondss',
                        interactingObject: quotingId,
                        interactionTarget: quotedId
                    };
                    await authorizationsCollection.insertOne({ ...authorization });
                }

                const acceptQuote = {
                    '@context': CONTEXT,
                    type: 'Accept',
                    id: `https://www.sneaas.no/u/trondss/accept/${uuidv4()}`,
                    actor: 'https://www.sneaas.no/u/trondss',
                    to: activity.actor,
                    object: activity,
                    result: authorization.id
                };

                await sendSignedRequest(actorProfile.inbox, 'https://www.sneaas.no/u/trondss#main-key', acceptQuote);
                await acceptCollection.insertOne({ ...acceptQuote });
                break;
            }
            case 'Accept':
            case 'Reject': {
                // Answer to a Follow I sent. The object is the Follow, embedded or just its id.
                const followId = typeof activity.object === 'string' ? activity.object : activity.object?.id;

                // Or to a QuoteRequest: the approval is a stamp on the author's own server, given as result
                const quoteRequest = await quotes.answered(followId, activity.actor);
                if (quoteRequest) {
                    const stamp = typeof activity.result === 'string' ? activity.result : activity.result?.id;
                    if (activity.type === 'Accept' && stamp?.startsWith('https://') && quotes.host(stamp) === quotes.host(activity.actor)) {
                        // In the background: the Update goes to every follower
                        quoteAnswered(quoteRequest, stamp)
                            .catch(err => console.error(`Quote ${quoteRequest.instrument}: ${err.message}`));
                    } else {
                        console.log(`Quote ${quoteRequest.instrument} not approved by ${activity.actor}`);
                    }
                    break;
                }

                const follow = followId ? await followsCollection.findOne({ id: followId }) : null;

                // Only the account I asked may answer
                if (!follow || follow.object !== activity.actor) {
                    console.log(`${activity.type} for unknown Follow ${followId} from ${activity.actor}`);
                    break;
                }

                const followingCollection = client.db(database).collection("following");
                if (activity.type === 'Accept') {
                    const actorProfile = await getActorProfile(follow.object);
                    if (actorProfile) {
                        delete actorProfile._id;
                        await followingCollection.replaceOne({ id: follow.object }, actorProfile, { upsert: true });
                    }
                    await followsCollection.updateOne({ id: follow.id }, { $set: { accepted: new Date().toISOString() } });
                    // Their latest posts, so the timeline is not empty until they post again
                    timeline.backfill(follow.object)
                        .then(count => console.log(`Fetched ${count} posts from ${follow.object}`))
                        .catch(err => console.error(`Could not fetch posts from ${follow.object}: ${err.message}`));
                } else {
                    await followingCollection.deleteMany({ id: follow.object });
                    await followsCollection.deleteOne({ id: follow.id });
                }
                break;
            }
            default:
                console.log(`Received unknown activity type: ${activity.type}`);
        }
        
        res.status(200).send();
    } catch (err) {
        console.error(err);
        res.status(500).send('Internal server error');
    }
}

exports.get = getInbox;
exports.post = postInbox;