// Blank for Christmas — server.
//   /api/room/CODE        WebSocket: live game room (host + phones)
//   /api/room/CODE/peek   GET: does this game exist? (for the Join screen)
//   /api/ai               POST: relays a request to Claude, with limits
//   /api/config           GET: is AI switched on?
//   /api/hof              GET: approved Hall of Fame pitches (public)
//   /api/hof/submit       POST: send a pitch in for review
//   /api/hof/like         POST {id, un}: like (or unlike) an approved pitch
//   /api/hof/admin        GET/POST: review queue (needs ADMIN_PASSWORD)
//   /api/notes            POST: a suggestion for the studio (read on the admin page)
//   /api/track            POST: anonymous activity counter (visits, games started/finished). No cookies, no IPs stored.
// Everything else is the static game in /public.

const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const CODE_RE = /^[A-Z0-9]{3,8}$/;
const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
function merge(t, p) { const o = isObj(t) ? { ...t } : {}; for (const k in p) { const v = p[k]; if (isObj(v) && isObj(o[k])) o[k] = merge(o[k], v); else o[k] = v; } return o; }
const today = () => new Date().toISOString().slice(0, 10);
async function sha(s) { const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)); return [...new Uint8Array(b)].slice(0, 12).map(x => x.toString(16).padStart(2, '0')).join(''); }

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const p = url.pathname;

    if (p === '/api/config') return json({ ai: env.AI_ENABLED !== 'false' && !!env.ANTHROPIC_API_KEY });

    let m = p.match(/^\/api\/room\/([A-Za-z0-9]+)(\/peek)?$/);
    if (m) {
      const code = m[1].toUpperCase();
      if (!CODE_RE.test(code)) return json({ error: 'bad_code' }, 400);
      const stub = env.ROOMS.get(env.ROOMS.idFromName('room:' + code));
      return stub.fetch(new Request(new URL((m[2] ? '/peek' : '/ws'), url), req));
    }

    if (p === '/api/ai' && req.method === 'POST') return ai(req, env);
    if (p.startsWith('/api/hof')) return hof(req, env, ctx, p);
    if (p === '/api/notes' && req.method === 'POST') return note(req, env, ctx);
    if (p === '/api/track' && req.method === 'POST') return track(req, env);
    if (p.startsWith('/api/')) return json({ error: 'not_found' }, 404);
    return env.ASSETS.fetch(req);
  }
};

// ---------------------------------------------------------------- AI relay
const SYSTEM = `You write content for "Blank for Christmas", a comedy party game where friends invent cheesy made-for-TV Christmas movies. Keep everything playful, PG-13 at most, and never mean-spirited about real people. Follow the requested output format exactly. If a request has nothing to do with the game, reply only with: Sorry, I can only help with the game.`;

async function ai(req, env) {
  if (env.AI_ENABLED === 'false' || !env.ANTHROPIC_API_KEY) return json({ error: 'ai_off' }, 503);
  let body; try { body = await req.json(); } catch { return json({ error: 'bad_request' }, 400); }
  const prompt = String(body.prompt || '');
  if (!prompt || prompt.length > 8000) return json({ error: 'bad_request' }, 400);
  const quick = body.tier === 'quick';
  const room = String(body.room || '').toUpperCase();

  // limits: per internet connection per day, and per game room
  const ip = req.headers.get('cf-connecting-ip') || 'local';
  const ipKey = 'ip:' + (await sha(ip + ':' + today()));
  const checks = [[ipKey, +env.AI_IP_DAILY_LIMIT || 120]];
  if (CODE_RE.test(room)) checks.push(['ai:' + room, +env.AI_ROOM_LIMIT || 60]);
  for (const [name, limit] of checks) {
    const r = await env.ROOMS.get(env.ROOMS.idFromName(name)).fetch('https://do/count?limit=' + limit, { method: 'POST' });
    if (r.status === 429) return json({ error: 'limit' }, 429);
  }

  const base = env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com';
  const r = await fetch(base + '/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: quick ? env.MODEL_QUICK : env.MODEL_DEFAULT,
      max_tokens: quick ? 200 : 3000,
      system: SYSTEM,
      messages: [{ role: 'user', content: prompt }]
    })
  });
  if (!r.ok) { console.log('anthropic error', r.status, (await r.text()).slice(0, 300)); return json({ error: 'upstream' }, 502); }
  const out = await r.json();
  const text = (out.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
  return json({ text });
}


