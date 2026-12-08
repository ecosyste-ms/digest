var { describe, it, before, after } = require('node:test');
var assert = require('node:assert');
var http = require('node:http');
var crypto = require('node:crypto');
var calculateDigest = require('../digest.js');

var net = require('node:net');
var dns = require('node:dns');
var { deniedAddress } = calculateDigest;

var testContent = 'hello world';
var moduleZip = Buffer.from('UEsDBBQAAAAIADCZh13IqqKUGwAAAB0AAAAeAAAAZXhhbXBsZS5jb20vbW9kQHYxLjAuMC9tYWluLmdvK0hMzk5MT1XITczM4+JKK81LBjM1NBWqa7kAUEsDBBQAAAAIADCZh13/QzLBIgAAACAAAAAdAAAAZXhhbXBsZS5jb20vbW9kQHYxLjAuMC9nby5tb2TLzU8pzUlVSK1IzC3ISdVLzs/Vz81P4eJKz1cw1DMy5AIAUEsBAhQAFAAAAAgAMJmHXciqopQbAAAAHQAAAB4AAAAAAAAAAAAAAIABAAAAAGV4YW1wbGUuY29tL21vZEB2MS4wLjAvbWFpbi5nb1BLAQIUABQAAAAIADCZh13/QzLBIgAAACAAAAAdAAAAAAAAAAAAAACAAVcAAABleGFtcGxlLmNvbS9tb2RAdjEuMC4wL2dvLm1vZFBLBQYAAAAAAgACAJcAAAC0AAAAAAA=', 'base64');
var compressedLargeZip = Buffer.from('UEsDBBQAAAAIADmZh12DmV+oCwAAAOgDAAAgAAAAZXhhbXBsZS5jb20vbW9kQHYxLjAuMC9sYXJnZS50eHQzMBgFo2AUDHcAAFBLAQIUABQAAAAIADmZh12DmV+oCwAAAOgDAAAgAAAAAAAAAAAAAACAAQAAAABleGFtcGxlLmNvbS9tb2RAdjEuMC4wL2xhcmdlLnR4dFBLBQYAAAAAAQABAE4AAABJAAAAAAA=', 'base64');
var directoryEntriesZip = Buffer.from('UEsDBBQAAAAIAHCfh10AAAAAAgAAAAAAAAAEAAAAZGlyLwMAUEsDBBQAAAAIAHCfh12DFtyMAwAAAAEAAAAMAAAAZGlyL2ZpbGUudHh0qwAAUEsBAhQDFAAAAAgAcJ+HXQAAAAACAAAAAAAAAAQAAAAAAAAAAAAQAP1BAAAAAGRpci9QSwECFAMUAAAACABwn4ddgxbcjAMAAAABAAAADAAAAAAAAAAAAAAAgAEkAAAAZGlyL2ZpbGUudHh0UEsFBgAAAAACAAIAbAAAAFEAAAAAAA==', 'base64');
var unicodeNamesZip = Buffer.from('UEsDBBQAAAgIAHCfh12DFtyMAwAAAAEAAAAIAAAA8JCAgC50eHSrAABQSwMEFAAACAgAcJ+HXRUm2/sDAAAAAQAAAAcAAADugIAudHh0qwQAUEsBAhQDFAAACAgAcJ+HXYMW3IwDAAAAAQAAAAgAAAAAAAAAAAAAAIABAAAAAPCQgIAudHh0UEsBAhQDFAAACAgAcJ+HXRUm2/sDAAAAAQAAAAcAAAAAAAAAAAAAAIABKQAAAO6AgC50eHRQSwUGAAAAAAIAAgBrAAAAUQAAAAAA', 'base64');
var duplicateEntriesZip = Buffer.from('UEsDBBQAAAAIAHCfh11X7nGSBwAAAAUAAAAFAAAAYS50eHRLyywqLgEAUEsDBBQAAAAIAHCfh11pER+2CAAAAAYAAAAFAAAAYS50eHQrTk3Oz0sBAFBLAQIUAxQAAAAIAHCfh11X7nGSBwAAAAUAAAAFAAAAAAAAAAAAAACAAQAAAABhLnR4dFBLAQIUAxQAAAAIAHCfh11pER+2CAAAAAYAAAAFAAAAAAAAAAAAAACAASoAAABhLnR4dFBLBQYAAAAAAgACAGYAAABVAAAAAAA=', 'base64');
var newlineNameZip = Buffer.from('UEsDBBQAAAAIAHCfh12DFtyMAwAAAAEAAAAHAAAAYQpiLnR4dKsAAFBLAQIUAxQAAAAIAHCfh12DFtyMAwAAAAEAAAAHAAAAAAAAAAAAAACAAQAAAABhCmIudHh0UEsFBgAAAAABAAEANQAAACgAAAAAAA==', 'base64');
var testServer;
var testUrl;
var testPort;
var hits = [];

