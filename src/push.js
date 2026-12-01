// Dr. Kaif - background alerts (Web Push) for the Worker.
// The Worker never learns what a reminder says. It stores only an id and a time, and every minute it
// sends a small encrypted "wake up" to your phone. The phone looks the text up on its own device.
// The signing key (VAPID) is created automatically the first time and kept in your D1 database.

const enc = new TextEncoder();
export const b64u = {
  enc: (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''),
  dec: (s) => { s = s.replace(/-/g, '+').replace(/_/g, '/'); s += '='.repeat((4 - (s.length % 4)) % 4); return Uint8Array.from(atob(s), (c) => c.charCodeAt(0)); },
};
const concat = (...a) => { const out = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let o = 0; for (const x of a) { out.set(x, o); o += x.length; } return out; };

const readyByDb = new WeakMap();
export function initPush(env) {
  let pushReady = readyByDb.get(env.DB);
  if (!pushReady) {
    pushReady = env.DB.batch([
      env.DB.prepare('CREATE TABLE IF NOT EXISTS push_subs (uid TEXT NOT NULL, endpoint TEXT NOT NULL, p256dh TEXT NOT NULL, auth TEXT NOT NULL, updated INTEGER NOT NULL, PRIMARY KEY (uid, endpoint))'),
      env.DB.prepare('CREATE TABLE IF NOT EXISTS push_events (uid TEXT NOT NULL, eid TEXT NOT NULL, at INTEGER NOT NULL, sent INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (uid, eid))'),
      env.DB.prepare('CREATE TABLE IF NOT EXISTS push_keys (id INTEGER PRIMARY KEY, pub TEXT NOT NULL, priv TEXT NOT NULL)'),
    ]).catch((e) => { readyByDb.delete(env.DB); throw e; });
    readyByDb.set(env.DB, pushReady);
  }
  return pushReady;
}

export async function vapidKeys(env) {
  await initPush(env);
  const row = await env.DB.prepare('SELECT pub, priv FROM push_keys WHERE id = 1').first();
  if (row) return row;
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const pub = b64u.enc(await crypto.subtle.exportKey('raw', kp.publicKey));
  const priv = JSON.stringify(await crypto.subtle.exportKey('jwk', kp.privateKey));
  await env.DB.prepare('INSERT OR IGNORE INTO push_keys (id, pub, priv) VALUES (1, ?, ?)').bind(pub, priv).run();
  return await env.DB.prepare('SELECT pub, priv FROM push_keys WHERE id = 1').first();
}

export async function vapidHeader(keys, endpoint, host) {
  const aud = new URL(endpoint).origin;
  const head = b64u.enc(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const body = b64u.enc(enc.encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: 'mailto:alerts@' + (host || 'example.com') })));
  const key = await crypto.subtle.importKey('jwk', JSON.parse(keys.priv), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(head + '.' + body));
  return 'vapid t=' + head + '.' + body + '.' + b64u.enc(sig) + ', k=' + keys.pub;
}

// RFC 8291 (aes128gcm). `fixed` lets the tests use the fixed values from the RFC.
export async function encryptPayload(uaPublicB64, authB64, data, fixed) {
  const uaPub = b64u.dec(uaPublicB64), auth = b64u.dec(authB64);
  let asPair;
  if (fixed && fixed.asPrivJwk) {
    asPair = { privateKey: await crypto.subtle.importKey('jwk', fixed.asPrivJwk, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']), publicRaw: fixed.asPublicRaw };
  } else {
    const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    asPair = { privateKey: kp.privateKey, publicRaw: new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey)) };
  }
  const uaKey = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdh = await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, asPair.privateKey, 256);
  const hkdf = async (salt, ikm, info, len) => {
    const k = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
    return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, k, len * 8));
  };
  const keyInfo = concat(enc.encode('WebPush: info\0'), uaPub, asPair.publicRaw);
  const ikm = await hkdf(auth, new Uint8Array(ecdh), keyInfo, 32);
  const salt = (fixed && fixed.salt) || crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const plain = concat(typeof data === 'string' ? enc.encode(data) : data, new Uint8Array([2]));
  const aes = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aes, plain));
  const rs = new Uint8Array([0, 0, 16, 0]); // record size 4096
  return concat(salt, rs, new Uint8Array([asPair.publicRaw.length]), asPair.publicRaw, ct);
}

