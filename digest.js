var crypto = require('node:crypto');
var dns = require('node:dns');
var fs = require('node:fs');
var http = require('node:http');
var https = require('node:https');
var net = require('node:net');
var os = require('node:os');
var path = require('node:path');
var { Transform } = require('node:stream');
var { pipeline } = require('node:stream/promises');
var StreamZip = require('node-stream-zip');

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

async function writeResponseToFile(response, filePath, maxBytes) {
    var size = 0;
    var counter = new Transform({
        transform(chunk, encoding, callback) {
            size += chunk.length;
            if (size > maxBytes) {
                callback(new Error('response too large'));
            } else {
                callback(null, chunk);
            }
        }
    });

    await pipeline(response, counter, fs.createWriteStream(filePath));
    return size;
}

function openZip(filePath) {
    return new Promise((resolve, reject) => {
        var zip = new StreamZip({ file: filePath, storeEntries: true });
        var onError = (error) => zip.close(() => reject(error));
        var onReady = () => {
            zip.removeListener('error', onError);
            resolve(zip);
        };

        zip.once('ready', onReady);
        zip.once('error', onError);
    });
}

function streamEntry(zip, entry) {
    return new Promise((resolve, reject) => {
        zip.stream(entry, (error, stream) => error ? reject(error) : resolve(stream));
    });
}

function closeZip(zip) {
    return new Promise((resolve, reject) => {
        zip.close((error) => error ? reject(error) : resolve());
    });
}

function zipEntryAsFile(entry) {
    if (!entry.isDirectory) return entry;

    var fileEntry = Object.create(entry);
    fileEntry.isDirectory = false;
    return fileEntry;
}

async function calculateDirhash(filePath, maxBytes) {
    var zip = await openZip(filePath);

    try {
        var storedEntries = Object.values(zip.entries());
        if (storedEntries.length !== zip.entriesCount) throw new Error('duplicate zip entries are not supported');
        if (storedEntries.some((entry) => entry.name.includes('\n'))) {
            throw new Error('filenames with newlines are not supported');
        }

        var entries = storedEntries
            .map((entry) => ({ entry, sortName: Buffer.from(entry.name, 'utf8') }))
            .sort((a, b) => Buffer.compare(a.sortName, b.sortName));
        var lines = [];
        var extractedBytes = 0;

        for (var { entry } of entries) {
            var fileHash = crypto.createHash('sha256');
            var input = await streamEntry(zip, zipEntryAsFile(entry));
            for await (var chunk of input) {
                extractedBytes += chunk.length;
                if (extractedBytes > maxBytes) throw new Error('archive too large');
                fileHash.update(chunk);
            }
            lines.push(`${fileHash.digest('hex')}  ${entry.name}\n`);
        }

        return crypto.createHash('sha256').update(lines.join('')).digest();
    } finally {
        await closeZip(zip).catch(() => {});
    }
}

async function calculateDigest(algorithm, encoding, url, options) {
    algorithm = (typeof algorithm !== 'undefined') ?  algorithm : 'sha256'
    encoding = (typeof encoding !== 'undefined') ?  encoding : (algorithm === 'dirhash' ? 'base64' : 'hex')
    options = Object.assign({
        lookup: dns.promises.lookup,
        denied: deniedAddress,
        maxBytes: MAX_BYTES,
        timeout: TOTAL_TIMEOUT,
        headerTimeout: HEADER_TIMEOUT
    }, options);
    var dirhash = algorithm === 'dirhash';
    var hash = dirhash ? null : crypto.createHash(algorithm);
    var size = 0;
    var archiveDir;
    var archivePath;
    var controller = new AbortController();
    var timeout = setTimeout(() => controller.abort(), options.timeout);

    try {
      try {
        var response = await fetchPublic(url, options, controller);

        if (response.statusCode < 200 || response.statusCode > 299) throw new Error('unsuccessful response');
        if (Number(response.headers['content-length']) > options.maxBytes) throw new Error('response too large');

        if (dirhash) {
          archiveDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'digest-'));
          archivePath = path.join(archiveDir, 'package.zip');
          size = await writeResponseToFile(response, archivePath, options.maxBytes);
        } else {
          for await (var chunk of response) {
            size += chunk.length;
            if (size > options.maxBytes) throw new Error('response too large');
            hash.update(chunk);
          }
        }
      } finally {
        clearTimeout(timeout);
        controller.abort();
      }

      var bytes = String(size);
      var digest = dirhash
        ? (await calculateDirhash(archivePath, options.maxBytes)).toString(encoding)
        : hash.digest(encoding);
      var sri = `${algorithm}-${digest}`
      return {algorithm, encoding, digest, url, bytes, sri}
    } finally {
      if (archiveDir) await fs.promises.rm(archiveDir, { recursive: true, force: true });
    }
}

module.exports = calculateDigest;
module.exports.deniedAddress = deniedAddress;
