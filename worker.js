/* Zak Voice testimonies backend (Cloudflare Worker + KV).
   Public form can never publish. Items are stored pending and appear only after
   Khaled approves them from the moderation page or a one-tap link in his inbox. */

const PLATFORMS = ['instagram', 'x', 'linkedin', 'facebook', 'tiktok', 'youtube', 'threads', 'other'];
const HOSTS = ['instagram.com', 'x.com', 'twitter.com', 'linkedin.com', 'facebook.com', 'fb.com', 'tiktok.com', 'youtube.com', 'youtu.be', 'threads.net', 'threads.com'];
const NOTIFY_TO = 'zakstudioassistant@gmail.com';
const FROM_NAME = 'Zak Voice testimonies';
const MAX_BODY = 8000;

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET,POST,OPTIONS', 'access-control-allow-headers': 'content-type', 'access-control-max-age': '86400' };
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    try {
      if (url.pathname === '/approved' && req.method === 'GET') return await approved(url, env, cors);
      if (url.pathname === '/submit' && req.method === 'POST') return await submit(req, env, cors);
      if (url.pathname === '/moderate') return await moderate(req, url, env);
      if (url.pathname === '/moderate/action' && req.method === 'POST') return await action(req, env);
      if (url.pathname === '/a' || url.pathname === '/r') return await onetap(url, env);
      if (url.pathname === '/health') return json({ ok: true, service: 'zakvoice-testimony' }, 200, cors);
    } catch (err) {
      return json({ ok: false, error: 'server_error' }, 500, cors);
    }
    return json({ ok: false, error: 'not_found' }, 404, cors);
  }
};

/* ---------- helpers ---------- */
const enc = new TextEncoder();
function json(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra } });
}
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function id() {
  const b = crypto.getRandomValues(new Uint8Array(9));
  return Array.from(b, x => x.toString(36).padStart(2, '0')).join('').slice(0, 14);
}
function hashIp(req) {
  const ip = req.headers.get('cf-connecting-ip') || req.headers.get('x-forwarded-for') || '0';
  return ip.replace(/[^0-9a-fA-F:.]/g, '').slice(0, 45);
}
function cleanLink(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch (e) { return null; }
  if (u.protocol !== 'https:') return null;
  const h = u.hostname.replace(/^www\./, '').toLowerCase();
  if (!HOSTS.some(x => h === x || h.endsWith('.' + x))) return null;
  if (u.href.length > 300) return null;
  return u.href;
}
function hasArabic(s) { return /[\u0600-\u06FF]/.test(String(s || '')); }

async function hmac(data, secret) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(data));
  return btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
async function token(itemId, act, exp, secret) {
  return itemId + '.' + act + '.' + exp + '.' + await hmac(itemId + '.' + act + '.' + exp, secret);
}
async function checkToken(tok, secret) {
  const parts = String(tok || '').split('.');
  if (parts.length !== 4) return null;
  const [itemId, act, exp, sig] = parts;
  if (!/^(approve|reject)$/.test(act)) return null;
  if (Number(exp) < Date.now()) return null;
  const want = await hmac(itemId + '.' + act + '.' + exp, secret);
  if (want !== sig) return null;
  return { id: itemId, act };
}

async function bump(env, key, ttl) {
  const cur = Number(await env.TST.get(key)) || 0;
  await env.TST.put(key, String(cur + 1), { expirationTtl: ttl });
  return cur + 1;
}

/* ---------- public read ---------- */
async function approved(url, env, cors) {
  const limit = Math.min(Number(url.searchParams.get('limit')) || 60, 100);
  const listed = await env.TST.list({ prefix: 'it:', limit: 1000 });
  const items = [];
  for (const k of listed.keys) {
    const raw = await env.TST.get(k.name);
    if (!raw) continue;
    let it;
    try { it = JSON.parse(raw); } catch (e) { continue; }
    if (it.status !== 'approved') continue;
    items.push({
      id: it.id, type: it.type, name: it.name, platform: it.platform, link: it.link,
      rating: it.type === 'question' ? 0 : Number(it.rating) || 0,
      text: it.text, answer: it.answer || '', lang: it.lang || (hasArabic(it.text) ? 'ar' : 'en'),
      approvedAt: it.approvedAt || null
    });
  }
  items.sort((a, b) => String(b.approvedAt).localeCompare(String(a.approvedAt)));
  return json({ ok: true, items: items.slice(0, limit) }, 200, { ...cors, 'cache-control': 'public, max-age=60' });
}

