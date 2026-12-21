import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server.js');
const PASSWORD = 'test-password-1';
const running = [];
let nextClient = 1;

after(async () => {
  for (const app of running) await app.remove();
});

async function freePort() {
  const probe = net.createServer().listen(0, '127.0.0.1');
  await new Promise((resolve) => probe.once('listening', resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function startApp(env = {}) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'jaffdrop-test-'));
  const port = await freePort();
  let child;

  async function start() {
    child = spawn(process.execPath, [SERVER], {
      env: {
        ...process.env,
        DROP_HOST: '127.0.0.1',
        DROP_PORT: String(port),
        DROP_DATA_DIR: path.join(dir, 'data'),
        DROP_FILE_DIR: path.join(dir, 'files'),
        DROP_UPLOAD_DIR: path.join(dir, 'uploads'),
        DROP_ADMIN_PASSWORD: PASSWORD,
        DROP_MIN_FREE: '0',
        ...env
      },
      stdio: ['ignore', 'pipe', 'inherit']
    });
    await new Promise((resolve, reject) => {
      child.stdout.once('data', resolve);
      child.once('exit', (code) => reject(new Error(`server exited with ${code}`)));
    });
  }

  async function stop() {
    if (child.exitCode !== null || child.signalCode) return;
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill();
    await exited;
  }

  // Every client gets its own address, because rate limits count per address.
  function client(ip = `198.51.100.${nextClient++}`) {
    const headers = { 'X-Forwarded-For': ip };
    const self = {
      headers,
      request(method, target, { body = null, headers: extra = {} } = {}) {
        return new Promise((resolve, reject) => {
          const req = http.request({ host: '127.0.0.1', port, method, path: target, headers: { ...headers, ...extra }, agent: false }, (res) => {
            const parts = [];
            res.on('data', (part) => parts.push(part));
            res.on('error', reject);
            res.on('end', () => {
              const buffer = Buffer.concat(parts);
              let json = null;
              try {
                json = JSON.parse(buffer);
              } catch {
                // Not a JSON response.
              }
              resolve({ status: res.statusCode, headers: res.headers, buffer, json });
            });
          });
          req.on('error', reject);
          req.end(body);
        });
      },
      json(method, target, value, extra = {}) {
        return self.request(method, target, { body: JSON.stringify(value), headers: { 'Content-Type': 'application/json', ...extra } });
      },
      get: (target, extra) => self.request('GET', target, { headers: extra }),
      async login() {
        const response = await self.json('POST', '/api/login', { password: PASSWORD });
        assert.equal(response.status, 200);
        headers.Cookie = response.headers['set-cookie'][0].split(';')[0];
        return self;
      },
      async upload(name, content, { type = 'application/octet-stream', share = null } = {}) {
        const response = await self.request('POST', '/api/public/files', {
          body: Buffer.from(content),
          headers: {
            'Content-Type': type,
            'Content-Length': Buffer.byteLength(content),
            'X-File-Name': encodeURIComponent(name),
            ...(share ? { 'X-Share-Options': encodeURIComponent(JSON.stringify(share)) } : {})
          }
        });
        assert.equal(response.status, 201, JSON.stringify(response.json));
        return response.json;
      }
    };
    return self;
  }

  const app = { dir, port, client, start, stop, remove: async () => { await stop(); await fsp.rm(dir, { recursive: true, force: true }); } };
  running.push(app);
  await start();
  return app;
}

async function openUpload(client, size, chunkSize, extra = {}) {
  const response = await client.json('POST', '/api/public/uploads', { name: 'data.bin', size, chunkSize, ...extra });
  assert.equal(response.status, 201, JSON.stringify(response.json));
  return `/api/public/uploads/${response.json.uploadId}`;
}

