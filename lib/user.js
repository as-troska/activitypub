const fs = require('fs');

const publicKey = fs.readFileSync('public.pem', 'utf8');
const privateKey = fs.readFileSync('private.pem', 'utf8');

function trondss(req, res) {
    res.statusCode = 200;
    res.setHeader("Content-Type", `application/activity+json`);
    res.json({
        "@context": [
            "https://www.w3.org/ns/activitystreams",
            "https://w3id.org/security/v1"
        ],
        "manuallyApprovesFollowers": false,
        "memorial": false,
        "hideFollows": false,
        "hideFollowers": false,
        "featured": [],
        "type": "Person",
        "id": "https://www.sneaas.no/u/trondss",
        "outbox": "https://www.sneaas.no/u/trondss/outbox",
        "following": "https://www.sneaas.no/u/trondss/following",
        "followers": "https://www.sneaas.no/u/trondss/followers",
        "inbox": "https://www.sneaas.no/u/trondss/inbox",
        "preferredUsername": "trondss",
        "name": "Trond Sneås Skauge",
        "summary": "<p>Norsk- og IT-lærar. Skule, teknologi, litteratur og kultur. Skriv mest på nynorsk, men nyttar òg engelsk når verda bør høyre det.</p><p>Teacher of Norwegian and IT. School, technology, literature and culture. Writes mostly in Norwegian (Nynorsk), but also in English when the world ought to hear it.</p><p>Kryssbrukar frå <a href='https://www.sneaas.no'>sneaas.no</a>: blogg, bøker, plater og filmar. Cross-posting from sneaas.no: blog, books, records and films.</p>",
        "icon": {
            "type": "Image",
            "mediaType": "image/png",
            "url": "https://www.sneaas.no/u/trondss/icon"
        },
        "image": {
            "type": "Image",
            "mediaType": "image/jpeg",
            "url": "https://www.sneaas.no/u/trondss/header"
        },
        "alsoKnownAs": [
            "https://www.github.com/as-troska",
        ],
        "attachment": [
            {
                "type": "PropertyValue",
                "name": "Heimeside",
                "value": "<a href='https://www.sneaas.no' rel='nofollow noopener noreferrer me'><span>sneaas.no</span></a>"
            },
            {
                "type": "PropertyValue", 
                "name": "GitHub", 
                "value": "<a href ='https://github.com/as-troska' rel='nofollow noopener noreferrer me'><span>Github</span></a>"},
            {
                "type": "PropertyValue", 
                "name": "Goodreads", 
                "value": "<a href='https://www.goodreads.com/user/show/10008902-trond-skauge' rel='nofollow noopener noreferrer me'><span>Goodreads</span></a>"
            },    
            {
                "type": "PropertyValue",
                "name": "Letterboxd",
                "value": "<a href='https://letterboxd.com/snegler/' rel='nofollow noopener noreferrer me'><span>Letterboxd</span></a>"
            },
            {
                "type": "PropertyValue",
                "name": "YouTube",
                "value": "<a href='https://www.youtube.com/@trondsneasskauge' rel='nofollow noopener noreferrer me'><span>YouTube</span></a>"
            },
            {
                "type": "PropertyValue", 
                "name": "Steam", 
                "value": "<a href='https://steamcommunity.com/profiles/76561198061168291/' rel='nofollow noopener noreferrer me'><span>Steam</span></a>"
            }
        ],
        "publicKey": {
            "@context": "https://w3id.org/security/v1",
            "@type": "Key",
            "id": "https://www.sneaas.no/u/trondss#main-key",
            "owner": "https://www.sneaas.no/u/trondss",
            "publicKeyPem": publicKey
        }
    });
}

async function icon(req, res) {
    res.sendFile(__dirname + "/ap.png");
}

async function header(req, res) {
    res.sendFile(__dirname + "/header.jpg");
}


exports.trondss = trondss;
exports.icon = icon;
exports.header = header;