/* ---------- public write (never publishes) ---------- */
async function submit(req, env, cors) {
  const len = Number(req.headers.get('content-length') || 0);
  if (len > MAX_BODY) return json({ ok: false, message: 'That is too long.' }, 413, cors);
  let b;
  try { b = await req.json(); } catch (e) { return json({ ok: false, message: 'Bad request.' }, 400, cors); }
  if (JSON.stringify(b).length > MAX_BODY) return json({ ok: false, message: 'That is too long.' }, 413, cors);

  // bot traps: hidden field must stay empty, and the form must take a moment
  if (String(b.website || '').trim() !== '') return json({ ok: true, queued: true }, 200, cors);
  const elapsed = Date.now() - Number(b.t0 || 0);
  if (!(elapsed > 2500 && elapsed < 7200000)) return json({ ok: true, queued: true }, 200, cors);
  if (b.consent !== true) return json({ ok: false, message: 'Consent is required.' }, 400, cors);

  if (env.TURNSTILE_SECRET) {
    const ok = await turnstile(b.turnstileToken, req, env);
    if (!ok) return json({ ok: false, message: 'The bot check did not pass.' }, 400, cors);
  }

  const ip = hashIp(req);
  const hour = await bump(env, 'rl:' + ip + ':' + new Date().toISOString().slice(0, 13), 4000);
  const day = await bump(env, 'rl:' + ip + ':d' + new Date().toISOString().slice(0, 10), 90000);
  if (hour > 5 || day > 20) return json({ ok: false, message: 'Too many submissions from here. Try again later.' }, 429, cors);

  const type = b.type === 'question' ? 'question' : 'testimony';
  const name = String(b.name || '').trim().slice(0, 60);
  const text = String(b.text || '').trim().slice(0, 700);
  const platform = PLATFORMS.includes(b.platform) ? b.platform : 'other';
  const link = cleanLink(b.link);
  const rating = Math.max(0, Math.min(5, Math.round(Number(b.rating) || 0)));

  if (name.length < 2) return json({ ok: false, message: 'Please write your name.' }, 400, cors);
  if (text.length < 10) return json({ ok: false, message: 'Please write a little more.' }, 400, cors);
  if (!link) return json({ ok: false, message: 'That link is not a public post on a supported account.' }, 400, cors);
  if (type === 'testimony' && !rating) return json({ ok: false, message: 'Pick a rating, or send it as a question.' }, 400, cors);

  const item = {
    id: id(), type, name, platform, link, rating, text,
    lang: hasArabic(text) ? 'ar' : 'en',
    status: 'pending', createdAt: new Date().toISOString(), approvedAt: null,
    answer: '', ip
  };
  await env.TST.put('it:' + item.id, JSON.stringify(item));

  await notify(item, env);
  return json({ ok: true, message: 'Received. It goes up only after Khaled reads it and approves it.' }, 200, cors);
}

async function turnstile(tok, req, env) {
  if (!tok) return false;
  const body = new FormData();
  body.append('secret', env.TURNSTILE_SECRET);
  body.append('response', tok);
  body.append('remoteip', req.headers.get('cf-connecting-ip') || '');
  const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body });
  const j = await r.json().catch(() => ({}));
  return j.success === true;
}