// ---------------------------------------------------------------- Hall of Fame
// Pitches people send in. Everything lands as "pending"; nothing is public until approved.
const hofStub = env => env.HOF.get(env.HOF.idFromName('hall-of-fame'));
const clip = (v, n) => String(v == null ? '' : v).replace(/\u0000/g, '').trim().slice(0, n);
const EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

async function counter(env, name, limit) {
  const r = await env.ROOMS.get(env.ROOMS.idFromName(name)).fetch('https://do/count?limit=' + limit, { method: 'POST' });
  return r.status !== 429;
}
async function adminOk(req, env) {
  if (!env.ADMIN_PASSWORD) return 'not_set';
  const given = req.headers.get('x-admin-password') || '';
  const [a, b] = await Promise.all([sha('pw:' + given), sha('pw:' + env.ADMIN_PASSWORD)]);
  let diff = a.length ^ b.length; for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  if (!diff) return 'ok';
  const ip = req.headers.get('cf-connecting-ip') || 'local';
  if (!(await counter(env, 'adminfail:' + (await sha(ip + ':' + today())), 30))) return 'limit';
  return 'bad';
}

async function hof(req, env, ctx, p) {
  if (!env.HOF) return json({ error: 'off' }, 503);
  if (p === '/api/hof' && req.method === 'GET') return hofStub(env).fetch('https://do/public');

  if (p === '/api/hof/like' && req.method === 'POST') {
    let b; try { b = await req.json(); } catch { return json({ error: 'bad_request' }, 400); }
    const id = clip(b.id, 20); if (!id) return json({ error: 'bad_request' }, 400);
    const ip = req.headers.get('cf-connecting-ip') || 'local';
    if (!(await counter(env, 'hoflike:' + (await sha(ip + ':' + today())), 200))) return json({ error: 'limit' }, 429);
    return hofStub(env).fetch('https://do/like', { method: 'POST', body: JSON.stringify({ id, un: !!b.un }) });
  }

  if (p === '/api/hof/submit' && req.method === 'POST') {
    let b; try { b = await req.json(); } catch { return json({ error: 'bad_request' }, 400); }
    if (b.website) return json({ ok: true });                       // honeypot: bots fill every field
    if (b.consent !== true) return json({ error: 'consent' }, 400);
    const pitch = {
      title: clip(b.title, 100), tagline: clip(b.tagline, 200), plot: clip(b.plot, 4000),
      who: clip(b.who, 80), career: clip(b.career, 160), motive: clip(b.motive, 200), hunk: clip(b.hunk, 200), flag: clip(b.flag, 200),
      twist: (Array.isArray(b.twist) ? b.twist : []).slice(0, 3).map(t => ({ q: clip(t && t.q, 200), a: clip(t && t.a, 300) })).filter(t => t.a),
      credit: clip(b.credit, 60), city: clip(b.city, 60)
    };
    if (!pitch.title || !pitch.plot || !pitch.credit) return json({ error: 'missing' }, 400);
    const email = clip(b.email, 120);
    if (email && !EMAIL_RE.test(email)) return json({ error: 'email' }, 400);
    const ip = req.headers.get('cf-connecting-ip') || 'local';
    if (!(await counter(env, 'hofip:' + (await sha(ip + ':' + today())), +env.HOF_IP_DAILY_LIMIT || 10))) return json({ error: 'limit' }, 429);
    const r = await hofStub(env).fetch('https://do/submit', { method: 'POST', body: JSON.stringify({ pitch, email, newsletter: !!(b.newsletter && email) }) });
    if (!r.ok) return json({ error: 'full' }, 503);
    const { id } = await r.json();
    ctx.waitUntil(notify(env, url0(req), id, pitch, email, !!(b.newsletter && email)));
    return json({ ok: true });
  }

  if (p === '/api/hof/admin') {
    const a = await adminOk(req, env);
    if (a === 'not_set') return json({ error: 'not_set' }, 503);
    if (a === 'limit') return json({ error: 'limit' }, 429);
    if (a !== 'ok') return json({ error: 'password' }, 401);
    const url = new URL(req.url);
    if (req.method === 'GET' && url.searchParams.get('status') === 'notes') return hofStub(env).fetch('https://do/notes');
    if (req.method === 'GET' && url.searchParams.get('status') === 'stats') return hofStub(env).fetch('https://do/stats');
    if (req.method === 'GET') return hofStub(env).fetch('https://do/admin?status=' + encodeURIComponent(url.searchParams.get('status') || 'pending'));
    if (req.method === 'POST') return hofStub(env).fetch('https://do/admin', { method: 'POST', body: await req.text() });
  }
  return json({ error: 'not_found' }, 404);
}
const url0 = req => new URL(req.url).origin;