describe('uploads', () => {
  let app;
  before(async () => { app = await startApp(); });

  test('chunks in any order give the original file and hash', async () => {
    const client = app.client();
    const data = crypto.randomBytes(1_000_003);
    const chunkSize = 64 * 1024;
    const url = await openUpload(client, data.length, chunkSize);
    const indexes = Array.from({ length: Math.ceil(data.length / chunkSize) }, (_, index) => index).reverse();
    const statuses = await Promise.all(indexes.map((index) => client.request('POST', `${url}/chunks/${index}`, {
      body: data.subarray(index * chunkSize, (index + 1) * chunkSize)
    }).then((response) => response.status)));
    assert.deepEqual(new Set(statuses), new Set([200]));

    const done = await client.json('POST', `${url}/complete`, {});
    assert.equal(done.status, 201);
    assert.equal(done.json.file.sha256, crypto.createHash('sha256').update(data).digest('hex'));
    assert.deepEqual((await client.get(done.json.directUrl)).buffer, data);

    const again = await client.json('POST', `${url}/complete`, {});
    assert.deepEqual(again.json, done.json, 'a repeated complete returns the same result');
  });

  test('an oversized chunk cannot damage its neighbour', async () => {
    const client = app.client();
    const url = await openUpload(client, 2048, 1024);
    await client.request('POST', `${url}/chunks/1`, { body: Buffer.alloc(1024, 'B') });
    await client.request('POST', `${url}/chunks/0`, { body: Buffer.alloc(2048, 'X'), headers: { 'Transfer-Encoding': 'chunked' } }).catch(() => {});
    await client.request('POST', `${url}/chunks/0`, { body: Buffer.alloc(1024, 'A') });
    const done = await client.json('POST', `${url}/complete`, {});
    assert.equal((await client.get(done.json.directUrl)).buffer.toString(), 'A'.repeat(1024) + 'B'.repeat(1024));
  });

  test('a stored chunk can be sent again and missing ones are reported', async () => {
    const client = app.client();
    const url = await openUpload(client, 6, 3);
    for (let round = 0; round < 2; round += 1) {
      assert.equal((await client.request('POST', `${url}/chunks/0`, { body: 'abc' })).status, 200);
    }
    const early = await client.json('POST', `${url}/complete`, {});
    assert.equal(early.status, 409);
    assert.deepEqual(early.json.received, [0]);
  });

  test('a retry replaces an attempt that is still hanging', async () => {
    const client = app.client();
    const url = await openUpload(client, 1000, 1000);
    const stuck = http.request({ host: '127.0.0.1', port: app.port, method: 'POST', path: `${url}/chunks/0`, headers: { ...client.headers, 'Content-Length': 1000 } });
    stuck.on('error', () => {});
    stuck.write('x'.repeat(100));
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal((await client.request('POST', `${url}/chunks/0`, { body: Buffer.alloc(1000, 'y') })).status, 200);
    const done = await client.json('POST', `${url}/complete`, {});
    assert.equal((await client.get(done.json.directUrl)).buffer.toString(), 'y'.repeat(1000));
  });

  test('uploads, sessions and results survive a restart', async () => {
    const own = await startApp();
    const client = await own.client().login();
    const url = await openUpload(client, 6, 3);
    await client.request('POST', `${url}/chunks/1`, { body: 'def' });
    await own.stop();
    await own.start();
    assert.deepEqual((await client.get(url)).json.received, [1]);
    await client.request('POST', `${url}/chunks/0`, { body: 'abc' });
    const done = await client.json('POST', `${url}/complete`, {});
    assert.equal(done.json.file.sha256, crypto.createHash('sha256').update('abcdef').digest('hex'));
    assert.equal((await client.get('/api/session')).status, 200);
  });

  test('empty files and repeated single uploads work', async () => {
    const client = app.client();
    assert.equal((await client.upload('empty.txt', '')).file.size, 0);
    const url = await openUpload(client, 0, 1024);
    assert.equal((await client.request('POST', `${url}/chunks/0`, { body: '' })).status, 200);
    assert.equal((await client.json('POST', `${url}/complete`, {})).status, 201);

    const headers = { 'X-File-Name': 'a.txt', 'X-Upload-Id': crypto.randomUUID() };
    const first = await client.request('POST', '/api/public/files', { body: 'a', headers });
    const second = await client.request('POST', '/api/public/files', { body: 'a', headers });
    assert.equal(first.json.file.id, second.json.file.id);
  });

  test('absurd chunk counts are refused', async () => {
    const response = await app.client().json('POST', '/api/public/uploads', { name: 'x', size: Number.MAX_SAFE_INTEGER, chunkSize: 1 });
    assert.equal(response.status, 400);
  });

  test('size limit, quota and free space are enforced', async () => {
    const small = await startApp({ DROP_PUBLIC_MAX_FILE: '1K', DROP_PUBLIC_QUOTA: '1500' });
    const client = small.client();
    const init = (size) => client.json('POST', '/api/public/uploads', { name: 'x', size, chunkSize: 1024 });
    assert.equal((await init(2000)).json.error, 'file_too_large');
    await client.upload('a', 'x'.repeat(1000));
    assert.equal((await init(1000)).json.error, 'public_quota_reached');

    const full = await startApp({ DROP_MIN_FREE: '9000T' });
    assert.equal((await full.client().json('POST', '/api/public/uploads', { name: 'x', size: 1, chunkSize: 1 })).status, 507);
  });

  test('uploader can delete their file, others cannot', async () => {
    const client = app.client();
    const { file, deleteToken, shareUrl } = await client.upload('mine.txt', 'x');
    const remove = (token) => client.request('DELETE', `/api/public/files/${file.id}`, { headers: { 'X-Delete-Token': token } });
    assert.equal((await remove('wrong')).status, 404);
    assert.equal((await remove(deleteToken)).status, 200);
    assert.equal((await client.get(`${shareUrl}/info`)).status, 404);
  });
});