// the fixture servers listen on loopback, which the default rules deny
var local = { denied: () => false };
var onlyFixture = {
    denied: (address) => address !== '127.0.0.1' && deniedAddress(address),
    lookup: async (hostname, options) => hostname === 'localhost'
        ? [{ address: '::1', family: 6 }]
        : dns.promises.lookup(hostname, options)
};

before(() => {
    return new Promise((resolve) => {
        testServer = http.createServer((req, res) => {
            hits.push(req.url);
            var redirect = new URL(req.url, testUrl).searchParams.get('to');
            if (req.url.startsWith('/redirect')) {
                res.writeHead(302, { location: redirect });
                res.end();
            } else if (req.url.startsWith('/status/')) {
                res.writeHead(Number(req.url.split('/')[2]));
                res.end('error body');
            } else if (req.url === '/loop') {
                res.writeHead(302, { location: '/loop' });
                res.end();
            } else if (req.url === '/declared-large') {
                res.writeHead(200, { 'content-length': '5000' });
                res.end('x'.repeat(5000));
            } else if (req.url === '/stream-large') {
                res.writeHead(200);
                res.write('x'.repeat(2500));
                res.end('x'.repeat(2500));
            } else if (req.url === '/slow-body') {
                res.writeHead(200);
                res.write('a');
                var timer = setTimeout(() => res.end('b'), 5000);
                res.on('close', () => clearTimeout(timer));
            } else if (req.url === '/slow-headers') {
                var headerTimer = setTimeout(() => res.end('late'), 5000);
                res.on('close', () => clearTimeout(headerTimer));
            } else if (req.url === '/empty') {
                res.writeHead(200, { 'content-length': '0' });
                res.end('');
            } else if (req.url === '/no-content-length') {
                res.writeHead(200);
                res.end(testContent);
            } else if (req.url === '/large-header') {
                res.writeHead(200, { 'content-length': '999' });
                res.end(testContent);
            } else if (req.url === '/binary') {
                var buf = Buffer.from([0x00, 0x01, 0x02, 0xff]);
                res.writeHead(200, { 'content-length': String(buf.length) });
                res.end(buf);
            } else if (req.url === '/module.zip') {
                res.writeHead(200, { 'content-length': String(moduleZip.length) });
                res.end(moduleZip);
            } else if (req.url === '/compressed-large.zip') {
                res.writeHead(200, { 'content-length': String(compressedLargeZip.length) });
                res.end(compressedLargeZip);
            } else if (req.url === '/directory-entries.zip') {
                res.writeHead(200, { 'content-length': String(directoryEntriesZip.length) });
                res.end(directoryEntriesZip);
            } else if (req.url === '/unicode-names.zip') {
                res.writeHead(200, { 'content-length': String(unicodeNamesZip.length) });
                res.end(unicodeNamesZip);
            } else if (req.url === '/duplicate-entries.zip') {
                res.writeHead(200, { 'content-length': String(duplicateEntriesZip.length) });
                res.end(duplicateEntriesZip);
            } else if (req.url === '/newline-name.zip') {
                res.writeHead(200, { 'content-length': String(newlineNameZip.length) });
                res.end(newlineNameZip);
            } else {
                res.writeHead(200, { 'content-length': String(Buffer.byteLength(testContent)) });
                res.end(testContent);
            }
        });
        testServer.listen(0, () => {
            var addr = testServer.address();
            testPort = addr.port;
            testUrl = `http://127.0.0.1:${addr.port}`;
            resolve();
        });
    });
});

after(() => {
    testServer.close();
});