// ---------------------------------------------------------------- activity tracker
// Daily totals only: one row per day per event. Nothing about the visitor is kept.
const TRACK_EVENTS = new Set(['visit', 'start', 'finish', 'join', 'kit', 'howto', 'sample', 'hof', 'roll']);
const TRACK_MODES = new Set(['', 'solo', 'h2h', 'online', 'local', 'host']);
async function track(req, env) {
  if (!env.HOF) return json({ ok: true });
  let b; try { b = JSON.parse(await req.text()); } catch { return json({ ok: true }); }
  const e = String(b.e || ''), m = String(b.m || '');
  if (!TRACK_EVENTS.has(e) || !TRACK_MODES.has(m)) return json({ ok: true });
  const ip = req.headers.get('cf-connecting-ip') || 'local';
  if (!(await counter(env, 'track:' + (await sha(ip + ':' + today())), +env.TRACK_IP_DAILY_LIMIT || 300))) return json({ ok: true });
  const keys = [m ? e + ':' + m : e];
  if (e === 'visit' && b.n === 1) keys.push('visit_new');
  const src = String(b.s || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 24);
  if (src && (e === 'visit' || e === 'start' || e === 'finish')) keys.push('src:' + src + ':' + e);
  await hofStub(env).fetch('https://do/track', { method: 'POST', body: JSON.stringify({ keys, day: today() }) });
  return json({ ok: true });
}

async function note(req, env, ctx) {
  if (!env.HOF) return json({ error: 'off' }, 503);
  let b; try { b = await req.json(); } catch { return json({ error: 'bad_request' }, 400); }
  if (b.website) return json({ ok: true });
  const text = clip(b.text, 2000), email = clip(b.email, 120), mode = clip(b.mode, 20);
  if (text.length < 2) return json({ error: 'missing' }, 400);
  if (email && !EMAIL_RE.test(email)) return json({ error: 'email' }, 400);
  const ip = req.headers.get('cf-connecting-ip') || 'local';
  if (!(await counter(env, 'noteip:' + (await sha(ip + ':' + today())), 10))) return json({ error: 'limit' }, 429);
  const r = await hofStub(env).fetch('https://do/note', { method: 'POST', body: JSON.stringify({ text, email, mode }) });
  if (!r.ok) return json({ error: 'full' }, 503);
  ctx.waitUntil(notifyNote(env, url0(req), text, email, mode));
  return json({ ok: true });
}
async function notifyNote(env, origin, text, email, mode) {
  if (!env.HOF_EMAIL) return;
  try {
    const lines = ['A note for the studio' + (mode ? ` (from a ${mode} game)` : '') + ':', '', text, '', email ? `Reply to: ${email}` : 'No email given.', '', `All notes: ${origin}/admin`];
    const msg = { from: { email: env.HOF_FROM || 'hall-of-fame@blankforchristmas.com', name: 'Blank for Christmas' }, subject: 'Note for the studio: ' + text.slice(0, 60),
      text: lines.join('\n'), html: `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;max-width:560px">${lines.map(l => l ? `<p style="margin:0 0 8px">${escH(l)}</p>` : '').join('')}</div>` };
    if (env.HOF_NOTIFY_TO) msg.to = env.HOF_NOTIFY_TO;
    if (email) msg.replyTo = email;
    await env.HOF_EMAIL.send(msg);
  } catch (e) { console.log('note email failed', e && (e.code || e.message)); }
}
const escH = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

