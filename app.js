const express = require('express');
const cors = require('cors');
const dotenv = require('dotenv');
const https = require('https');
const fs = require('fs');
const httpSignature = require('http-signature');
const crypto = require('crypto');
const morgan = require('morgan');
const winston = require('winston');
const cron = require('node-cron');
const path = require('path')

const wellKnown = require('./lib/wellKnown');
const user = require('./lib/user');
const client = require("./lib/db")
const outbox = require("./lib/outbox")
const inbox = require("./lib/inbox")
const followers = require("./lib/followers")
const following = require("./lib/following")
const activities = require("./lib/activities")
const context = require("./lib/context")
const activityFeed = require("./lib/activityFeed")
const deliveryQueue = require("./lib/deliveryQueue")
const { checkContentType, checkActivityType, checkActor, checkSignature, checkAuth } = require("./lib/middleware")

// Setup
dotenv.config();
const app = express();
app.use(cors());
app.use(express.urlencoded({ extended: true }));
app.use(express.json({
    type: ['application/json', 'application/activity+json', 'application/ld+json'],
    limit: '1mb',
    // Keep the raw body, so the Digest header on incoming activities can be verified
    verify: (req, res, buf) => {
        req.rawBody = buf;
    }
}));

// Logging
const logger = winston.createLogger({
    level: 'info',
    format: winston.format.printf(info => {        
        const message = JSON.parse(info.message);
        return `${info.level}: ${JSON.stringify(message, null, 2)}`;
    }),
    transports: [
        // Roterer ved 10 MB og tek vare på dei 5 siste (access1.log.gz … access5.log.gz)
        new winston.transports.File({
            filename: path.join(__dirname, 'access.log'),
            maxsize: 10 * 1024 * 1024,
            maxFiles: 5,
            tailable: true,
            zippedArchive: true,
            options: { flags: 'a', mode: 0o600 }
        })
    ]
});



// Passwords, cookies and auth headers must never end up in the log
const SECRET_FIELDS = ['password', 'authorization', 'cookie'];

function redact(object) {
    if (!object || typeof object !== 'object') {
        return object;
    }
    const copy = { ...object };
    for (const field of Object.keys(copy)) {
        if (SECRET_FIELDS.includes(field.toLowerCase())) {
            copy[field] = '[redacted]';
        }
    }
    return copy;
}

const morganMiddleware = morgan(function (tokens, req, res) {
    return JSON.stringify({
        method: tokens.method(req, res),
        url: tokens.url(req, res),
        status: tokens.status(req, res),
        contentLength: tokens.res(req, res, 'content-length'),
        responseTime: `${tokens['response-time'](req, res)} ms`,
        headers: redact(req.headers),
        body: redact(req.body)
    });
}, { stream: { write: message => logger.info(message.trim()) } });

app.use(morganMiddleware)

//Routes
app.get('/.well-known/webfinger', wellKnown.webfinger);
app.get('/.well-known/nodeinfo', wellKnown.nodeinfo);
app.get('/nodeinfo/2.0.json', wellKnown.nodeinfo2);
app.get("/u/trondss", user.trondss);
app.get("/u/trondss/icon", user.icon);
app.get("/u/trondss/header", user.header);
app.get("/u/trondss/outbox", outbox.get);
app.get("/u/trondss/following", following.get);
app.get("/u/trondss/followers", followers.get);
app.get("/u/trondss/inbox", inbox.get);
app.get("/u/trondss/notes/:uuid/context", context.serve);
app.get("/u/trondss/:activityType/:uuid", activities.serve);
// Internal, for the blog (not routed by nginx, requires the outbox password)
app.get("/intern/aktivitet", activityFeed.getFeed);
app.get("/intern/svar", activityFeed.getReplies);
app.get("/intern/tagg", activityFeed.getTag);
app.get("/intern/folgjer", activityFeed.getFollowing);
app.post("/intern/hent-innlegg", activityFeed.backfillFollowing);
app.post("/intern/oppdater-bok", activityFeed.updateBook);

app.get("/findUser/:user", checkAuth, following.user);
app.post("/follow/:actor", checkAuth, following.follow);
app.get("/createNote", (req, res) => {
    res.sendFile(__dirname + "/www/createNote.html")
});
app.get("/lookupUser", (req, res) => {
    res.sendFile(__dirname + "/www/userLookup.html")
})

app.post("/u/trondss/inbox", checkContentType, checkActivityType, checkSignature, checkActor, inbox.post);
app.post("/u/trondss/outbox", checkAuth, outbox.post);

cron.schedule('0 * * * *', followers.refresh);
cron.schedule('* * * * *', deliveryQueue.process);

app.listen(1814, () => {
    console.log('Server started on port 1814 http://localhost:1814/');
});