describe('calculateDigest', () => {
    it('returns sha256 hex digest by default', async () => {
        var result = await calculateDigest(undefined, undefined, testUrl + '/test', local);
        var expected = crypto.createHash('sha256').update(testContent).digest('hex');
        assert.strictEqual(result.algorithm, 'sha256');
        assert.strictEqual(result.encoding, 'hex');
        assert.strictEqual(result.digest, expected);
    });

    it('returns correct SRI string', async () => {
        var result = await calculateDigest(undefined, undefined, testUrl + '/test', local);
        var expected = crypto.createHash('sha256').update(testContent).digest('hex');
        assert.strictEqual(result.sri, `sha256-${expected}`);
    });

    it('supports md5 algorithm', async () => {
        var result = await calculateDigest('md5', undefined, testUrl + '/test', local);
        var expected = crypto.createHash('md5').update(testContent).digest('hex');
        assert.strictEqual(result.algorithm, 'md5');
        assert.strictEqual(result.digest, expected);
    });

    it('supports sha512 algorithm', async () => {
        var result = await calculateDigest('sha512', undefined, testUrl + '/test', local);
        var expected = crypto.createHash('sha512').update(testContent).digest('hex');
        assert.strictEqual(result.algorithm, 'sha512');
        assert.strictEqual(result.digest, expected);
    });

    it('supports base64 encoding', async () => {
        var result = await calculateDigest('sha256', 'base64', testUrl + '/test', local);
        var expected = crypto.createHash('sha256').update(testContent).digest('base64');
        assert.strictEqual(result.encoding, 'base64');
        assert.strictEqual(result.digest, expected);
    });

    it('returns the number of bytes read', async () => {
        var result = await calculateDigest(undefined, undefined, testUrl + '/test', local);
        assert.strictEqual(result.bytes, String(Buffer.byteLength(testContent)));
    });

    it('returns the requested url', async () => {
        var url = testUrl + '/test';
        var result = await calculateDigest(undefined, undefined, url, local);
        assert.strictEqual(result.url, url);
    });

    it('handles empty content', async () => {
        var result = await calculateDigest(undefined, undefined, testUrl + '/empty', local);
        var expected = crypto.createHash('sha256').update('').digest('hex');
        assert.strictEqual(result.digest, expected);
    });

    it('hashes binary content by raw bytes, not utf-8 decoded text', async () => {
        var result = await calculateDigest(undefined, undefined, testUrl + '/binary', local);
        var raw = Buffer.from([0x00, 0x01, 0x02, 0xff]);
        var expected = crypto.createHash('sha256').update(raw).digest('hex');
        assert.strictEqual(result.digest, expected);
        assert.strictEqual(result.bytes, String(raw.length));
    });

    it('counts bytes when there is no content-length header', async () => {
        var result = await calculateDigest(undefined, undefined, testUrl + '/no-content-length', local);
        assert.strictEqual(result.bytes, String(Buffer.byteLength(testContent)));
    });

    it('supports dirhash for go module zips', async () => {
        var result = await calculateDigest('dirhash', undefined, testUrl + '/module.zip', local);
        var expected = '2y08rqME7WRe5r+malWqjMKd0NI5SG3BWf0fFdRn0Ok=';

        assert.strictEqual(result.algorithm, 'dirhash');
        assert.strictEqual(result.encoding, 'base64');
        assert.strictEqual(result.digest, expected);
        assert.strictEqual(result.bytes, String(moduleZip.length));
        assert.strictEqual(result.sri, `dirhash-${expected}`);
    });

    it('sorts dirhash entries by filename and encodes the final digest as requested', async () => {
        var result = await calculateDigest('dirhash', 'hex', testUrl + '/module.zip', local);
        assert.strictEqual(result.digest, 'db2d3caea304ed645ee6bfa66a55aa8cc29dd0d239486dc159fd1f15d467d0e9');
    });

    it('includes directory entries in the Go HashZip digest', async () => {
        var result = await calculateDigest('dirhash', 'base64', testUrl + '/directory-entries.zip', local);
        assert.strictEqual(result.digest, 'jhSNlqXpC472jfkEDe7KNGyZ5w+oiPotUq2LezJ2V+Y=');
    });

    it('sorts dirhash filenames as UTF-8 bytes', async () => {
        var result = await calculateDigest('dirhash', 'base64', testUrl + '/unicode-names.zip', local);
        assert.strictEqual(result.digest, 'tr0gquyDCaS9/EX1wYZs0q2M5xiOQ96vxK37D6vyqlU=');
    });

    it('rejects duplicate zip entries rather than hashing an ambiguous archive', async () => {
        await assert.rejects(
            calculateDigest('dirhash', 'base64', testUrl + '/duplicate-entries.zip', local),
            /duplicate zip entries/
        );
    });

    it('rejects filenames with newlines', async () => {
        await assert.rejects(
            calculateDigest('dirhash', 'base64', testUrl + '/newline-name.zip', local),
            /filenames with newlines/
        );
    });

    it('rejects a dirhash archive that expands beyond the size cap', async () => {
        var options = { ...local, maxBytes: 500 };
        await assert.rejects(
            calculateDigest('dirhash', 'base64', testUrl + '/compressed-large.zip', options),
            /archive too large/
        );
    });

    it('rejects dirhash for content that is not a zip archive', async () => {
        await assert.rejects(calculateDigest('dirhash', 'base64', testUrl + '/test', local));
    });
});

