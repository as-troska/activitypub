// Guards against SSRF: anything we fetch because someone else told us the URL
// must be https and resolve to a public address, never localhost or the internal network.
const dns = require('dns').promises;
const net = require('net');

function isPrivateAddress(address) {
    if (net.isIPv4(address)) {
        const [a, b] = address.split('.').map(Number);
        return a === 10 ||
            a === 127 ||
            a === 0 ||
            (a === 169 && b === 254) ||
            (a === 172 && b >= 16 && b <= 31) ||
            (a === 192 && b === 168) ||
            (a === 100 && b >= 64 && b <= 127) ||
            a >= 224;
    }

    const lower = address.toLowerCase();
    if (lower.startsWith('::ffff:')) {
        return isPrivateAddress(lower.slice(7));
    }
    return lower === '::1' ||
        lower === '::' ||
        lower.startsWith('fc') ||
        lower.startsWith('fd') ||
        lower.startsWith('fe80');
}

async function assertSafeUrl(target) {
    let url;
    try {
        url = new URL(target);
    } catch {
        throw new Error(`Invalid URL: ${target}`);
    }

    if (url.protocol !== 'https:') {
        throw new Error(`Refusing non-https URL: ${target}`);
    }
    if (url.port && url.port !== '443') {
        throw new Error(`Refusing non-standard port: ${target}`);
    }

    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    const addresses = net.isIP(hostname)
        ? [{ address: hostname }]
        : await dns.lookup(hostname, { all: true });

    if (addresses.length === 0 || addresses.some(entry => isPrivateAddress(entry.address))) {
        throw new Error(`Refusing private address: ${target}`);
    }

    return url;
}

// fetch() that checks every URL, including redirect targets
async function safeFetch(target, options = {}, maxRedirects = 3) {
    let current = target;

    for (let hop = 0; hop <= maxRedirects; hop++) {
        await assertSafeUrl(current);

        const response = await fetch(current, {
            ...options,
            redirect: 'manual',
            signal: AbortSignal.timeout(10000)
        });

        const location = response.headers.get('location');
        if (response.status >= 300 && response.status < 400 && location) {
            current = new URL(location, current).toString();
            continue;
        }
        return response;
    }

    throw new Error(`Too many redirects: ${target}`);
}

exports.assertSafeUrl = assertSafeUrl;
exports.safeFetch = safeFetch;
exports.isPrivateAddress = isPrivateAddress;