async function notify(env, origin, id, pt, email, newsletter) {
  if (!env.HOF_EMAIL) return;                                       // email alerts not set up yet
  try {
    const lines = [
      `New Hall of Fame submission: ${pt.title}`, pt.tagline ? `"${pt.tagline}"` : '', '',
      `Credit: ${pt.credit}${pt.city ? ' (' + pt.city + ')' : ''}`,
      `Starring ${pt.who} · ${pt.career}`, `Coming home because: ${pt.motive}`, `Falling for: ${pt.hunk}`, '',
      pt.plot, '', email ? `Contact: ${email}${newsletter ? ' (wants the Gooseletter)' : ''}` : 'No contact email given.', '',
      `Review it: ${origin}/admin`
    ].filter((l, i, a) => l !== '' || a[i - 1] !== '');
    const msg = {
      from: { email: env.HOF_FROM || 'hall-of-fame@blankforchristmas.com', name: 'Blank for Christmas' },
      subject: `Hall of Fame: ${pt.title}`.slice(0, 120),
      text: lines.join('\n'),
      html: `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;max-width:560px">${lines.map(l => l ? `<p style="margin:0 0 8px">${escH(l).replace(/(https?:\/\/\S+)/, '<a href="$1">$1</a>')}</p>` : '').join('')}</div>`
    };
    if (env.HOF_NOTIFY_TO) msg.to = env.HOF_NOTIFY_TO;
    if (email) msg.replyTo = email;
    await env.HOF_EMAIL.send(msg);
  } catch (e) { console.log('hof email failed', e && (e.code || e.message)); }
}

