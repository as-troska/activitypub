const fs = require('fs');
const client = require('./db');
const database = "activitypub";
const path = require('path');
const httpSignature = require('http-signature');
const crypto = require('crypto');
const dotenv = require('dotenv');
const { fetchObject, keyBelongsTo } = require('./sign');

dotenv.config({ path: path.join(__dirname, '../.env') });

async function checkContentType(req, res, next) {
    if (req.method === 'POST') {
        let contentType = req.get('Content-Type');

        if (!contentType) {
            contentType = req.get('content-type');
        }
                
        if (contentType) {
            contentType = contentType.split(';')[0].trim();
        }

        

        if (!contentType || (contentType !== 'application/ld+json' && contentType !== "application/activity+json")) {
            res.status(415).send('Unsupported Media Type');
            console.log("Failed first middleware: Unsupported content type")
            console.log(req.headers)
            console.log(req.body)
            return;
        }
    }

    next();
};

async function checkActivityType(req, res, next) {
    if (req.method === 'POST') {
        const activity = req.body;

        if (!activity || !activity.type) {
            res.status(400).send('Bad Request: Missing activity type');
            console.log("Failed second middleware: Bad Request: Missing activity type")
            return;
        }

        const validTypes = ['Create','Update','Delete','Follow','Accept','Reject','Add','Remove','Like','Announce','Undo','Block','Flag','QuoteRequest'];
        if (!validTypes.includes(activity.type)) {
            res.status(400).send('Bad Request: Invalid activity type');
            console.log("Failed second middleware: Bad Request: Invalid activity type")
            return;
        }
    }
    //console.log("Passed second middleware")
    next();
};

async function checkActor(req, res, next) {
    if (req.method === 'POST') {
        const activity = req.body;

        

        if (!activity || !activity.actor) {
            res.status(400).send('Bad Request: Missing actor');
            console.log("Failed third middleware: Bad Request: Missing actor")
            return;
        }
       
        if (activity.type === 'Follow' || activity.type === 'Accept' || activity.type === 'Reject') {
            next();
            return;
        }

        const followers = client.db(database).collection('followers');
        const following = client.db(database).collection('following');

        const actorInFollowers = await followers.findOne({ id: activity.actor });
        const actorInFollowing = await following.findOne({ id: activity.actor });

        // Strangers may interact with my own posts: comment, like, boost, and undo/edit/delete what they did.
        // Their signature is still checked in checkSignature.
        const myPrefix = 'https://www.sneaas.no/u/trondss/';
        const isReplyToMe = activity.type === 'Create' && typeof activity.object?.inReplyTo === 'string' && activity.object.inReplyTo.startsWith(myPrefix);
        // Replies further down a thread on the blog answer someone else's comment, but mention me
        const me = 'https://www.sneaas.no/u/trondss';
        const tags = Array.isArray(activity.object?.tag) ? activity.object.tag : [activity.object?.tag].filter(Boolean);
        const isReplyMentioningMe = activity.type === 'Create' && typeof activity.object?.inReplyTo === 'string' &&
            tags.some(tag => tag?.type === 'Mention' && tag.href === me);
        const isInteraction = ['Like', 'Announce', 'Undo', 'Update', 'Delete', 'QuoteRequest'].includes(activity.type);

        if (!actorInFollowers && !actorInFollowing && !isReplyToMe && !isReplyMentioningMe && !isInteraction) {
            res.status(404).send('Not Found: Actor not found');
            //console.log("Failed third middleware: Not Found: Actor not found")
            return;
        }        
        const actorProfile = await getActorProfile(activity.actor);

        if (!actorProfile || activity.actor !== actorProfile.id) {
            res.status(403).send('Forbidden: Actor mismatch');
            console.log(activity)
            //console.log("Failed third middleware: Forbidden: Actor mismatch")
            return;
        }
    }

    next();
};

async function checkSignature(req, res, next) {
    try {
        const parsed = httpSignature.parseRequest(req);

        const signingString = parsed.signingString;
        const signature = parsed.params.signature;
        const keyUrl = parsed.params.keyId;

        // The body must match the signed digest, otherwise anyone could replay a signature with a new body
        const digestHeader = req.get('Digest');
        if (!digestHeader || !parsed.params.headers.includes('digest') || !req.rawBody) {
            res.status(401).send('Unauthorized: missing digest');
            return;
        }
        const expectedDigest = `SHA-256=${crypto.createHash('sha256').update(req.rawBody).digest('base64')}`;
        if (digestHeader !== expectedDigest) {
            res.status(401).send('Unauthorized: digest mismatch');
            return;
        }

        let keyDocument;
        try {
            keyDocument = await fetchObject(keyUrl);
        } catch (err) {
            // Typically a deleted account whose key is gone (410). Nothing to do with it.
            res.status(202).send();
            return;
        }

        const publicKey = keyDocument.publicKey;
        if (!publicKey || publicKey.owner !== req.body.actor || !keyBelongsTo(keyUrl, publicKey.owner)) {
            res.status(401).send('Unauthorized: key does not belong to actor');
            return;
        }
        const actorKey = publicKey.publicKeyPem;

        const verifier = crypto.createVerify('RSA-SHA256');
        verifier.update(signingString);
        const isVerified = verifier.verify(actorKey, signature, 'base64');

        if (!isVerified) {
            res.status(401).send('Unauthorized');
            //console.log("Failed fourth middleware: Unauthorized")
            //console.log(req.headers)
            //console.log(req.body)
            return;
        }
        //console.log("Passed fourth middleware")
        next();
    } catch (err) {
        //console.log("Failed fourth middleware: Unauthorized")
        //console.log(err)
        res.status(500).send('Internal server error');
    }
}

async function getActorProfile(actorId) {
    try {
        return await fetchObject(actorId);
    } catch (err) {
        console.error(`Failed to fetch actor profile: ${err.message}`);
        return null;
    }
}

async function checkAuth(req, res, next) {
    const password = req.body.password;

    if (!password || password !== process.env.PASSWORD) {
        res.status(401).send('Unauthorized');
        return;
    } else {
        next();
    }
}



exports.checkContentType = checkContentType;
exports.checkActivityType = checkActivityType;
exports.checkActor = checkActor;
exports.getActorProfile = getActorProfile;
exports.checkSignature = checkSignature;
exports.checkAuth = checkAuth;