describe('unsuccessful responses', () => {
    [300, 304, 403, 404, 500].forEach((status) => {
        it(`rejects a ${status} response instead of hashing its body`, async () => {
            await assert.rejects(
                calculateDigest(undefined, undefined, `${testUrl}/status/${status}`, local),
                /unsuccessful response/
            );
        });
    });

    it('rejects a redirect that ends in an error', async () => {
        var url = `${testUrl}/redirect?to=/status/404`;
        await assert.rejects(calculateDigest(undefined, undefined, url, local), /unsuccessful response/);
    });
});

describe('deniedAddress', () => {
    var deniedAddresses = [
        '0.0.0.0', '10.1.2.3', '100.64.0.1', '127.0.0.1', '127.255.255.254', '169.254.169.254',
        '172.16.0.1', '172.31.255.255', '192.168.1.1', '198.18.0.1', '224.0.0.1', '255.255.255.255',
        '::', '::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:10.0.0.1', '::ffff:169.254.169.254',
        '64:ff9b::7f00:1', 'fc00::1', 'fd00:ec2::254', 'fe80::1', 'fe80::1%lo0', 'ff02::1'
    ];
    var allowedAddresses = [
        '1.1.1.1', '8.8.8.8', '100.63.255.255', '100.128.0.1', '172.15.255.255', '172.32.0.1',
        '2606:4700:4700::1111', '::ffff:8.8.8.8'
    ];

    deniedAddresses.forEach((address) => {
        it(`denies ${address}`, () => assert.strictEqual(deniedAddress(address), true));
    });

    allowedAddresses.forEach((address) => {
        it(`allows ${address}`, () => assert.strictEqual(deniedAddress(address), false));
    });
});

describe('internal addresses', () => {
    it('rejects loopback in every spelling without connecting', async () => {
        var urls = [
            `http://127.0.0.1:${testPort}/secret`,
            `http://localhost:${testPort}/secret`,
            `http://[::1]:${testPort}/secret`,
            `http://[::ffff:127.0.0.1]:${testPort}/secret`,
            `http://2130706433:${testPort}/secret`,
            `http://0x7f.1:${testPort}/secret`
        ];
        hits.length = 0;
        for (var url of urls) {
            await assert.rejects(calculateDigest(undefined, undefined, url), /address not allowed/, url);
        }
        assert.deepStrictEqual(hits, []);
    });

    it('rejects private, link-local and metadata addresses', async () => {
        var urls = ['http://10.0.0.1/', 'http://192.168.0.1/', 'http://169.254.169.254/latest/meta-data/', 'http://[fd00:ec2::254]/'];
        for (var url of urls) {
            await assert.rejects(calculateDigest(undefined, undefined, url), /address not allowed/, url);
        }
    });

    it('rejects a hostname when any resolved address is denied', async () => {
        var lookup = async () => [{ address: '93.184.216.34', family: 4 }, { address: '127.0.0.1', family: 4 }];
        await assert.rejects(
            calculateDigest(undefined, undefined, `http://mixed.test:${testPort}/secret`, { lookup }),
            /address not allowed/
        );
    });

    it('rejects non-http schemes', async () => {
        var urls = ['file:///etc/passwd', 'data:text/plain,hello', 'ftp://example.com/file', 'gopher://example.com/'];
        for (var url of urls) {
            await assert.rejects(calculateDigest(undefined, undefined, url), /unsupported url/, url);
        }
    });

    it('connects to the address that was checked, resolving once', async () => {
        var calls = 0;
        var lookup = async () => {
            calls++;
            return [{ address: calls === 1 ? '127.0.0.1' : '127.0.0.2', family: 4 }];
        };
        var result = await calculateDigest(undefined, undefined, `http://rebind.test:${testPort}/test`, {
            lookup,
            denied: (address) => address !== '127.0.0.1'
        });
        assert.strictEqual(calls, 1);
        assert.strictEqual(result.bytes, String(Buffer.byteLength(testContent)));
    });
});