export async function sendPush(env, keys, sub, payload, host, fetchImpl) {
  const body = await encryptPayload(sub.p256dh, sub.auth, JSON.stringify(payload));
  const res = await (fetchImpl || fetch)(sub.endpoint, {
    method: 'POST',
    headers: {
      authorization: await vapidHeader(keys, sub.endpoint, host),
      'content-encoding': 'aes128gcm',
      'content-type': 'application/octet-stream',
      ttl: '3600',
      urgency: 'high',
    },
    body,
  });
  return res.status;
}

// Called every minute by the cron trigger.
export async function runDue(env, host, fetchImpl) {
  await initPush(env);
  const now = Date.now();
  const due = (await env.DB.prepare('SELECT uid, eid, at FROM push_events WHERE sent = 0 AND at <= ? ORDER BY at LIMIT 100').bind(now).all()).results || [];
  if (due.length) {
    const keys = await vapidKeys(env);
    const byUser = new Map();
    for (const d of due) { if (!byUser.has(d.uid)) byUser.set(d.uid, []); byUser.get(d.uid).push(d); }
    for (const [uid, list] of byUser) {
      const subs = (await env.DB.prepare('SELECT endpoint, p256dh, auth FROM push_subs WHERE uid = ?').bind(uid).all()).results || [];
      for (const ev of list) {
        const late = now - ev.at > 6 * 3600 * 1000; // do not ring for something that is hours old
        if (!late) {
          for (const s of subs) {
            try {
              const st = await sendPush(env, keys, s, { id: ev.eid, at: ev.at }, host, fetchImpl);
              if (st === 404 || st === 410) await env.DB.prepare('DELETE FROM push_subs WHERE uid = ? AND endpoint = ?').bind(uid, s.endpoint).run();
            } catch { /* try again next minute is not needed: the event is marked below */ }
          }
        }
        await env.DB.prepare('UPDATE push_events SET sent = 1 WHERE uid = ? AND eid = ?').bind(uid, ev.eid).run();
      }
    }
  }
  await env.DB.prepare('DELETE FROM push_events WHERE sent = 1 AND at < ?').bind(now - 2 * 86400000).run();
  return due.length;
}

export async function handlePush(request, env, url, uid, host) {
  const path = url.pathname.replace(/\/+$/, '');
  const method = request.method;
  const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
  if (path === '/api/push/sync' && method === 'POST') {
    let body; try { body = await request.json(); } catch { return json({ error: 'bad json' }, 400); }
    const sub = body && body.sub, ev = Array.isArray(body && body.events) ? body.events : [];
    if (!sub || typeof sub.endpoint !== 'string' || !/^https:\/\//.test(sub.endpoint) || !sub.keys || typeof sub.keys.p256dh !== 'string' || typeof sub.keys.auth !== 'string') return json({ error: 'bad subscription' }, 400);
    if (sub.endpoint.length > 1000) return json({ error: 'bad subscription' }, 400);
    const now = Date.now();
    const clean = ev.filter((e) => e && typeof e.id === 'string' && /^[A-Za-z0-9_-]{4,40}$/.test(e.id) && Number.isFinite(e.at) && e.at > now - 3600000 && e.at < now + 60 * 86400000).slice(0, 300);
    const stmts = [
      env.DB.prepare('INSERT INTO push_subs (uid, endpoint, p256dh, auth, updated) VALUES (?, ?, ?, ?, ?) ON CONFLICT(uid, endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, updated = excluded.updated').bind(uid, sub.endpoint, sub.keys.p256dh, sub.keys.auth, now),
      env.DB.prepare('DELETE FROM push_subs WHERE uid = ? AND endpoint NOT IN (SELECT endpoint FROM push_subs WHERE uid = ? ORDER BY updated DESC LIMIT 5)').bind(uid, uid),
      env.DB.prepare('DELETE FROM push_events WHERE uid = ? AND sent = 0').bind(uid),
    ];
    for (const e of clean) stmts.push(env.DB.prepare('INSERT INTO push_events (uid, eid, at, sent) VALUES (?, ?, ?, 0) ON CONFLICT(uid, eid) DO UPDATE SET at = CASE WHEN push_events.at = excluded.at THEN push_events.at ELSE excluded.at END, sent = CASE WHEN push_events.at = excluded.at THEN push_events.sent ELSE 0 END').bind(uid, e.id, Math.round(e.at)));
    await env.DB.batch(stmts);
    return json({ ok: true, events: clean.length });
  }
  if (path === '/api/push' && method === 'DELETE') {
    await env.DB.batch([env.DB.prepare('DELETE FROM push_subs WHERE uid = ?').bind(uid), env.DB.prepare('DELETE FROM push_events WHERE uid = ?').bind(uid)]);
    return json({ ok: true });
  }
  return null;
}
