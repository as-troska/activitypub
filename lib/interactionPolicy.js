// Interaction policies (GoToSocial vocabulary, used by Mastodon 4.5+) and quote authorizations (FEP-044f).
// Without an explicit policy, Mastodon refuses to let anyone quote (and possibly boost) our notes.

const PUBLIC = 'https://www.w3.org/ns/activitystreams#Public';

const CONTEXT = [
    'https://www.w3.org/ns/activitystreams',
    {
        gts: 'https://gotosocial.org/ns#',
        interactionPolicy: { '@id': 'gts:interactionPolicy', '@type': '@id' },
        canLike: { '@id': 'gts:canLike', '@type': '@id' },
        canReply: { '@id': 'gts:canReply', '@type': '@id' },
        canAnnounce: { '@id': 'gts:canAnnounce', '@type': '@id' },
        canQuote: { '@id': 'gts:canQuote', '@type': '@id' },
        automaticApproval: { '@id': 'gts:automaticApproval', '@type': '@id' },
        manualApproval: { '@id': 'gts:manualApproval', '@type': '@id' },
        QuoteRequest: 'https://w3id.org/fep/044f#QuoteRequest',
        QuoteAuthorization: 'https://w3id.org/fep/044f#QuoteAuthorization',
        interactingObject: { '@id': 'gts:interactingObject', '@type': '@id' },
        interactionTarget: { '@id': 'gts:interactionTarget', '@type': '@id' }
    }
];

// A note of mine that quotes a post also needs the names for the quote. Only on those notes: `quote` means
// something else (the quoted text) in the BookWyrm variant of a book quotation.
const QUOTE_CONTEXT = [CONTEXT[0], {
    ...CONTEXT[1],
    quote: { '@id': 'https://w3id.org/fep/044f#quote', '@type': '@id' },
    quoteAuthorization: { '@id': 'https://w3id.org/fep/044f#quoteAuthorization', '@type': '@id' },
    quoteUri: 'http://fedibird.com/ns#quoteUri',
    _misskey_quote: 'https://misskey-hub.net/ns#_misskey_quote'
}];

function contextOf(note) {
    return note?.quote ? QUOTE_CONTEXT : CONTEXT;
}

// Everyone may like, reply to, boost and quote, without approval
const OPEN_POLICY = {
    canLike: { automaticApproval: [PUBLIC] },
    canReply: { automaticApproval: [PUBLIC] },
    canAnnounce: { automaticApproval: [PUBLIC] },
    canQuote: { automaticApproval: [PUBLIC] }
};

exports.CONTEXT = CONTEXT;
exports.contextOf = contextOf;
exports.OPEN_POLICY = OPEN_POLICY;