describe('redirects', () => {
    it('follows a redirect to an allowed address', async () => {
        var url = `${testUrl}/redirect?to=${encodeURIComponent(testUrl + '/test')}`;
        var result = await calculateDigest(undefined, undefined, url, onlyFixture);
        var expected = crypto.createHash('sha256').update(testContent).digest('hex');
        assert.strictEqual(result.digest, expected);
        assert.strictEqual(result.url, url);
    });

    it('follows a relative redirect', async () => {
        var result = await calculateDigest(undefined, undefined, `${testUrl}/redirect?to=/test`, onlyFixture);
        assert.strictEqual(result.bytes, String(Buffer.byteLength(testContent)));
    });

    it('rejects a redirect to a denied address without connecting', async () => {
        var targets = [
            `http://[::1]:${testPort}/secret`,
            `http://localhost:${testPort}/secret`,
            `http://[::ffff:127.0.0.2]:${testPort}/secret`,
            'http://169.254.169.254/latest/meta-data/'
        ];
        hits.length = 0;
        for (var target of targets) {
            var url = `${testUrl}/redirect?to=${encodeURIComponent(target)}`;
            await assert.rejects(calculateDigest(undefined, undefined, url, onlyFixture), /address not allowed/, target);
        }
        assert.ok(!hits.includes('/secret'));
        assert.strictEqual(hits.length, targets.length);
    });

    it('rejects a redirect to a non-http scheme', async () => {
        var url = `${testUrl}/redirect?to=${encodeURIComponent('file:///etc/passwd')}`;
        await assert.rejects(calculateDigest(undefined, undefined, url, onlyFixture), /unsupported url/);
    });

    it('gives up on a redirect loop', async () => {
        await assert.rejects(calculateDigest(undefined, undefined, testUrl + '/loop', onlyFixture), /too many redirects/);
    });
});

describe('limits', () => {
    it('rejects a body larger than the cap when content-length declares it', async () => {
        var options = { ...local, maxBytes: 1000 };
        await assert.rejects(calculateDigest(undefined, undefined, testUrl + '/declared-large', options), /response too large/);
    });

    it('rejects a body larger than the cap when there is no content-length', async () => {
        var options = { ...local, maxBytes: 1000 };
        await assert.rejects(calculateDigest(undefined, undefined, testUrl + '/stream-large', options), /response too large/);
    });

    it('accepts a body exactly at the cap', async () => {
        var options = { ...local, maxBytes: 5000 };
        var result = await calculateDigest(undefined, undefined, testUrl + '/stream-large', options);
        assert.strictEqual(result.bytes, '5000');
    });

    it('never reads past a content-length that understates the body', async () => {
        var liar = net.createServer((socket) => {
            socket.on('error', () => {});
            socket.once('data', () => {
                socket.end('HTTP/1.1 200 OK\r\ncontent-length: 5\r\nconnection: close\r\n\r\n' + 'x'.repeat(5000));
            });
        });
        await new Promise((resolve) => liar.listen(0, '127.0.0.1', resolve));
        try {
            var url = `http://127.0.0.1:${liar.address().port}/`;
            var result = await calculateDigest(undefined, undefined, url, { ...local, maxBytes: 1000 });
            assert.strictEqual(result.bytes, '5');
            assert.strictEqual(result.digest, crypto.createHash('sha256').update('xxxxx').digest('hex'));
        } finally {
            liar.close();
        }
    });

    it('times out a body that is still downloading', async () => {
        var start = Date.now();
        var options = { ...local, timeout: 200 };
        await assert.rejects(calculateDigest(undefined, undefined, testUrl + '/slow-body', options));
        assert.ok(Date.now() - start < 2000);
    });

    it('times out waiting for headers', async () => {
        var start = Date.now();
        var options = { ...local, headerTimeout: 200 };
        await assert.rejects(calculateDigest(undefined, undefined, testUrl + '/slow-headers', options));
        assert.ok(Date.now() - start < 2000);
    });
});