async function notify(item, env) {
  const secret = env.SIGN_SECRET;
  const exp = Date.now() + 30 * 24 * 3600 * 1000;
  const base = new URL(env.PUBLIC_URL || 'https://zakvoice-testimony.zakstudio.workers.dev');
  const a = base.origin + '/a?t=' + await token(item.id, 'approve', exp, secret);
  const r = base.origin + '/r?t=' + await token(item.id, 'reject', exp, secret);
  const fields = {
    access_key: env.WEB3FORMS_KEY || '28d88114-f115-4d25-839a-f4a492428b97',
    subject: (item.type === 'question' ? 'New question' : 'New testimony') + ' for the software page: ' + item.name,
    from_name: FROM_NAME,
    Name: item.name,
    Type: item.type,
    Platform: item.platform,
    Rating: item.type === 'question' ? 'not rated' : item.rating + '/5',
    Words: item.text,
    Link: item.link,
    Submitted: item.createdAt,
    'Publish it': a,
    'Reject it': r,
    'Moderation page': base.origin + '/moderate'
  };
  try {
    await fetch('https://api.web3forms.com/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(fields)
    });
  } catch (e) { /* notification failure must not lose the item */ }
}

/* ---------- moderation ---------- */
async function moderate(req, url, env) {
  const cookie = req.headers.get('cookie') || '';
  const has = cookie.split(/;\s*/).some(c => c === 'tst_admin=' + encodeURIComponent(env.ADMIN_KEY));
  if (!has) {
    const key = url.searchParams.get('key');
    if (!key || key !== env.ADMIN_KEY) return page('Not authorised', '<p>This page needs the moderation link.</p>', 401);
    const res = page('Signed in', '<p>Signed in. <a href="/moderate">Open the queue</a>.</p>', 200);
    res.headers.append('set-cookie', 'tst_admin=' + encodeURIComponent(env.ADMIN_KEY) + '; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000');
    return res;
  }
  const listed = await env.TST.list({ prefix: 'it:', limit: 1000 });
  const all = [];
  for (const k of listed.keys) {
    const raw = await env.TST.get(k.name);
    if (!raw) continue;
    try { all.push(JSON.parse(raw)); } catch (e) {}
  }
  all.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  const pending = all.filter(i => i.status === 'pending');
  const live = all.filter(i => i.status === 'approved');
  const junk = all.filter(i => i.status === 'rejected').slice(0, 20);

  const row = (i, mode) => `
  <div class="row">
    <div class="meta">${esc(i.type)} · ${esc(i.platform)} · ${i.type === 'question' ? 'no rating' : esc(i.rating) + '/5'} · ${esc(i.createdAt)}</div>
    <div class="who">${esc(i.name)}</div>
    <p class="txt" ${hasArabic(i.text) ? 'dir="rtl"' : ''}>${esc(i.text)}</p>
    <p class="lnk"><a href="${esc(i.link)}" target="_blank" rel="noreferrer noopener">${esc(i.link)}</a></p>
    <form method="post" action="/moderate/action">
      <input type="hidden" name="id" value="${esc(i.id)}">
      ${mode === 'pending' ? `
        ${i.type === 'question' ? `<textarea name="answer" placeholder="Your answer (optional)">${esc(i.answer)}</textarea>` : ''}
        <button name="action" value="approve" class="ok">Publish</button>
        <button name="action" value="reject" class="no">Reject</button>`
      : `
        ${i.type === 'question' ? `<textarea name="answer">${esc(i.answer)}</textarea><button name="action" value="answer">Save answer</button>` : ''}
        <button name="action" value="unpublish" class="no">Unpublish</button>`}
    </form>
  </div>`;

  const html = `
  <h1>Testimonies queue</h1>
  <p class="sub">Nothing is public until you press Publish. ${pending.length} waiting, ${live.length} live.</p>
  <h2>Waiting for you (${pending.length})</h2>
  ${pending.length ? pending.map(i => row(i, 'pending')).join('') : '<p class="empty">Nothing waiting.</p>'}
  <h2>Live on the site (${live.length})</h2>
  ${live.length ? live.map(i => row(i, 'live')).join('') : '<p class="empty">Nothing published yet.</p>'}
  ${junk.length ? `<h2>Rejected (${junk.length})</h2>${junk.map(i => row(i, 'live')).join('')}` : ''}`;
  return page('Testimonies queue', html, 200);
}