export class HallOfFame {
  constructor(ctx, env) {
    this.ctx = ctx; this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS notes(id TEXT PRIMARY KEY, created INTEGER, text TEXT, email TEXT, mode TEXT)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS stats(day TEXT, ev TEXT, n INTEGER, PRIMARY KEY(day, ev))`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS subs(id TEXT PRIMARY KEY, created INTEGER, status TEXT, featured INTEGER DEFAULT 0, data TEXT, email TEXT, newsletter INTEGER DEFAULT 0)`);
    try { this.sql.exec(`ALTER TABLE subs ADD COLUMN likes INTEGER DEFAULT 0`); } catch (e) { /* already there */ }
  }
  rows(q, ...a) { return [...this.sql.exec(q, ...a)]; }
  pub(r) { return { id: r.id, created: r.created, featured: !!r.featured, likes: r.likes || 0, ...JSON.parse(r.data) }; }
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === '/public') {
      const list = this.rows(`SELECT * FROM subs WHERE status='approved' ORDER BY featured DESC, created DESC LIMIT 300`).map(r => this.pub(r));
      return json({ list });
    }
    if (url.pathname === '/like' && req.method === 'POST') {
      const b = await req.json();
      this.sql.exec(b.un ? `UPDATE subs SET likes=MAX(0,COALESCE(likes,0)-1) WHERE id=? AND status='approved'` : `UPDATE subs SET likes=COALESCE(likes,0)+1 WHERE id=? AND status='approved'`, b.id);
      const r = this.rows(`SELECT likes FROM subs WHERE id=? AND status='approved'`, b.id)[0];
      return r ? json({ likes: r.likes || 0 }) : json({ error: 'not_found' }, 404);
    }
    if (url.pathname === '/submit') {
      const pending = this.rows(`SELECT COUNT(*) AS n FROM subs WHERE status='pending'`)[0].n;
      if (pending >= 3000) return json({ error: 'full' }, 503);
      const b = await req.json();
      const id = crypto.randomUUID().slice(0, 12);
      this.sql.exec(`INSERT INTO subs(id,created,status,featured,data,email,newsletter) VALUES(?,?,?,?,?,?,?)`, id, Date.now(), 'pending', 0, JSON.stringify(b.pitch), b.email || '', b.newsletter ? 1 : 0);
      return json({ id });
    }
    if (url.pathname === '/note' && req.method === 'POST') {
      const n = this.rows(`SELECT COUNT(*) AS n FROM notes`)[0].n;
      if (n >= 5000) return json({ error: 'full' }, 503);
      const b = await req.json();
      this.sql.exec(`INSERT INTO notes(id,created,text,email,mode) VALUES(?,?,?,?,?)`, crypto.randomUUID().slice(0, 12), Date.now(), b.text, b.email || '', b.mode || '');
      return json({ ok: true });
    }
    if (url.pathname === '/track' && req.method === 'POST') {
      const b = await req.json();
      for (const k of (b.keys || []).slice(0, 3)) this.sql.exec(`INSERT INTO stats(day,ev,n) VALUES(?,?,1) ON CONFLICT(day,ev) DO UPDATE SET n=n+1`, String(b.day), String(k).slice(0, 40));
      return json({ ok: true });
    }
    if (url.pathname === '/stats') {
      const since = new Date(Date.now() - 90 * 864e5).toISOString().slice(0, 10);
      const rows = this.rows(`SELECT day, ev, n FROM stats WHERE day >= ? ORDER BY day`, since);
      const sinceMs = Date.parse(since);
      const day = ms => new Date(ms).toISOString().slice(0, 10);
      this.rows(`SELECT created FROM subs WHERE created >= ?`, sinceMs).forEach(r => rows.push({ day: day(r.created), ev: 'submission', n: 1 }));
      this.rows(`SELECT created FROM notes WHERE created >= ?`, sinceMs).forEach(r => rows.push({ day: day(r.created), ev: 'note', n: 1 }));
      const counts = {}; this.rows(`SELECT status, COUNT(*) AS n FROM subs GROUP BY status`).forEach(r => counts[r.status] = r.n);
      counts.notes = this.rows(`SELECT COUNT(*) AS n FROM notes`)[0].n;
      const first = this.rows(`SELECT MIN(day) AS d FROM stats`)[0].d || null;
      return json({ rows, counts, since: first, today: day(Date.now()) });
    }
    if (url.pathname === '/notes') {
      const list = this.rows(`SELECT * FROM notes ORDER BY created DESC LIMIT 500`);
      const counts = {}; this.rows(`SELECT status, COUNT(*) AS n FROM subs GROUP BY status`).forEach(r => counts[r.status] = r.n);
      counts.notes = this.rows(`SELECT COUNT(*) AS n FROM notes`)[0].n;
      const optins = this.rows(`SELECT email FROM subs WHERE newsletter=1 AND email<>''`).map(r => r.email);
      return json({ notes: list, counts, optins: [...new Set(optins)] });
    }
    if (url.pathname === '/admin' && req.method === 'GET') {
      const st = url.searchParams.get('status');
      const where = ['pending', 'approved', 'rejected'].includes(st) ? st : 'pending';
      const list = this.rows(`SELECT * FROM subs WHERE status=? ORDER BY featured DESC, created DESC LIMIT 500`, where).map(r => ({ ...this.pub(r), status: r.status, email: r.email, newsletter: !!r.newsletter }));
      const counts = {}; this.rows(`SELECT status, COUNT(*) AS n FROM subs GROUP BY status`).forEach(r => counts[r.status] = r.n);
      counts.notes = this.rows(`SELECT COUNT(*) AS n FROM notes`)[0].n;
      const optins = this.rows(`SELECT email FROM subs WHERE newsletter=1 AND email<>''`).map(r => r.email);
      return json({ list, counts, optins: [...new Set(optins)] });
    }
    if (url.pathname === '/admin' && req.method === 'POST') {
      let b; try { b = await req.json(); } catch { return json({ error: 'bad_request' }, 400); }
      const id = String(b.id || '');
      const act = { approve: [`UPDATE subs SET status='approved' WHERE id=?`], reject: [`UPDATE subs SET status='rejected', featured=0 WHERE id=?`],
        pending: [`UPDATE subs SET status='pending', featured=0 WHERE id=?`],
        feature: [`UPDATE subs SET status='approved', featured=1 WHERE id=?`], unfeature: [`UPDATE subs SET featured=0 WHERE id=?`],
        delete: [`DELETE FROM subs WHERE id=?`], deletenote: [`DELETE FROM notes WHERE id=?`] }[b.action];
      if (!act) return json({ error: 'bad_action' }, 400);
      this.sql.exec(act[0], id);
      return json({ ok: true });
    }
    return json({ error: 'not_found' }, 404);
  }
}

