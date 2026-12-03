// Retries deliveries that failed because the receiving server was down or overloaded.
// The queue lives in MongoDB so it survives restarts. Activities are re-signed on every attempt.
const client = require('./db');
const { sendSignedRequest, KEY_ID } = require('./sign');
const database = "activitypub";

// Wait before attempt 2, 3, ... (about three days in total before giving up)
const BACKOFF_MINUTES = [1, 5, 15, 60, 180, 360, 720, 1440, 1440];

function queue() {
    return client.db(database).collection("deliveryqueue");
}

// Temporary failures worth retrying: server errors, rate limiting, timeouts, network errors (status null)
function isRetryable(status) {
    return status === null || status >= 500 || status === 429 || status === 408;
}

async function enqueue(inbox, activity, lastError, attempts = 1) {
    const now = new Date();
    await queue().insertOne({
        inbox,
        activity,
        attempts,
        createdAt: now,
        nextAttempt: new Date(now.getTime() + BACKOFF_MINUTES[0] * 60 * 1000),
        lastError
    });
}

async function hasPending(inbox) {
    return (await queue().countDocuments({ inbox }, { limit: 1 })) > 0;
}

async function attempt(inbox, activity) {
    try {
        const response = await sendSignedRequest(inbox, KEY_ID, activity);
        return { ok: response.ok, status: response.status, error: `HTTP ${response.status}` };
    } catch (err) {
        return { ok: false, status: null, error: err.message };
    }
}

let running = false;

async function processQueue() {
    if (running) return;
    running = true;
    try {
        const due = await queue().find({ nextAttempt: { $lte: new Date() } }).sort({ createdAt: 1 }).toArray();
        // Keep the order per inbox: if an older activity fails, later ones (e.g. an Update) wait for it
        const blocked = new Set();

        for (const item of due) {
            if (blocked.has(item.inbox)) continue;

            const result = await attempt(item.inbox, item.activity);
            if (result.ok) {
                await queue().deleteOne({ _id: item._id });
                console.log(`Retried delivery to ${item.inbox} succeeded (${item.activity.type} ${item.activity.id}, attempt ${item.attempts + 1})`);
                continue;
            }

            blocked.add(item.inbox);
            const attempts = item.attempts + 1;
            const wait = BACKOFF_MINUTES[attempts - 1];

            if (!isRetryable(result.status) || wait === undefined) {
                await queue().deleteOne({ _id: item._id });
                console.error(`Gave up delivering ${item.activity.type} ${item.activity.id} to ${item.inbox} after ${attempts} attempts: ${result.error}`);
                blocked.delete(item.inbox);
                continue;
            }

            await queue().updateOne({ _id: item._id }, {
                $set: {
                    attempts,
                    nextAttempt: new Date(Date.now() + wait * 60 * 1000),
                    lastError: result.error
                }
            });
            console.error(`Delivery to ${item.inbox} failed again (${result.error}), attempt ${attempts}, next try in ${wait} min`);
        }
    } catch (err) {
        console.error('Processing the delivery queue failed:', err);
    } finally {
        running = false;
    }
}

// Delivers now, or queues the activity if the server is temporarily unavailable.
// Returns 'delivered', 'queued' or 'failed'.
async function deliver(inbox, activity) {
    // Something older is still waiting for this inbox: queue behind it so the order is kept
    if (await hasPending(inbox)) {
        await enqueue(inbox, activity, 'waiting for earlier deliveries', 0);
        return 'queued';
    }

    const result = await attempt(inbox, activity);
    if (result.ok) return 'delivered';

    if (isRetryable(result.status)) {
        await enqueue(inbox, activity, result.error);
        console.error(`Delivery to ${inbox} failed with ${result.error}, queued for retry`);
        return 'queued';
    }

    console.error(`Delivery to ${inbox} failed with ${result.error}`);
    return 'failed';
}

exports.deliver = deliver;
exports.enqueue = enqueue;
exports.process = processQueue;