describe('downloads and shares', () => {
  let app;
  let admin;
  before(async () => {
    app = await startApp();
    admin = await app.client().login();
  });

  test('uploaded pages never run on this origin', async () => {
    const client = app.client();
    for (const [name, type] of [['a.txt', 'text/html'], ['a.html', 'text/html'], ['a.svg', 'image/svg+xml'], ['a.xhtml', 'application/xhtml+xml']]) {
      const { shareUrl } = await client.upload(name, '<script>alert(1)</script>', { type });
      const { headers } = await client.get(`${shareUrl}/raw`);
      assert.match(headers['content-security-policy'], /; sandbox$/, name);
      if (type !== 'image/svg+xml') assert.equal(headers['content-type'], 'text/plain; charset=utf-8');
    }
  });

  test('Office files are not mistaken for source code', async () => {
    const { file } = await app.client().upload('a.docx', 'x', { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
    assert.equal(file.preview, null);
  });

  test('broken names and types stay downloadable', async () => {
    const client = app.client();
    for (const name of [`${'a'.repeat(511)}😀.txt`, 'Übergrößen "x" 100%.txt', '../../etc/passwd']) {
      const { directUrl } = await client.upload(name, 'ok');
      assert.equal((await client.get(directUrl)).status, 200, name);
    }
    const init = await client.json('POST', '/api/public/uploads', { name: 'x', size: 1, chunkSize: 1, mime: 'a/b\u0001c' });
    assert.equal(init.json.mime, 'application/octet-stream');
  });

  test('ranges, If-Range and caching', async () => {
    const client = app.client();
    const { directUrl, shareUrl } = await client.upload('r.txt', '0123456789');
    const range = async (value, extra = {}) => {
      const response = await client.get(directUrl, { Range: value, ...extra });
      return `${response.status} ${response.buffer}`;
    };
    assert.equal(await range('bytes=2-4'), '206 234');
    assert.equal(await range('bytes=-3'), '206 789');
    assert.equal(await range('bytes=20-'), '416 ');
    assert.equal(await range('bytes=0-1,4-5'), '200 0123456789');
    assert.equal(await range('bytes=2-4', { 'If-Range': '"other"' }), '200 0123456789');
    const { headers } = await client.get(`${shareUrl}/raw`);
    assert.equal((await client.get(`${shareUrl}/raw`, { 'If-None-Match': headers.etag })).status, 304);
  });

  test('a download limit counts downloads, not range requests, and has no bypass', async () => {
    const visitor = app.client();
    const { shareUrl, directUrl } = await visitor.upload('l.txt', '0123456789', { share: { maxDownloads: 1 } });
    assert.equal((await visitor.get(`${shareUrl}/raw`)).status, 403);
    assert.equal((await visitor.get(directUrl, { Range: 'bytes=0-4' })).status, 206);
    assert.equal((await visitor.get(directUrl, { Range: 'bytes=5-' })).status, 206);
    assert.equal((await visitor.get(directUrl)).status, 410);
    assert.equal((await app.client().get(directUrl, { Range: 'bytes=5-' })).status, 410);
  });

  test('password shares open only with the password', async () => {
    const visitor = app.client();
    const { shareUrl, directUrl } = await visitor.upload('p.txt', 'secret', { share: { password: 'pässwort' } });
    assert.equal((await visitor.get(`${shareUrl}/raw`)).status, 401);
    assert.equal((await visitor.get(directUrl)).status, 401);
    const page = await visitor.get(directUrl, { Accept: 'text/html' });
    assert.equal(page.status, 302);
    assert.equal(page.headers.location, shareUrl);

    assert.equal((await visitor.json('POST', `${shareUrl}/auth`, { password: 'nope' })).status, 401);
    const auth = await visitor.json('POST', `${shareUrl}/auth`, { password: 'pässwort' });
    visitor.headers.Cookie = auth.headers['set-cookie'][0].split(';')[0];
    const info = (await visitor.get(`${shareUrl}/info`)).json;
    assert.equal(info.authorized, true);
    assert.equal((await app.client().get(info.directUrl)).buffer.toString(), 'secret');
    assert.equal((await app.client().get(info.directUrl.replace(/access=\d+/, 'access=9999999999'))).status, 401);
  });

  test('public expiry can be shortened but not extended', async () => {
    const client = app.client();
    const hours = async (expiresInSeconds) => {
      const { expiresAt } = await client.upload('e.txt', 'x', { share: { expiresInSeconds } });
      return Math.round((new Date(expiresAt) - Date.now()) / 3600000);
    };
    assert.equal(await hours(3600), 1);
    assert.equal(await hours(3600 * 24 * 365), 7 * 24);
  });

  test('guessing links gets blocked', async () => {
    const { shareUrl } = await app.client().upload('g.txt', 'x');
    assert.match(shareUrl, /^\/s\/[a-z]+-[a-z]+-[a-z]+-[a-z2-9]{5}$/);
    const guesser = app.client();
    for (let index = 0; index < 60; index += 1) {
      assert.equal((await guesser.get(`/s/ab-ab-${index}/info`)).status, 404);
    }
    assert.equal((await guesser.get(`${shareUrl}/info`)).status, 429);
    assert.equal((await app.client().get(`${shareUrl}/info`)).status, 200);
  });

  test('admin can upload, rename, share and delete', async () => {
    const { json: file } = await admin.request('PUT', '/api/files?name=x.txt', { body: 'hello' });
    assert.equal((await admin.json('PATCH', `/api/files/${file.id}`, { name: 'y.txt' })).json.name, 'y.txt');
    const { json: share } = await admin.json('POST', `/api/files/${file.id}/shares`, { expiresInSeconds: 1e15, note: 'n' });
    assert.equal(share.active, true);
    const listed = (await admin.get('/api/files')).json;
    assert.equal(listed.files.find((item) => item.id === file.id).shares.length, 1);
    assert.equal(typeof listed.stats.freeBytes, 'number');
    assert.equal((await admin.request('DELETE', `/api/shares/${share.token}`)).status, 200);
    assert.equal((await admin.request('DELETE', `/api/files/${file.id}`)).status, 200);
    assert.equal((await admin.request('DELETE', '/api/files/constructor')).status, 404);
  });
});

describe('accounts and requests', () => {
  let app;
  before(async () => { app = await startApp(); });

  test('login is rate limited per visitor', async () => {
    const attacker = app.client();
    const attempts = await Promise.all(Array.from({ length: 15 }, () => attacker.json('POST', '/api/login', { password: 'x' })));
    assert.equal(attempts.filter((response) => response.status === 401).length, 10);
    assert.equal(attempts.filter((response) => response.status === 429).length, 5);
    // A made-up entry in front does not help, the proxy appends the real address.
    const spoofed = app.client(`203.0.113.99, ${attacker.headers['X-Forwarded-For']}`);
    assert.equal((await spoofed.json('POST', '/api/login', { password: PASSWORD })).status, 429);
    await app.client().login();
  });

  test('cookies are secure behind HTTPS and cleared on logout', async () => {
    const client = app.client();
    const login = await client.json('POST', '/api/login', { password: PASSWORD }, { 'X-Forwarded-Proto': 'https' });
    assert.match(login.headers['set-cookie'][0], /HttpOnly; SameSite=Lax; Secure/);
    client.headers.Cookie = login.headers['set-cookie'][0].split(';')[0];
    const logout = await client.json('POST', '/api/logout', {});
    assert.match(logout.headers['set-cookie'][0], /Max-Age=0/);
    assert.equal((await client.get('/api/files')).status, 401);
  });

  test('requests from other sites are refused', async () => {
    const client = await app.client().login();
    for (const site of ['cross-site', 'same-site']) {
      assert.equal((await client.json('POST', '/api/logout', {}, { 'Sec-Fetch-Site': site })).status, 403);
    }
    assert.equal((await client.get('/api/session')).status, 200);
  });

  test('malformed cookies and oversized JSON do not cause server errors', async () => {
    assert.equal((await app.client().get('/admin', { Cookie: 'other=%; drop_session=%E0%A4%A' })).status, 200);
    const large = await app.client().json('POST', '/api/login', { password: 'x'.repeat(1100 * 1024) }).catch(() => ({ status: 413 }));
    assert.equal(large.status, 413);
  });

  test('pages have a content security policy, health reveals nothing', async () => {
    const client = app.client();
    assert.match((await client.get('/upload')).headers['content-security-policy'], /script-src 'self'/);
    assert.deepEqual((await client.get('/api/health')).json, { ok: true, service: 'jaffdrop' });
    assert.equal((await client.get('/assets/..%2f..%2fserver.js')).status, 404);
  });

  test('scripts and styles have versioned addresses', async () => {
    const client = app.client();
    const page = (await client.get('/upload')).buffer.toString();
    const [script, version] = /\/assets\/([0-9a-f]{12})\/public-upload\.js/.exec(page);
    assert.doesNotMatch(page, /"\/assets\/(?![0-9a-f]{12}\/)/, 'every asset is versioned');

    const response = await client.get(script);
    assert.match(response.headers['cache-control'], /immutable/);
    const imports = Array.from(response.buffer.toString().matchAll(/from '(\.\/[^']+)'/g), ([, target]) => new URL(target, `http://x${script}`).pathname);
    assert.ok(imports.length >= 2);
    for (const target of imports) {
      assert.ok(target.startsWith(`/assets/${version}/`));
      assert.equal((await client.get(target)).status, 200);
    }
    const outdated = await client.get('/assets/000000000000/common.js');
    assert.equal(outdated.status, 200);
    assert.equal(outdated.headers['cache-control'], 'no-store');
  });

  test('uploads may use further ports of the same host', async () => {
    const own = await startApp({ DROP_PUBLIC_ORIGIN: 'https://drop.example', DROP_UPLOAD_PORTS: '2053, 8443,443,abc,99999,2053' });
    try {
      const client = own.client();
      const origins = ['https://drop.example:2053', 'https://drop.example:8443'];
      assert.deepEqual(JSON.parse((await client.get('/api/config')).buffer).uploadOrigins, origins);
      const csp = (await client.get('/upload')).headers['content-security-policy'];
      assert.match(csp, /connect-src 'self' https:\/\/drop\.example:2053 https:\/\/drop\.example:8443;/);

      const send = (method, origin) => client.request(method, '/api/public/uploads', {
        headers: { Origin: origin, 'Sec-Fetch-Site': 'same-site', 'Content-Type': 'application/json' },
        body: method === 'POST' ? JSON.stringify({ name: 'a.bin', size: 5, chunkSize: 5 }) : undefined
      });
      const preflight = await send('OPTIONS', 'https://drop.example');
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers['access-control-allow-origin'], 'https://drop.example');
      assert.equal((await send('POST', 'https://drop.example')).status, 201);
      assert.equal((await send('OPTIONS', 'https://other.example')).status, 403);
      assert.equal((await send('POST', 'https://other.example')).status, 403);
    } finally {
      await own.stop();
    }
  });

  test('changing the password signs out everyone else', async () => {
    const own = await startApp();
    const [first, second] = [await own.client().login(), await own.client().login()];
    const change = (currentPassword, newPassword) => first.json('POST', '/api/password', { currentPassword, newPassword });
    assert.equal((await change('wrong', 'a-new-password')).status, 403);
    assert.equal((await change(PASSWORD, 'short')).status, 400);
    const changed = await change(PASSWORD, 'a-new-password');
    assert.equal(changed.status, 200);
    assert.equal((await second.get('/api/session')).status, 401);
    first.headers.Cookie = changed.headers['set-cookie'][0].split(';')[0];
    assert.equal((await first.get('/api/session')).status, 200);
    assert.equal((await second.json('POST', '/api/login', { password: PASSWORD })).status, 401);
  });
});
