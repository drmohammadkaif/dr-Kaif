import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDB } from './d1-shim.mjs';
import { encryptPayload, b64u, vapidKeys, vapidHeader, runDue } from '../src/push.js';
let n = 0;
const load = async () => (await import('../src/worker.js?p=' + n++)).default;
const tok = 'c'.repeat(64);
const mkenv = async () => ({ worker: await load(), DB: makeDB(), ASSETS: { fetch: async () => new Response('a') } });
const call = (e, path, opt = {}) => e.worker.fetch(new Request('http://x' + path, { ...opt, headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' } }), e);

// Decrypts like a phone would (independent of the Worker's code path).
async function decrypt(body, uaPrivJwk, uaPubRaw, authRaw) {
  const salt = body.slice(0, 16), idlen = body[20], asPub = body.slice(21, 21 + idlen), ct = body.slice(21 + idlen);
  const priv = await crypto.subtle.importKey('jwk', uaPrivJwk, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const pub = await crypto.subtle.importKey('raw', asPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: pub }, priv, 256));
  const hk = async (s, ikm, info, l) => new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: s, info }, await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']), l * 8));
  const te = new TextEncoder();
  const info = new Uint8Array([...te.encode('WebPush: info\0'), ...uaPubRaw, ...asPub]);
  const ikm = await hk(authRaw, ecdh, info, 32);
  const cek = await hk(salt, ikm, te.encode('Content-Encoding: aes128gcm\0'), 16), nonce = await hk(salt, ikm, te.encode('Content-Encoding: nonce\0'), 12);
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce }, await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['decrypt']), ct));
  assert.equal(plain[plain.length - 1], 2);
  return new TextDecoder().decode(plain.slice(0, -1));
}
async function newPhone() {
  const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const pubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey)), auth = crypto.getRandomValues(new Uint8Array(16));
  return { priv: await crypto.subtle.exportKey('jwk', kp.privateKey), pubRaw, auth, sub: { endpoint: 'https://push.example/abc', keys: { p256dh: b64u.enc(pubRaw), auth: b64u.enc(auth) } } };
}

test('RFC 8291 appendix A test vector', async () => {
  const asPub = b64u.dec('BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8');
  const jwk = { kty: 'EC', crv: 'P-256', d: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw', x: b64u.enc(asPub.slice(1, 33)), y: b64u.enc(asPub.slice(33)) };
  const out = await encryptPayload('BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', 'BTBZMqHH6r4Tts7J_aSIgg', 'When I grow up, I want to be a watermelon', { asPrivJwk: jwk, asPublicRaw: asPub, salt: b64u.dec('DGv6ra1nlYgDCS1FRnbzlw') });
  assert.equal(b64u.enc(out), 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN');
});
test('payload round trip', async () => {
  const p = await newPhone();
  const body = await encryptPayload(p.sub.keys.p256dh, p.sub.keys.auth, JSON.stringify({ id: 'x1' }));
  assert.equal(await decrypt(body, p.priv, p.pubRaw, p.auth), '{"id":"x1"}');
});
test('VAPID header carries a valid ES256 signature', async () => {
  const e = await mkenv(); const keys = await vapidKeys(e);
  const h = await vapidHeader(keys, 'https://push.example/abc', 'dr-kaif.workers.dev');
  const m = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(h); assert.ok(m);
  const pub = await crypto.subtle.importKey('raw', b64u.dec(m[4]), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  assert.ok(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub, b64u.dec(m[3]), new TextEncoder().encode(m[1] + '.' + m[2])));
  assert.equal(JSON.parse(atob(m[2].replace(/-/g, '+').replace(/_/g, '/'))).aud, 'https://push.example');
});
test('key endpoint is stable', async () => {
  const e = await mkenv();
  const a = await (await e.worker.fetch(new Request('http://x/api/push/key'), e)).json();
  const b = await (await e.worker.fetch(new Request('http://x/api/push/key'), e)).json();
  assert.equal(a.key, b.key); assert.equal(b64u.dec(a.key).length, 65);
});
test('sync, send once, re-arm on change, remove', async () => {
  const e = await mkenv(), p = await newPhone(), sent = [];
  const f = async (url, o) => { sent.push({ url, o }); return new Response(null, { status: 201 }); };
  assert.equal((await call(e, '/api/push/sync', { method: 'POST', body: JSON.stringify({ sub: { endpoint: 'http://bad' }, events: [] }) })).status, 400);
  const at = Date.now() - 1000;
  let r = await call(e, '/api/push/sync', { method: 'POST', body: JSON.stringify({ sub: p.sub, events: [{ id: 'ev001', at }, { id: 'ev002', at: Date.now() + 3600000 }, { id: 'bad id', at }] }) });
  assert.deepEqual(await r.json(), { ok: true, events: 2 });
  assert.equal(await runDue(e, 'h', f), 1);
  assert.equal(sent.length, 1); assert.equal(sent[0].url, p.sub.endpoint);
  assert.match(sent[0].o.headers.authorization, /^vapid t=/);
  assert.equal(JSON.parse(await decrypt(sent[0].o.body, p.priv, p.pubRaw, p.auth)).id, 'ev001');
  assert.equal(await runDue(e, 'h', f), 0);
  // same list again: nothing re-fires
  await call(e, '/api/push/sync', { method: 'POST', body: JSON.stringify({ sub: p.sub, events: [{ id: 'ev001', at }] }) });
  assert.equal(await runDue(e, 'h', f), 0);
  // time changed: fires again
  await call(e, '/api/push/sync', { method: 'POST', body: JSON.stringify({ sub: p.sub, events: [{ id: 'ev001', at: at + 500 }] }) });
  assert.equal(await runDue(e, 'h', f), 1);
  assert.equal((await call(e, '/api/push', { method: 'DELETE' })).status, 200);
  const left = await e.DB.prepare('SELECT COUNT(*) AS n FROM push_subs').first(); assert.equal(left.n, 0);
});
test('dead subscriptions are removed and stale events are not sent', async () => {
  const e = await mkenv(), p = await newPhone();
  await call(e, '/api/push/sync', { method: 'POST', body: JSON.stringify({ sub: p.sub, events: [{ id: 'old1', at: Date.now() - 1000 }] }) });
  assert.equal(await runDue(e, 'h', async () => new Response(null, { status: 410 })), 1);
  assert.equal((await e.DB.prepare('SELECT COUNT(*) AS n FROM push_subs').first()).n, 0);
  await call(e, '/api/push/sync', { method: 'POST', body: JSON.stringify({ sub: p.sub, events: [] }) });
  await e.DB.prepare('INSERT INTO push_events (uid, eid, at, sent) VALUES (?, ?, ?, 0)').bind('u', 'stale', Date.now() - 8 * 3600000).run();
  const sent = []; await runDue(e, 'h', async (u, o) => { sent.push(u); return new Response(null, { status: 201 }) });
  assert.equal(sent.length, 0);
});
test('alerts need the sync secret', async () => {
  const e = await mkenv();
  assert.equal((await e.worker.fetch(new Request('http://x/api/push/sync', { method: 'POST', body: '{}' }), e)).status, 401);
});