async function action(req, env) {
  const cookie = req.headers.get('cookie') || '';
  if (!cookie.split(/;\s*/).some(c => c === 'tst_admin=' + encodeURIComponent(env.ADMIN_KEY))) return page('Not authorised', '<p>Sign in first.</p>', 401);
  const f = await req.formData();
  const itemId = String(f.get('id') || '');
  const act = String(f.get('action') || '');
  const raw = await env.TST.get('it:' + itemId);
  if (!raw) return page('Not found', '<p>That item is gone.</p>', 404);
  const it = JSON.parse(raw);
  if (act === 'approve') { it.status = 'approved'; it.approvedAt = it.approvedAt || new Date().toISOString(); }
  else if (act === 'reject') { it.status = 'rejected'; }
  else if (act === 'unpublish') { it.status = 'pending'; it.approvedAt = null; }
  else if (act === 'answer') { it.answer = String(f.get('answer') || '').slice(0, 1200); }
  if (f.has('answer') && act !== 'answer') it.answer = String(f.get('answer') || '').slice(0, 1200);
  await env.TST.put('it:' + itemId, JSON.stringify(it));
  return Response.redirect(new URL('/moderate', req.url).toString(), 303);
}

async function onetap(url, env) {
  const got = await checkToken(url.searchParams.get('t'), env.SIGN_SECRET);
  if (!got) return page('Link expired', '<p>This link has expired or is not valid. Open the moderation page instead.</p>', 400);
  const raw = await env.TST.get('it:' + got.id);
  if (!raw) return page('Not found', '<p>That item is gone.</p>', 404);
  const it = JSON.parse(raw);
  it.status = got.act === 'approve' ? 'approved' : 'rejected';
  if (got.act === 'approve') it.approvedAt = it.approvedAt || new Date().toISOString();
  await env.TST.put('it:' + it.id, JSON.stringify(it));
  const undoAct = got.act === 'approve' ? 'unpublish' : 'approve';
  const body = `
    <p class="big">${got.act === 'approve' ? 'Published.' : 'Rejected.'}</p>
    <div class="row"><div class="who">${esc(it.name)}</div>
    <p class="txt" ${hasArabic(it.text) ? 'dir="rtl"' : ''}>${esc(it.text)}</p></div>
    ${it.type === 'question' && got.act === 'approve' ? '<p>It is a question, so it goes up without an answer until you add one on the moderation page.</p>' : ''}
    <form method="post" action="/moderate/action">
      <input type="hidden" name="id" value="${esc(it.id)}">
      <button name="action" value="${undoAct}" class="no">Undo</button>
    </form>
    <p><a href="/moderate">Open the moderation page</a></p>`;
  return page(got.act === 'approve' ? 'Published' : 'Rejected', body, 200);
}

function page(title, body, status) {
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow">
<title>${esc(title)}</title><style>
body{margin:0;background:#e9e1cf;color:#141414;font:16px/1.6 Georgia,serif;padding:24px 18px 60px}
h1{font:400 2.2rem/1 Georgia,serif;text-transform:uppercase;letter-spacing:.04em;margin:0 0 6px}
h2{font:700 1.1rem/1.3 Georgia,serif;margin:34px 0 10px;border-bottom:2px solid #141414;padding-bottom:6px}
.sub{opacity:.75;margin:0 0 10px}
.row{border:3px solid #141414;background:#f3ecdc;padding:14px;margin:0 0 14px;max-width:760px}
.meta{font-size:.72rem;text-transform:uppercase;letter-spacing:.1em;opacity:.7}
.who{font-weight:700;margin:4px 0 6px}
.txt{margin:0 0 8px}
.lnk a{color:#b3261e;word-break:break-all;font-size:.85rem}
form{margin:8px 0 0;display:flex;flex-wrap:wrap;gap:8px}
button{font:inherit;padding:9px 16px;border:2px solid #141414;background:#e9e1cf;cursor:pointer}
button.ok{background:#141414;color:#e9e1cf}button.no{background:#b3261e;color:#e9e1cf;border-color:#b3261e}
textarea{width:100%;min-height:70px;font:inherit;border:2px solid #141414;background:#fffdf6;padding:8px}
.empty{opacity:.6}.big{font-size:1.6rem;font-weight:700}
a{color:#1f3f8a}
</style></head><body>${body}</body></html>`, { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-robots-tag': 'noindex' } });
}
