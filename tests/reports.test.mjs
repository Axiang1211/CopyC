import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bump, digestMail, mime, parseReport, reportMail, signature, title } from '../worker/reports-core.js';
import { accessConfig, verifyAccess } from '../worker/access.js';

const good = {
  v: 1,
  platform: 'windows',
  kind: 'ble',
  code: 'ble.connect.timeout',
  device: '0123456789abcdef',
  version: '2.0.1',
  os: 'Windows 11 23H2',
  message: 'connect: timeout',
  log: 'line 1\nline 2',
  description: '  藍牙連不上  ',
  email: '',
  lang: 'zh-Hant',
};

test('a valid report is accepted and trimmed', () => {
  const r = parseReport(good);
  assert.equal(r.ok, true);
  assert.equal(r.report.description, '藍牙連不上');
  assert.equal(r.report.email, '');
  assert.equal(signature(r.report), 'windows|ble|ble.connect.timeout');
});

test('bad fields are rejected', () => {
  assert.equal(parseReport(null).ok, false);
  assert.equal(parseReport({ ...good, v: 2 }).error, 'bad_version');
  assert.equal(parseReport({ ...good, platform: 'beos' }).error, 'bad_platform');
  assert.equal(parseReport({ ...good, kind: 'nope' }).error, 'bad_kind');
  assert.equal(parseReport({ ...good, code: 'Has Spaces' }).error, 'bad_code');
  assert.equal(parseReport({ ...good, device: 'xyz' }).error, 'bad_device');
  assert.equal(parseReport({ ...good, version: 'abc' }).error, 'bad_app_version');
  assert.equal(parseReport({ ...good, email: 'not an email' }).error, 'bad_email');
  assert.equal(parseReport({ ...good, email: 'a@b.co' }).report.email, 'a@b.co');
});

test('long fields are clipped', () => {
  const r = parseReport({ ...good, log: 'x'.repeat(200_000), description: 'y'.repeat(5000), message: 'z'.repeat(5000) });
  assert.equal(r.report.log.length, 64 * 1024);
  assert.equal(r.report.description.length, 1000);
  assert.equal(r.report.message.length, 500);
});

test('titles use the most specific known code, then the kind', () => {
  assert.equal(title('windows', 'ble', 'ble.connect.timeout'), 'Windows・藍牙：連不上手機');
  assert.equal(title('macos', 'ble', 'ble.unknown'), 'Mac・藍牙連線失敗');
  assert.equal(title('android', 'crash', 'panic', 'en'), 'Android・App closed unexpectedly');
});

test('hourly window counts and resets', () => {
  const t = Date.UTC(2026, 11, 1, 10, 5);
  let state = null;
  for (let i = 1; i <= 3; i++) {
    const r = bump(state, t, 2);
    state = r.next;
    assert.equal(r.over, i > 2);
  }
  assert.equal(bump(state, t + 3_600_000, 2).next.n, 1);
});

test('mail is valid MIME with encoded UTF-8 subject and body', () => {
  const r = parseReport({ ...good, email: 'user@example.com' }).report;
  const m = reportMail(r, { id: 7, adminUrl: 'https://x/admin/', isNew: true });
  assert.match(m.subject, /新問題/);
  assert.match(m.text, /#report-7/);
  const raw = mime({ from: 'r@dreamsworld.top', to: 'me@example.com', replyTo: r.email, subject: m.subject, text: m.text, id: 'abc' });
  assert.match(raw, /^From: CopyC <r@dreamsworld\.top>\r\n/);
  assert.match(raw, /\r\nReply-To: <user@example\.com>\r\n/);
  assert.match(raw, /\r\nSubject: =\?UTF-8\?B\?/);
  const body = raw.split('\r\n\r\n')[1].replace(/\r\n/g, '');
  assert.equal(new TextDecoder().decode(Uint8Array.from(atob(body), (c) => c.charCodeAt(0))), m.text);
  // 標頭不能被換行注入
  assert.doesNotMatch(mime({ from: 'a@b.c', to: 'x@y.z\r\nBcc: evil@z.z', subject: 's', text: 't', id: '1' }), /\r\nBcc:/);
  assert.match(digestMail([{ platform: 'android', kind: 'sync', code: 'sync.relay', version: '2.0.1', email: '' }], { adminUrl: 'u' }).text, /Android・同步/);
});

test('admin access needs team and audience', () => {
  assert.equal(accessConfig({}), null);
  assert.equal(accessConfig({ ACCESS_TEAM: 'bad team', ACCESS_AUD: 'x' }), null);
  assert.deepEqual(accessConfig({ ACCESS_TEAM: 'dreams', ACCESS_AUD: 'aud1' }), {
    issuer: 'https://dreams.cloudflareaccess.com',
    aud: 'aud1',
    certs: 'https://dreams.cloudflareaccess.com/cdn-cgi/access/certs',
  });
});

async function signer() {
  const { publicKey, privateKey } = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const jwk = { ...(await crypto.subtle.exportKey('jwk', publicKey)), kid: 'k1' };
  const b64 = (o) => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url');
  const sign = async (claims, kid = 'k1') => {
    const data = `${b64({ alg: 'RS256', kid })}.${b64(claims)}`;
    const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, new TextEncoder().encode(data));
    return `${data}.${Buffer.from(sig).toString('base64url')}`;
  };
  return { keys: [jwk], sign };
}

test('access tokens are verified: signature, issuer, audience, expiry', async () => {
  const { keys, sign } = await signer();
  const issuer = 'https://dreams.cloudflareaccess.com';
  const now = Date.now();
  const claims = { iss: issuer, aud: ['aud1'], exp: Math.floor(now / 1000) + 600, email: 'admin@example.com' };
  const opts = { issuer, aud: 'aud1', keys, now };
  assert.equal(await verifyAccess(await sign(claims), opts), 'admin@example.com');
  assert.equal(await verifyAccess(await sign({ ...claims, aud: ['other'] }), opts), null);
  assert.equal(await verifyAccess(await sign({ ...claims, iss: 'https://evil.cloudflareaccess.com' }), opts), null);
  assert.equal(await verifyAccess(await sign({ ...claims, exp: Math.floor(now / 1000) - 600 }), opts), null);
  assert.equal(await verifyAccess(await sign(claims, 'unknown'), opts), null);
  const token = await sign(claims);
  const tampered = token.replace(/\.[^.]+\./, `.${Buffer.from(JSON.stringify({ ...claims, email: 'x@y.z' })).toString('base64url')}.`);
  assert.equal(await verifyAccess(tampered, opts), null);
  assert.equal(await verifyAccess('', opts), null);
});