// ---------------------------------------------------------------- rooms
// One Durable Object per game code. State = {game, players, slips, votes}.
// Phones connect by WebSocket; every change is saved and broadcast to everyone.
export class Room {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; }

  async state() { return (await this.ctx.storage.get('state')) || { game: null, players: {}, slips: {}, votes: {} }; }

  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === '/count') {           // AI limit counter
      const limit = +url.searchParams.get('limit') || 60;
      const n = ((await this.ctx.storage.get('n')) || 0) + 1;
      if (n > limit) return new Response('limit', { status: 429 });
      await this.ctx.storage.put('n', n);
      if (!(await this.ctx.storage.getAlarm())) await this.ctx.storage.setAlarm(Date.now() + 3 * 86400e3);
      return new Response('ok');
    }
    if (url.pathname === '/peek') {
      const s = await this.state();
      return json({ exists: !!s.game, game: s.game });
    }
    if (req.headers.get('Upgrade') !== 'websocket') return new Response('Expected a WebSocket', { status: 426 });
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    pair[1].send(JSON.stringify({ t: 'state', s: await this.state() }));
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  async webSocketMessage(ws, raw) {
    let msg; try { msg = JSON.parse(raw); } catch { return; }
    if (msg.t === 'ping') { ws.send('{"t":"pong"}'); return; }
    if (msg.t !== 'op') return;
    const reply = (ok, error) => ws.send(JSON.stringify({ t: 'ack', id: msg.id, ok, error }));
    if (raw.length > 200000) return reply(false, 'too_big');
    const s = await this.state();
    const parts = String(msg.path || '').split('/');   // "game" or "players/ID" etc.
    const coll = parts[0], id = parts[1];
    try {
      if (coll === 'game' && parts.length === 1) {
        if (msg.op === 'set') {
          if (s.game && msg.data && s.game.hostId && msg.data.hostId !== s.game.hostId) return reply(false, 'exists');
          s.game = msg.data; s.players = {}; s.slips = {}; s.votes = {};
        } else if (msg.op === 'update') { if (!s.game) return reply(false, 'not_found'); s.game = merge(s.game, msg.data); }
        else return reply(false, 'bad_op');
      } else if (['players', 'slips', 'votes'].includes(coll) && id && parts.length === 2) {
        if (!s.game) return reply(false, 'not_found');
        if (msg.op === 'set') s[coll] = { ...s[coll], [id]: msg.data };
        else if (msg.op === 'update') {
          let data = msg.data || {};
          if (coll === 'players' && Array.isArray(data._uniq)) {          // first come, first served on names/jobs/crises/hunks
            const fields = data._uniq; data = { ...data }; delete data._uniq;
            for (const f of fields) {
              if (data[f] == null) continue;
              const clash = Object.entries(s.players).some(([pid, pl]) => pid !== id && pl && pl[f] === data[f]);
              if (clash) return reply(false, 'taken');
            }
          }
          s[coll] = { ...s[coll], [id]: merge(s[coll][id], data) };
        }
        else if (msg.op === 'delete') { const c = { ...s[coll] }; delete c[id]; s[coll] = c; }
        else return reply(false, 'bad_op');
        if (Object.keys(s[coll]).length > 40) return reply(false, 'too_many');
      } else return reply(false, 'bad_path');
    } catch (e) { return reply(false, 'error'); }
    await this.ctx.storage.put('state', s);
    const hours = +this.env.ROOM_TTL_HOURS || 36;
    await this.ctx.storage.setAlarm(Date.now() + hours * 3600e3);
    reply(true);
    const out = JSON.stringify({ t: 'state', s });
    for (const peer of this.ctx.getWebSockets()) { try { peer.send(out); } catch {} }
  }

  async webSocketClose(ws, code) { try { ws.close(code, 'bye'); } catch {} }

  async alarm() { await this.ctx.storage.deleteAll(); }   // tidy up after the party
}
