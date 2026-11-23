var crypto = require('node:crypto');
var dns = require('node:dns');
var http = require('node:http');
var https = require('node:https');
var net = require('node:net');

var HEADER_TIMEOUT = 1000 * 5;
var TOTAL_TIMEOUT = 1000 * 60;
var MAX_BYTES = 1024 * 1024 * 1024;
var MAX_REDIRECTS = 5;
var REDIRECT_STATUSES = [301, 302, 303, 307, 308];

var DENIED_RANGES = [
    '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12',
    '192.0.0.0/24', '192.168.0.0/16', '198.18.0.0/15', '224.0.0.0/4', '240.0.0.0/4',
    '::/128', '::1/128', '64:ff9b::/96', 'fc00::/7', 'fe80::/10', 'ff00::/8'
];

var denied = new net.BlockList();
DENIED_RANGES.forEach((range) => {
    var [prefix, bits] = range.split('/');
    denied.addSubnet(prefix, Number(bits), net.isIPv6(prefix) ? 'ipv6' : 'ipv4');
});

// BlockList matches IPv4-mapped IPv6 addresses against the IPv4 ranges.
function deniedAddress(address) {
    address = address.split('%')[0];
    return denied.check(address, net.isIPv6(address) ? 'ipv6' : 'ipv4');
}

function abortable(promise, signal) {
    return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('timed out')), { once: true });
        promise.then(resolve, reject);
    });
}

async function publicAddresses(hostname, options, signal) {
    var family = net.isIP(hostname);
    var addresses = family
        ? [{ address: hostname, family }]
        : await abortable(options.lookup(hostname, { all: true }), signal);

    if (addresses.length === 0) throw new Error('could not resolve host');
    if (addresses.some((entry) => options.denied(entry.address))) {
        throw new Error('address not allowed');
    }
    return addresses;
}

function request(url, addresses, signal) {
    var client = url.protocol === 'https:' ? https : http;
    return new Promise((resolve, reject) => {
        var req = client.request(url, {
            agent: false,
            signal,
            headers: { accept: '*/*', 'user-agent': 'node' },
            // connect only to the addresses that were checked, so a second DNS answer cannot differ
            lookup: (hostname, opts, callback) => {
                if (opts.all) return callback(null, addresses);
                callback(null, addresses[0].address, addresses[0].family);
            }
        });
        req.on('response', resolve);
        req.on('error', reject);
        req.end();
    });
}

async function fetchPublic(target, options, controller) {
    for (var hops = 0; hops <= MAX_REDIRECTS; hops++) {
        var url = new URL(target);
        if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('unsupported url');

        var headerTimer = setTimeout(() => controller.abort(), options.headerTimeout);
        try {
            var hostname = url.hostname.replace(/^\[|\]$/g, '');
            var addresses = await publicAddresses(hostname, options, controller.signal);
            var response = await request(url, addresses, controller.signal);
        } finally {
            clearTimeout(headerTimer);
        }

        if (!REDIRECT_STATUSES.includes(response.statusCode) || !response.headers.location) return response;

        response.destroy();
        target = new URL(response.headers.location, url);
    }
    throw new Error('too many redirects');
}

async function calculateDigest(algorithm, encoding, url, options) {
    algorithm = (typeof algorithm !== 'undefined') ?  algorithm : 'sha256'
    encoding = (typeof encoding !== 'undefined') ?  encoding : 'hex'
    options = Object.assign({
        lookup: dns.promises.lookup,
        denied: deniedAddress,
        maxBytes: MAX_BYTES,
        timeout: TOTAL_TIMEOUT,
        headerTimeout: HEADER_TIMEOUT
    }, options);
    // TODO support go modules hashing algo

    var hash = crypto.createHash(algorithm);
    var size = 0;
    var controller = new AbortController();
    var timeout = setTimeout(() => controller.abort(), options.timeout);

    try {
      var response = await fetchPublic(url, options, controller);

      if (response.statusCode < 200 || response.statusCode > 299) throw new Error('unsuccessful response');
      if (Number(response.headers['content-length']) > options.maxBytes) throw new Error('response too large');

      for await (var chunk of response) {
        size += chunk.length;
        if (size > options.maxBytes) throw new Error('response too large');
        hash.update(chunk);
      }
    } finally {
      clearTimeout(timeout);
      controller.abort();
    }

    var bytes = String(size);
    var digest = hash.digest(encoding);
    var sri = `${algorithm}-${digest}`
    return {algorithm, encoding, digest, url, bytes, sri}
}

module.exports = calculateDigest;
module.exports.deniedAddress = deniedAddress;
