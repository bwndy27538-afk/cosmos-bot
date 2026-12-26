'use strict';
process.env.PATH='/data/data/com.termux/files/usr/bin:'+(process.env.PATH||'');
try { const _ffs = require('ffmpeg-static'); if (_ffs) process.env.PATH = require('path').dirname(_ffs) + ':' + process.env.PATH; } catch (e) {}
const fs = require('fs'), path = require('path'), pino = require('pino'), { exec, spawn } = require('child_process');

// ===== ffmpeg: ضمان وجوده + فحص عند التشغيل =====
let FF = 'ffmpeg';
const FF_URL = 'https://github.com/eugeneware/ffmpeg-static/releases/download/b6.0/ffmpeg-linux-x64';
const ffCheck = (bin) => new Promise((res) => { try { const p = spawn(bin || FF, ['-version']); let out = ''; p.stdout.on('data', (b) => { if (out.length < 300) out += b; }); p.on('error', () => res('')); p.on('close', (c) => res(c === 0 ? String(out).split('\n')[0].trim() : '')); } catch (e) { res(''); } });
const ensureFfmpeg = async () => {
  let v = await ffCheck(FF);
  if (v) { global.__ffOk = true; global.__ffVer = v; console.log('[FF] ok: ' + v); return true; }
  try {
    const dest = path.join(require('os').tmpdir(), 'ffmpeg-cosmos');
    if (!fs.existsSync(dest) || fs.statSync(dest).size < 1000000) {
      console.log('[FF] missing, downloading static build...');
      const r = await fetch(FF_URL, { signal: AbortSignal.timeout(240000) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      fs.writeFileSync(dest, Buffer.from(await r.arrayBuffer()));
      fs.chmodSync(dest, 0o755);
    }
    v = await ffCheck(dest);
    if (v) { FF = dest; global.__ffOk = true; global.__ffVer = v; console.log('[FF] downloaded ok: ' + v); return true; }
    console.log('[FF] downloaded binary did not run');
  } catch (e) { console.log('[FF] download failed: ' + e.message); }
  global.__ffOk = false; global.__ffVer = '';
  console.log('[FF] MISSING — music command disabled');
  return false;
};
const ffReady = ensureFfmpeg();
const { default: makeWASocket, useMultiFileAuthState, makeCacheableSignalKeyStore, DisconnectReason, fetchLatestWaWebVersion, downloadContentFromMessage, Browsers, normalizeMessageContent, downloadMediaMessage, generateWAMessageFromContent } = require('@whiskeysockets/baileys');
const yts = require('yt-search');
const FormData = require('form-data');
let TelegramBot; try { TelegramBot = require('node-telegram-bot-api'); } catch (e) {}
let REDIS = null;
try {
  if (process.env.REDIS_URL) {
    const Redis = require('ioredis');
    REDIS = new Redis(process.env.REDIS_URL, { maxRetriesPerRequest: 3, enableReadyCheck: true });
    REDIS.on('error', (e) => console.log('\x1b[31m❌ redis:', e.message));
    REDIS.on('ready', () => console.log('\x1b[32m✅ redis ready\x1b[0m'));
  }
} catch (e) { console.log('redis init failed:', e.message); }

// نسخة احتياطية دائمة من الجلسة في الريبو الخاص (لو الـ Redis راح، الجلسة ترجع)
const GH = { token: process.env.GH_TOKEN || '', repo: process.env.GH_REPO || '' };
const BACKUP_PATH = 'session/backup.json';
const ghHeaders = () => ({ Authorization: 'Bearer ' + GH.token, Accept: 'application/vnd.github+json', 'User-Agent': 'cosmos-bot' });
const ghPut = async (path_, content, msg) => {
  const base = 'https://api.github.com/repos/' + GH.repo + '/contents/' + path_;
  let sha = null;
  const cur = await fetch(base, { headers: ghHeaders(), signal: AbortSignal.timeout(15000) });
  if (cur.ok) { try { sha = (await cur.json()).sha; } catch (e) {} }
  const body = { message: msg, content: Buffer.from(content).toString('base64') };
  if (sha) body.sha = sha;
  const r = await fetch(base, { method: 'PUT', headers: { ...ghHeaders(), 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(25000) });
  if (!r.ok) throw new Error('gh put ' + r.status);
};
const ghGet = async (path_) => {
  try {
    const r = await fetch('https://api.github.com/repos/' + GH.repo + '/contents/' + path_, { headers: ghHeaders(), signal: AbortSignal.timeout(15000) });
    if (!r.ok) { console.log('[BAK] ghGet meta ' + r.status + ' for ' + path_); return null; }
    const j = await r.json();
    if (j && j.content) return Buffer.from(String(j.content), 'base64').toString('utf8');
    if (!j || !j.sha) return null;
    const b = await fetch('https://api.github.com/repos/' + GH.repo + '/git/blobs/' + j.sha, { headers: ghHeaders(), signal: AbortSignal.timeout(30000) });
    if (!b.ok) { console.log('[BAK] ghGet blob ' + b.status + ' sha=' + String(j.sha).slice(0, 8)); return null; }
    const bj = await b.json();
    const txt = Buffer.from(String((bj && bj.content) || ''), 'base64').toString('utf8');
    console.log('[BAK] ghGet blob ok bytes=' + txt.length + ' size=' + j.size);
    return txt || null;
  } catch (e) { console.log('[BAK] ghGet err ' + e.message); return null; }
};
// ===== AI نصي مجاني (pollinations) مع تعامل مع حد الشبكة =====
async function aiText(prompt, tries = 2, model) {
  const mdl = model || 'openai';
  const body = JSON.stringify({ model: mdl, messages: [{ role: 'user', content: String(prompt).slice(0, 6000) }] });
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch('https://text.pollinations.ai/openai', { method: 'POST', headers: { 'content-type': 'application/json', 'User-Agent': 'BodaCosmosBot/1.0' }, body, signal: AbortSignal.timeout(60000) });
      const j = await r.json().catch(() => null);
      const txt = (j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) ? String(j.choices[0].message.content).trim() : '';
      if (txt) return txt;
      const msg = (j && j.error && (j.error.message || j.error.code)) || ('HTTP ' + r.status);
      const mm = String(msg).match(/Retry after (\d+)/i) || String(msg).match(/wait (\d+) seconds/i);
      const w = mm ? Math.min(parseInt(mm[1], 10) + 1, 50) : 12;
      console.log('[AI] ' + mdl + ' failed: ' + String(msg).slice(0, 90) + ' (retry in ' + w + 's)');
      if (i < tries - 1) await new Promise((res) => setTimeout(res, w * 1000));
    } catch (e) { console.log('[AI] ' + mdl + ' err: ' + e.message); if (i < tries - 1) await new Promise((res) => setTimeout(res, 3000)); }
  }
  return null;
}
async function aiWorker(messages) {
  try {
    const r = await fetch('https://boda-ai-chat.pages.dev/chat', { method: 'POST', headers: { 'content-type': 'application/json', 'User-Agent': 'BodaCosmosBot/1.0' }, body: JSON.stringify({ key: global.__aiKey || 'cosmos', messages }), signal: AbortSignal.timeout(60000) });
    const j = await r.json().catch(() => null);
    const t = j && j.text ? String(j.text).trim() : '';
    if (t) return { text: t };
    const code = (j && (j.code || (j.error && j.error.code))) || '';
    if (r.status === 429 || code === 'quota') { console.log('[AI] quota reached status=' + r.status); return { quota: true }; }
    console.log('[AI] worker empty: status=' + r.status + ' ' + JSON.stringify(j || {}).slice(0, 140));
  } catch (e) { console.log('[AI] worker err: ' + e.message); }
  return null;
}
const AI_BUSY = '🛰️ السيرفر مزنوق دلوقتي، جرب تاني بعد دقيقة';
let backupTimer = null, backupBusy = false, lastBackupAt = 0;
const backupNow = async () => {
  if (!REDIS || !GH.token || !GH.repo) return;
  const keys = await REDIS.keys('cosmos:*');
  const obj = {};
  for (const k of keys) obj[k] = await REDIS.get(k);
  if (!Object.keys(obj).length) return;
  await ghPut(BACKUP_PATH, JSON.stringify(obj), 'session backup ' + new Date().toISOString());
  lastBackupAt = Date.now();
  console.log('\x1b[32m💾 session backed up (' + Object.keys(obj).length + ' keys)\x1b[0m');
};
const scheduleBackup = () => {
  if (!REDIS || !GH.token || !GH.repo) return;
  if (backupTimer || backupBusy || Date.now() - lastBackupAt < 30000) return;
  backupTimer = setTimeout(async () => { backupTimer = null; if (backupBusy) return; backupBusy = true; try { await backupNow(); } catch (e) { console.log('backup err:', e.message); } backupBusy = false; }, 15000);
};
const restoreSession = async (ph) => {
  if (!REDIS || !GH.token || !GH.repo) return false;
  const raw = await ghGet(BACKUP_PATH);
  if (!raw) return false;
  const obj = JSON.parse(raw);
  let n = 0;
  for (const k in obj) { if (k.indexOf('cosmos:' + ph + ':') === 0 && typeof obj[k] === 'string') { await REDIS.set(k, obj[k]); n++; } }
  return n > 0;
};

// حالة الجلسة محفوظة في Redis عشان متضيعش مع أي إعادة تشغيل أو نشر
const useRedisAuthState = async (redis, prefix) => {
  const { initAuthCreds, BufferJSON, proto } = require('@whiskeysockets/baileys');
  const write = async (k, v) => { try { if (v == null) await redis.del(prefix + k); else await redis.set(prefix + k, JSON.stringify(v, BufferJSON.replacer)); } catch (e) { console.log('redis write', e.message); } };
  const read = async (k) => { try { const raw = await redis.get(prefix + k); return raw ? JSON.parse(raw, BufferJSON.reviver) : null; } catch (e) { return null; } };
  let creds = await read('creds');
  if (!creds || !creds.me) creds = initAuthCreds();
  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const out = {};
          for (const id of ids) {
            let v = await read(type + '-' + id);
            if (type === 'app-state-sync-key' && v) v = proto.Message.AppStateSyncKeyData.fromObject(v);
            out[id] = v;
          }
          return out;
        },
        set: async (data) => {
          const jobs = [];
          for (const cat in data) for (const id in data[cat]) { const v = data[cat][id]; jobs.push(v ? write(cat + '-' + id, v) : redis.del(prefix + cat + '-' + id)); }
          await Promise.all(jobs);
          scheduleBackup();
        }
      }
    },
    saveCreds: () => { write('creds', creds); scheduleBackup(); }
  };
};

process.on('uncaughtException', (e) => console.log('\x1b[31m❌', e.message));
process.on('unhandledRejection', (e) => console.log('\x1b[31m❌', e));

if (!global.__botSentMap) global.__botSentMap = new Map();
if (!global.__activeBots) global.__activeBots = new Map();
if (!global.__tgLinkOwner) global.__tgLinkOwner = new Map();
if (!global.__tgCodeFlags) global.__tgCodeFlags = new Map();
if (!global.__reconnMap) global.__reconnMap = new Map();
if (!global.__awaitSong) global.__awaitSong = new Map();
if (!global.__viewOnceCache) global.__viewOnceCache = new Map();
if (!global.__waCodeHandlers) global.__waCodeHandlers = new Map();
if (!global.__cln) { global.__cln = true; setInterval(() => { const c = Date.now() - 180000; for (const [id, ts] of global.__botSentMap) if (ts < c) global.__botSentMap.delete(id); for (const [id, d] of global.__viewOnceCache) if (d.time && Date.now() - d.time > 600000) global.__viewOnceCache.delete(id); }, 60000); }

const logStart = (t) => console.log('\x1b[35m╭──────────────────────────────────────╮\x1b[0m\n\x1b[36m│ 🛰️  ' + t.padEnd(34) + ' │\x1b[0m\n\x1b[35m╰──────────────────────────────────────╯\x1b[0m');
const logOK = (t) => console.log('\x1b[32m✅ ' + t + '\x1b[0m');
const logErr = (t) => console.log('\x1b[31m❌ ' + t + '\x1b[0m');
const logWarn = (t) => console.log('\x1b[33m⚠️ ' + t + '\x1b[0m');
const pick = (a) => a[Math.floor(Math.random() * a.length)];

// ===== 🎧 محرك البحث عن الأغاني (Audius + iTunes) =====
const OWNER_NUMBERS = ['201147736503', '201096035420'];
// Arabic keyboards and WhatsApp insert invisible format marks before the dot: strip them before parsing.
const _FMT_RE = /[\u00AD\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;
const _SP_RE = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const cleanIn = (x) => String(x == null ? '' : x).replace(_FMT_RE, '').replace(_SP_RE, ' ').trim();
const escIn = (x) => String(x == null ? '' : x).replace(_FMT_RE, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')).replace(_SP_RE, ' ');
const digitsToAscii = (x) => { const v = String(x == null ? '' : x); if (!/^[\u0660-\u0669\u06F0-\u06F9]+$/.test(v)) return v; return v.replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660)).replace(/[\u06F0-\u06F9]/g, (d) => String(d.charCodeAt(0) - 0x06F0)); };
const _sq = { n: 0, hi: [], lo: [], max: 3, hiReserve: 1 };
const _slot = async (prio) => { const hi = prio === 'hi'; if (_sq.n < _sq.max && (hi || _sq.n < _sq.max - _sq.hiReserve)) { _sq.n++; return; } await new Promise((r) => (hi ? _sq.hi : _sq.lo).push(r)); };
const _free = () => { const r = _sq.hi.shift() || _sq.lo.shift(); if (r) { try { r(); } catch (e) {} } else { _sq.n = Math.max(0, _sq.n - 1); } };
const sendRetryCore = async (ctx, payload, label, prio) => {
  const opts = ctx.msg ? { quoted: ctx.msg } : {};
  const t0 = Date.now();
  for (let attempt = 1; attempt <= 3; attempt++) {
    await _slot();
    try {
      const r = await ctx.sock.sendMessage(ctx.from, payload, opts);
      console.log('[SEND] ok ' + (label || '') + ' chat=' + ctx.from + ' group=' + !!ctx.isGroup + ' attempt=' + attempt + ' ms=' + (Date.now() - t0) + ' key=' + ((r && r.key && r.key.id) || ''));
      return r;
    } catch (e) {
      const code = (e && (e.statusCode || e.output?.statusCode)) || '';
      console.log('[SEND] FAIL ' + (label || '') + ' chat=' + ctx.from + ' group=' + !!ctx.isGroup + ' attempt=' + attempt + ' ms=' + (Date.now() - t0) + ' code=' + code + ' err=' + String(e && e.message).slice(0, 160));
      if (attempt < 3) {
        if (attempt === 1) { try { if (ctx.isGroup) await ctx.sock.groupMetadata(ctx.from, true); } catch (e2) { console.log('[SEND] metadata refresh failed: ' + e2.message); } }
        await new Promise((r) => setTimeout(r, 600 * attempt * attempt));
      } else return null;
    } finally { _free(); }
  }
  return null;
};

const AUD_API = 'https://api.audius.co/v1';
const AUD_APP = 'BodaAI';
const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const bar10 = (p) => { const n = Math.max(0, Math.min(10, Math.round((Number(p) || 0) / 10))); return '▰'.repeat(n) + '▱'.repeat(10 - n); };
const fmtDur = (x) => { x = Math.floor(x || 0); return Math.floor(x / 60) + ':' + String(x % 60).padStart(2, '0'); };
const mbF = (b) => ((b || 0) / 1048576).toFixed(1) + 'MB';
const AR_LAT = { 'ا': 'a', 'أ': 'a', 'إ': 'a', 'آ': 'a', 'ب': 'b', 'ت': 't', 'ث': 'th', 'ج': 'g', 'ح': 'h', 'خ': 'kh', 'د': 'd', 'ذ': 'dh', 'ر': 'r', 'ز': 'z', 'س': 's', 'ش': 'sh', 'ص': 's', 'ض': 'd', 'ط': 't', 'ظ': 'z', 'ع': '', 'غ': 'gh', 'ف': 'f', 'ق': 'k', 'ك': 'k', 'ل': 'l', 'م': 'm', 'ن': 'n', 'ه': 'h', 'و': 'w', 'ي': 'y', 'ى': 'a', 'ة': 'a', 'ء': '', 'ئ': 'y', 'ؤ': 'w' };
const hasAr = (s) => /[\u0600-\u06FF]/.test(s || '');
const nrmT = (s) => String(s || '').toLowerCase().replace(/[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06ED\u0640]/g, '').replace(/[أإآٱ]/g, 'ا').replace(/ة/g, 'ه').replace(/[ىي]/g, 'ي').replace(/ؤ/g, 'و').replace(/ئ/g, 'ي').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const toLat = (s) => String(s || '').split('').map((ch) => (AR_LAT[ch] !== undefined ? AR_LAT[ch] : ch)).join('').replace(/[^\p{L}\p{N} ]+/gu, ' ').replace(/\s+/g, ' ').trim();
const qVars = (q) => { const base = String(q || '').trim(); const v = [base]; const noAl = base.replace(/(^|\s)ال/g, '$1').trim(); if (noAl && noAl !== base) v.push(noAl); if (hasAr(base)) { const l = toLat(base); if (l.length > 2) v.push(l); } return [...new Set(v)].filter(Boolean).slice(0, 3); };
const trkKey = (t) => nrmT(t.title) + '|' + (nrmT(t.artist).split(' ')[0] || '');
const BADV = /(remix|ريمكس|cover|instrumental|karaoke|slowed|reverb|nightcore|sped up|8d|مهرجان|دي جي|dj )/i;
const trkScore = (t, q) => { const ct = nrmT(t.title), at = nrmT(t.artist); const _pen = BADV.test(String(t.title || '')) && !BADV.test(String(q || '')) ? -0.7 : 0; const targets = (hasAr(q) && !hasAr(String(t.title || '') + String(t.artist || ''))) ? [toLat(q)] : [q]; let best = 0; for (const t0 of targets) { const nn = nrmT(t0); if (!nn) continue; const toks = nn.split(' ').filter((x) => x.length > 1); let hit = 0; for (const tk of toks) if (ct.includes(tk) || at.includes(tk)) hit++; let s = toks.length ? hit / toks.length : 0; if (ct === nn) s += 1.5; else if (ct.startsWith(nn) || ct.includes(nn)) s += 0.8; if (at && nn.includes(at)) s += 0.5; if (s > best) best = s; } return best + _pen; };
const fetchJson = async (url, ms) => { const r = await fetch(url, { signal: AbortSignal.timeout(ms || 20000), headers: { 'User-Agent': 'Mozilla/5.0' } }); if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); };
const audSearch = async (q) => { const j = await fetchJson(AUD_API + '/tracks/search?query=' + encodeURIComponent(q) + '&app_name=' + AUD_APP + '&limit=50'); return (j.data || []).map((t) => ({ src: 'audius', id: String(t.id || ''), title: t.title || '', artist: (t.user && t.user.name) || '', dur: t.duration || 0, art: t.artwork ? (t.artwork['480x480'] || t.artwork['150x150'] || Object.values(t.artwork)[0] || '') : '', plays: t.play_count || 0 })).filter((t) => t.id); };
const itSearch = async (q) => { const j = await fetchJson('https://itunes.apple.com/search?term=' + encodeURIComponent(q) + '&entity=song&limit=40'); return (j.results || []).filter((x) => x.previewUrl).map((x) => ({ src: 'itunes', id: String(x.trackId), title: x.trackName || '', artist: x.artistName || '', dur: Math.round((x.trackTimeMillis || 0) / 1000), art: String(x.artworkUrl100 || '').replace('100x100', '600x600'), url: x.previewUrl })); };
let SC_CID = null, SC_CID_AT = 0;
const scClientId = async () => {
  if (SC_CID && Date.now() - SC_CID_AT < 1800000) return SC_CID;
  const h = await fetch('https://soundcloud.com/', { headers: { 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36' }, signal: AbortSignal.timeout(20000) }).then((r) => r.text());
  const scripts = [...h.matchAll(/src="(https:\/\/a-v2\.sndcdn\.com\/assets\/[^"]+\.js)"/g)].map((m) => m[1]).slice(-8);
  for (const sc of scripts) { try { const js = await fetch(sc, { signal: AbortSignal.timeout(20000) }).then((r) => r.text()); const m = js.match(/client_id:"([A-Za-z0-9]{32})"/); if (m) { SC_CID = m[1]; SC_CID_AT = Date.now(); return SC_CID; } } catch (e) {} }
  throw new Error('sc client_id not found');
};
const scSearch = async (q) => { const cid = await scClientId(); const j = await fetchJson('https://api-v2.soundcloud.com/search/tracks?q=' + encodeURIComponent(q) + '&client_id=' + cid + '&limit=20', 25000); return (j.collection || []).filter((t) => t && t.id && (t.duration || 0) > 45000 && t.policy !== 'BLOCK').map((t) => ({ src: 'soundcloud', id: String(t.id), title: t.title || '', artist: (t.user && t.user.username) || '', dur: Math.round((t.duration || 0) / 1000), art: String(t.artwork_url || '').replace('-large', '-t500x500'), plays: t.playback_count || 0 })); };
// ffmpeg-free HLS pull for SoundCloud: fetch the playlist, then the init segment and media segments, concat to mp4.
const scHlsMp4 = async (hlsUrl, outPath, onPct) => {
  const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/124 Safari/537.36';
  const get = async (u, ms) => {
    const r = await fetch(u, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(ms || 45000) });
    if (!r.ok) throw new Error('hls http ' + r.status);
    return r;
  };
  const abs = (base, rel) => { try { return new URL(rel, base).toString(); } catch (e) { return rel; } };
  let man = await (await get(hlsUrl)).text();
  if (/^#EXT-X-STREAM-INF/m.test(man)) {
    const lines = man.split('\n').map((x) => x.trim());
    let best = null, bestBw = -1;
    for (let i = 0; i < lines.length; i++) {
      if (!/^#EXT-X-STREAM-INF/.test(lines[i])) continue;
      const bw = parseInt((lines[i].match(/BANDWIDTH=(\d+)/) || [])[1] || '0', 10);
      const uri = lines.slice(i + 1).find((x) => x && !x.startsWith('#'));
      if (uri && bw > bestBw) { bestBw = bw; best = uri; }
    }
    if (!best) throw new Error('hls no variant');
    const variantUrl = abs(hlsUrl, best);
    man = await (await get(variantUrl)).text();
    hlsUrl = variantUrl;
  }
  const lines = man.split('\n').map((x) => x.trim());
  const mapLine = lines.find((x) => x.startsWith('#EXT-X-MAP:'));
  const initUri = mapLine ? (mapLine.match(/URI="([^"]+)"/) || [])[1] : null;
  const segs = lines.filter((x) => x && !x.startsWith('#'));
  if (!segs.length) throw new Error('hls no segments');
  let total = 0;
  for (const x of lines) { const m = x.match(/^#EXTINF:([0-9.]+)/); if (m) total += parseFloat(m[1]); }
  const parts = [];
  if (initUri) parts.push(Buffer.from(await (await get(abs(hlsUrl, initUri))).arrayBuffer()));
  let done = 0;
  const CONC = 4;
  for (let i = 0; i < segs.length; i += CONC) {
    const batch = segs.slice(i, i + CONC);
    const bufs = await Promise.all(batch.map(async (s) => Buffer.from(await (await get(abs(hlsUrl, s))).arrayBuffer())));
    for (const b of bufs) parts.push(b);
    done += batch.length;
    if (onPct) { try { onPct(Math.min(99, Math.round((done / segs.length) * 100))); } catch (e) {} }
  }
  const buf = Buffer.concat(parts);
  if (buf.length < 20000) throw new Error('hls too small ' + buf.length);
  fs.writeFileSync(outPath, buf);
  console.log('[MUSIC] hls pulled segs=' + segs.length + ' bytes=' + buf.length + ' dur=' + Math.round(total));
  return { size: buf.length, dur: total ? Math.round(total) : 0 };
};
const scStream = async (id) => { const cid = await scClientId(); let t; try { t = await fetchJson('https://api-v2.soundcloud.com/tracks/' + id + '?client_id=' + cid, 25000); } catch (e) { throw new Error('trackId=' + id + ' ' + e.message); } const trs = (((t.media || {}).transcodings) || []).filter((x) => x && x.url); if (!trs.length) throw new Error('no transcoding'); const usable = trs.filter((x) => !/^abr_/i.test(x.preset || '')); const pick = usable.find((x) => /mp3/i.test(x.preset || '')) || usable.find((x) => /aac/i.test(x.preset || '')) || usable[0] || trs[0]; let j; try { j = await fetchJson(pick.url + (pick.url.indexOf('?') >= 0 ? '&' : '?') + 'client_id=' + cid, 25000); } catch (e) { throw new Error('transcoding ' + e.message + ' ' + String(pick.url).slice(0, 90)); } if (!j.url) throw new Error('no stream url'); return j.url; };
const iaSearch = async (q) => {
  const j = await fetchJson('https://archive.org/advancedsearch.php?q=' + encodeURIComponent('(' + q + ') AND mediatype:audio') + '&fl%5B%5D=identifier&fl%5B%5D=title&fl%5B%5D=creator&rows=6&page=1&output=json', 25000);
  const docs = (((j.response || {}).docs) || []);
  const out = [];
  for (const d of docs.slice(0, 4)) {
    try {
      const m = await fetchJson('https://archive.org/metadata/' + d.identifier, 20000);
      const files = ((m.files) || []).filter((f) => /mp3/i.test(f.format || '') || /\.mp3$/i.test(f.name || ''));
      const f = files.find((x) => !/sample|preview|_64kb|_128kb/i.test(x.name || '')) || files[0];
      if (!f) continue;
      const dur = parseFloat(f.length || '0') || 0;
      if (!dur || dur < 45) continue;
      out.push({ src: 'archive', id: d.identifier + '|' + f.name, title: String(d.title || f.name || '').slice(0, 90), artist: String(Array.isArray(d.creator) ? d.creator[0] : (d.creator || '')), dur: Math.round(dur), art: 'https://archive.org/services/img/' + d.identifier, plays: 0, url: 'https://archive.org/download/' + d.identifier + '/' + encodeURIComponent(f.name) });
    } catch (e) {}
  }
  return out;
};
const hhSearch = async (q) => {
  const j = await fetchJson('https://api-v2.hearthis.at/search/?t=' + encodeURIComponent(q) + '&count=8', 25000);
  return (Array.isArray(j) ? j : []).filter((t) => t && t.stream_url && parseFloat(t.duration || '0') > 45).map((t) => ({ src: 'hearthis', id: String(t.id), title: String(t.title || '').slice(0, 90), artist: String((t.user || {}).username || ''), dur: Math.round(parseFloat(t.duration || '0')), art: String(t.artwork_url || ''), plays: 0, url: t.stream_url }));
};
const mergeRank = (list, q) => { const seen = new Set(); const out = []; for (const t of list) { const k = trkKey(t); if (seen.has(k)) continue; seen.add(k); t.score = trkScore(t, q); out.push(t); } out.sort((a, b) => (b.score - a.score) || (b.plays || 0) - (a.plays || 0)); return out; };
const findTrack = async (q) => {
  const vars = qVars(q); const aud = [];
  for (const v of vars) { try { aud.push(...await audSearch(v)); } catch (e) {} if (aud.length >= 8) break; }
  const a = mergeRank(aud, q);
  if (a[0] && a[0].score >= 0.45) return { track: a[0], kind: 'full' };
  const it = [];
  for (const v of vars) { try { it.push(...await itSearch(v)); } catch (e) {} if (it.length >= 8) break; }
  const i = mergeRank(it, q);
  if (i[0] && i[0].score >= 0.4) return { track: i[0], kind: 'preview' };
  if (a[0]) return { track: a[0], kind: 'full' };
  if (i[0]) return { track: i[0], kind: 'preview' };
  return null;
};
const dlUrl = async (url, out, onPct) => {
  const r = await fetch(url, { redirect: 'follow', headers: { 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/124 Safari/537.36' }, signal: AbortSignal.timeout(600000) });
  if (!r.ok || !r.body) throw new Error('HTTP ' + r.status);
  const total = parseInt(r.headers.get('content-length') || '0', 10) || 0;
  const ws = fs.createWriteStream(out);
  let got = 0, last = 0, lastPct = -1;
  for await (const chunk of r.body) {
    const b = Buffer.from(chunk); got += b.length;
    if (!ws.write(b)) await new Promise((res) => ws.once('drain', res));
    const pct = total ? Math.min(99, Math.floor((got * 100) / total)) : 0;
    const now = Date.now();
    if (onPct && ((now - last > 900) || (pct - lastPct >= 10))) { last = now; lastPct = pct; try { await onPct(pct, got, total); } catch (e) {} }
  }
  await new Promise((res, rej) => ws.end((err) => (err ? rej(err) : res())));
  const size = fs.statSync(out).size;
  if (!size) throw new Error('ملف فاضي');
  return { size, total: total || size };
};


const THANKS_WORDS = ['شكرا','شكرًا','متشكر','تسلم','يسلمو','ثانكس','thank'];
const LAUGH_WORDS = ['هههه','😂','🤣','ضحك'];
// keep the last log lines in memory so the app can serve them over HTTP (no dashboard needed)
try {
  global.__ring = global.__ring || [];
  const _origLog = console.log.bind(console);
  console.log = (...a) => {
    try {
      const line = a.map((x) => (typeof x === 'string' ? x : (() => { try { return JSON.stringify(x); } catch (e) { return String(x); } })())).join(' ');
      global.__ring.push(new Date().toISOString().slice(11, 19) + ' ' + line);
      if (global.__ring.length > 1200) global.__ring.splice(0, global.__ring.length - 1200);
    } catch (e) {}
    _origLog(...a);
  };
} catch (e) {}
const AFTER_LIST = ['ارحم ميتين أم البوت 😂 قائمة أوامر أطول من رواية نجيب محفوظ','البوت تعب وهو بيكتب القائمة دي.. حد يقول له شكراً بقا 😂'];
const DATA = {
  jokes: [
    'واحد قعد يشرح للقطة إزاي تعمل حساب بنكي.. القطة عملت له بلوك',
    'صاحبي بيقول أنا مش غبي، أنا بفكر بالتقسيط. قلتله يعني بتدفع زيادة',
    'أول يوم في الجيم المدرب قالي ابدأ بالكارديو، قلتله أنا جاي أمشي على نفسي',
    'واحد بيقول لمراته أنا هغير حياتنا.. غيّر شبكة الواي فاي',
    'المدرس قاله إنت فين؟ قاله في السطر اللي فات',
    'واحد راح للدكتور قاله أنا بنسى، الدكتور قاله إمتى بدأ الموضوع؟ قاله إيه؟',
    'صاحبي بيقولي أنا بحب الشغل، قلتله وأنا بحبه من بعيد',
    'اللي بيصحى بدري بيبقى عنده وقت زيادة يزعق فيه لنفسه',
    'واحد بيقول لصاحبه أنا عندي خطة، صاحبه قاله اسمها نمشي ونشوف',
    'أمي بتقولي إنت مش زي أخوك، قلتلها الحمد لله',
    'الفلوس مش بتجيب السعادة، بس بتخليك تعيس وإنت مرتاح',
    'واحد بيقول لمراته إنتي فاهمة؟ قالتله أنا سامعة، الفهم حاجة تانية',
    'الصراحة راحة، عشان كده أنا بسكت',
    'واحد بيسأل صاحبه بتذاكر؟ قاله أنا بذاكر إني أذاكر',
    'قالك الواحد بيروح الجيم عشان صحته، وأنا بروح عشان الكشري اللي جنبه',
    'صاحبي قالي أنا بحب البساطة، قلتله طيب و١٧ تطبيق على تليفونك ليه',
    'واحد دخل مطعم قال عايز أكل مفيش فيه كلام، جابوله ساندوتش وعلبة صامتة',
    'أنا مخطط للفشل، بس الحقيقة كنت مخطط لنفس الحاجة من الأول',
    'واحد قال لأمه أنا جبت الدرجة النهائية، قالتله مين اللي حلّها لك',
    'في ناس بتقول أنا بحب الحقيقة، وتتعصب لما تقولهم التلاتة ونص مش تلاتة',
    'واحد ركن العربية في مكان ممنوع، رجع لاقى ورقة.. كتب عليها شكرًا',
    'صاحبي بيقول أنا بركز، وهو بيقرا الرسالة تلات مرات ويرد على حاجة تانية',
    'أخويا قالي هعمل دايت، عمل دايت على السكر بس',
    'واحد بيسأل صاحبه إنت رياضي؟ قاله أيوه، بتابع الماتشات',
    'اللي بيقولك هخلص الموضوع في خمس دقايق، بيقصد خمس دقايق من غير ما يبدأ',
    'واحد قعد يستنى الميكروباص ساعة، ركب وقال للسواق خدني أقرب مكان',
    'صاحبي بيقولي أنا بحب السفر، وبيسافر من الأوضة للمطبخ',
    'واحد بيقول لأصحابه أنا مش بزعل، وبعدها قعد ساكت تلات أيام',
    'الفرق بيني وبين اللي بيخطط، إني بخطط وبعدين أعمل حاجة تانية خالص',
    'واحد دخل امتحان كتب اسمه وبعدين قعد يستنى الإلهام',
    'صاحبي قالي أنا هفتح مشروع، فتح تطبيق وطلب أكل',
    'واحد بيقول لمراته أنا هساعدك، قام شال التليفون من على السرير',
    'أنا بحب الرياضة، بس من بعيد عشان مفيش لمس',
    'واحد قالي إنت بتفكر كتير، قلتله أه وأنا كمان بتعب من التفكير',
    'اللي بيقولك أنا مش محتاج حد، بيبقى محتاج حد يسمعه وهو بيقول كده',
    'واحد بيقول لصاحبه أنا بقيت منظم، رتب التطبيقات على التليفون وبس',
    'صاحبي بيسألني إنت ليه بتضحك لوحدك، قلتله لأني فاكر حاجة عملتها وأنا صغير',
    'واحد راح يقيس ضغطه، الدكتور قاله إنت متوتر، قاله أيوه من ساعة ما دخلت',
    'اللي بيقولك أنا هنام بدري، بيبقى بيقلب في التليفون لحد الفجر',
    'واحد قالي أنا بحب الهدوء، وقعد يتكلم ساعة عن نفسه'
  ],
  roasts: [
    '{name} لو الكسل كان شغلانة كان بقى مدير عام',
    '{name} بيفتح الشات يقرا وميردش، عامل زي مذيع النشرة',
    '{name} دماغه زي نت البيت.. شغالة بس بطيئة',
    '{name} بيسأل على الجو وهو قاعد في الأوضة',
    '{name} يا حمار لما أقولك تعالى بسرعة يعني بعد ساعة',
    '{name} عنده رأي في كل حاجة ومعلومات في ولا حاجة',
    '{name} لو اتكلم في موضوع بيخلصه بموضوع تاني خالص',
    '{name} بيصحى يقول أنا هنام بدري، وبيعيدها كل يوم',
    '{name} بيعمل حساب لكل حاجة إلا حساباته',
    '{name} قعد يشرح حاجة وهو نفسه مش فاهمها',
    '{name} بيقول أنا مش غبي، وده الكلام اللي بيقوله قبل أي غلطة',
    '{name} داخل يقرا الرسالة تلات مرات عشان يتأكد إنها هزار',
    '{name} يا عبيط بتفتح الباب بالعكس وبعدين تزعل إنه مش بيفتح',
    '{name} بقاله ساعة بيدور على التايم لاين على ورق',
    '{name} بيسألك إنت فين وهو قاعد جنبك',
    '{name} يا دبش لو الفهامة كانت بتتباع كنت اشتريتلك واحدة',
    '{name} بيتكلم في التليفون بصوت واطي عشان محدش يسمع، وهو لوحده',
    '{name} بيمسك التليفون يفتح واتساب وينسى هو جاي يعمل إيه',
    '{name} يا خروف لما حد يقولك فكرة حلوة بتقول أنا كنت هقولها',
    '{name} بيقول أنا مركز، وبعدين بيسأل إحنا كنا بنقول إيه',
    '{name} بيدخل الجروب يقرا كل حاجة ويمشي من غير ولا كلمة، عامل جاسوس',
    '{name} يا فاشل بتحاول تفتح الباب بالريموت',
    '{name} عنده طاقة سلبية بس مش عارف يستخدمها',
    '{name} بيقول أنا مش بكسف، وبعدها بيبصلنا عشان نقول حاجة',
    '{name} بيكتب رسالة طويلة وبعدين يمسحها ويقول خلاص',
    '{name} يا بهيم لما تنام متنساش تصحى',
    '{name} بيسألني الساعة كام وهو ماسك التليفون',
    '{name} لو الخيبة كان ليها شهادة كان معاه دكتوراه',
    '{name} بيقول أنا جاهز، وبعدها بيسأل نبدأ امتى',
    '{name} بيحفظ كلام الناس وينسى كلامه',
    '{name} يا مسخرة كل ما تقوله حاجة يقولك أصل أنا كنت فاكر',
    '{name} بيقفل الشات ويفتحه عشان يشوف حد رد ولا لأ، وهو اللي كان بيسأل',
    '{name} بيعمل جدول لكل حاجة ومش ماشي عليه',
    '{name} يا معفن بتحاول تقنعني إنك صاحي من بدري',
    '{name} بيقول أنا مش بغيب، وبعدها يقول النت كان فاصل',
    '{name} عنده إجابة لكل سؤال، ومفيش سؤال عنده إجابة صح',
    '{name} يا مفيش فايدة بتفتح الكيس عشان تشوف فيه إيه وبعدين تسأل هو فيه إيه',
    '{name} بيتفرج على الفيديو عشرين مرة عشان يفهم أول دقيقة',
    '{name} لما يقولك أنا جاي في السكة يعني لسه بيستحمى',
    '{name} بيقول أنا مش بزعل، وبيقعد ساكت ساعتين',
    '{name} بيعمل نفسه مش شايف الرسالة وهو فاتحها',
    '{name} يا كسلان لو الشغل كان في السرير كنت بقيت مليونير',
    '{name} بيسألني إيه رأيك، وبعدين يعمل عكسه',
    '{name} دماغه شغالة بالبطارية الموفرة، ساعة شغل وستة راحة',
    '{name} بيقول أنا هبدأ من بكرة، وده كلامه من الشهر اللي فات',
    '{name} بيتكلم عن نفسه كتير لدرجة إنه بيسأل نفسه رأيه',
    '{name} يا حمار لو الفهم بيتوزع بالطابور كنت رجعت تاني',
    '{name} بيدور على نضارته وهو لابسها',
    '{name} بيقول أنا مش نسيت، أنا كنت بفكر',
    '{name} عنده خبرة في كل حاجة من غير ما يعمل حاجة',
    '{name} يا خيبة بيسألني هو أنا فين وهو اللي جاي يقابلني',
    '{name} بيقول أنا مش بكسل، أنا بفكر في وضعية أحسن للشغل',
    '{name} بيفتح الفيديو يسمع أول كلمة ويقفل ويقول فهمت',
    '{name} يا مكركب عنده تلات شواحن ومفيش واحد شغال',
    '{name} بيتكلم في الجروب كأنه المدير، وهو آخر واحد فهم',
    '{name} بيقول أنا هبعتلك حالاً، وبعتها بعد يومين',
    '{name} لما يزنق في سؤال يقولك ما أنا قلتلك',
    '{name} يا بلاعة بياكل ويقول مش جعان',
    '{name} بيمسح الرسالة بعد ما بعتها عشان محدش يشوف غلطه، وإحنا شفناها',
    '{name} بيقول أنا مش برغي، وبعدين يسأل نفس السؤال تاني'
  ],
  nicknames: ['باشا', 'البيه', 'الأستاذ', 'كابتن', 'المعلم', 'البرنس', 'الوحش', 'الأسطورة', 'الزعيم', 'الكبير', 'العالمي', 'البطل', 'الجدع', 'الملك', 'الدبش', 'الحاجة'],
  riddles: [['شيء كلما زاد نقص منك؟','العمر'],['له أسنان ولا يعض؟','المشط'],['بيت بلا أبواب ولا نوافذ؟','بيت الشعر'],['يمشي بلا أرجل ويبكي بلا عيون؟','السحاب'],['كلما أخذت منه كبر؟','الحفرة'],['شيء موجود في وسط باريس؟','حرف الراء']],
  mathPz: [['5 ماكينات تصنع 5 قطع في 5 دقائق، فكم دقيقة لـ100 ماكينة تصنع 100 قطعة؟','5 دقائق'],['عمر الأب ضعف ابنه والمجموع 66، عمر الابن؟','22'],['ثلاثة أعداد متتالية مجموعها 60؟','19 و20 و21']],
  tf: [['جدار الصين يُرى من الفضاء بالعين المجردة','خطأ'],['الأخطبوط له ثلاثة قلوب','صح'],['الموز ينمو على الأشجار','خطأ']],
  proverbs: [['الصبر مفتاح ...','الفرج'],['من جد ...','وجد'],['الوقت كالسيف إن لم تقطعه ...','قطعك'],['يد واحدة لا ...','تصفق']],
  iq: [['أكمل: 2، 6، 12، 20، ...؟','30'],['أكمل: 1، 1، 2، 3، 5، 8، ...؟','13'],['أكمل: 3، 6، 12، 24، ...؟','48']],
  daily: ['اشرب 8 أكواب مياه اليوم 💧','ابعت رسالة شكر لشخص اليوم 💌','امشي 5000 خطوة اليوم 🚶','اقرأ 10 صفحات اليوم 📖'],
  words: ['قمر','بحر','جبل','نجم','ورد','كتاب','مدرسة','حاسوب','فضاء','محطة'],
  hist: ['أول جامعة في العالم: القرويين بالمغرب (859م).','مكتبة الإسكندرية القديمة ضمت أكثر من 400 ألف مخطوطة.','ابن بطوطة قطع أكثر من 120 ألف كم في رحلاته.'],
  persons: ['الخوارزمي: أبو الجبر ومؤسس الخوارزميات.','ابن الهيثم: أبو البصريات ومبدأ الكاميرا.','الزهراوي: أبو الجراحة الحديثة.'],
  inv: ['المصباح الكهربائي: إديسون (تطوير).','الطباعة: جوتنبرج.','الشبكة WWW: تيم بيرنرز لي.'],
  books: ['كليلة ودمنة - ابن المقفع.','مقدمة ابن خلدون.','القانون في الطب - ابن سينا.'],
  records: ['أسرع طائرة: SR-71 بسرعة 3500 كم/س.','أطول برج: خليفة 828م.','أعمق نقطة: خندق ماريانا 11 كم.'],
  wonders: ['أهرامات الجيزة - مصر','سور الصين','تاج محل - الهند','البتراء - الأردن'],
  langF: ['العربية فيها أكثر من 12 مليون كلمة.','في بابوا غينيا الجديدة أكثر من 800 لغة.','كلمة Safari أصلها من سفر.'],
  recipes: [['كشري مصري','عدس+أرز+مكرونة+صلصة+بصل محمر'],['كبسة','أرز بسمتي+لحم+بهارات+زبيب'],['ملوخية','ملوخية+شوربة+طشة ثوم']],
  foodTips: ['رشة سكر للصلصة الحمضية توازن الطعم.','سيب اللحم بحرارة الغرفة قبل الشوي.','الثوم يتحمر على نار هادية.'],
  desserts: [['كنافة','شعر كنافة+سمنة+قشطة+شربات'],['بسبوسة','سميد+سكر+زبادي+سمنة'],['أم علي','رقاق+لبن+سكر+مكسرات']],
  drinks: [['ليمون بالنعناع','ليمون+نعناع+سكر+ثلج'],['قهوة تركي','بن ناعم+مياه+سكر']],
  healthy: ['شوفان بالفواكة: إفطار مشبع.','سمك مشوي + خضار سوتيه.','عدس بالشوفان: بروتين كامل.'],
  chefSec: ['حمض في آخر الخطوة يرفع أي طبق.','مياه سلق المكرونة تدي قوام للصلصة.','البصل يتحمر على نار متوسطة أطول = حلاوة.'],
  dishes: [['المحشي','أرز+خلطة+ورق عنب/كرنب'],['الفول المدمس','فول+عدس بلدي+طماطم+ثوم'],['الشكشوكة','بيض+طماطم+فلفل+بصل']],
  workouts: ['3×15 ضغط + بلانك 45ث.','4×20 سكوات + مشي 10د.','3×12 عقلة أو صفوف + بطن 20.'],
  sportTips: ['الإحماء 10 دقائق يمنع 80% من الإصابات.','بروتين بعد التمرين بساعة.','نوم 8 ساعات = استشفاء كامل.'],
  foot: ['أول كأس عالم 1930: أوروجواي.','بيليه سجل أكثر من 1000 هدف.','أسرع هدف بالتاريخ بعد ثوانٍ من البداية.'],
  plans: ['مبتدئ: 3 أيام كامل الجسم + مشي.','متوسط: علوي/سفلي 4 أيام + كارديو.','متقدم: 5 أيام تقسيم + كارديو خفيف.'],
  cals: [['كشري متوسط','~650 سعر'],['شاورما لحم','~500 سعر'],['قطعة كنافة','~400 سعر'],['تفاحة','~95 سعر']],
  fitCh: ['تحدي: 50 ضغط متواصلين 💪','تحدي: بلانك دقيقتين ⏱️','تحدي: 100 سكوات اليوم 🦵'],
  clubs: ['ريال مدريد: الأكثر تتويجاً بالأبطال.','الأهلي: الأكثر تتويجاً بأفريقيا.','بوكا جونيورز: مصنع النجوم.'],
  terms: [['API','واجهة برمجة بين تطبيقين.'],['Bug','خطأ بالكود يسبب سلوك غلط.'],['Database','مخزن منظم للبيانات.'],['Frontend','الجزء اللي المستخدم يشوفه.']],
  ideas: ['بوت لإدارة مصاريف العائلة.','موقع اختصار روابط بعدّاد.','تطبيق تذكير بالأدوية.','أداة تحويل صوت المحاضرات لنص.'],
  devTips: ['سمِّ المتغيرات باسم يوضح الوظيفة.','اختبر على حالات فاشلة أولاً.','دوال صغيرة: كل دالة وظيفة.'],
  shortcuts: [['Ctrl+Shift+T','يرجع التبويب المقفول'],['Win+V','سجل الحافظة'],['Ctrl+Shift+Esc','مدير المهام'],['Alt+Tab','تنقل بين النوافذ']],
  codes: [['JS عكس نص',"function rev(s){return s.split('').reverse().join('')}"],['JS رقم عشوائي','Math.floor(Math.random()*(max-min+1))+min'],['JS حذف المكرر','[...new Set(arr)]']],
  langInfo: ['بايثون: الأسهل والأشهر بالذكاء الاصطناعي.','جافاسكريبت: لغة المتصفح الأولى.','سي: أساس أنظمة التشغيل.','جو: سرعة وتوازي بسيط.'],
  tools: ['Git: تحكم بنسخ الكود.','VS Code: محرر خفيف.','Postman: تجربة APIs.','Termux: لينكس على الأندرويد.']
};

function createBot(C) {
  const bW = ['كسمك','كس امك','كسامك','كس اختك','كسم','شرموط','شرموطة','عاهر','عاهرة','قحبة','قحب','خول','خولات','عرص','عرصة','لبوة','منيك','متناك','نيك','زب','زبك','زبه','كس','كسك','كسه','طيز','طيزك','طيزه','فرج','سكس','مومس','دعارة','زاني','زانية','والدتك','امك','ابوك','ابن الكلب','ابن الحرام','ولاد الحرام','ابن القحبة','معاق','متخلف عقليا'];
  const _bRe = new RegExp('(?<![\\u0621-\\u064A])(' + bW.map((w) => w.replace(/ /g, '\\s+')).join('|') + ')(?![\\u0621-\\u064A])');
  const _bNorm = (t) => String(t || '').replace(/[\u064B-\u065F\u0670\u0640]/g, '').replace(/[أإآٱ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/(.)\1{2,}/g, '$1$1');
  const _hardTest = (t) => { const a = _bNorm(t); return _bRe.test(a) || _bRe.test(String(t || '')); };
  const pW = new Set(); let DB = { u: {}, w: {}, g: {}, p: {} }, stop = !1, sT = null;
  const n = (j) => j ? j.split('@')[0].split(':')[0] : '';
  const iG = (j) => typeof j === 'string' && j.endsWith('@g.us');
  const nT = (t) => t ? t.replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/_/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase() : '';
  const socks = new Map(), pL = new Set(), gc = new Map(), cmds = new Map();
  if (!fs.existsSync(C.mediaD)) fs.mkdirSync(C.mediaD, { recursive: !0 });
  const seedCards = () => {
    try {
      let n = 0;
      for (const sub of ['cmd', 'sec']) {
        const abs = path.join(__dirname, 'assets', sub);
        const dst = path.join(C.mediaD, sub);
        if (!fs.existsSync(abs)) { console.log('[CARDS] missing assets/' + sub); continue; }
        if (!fs.existsSync(dst)) fs.mkdirSync(dst, { recursive: true });
        for (const f of fs.readdirSync(abs)) { try { fs.copyFileSync(path.join(abs, f), path.join(dst, f)); n++; } catch (e) {} }
      }
      console.log('[CARDS] seeded ' + n + ' images into ' + C.mediaD);
    } catch (e) { console.log('[CARDS] seed failed: ' + e.message); }
  };
  seedCards();
  const gM = (f) => { const p = path.join(C.mediaD, f); return fs.existsSync(p) ? p : null; };
  const secImg = (nm) => { try { const p = path.join(C.mediaD, 'sec', String(nm).replace(/\s+/g, '_') + '.jpg'); return fs.existsSync(p) ? p : null; } catch (e) { return null; } };
  const imgFor = (k) => gM('cust_' + k + '.jpg');
  const lDB = () => { try { if (!fs.existsSync(C.dataD)) fs.mkdirSync(C.dataD, { recursive: !0 }); if (fs.existsSync(C.dataF)) DB = JSON.parse(fs.readFileSync(C.dataF, 'utf8')); DB.u = DB.u || {}; DB.w = DB.w || {}; DB.g = DB.g || {}; DB.p = DB.p || {}; } catch (e) {} };
  const sDB = () => { if (sT) return; sT = setTimeout(() => { sT = null; try { if (!fs.existsSync(C.dataD)) fs.mkdirSync(C.dataD, { recursive: !0 }); fs.writeFile(C.dataF, JSON.stringify(DB), () => {}); } catch (e) {} }, 1000); };
  const LV = { U: 0, A: 1, D: 2, O: 3 };
  const isOwnerJid = (jid) => {
    const p = n(jid);
    if (!p) return false;
    if (OWNER_NUMBERS.includes(p) || (C.devs || []).includes(p)) return true;
    if (global.__selfJids && global.__selfJids.has(p)) return true;
    try { for (const so of socks.values()) if (so && so.user && so.user.id && n(so.user.id) === p) return true; } catch (e) {}
    try { for (const so of socks.values()) if (so && so.user && so.user.lid && n(so.user.lid) === p) return true; } catch (e) {}
    return false;
  };
  const isProtected = (jid, sock) => isOwnerJid(jid) || iB(jid, sock) || !!(global.__selfJids && global.__selfJids.has(n(jid)));
  // المكان الوحيد اللي بيطرد عضو - فيه حماية صارمة للمالك والبوت
  const kick = async (c, target) => {
    if (!c.isGroup || !target) return { ok: false, why: 'ctx' };
    if (isProtected(target, c.sock)) return { ok: false, why: 'protected' };
    let m = null;
    const ch = gc.get(c.from);
    if (ch && Date.now() - ch.a < 300000) m = ch.m; else m = await gMta(c.sock, c.from);
    if (!m || !iBA(m, c.sock)) return { ok: false, why: 'noadmin' };
    try { const res = await c.sock.groupParticipantsUpdate(c.from, [target], 'remove'); const er = ckR(res, 'الطرد'); if (er) return { ok: false, why: er }; return { ok: true }; }
    catch (e) { return { ok: false, why: e.message }; }
  };
  const iB = (j, s) => s && s.user && s.user.id && n(j) === n(s.user.id);
  const iBA = (m, s) => { if (!s || !s.user || !m || !m.participants) return false; const b = n(s.user.id), bL = s.user.lid ? n(s.user.lid) : ''; return m.participants.some((p) => { const a = n(p.id), l = p.lid ? n(p.lid) : '', q = p.phoneNumber ? n(p.phoneNumber) : ''; return (a === b || a === bL || l === b || l === bL || q === b || q === bL) && (p.admin === 'admin' || p.admin === 'superadmin'); }); };
  const iA = (m, j) => { if (!m || !m.participants) return false; const t = n(j); const p = m.participants.find((x) => n(x.id) === t || (x.lid && n(x.lid) === t) || (x.phoneNumber && n(x.phoneNumber) === t)); return p && (p.admin === 'admin' || p.admin === 'superadmin'); };
  const rTg = (m, j) => { if (!m || !m.participants || !j) return j; const t = n(j); const f = m.participants.find((p) => n(p.id) === t || (p.lid && n(p.lid) === t) || (p.phoneNumber && n(p.phoneNumber) === t)); return f ? f.id : j; };
  const gMta = async (s, j, f = !1) => { if (!f) { const c = gc.get(j); if (c && Date.now() - c.a < 300000) return c.m; } try { const m = await s.groupMetadata(j); gc.set(j, { m, a: Date.now() }); return m; } catch { return null; } };
  const gTJ = (c) => { const i = c.msg?.message?.extendedTextMessage?.contextInfo || c.msg?.message?.imageMessage?.contextInfo || c.msg?.message?.videoMessage?.contextInfo; if (i?.mentionedJid?.length > 0) return i.mentionedJid[0]; if (i?.participant) return i.participant; return null; };
  const getQuotedMedia = (msg) => { if (!msg || !msg.message) return null; const search = (o) => { if (!o || typeof o !== 'object') return null; for (const t of ['videoMessage','imageMessage','audioMessage','documentMessage','stickerMessage']) if (o[t]) return { type: t, media: o[t] }; if (o.quotedMessage) { const r = search(o.quotedMessage); if (r) return r; } for (const k in o) { if (typeof o[k] === 'object' && o[k] !== null) { const r = search(o[k]); if (r) return r; } } return null; }; return search(msg.message); };
  const dS = async (s, msg, f) => { const ex = getQuotedMedia(msg); if (!ex) return { ok: !1, error: '❌ لازم ترد على ميديا.' }; try { const st = await downloadContentFromMessage(ex.media, ex.type.replace('Message', '')); let b = Buffer.from([]); for await (const c of st) b = Buffer.concat([b, c]); if (!b.length) return { ok: !1, error: '❌ فشل التحميل.' }; fs.writeFileSync(path.join(C.mediaD, f), b); return { ok: !0 }; } catch (e2) { return { ok: !1, error: '❌ فشل: ' + e2.message }; } };

  const signature = '\n\n╭─❖【 🪐 】❖─╮\n  ✦ 𝐵𝑜𝑑𝑎 ✦\n  🪐 𝐶𝑜𝑠𝑚𝑜𝑠 🪐\n╰─❖【 🪐 】❖─╯';
  const ui = (t, b, ty = 'sys') => { if (ty === 'error') return '❌ ' + String(b); let icon = ty === 'admin' ? '🚨' : ty === 'success' ? '✅' : ty === 'error' ? '❌' : '🛰️'; let f = b.split('\n').map((l) => '*║* ' + icon + ' ' + l).join('\n'); return '*╔══════════════════════════════════════╗*\n*║   🌌 𝗩𝗔𝗟𝗢𝗥𝗔𝗡𝗧 𝗖𝗢𝗦𝗠𝗢𝗦 | 𝗢𝗥𝗕𝗜𝗧   ║*\n*╠══════════════════════════════════════╣*\n*║ 📡 [ ' + t + ' ]*\n*╟──────────────────────────────────────╢*\n' + f + '\n*╟──────────────────────────────────────╢*\n*║ ⚡ الطاقة : 100% [▰▰▰▰▰▰▰▰]*\n*╚══════════════════════════════════════╝*\n*░▒▓█ 𝙑𝘼𝙊𝙍𝘼𝙏 𝙊𝙎𝙈𝙊𝙎 █▓▒░*' + signature; };
  
  const reg = (nm, c, a) => { cmds.set(nT(nm), c); for (const x of a || []) cmds.set(nT(x), c); };
  const TX = (nm, rx, ti, txt) => reg(nm, { l: LV.U, rx, run: async (c) => rep(c, ui(ti, typeof txt === 'function' ? txt(c) : txt, 'sys')) });
  const PK = (nm, rx, ti, arr, fmt) => reg(nm, { l: LV.U, rx, run: async (c) => rep(c, ui(ti, fmt(pick(arr)), 'sys')) });

  const react = async (c, e) => { try { if (c.msg && c.msg.key) await c.sock.sendMessage(c.from, { react: { text: e, key: { remoteJid: c.from, fromMe: c.msg.key.fromMe, id: c.msg.key.id } } }); } catch (e2) {} };
  const IMG_SKIP = new Set(['بنج','اسبام','منشن','طرد','ترقية','قفل','فتح','مسح','اقبل','اقبلهم','ايقاف','ريستارت','بث','حماية','الغاء حماية','حماية شتايم','الغاء حماية شتايم','اوامر','غلاف','فيديو','صورة تست','فيد تست','اغنيه','قران','مجال','انمي','باركود','بوت','تست'].map((x) => nT(x)));
  const cmdImg = (name) => {
    const a = path.join(__dirname, 'assets', 'anime', name + '.jpg');
    if (fs.existsSync(a)) return a;
    const b = path.join(__dirname, 'assets', 'cmdimg', name + '.jpg');
    if (fs.existsSync(b)) return b;
    const p = path.join(C.mediaD, 'cmd', name + '.jpg');
    return fs.existsSync(p) ? p : null;
  };
  const sendRetry = sendRetryCore;
  const rep = async (ctx, txt) => {
    try { console.log('[REP] origin=' + (ctx.origin || ctx.from) + ' target=' + ctx.from + ' group=' + !!ctx.isGroup + ' cmd=' + (ctx.cmdName || '')); } catch (e) {}
    try {
      if (Date.now() < (global.__restrictUntil || 0) && ctx.origin && !ctx.isGroup && isForeignChat(ctx.origin, ctx.sock)) {
        const own = ownJid(ctx.sock) || (n(ctx.sock && ctx.sock.user && ctx.sock.user.id) + '@s.whatsapp.net');
        console.log('[RESTRICTED] redirect origin=' + ctx.origin + ' -> ' + own);
        try { await ctx.sock.sendMessage(own, { text: '⚠️ واتساب قافل الإرسال لجهات الاتصال مؤقتًا (كود 463) — الأمر جاي من شات +' + n(ctx.origin) + '، والرد هنا في شاتك.' }); } catch (e) {}
        return;
      }
    } catch (e) {}
    const m = ctx.isGroup ? [ctx.senderJid] : undefined;
    const opts = ctx.msg ? { quoted: ctx.msg } : {};
    const _prio = ctx.__prio || (ctx.cmdName && /اغنيه|قران|مجال|ستيكر|فيديو|صوت|عرض|تنصيب/.test(nT(ctx.cmdName)) ? 'hi' : 'lo');
    try {
      if (ctx.cmdName && !ctx.__img && !IMG_SKIP.has(ctx.cmdName)) {
        const ip = cmdImg(ctx.cmdName);
        if (ip) {
          ctx.__img = true;
          const body = String(txt);
          if (body.length <= 1000) return await sendRetry(ctx, { image: fs.readFileSync(ip), caption: body, mentions: m }, 'img:' + ctx.cmdName, _prio);
          const cut = body.lastIndexOf('\n', 1000) > 400 ? body.lastIndexOf('\n', 1000) : 1000;
          const first = body.slice(0, cut);
          const rest = body.slice(cut).replace(/^\n+/, '');
          await sendRetry(ctx, { image: fs.readFileSync(ip), caption: first, mentions: m }, 'img2:' + ctx.cmdName, _prio);
          await new Promise((r) => setTimeout(r, 400));
          return await sendRetry(ctx, { text: rest, mentions: m }, 'text:' + ctx.cmdName, _prio);
        }
      }
      return await sendRetry(ctx, { text: String(txt), mentions: m }, 'text:' + (ctx.cmdName || ''), _prio);
    } catch (e) { console.log('[REP] ' + e.message); }
  };
  const ckR = (res, act = 'العملية') => { if (!res || !Array.isArray(res)) return '❌ ' + act + ': لا رد.'; const bad = res.filter((r) => r.status !== '200'); if (!bad.length) return null; const s = bad.map((r) => r.status).join(','); if (s.includes('403') || s.includes('401')) return '❌ ' + act + ': البوت ليس أدمن!'; return '❌ ' + act + ': فشل.'; };

  reg('بوت', { l: LV.U, rx: '🤖', run: async (c) => { const txt = ui('بوت', 'أنا ' + C.name, 'sys'); const img = imgFor('بوت') || gM('bot_img.jpg'); if (img) await c.sock.sendMessage(c.from, { image: fs.readFileSync(img), caption: txt }, c.msg ? { quoted: c.msg } : {}); else await rep(c, txt); } });
  reg('غلاف', { l: LV.A, rx: '🖼️', run: async (c) => { const r = await dS(c.sock, c.msg, 'body.jpg'); await rep(c, r.ok ? ui('تم', 'تم حفظ الصورة', 'success') : ui('خطأ', r.error, 'error')); } });
  reg('فيديو', { l: LV.A, rx: '🎬', run: async (c) => { const r = await dS(c.sock, c.msg, 'video.mp4'); await rep(c, r.ok ? ui('تم', 'تم حفظ الفيديو', 'success') : ui('خطأ', r.error, 'error')); } });
  reg('صورة تست', { l: LV.A, rx: '📸', run: async (c) => { const r = await dS(c.sock, c.msg, 'test_img.jpg'); await rep(c, r.ok ? ui('تم', 'تم حفظ الصورة', 'success') : ui('خطأ', r.error, 'error')); } });
  reg('فيد تست', { l: LV.A, rx: '🎞️', run: async (c) => { const r = await dS(c.sock, c.msg, 'test_video.mp4'); await rep(c, r.ok ? ui('تم', 'تم حفظ الفيديو', 'success') : ui('خطأ', r.error, 'error')); } });
  
  reg('بنج', { l: LV.U, rx: '⚡', run: async (c) => { const s = Date.now(); const m = await c.sock.sendMessage(c.from, { text: '*جاري الحساب...*' }); await c.sock.sendMessage(c.from, { text: ui('البنج', (Date.now() - s) + 'ms', 'sys'), edit: m.key }).catch(() => {}); } });
  // @all mention removed at code level: no mass mentions
  reg('منشن', { l: LV.U, rx: '📢', run: async (c) => { console.log('[DISABLED] منشن blocked chat=' + String(c.from || '')); return; } });
  reg('مسح', { l: LV.O, rx: '☄️', run: async (c) => { const i = c.msg.message?.extendedTextMessage?.contextInfo; if (!i?.stanzaId) return rep(c, ui('خطأ', 'رد على الرسالة', 'admin')); await c.sock.sendMessage(c.from, { delete: { remoteJid: c.from, id: i.stanzaId, fromMe: !1, participant: i.participant } }); } });
  reg('ايقاف', { l: LV.O, rx: '🛑', run: async (c) => { await rep(c, '*هتوحشني يامعلمي*... 😔🖐'); setTimeout(() => process.exit(0), 3000); } });
  // .بلوك — owner only (his own number): reply, @mention, or a number. never his own number or the bot's jid.
  reg('بلوك', { l: LV.O, rx: '🚫', run: async (c) => {
    const OWN = '201147736503';
    const senderNum = n(c.senderJid);
    if (senderNum !== OWN) { console.log('[BLOCK] refused non-owner ' + String(c.senderJid || '')); return; }
    const rawArg = (c.args || []).join(' ').replace(/[^0-9]/g, '');
    let tgt = '';
    if (rawArg.length >= 8) tgt = rawArg + '@s.whatsapp.net';
    else { const _t = gTJ(c); if (_t) tgt = _t; }
    const tnum = n(tgt);
    if (!tnum) return rep(c, ui('خطأ', 'حدد الرقم أو اعمل ريبلاي على رسالة الشخص', 'error'));
    const selfNum = n((c.sock && c.sock.user && c.sock.user.id) || '');
    if (tnum === OWN || tnum === selfNum || OWNER_NUMBERS.indexOf(tnum) >= 0) return rep(c, ui('خطأ', 'مش هعمل بلوك لرقمك', 'error'));
    try {
      await c.sock.updateBlockStatus(tnum + '@s.whatsapp.net', 'block');
      console.log('[BLOCK] blocked +' + tnum + ' by owner chat=' + String(c.from || '') + ' group=' + !!c.isGroup);
      return rep(c, ui('تم', '🚫 تم البلوك لـ +' + tnum, 'success'));
    } catch (e) {
      console.log('[BLOCK] err +' + tnum + ' ' + String((e && e.message) || e).slice(0, 120));
      return rep(c, ui('خطأ', 'البلوك فشل: ' + String((e && e.message) || e).slice(0, 60), 'error'));
    }
  }});

  reg('ريستارت', { l: LV.O, rx: '🔄', run: async (c) => { await rep(c, '*جاري إعادة التشغيل...*'); setTimeout(() => { spawn(process.argv[0], [__filename], { detached: !0, stdio: 'inherit' }).unref(); process.exit(0); }, 2000); } });
  
  reg('طرد', { l: LV.O, rx: '👢', run: async (c) => { if (!c.isGroup) return; const tr = gTJ(c); if (!tr) return rep(c, ui('خطأ', 'اعمل منشن', 'error')); const m = await gMta(c.sock, c.from); const tg = rTg(m, tr) || tr; if (isProtected(tg, c.sock)) return; const r = await kick(c, tg); if (!r.ok) { if (r.why === 'noadmin') return rep(c, ui('خطأ', 'البوت ليس أدمن!', 'error')); return; } await rep(c, ui('تم الطرد', '@' + n(tg), 'success')); } });
  reg('ترقية', { l: LV.O, rx: '⬆️', run: async (c) => { if (!c.isGroup) return; const m = await gMta(c.sock, c.from, !0); if (!iBA(m, c.sock)) return rep(c, ui('خطأ', 'البوت ليس أدمن', 'admin')); const tr = gTJ(c); if (!tr) return rep(c, ui('خطأ', 'رد على رسالة أو اعمل منشن', 'admin')); const tg = rTg(m, tr); if (iB(tg, c.sock)) return rep(c, ui('خطأ', 'ممنوع', 'admin')); try { const res = await c.sock.groupParticipantsUpdate(c.from, [tg], 'promote'); const er = ckR(res, 'الترقية'); if (er) return rep(c, ui('خطأ', er, 'admin')); await rep(c, ui('تم الترقية', '@' + n(tr), 'success')); } catch (e) { await rep(c, ui('خطأ', e.message, 'admin')); } } });
  reg('قفل', { l: LV.O, rx: '🔒', run: async (c) => { if (!c.isGroup) return; const m = await gMta(c.sock, c.from, !0); if (!iBA(m, c.sock)) return rep(c, ui('خطأ', 'البوت ليس أدمن', 'admin')); try { await c.sock.groupSettingUpdate(c.from, 'announcement'); await rep(c, ui('تم القفل', 'تم الإغلاق 🚀', 'success')); } catch (e) { await rep(c, ui('خطأ', e.message, 'admin')); } } });
  reg('فتح', { l: LV.O, rx: '🔓', run: async (c) => { if (!c.isGroup) return; const m = await gMta(c.sock, c.from, !0); if (!iBA(m, c.sock)) return rep(c, ui('خطأ', 'البوت ليس أدمن', 'admin')); try { await c.sock.groupSettingUpdate(c.from, 'not_announcement'); await rep(c, ui('تم الفتح', 'تم الفتح 🛸', 'success')); } catch (e) { await rep(c, ui('خطأ', e.message, 'admin')); } } });
  reg('اقبل', { l: LV.O, rx: '📥', run: async (c) => { if (!c.isGroup) return; try { const p = await c.sock.groupRequestParticipantsList(c.from); if (!p || !p.length) return rep(c, ui('تنبيه', 'لا طلبات', 'sys')); const jids = p.slice(0, parseInt(c.args[0]) || 10).map((x) => x.jid); const res = await c.sock.groupRequestParticipantsUpdate(c.from, jids, 'approve'); if (ckR(res, 'القبول')) return rep(c, ui('خطأ', ckR(res, 'القبول'), 'admin')); await c.sock.sendMessage(c.from, { text: ui('ترحيب', 'تم قبول ' + jids.length + ' عضو ✨', 'success'), mentions: jids }); } catch (e) { await rep(c, ui('خطأ', e.message, 'admin')); } } });
  reg('اقبلهم', { l: LV.O, rx: '📬', run: async (c) => { if (!c.isGroup) return; try { const p = await c.sock.groupRequestParticipantsList(c.from); if (!p || !p.length) return rep(c, ui('تنبيه', 'لا طلبات', 'sys')); const jids = p.map((x) => x.jid); const res = await c.sock.groupRequestParticipantsUpdate(c.from, jids, 'approve'); if (ckR(res, 'القبول')) return rep(c, ui('خطأ', ckR(res, 'القبول'), 'admin')); await c.sock.sendMessage(c.from, { text: ui('ترحيب', 'تم قبول الجميع ✨', 'success'), mentions: jids }); } catch (e) { await rep(c, ui('خطأ', e.message, 'admin')); } } });
  
  reg('حماية', { l: LV.A, rx: '🛡️', run: async (c) => { if (!c.isGroup) return; if (!iA(await gMta(c.sock, c.from, !0), c.senderJid)) return rep(c, ui('خطأ', 'للأدمن', 'admin')); if (!DB.g[c.from]) DB.g[c.from] = {}; DB.g[c.from].linkProt = !0; sDB(); await rep(c, ui('تم', 'تم تفعيل حماية الروابط', 'success')); } });
  reg('الغاء حماية', { l: LV.A, rx: '🔁', run: async (c) => { if (!c.isGroup) return; if (!iA(await gMta(c.sock, c.from, !0), c.senderJid)) return rep(c, ui('خطأ', 'للأدمن', 'admin')); if (!DB.g[c.from]) DB.g[c.from] = {}; DB.g[c.from].linkProt = !1; sDB(); await rep(c, ui('تم', 'تم إيقاف حماية الروابط', 'success')); } });
  reg('حماية شتايم', { l: LV.A, rx: '🚫', run: async (c) => { if (!c.isGroup) return; if (!iA(await gMta(c.sock, c.from, !0), c.senderJid)) return rep(c, ui('خطأ', 'للأدمن', 'admin')); if (!DB.g[c.from]) DB.g[c.from] = {}; DB.g[c.from].profProt = !0; sDB(); await rep(c, ui('تم', 'تم تفعيل حماية الشتايم', 'success')); } });
  reg('الغاء حماية شتايم', { l: LV.A, rx: '🧯', run: async (c) => { if (!c.isGroup) return; if (!iA(await gMta(c.sock, c.from, !0), c.senderJid)) return rep(c, ui('خطأ', 'للأدمن', 'admin')); if (!DB.g[c.from]) DB.g[c.from] = {}; DB.g[c.from].profProt = !1; sDB(); await rep(c, ui('تم', 'تم إيقاف حماية الشتايم', 'success')); } });

  // أسماء قديمة شغالة زي ما هي (أسماء مستعارة)
  [['تحويل نص لصوت', 'صوت'], ['تفعيل حماية لينكات', 'حماية'], ['ايقاف حماية لينكات', 'الغاء حماية'], ['تفعيل حماية شتايم', 'حماية شتايم'], ['ايقاف حماية شتايم', 'الغاء حماية شتايم'], ['بث عام', 'بث'], ['صورة اوامر', 'غلاف'], ['فيد نوت', 'فيديو'], ['السرعة', 'سرعة'], ['صورة اوامر', 'غلاف'], ['تحذير', 'حالة']].forEach((pr) => { if (cmds.has(nT(pr[1]))) cmds.set(nT(pr[0]), cmds.get(nT(pr[1]))); });

  // ===== ✨ أوامر جديدة (كلها مجانية وبلا مفاتيح) =====
  const pick1 = (a) => a[Math.floor(Math.random() * a.length)];
  const Q = {
    quotes: ['اللي بيتعب في الصغر، بيرتاح في الكبر', 'مفيش حاجة اسمها متأخر، فيه بس بدأت', 'اللي بيخاف من التجربة، هيفضل مكانه', 'الصبر مفتاح الفرج، بس المفتاح محتاج تدور عليه', 'خليك زي النيل: هادي بس مفيش حاجة توقفه', 'اللي بيسامح بيرتاح أكتر من اللي بياخد حقه', 'الفلوس بتروح وبتيجي، الكرامة متتجبش', 'اللي بيسمع أكتر من اللي بيتكلم، بيتعلم أسرع', 'خد الخطوة الصغيرة، الباب بيفتح لوحده', 'مفيش نجاح من غير تعب، ومفيش تعب من غير نية'],
    wisdom: ['اللي بيزرع في الصيف، بيحصد في الشتا', 'لو عايز تعرف شخص، شوفه وقت الزنقة', 'الكلام سهل، اللي بيعمله هو اللي بيفرق', 'اللي بيمشي ببطء بيسيب أثر أطول', 'متحكمش على حد من يومه، كل واحد عنده حكاية', 'اللي بيتعلم من غلطه، مبيغلطش مرتين', 'القوة مش إنك متتعبش، القوة إنك تكمل', 'أهم قرار في حياتك هو اللي هتعمله دلوقتي'],
    doaa: ['اللهم اجعل لنا من كل هم فرجًا، ومن كل ضيق مخرجًا', 'اللهم ارزقني رزقًا حلالًا طيبًا، وبارك لي فيه', 'اللهم اشفِ كل مريض، وارحم كل ميت، وفرّج هم كل مهموم', 'اللهم اجعل القرآن ربيع قلبي ونور صدري', 'اللهم وفقني فيما تحب وترضى، واصرف عني ما لا يرضيك', 'ربنا آتنا في الدنيا حسنة وفي الآخرة حسنة وقنا عذاب النار', 'اللهم ارزقني حسن الخلق وحسن الخاتمة', 'اللهم أعني على ذكرك وشكرك وحسن عبادتك'],
    azkar: ['سبحان الله وبحمده، سبحان الله العظيم', 'لا إله إلا الله وحده لا شريك له، له الملك وله الحمد وهو على كل شيء قدير', 'أستغفر الله العظيم وأتوب إليه', 'اللهم صلِّ وسلم على نبينا محمد', 'حسبي الله ونعم الوكيل', 'لا حول ولا قوة إلا بالله', 'اللهم إني أسألك العافية في الدنيا والآخرة', 'سبحان الله، والحمد لله، ولا إله إلا الله، والله أكبر'],
    challenges: ['اكتب ٣ حاجات إنت ممتن لهم النهاردة', 'ابعت رسالة لحد بقالك فترة متكلمتوش', 'جرب تفضل ساكت ٥ دقايق من غير موبايل', 'اعمل حاجة صغيرة بتأجلها من أسبوع', 'قول لصاحبك حاجة حلوة فيه بصراحة', 'اقفل الموبايل نص ساعة واعمل رياضة', 'اكتب هدف واحد للشهر الجاي وخطة بخطوتين', 'اسامح حد في سرك وارتاح'],
    would: ['لو خيروك تسافر أي بلد دلوقتي، تروح فين؟', 'لو خيروك فلوس كتير ومفيش صحاب، ولا صحاب ومفيش فلوس؟', 'لو خيروك تعرف مستقبلك ولا تغيره؟', 'لو خيروك تشتغل اللي بتحبه بفلوس قليلة ولا اللي مش بتحبه بفلوس كتير؟', 'لو خيروك تفضل صغير ولا تكبر بسرعة؟', 'لو خيروك موبايل قديم ونت سريع، ولا موبايل جديد ومفيش نت؟'],
    facts: ['القلب البشري بينبض حوالي ١٠٠ ألف نبضة في اليوم', 'العسل مبيبوظش لو اتحفظ صح، وبيتلاقى عسل من آلاف السنين', 'النملة تقدر تشيل ٥٠ ضعف وزنها', 'الشمس محتاجة ٨ دقايق و٢٠ ثانية عشان نورها يوصلنا', 'المخ البشري فيه حوالي ٨٦ مليار خلية عصبية', 'الحوت الأزرق قلبه بحجم عربية صغيرة', 'أطول نهر في العالم هو النيل', 'القمر بيبعد عن الأرض حوالي ٣.٨ سم كل سنة'],
    stories: ['كان في ولد كل يوم بيعدي على محل عجوز بيبيع فاكهة، ويسأله: إيه أحلى فاكهة عندك؟ والعجوز يقول: اللي هتشتريه. فضحك الولد وقال: ليه؟ قال: لأن اللي بتتمناه بتبسط بيه. من يومها والولد بيسأل نفسه قبل كل حاجة: أنا بتمناها فعلاً؟', 'راجل كان بيشتكي إن شغله مبيخلصش. حكيم قاله: اكتب كل يوم ٣ حاجات خلصتها، مش ٣٠ حاجة ناقصة. بعد شهر الراجل قاله: أنا مش متغير الشغل، أنا متغير نظرتي.', 'عصفور كان بيبني عشه كل يوم، وكل ليلة الريح تهدّه. سألوه: مش تعبت؟ قال: أنا ببني، والريح بتخرب، وأنا اللي بختار أبني تاني.'],
    poems: ['يا ليل طُل وارتاح، وخلّي القلب يرتاح\nواللي بيحب بجد، بيصبر على الجراح', 'الحب مش كلام، الحب فعل واختيار\nواللي بيختارك كل يوم، ده اللي ليه قرار', 'قلبي زي النيل، بيجري ومش بيسأل\nواللي بيشرب منه، عمره ما هيتحول', 'بابا كان بيقولي: اصبر، والباب بيفتح\nوأنا كنت فاكر الصبر ساكت، طلع بيتكلم'],
    quiz: [
      { q: 'إيه أطول نهر في العالم؟', a: 'النيل', o: ['النيل', 'الأمازون', 'الفرات', 'الدانوب'] },
      { q: 'كام عدد أيام السنة الكبيسة؟', a: '366 يوم', o: ['365 يوم', '366 يوم', '364 يوم', '367 يوم'] },
      { q: 'مين مكتشف الجاذبية؟', a: 'إسحاق نيوتن', o: ['أينشتاين', 'نيوتن', 'جاليليو', 'أرخميدس'] },
      { q: 'إيه أكبر كوكب في المجموعة الشمسية؟', a: 'المشتري', o: ['زحل', 'المشتري', 'نبتون', 'الأرض'] },
      { q: 'عملة اليابان إيه؟', a: 'الين', o: ['اليوان', 'الين', 'الوون', 'الروبية'] },
      { q: 'كام عدد سور القرآن الكريم؟', a: '114 سورة', o: ['110 سورة', '114 سورة', '120 سورة', '100 سورة'] },
      { q: 'أول من صعد للفضاء؟', a: 'يوري جاجارين', o: ['نيل أرمسترونج', 'يوري جاجارين', 'جاجارين التاني', 'باز ألدرين'] },
      { q: 'إيه أطول سورة في القرآن؟', a: 'البقرة', o: ['البقرة', 'آل عمران', 'النساء', 'الكهف'] }
    ]
  };
  const deco = (txt) => {
    const styles = [
      (x) => '✦ ' + x + ' ✦',
      (x) => '✧･ﾟ ' + x + ' ﾟ･✧',
      (x) => '『 ' + x + ' 』',
      (x) => '╰☆☆ ' + x + ' ☆☆╮',
      (x) => '✿ ' + x + ' ✿'
    ];
    return pick1(styles)(txt);
  };

  reg('اقتباس', { l: LV.U, rx: '💬', run: async (c) => rep(c, ui('اقتباس', pick1(Q.quotes), 'sys')) }, ['قول']);
  reg('حكمة', { l: LV.U, rx: '🦉', run: async (c) => rep(c, ui('حكمة', pick1(Q.wisdom), 'sys')) });
  reg('دعاء', { l: LV.U, rx: '🤲', run: async (c) => rep(c, ui('دعاء', pick1(Q.doaa), 'sys')) });
  reg('اذكار', { l: LV.U, rx: '📿', run: async (c) => rep(c, ui('أذكار', pick1(Q.azkar), 'sys')) }, ['ذكر']);
  reg('تحدي', { l: LV.U, rx: '🔥', run: async (c) => rep(c, ui('تحدي اليوم', pick1(Q.challenges), 'sys')) });
  reg('لو خيروك', { l: LV.U, rx: '🤔', run: async (c) => rep(c, ui('لو خيروك', pick1(Q.would), 'sys')) }, ['خيروك']);
  reg('هل تعلم', { l: LV.U, rx: '💡', run: async (c) => rep(c, ui('هل تعلم', pick1(Q.facts), 'sys')) }, ['معلومة']);
  reg('قصة', { l: LV.U, rx: '📖', run: async (c) => rep(c, ui('قصة قصيرة', pick1(Q.stories), 'sys')) });
  reg('شعر', { l: LV.U, rx: '🖋️', run: async (c) => rep(c, ui('شعر', pick1(Q.poems), 'sys')) });

  reg('كويز', { l: LV.U, rx: '❓', run: async (c) => {
    const q = pick1(Q.quiz);
    global.__quiz = global.__quiz || new Map();
    global.__quiz.set(c.from, q);
    const body = q.q + '\n\n' + q.o.map((x, i) => (i + 1) + '️⃣ ' + x).join('\n') + '\n\n✍️ ابعت الإجابة وأنا أقولك صح ولا غلط';
    await rep(c, ui('كويز', body, 'sys'));
  }}, ['سؤال']);

  reg('انمي', { l: LV.U, rx: '🌸', run: async (c) => {
    try {
      const cats = ['neko', 'waifu', 'husbando', 'kitsune'];
      const _r = await fetch('https://nekos.best/api/v2/' + pick1(cats), { headers: { 'User-Agent': 'BodaCosmosBot/1.0 (WhatsApp bot)' }, signal: AbortSignal.timeout(15000) });
      const j = await _r.json();
      const u = j && j.results && j.results[0] && j.results[0].url;
      if (!u) throw new Error('لا صورة');
      const r = await fetch(u, { signal: AbortSignal.timeout(20000), headers: { 'User-Agent': 'BodaCosmosBot/1.0 (WhatsApp bot)' } });
      if (!r.ok) throw new Error('تحميل');
      await c.sock.sendMessage(c.from, { image: Buffer.from(await r.arrayBuffer()), caption: ui('انمي', '🌸 صورة انمي عشوائية', 'sys') }, c.msg ? { quoted: c.msg } : {});
    } catch (e) { await rep(c, ui('خطأ', 'مش قادر أجيب صورة دلوقتي', 'error')); }
  }});

  reg('باركود', { l: LV.U, rx: '🔳', run: async (c) => {
    const t = c.args.join(' ').trim();
    if (!t) return rep(c, ui('خطأ', 'اكتب: .باركود <النص>', 'error'));
    try {
      const u = 'https://api.qrserver.com/v1/create-qr-code/?size=600x600&data=' + encodeURIComponent(t);
      const r = await fetch(u, { signal: AbortSignal.timeout(15000) });
      if (!r.ok) throw new Error('فشل');
      await c.sock.sendMessage(c.from, { image: Buffer.from(await r.arrayBuffer()), caption: ui('باركود', t, 'sys') }, c.msg ? { quoted: c.msg } : {});
    } catch (e) { await rep(c, ui('خطأ', 'مش قادر أعمل الباركود', 'error')); }
  }}, ['qr']);

  reg('ترجم', { l: LV.U, rx: '🌐', run: async (c) => {
    const t = c.args.join(' ').trim();
    if (!t) return rep(c, ui('خطأ', 'اكتب: .ترجم <النص>', 'error'));
    try {
      const u = 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=ar&dt=t&q=' + encodeURIComponent(t);
      const r = await fetch(u, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(15000) });
      const j = await r.json();
      const out = (j[0] || []).map((x) => x[0]).filter(Boolean).join(' ').trim();
      if (!out) throw new Error('فاضي');
      await rep(c, ui('ترجمة', out, 'success'));
    } catch (e) { await rep(c, ui('خطأ', 'مش قادر أترجم دلوقتي', 'error')); }
  }}, ['ترجمة']);

  reg('اختصر', { l: LV.U, rx: '✂️', run: async (c) => {
    const t = c.args.join(' ').trim();
    if (!t) return rep(c, ui('خطأ', 'اكتب: .اختصر <النص>', 'error'));
    try {
      const _sm = await aiText('اختصر النص ده في نقاط قصيرة بالعربي من غير مقدمات: ' + t);
      await rep(c, _sm ? ui('تلخيص', _sm.substring(0, 3000), 'sys') : ui('خطأ', AI_BUSY, 'error'));
    } catch (e) { await rep(c, ui('خطأ', 'فشل التلخيص', 'error')); }
  }}, ['تلخيص']);

  const DECOS = [
    (x) => '✦ ' + x + ' ✦',
    (x) => '✧･ﾟ ' + x + ' ﾟ･✧',
    (x) => '『 ' + x + ' 』',
    (x) => '╰☆☆ ' + x + ' ☆☆╮',
    (x) => '✿ ' + x + ' ✿',
    (x) => '﴾ ' + x + ' ﴿',
    (x) => '彡 ' + x + ' 彡',
    (x) => '٭• ' + x + ' •٭',
    (x) => '「 ' + x + ' 」',
    (x) => '⚡ ' + x + ' ⚡'
  ];
  reg('زخرفة', { l: LV.U, rx: '✨', run: async (c) => {
    const t = c.args.join(' ').trim().slice(0, 40);
    if (!t) {
      const demo = 'كوزموس';
      const body = DECOS.map((f, i) => (i + 1) + '. ' + f(demo)).join('\n');
      return rep(c, ui('زخرفة', body + '\n\n✍️ اكتب: .زخرفة اسمك\nوأنا أزخرف لك النص بكل الأشكال دي', 'sys'));
    }
    const all = DECOS.map((f, i) => (i + 1) + '. ' + f(t)).join('\n');
    const rev = t.split('').reverse().join('');
    await rep(c, ui('زخرفة', all + '\n\n🔁 ' + DECOS[0](rev) + '\n🔁 ' + DECOS[5](rev), 'sys'));
  }}, ['زخرف']);

  reg('عمرك', { l: LV.U, rx: '🎂', run: async (c) => {
    const raw = c.args.join(' ').trim();
    if (!raw) return rep(c, ui('خطأ', 'اكتب: .عمرك 2006-02-06', 'error'));
    const m = raw.match(/(\d{4})[-\/.](\d{1,2})[-\/.](\d{1,2})/);
    if (!m) return rep(c, ui('خطأ', 'الصيغة: .عمرك 2006-02-06', 'error'));
    const d = new Date(+m[1], +m[2] - 1, +m[3]);
    if (isNaN(d.getTime())) return rep(c, ui('خطأ', 'تاريخ غلط', 'error'));
    const now = new Date();
    let y = now.getFullYear() - d.getFullYear();
    const before = now.getMonth() < d.getMonth() || (now.getMonth() === d.getMonth() && now.getDate() < d.getDate());
    if (before) y--;
    const days = Math.floor((now - d) / 86400000);
    const months = y * 12 + (now.getMonth() - d.getMonth() + (now.getDate() < d.getDate() ? -1 : 0));
    await rep(c, ui('العمر', '🎂 العمر: ' + y + ' سنة\n📅 بالأشهر: ' + months + ' شهر\n🗓️ بالأيام: ' + days + ' يوم', 'success'));
  }});

  reg('نسبة الحب', { l: LV.U, rx: '💘', run: async (c) => {
    const t = c.args.join(' ').trim();
    if (!t) return rep(c, ui('خطأ', 'اكتب: .نسبة الحب اسم واسم', 'error'));
    const parts = t.split(/\s+و|\s+و\s|,|\//).map((x) => x.trim()).filter(Boolean);
    const a = parts[0] || t, b = parts[1] || '';
    let h = 0; const s = (nrmT(a) + nrmT(b)) || t;
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 101;
    const pct = Math.max(5, Math.min(99, h));
    const heart = pct > 75 ? '💞' : pct > 45 ? '💗' : '💔';
    await rep(c, ui('نسبة الحب', a + (b ? ' ❤ ' + b : '') + '\n' + heart + ' النسبة: ' + pct + '%\n' + bar10(pct), 'sys'));
  }});

  reg('طقس', { l: LV.U, rx: '🌤️', run: async (c) => {
    const city = c.args.join(' ').trim() || 'Cairo';
    try {
      const g = await fetchJson('https://geocoding-api.open-meteo.com/v1/search?name=' + encodeURIComponent(city) + '&count=1&language=ar', 15000);
      const hit = (g.results || [])[0];
      if (!hit) return rep(c, ui('خطأ', 'مش لاقي المدينة دي', 'error'));
      const w = await fetchJson('https://api.open-meteo.com/v1/forecast?latitude=' + hit.latitude + '&longitude=' + hit.longitude + '&current=temperature_2m,relative_humidity_2m,wind_speed_10m,weather_code&timezone=auto', 15000);
      const cu = w.current || {};
      await rep(c, ui('الطقس', '📍 ' + (hit.name || city) + '\n🌡️ الحرارة: ' + cu.temperature_2m + '°\n💧 الرطوبة: ' + cu.relative_humidity_2m + '%\n💨 الرياح: ' + cu.wind_speed_10m + ' كم/س', 'sys'));
    } catch (e) { await rep(c, ui('خطأ', 'مش قادر أجيب الطقس', 'error')); }
  }});

  reg('مواقيت', { l: LV.U, rx: '🕌', run: async (c) => {
    const city = c.args.join(' ').trim() || 'Cairo';
    try {
      const j = await fetchJson('https://api.aladhan.com/v1/timingsByCity?city=' + encodeURIComponent(city) + '&country=Egypt&method=5', 15000);
      const t = j.data && j.data.timings;
      if (!t) throw new Error('لا بيانات');
      await rep(c, ui('مواقيت الصلاة', '📍 ' + city + '\n🌅 الفجر: ' + t.Fajr + '\n🌄 الشروق: ' + t.Sunrise + '\n☀️ الظهر: ' + t.Dhuhr + '\n🌇 العصر: ' + t.Asr + '\n🌆 المغرب: ' + t.Maghrib + '\n🌙 العشاء: ' + t.Isha, 'sys'));
    } catch (e) { await rep(c, ui('خطأ', 'مش قادر أجيب المواقيت', 'error')); }
  }}, ['صلاة']);

  reg('اسعار', { l: LV.U, rx: '💵', run: async (c) => {
    try {
      const j = await fetchJson('https://open.er-api.com/v6/latest/USD', 20000);
      const r = j.rates || {};
      const egp = r.EGP || 0;
      const line = (n, v) => n + ': ' + (v ? (egp / v).toFixed(2) : '?') + ' ج';
      await rep(c, ui('أسعار العملات', '💵 الدولار: ' + egp.toFixed(2) + ' ج\n' + line('اليورو', r.EUR) + '\n' + line('الجنيه الإسترليني', r.GBP) + '\n' + line('الريال السعودي', r.SAR) + '\n' + line('الدرهم الإماراتي', r.AED) + '\n' + line('الدينار الكويتي', r.KWD), 'sys'));
    } catch (e) { await rep(c, ui('خطأ', 'مش قادر أجيب الأسعار', 'error')); }
  }}, ['سعر']);

  // ===== 🧰 الحزمة الجديدة =====
  const _qTxt = (c) => {
    try {
      const m = (c.msg && c.msg.message) || {};
      const ci = (m.extendedTextMessage && m.extendedTextMessage.contextInfo) || (m.imageMessage && m.imageMessage.contextInfo) || (m.videoMessage && m.videoMessage.contextInfo) || {};
      const q = ci.quotedMessage || {};
      const nm = normalizeMessageContent(q) || q;
      return nm.conversation || (nm.extendedTextMessage && nm.extendedTextMessage.text) || (nm.imageMessage && nm.imageMessage.caption) || (nm.videoMessage && nm.videoMessage.caption) || '';
    } catch (e) { return ''; }
  };
  const _listOf = (k) => { DB.l = DB.l || {}; DB.l[k] = DB.l[k] || []; return DB.l[k]; };

  TX('مطور', '👨‍💻', 'المطور', '👑 𝐵𝑜𝑑𝑎\n🛰️ 𝗩𝗔𝗟𝗢𝗥𝗔𝗡𝗧 𝗖𝗢𝗦𝗠𝗢𝗦\n⚡ المحطة شغالة 24/7');
  TX('سورس', '📦', 'السورس', '📦 github.com/bwndy27538-afk/cosmos-bot\n🔒 الكود ملك المالك');

  reg('سرعة', { l: LV.U, rx: '⚡', run: async (c) => {
    const t0 = Date.now();
    try { await fetch('https://clients3.google.com/generate_204', { signal: AbortSignal.timeout(6000) }); } catch (e) {}
    const net = Date.now() - t0, up = Math.floor(process.uptime());
    return rep(c, ui('سرعة', '⚡ الشبكة: ' + net + 'ms\n⏱️ التشغيل: ' + Math.floor(up / 3600) + 'س ' + Math.floor((up % 3600) / 60) + 'د\n🛰️ الجلسات المتصلة: ' + global.__activeBots.size, 'sys'));
  }});

  PK('ضحك', '😂', 'نكتة', DATA.jokes, (x) => x);
  PK('مثل', '🗣️', 'مثل', ['اللي يستنى الفرصة بيفضل يستنى', 'القرد في عين أمه غزال', 'اللي بيته من إزاز مبيحدفش الناس بالطوب', 'الصبر مفتاح الفرج', 'اللي اتدلع في الصغر اتشتم في الكبر', 'يد واحدة متسقفش', 'كل تأخيرة فيها خيرة'], (x) => x);
  PK('حظ', '🎲', 'حظك', ['حظك النهاردة حلو، جرب حاجة جديدة', 'يومك محتاج هدوء، متاخدش قرارات مستعجلة', 'فيها فرصة كويسة جاية قريب، خليك جاهز', 'اتعب شوية النهاردة، هتكسب بكرة', 'خفف الشيلان شوية، الراحة جزء من الشغل'], (x) => x);
  PK('ايموجي', '😎', 'ايموجي', ['🔥🚀🌌✨', '😎👑💫', '🦅⚡️🛰️', '🎯💥🧠', '🌙⭐️🕊️', '🍷🔥😂'], (x) => x);

  reg('حاسبة', { l: LV.U, rx: '🧮', run: async (c) => {
    const raw = c.args.join(' ').trim();
    if (!raw) return rep(c, '❌ اكتب: .حاسبة 2+3*4');
    const t = raw.replace(/[^0-9+\-*/().%\s]/g, '').replace(/\^/g, '**');
    if (!t.trim()) return rep(c, '❌ مفيش أرقام في المسألة');
    try { const v = Function('"use strict";return (' + t + ')')(); if (typeof v !== 'number' || !isFinite(v)) throw new Error('x'); return rep(c, '🧮 ' + raw + ' = ' + Math.round(v * 1e6) / 1e6); }
    catch (e) { return rep(c, '❌ المسألة غلط، جرب زي: .حاسبة 2+3*4'); }
  }}, ['احسب']);
  reg('ويكي', { l: LV.U, rx: '📚', run: async (c) => {
    const q = c.args.join(' ').trim();
    if (!q) return rep(c, '❌ اكتب: .ويكي موضوع');
    try {
      const r = await fetch('https://ar.wikipedia.org/api/rest_v1/page/summary/' + encodeURIComponent(q), { headers: { 'user-agent': 'cosmos-bot/1.0' }, signal: AbortSignal.timeout(12000) });
      if (!r.ok) throw new Error('nf');
      const j = await r.json();
      const ex = String(j.extract || '').trim();
      if (!ex) throw new Error('empty');
      return rep(c, '📚 *' + (j.title || q) + '*\n\n' + ex.slice(0, 800));
    } catch (e) { return rep(c, '❌ مفيش نتيجة للموضوع ده، جرب كلمة تانية'); }
  }}, ['بحث']);

  reg('يوتيوب', { l: LV.U, rx: '🎥', run: async (c) => {
    const q = c.args.join(' ').trim();
    if (!q) return rep(c, '❌ اكتب: .يوتيوب اسم الفيديو');
    try { const v = await robustYtSearch(q); if (!v || !v.url) throw new Error('nf'); return rep(c, '🎥 ' + (v.title || q) + '\n🔗 ' + v.url); }
    catch (e) { return rep(c, '❌ مفيش نتيجة، جرب كلمة تانية'); }
  }});

  reg('اخبار', { l: LV.U, rx: '📰', run: async (c) => {
    try {
      const r = await fetch('https://feeds.bbci.co.uk/arabic/rss.xml', { signal: AbortSignal.timeout(12000) });
      const x = await r.text();
      const items = [...x.matchAll(/<item>[\s\S]*?<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/g)].slice(0, 5).map((m) => String(m[1]).trim()).filter(Boolean);
      if (!items.length) throw new Error('none');
      return rep(c, '📰 *آخر الأخبار*\n\n' + items.map((t, i) => (i + 1) + '. ' + t).join('\n'));
    } catch (e) { return rep(c, '❌ مش قادر أجيب الأخبار دلوقتي، جرب بعد شوية'); }
  }});

  reg('لعبة', { l: LV.U, rx: '🎮', run: async (c) => {
    global.__guess = global.__guess || new Map();
    global.__guess.set(c.senderJid, { n: Math.floor(Math.random() * 100) + 1, t: 6 });
    return rep(c, ui('لعبة', '🎮 خمّن رقم من 1 لـ 100\nعندك 6 محاولات، اكتب الرقم لوحده', 'sys'));
  }});

  reg('حجرة', { l: LV.U, rx: '✊', run: async (c) => {
    const opts = { 'حجرة': '✊', 'ورقة': '✋', 'مقص': '✌️' };
    const keys = Object.keys(opts);
    const pickMine = c.args.join(' ').trim();
    const mine = keys.find((k) => nT(k) === nT(pickMine));
    if (!mine) return rep(c, ui('حجرة ورقة مقص', '✊✋✌️ اختار واحد:\n.حجرة حجرة\n.حجرة ورقة\n.حجرة مقص', 'sys'));
    const theirs = keys[Math.floor(Math.random() * 3)];
    const win = (a, b) => (a === 'حجرة' && b === 'مقص') || (a === 'مقص' && b === 'ورقة') || (a === 'ورقة' && b === 'حجرة');
    const res = mine === theirs ? 'd' : (win(mine, theirs) ? 'w' : 'l');
    if (!DB.u[c.senderJid]) DB.u[c.senderJid] = {};
    const sc = DB.u[c.senderJid].rps || { w: 0, l: 0, d: 0 };
    sc[res] = (sc[res] || 0) + 1; DB.u[c.senderJid].rps = sc; sDB();
    const head = res === 'w' ? '🎉 كسبت!' : res === 'l' ? '😅 خسرت' : '🤝 تعادل';
    console.log('[GAME] rps sJ=' + n(c.senderJid) + ' mine=' + mine + ' bot=' + theirs + ' res=' + res);
    await rep(c, ui('حجرة ورقة مقص', head + '\n*║* إنت: ' + opts[mine] + ' ' + mine + '\n*║* أنا: ' + opts[theirs] + ' ' + theirs + '\n\n📊 فوز ' + sc.w + ' | خسارة ' + sc.l + ' | تعادل ' + sc.d, res === 'w' ? 'success' : 'sys'));
  }}, ['rps']);

  reg('نرد', { l: LV.U, rx: '🎲', run: async (c) => {
    const faces = ['⚀', '⚁', '⚂', '⚃', '⚄', '⚅'];
    const cnt = Math.max(1, Math.min(4, parseInt(c.args[0], 10) || 1));
    const rolls = Array.from({ length: cnt }, () => Math.floor(Math.random() * 6) + 1);
    const sum = rolls.reduce((a, b) => a + b, 0);
    const body = rolls.map((r) => faces[r - 1] + ' ' + r).join('   ') + (cnt > 1 ? '\n➕ المجموع: ' + sum : '');
    console.log('[GAME] dice n=' + cnt + ' rolls=' + rolls.join(','));
    await rep(c, ui('نرد', body, 'sys'));
  }}, ['زهر']);

  // ===== ألعاب جماعية تفاعلية =====
  const _mentionJids = (c) => {
    try {
      const m = (c.msg && c.msg.message) || {};
      const ci = (m.extendedTextMessage && m.extendedTextMessage.contextInfo) || (m.imageMessage && m.imageMessage.contextInfo) || (m.videoMessage && m.videoMessage.contextInfo) || {};
      return (ci.mentionedJid || []).filter(Boolean).slice(0, 4);
    } catch (e) { return []; }
  };
  const _members = async (s, f) => { try { const meta = await gMta(s, f); const me = new Set([n((s.user && s.user.id) || ''), n((s.user && s.user.lid) || '')]); return ((meta && meta.participants) || []).map((x) => x.id).filter((j) => j && !me.has(n(j))); } catch (e) { return []; } };

  reg('معركة', { l: LV.U, rx: '⚔️', run: async (c) => {
    if (!c.isGroup) return rep(c, ui('معركة', 'دي لعبة جروبات — اعمل منشن لاتنين هنا', 'sys'));
    const men = _mentionJids(c);
    const a = men[0] || c.senderJid;
    const b = men[1] || (men[0] ? c.senderJid : '');
    if (!a || !b || n(a) === n(b)) return rep(c, ui('معركة', 'اعمل منشن لاتنين مختلفين:\n.معركة @واحد @تاني', 'sys'));
    let ha = 100, hb = 100, rounds = 0;
    const lines = [];
    while (ha > 0 && hb > 0 && rounds < 10) {
      rounds++;
      const da = 9 + Math.floor(Math.random() * 17);
      const db = 9 + Math.floor(Math.random() * 17);
      ha -= db; hb -= da;
      lines.push('ج' + rounds + ': @' + n(a) + ' ⚔️' + da + ' | @' + n(b) + ' ⚔️' + db);
      if (ha <= 0 || hb <= 0) break;
    }
    const win = ha >= hb ? a : b;
    const lose = win === a ? b : a;
    const head = '🏆 الكسبان: @' + n(win);
    const tail = 'الخسران @' + n(lose) + ' خد ' + Math.abs(win === a ? hb : ha) + ' ضرر زيادة';
    console.log('[GAME] battle a=' + n(a) + ' b=' + n(b) + ' rounds=' + rounds + ' win=' + (win ? n(win) : 'draw'));
    await rep(c, ui('معركة', head + '\n' + lines.slice(-3).join('\n') + '\n' + tail, 'success'));
  }}, ['قتال']);

  reg('قرعة', { l: LV.U, rx: '🎯', run: async (c) => {
    if (!c.isGroup) return rep(c, ui('قرعة', 'القرعة للجروبات — اكتبها في جروب', 'sys'));
    const mem = await _members(c.sock, c.from);
    if (mem.length < 2) return rep(c, ui('قرعة', 'مش لاقي أعضاء كفاية في الجروب', 'error'));
    const k = Math.max(1, Math.min(5, parseInt(c.args[0], 10) || 1));
    const pool = mem.slice();
    const out = [];
    for (let i = 0; i < k && pool.length; i++) out.push(pool.splice(Math.floor(Math.random() * pool.length), 1)[0]);
    const mns = out.map((j) => j);
    const body = out.map((j, i) => (i + 1) + '. @' + n(j)).join('\n');
    console.log('[GAME] draw chat=' + c.from + ' n=' + k + ' of=' + mem.length + ' picked=' + out.map(n).join(','));
    try { await c.sock.sendMessage(c.from, { text: ui('قرعة', '🎯 القرعة اختارت:\n' + body, 'success'), mentions: mns }, c.msg ? { quoted: c.msg } : {}); }
    catch (e) { await rep(c, ui('قرعة', body, 'sys')); }
  }}, ['مين']);

  reg('اسرع', { l: LV.U, rx: '⚡', run: async (c) => {
    global.__fast = global.__fast || new Map();
    const code = String(Math.floor(1000 + Math.random() * 9000));
    global.__fast.set(c.from, { code: code, at: Date.now() });
    const cc = c;
    setTimeout(() => {
      try {
        const st = global.__fast.get(cc.from);
        if (st && st.code === code) {
          global.__fast.delete(cc.from);
          console.log('[GAME] fast timeout chat=' + cc.from + ' code=' + code);
          rep({ sock: cc.sock, from: cc.from, msg: null, senderJid: cc.senderJid, isGroup: cc.isGroup, args: [], cmdName: 'اسرع' }, ui('اسرع', '⏱️ محدش كتب الكود في الوقت — الكود كان ' + code, 'sys')).catch(() => {});
        }
      } catch (e) {}
    }, 60000);
    console.log('[GAME] fast start chat=' + c.from + ' code=' + code);
    await rep(c, ui('اسرع', '⚡ أول واحد يكتب الكود ده يكسب\n*' + code + '*\nعندكم 60 ثانية — اكتبوه لوحده', 'sys'));
  }}, ['سرعة']);

  const GWORD = [
    { w: 'قمر', h: 'بيطلع بالليل' }, { w: 'شمس', h: 'بتنور النهار' }, { w: 'نيل', h: 'أطول نهر في مصر' },
    { w: 'هرم', h: 'من عجايب الدنيا' }, { w: 'قهوة', h: 'مشروب الصبح' }, { w: 'شاي', h: 'مشروب بالنعناع' },
    { w: 'كتاب', h: 'بتقرا فيه' }, { w: 'مدرسة', h: 'بتروحها الصبح' }, { w: 'كورة', h: 'لعبة القدم' },
    { w: 'بحر', h: 'مياه وملح' }, { w: 'صحرا', h: 'رمال وكثبان' }, { w: 'مفتاح', h: 'بتفتح بيه الباب' },
    { w: 'تليفون', h: 'في إيدك دلوقتي' }, { w: 'ساعة', h: 'بتقول الوقت' }, { w: 'عيش', h: 'أكل كل يوم' },
    { w: 'ليمون', h: 'حامي وأصفر' }, { w: 'تفاح', h: 'فاكهة حمرا' }, { w: 'موز', h: 'فاكهة صفرا' },
    { w: 'قطر', h: 'بيمشي على قضبان' }, { w: 'طيارة', h: 'بتطير في السما' }, { w: 'مستشفى', h: 'بتعالج فيه' },
    { w: 'صيدلية', h: 'بتشتري منها دوا' }, { w: 'شباك', h: 'بتشوف منه بره' }, { w: 'كرسي', h: 'بتقعد عليه' },
    { w: 'سجادة', h: 'بتفرشها في الأرض' }, { w: 'مفتاح', h: 'معدن صغير مهم' }, { w: 'نجمة', h: 'بتلمع في السما' },
    { w: 'شتا', h: 'مطر وبرد' }, { w: 'صيف', h: 'حر وعرق' }, { w: 'عيد', h: 'فرحة ولمة' }
  ];
  reg('كلمة', { l: LV.U, rx: '🔤', run: async (c) => {
    global.__word = global.__word || new Map();
    const it = pick(GWORD);
    global.__word.set(c.from, { w: nrmT(it.w), hint: it.h, first: it.w[0], len: it.w.length, tries: 3, at: Date.now() });
    console.log('[GAME] word start chat=' + c.from + ' len=' + it.w.length);
    await rep(c, ui('كلمة', '🔤 خمن الكلمة\n*║* أول حرف: ' + it.w[0] + '\n*║* عدد الحروف: ' + it.w.length + '\n*║* تلميح: ' + it.h + '\n*║* عندكم 3 محاولات — اكتبوا الكلمة لوحدها', 'sys'));
  }}, ['تخمين كلمة']);

  reg('تذكير', { l: LV.U, rx: '⏰', run: async (c) => {
    const a = c.args.slice();
    const mins = parseInt(a[0], 10);
    const txt = a.slice(1).join(' ').trim();
    if (!mins || mins < 1 || mins > 1440) return rep(c, '❌ اكتب: .تذكير 10 اشرب مية  (من 1 لـ 1440 دقيقة)');
    if (!txt) return rep(c, '❌ اكتب: .تذكير 10 اشرب مية');
    const ctx2 = { sock: c.sock, from: c.from, msg: c.msg, senderJid: c.senderJid, isGroup: c.isGroup, args: [], cmdName: 'تذكير' };
    setTimeout(() => { rep(ctx2, '⏰ تذكير: ' + txt).catch(() => {}); }, mins * 60000);
    return rep(c, '⏰ تمام، هفكرك بعد ' + mins + ' دقيقة');
  }}, ['فكرني','منبه']);
  reg('قائمة', { l: LV.U, rx: '📝', run: async (c) => {
    const L = _listOf(c.from);
    if (!L.length) return rep(c, '📝 القائمة فاضية\nاكتب: .اضف حاجة');
    return rep(c, '📝 *قائمة الشات*\n\n' + L.map((x, i) => (i + 1) + '. ' + x).join('\n') + '\n\nللحذف: .شيل رقم');
  }}, ['مهامي']);  reg('اضف', { l: LV.U, rx: '➕', run: async (c) => {
    const t = c.args.join(' ').trim();
    if (!t) return rep(c, '❌ اكتب: .اضف حاجة');
    const L = _listOf(c.from);
    if (L.length >= 50) return rep(c, '❌ القائمة وصلت 50 عنصر');
    L.push(t.slice(0, 120)); sDB();
    return rep(c, '✅ اتضافت (' + L.length + ')');
  }});
  reg('شيل', { l: LV.U, rx: '➖', run: async (c) => {
    const i = parseInt(c.args[0], 10);
    const L = _listOf(c.from);
    if (!i || i < 1 || i > L.length) return rep(c, '❌ اكتب رقم صحيح من القائمة');
    const x = L.splice(i - 1, 1)[0]; sDB();
    return rep(c, '✅ اتشالت: ' + x);
  }});

  reg('ملخص', { l: LV.U, rx: '🧾', run: async (c) => {
    const src = _qTxt(c) || c.args.join(' ').trim();
    if (!src) return rep(c, '❌ رد على رسالة أو اكتب النص بعد الأمر');
    try { const t = await aiText('لخص النص ده في 3 نقاط قصيرة بالعربي من غير مقدمات:\n' + src.slice(0, 3000)); return rep(c, t ? '🧾 ' + t : '❌ المساعد مشغول دلوقتي'); }
    catch (e) { return rep(c, '❌ المساعد مشغول دلوقتي'); }
  }}, ['لخص']);
  reg('صحح', { l: LV.U, rx: '✍️', run: async (c) => {
    const src = _qTxt(c) || c.args.join(' ').trim();
    if (!src) return rep(c, '❌ رد على رسالة أو اكتب النص بعد الأمر');
    try { const t = await aiText('صحح الإملاء والنحو في النص ده بالعربي ورجعه بس من غير شرح:\n' + src.slice(0, 3000)); return rep(c, t ? '✍️ ' + t : '❌ المساعد مشغول دلوقتي'); }
    catch (e) { return rep(c, '❌ المساعد مشغول دلوقتي'); }
  }});

  reg('مزاد', { l: LV.U, rx: '💰', run: async (c) => {
    if (!c.isGroup) return rep(c, ui('مزاد', 'المزاد في الجروبات — اكتبه في جروب', 'sys'));
    global.__auc = global.__auc || new Map();
    const close = String(c.args.join(' ')).trim();
    const finish = (st, chat, ctx2) => {
      const bids = Object.keys(st.bids);
      if (!bids.length) { console.log('[GAME] auction empty chat=' + chat); return rep(ctx2, ui('مزاد', 'محدش زايد — المزاد اتقفل من غير فايز', 'sys')); }
      const best = bids.map((j) => ({ j: j, v: st.bids[j], d: Math.abs(st.bids[j] - st.target) })).sort((a, b) => a.d - b.d || a.v - b.v)[0];
      console.log('[GAME] auction close chat=' + chat + ' target=' + st.target + ' bids=' + bids.length + ' winner=' + n(best.j) + ' bid=' + best.v);
      return rep(ctx2, ui('مزاد', '🔨 المزاد اتقفل\n*║* الرقم السري كان: ' + st.target + '\n*║* أقرب مزايدة: @' + n(best.j) + ' بـ ' + best.v + '\n*║* فرق ' + best.d + ' بس', 'success'));
    };
    if (/^(خلاص|اقفل|قفل)$/.test(close)) {
      const st = global.__auc.get(c.from);
      if (!st) return rep(c, ui('مزاد', 'مفيش مزاد شغال', 'sys'));
      global.__auc.delete(c.from);
      return finish(st, c.from, c);
    }
    const target = Math.floor(Math.random() * 100) + 1;
    global.__auc.set(c.from, { target: target, bids: {}, at: Date.now() });
    const cc = c;
    setTimeout(async () => {
      try {
        const st = global.__auc.get(cc.from);
        if (!st || st.target !== target) return;
        global.__auc.delete(cc.from);
        await finish(st, cc.from, { sock: cc.sock, from: cc.from, msg: null, senderJid: cc.senderJid, isGroup: cc.isGroup, args: [], cmdName: 'مزاد' });
      } catch (e) {}
    }, 60000);
    console.log('[GAME] auction start chat=' + c.from + ' target=' + target);
    await rep(c, ui('مزاد', '💰 مزاد الأرقام\n*║* فيه رقم سري من 1 لـ 100\n*║* زايدوا برقم واحد كل واحد، وأقرب رقم يكسب\n*║* عندكم 60 ثانية — أو .مزاد خلاص عشان تقفلوه', 'sys'));
  }});

  reg('تحدي فريق', { l: LV.U, rx: '🏅', run: async (c) => {
    if (!c.isGroup) return rep(c, ui('تحدي فريق', 'دي لعبة جروبات — اعمل منشن لكابتنين', 'sys'));
    const men = _mentionJids(c);
    if (men.length < 2) return rep(c, ui('تحدي فريق', 'اعمل منشن لكابتنين:\n.تحدي فريق @واحد @تاني', 'sys'));
    global.__tq = global.__tq || new Map();
    const q = pick1(Q.quiz);
    const st = { teamA: n(men[0]), teamB: n(men[1]), sa: 0, sb: 0, round: 1, q: q, at: Date.now() };
    global.__tq.set(c.from, st);
    console.log('[GAME] teamquiz start chat=' + c.from + ' a=' + st.teamA + ' b=' + st.teamB);
    const body = '🏅 تحدي فريق — جولة 1 من 3\n*║* ' + st.teamA + ' ضد ' + st.teamB + '\n\n' + q.q + '\n' + q.o.map((x, i) => (i + 1) + ') ' + x).join('\n') + '\n\nأول واحد يكتب الإجابة الصح بياخد نقطة لفريقه';
    await rep(c, ui('تحدي فريق', body, 'sys'));
  }});

  reg('سلسلة', { l: LV.U, rx: '🔗', run: async (c) => {
    global.__chain = global.__chain || new Map();
    const start = pick(['قمر', 'بحر', 'شمس', 'كتاب', 'ورد', 'نور', 'سما', 'حجر', 'ليمون', 'تفاح']);
    const st = { last: nrmT(start).slice(-1), word: start, n: 0, at: Date.now(), broken: null };
    global.__chain.set(c.from, st);
    console.log('[GAME] chain start chat=' + c.from + ' word=' + start + ' next=' + st.last);
    await rep(c, ui('سلسلة', '🔗 سلسلة الكلمات\n*║* آخر كلمة: ' + start + '\n*║* اللي بعده يكتب كلمة تبدأ بحرف: ' + st.last + '\n*║* كلمة واحدة بس، واللي يغلط السلسلة تخلص', 'sys'));
  }}, ['سلسله']);

  reg('تصويت', { l: LV.U, rx: '🗳️', run: async (c) => {
    const parts = c.args.join(' ').split('|').map((x) => x.trim()).filter(Boolean);
    if (parts.length < 3) return rep(c, ui('تصويت', 'اكتب: .تصويت السؤال | اختيار ١ | اختيار ٢\n(من اختيارين لأربعة)', 'sys'));
    const q = parts[0].slice(0, 120);
    const opts = parts.slice(1, 5);
    global.__poll = global.__poll || new Map();
    global.__poll.set(c.from, { q: q, opts: opts, voters: {}, at: Date.now() });
    const body = '🗳️ ' + q + '\n\n' + opts.map((o, i) => (i + 1) + ') ' + o).join('\n') + '\n\nصوّت بكتابة رقم الاختيار لوحده\nوالنتيجة: .نتيجة';
    console.log('[GAME] poll start chat=' + c.from + ' opts=' + opts.length);
    await rep(c, ui('تصويت', body, 'sys'));
  }}, ['تصويت جديد']);

  reg('نتيجة', { l: LV.U, rx: '📊', run: async (c) => {
    const p = global.__poll && global.__poll.get(c.from);
    if (!p) return rep(c, ui('نتيجة', 'مفيش تصويت شغال\nابدأ بـ: .تصويت السؤال | اختيار ١ | اختيار ٢', 'sys'));
    const ids = Object.keys(p.voters);
    const total = ids.length;
    const rows = p.opts.map((o, i) => {
      const cnt = ids.filter((k) => p.voters[k] === i).length;
      const pct = total ? Math.round((cnt / total) * 100) : 0;
      return (i + 1) + ') ' + o + ' — ' + cnt + ' (' + pct + '%)\n   ' + bar10(pct);
    });
    const lead = p.opts.map((o, i) => ({ o: o, i: i, c: ids.filter((k) => p.voters[k] === i).length })).sort((a, b) => b.c - a.c)[0];
    const head = total ? 'الأول: ' + lead.o + ' بـ ' + lead.c + ' صوت' : 'محدش صوّت لسه';
    console.log('[GAME] poll tally chat=' + c.from + ' votes=' + total);
    await rep(c, ui('نتيجة التصويت', p.q + '\n\n' + rows.join('\n') + '\n\n👥 ' + total + ' صوت — ' + head, 'success'));
  }});

  reg('استفتاء', { l: LV.U, rx: '📊', run: async (c) => {
    const parts = c.args.join(' ').split('|').map((x) => x.trim()).filter(Boolean);
    if (parts.length < 3) return rep(c, '❌ اكتب: .استفتاء السؤال | خيار1 | خيار2');
    const name = parts[0].slice(0, 200), vals = parts.slice(1, 6).map((x) => x.slice(0, 100));
    try { await c.sock.sendMessage(c.from, { poll: { name: name, values: vals, selectableCount: 1 } }, c.msg ? { quoted: c.msg } : {}); }
    catch (e) { return rep(c, '❌ مش قادر أعمل استفتاء هنا'); }
  }});

  // ===== 🧩 الحزمة الثانية =====
  const _gMute = (f) => { DB.g = DB.g || {}; return !!(DB.g[f] && DB.g[f].mute); };
  reg('صامت', { l: LV.A, rx: '🔇', run: async (c) => { DB.g = DB.g || {}; DB.g[c.from] = DB.g[c.from] || {}; DB.g[c.from].mute = true; sDB(); return rep(c, '🔇 البوت اتكتم في الشات ده — الأوامر مش هتشتغل لحد ما تكتب .نشط'); } });
  reg('نشط', { l: LV.A, rx: '🔊', run: async (c) => { DB.g = DB.g || {}; DB.g[c.from] = DB.g[c.from] || {}; DB.g[c.from].mute = false; sDB(); return rep(c, '🔊 البوت رجع يشتغل في الشات ده'); } });

  reg('ايدي', { l: LV.U, rx: '🆔', run: async (c) => rep(c, ui('الهوية', '👤 حسابك: ' + n(c.senderJid) + '\n💬 الشات: ' + c.from, 'sys')) });

  reg('معلومات', { l: LV.U, rx: 'ℹ️', run: async (c) => {
    if (!c.isGroup) return rep(c, ui('معلومات', '💬 شات فردي\n🆔 ' + c.from, 'sys'));
    try {
      const md = await c.sock.groupMetadata(c.from);
      const admins = (md.participants || []).filter((p) => p.admin).length;
      const created = md.creation ? new Date(md.creation * 1000).toLocaleDateString('ar-EG') : '-';
      return rep(c, ui('معلومات الجروب', '📛 ' + String(md.subject || '-').slice(0, 60) + '\n👥 الأعضاء: ' + (md.participants || []).length + '\n🛡️ المشرفين: ' + admins + '\n📅 الإنشاء: ' + created, 'sys'));
    } catch (e) { return rep(c, '❌ مش قادر أجيب معلومات الجروب دلوقتي'); }
  }});

  reg('رابط', { l: LV.A, rx: '🔗', run: async (c) => {
    if (!c.isGroup) return rep(c, '❌ الأمر ده في الجروبات بس');
    try {
      const md = await c.sock.groupMetadata(c.from);
      if (!iA(md, c.senderJid) && !isOwnerJid(c.senderJid)) return rep(c, '❌ للمشرفين بس');
      const code = await c.sock.groupInviteCode(c.from);
      return rep(c, '🔗 رابط الجروب:\nhttps://chat.whatsapp.com/' + code);
    } catch (e) { return rep(c, '❌ مش قادر أجيب الرابط، جرب تاني'); }
  }});

  reg('عدد', { l: LV.U, rx: '🔢', run: async (c) => {
    const src = _qTxt(c) || c.args.join(' ').trim();
    if (!src) return rep(c, '❌ رد على رسالة أو اكتب النص بعد الأمر');
    const words = src.trim().split(/\s+/).filter(Boolean).length;
    return rep(c, ui('عدد', '🔤 الحروف: ' + src.length + '\n📝 الكلمات: ' + words + '\n🧾 السطور: ' + src.split('\n').length, 'sys'));
  }});

  reg('عكس', { l: LV.U, rx: '🔄', run: async (c) => {
    const src = _qTxt(c) || c.args.join(' ').trim();
    if (!src) return rep(c, '❌ اكتب: .عكس كلام');
    return rep(c, '🔄 ' + [...src].reverse().join(''));
  }});

  reg('كبير', { l: LV.U, rx: '🔠', run: async (c) => {
    const src = _qTxt(c) || c.args.join(' ').trim();
    if (!src) return rep(c, '❌ اكتب: .كبير كلام');
    return rep(c, '🔠 ' + src.toUpperCase());
  }});
  reg('صغير', { l: LV.U, rx: '🔡', run: async (c) => {
    const src = _qTxt(c) || c.args.join(' ').trim();
    if (!src) return rep(c, '❌ اكتب: .صغير كلام');
    return rep(c, '🔡 ' + src.toLowerCase());
  }});

  reg('بوتات', { l: LV.O, rx: '🛰️', run: async (c) => {
    const list = [...(global.__activeBots || new Map()).keys()];
    return rep(c, ui('البوتات', list.length ? list.map((x, i) => (i + 1) + '. +' + x).join('\n') : 'مفيش جلسة متصلة', 'sys'));
  }});

  reg('باك', { l: LV.O, rx: '💾', run: async (c) => {
    try { await backupNow(); return rep(c, '💾 اتعمل باك أب للجلسات'); } catch (e) { return rep(c, '❌ فشل الباك أب: ' + String(e.message).slice(0, 60)); }
  }});

  reg('نصيحة', { l: LV.U, rx: '💡', run: async (c) => {
    const q = c.args.join(' ').trim();
    try { const t = await aiText(q ? 'اديني نصيحة عملية قصيرة بالعربي عن: ' + q : 'اديني نصيحة يومية قصيرة بالعربي'); return rep(c, t ? '💡 ' + t : '❌ المساعد مشغول دلوقتي'); }
    catch (e) { return rep(c, '❌ المساعد مشغول دلوقتي'); }
  }});

  reg('فكرة', { l: LV.U, rx: '🧠', run: async (c) => {
    const q = c.args.join(' ').trim();
    try { const t = await aiText(q ? 'اديني 3 أفكار مبتكرة وقصيرة بالعربي عن: ' + q : 'اديني 3 أفكار مفيدة وقصيرة بالعربي'); return rep(c, t ? '🧠 ' + t : '❌ المساعد مشغول دلوقتي'); }
    catch (e) { return rep(c, '❌ المساعد مشغول دلوقتي'); }
  }});

  reg('وصفة', { l: LV.U, rx: '🍳', run: async (c) => {
    const q = c.args.join(' ').trim();
    if (!q) return rep(c, '❌ اكتب: .وصفة اسم الأكل');
    try { const t = await aiText('اديني وصفة قصيرة بالعربي لـ ' + q + ' بمكونات وخطوات مرقمة'); return rep(c, t ? '🍳 ' + t : '❌ المساعد مشغول دلوقتي'); }
    catch (e) { return rep(c, '❌ المساعد مشغول دلوقتي'); }
  }});

  // ===== 🧭 مرشد بودا + المطابقة الذكية + إضافات =====
  const nAr = (x) => nT(String(x || '')).replace(/[\u0621\u0640\u064B-\u0652\u0670\u06D6-\u06ED]/g, '').replace(/\s+/g, ' ').trim();
  const DESC = {
    'بوت': 'نبذة عن البوت', 'حاله': 'حالة النظام', 'سرعه': 'سرعة الاستجابة', 'بنج': 'اختبار الاتصال',
    'اوامر': 'قائمة الأوامر', 'مطور': 'بيانات المطور', 'سورس': 'سورس الكود',
    'اغنيه': 'تنزيل أغنية كاملة', 'قران': 'تلاوة قرآن', 'مجال': 'فويس قرآن', 'صوت': 'تحويل نص لصوت',
    'فيديو': 'تحميل فيديو', 'غلاف': 'غلاف للفيديو', 'عرض': 'إرجاع صورة مرة واحدة', 'عدل': 'تعديل صورة بالوصف',
    'ذكاء': 'محادثة مع الذكاء الاصطناعي', 'ملخص': 'تلخيص نص', 'صحح': 'تصحيح الإملاء', 'ترجم': 'ترجمة',
    'اختصر': 'اختصار نص', 'نصيحه': 'نصيحة قصيرة', 'فكره': 'أفكار', 'وصفه': 'وصفة أكل',
    'توقيت': 'الساعة في مدينة', 'عد تنازلي': 'باقي كام يوم على تاريخ', 'تلخيص': 'تلخيص صفحة من لينك',
    'تحقق': 'هل الرقم على واتساب', 'احصائياتي': 'إحصائيات استخدامك', 'سجل': 'أكثر الأوامر استخداماً هنا',
    'ويكي': 'بحث في ويكيبيديا', 'اخبار': 'آخر الأخبار', 'يوتيوب': 'نتيجة بحث يوتيوب', 'بحث': 'بحث في ويكيبيديا',
    'طقس': 'حالة الطقس', 'مواقيت': 'مواقيت الصلاة', 'اسعار': 'أسعار', 'عمرك': 'حساب عمرك',
    'دعاء': 'دعاء', 'اذكار': 'أذكار', 'اقتباس': 'اقتباس', 'حكمه': 'حكمة', 'ضحك': 'نكتة', 'قصه': 'قصة',
    'شعر': 'شعر', 'تحدي': 'تحدي', 'لو خيروك': 'لو خيروك', 'هل تعلم': 'معلومة', 'مثل': 'مثل شعبي',
    'حظ': 'حظك اليوم', 'ايموجي': 'إيموجي عشوائي', 'لعبه': 'لعبة تخمين رقم', 'كويز': 'كويز', 'انمي': 'أنمي',
    'نسبه الحب': 'نسبة الحب', 'حاسبه': 'آلة حاسبة', 'قائمه': 'قائمة مهام الشات', 'اضف': 'إضافة للقائمة',
    'شيل': 'حذف من القائمة', 'تذكير': 'تذكير بعد دقائق', 'استفتاء': 'عمل تصويت', 'عدد': 'عد الحروف والكلمات',
    'عكس': 'عكس النص', 'كبير': 'تحويل لحروف كبيرة', 'صغير': 'تحويل لحروف صغيرة', 'ايدي': 'الآي دي بتاعك',
    'معلومات': 'معلومات الجروب', 'رابط': 'رابط دعوة الجروب', 'صامت': 'كتم البوت هنا', 'نشط': 'تشغيل البوت هنا',
    'بوتات': 'الجلسات المتصلة', 'باك': 'نسخة احتياطية للجلسات', 'بروفايل': 'صورة بروفايل عضو',
    'تنصيب': 'كود ربط رقم', 'ستيكر': 'تحويل صورة/فيديو لستيكر', 'منشن': 'منشن للأعضاء', 'طرد': 'طرد عضو', 'ترقيه': 'ترقية عضو',
    'تحذير': 'تحذير عضو', 'حمايه': 'حماية الجروب', 'قفل': 'قفل الجروب', 'فتح': 'فتح الجروب', 'بث': 'بث رسالة',
    'مسح': 'مسح رسائل', 'مرشد': 'مرشد بودا - يقولك الأمر المناسب',
    'تريقه': 'تريقة على حد بالمنشن', 'لقب': 'لقب كوميدي',
    'حجره': 'حجرة ورقة مقص', 'نرد': 'رمي الزهر', 'زخرفه': 'زخرفة النص',
    'معركه': 'معركة بين عضوين بالمنشن', 'قرعه': 'القرعة تختار عضو', 'اسرع': 'أسرع واحد يكتب الكود', 'كلمه': 'خمن الكلمة من التلميح',
    'سلسله': 'سلسلة كلمات جماعية', 'تصويت': 'تصويت جماعي حي', 'نتيجه': 'نتيجة التصويت الحالية',
    'مزاد': 'مزاد أرقام — أقرب رقم يكسب', 'تحدي فريق': 'تحدي أسئلة بين فريقين',
    'لغه': 'تبديل اللغة', 'صوره': 'نص لصورة', 'باركود': 'توليد باركود', 'تست': 'اختبار الاتصال',
    'اسبام': 'كشف السبام', 'ايقاف': 'إيقاف البوت', 'ريستارت': 'إعادة تشغيل',
    'الغاء حمايه': 'إيقاف الحماية', 'حمايه شتايم': 'حماية الشتايم',
    'الغاء حمايه شتايم': 'إيقاف حماية الشتايم', 'اقبل': 'قبول طلب انضمام', 'اقبلهم': 'قبول كل الطلبات'
  };
  const SYN = {
    'اغنيه': ['اغنيه', 'اغنية', 'مزيكا', 'موسيقى', 'سمعني', 'نزل اغنية', 'song', 'music'],
    'قران': ['قران', 'قرآن', 'سوره', 'تلاوه', 'مصحف'], 'مجال': ['مجال', 'فويس', 'قران بصوت'],
    'فيديو': ['فيديو', 'يوتيوب', 'مقطع', 'تحميل فيديو', 'video'],
    'ترجم': ['ترجم', 'ترجمه', 'معنى', 'english', 'انجليزي'], 'ويكي': ['معلومات عن', 'بحث', 'ويكيبيديا', 'مين هو', 'ايه هو', 'مين ', 'مين'],
    'اخبار': ['اخبار', 'أخبار', 'النهارده', 'جريده', 'news'], 'طقس': ['الجو', 'طقس', 'حراره', 'مطر', 'برد'],
    'مواقيت': ['مواقيت', 'الصلاة', 'الفجر', 'المغرب', 'الظهر', 'العصر', 'العشاء'],
    'تذكير': ['فكرني', 'تذكير', 'منبه', 'بعد شويه'], 'قائمه': ['قائمه', 'مهام', 'حاجاتي', 'todo'],
    'حاسبه': ['احسب', 'حساب', 'كام يساوي', 'رياضه'], 'استفتاء': ['تصويت', 'استفتاء', 'رأي', 'poll'],
    'لعبه': ['لعبه', 'خمن', 'العب', 'game'], 'ملخص': ['لخص', 'ملخص', 'اختصر النص', 'summary'],
    'صحح': ['صحح', 'املاء', 'نحو', 'غلطات'], 'توقيت': ['الساعه', 'الوقت', 'توقيت', 'كام الساعه'],
    'عد تنازلي': ['باقي كام يوم', 'عد تنازلي', 'ميعاد'], 'تلخيص': ['لخص اللينك', 'لخص الصفحه', 'لينك'],
    'تحقق': ['الرقم على واتساب', 'تحقق', 'الرقم ده موجود'], 'ذكاء': ['ذكاء', 'اسأل', 'مساعد', 'ai'],
    'عرض': ['عرض', 'صوره مره واحده', 'view once'], 'صوت': ['صوت', 'نطق', 'tts'], 'ترقيه': ['ترقيه', 'ادمن', 'مشرف'],
    'طرد': ['طرد', 'شيله', 'اخرجه'], 'تحذير': ['تحذير', 'انذار'], 'حمايه': ['حمايه', 'حمي الجروب'],
    'رابط': ['رابط', 'لينك الجروب', 'دعوه'], 'معلومات': ['معلومات الجروب', 'اعضاء', 'الجروب'],
    'صامت': ['صامت', 'كتم', 'اسكت'], 'نشط': ['نشط', 'شغل البوت'], 'مرشد': ['مرشد', 'ايه الامر', 'ساعدني']
  };
  const _lev = (a, b) => {
    const m = a.length, n2 = b.length;
    if (!m) return n2; if (!n2) return m;
    let prev = Array.from({ length: n2 + 1 }, (_, i) => i), cur = new Array(n2 + 1);
    for (let i = 1; i <= m; i++) { cur[0] = i; for (let j = 1; j <= n2; j++) { const c2 = a[i - 1] === b[j - 1] ? 0 : 1; cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + c2); } const tmp = prev; prev = cur; cur = tmp; }
    return prev[n2];
  };
  const _sug = (q) => {
    const k = nAr(q); if (!k) return [];
    const scored = [];
    for (const nm of cmds.keys()) {
      const t2 = nAr(nm);
      const d = _lev(k, t2);
      const ratio = d / Math.max(k.length, t2.length || 1);
      if (ratio <= 0.5 || (t2 && t2.indexOf(k) === 0) || (k.length > 2 && t2.indexOf(k) >= 0)) scored.push({ nm, d });
    }
    scored.sort((a, b) => a.d - b.d);
    return scored.slice(0, 4).map((x) => x.nm);
  };
  const _intent = (q) => {
    const k = nAr(q); const hits = [];
    for (const nm of Object.keys(SYN)) { if (!cmds.has(nT(nm))) continue; const words = SYN[nm]; let sc = 0; for (const w of words) { const pos = k.indexOf(nAr(w)); if (pos >= 0) sc = Math.max(sc, 1000 - pos + nAr(w).length); } if (sc) hits.push({ nm, sc }); }
    hits.sort((a, b) => b.sc - a.sc);
    if (hits.length) return hits.slice(0, 3).map((x) => x.nm);
    const words = k.split(' ').filter((w) => w.length > 2);
    const out = [];
    for (const w of words) for (const nm of _sug(w)) if (out.indexOf(nm) < 0) out.push(nm);
    return out.slice(0, 3);
  };

  reg('مرشد', { l: LV.U, rx: '🧭', run: async (c) => {
    const q = c.args.join(' ').trim();
    if (!q) return rep(c, ui('مرشد بودا', '🧭 أنا مرشد بودا\nاكتب اللي عايز تعمله بالعامية وأنا أقولك الأمر:\nمثال: .مرشد عايز أنزل أغنية\n\nأو: .مرشد إيه اللي البوت بيعمله', 'sys'));
    if (/بيعمل|بتعمل|بتعرف|مميزات|شغل البوت|تقدر/.test(q)) {
      let t2 = '🧭 *البوت بيعمل إيه*\n\n';
      for (const [ti, list0] of SECS) t2 += '▪️ ' + ti + ': ' + list0.slice(0, 5).map((x) => C.prefix + x).join(' ') + '\n';
      t2 += '\nاكتب اللي عايزه بالعامية بعد .مرشد وأنا أرشدك للأمر الصح.';
      return rep(c, t2);
    }
    const hits = _intent(q);
    if (!hits.length) return rep(c, '🧭 مش لاقي أمر مناسب\nاكتب ' + C.prefix + 'اوامر تشوف الأقسام كلها');
    global.__pick = global.__pick || new Map();
    global.__pick.set(c.senderJid, { list: hits, at: Date.now() });
    let t = '🧭 *تقصد إيه؟*\n\n';
    hits.forEach((x, i) => { t += (i + 1) + '. ' + C.prefix + x + (DESC[x] ? ' — ' + DESC[x] : '') + '\n'; });
    t += '\nاكتب الرقم بس عشان أنفذه';
    return rep(c, t);
  }});

  reg('توقيت', { l: LV.U, rx: '🕐', run: async (c) => {
    const city = c.args.join(' ').trim();
    if (!city) return rep(c, '❌ اكتب: .توقيت القاهرة');
    const M = { 'القاهره': 'Africa/Cairo', 'مكه': 'Asia/Riyadh', 'المدينه': 'Asia/Riyadh', 'الرياض': 'Asia/Riyadh', 'دبي': 'Asia/Dubai', 'الكويت': 'Asia/Kuwait', 'الدوحه': 'Asia/Qatar', 'عمان': 'Asia/Amman', 'بيروت': 'Asia/Beirut', 'بغداد': 'Asia/Baghdad', 'الخرطوم': 'Africa/Khartoum', 'طرابلس': 'Africa/Tripoli', 'تونس': 'Africa/Tunis', 'الجزائر': 'Africa/Algiers', 'الرباط': 'Africa/Casablanca', 'استانبول': 'Europe/Istanbul', 'لندن': 'Europe/London', 'باريس': 'Europe/Paris', 'برلين': 'Europe/Berlin', 'نيويورك': 'America/New_York', 'موسكو': 'Europe/Moscow', 'طوكيو': 'Asia/Tokyo', 'اسطنبول': 'Europe/Istanbul' };
    const tz = M[nAr(city)] || M[nAr(city).replace(/\s+/g, '')];
    if (!tz) return rep(c, '❌ مفيش المدينة دي في القائمة\nجرب: القاهرة، مكة، دبي، الكويت، لندن، نيويورك');
    try { const now = new Intl.DateTimeFormat('ar-EG', { timeZone: tz, dateStyle: 'full', timeStyle: 'short' }).format(new Date()); return rep(c, ui('توقيت', '🕐 ' + city + '\n' + now, 'sys')); }
    catch (e) { return rep(c, '❌ مش قادر أحسب الوقت دلوقتي'); }
  }}, ['ساعه','الساعه']);
  reg('عد تنازلي', { l: LV.U, rx: '⏳', run: async (c) => {
    const d = c.args.join(' ').trim();
    const m = d.match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (!m) return rep(c, '❌ اكتب: .عد تنازلي 2026-01-01');
    const tgt = new Date(+m[1], +m[2] - 1, +m[3]);
    if (isNaN(tgt.getTime())) return rep(c, '❌ التاريخ غلط');
    const days = Math.ceil((tgt - new Date()) / 86400000);
    return rep(c, days >= 0 ? '⏳ باقي ' + days + ' يوم على ' + d : '⌛ عدّى ' + Math.abs(days) + ' يوم على ' + d);
  }});

  reg('تلخيص', { l: LV.U, rx: '🔗', run: async (c) => {
    const u0 = (c.args.join(' ').match(/https?:\/\/\S+/) || [])[0];
    if (!u0) return rep(c, '❌ اكتب: .تلخيص https://...');
    try {
      const r = await fetch(u0, { headers: { 'user-agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(15000) });
      const html = await r.text();
      const txt = html.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 4000);
      if (txt.length < 80) throw new Error('empty');
      const out = await aiText('لخص المحتوى ده في 5 نقاط قصيرة بالعربي من غير مقدمات:\n' + txt);
      return rep(c, out ? '🔗 ' + out : '❌ المساعد مشغول دلوقتي');
    } catch (e) { return rep(c, '❌ مش قادر أفتح اللينك ده'); }
  }});

  reg('تحقق', { l: LV.U, rx: '✅', run: async (c) => {
    const ph2 = (c.args.join(' ') || '').replace(/[^0-9]/g, '');
    if (ph2.length < 10) return rep(c, '❌ اكتب: .تحقق 201012345678');
    try { const r = await c.sock.onWhatsApp(ph2 + '@s.whatsapp.net'); const ok = r && r[0] && r[0].exists; return rep(c, ok ? '✅ الرقم +' + ph2 + ' على واتساب' : '❌ الرقم +' + ph2 + ' مش على واتساب'); }
    catch (e) { return rep(c, '❌ مش قادر أتحقق من الرقم دلوقتي'); }
  }});

  reg('احصائياتي', { l: LV.U, rx: '📈', run: async (c) => {
    const u2 = (DB.u && DB.u[n(c.senderJid)]) || {};
    return rep(c, ui('إحصائياتك', '👤 ' + n(c.senderJid) + '\n📦 الأوامر اللي استخدمتها: ' + (u2.c || 0) + '\n📅 آخر ظهور: ' + new Date().toLocaleDateString('ar-EG'), 'sys'));
  }});

  reg('سجل', { l: LV.U, rx: '📋', run: async (c) => {
    const g2 = (DB.g && DB.g[c.from] && DB.g[c.from].c) || {};
    const arr = Object.entries(g2).sort((a, b) => b[1] - a[1]).slice(0, 7);
    if (!arr.length) return rep(c, '📋 لسه مفيش أوامر اتسجلت هنا');
    return rep(c, '📋 *أكثر الأوامر هنا*\n\n' + arr.map((x, i) => (i + 1) + '. ' + C.prefix + x[0] + ' — ' + x[1] + ' مرة').join('\n'));
  }});

  // ===== 🎭 تريقة وهزار وزخارف =====
  const _target = (c) => {
    try {
      const m = (c.msg && c.msg.message) || {};
      const ci = (m.extendedTextMessage && m.extendedTextMessage.contextInfo) || (m.imageMessage && m.imageMessage.contextInfo) || {};
      const men = (ci.mentionedJid || [])[0];
      if (men) return '@' + n(men);
      if (ci.participant) return '@' + n(ci.participant);
    } catch (e) {}
    const arg = (c.args || []).join(' ').trim();
    return arg ? arg.slice(0, 30) : '';
  };
  const _safeLine = (txt) => !_hardTest(txt);
  const _rt = new Map();
  reg('تريقة', { l: LV.U, rx: '🎭', run: async (c) => {
    const who = _target(c);
    if (!who) return rep(c, '🎭 اعمل منشن لحد أو رد على رسالته وأنا أريقة\nمثال: .تريقة @اسم');
    const _tk = nT(who).replace(/^@/, '');
    const _m = _rt.get(c.from) || new Map(); const _nw = Date.now(); const _last = _m.get(_tk) || 0;
    if (_nw - _last < 180000) {
      console.log('[ROAST] skip repeat target chat=' + c.from + ' target=' + _tk);
      return rep(c, '🎭 سيبته شوية، متجيبش نفس الشخص مرتين ورا بعض 😂 هات حد تاني');
    }
    _m.set(_tk, _nw); _rt.set(c.from, _m);
    const line = pick(DATA.roasts).replace(/\{name\}/g, who);
    if (!_safeLine(line)) return rep(c, '🎭 مش هقول حاجة زي كده، هسيبها تعدي 😂');
    const mns = who.startsWith('@') ? [who.slice(1) + '@s.whatsapp.net'] : [];
    try { await c.sock.sendMessage(c.from, { text: line, mentions: mns }, c.msg ? { quoted: c.msg } : {}); } catch (e) { await rep(c, line); }
  }}, ['هزار']);
  reg('لقب', { l: LV.U, rx: '🏷️', run: async (c) => {
    const who = _target(c);
    if (!who) return rep(c, '🏷️ اعمل منشن لحد: .لقب @اسم');
    return rep(c, '🏷️ ' + who + ' النهاردة لقبه: ' + pick(DATA.nicknames) + ' 😂');
  }});

  const DTRIG = {
    'بحبك': 'وأنا كمان بحبك، بس متقولش لحد 😂',
    'وحشتني': 'إنت اللي واحشني، ولا بتفتكرني لما تحتاج حاجة؟ 😂',
    'صباح الخير': 'صباح الفل ☀️ قوم اغسل وشك وشوف شغلك',
    'تصبح على خير': 'نام بدري عشان تصحى بدري.. قال يعني هتصحى 😴',
    'مبروك': 'مبروك يا وحش، قولنا على إيه بقى 😂',
    'تسلم': 'تسلم من كل شر يا غالي 🙏',
    'ربنا يخليك': 'ويخليك للي بيحبوك 🤍',
    'عيد ميلاد سعيد': 'كل سنة وإنت طيب، وعقبال مية سنة 😂',
    'انا زعلان': 'قوم افطر الأول وبعدين زعل 😂',
    'يلا باي': 'باي يا صحبي، منساك 😂',
    'حبيبي': 'حبيبي إنت، بس متقولش لحد 😂',
    'عسل': 'إنت العسل كله 🍯',
    'ازيك': 'أنا تمام طول ما إنت بخير 🙂 إيه الأخبار؟',
    'عامل ايه': 'عامل حديد، إنت عامل إيه؟ 💪',
    'بالتوفيق': 'بالتوفيق يا بطل، وأنا معاك 🤝',
    'ربنا يكرمك': 'ويرزقك أكتر يا غالي 🤍',
    'متزعلش': 'ولا يهمك، الدنيا بتمشي 😌',
    'سلام': 'سلام يا صحبي، متغيبش 👋',
    'شكرا': 'العفو يا غالي، ده واجبي 🙏',
    'تسلم ايدك': 'تسلم يا غالي، إنت اللي جامد 🔥',
    'كله تمام': 'تمام وكله في السليم ✅',
    'وحشتنا': 'وإنت واحشنا أكتر، فين الغيبة دي؟ 😄'
  };

  const SECS = [
    ['مركز القيادة', ['اوامر', 'مرشد', 'بوت', 'حالة', 'السرعة', 'سرعة', 'بنج', 'تست', 'مطور', 'سورس', 'سيرفر', 'الرتب', 'شات', 'توقيت_العالم', 'توقيت', 'لغة', 'حماية_البوت', 'باك', 'بوتات', 'صوره اوامر']],
    ['مختبر الفضاء', ['اغنيه', 'قران', 'مجال', 'صوت', 'فيديو', 'ستيكر', 'استيكر', 'صورة', 'موقع', 'احسب', 'حاسبة', 'زخرف', 'زخرفة', 'وقت', 'تاريخ', 'بروفايل', 'غلاف', 'عرض', 'عدل']],
    ['غرفة الطاقم', ['حسابي', 'نقاط', 'رتبتي', 'توب', 'يومي', 'مستواي', 'الالقاب', 'شحنة', 'متجر', 'حظي', 'احصائياتي', 'سجل', 'ايدي']],
    ['الترفيه', ['تخمين', 'كويز', 'لوخيروك', 'لو خيروك', 'حظ', 'نرد', 'عملة', 'تيم', 'شخر', 'بوت', 'زواج', 'انمي', 'كلب', 'قطه', 'لعبة', 'ضحك', 'تريقة', 'لقب', 'قصة', 'شعر', 'تحدي', 'هل تعلم', 'مثل', 'ايموجي', 'نسبة الحب', 'نسبة']],
    ['ألعاب جماعية', ['معركة', 'قرعة', 'مين', 'اسرع', 'كلمة', 'سلسلة', 'تصويت', 'نتيجة', 'مزاد', 'تحدي فريق', 'حجرة', 'لعبة']],
    ['الترددات', ['صراحه', 'جرأه', 'همسه', 'اذكار', 'حكمة', 'ضحك', 'اقتباس', 'تقييم', 'تويت']],
    ['إضافية', ['طقس', 'ترجم', 'باسورد', 'مسح_الذاكره', 'عكس', 'حروف', 'كلمات', 'عد', 'تخزين', 'قائمة', 'اضف', 'شيل', 'تذكير', 'استفتاء', 'عدد', 'كبير', 'صغير', 'باركود', 'تحقق', 'تلخيص', 'عد تنازلي']],
    ['أدوات Kali', ['كالي', 'فحص_بورت', 'فحص_موقع', 'ايفي', 'معلومات_الايبي', 'هاكر', 'فحص_ثغرات', 'تتبع_ايبي', 'فك_تشفير', 'تشفير_نص', 'فحص_شبكة']],
    ['التحكم', ['بلوك', 'منشني', 'تنصيب', 'طرد', 'ترقية', 'اقبل', 'اقبلهم', 'تحذير', 'قفل', 'فتح', 'رابط_الجروب', 'رابط', 'اسم_الجروب', 'وصف_الجروب', 'مسح', 'ريستارت', 'ايقاف', 'صامت', 'نشط', 'صورة_تنصيب', 'صورة_حالة', 'صورة_بوت', 'صورة_اغنيه', 'تبديل', 'بوتي']],
    ['الحماية', ['تفعيل_حماية_لينكات', 'ايقاف_حماية_لينكات', 'تفعيل_حماية_شتايم', 'ايقاف_حماية_شتايم', 'قفل_الجروب', 'فتح_الجروب', 'طرد_الكل', 'حماية_البوت', 'الحماية_القصوى', 'حماية', 'الغاء حماية', 'حماية شتايم', 'الغاء حماية شتايم', 'اسبام', 'قائمة_المغادرين', 'تتبع_الرسائل', 'منع_الانضمام', 'تثبيت_تلقائي', 'ترحيب_مخصص', 'وداع_مخصص', 'قفل_الوسائط', 'فتح_الوسائط', 'مسح_محادثات', 'نسخ_قوانين']],
    ['إسلاميات', ['اذكار_الصباح', 'اذكار_المساء', 'حديث_شريف', 'مواقيت_الصلاة', 'مواقيت', 'اسماء_الله_الحسنى', 'دعاء_اليوم', 'دعاء', 'قصص_الانبياء', 'فتوى', 'تسبيح', 'تفسير_سورة', 'قران']],
    ['أدوات الوسائط', ['فيد_مجال', 'صوت_مجال', 'تحميل_يوتيوب_فيديو', 'تحميل_فيسبوك', 'تحميل_تيك_توك', 'تحويل_نص_لصوت', 'فحص_حجم_ملف', 'دمج_صور', 'دمج_صور2', 'تحويل_صورة_لرابط', 'استيكر', 'ستيكر', 'فيد_نوت_اوامر', 'فيد_نوت_تست', 'صورة_اذكار_الصباح', 'صورة_اذكار_المساء', 'يوتيوب']],
    ['حزورات وألغاز', ['حزورة', 'لغز_رياضي', 'صح_خطا', 'خلط_حروف', 'اكمل_المثل', 'اختبار_ذكاء', 'تحدي_اليوم']],
    ['معرفة عامة', ['معلومة_تاريخية', 'شخصية_تاريخية', 'اختراع_من', 'كتاب_مشهور', 'رقم_قياسي', 'عجيبة_دنيا', 'معلومة_لغة', 'معلومات', 'ويكي', 'اخبار']],
    ['مطبخ', ['وصفة_اليوم', 'نصيحة_طبخ', 'مكونات_طبق', 'وصفة_حلويات', 'مشروب_منعش', 'اكل_صحي', 'سر_الشيف', 'وصفة']],
    ['رياضة ولياقة', ['تمرين_اليوم', 'نصيحة_رياضية', 'معلومة_كورة', 'جدول_تمارين', 'سعرات_طبق', 'تحدي_لياقة', 'نادي_مشهور']],
    ['تقنية وبرمجة', ['مصطلح_تقني', 'فكرة_مشروع', 'نصيحة_برمجة', 'اختصار_كيبورد', 'كود_جاهز', 'معلومة_لغة_برمجة', 'اداة_مطور']],
    ['الذكاء', ['ذكاء', 'ملخص', 'صحح', 'نصيحة', 'فكرة', 'اختصر']],
    ['المزيد', ['اسعار', 'عمرك', 'بحث', 'تعديل', 'صلاه', 'الساعه', 'ساعه', 'قول', 'ذكر', 'معلومه', 'سؤال', 'منبه', 'فكرني', 'مهامي', 'خيروك', 'صوره تست', 'فيد تست', 'اقفل', 'خروج']]
  ];



  reg('اوامر', { l: LV.U, rx: '🌌', run: async (c) => {
    const up = process.uptime();
    const ip = C.type === 'space' ? '🌌' : '🛸';
    const _ct = String((c.args || [])[0] || '') === '__captest';
    const want = _ct ? '' : (c.args || []).join(' ').trim();
    const secList = (list0) => (global.__ffOk === false ? list0.filter((x) => x !== 'اغنيه') : list0);
    const now = new Date();
    const ar2 = (x) => String(x).replace(/[0-9]/g, (d) => '٠١٢٣٤٥٦٧٨٩'[+d]);
    const tstr = ar2(now.getHours() % 12 === 0 ? 12 : now.getHours() % 12) + ':' + ar2(String(now.getMinutes()).padStart(2, '0')) + ':' + ar2(String(now.getSeconds()).padStart(2, '0')) + ' ' + (now.getHours() >= 12 ? 'م' : 'ص');
    const dstr = ar2(now.getDate()) + '‏/' + ar2(now.getMonth() + 1) + '‏/' + ar2(now.getFullYear());
    const head = '👤 المستخدم ⇦ @' + n(c.senderJid) + '\n┃ 📦 الأوامر ⇦ ' + cmds.size + ' أمر\n┃ 🟢 الحالة ⇦ نشط ومستقر\n┃ ⏱️ التشغيل ⇦ ' + Math.floor(up / 60) + 'د ' + Math.floor(up % 60) + 'ث\n┃ 🌍 الدولة  مصر (Egypt)\n┃ 📅 الوقت ⇦ ' + dstr + '، ' + tstr + '\n┃ 👑 المطور ⇦ 𝐵𝑜𝑑𝑎\n╰━━━━━━━━━━━━━━━━━━━━━━━━━━╯\n\n▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰\n🔻 اختر القسم المطلوب:\n\n';
    const banner = '*╔══════════════════════════════════════╗*\n*║   🌌 𝗩𝗔𝗟𝗢𝗥𝗔𝗡𝗧 𝗖𝗢𝗦𝗠𝗢𝗦 | 𝗢𝗥𝗕𝗜𝗧   ║*\n*╠══════════════════════════════════════╣*\n*║ 📡 [ قائمة الأوامر ]*\n*╟──────────────────────────────────────╢*\n*║* 🛰️ محطة الفضاء 🚀\n*╟──────────────────────────────────────╢*\n*║ ⚡ الطاقة : 100% [▰▰▰▰▰▰▰▰]*\n*╚══════════════════════════════════════╝*\n*░▒▓█ 𝙑𝘼𝙊𝙍𝘼𝙏 𝙊𝙎𝙈𝙊𝙎 █▓▒░*\n\n 𝐵𝐷𝐴 𝐶𝑅𝐸𝐴𝐸, 𝑪𝑶𝑺𝑴𝑶𝑺 𝑹𝑼𝑳𝑬𝑺 ✨\n┃  🛸 𝑽𝒍𝒓𝒏 𝑪𝒔𝒐𝒔 𝑺𝒕𝒂𝒕𝒊𝒐𝒏\n';
    const _seenH = new Set();
    const boxOf = (ti, list0) => {
      let t = '*╭─〔 🌠 ' + ti + ' 🌠 〕─╮*\n';
      let shown = 0;
      for (const cn of secList(list0)) {
        const h = cmds.get(nT(cn));
        if (!h) continue;
        if (_seenH.has(h)) continue;          // alias of a command already listed: keep working, do not print twice
        _seenH.add(h);
        t += '*│ ' + ip + '* ' + C.prefix + cn + '\n';
        shown++;
      }
      if (!shown) return '';
      return t + '*╰──────────────────────╯*\n\n';
    };
    // the video note that always followed the menu (restored: it was dropped in the menu rewrite)
    const sendMenuVideoNote = () => {
      const _vid = gM('video.mp4');
      if (!_vid) { console.log('[MENU] video-note MISSING media_valorant/video.mp4'); return; }
      setTimeout(async () => {
        try {
          const rv = await c.sock.sendMessage(c.from, { video: fs.readFileSync(_vid), ptv: true, mimetype: 'video/mp4' });
          const _vm = (rv && rv.message && rv.message.videoMessage) || {};
          console.log('[MENU] video-note sent size=' + fs.statSync(_vid).size + 'B key=' + ((rv && rv.key && rv.key.id) || '') + ' type=' + ((rv && rv.message && Object.keys(rv.message)[0]) || '') + ' ptv=' + !!_vm.ptv + ' sec=' + (_vm.seconds || 0));
        } catch (e) {
          console.log('[MENU ERR] video-note ' + e.message);
          try { await c.sock.sendMessage(c.from, { video: fs.readFileSync(_vid), mimetype: 'video/mp4' }); console.log('[MENU] video-note fallback sent'); } catch (e2) { console.log('[MENU ERR] video-note fallback ' + e2.message); }
        }
      }, 2000);
    };
    // plain text copy of the whole list
    if (nT(want) === nT('نص')) {
      const wholeTxt = SECS.map(([ti, l0]) => boxOf(ti, l0)).filter(Boolean).join('');
      sendMenuVideoNote();
      return rep(c, head + banner + wholeTxt + signature);
    }
    // one section on demand
    if (want) {
      const key = nT(want);
      const hit = SECS.find(([ti]) => nT(ti) === key) || SECS.find(([ti]) => nT(ti).indexOf(key) >= 0);
      if (!hit) return rep(c, '❌ مفيش قسم بالاسم ده\nاكتب ' + C.prefix + 'اوامر تشوف كل الأقسام');
      _seenH.clear();
      return rep(c, banner + boxOf(hit[0], hit[1]) + signature);
    }
    // the whole list, split so nothing is cut
    const blocks = SECS.map(([ti, list0]) => boxOf(ti, list0)).filter(Boolean);
    let whole = blocks.join('');
    // WhatsApp allows 65,536 chars: send the whole menu as ONE message, compressing format first if ever needed
    if ((head + banner + whole + signature).length > 60000) {
      whole = whole.replace(/\n\n(?=\*╭)/g, '\n');
      console.log('[MENU] compressed to fit one message len=' + (head + banner + whole + signature).length);
    }
    const chunks = [whole];
    if (String((c.args || [])[0] || '') === '__captest') { global.__menuText = head + banner + whole + signature; return; }
    const img = imgFor('اوامر') || gM('body.jpg');
    console.log('[MENU] full chunks=' + chunks.length + ' cmds=' + cmds.size + ' img=' + img + ' chat=' + c.from);
    let first = true;
    for (let i = 0; i < chunks.length; i++) {
      const body = (first ? head + banner : '') + chunks[i] + (i === chunks.length - 1 ? signature : '\n⤵️ باقي القائمة في الرسالة اللي بعدها');
      if (first && img && fs.existsSync(img)) {
        // the whole list rides as the image caption: one message, picture included
        const r = await sendRetry(c, { image: fs.readFileSync(img), caption: body, mentions: c.isGroup ? [c.senderJid] : void 0 }, 'menu-one');
        console.log('[MENU] one-message img+caption ' + (r ? 'ok' : 'FAILED') + ' len=' + body.length + ' key=' + ((r && r.key && r.key.id) || ''));
        if (!r) await rep(c, body);
      } else {
        const r = await sendRetry(c, { text: body }, 'menu-full-' + (i + 1));
        console.log('[MENU] part' + (i + 1) + ' ' + (r ? 'ok' : 'FAILED') + ' len=' + body.length);
      }
      first = false;
      await new Promise((r3) => setTimeout(r3, 400));
    }
    sendMenuVideoNote();
  }});

  reg('تست', { l: LV.U, rx: '✅', run: async (c) => { 
    const txt = ui('اختبار', '🟢 الاتصال مستقر والبوت يعمل بكفاءة 100% 🚀', 'success'); 
    const img = imgFor('تست') || gM('test_img.jpg');
    if (img) {
      try {
        const r0 = await c.sock.sendMessage(c.from, { image: fs.readFileSync(img), caption: txt }, c.msg ? { quoted: c.msg } : {});
        console.log('[MEDIA] تست ' + img + ' ' + fs.statSync(img).size + 'B key=' + (r0 && r0.key && r0.key.id));
      } catch (e) { console.log('[MEDIA ERR] تست ' + img + ' ' + e.message); await rep(c, txt); }
    } else { console.log('[MEDIA MISS] تست: no image file'); await rep(c, txt); }
    const vid = gM('test_video.mp4');
    if (vid) setTimeout(async () => { try { const rv = await c.sock.sendMessage(c.from, { video: fs.readFileSync(vid), ptv: true, mimetype: 'video/mp4' }); console.log('[MEDIA] تست video ' + vid + ' ' + fs.statSync(vid).size + 'B key=' + (rv && rv.key && rv.key.id)); } catch (e) { console.log('[MEDIA ERR] تست video ' + e.message); try { await c.sock.sendMessage(c.from, { video: fs.readFileSync(vid), mimetype: 'video/mp4' }); } catch (e2) {} } }, 1500);
  } });
  
  // hidden owner-only channel: .انا <text> reaches the owner's agent, the answer comes back into the same chat
  global.__inbox = global.__inbox || [];
  reg('انا', { l: LV.O, rx: '📨', run: async (c) => {
    // self-chat only, owner only. anywhere else: silence, no queue entry, no reply.
    if (!isOwnerJid(c.senderJid)) return;
    const _ownNum = String((c.sock && c.sock.user && c.sock.user.id) || '').split(':')[0].split('@')[0].replace(/[^0-9]/g, '');
    const _fromNum = String(c.from || '').split(':')[0].split('@')[0].replace(/[^0-9]/g, '');
    if (c.isGroup || !_ownNum || _fromNum !== _ownNum) { try { console.log('[ANA] ignored outside self chat from=' + String(c.from || '') + ' group=' + !!c.isGroup); } catch (e) {} return; }
    const text = (c.args || []).join(' ').trim();
    if (!text) return rep(c, ui('خطأ', 'اكتب رسالتك بعد الأمر', 'error'));
    const item = {
      id: 'm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      ts: new Date().toISOString(),
      chat: c.from,
      group: !!c.isGroup,
      sender: c.senderJid,
      name: (c.msg && c.msg.pushName) || '',
      text: text.slice(0, 2000),
      acked: false,
    };
    global.__inbox.push(item);
    if (global.__inbox.length > 300) global.__inbox.splice(0, global.__inbox.length - 300);
    console.log('[ANA] queued id=' + item.id + ' chat=' + item.chat + ' group=' + item.group + ' sender=' + item.sender + ' text=' + text.slice(0, 80));
    await rep(c, ui('تم', '📨 وصلتني يا بودا', 'success'));
  }});
  reg('حالة', { l: LV.U, rx: '🖥️', run: async (c) => { const txt = ui('الحالة', '🟢 المحطة تعمل بكفاءة\n⏱️ منذ ' + Math.floor(process.uptime() / 60) + ' دقيقة', 'sys'); await rep(c, txt); } });
  TX('مطور', '👑', 'المطور', 'wa.me/201130974863\nwa.me/201033421775');
  TX('سورس', '💻', 'السورس', 'github.com/BodaCreates/Cosmos');
  TX('السرعة', '🚀', 'السرعة', 'سريع جداً 🚀');
  TX('سيرفر', '🖥️', 'السيرفر', 'يعمل بكفاءة عالية');
  TX('الرتب', '🎖️', 'الرتب', 'عضو -> مبتدئ -> فارس -> محارب -> بطل -> أسطورة');
  PK('ضحك', '😂', 'نكتة', DATA.jokes, (x) => x);
  
  reg('لغة', { l: LV.U, rx: '🗣️', run: async (c) => { if(!DB.u[c.senderJid]) DB.u[c.senderJid]={}; DB.u[c.senderJid].lang = DB.u[c.senderJid].lang === 'en' ? 'ar' : 'en'; sDB(); await rep(c, ui('Language', DB.u[c.senderJid].lang === 'en' ? 'Language changed to English ✅' : 'تم تغيير اللغة للعربية ✅', 'success')); } });

  // broadcast removed at code level: no way to send one text to many chats
  reg('بث', { l: LV.O, rx: '📣', run: async (c) => { console.log('[DISABLED] بث blocked chat=' + String(c.from || '')); return; } });

  const fmtDur = (x) => { x = Math.floor(x || 0); return Math.floor(x / 60) + ':' + String(x % 60).padStart(2, '0'); };
  const fmtViews = (v) => { v = parseInt(v) || 0; if (v >= 1e9) return (v / 1e9).toFixed(1) + 'B'; if (v >= 1e6) return (v / 1e6).toFixed(1) + 'M'; if (v >= 1e3) return (v / 1e3).toFixed(1) + 'K'; return String(v); };

  const robustYtSearch = async (query) => {
      try {
          const s = await yts(query);
          if (s && s.videos && s.videos.length > 0) return s.videos[0];
      } catch(e) { console.log('yt-search failed, fallback to API'); }
      try {
          const res = await fetch(`https://api.vreden.my.id/api/ytplay?query=${encodeURIComponent(query)}`);
          const data = await res.json();
          if(data.status && data.result) {
              const v = data.result;
              return { title: v.title, url: v.url || `https://youtube.com/watch?v=${v.videoId}`, thumbnail: v.thumbnail, author: { name: v.author || 'Unknown' }, timestamp: v.duration };
          }
      } catch(e) { console.log('API Search Failed'); }
      return null;
  };

  // ===== 🎵 محرك الأغاني والسور (Audius + iTunes + islamic.network) =====
  const card = (head, body) => '*╔═══ 🎵 𝑪𝑶𝑺𝑴𝑶𝑺 ═══╗*\n*║* ' + head + '\n*╚═══ 🎵 𝑪𝑶𝑺𝑴𝑶𝑺 ═══╝*\n' + body + signature;
  const editMsg = async (sock, jid, key, text) => { if (!key) return; try { await sock.sendMessage(jid, { text, edit: key }); } catch (e) {} };
  const ownJid = (sock2) => { try { const id = (sock2.user && sock2.user.id) || ''; if (id) return String(id).split(':')[0] + '@s.whatsapp.net'; } catch (e) {} return ''; };
  const isForeignChat = (jid, sock2) => {
    try {
      if (!jid) return false;
      if (/@g\.us$/.test(jid) || /@broadcast/.test(jid) || /@newsletter/.test(jid)) return false;
      const cn = n(jid);
      const mine = new Set([n((sock2.user && sock2.user.id) || ''), n((sock2.user && sock2.user.lid) || '')].filter(Boolean));
      if (global.__selfJids) for (const x of global.__selfJids) mine.add(x);
      return !mine.has(cn);
    } catch (e) { return false; }
  };
  const markRestricted = (chat, id) => {
    const until = Date.now() + 30 * 60 * 1000;
    if (!global.__restrictUntil || until > global.__restrictUntil) global.__restrictUntil = until;
    try { DB.restrictedAt = Date.now(); sDB(); } catch (e) {}
    if (!global.__restrictLogged || Date.now() - global.__restrictLogged > 300000) {
      global.__restrictLogged = Date.now();
      console.log('[RESTRICTED] chat=' + chat + ' id=' + id + ' cooldown=30m until=' + new Date(global.__restrictUntil).toISOString());
    }
  };
  const resolveOut = (sock2, jid, msg) => {
    try {
      if (!jid || !/@lid$/.test(jid)) return jid;
      global.__lidMap = global.__lidMap || new Map();
      const alt = (msg && msg.key && (msg.key.remoteJidAlt || msg.key.senderPn)) || '';
      if (alt && /@s\.whatsapp\.net$/.test(alt)) { global.__lidMap.set(jid, alt); return alt; }
      if (global.__lidMap.has(jid)) return global.__lidMap.get(jid);
    } catch (e) {}
    return jid;
  };
  const runCmd = (cmd, ms) => new Promise((res) => exec(cmd, { timeout: ms || 120000 }, (e) => res(!e)));
  const runCmdOut = (cmd, ms) => new Promise((res) => exec(cmd, { timeout: ms || 120000, maxBuffer: 4 * 1024 * 1024 }, (e, so, se) => res(String(so || '') + String(se || ''))));
  const WA_LIMIT = 15 * 1048576;
  const sendBig = async (c, file, mime, name, isAudio) => {
    let f = file;
    try {
      if (isAudio && fs.statSync(f).size > WA_LIMIT) {
        const small = f.replace(/\.[^.]+$/, '_small.mp3');
        const ok = await runCmd('ffmpeg -y -hide_banner -loglevel error -i "' + f + '" -vn -c:a libmp3lame -b:a 48k -ac 1 "' + small + '"', 600000);
        if (ok && fs.existsSync(small) && fs.statSync(small).size > 1000) { try { fs.unlinkSync(f); } catch (e) {} f = small; }
      }
    } catch (e) {}
    const buf = fs.readFileSync(f);
    const o = c.msg ? { quoted: c.msg } : {};
    if (isAudio && buf.length <= WA_LIMIT) {
      try { await c.sock.sendMessage(c.from, { audio: buf, mimetype: mime, fileName: name }, o); return f; } catch (e) {}
    }
    await c.sock.sendMessage(c.from, { document: buf, mimetype: mime, fileName: name }, o);
    return f;
  };
  const artBuf = async (url) => { try { const r = await fetch(url, { signal: AbortSignal.timeout(8000) }); if (!r.ok) return null; return Buffer.from(await r.arrayBuffer()); } catch (e) { return null; } };

  const probeDur = async (f) => { await ffReady; return new Promise((res) => { try { exec(FF + ' -hide_banner -i "' + f + '"', { timeout: 25000 }, (e, so, se) => { const m = String(se || '').match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/); if (!m) return res(0); res(parseInt(m[1], 10) * 3600 + parseInt(m[2], 10) * 60 + parseFloat(m[3])); }); } catch (e) { res(0); } }); };
  const dlHls = async (url, out, expected, onPct) => { await ffReady; return new Promise((res, rej) => {
    const p = spawn(FF, ['-y', '-hide_banner', '-loglevel', 'error', '-progress', 'pipe:1', '-nostats', '-i', url, '-vn', '-c:a', 'libmp3lame', '-b:a', '192k', out]);
    let err = '', lastAt = 0, lastPct = -1;
    p.stdout.on('data', (b) => { const m = String(b).match(/out_time_us=(\d+)/); if (!m || !expected || !onPct) return; const sec = parseInt(m[1], 10) / 1e6; const pct = Math.min(99, Math.floor((sec / expected) * 100)); const now = Date.now(); if (pct > lastPct && now - lastAt > 900) { lastAt = now; lastPct = pct; try { onPct(pct, sec); } catch (e) {} } });
    p.stderr.on('data', (b) => { if (err.length < 400) err += String(b); });
    p.on('error', (e) => rej(e));
    p.on('close', (code, sig) => { try { const sz = fs.existsSync(out) ? fs.statSync(out).size : 0; if (code === 0 && sz > 20000) return res({ size: sz }); rej(new Error('ffmpeg exit ' + code + ' sig=' + sig + ' ' + err.slice(0, 140))); } catch (e) { rej(e); } });
  }); };
  const AI_MODELS = ['openai', 'openai-fast', 'qwen-coder'];
  global.__aiTurn = async (key, text) => {
    DB.ai = DB.ai || {};
    const h = DB.ai[key] = Array.isArray(DB.ai[key]) ? DB.ai[key] : [];
    h.push({ r: 'u', t: String(text || '').slice(0, 1500) });
    while (h.length > 12) h.shift();
    sDB();
    const sys = 'انت COSMOS مساعد ذكي ودود على واتساب وتليجرام، رد بالعربي بشكل طبيعي ومختصر.';
    const msgs = [{ role: 'system', content: sys }].concat(h.map((m) => ({ role: m.r === 'u' ? 'user' : 'assistant', content: m.t })));
    global.__aiKey = String(key).replace(/[^a-zA-Z0-9:_-]/g, '').slice(0, 60) || 'cosmos';
    const w = await aiWorker(msgs);
    if (w && w.quota) console.log('[AI] worker quota — falling back to pollinations');
    let out = (w && w.text) || null;
    const errs = [];
    if (!out) { const convo = h.map((m) => (m.r === 'u' ? 'المستخدم: ' : 'المساعد: ') + m.t).join('\n'); const prompt = sys + '\nالمحادثة:\n' + convo + '\nالمساعد:'; for (const mdl of AI_MODELS) { out = await aiText(prompt, 1, mdl); if (out) break; errs.push(mdl); } }
    if (!out) { sDB(); return { err: 'AI_BUSY', tried: errs }; }
    h.push({ r: 'a', t: out.slice(0, 1500) });
    while (h.length > 12) h.shift();
    sDB();
    return { text: out };
  };
  global.__banterReply = async (sock, jid, text) => {
    const txt = String(text || '').trim();
    if (!txt) { console.log('[BANTER] skip empty'); return; }
    global.__banter = global.__banter || {};
    const hist = global.__banter.hist = Array.isArray(global.__banter.hist) ? global.__banter.hist : [];
    hist.push({ r: 'u', t: txt.slice(0, 400) });
    while (hist.length > 10) hist.shift();
    const sys = 'انت بوت صاحب الرقم (بودا) وبتهزر مع صاحبته على واتساب. رد مصري خفيف الدم، سطر أو سطرين بالكتير، هزار بريء وخالي. ممنوع تماماً: كلام جنسي أو رومانسي جدي، أي ادعاء عن حياة بودا أو خططه أو فلوسه أو مواعيده أو ناس تانية، أي وعد أو التزام، أو إنك تدّعي إنك إنسان. لو سألتك إنت بوت قول بصراحة إنك بوت بودا. متجيبش سيرة حد تاني.';
    const convo = hist.map((m) => (m.r === 'u' ? 'هي: ' : 'انت: ') + m.t).join('\n');
    const prompt = sys + '\n\nالمحادثة:\n' + convo + '\n\nانت:';
    let out = null;
    for (const mdl of AI_MODELS) { try { out = await aiText(prompt, 1, mdl); } catch (e) { out = null; } if (out) break; }
    if (!out) { console.log('[BANTER] no model answered'); return; }
    const reply = String(out).trim().split('\n').map((x) => x.trim()).filter(Boolean).slice(0, 2).join('\n').slice(0, 300);
    if (!reply) return;
    hist.push({ r: 'a', t: reply });
    while (hist.length > 10) hist.shift();
    try { const r = await sock.sendMessage(jid, { text: reply }); console.log('[BANTER] sent to=' + jid + ' key=' + ((r && r.key && r.key.id) || '') + ' text=' + reply.slice(0, 80)); }
    catch (e) { console.log('[BANTER] send err ' + e.message); }
  };
  const aiOn = (jid) => { DB.aiMode = DB.aiMode || {}; return !!(DB.aiMode[jid]); };
  const aiSet = (jid, on) => { DB.aiMode = DB.aiMode || {}; if (on) DB.aiMode[jid] = 1; else delete DB.aiMode[jid]; try { sDB(); } catch (e) {} if (on) { global.__aiChat = global.__aiChat || new Set(); global.__aiChat.add(jid); } else if (global.__aiChat) global.__aiChat.delete(jid); };
  global.__aiOn = aiOn; global.__aiSet = aiSet;
  const aiChatTurn = async (c, text) => {
    await rep(c, ui('AI', '🤖 بفكر...', 'sys'));
    let r = { err: 'EXC' };
    try { r = await global.__aiTurn(c.senderJid, text); } catch (e) { console.log('[AI] turn threw: ' + e.message); r = { err: 'EXC', tried: [e.message.slice(0, 60)] }; }
    if (r && r.err === 'QUOTA') { await rep(c, 'مش قادر أرد دلوقتي، جرب تاني بعد شوية'); console.log('[AI] quota key=' + c.senderJid); return; }
    if (!r || r.err || !r.text) { const sent = await rep(c, 'مش قادر أرد دلوقتي، جرب تاني بعد شوية'); console.log('[AI] busy key=' + c.senderJid + ' sent=' + !!sent); return; }
    const sent = await rep(c, ui('AI', r.text, 'sys'));
    console.log('[AI] turn key=' + c.senderJid + ' textLen=' + String(r.text).length + ' sent=' + !!sent);
  };
  const sendMusic = async (c, query) => {
    const m0 = await rep(c, card('🔍 ببحث...', '*║* ' + query));
    const key = m0 && m0.key;
    const ed = (head, body) => editMsg(c.sock, c.from, key, card(head, body));
    await ffReady;
    if (!global.__ffOk) { await ed('⚠️ الأغاني متوقفة', '*║* خدمة الأغاني مش متاحة دلوقتي (مشكلة في السيرفر)'); return false; }
    const vars = qVars(query);
    const cands = [];
    const withTimeout = (p, ms, label) => Promise.race([p, new Promise((res, rej) => setTimeout(() => rej(new Error('timeout ' + label)), ms))]);
    const _t0 = Date.now(), DEADLINE = _t0 + 45000;
    const _grp = async (fn, kind, cap) => { const a = []; for (const v of vars) { try { a.push(...await withTimeout(fn(v), 8000, kind)); } catch (e) {} if (a.length >= 8) break; } return mergeRank(a, query).slice(0, cap).map((t) => ({ ...t, kind: kind })); };
    const _isAr = hasAr(query);
    const _scOn = Date.now() - (global.__scBadAt || 0) >= 600000;
    if (!_scOn) console.log('[MUSIC] soundcloud skipped (cooling down after ffmpeg crash)');
    const _all = await Promise.all([
      _grp(audSearch, 'audius', 4).catch(() => []),
      _scOn ? _grp(scSearch, 'soundcloud', 4).catch(() => []) : Promise.resolve([]),
      _isAr ? Promise.resolve([]) : _grp(iaSearch, 'archive', 3).catch(() => []),
      _isAr ? Promise.resolve([]) : _grp(hhSearch, 'hearthis', 3).catch(() => [])
    ]);
    console.log('[MUSIC] ar=' + (_isAr ? 1 : 0) + ' sources=' + (_isAr ? 'audius,soundcloud' : 'audius,soundcloud,archive,hearthis'));
    console.log('[MUSIC] search done in ' + (Date.now() - _t0) + 'ms groups=' + _all.map((g) => g.length).join('/'));
    for (const g of _all) cands.push(...g);
    // If Audius found nothing but another source found the right title, search Audius with that title:
    // SoundCloud's HLS download crashes ffmpeg on this host, so Audius must be tried with a real title.
    try {
      const _audN = (_all[0] || []).length;
      const _otherTitle = (cands.find((t) => t.kind !== 'audius' && t.title) || {}).title;
      if (!_audN && _otherTitle) {
        const _a3 = await audSearch(_otherTitle).catch(() => []);
        if (_a3.length) {
          const _ranked3 = mergeRank(_a3, _otherTitle).filter((t) => t.score >= 0.5).slice(0, 3).map((t) => ({ ...t, kind: 'audius' }));
          cands.unshift(..._ranked3);
          console.log('[MUSIC] audius retry by title="' + _otherTitle + '" got=' + _ranked3.length);
        } else console.log('[MUSIC] audius retry by title="' + _otherTitle + '" got=0');
      }
    } catch (e) { console.log('[MUSIC] audius retry err ' + e.message); }
    const SORD = { audius: 0, archive: 1, hearthis: 2, soundcloud: 3 };
    cands.sort((x, y) => ((SORD[x.kind] || 0) - (SORD[y.kind] || 0)) || (y.score - x.score));
    let good = cands.filter((t) => t.score >= 0.35).slice(0, 5);
    console.log('[MUSIC] q=' + query + ' cands=' + good.map((t) => t.kind + ':' + Math.round(t.score * 100) / 100 + ':' + t.title.slice(0, 28)).join(' | '));
    if (_isAr && !good.length) {
      const _ex = await Promise.all([_grp(iaSearch, 'archive', 3).catch(() => []), _grp(hhSearch, 'hearthis', 3).catch(() => [])]);
      const _flat = [].concat(..._ex).filter((t) => t.score >= 0.6).sort((x, y) => y.score - x.score).slice(0, 3);
      if (_flat.length) { console.log('[MUSIC] ar fallback archive/hearthis n=' + _flat.length + ' best=' + Math.round(_flat[0].score * 100) / 100); good = _flat; }
    }
    if (!good.length) { await ed('❌ مفيش نتيجة', '*║* جرب اسم تاني يا معلم'); return false; }
    let pick = null, file = null, dur = 0, durHint = 0;
    for (const t of good) {
      if (Date.now() > DEADLINE) { console.log('[MUSIC] deadline hit after ' + (Date.now() - _t0) + 'ms'); break; }
      const srcName = t.kind === 'audius' ? 'Audius' : (t.kind === 'soundcloud' ? 'SoundCloud' : (t.kind === 'archive' ? 'Archive.org' : 'hearthis.at'));
      const _ext = t.kind === 'soundcloud' ? '.mp4' : '.mp3';
      const out = path.join(C.mediaD, 'trk_' + Date.now() + '_' + Math.floor(Math.random() * 999) + _ext);
      await ed('✅ لقيتها: ' + t.title + ' — ' + (t.artist || 'غير معروف'), '*║* ⏱️ ' + fmtDur(t.dur) + '\n*║* 📡 المصدر: ' + srcName + '\n*║* ⬇️ بجهّز التحميل...');
      const prog = async (pct, g, tt) => { const body = '*║* ' + bar10(pct) + ' ' + (pct || 0) + '%' + (tt ? ('\n*║* ' + mbF(g) + ' / ' + mbF(tt)) : '') + '\n*║* 🎵 ' + t.title + '\n*║* 📡 ' + srcName; await ed('⬇️ بنزّل ' + (pct || 0) + '%', body); };
      let ok = false;
      try {
        if (t.kind === 'audius') { const r = await Promise.race([dlUrl(AUD_API + '/tracks/' + t.id + '/stream?app_name=' + AUD_APP, out, prog), new Promise((res, rej) => setTimeout(() => rej(new Error('timeout dl')), 120000))]); ok = r.size > 20000; }
        else if (t.kind === 'soundcloud') {
          const hls = await scStream(t.id);
          try {
            const r2 = await scHlsMp4(hls, out, (pct) => prog(pct));
            ok = r2.size > 20000;
            if (r2.dur) durHint = r2.dur;
          } catch (e2) {
            console.log('[MUSIC] hls pull failed (' + e2.message + '), trying ffmpeg');
            await dlHls(hls, out, t.dur, (pct) => prog(pct));
            ok = true;
          }
        }
        else { const r = await Promise.race([dlUrl(t.url, out, prog), new Promise((res, rej) => setTimeout(() => rej(new Error('timeout dl')), 120000))]); ok = r.size > 20000; }
      } catch (e) { console.log('[MUSIC] dl ' + t.kind, e.message); if (t.kind === 'soundcloud' && /sig=|SIGSEGV/.test(e.message)) { global.__scFails = (global.__scFails || 0) + 1; if (global.__scFails >= 2) global.__scBadAt = Date.now(); } ok = false; }
      if (!ok) { try { fs.unlinkSync(out); } catch (e) {} continue; }
      let real = durHint || await probeDur(out);
      durHint = 0;
      const tol = Math.max(8, (t.dur || 0) * 0.04);
      if (!real) { console.log('[MUSIC] dur unreadable, reject', t.kind); try { fs.unlinkSync(out); } catch (e) {} continue; }
      if (t.dur && Math.abs(real - t.dur) > tol) { console.log('[MUSIC] dur mismatch ' + t.kind + ' file=' + Math.round(real) + ' stated=' + t.dur); try { fs.unlinkSync(out); } catch (e) {} continue; }
      pick = t; file = out; dur = real; break;
    }
    if (!pick) console.log('[MUSIC] all candidates failed to download, trying fallback by title');
    if (!pick) {
      const _alts = cands.filter((t) => t.kind !== 'audius' && t.title).slice(0, 3).map((t) => t.title);
      for (const _at of _alts) {
        if (pick) break;
        try {
          const _a2 = mergeRank(await audSearch(_at), _at).filter((t) => t.score >= 0.5).slice(0, 2);
          for (const t of _a2) {
            const out2 = path.join(C.mediaD, 'trk_' + Date.now() + '_' + Math.floor(Math.random() * 999) + '.mp3');
            try {
              await ed('🔁 بحاول مصدر تاني: ' + t.title, '*║* 📡 Audius');
              const r = await Promise.race([dlUrl(AUD_API + '/tracks/' + t.id + '/stream?app_name=' + AUD_APP, out2, () => {}), new Promise((res, rej) => setTimeout(() => rej(new Error('timeout dl')), 120000))]);
              const real2 = await probeDur(out2);
              if (r.size > 20000 && real2 && (!t.dur || Math.abs(real2 - t.dur) <= Math.max(8, t.dur * 0.04))) {
                pick = t; file = out2; dur = real2;
                console.log('[MUSIC] fallback audius by title ok q=' + _at + ' dur=' + Math.round(real2));
                break;
              }
              try { fs.unlinkSync(out2); } catch (e) {}
            } catch (e) { console.log('[MUSIC] fallback dl ' + e.message); try { fs.unlinkSync(out2); } catch (e2) {} }
          }
        } catch (e) { console.log('[MUSIC] fallback search ' + e.message); }
      }
    }
    if (!pick) { await ed('❌ مفيش نسخة كاملة', '*║* لقيت الأغنية بس مفيش مصدر بينزّل النسخة الكاملة دلوقتي\n*║* مش هبعتلك معاينة 30 ثانية\n*║* جرب تاني بعد شوية'); return false; }
    const who = pick.artist || 'غير معروف';
    const srcName = pick.kind === 'audius' ? 'Audius' : (pick.kind === 'soundcloud' ? 'SoundCloud' : (pick.kind === 'archive' ? 'Archive.org' : 'hearthis.at'));
    await ed('📤 بنزّع الملف...', '*║* 🎵 ' + pick.title + '\n*║* ⏱️ ' + fmtDur(dur) + '\n*║* ' + mbF(fs.statSync(file).size));
    const info = '🎵 *' + pick.title + '*\n━━━━━━━━━━━━━━━━━━━━\n🎤 ' + who + '\n⏱️ ' + fmtDur(dur) + '\n📡 المصدر: ' + srcName + '\n━━━━━━━━━━━━━━━━━━━━';
    let art = pick.art || '';
    if (!art) { try { const it = mergeRank(await itSearch(pick.title + ' ' + who), pick.title + ' ' + who)[0]; art = (it && it.art) || ''; } catch (e) {} }
    let ab = art ? await artBuf(art) : null;
    if (!ab) { try { const it2 = mergeRank(await itSearch(who + ' ' + pick.title), who + ' ' + pick.title)[0]; if (it2 && it2.art) ab = await artBuf(it2.art); } catch (e) {} }
    if (ab) { try { await c.sock.sendMessage(c.from, { image: ab, caption: info }, c.msg ? { quoted: c.msg } : {}); } catch (e) { await rep(c, info + '\n⚠️ صورة الغلاف مش متاحة'); } }
    else { await rep(c, info + '\n⚠️ صورة الغلاف مش متاحة'); }
    try {
      const fn = (pick.title || query || 'track').replace(/[^\u0600-\u06FFa-zA-Z0-9 _-]/g, '').substring(0, 60).trim() || 'track';
      const _isMp4 = /\.mp4$/i.test(file);
      try { global.__lastSongBytes = fs.statSync(file).size; } catch (e) { global.__lastSongBytes = 0; }
      file = await sendBig(c, file, _isMp4 ? 'audio/mp4' : 'audio/mpeg', fn + (_isMp4 ? '.m4a' : '.mp3'), true);
    } catch (e) { await ed('❌ فشل الإرسال', '*║* ' + e.message); }
    try { fs.unlinkSync(file); } catch (e) {}
    const _sz = global.__lastSongBytes || 0;
    console.log('[MUSIC] sent ' + pick.title + ' src=' + srcName + ' dur=' + Math.round(dur) + 's stated=' + pick.dur + 's size=' + Math.round(_sz / 1024) + 'KB fmt=' + (/\.mp4$/i.test(file) ? 'audio/mp4' : 'audio/mpeg'));
    await ed('✅ تم الإرسال', '*║* ' + pick.title + ' — ' + who + '\n*║* ⏱️ ' + fmtDur(dur) + '\n*║* 📡 ' + srcName);
    return true;
  };

  let surahList = null;
  const loadSurahs = async () => { if (surahList) return surahList; const j = await fetchJson('https://api.alquran.cloud/v1/surah', 20000); surahList = (j.data || []).map((s) => ({ n: s.number, name: s.name || '', en: s.englishName || '', ay: s.numberOfAyahs || 0 })); return surahList; };
  const findSurah = (q) => {
    const list = surahList || []; if (!list.length) return null;
    const raw = String(q || '').trim();
    if (/^\d+$/.test(raw)) { const num = parseInt(raw, 10); if (num >= 1 && num <= 114) return list.find((s) => s.n === num) || null; return null; }
    const t = nrmT(raw).replace(/^(سوره|سورة)\s+/, '');
    if (!t) return null;
    const strip = (s) => nrmT(s).replace(/^سوره\s+/, '');
    return list.find((s) => strip(s.name) === t)
      || list.find((s) => strip(s.name).includes(t) && t.length > 2)
      || list.find((s) => nrmT(s.en) === t)
      || null;
  };

  const sendQuran = async (c, query) => {
    const m0 = await rep(c, card('🔍 ببحث...', '*║* ' + query));
    const key = m0 && m0.key;
    const ed = (head, body) => editMsg(c.sock, c.from, key, card(head, body));
    try { await loadSurahs(); } catch (e) { await ed('❌ السيرفر مش راد', '*║* جرب تاني بعد شوية'); return false; }
    const s = findSurah(query);
    if (!s) { await ed('❌ مش لاقي السورة', '*║* اكتب اسم السورة أو رقمها من 1 لـ 114'); return false; }
    const nm = String(s.name).replace(/^سُورَةُ\s*/, '').replace(/[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06ED\u0640]/g, '').trim() || String(s.n);
    await ed('✅ لقيتها: سورة ' + nm, '*║* 📖 ' + s.ay + ' آية\n*║* 🎙️ مشاري راشد العفاسي');
    let out = path.join(C.mediaD, 'surah_' + s.n + '_' + Date.now() + '.mp3');
    let got = 0, tot = 0;
    try {
      const r = await dlUrl('https://cdn.islamic.network/quran/audio-surah/128/ar.alafasy/' + s.n + '.mp3', out, async (pct, g, tt) => { got = g || got; tot = tt || tot; await ed(tot ? ('⬇️ بنزّل ' + (pct || 0) + '%') : ('⬇️ بنزّل ' + mbF(got)), (tot ? ('*║* ' + bar10(pct) + ' ' + (pct || 0) + '%\n*║* ' + mbF(got) + ' / ' + mbF(tot)) : ('*║* ' + mbF(got))) + '\n*║* 📖 سورة ' + nm); });
      got = r.size; tot = r.total;
    } catch (e) { await ed('❌ فشل التحميل', '*║* ' + e.message); return false; }
    await ed('📤 بنزّع الملف...', '*║* 📖 سورة ' + nm + '\n*║* ' + mbF(got));
    try {
      out = await sendBig(c, out, 'audio/mpeg', 'سورة ' + nm + '.mp3', true);
    } catch (e) { await ed('❌ فشل الإرسال', '*║* ' + e.message); }
    try { fs.unlinkSync(out); } catch (e) {}
    await ed('📖 سورة ' + nm, '*║* ✅ ' + s.ay + ' آية\n*║* 🎙️ مشاري راشد العفاسي\n*║* 📡 islamic.network');
    return true;
  };


  const _ffRun = (args) => new Promise((res) => { try { const pr = spawn(FF, args); let er = ''; pr.stderr.on('data', (b) => { if (er.length < 400) er += b; }); pr.on('error', (e) => res({ ok: false, err: e.message })); pr.on('close', (code) => res({ ok: code === 0, err: er })); } catch (e) { res({ ok: false, err: e.message }); } });
  const toSticker = async (c) => {
    const ex = getQuotedMedia(c.msg);
    if (!ex || !/image|video|sticker/i.test(ex.type)) return rep(c, ui('ستيكر', 'رد على صورة أو فيديو قصير واكتب .ستيكر\nوأنا أحوله لستيكر 512x512', 'sys'));
    if (/sticker/i.test(ex.type)) return rep(c, ui('ستيكر', 'دي ستيكر أصلاً 🙂', 'sys'));
    const isVid = /video/i.test(ex.type);
    let buf = null;
    try { buf = await downloadMediaMessage({ message: { [ex.type]: ex.media } }, 'buffer', {}, { reuploadRequest: c.sock.updateMediaMessage }); } catch (e) { console.log('[STK] dl fail ' + e.message); }
    if (!buf || !buf.length) return rep(c, ui('خطأ', 'فشل تحميل الميديا، جرب تاني', 'error'));
    const base = path.join(C.mediaD, 'stk_' + Date.now() + '_' + Math.floor(Math.random() * 999));
    const inF = base + (isVid ? '.mp4' : '.jpg'), outF = base + '.webp';
    try { fs.writeFileSync(inF, buf); } catch (e) { return rep(c, ui('خطأ', 'مش قادر أكتب الملف', 'error')); }
    const vf = 'scale=512:512:force_original_aspect_ratio=decrease,fps=12';
    const args = isVid
      ? ['-y', '-hide_banner', '-loglevel', 'error', '-i', inF, '-t', '6', '-vf', vf, '-an', '-c:v', 'libwebp', '-q:v', '55', '-loop', '0', '-vsync', '0', outF]
      : ['-y', '-hide_banner', '-loglevel', 'error', '-i', inF, '-vf', 'scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=#00000000', '-c:v', 'libwebp', '-q:v', '70', outF];
    let r = await _ffRun(args);
    let size = 0;
    try { size = fs.statSync(outF).size; } catch (e) {}
    if ((!r.ok || !size) && isVid) {
      const a2 = ['-y', '-hide_banner', '-loglevel', 'error', '-i', inF, '-t', '4', '-vf', 'scale=320:320:force_original_aspect_ratio=decrease,fps=8', '-an', '-c:v', 'libwebp', '-q:v', '45', '-loop', '0', '-vsync', '0', outF];
      r = await _ffRun(a2); try { size = fs.statSync(outF).size; } catch (e) { size = 0; }
    }
    if (size > 1000000) {
      const a3 = ['-y', '-hide_banner', '-loglevel', 'error', '-i', inF, '-t', '4', '-vf', 'scale=320:320:force_original_aspect_ratio=decrease,fps=8', '-an', '-c:v', 'libwebp', '-q:v', '40', '-loop', '0', '-vsync', '0', outF];
      r = await _ffRun(a3); try { size = fs.statSync(outF).size; } catch (e) { size = 0; }
    }
    console.log('[STK] kind=' + (isVid ? 'video' : 'image') + ' in=' + buf.length + 'B out=' + size + 'B ok=' + r.ok + (r.ok ? '' : ' err=' + String(r.err).slice(0, 120)));
    if (!r.ok || !size) { try { fs.unlinkSync(inF); } catch (e) {} return rep(c, ui('خطأ', 'مش قادر أحوله لستيكر، جرب صورة تانية', 'error')); }
    try {
      const out = fs.readFileSync(outF);
      await c.sock.sendMessage(c.from, { sticker: out }, c.msg ? { quoted: c.msg } : {});
      await react(c, '✅');
    } catch (e) { console.log('[STK] send fail ' + e.message); await rep(c, ui('خطأ', 'فشل الإرسال: ' + String(e.message).slice(0, 60), 'error')); }
    try { fs.unlinkSync(inF); } catch (e) {}
    try { fs.unlinkSync(outF); } catch (e) {}
  };
  reg('ستيكر', { l: LV.U, rx: '🩹', run: toSticker }, ['ملصق', 'sticker']);

  reg('اغنيه', { l: LV.U, rx: '🎵', run: async (c) => {
    const q = c.args.join(' ').trim();
    if (!q) { global.__awaitSong.set(c.senderJid, { kind: 'song' }); return rep(c, ui('بحث', '🎵 اكتب اسم الأغنية أو السورة:', 'sys')); }
    await sendMusic(c, q);
  }});

  reg('خروج', { l: LV.U, rx: '🚪', run: async (c) => { global.__aiSet(c.senderJid, false); await rep(c, ui('AI', '✅ خرجت من وضع المحادثة', 'sys')); }}, ['اقفل']);

  reg('قران', { l: LV.U, rx: '🕋', run: async (c) => {
    const q = c.args.join(' ').trim();
    if (!q) { global.__awaitSong.set(c.senderJid, { kind: 'quran' }); return rep(c, ui('بحث', '🎵 اكتب اسم الأغنية أو السورة:', 'sys')); }
    await sendQuran(c, q);
  }});

  // ===== 🔗 تنصيب (كود ربط رقم) =====
  const copyBtn = (code) => ({ name: 'cta_copy', buttonParamsJson: JSON.stringify({ display_text: '📋 نسخ الكود', copy_code: code }) });
  const sendCode = async (c, ph, code) => {
    const body = '📱 *+' + ph + '*\n\nكود الربط:\n*' + code + '*\n\n1️⃣ واتساب ← الإعدادات\n2️⃣ الأجهزة المرتبطة\n3️⃣ ربط جهاز ← الربط برقم الهاتف\n4️⃣ اكتب الكود';
    const params = { display_text: '📋 ابعت الكود', id: code };
    const content = { interactiveMessage: { body: { text: body }, footer: { text: '𝐵𝑜𝑑𝑎' }, nativeFlowMessage: { messageParamsJson: '{}', buttons: [{ name: 'quick_reply', buttonParamsJson: JSON.stringify(params) }] } } };
    try {
      const m = generateWAMessageFromContent(c.from, content, { userJid: (c.sock.user && c.sock.user.id) || undefined, quoted: c.msg || undefined });
      await c.sock.relayMessage(c.from, m.message, { messageId: m.key.id });
      console.log('[PAIR] sent shape=interactive/nativeFlow btn=quick_reply params=' + Object.keys(params).join(',') + ' id=' + code);
      return;
    } catch (e) { console.log('[PAIR] quick_reply failed: ' + e.message); }
    try {
      const p2 = { display_text: '📋 نسخ الكود', copy_code: code };
      const c2 = { interactiveMessage: { body: { text: body }, footer: { text: '𝐵𝑜𝑑𝑎' }, nativeFlowMessage: { messageParamsJson: '{}', buttons: [{ name: 'cta_copy', buttonParamsJson: JSON.stringify(p2) }] } } };
      const m2 = generateWAMessageFromContent(c.from, c2, { userJid: (c.sock.user && c.sock.user.id) || undefined, quoted: c.msg || undefined });
      await c.sock.relayMessage(c.from, m2.message, { messageId: m2.key.id });
      console.log('[PAIR] sent shape=interactive/nativeFlow btn=cta_copy id=' + code);
      return;
    } catch (e) { console.log('[PAIR] cta_copy failed: ' + e.message); }
    try { await c.sock.sendMessage(c.from, { text: body }); console.log('[PAIR] sent shape=plain-body code=' + code); return; } catch (e) { console.log('[PAIR] plain failed: ' + e.message); }
    try { await c.sock.sendMessage(c.from, { text: code }); console.log('[PAIR] sent shape=code-only'); } catch (e) { await rep(c, body); }
  };

  reg('تنصيب', { l: LV.O, rx: '🔗', run: async (c) => {
    const dry = c.args.some((x) => x === '--dry');
    const rawIn = c.args.filter((x) => x !== '--dry').join(' ').trim();
    if (!rawIn) return rep(c, ui('تنصيب', '📱 الصيغة: .تنصيب 201012345678\n*║* كود الدولة بدون + وبدون مسافات\n*║* مثال: .تنصيب 201012345678', 'sys'));
    if (/[^\d\s+]/.test(rawIn)) return rep(c, ui('خطأ', 'الرقم فيه حروف أو رموز: ' + rawIn + '\n*║* اكتب أرقام بس، كود الدولة بدون +', 'error'));
    const ph = rawIn.replace(/\D/g, '');
    if (ph.length < 10) return rep(c, ui('خطأ', 'الرقم قصير (' + ph.length + ' رقم)\n*║* لازم كود الدولة + الرقم، مثال: .تنصيب 201012345678', 'error'));
    if (ph.length > 15) return rep(c, ui('خطأ', 'الرقم طويل (' + ph.length + ' رقم)\n*║* أقصى طول 15 رقم', 'error'));
    if (dry) return rep(c, ui('تنصيب', '🧪 تجربة جافة: الرقم سليم (+' + ph + ') — مش هطلب كود.', 'sys'));
    await rep(c, ui('تنصيب', '⏳ بجيب كود ربط لـ +' + ph + '...\n*║* ثواني', 'sys'));
    let done = false;
    global.__waCodeHandlers.set(ph, async (code) => { done = true; await sendCode(c, ph, code); });
    const fail = async (why) => { if (done) return; done = true; global.__waCodeHandlers.delete(ph); await rep(c, ui('خطأ', why, 'error')); };
    try {
      await cP(ph, 0);
      setTimeout(() => { if (!done) fail('واتساب مردش في الوقت — غالباً الرقم عليه جهاز مرتبط أو الطلب مرفوض. اقفل الجلسة القديمة من الأجهزة المرتبطة وجرب تاني'); }, 28000);
    } catch (e) {
      console.log('[PAIR] err ' + e.message);
      await fail('واتساب رفض الطلب: ' + String(e.message).slice(0, 90));
    }
  }});

  // ===== 🖼️ بروفايل =====
  reg('بروفايل', { l: LV.U, rx: '🖼️', run: async (c) => {
    const _in = normalizeMessageContent(c.msg && c.msg.message) || (c.msg && c.msg.message) || {};
    const _ci = (_in.extendedTextMessage && _in.extendedTextMessage.contextInfo) || (_in.imageMessage && _in.imageMessage.contextInfo) || (_in.videoMessage && _in.videoMessage.contextInfo) || {};
    const _men = (_ci.mentionedJid || [])[0] || '';
    const _quo = _ci.participant || '';
    const _arg = String((c.args || [])[0] || '').replace(/[^\d]/g, '');
    const tgt = _arg.length >= 8 ? (_arg + '@s.whatsapp.net') : (_quo || _men || '');
    if (!tgt) return rep(c, ui('بروفايل', '🖼️ رد على رسالة، أو اعمل منشن، أو اكتب:\n.بروفايل 201012345678', 'sys'));
    try {
      const u = await c.sock.profilePictureUrl(tgt, 'image');
      if (!u) return rep(c, ui('بروفايل', 'مفيش صورة بروفايل لـ +' + n(tgt), 'sys'));
      const rr = await fetch(u, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(20000) });
      const bb = Buffer.from(await rr.arrayBuffer());
      if (!bb.length) return rep(c, ui('بروفايل', 'مفيش صورة بروفايل لـ +' + n(tgt), 'sys'));
      await c.sock.sendMessage(c.from, { image: bb, caption: '🖼️ *بروفايل* +' + n(tgt) }, c.msg ? { quoted: c.msg } : {});
      console.log('[PROFILE] sent jid=' + tgt + ' bytes=' + bb.length);
    } catch (e) { console.log('[PROFILE] err ' + e.message); await rep(c, ui('بروفايل', 'مفيش صورة بروفايل لـ +' + n(tgt), 'sys')); }
  }});

  // ===== ⚠️ التحذيرات =====
  const warnImg = (i) => { const f = path.join(C.mediaD, 'warn' + Math.min(3, Math.max(1, i)) + '.webp'); return fs.existsSync(f) ? f : null; };
  const addWarn = async (c, target) => {
    if (!c.isGroup || !target) return 0;
    if (isProtected(target, c.sock)) return 0;
    const g = c.from, t = n(target);
    DB.w = DB.w || {};
    DB.w[g] = DB.w[g] || {};
    DB.w[g][t] = (DB.w[g][t] || 0) + 1;
    const cnt = DB.w[g][t];
    sDB();
    const st = warnImg(cnt);
    try {
      if (st) await c.sock.sendMessage(g, { sticker: fs.readFileSync(st) }, c.msg ? { quoted: c.msg } : {});
      else await rep(c, ui('تحذير', '⚠️ تحذير ' + cnt + ' لـ @' + t, 'admin'));
    } catch (e) {}
    if (cnt >= 3) {
      const r = await kick(c, target);
      if (r.ok) { DB.w[g][t] = 0; sDB(); }
    }
    return cnt;
  };
  reg('تحذير', { l: LV.O, rx: '⚠️', run: async (c) => {
    if (!c.isGroup) return rep(c, ui('خطأ', 'للمجموعات بس', 'error'));
    const tr = gTJ(c);
    if (!tr) return rep(c, ui('خطأ', 'اعمل منشن أو رد على العضو', 'error'));
    const m = await gMta(c.sock, c.from);
    await addWarn(c, rTg(m, tr) || tr);
  }});

  // ===== 🎙️ مجال =====
  const majalFile = (ext) => path.join(C.mediaD, 'majal.' + ext);
  // mp3 من نفس المصدر (m4a أو ogg) — بيتعمل مرة واحدة وبيتكاش
  const majalMp3 = async () => {
    const m4a = majalFile('m4a'), ogg = majalFile('ogg'), mp3 = majalFile('mp3'), meta = majalFile('mp3.json');
    const src = fs.existsSync(m4a) ? m4a : (fs.existsSync(ogg) ? ogg : null);
    if (!src) return (fs.existsSync(mp3) && fs.statSync(mp3).size > 1000) ? mp3 : null;
    try {
      const ssz = fs.statSync(src).size, sname = path.basename(src);
      if (fs.existsSync(mp3) && fs.statSync(mp3).size > 1000) {
        try { const m = JSON.parse(fs.readFileSync(meta, 'utf8')); if (m && m.src === ssz && m.name === sname) { console.log('[MAJAL] mp3 cache hit bytes=' + fs.statSync(mp3).size); return mp3; } } catch (e) {}
      }
      const ok = await runCmd('ffmpeg -y -hide_banner -loglevel error -i "' + src + '" -vn -c:a libmp3lame -b:a 128k -ac 1 -ar 44100 -id3v2_version 3 "' + mp3 + '"', 90000);
      if (ok && fs.existsSync(mp3) && fs.statSync(mp3).size > 1000) {
        fs.writeFileSync(meta, JSON.stringify({ src: ssz, name: sname, at: new Date().toISOString() }));
        console.log('[MAJAL] mp3 built bytes=' + fs.statSync(mp3).size + ' from=' + sname);
        return mp3;
      }
      console.log('[MAJAL] mp3 build failed from=' + sname);
    } catch (e) { console.log('[MAJAL] mp3 err ' + e.message); }
    return null;
  };
  const majalEnsure = async () => {
    try {
      const m4a = majalFile('m4a'), ogg = majalFile('ogg'), meta = majalFile('meta.json');
      if (!fs.existsSync(m4a)) { console.log('[MAJAL] no source m4a, using committed files'); return; }
      const src = fs.statSync(m4a).size;
      let need = !fs.existsSync(ogg) || fs.statSync(ogg).size < 1000;
      if (!need) { try { const m = JSON.parse(fs.readFileSync(meta, 'utf8')); if (!m || m.src !== src) need = true; } catch (e) { need = true; } }
      if (!need) { console.log('[MAJAL] ogg ok bytes=' + fs.statSync(ogg).size + ' seconds=' + (global.__majalSecs || '?') + ' src=' + src); return; }
      const out = await runCmdOut('ffmpeg -y -hide_banner -i "' + m4a + '" -vn -c:a libopus -b:a 48k -ac 1 -ar 48000 "' + ogg + '"', 90000);
      const dm = String(out).match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
      const secs = dm ? Math.max(1, Math.round(Number(dm[1]) * 3600 + Number(dm[2]) * 60 + Number(dm[3]))) : 9;
      if (fs.existsSync(ogg) && fs.statSync(ogg).size > 1000) {
        fs.writeFileSync(meta, JSON.stringify({ seconds: secs, src: src, at: new Date().toISOString() }));
        global.__majalSecs = secs;
        console.log('[MAJAL] rebuilt ogg bytes=' + fs.statSync(ogg).size + ' seconds=' + secs + ' src=' + src);
      } else console.log('[MAJAL] rebuild failed: ' + String(out).slice(-160));
    } catch (e) { console.log('[MAJAL] ensure err ' + e.message); }
  };
  try { const _mm = JSON.parse(fs.readFileSync(majalFile('meta.json'), 'utf8')); if (_mm && _mm.seconds) global.__majalSecs = Number(_mm.seconds); } catch (e) {}
  const majalOgg = async () => {
    const m4a = majalFile('m4a'), ogg = majalFile('ogg');
    if (fs.existsSync(ogg) && fs.statSync(ogg).size > 1000) return ogg;
    if (!fs.existsSync(m4a)) return null;
    try {
      const ok = await runCmd('ffmpeg -y -hide_banner -loglevel error -i "' + m4a + '" -vn -c:a libopus -b:a 48k -ac 1 -ar 48000 "' + ogg + '"', 60000);
      if (ok && fs.existsSync(ogg) && fs.statSync(ogg).size > 1000) return ogg;
    } catch (e) {}
    return m4a;
  };
  reg('مجال', { l: LV.U, rx: '🎙️', run: async (c) => {
    if (!fs.existsSync(majalFile('m4a')) && !fs.existsSync(majalFile('ogg')) && !fs.existsSync(majalFile('mp3'))) return rep(c, ui('مجال', 'لسه مفيش مجال محفوظ 🎙️', 'sys'));
    // المسار الجديد: mp3 (أوديو لو صغير، ملف لو أكبر من حد واتساب)
    const mp3 = await majalMp3();
    if (mp3) {
      try {
        const q = c.msg ? { quoted: c.msg } : {};
        let sendBuf = fs.readFileSync(mp3);
        console.log('[MAJAL] send mp3 bytes=' + sendBuf.length + ' limit=' + WA_LIMIT + ' mime=audio/mpeg');
        if (sendBuf.length > WA_LIMIT) {
          const small = path.join(C.mediaD, 'majal_small.mp3');
          const ok2 = await runCmd('ffmpeg -y -hide_banner -loglevel error -i "' + mp3 + '" -vn -c:a libmp3lame -b:a 48k -ac 1 "' + small + '"', 600000);
          if (ok2 && fs.existsSync(small) && fs.statSync(small).size > 1000) { sendBuf = fs.readFileSync(small); console.log('[MAJAL] compressed bytes=' + sendBuf.length); }
        }
        if (sendBuf.length <= WA_LIMIT) {
          try { await c.sock.sendMessage(c.from, { audio: sendBuf, mimetype: 'audio/mpeg', fileName: 'majal.mp3' }, q); console.log('[MAJAL] mp3 audio sent'); return; }
          catch (e) { console.log('[MAJAL] mp3 audio err ' + e.message); }
        }
        await c.sock.sendMessage(c.from, { document: sendBuf, mimetype: 'audio/mpeg', fileName: 'majal.mp3' }, q);
        console.log('[MAJAL] mp3 document sent bytes=' + sendBuf.length);
        return;
      } catch (e) { console.log('[MAJAL] mp3 send err ' + e.message); }
    }
    // احتياطي: نفس المسار القديم (فويس ogg) — الأمر مايفشلش أبدًا
    const f = await majalOgg();
    if (!f) return rep(c, ui('خطأ', '❌ ملف المجال مش موجود.', 'error'));
    const isOgg = f.endsWith('.ogg');
    const mime = isOgg ? 'audio/ogg; codecs=opus' : 'audio/mp4';
    const q = c.msg ? { quoted: c.msg } : {};
    const buf = fs.readFileSync(f);
    const secs = Math.max(1, Math.round(Number(global.__majalSecs || 9)));
    console.log('[MAJAL] fallback voice file=' + path.basename(f) + ' bytes=' + buf.length + ' mime=' + mime);
    try {
      await c.sock.sendMessage(c.from, { audio: buf, mimetype: mime, ptt: true, seconds: secs }, q);
      console.log('[MAJAL] fallback ok');
    } catch (e) {
      console.log('[MAJAL ERR] ' + e.message);
      try { await c.sock.sendMessage(c.from, { document: buf, mimetype: mime, fileName: 'majal' + (isOgg ? '.ogg' : '.m4a') }, q); console.log('[MAJAL] fallback doc ok'); }
      catch (e2) { console.log('[MAJAL ERR2] ' + e2.message); await rep(c, ui('خطأ', '❌ فشل إرسال المجال.', 'error')); }
    }
  }});

  reg('اسبام', { l: LV.U, rx: '💣', run: async (c) => {
    let count, msg; const args = c.args;
    if (args.length === 0) return rep(c, ui('خطأ', 'اكتب: .اسبام <عدد> <الرسالة>', 'error'));
    const numMatch = String(args[0] || '').match(/^(\d+)$/);
    if (numMatch) { count = parseInt(numMatch[1]); msg = args.slice(1).join(' ').trim(); }
    if (!count || count < 1) return rep(c, ui('خطأ', 'العدد غير صالح', 'error'));
    if (!msg) return rep(c, ui('خطأ', 'اكتب الرسالة', 'error'));
    await rep(c, ui('إسبام', '🚀 بدء إرسال ' + count + ' رسالة...', 'sys'));
    for (let i = 0; i < count; i++) { try { await c.sock.sendMessage(c.from, { text: msg }); } catch (e) {} }
    await rep(c, ui('تم', '✅ خلصت ' + count + ' رسالة', 'success'));
  }});

  reg('صوت', { l: LV.U, rx: '🔊', run: async (c) => {
    const text = c.args.join(' '); if (!text) return rep(c, ui('خطأ', 'اكتب النص', 'error'));
    await rep(c, ui('جاري', 'جاري التحويل لصوت...', 'sys'));
    try {
        const res = await fetch('https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=ar&q=' + encodeURIComponent(text.substring(0, 200)), { headers: { 'User-Agent': 'Mozilla/5.0' } });
        if (!res.ok) throw new Error('فشل جلب الصوت');
        const mp3 = Buffer.from(await res.arrayBuffer());
        const tmpIn = path.join(C.mediaD, 'tts_' + Date.now() + '.mp3');
        const tmpOut = tmpIn.replace('.mp3', '.ogg');
        fs.writeFileSync(tmpIn, mp3);
        const okc = await runCmd('ffmpeg -y -hide_banner -loglevel error -i "' + tmpIn + '" -vn -c:a libopus -b:a 48k -ac 1 -ar 48000 "' + tmpOut + '"', 60000);
        try { fs.unlinkSync(tmpIn); } catch (e) {}
        if (okc && fs.existsSync(tmpOut) && fs.statSync(tmpOut).size > 500) {
          const _tb = fs.readFileSync(tmpOut); const _tr = await c.sock.sendMessage(c.from, { audio: _tb, mimetype: 'audio/ogg; codecs=opus', ptt: true }, c.msg ? { quoted: c.msg } : {}); console.log('[TTS] send file=' + path.basename(tmpOut) + ' bytes=' + _tb.length + ' mime=audio/ogg; codecs=opus ptt=true key=' + ((_tr && _tr.key && _tr.key.id) || ''));
          try { fs.unlinkSync(tmpOut); } catch (e) {}
        } else {
          await c.sock.sendMessage(c.from, { audio: mp3, mimetype: 'audio/mpeg' }, c.msg ? { quoted: c.msg } : {});
        }
    } catch (e) { await rep(c, ui('خطأ', e.message, 'error')); }
  }});

  reg('عرض', { l: LV.U, rx: '👁️', run: async (c) => {
    const q = c.msg && c.msg.message || {};
    const ci = q.extendedTextMessage?.contextInfo || q.imageMessage?.contextInfo || q.videoMessage?.contextInfo || q.audioMessage?.contextInfo;
    if (!ci || !ci.quotedMessage) {
      const _c2 = [...(global.__viewOnceCache || new Map()).entries()].filter(([k, v]) => v && v.chat === c.from && v.buffer && v.buffer.length).sort((a, b) => b[1].time - a[1].time);
      if (!_c2.length) return rep(c, '❌ مفيش رسالة عرض محفوظة في الشات ده — ابعت واحدة الأول أو رد على الرسالة');
      const last = _c2[0][1];
      try {
        const o0 = c.msg ? { quoted: c.msg } : {};
        if (last.type === 'imageMessage') await c.sock.sendMessage(c.from, { image: last.buffer }, o0);
        else if (last.type === 'videoMessage') await c.sock.sendMessage(c.from, { video: last.buffer, mimetype: 'video/mp4' }, o0);
        else await c.sock.sendMessage(c.from, { audio: last.buffer, mimetype: 'audio/ogg; codecs=opus', ptt: true }, o0);
        console.log('[VIEW] served latest from cache type=' + last.type + ' bytes=' + last.buffer.length + ' chat=' + c.from);
      } catch (e) { console.log('[VIEW] latest cache send failed: ' + e.message); await rep(c, '❌ مش قادر أبعت الملف'); }
      return;
    }
    const inner = ci.quotedMessage || {};
    const norm = normalizeMessageContent(inner) || inner;
    const vo = norm.viewOnceMessageV2?.message || norm.viewOnceMessageV2Extension?.message || norm.viewOnceMessage?.message || null;
    const pickMedia = (o) => { for (const t of ['imageMessage', 'videoMessage', 'audioMessage']) if (o && o[t]) return { type: t, media: o[t] }; return null; };
    const found = pickMedia(vo) || pickMedia(norm);
    if (!found) return rep(c, '❌ الرسالة دي مش صورة ولا فيديو ولا فويس');
    const isViewOnce = !!vo;
    const cached = global.__viewOnceCache.get(c.from + ':' + ci.stanzaId) || global.__viewOnceCache.get(ci.stanzaId);
    if (cached && cached.buffer && cached.buffer.length) {
      try {
        const opts0 = c.msg ? { quoted: c.msg } : {};
        if (cached.type === 'imageMessage') await c.sock.sendMessage(c.from, { image: cached.buffer }, opts0);
        else if (cached.type === 'videoMessage') await c.sock.sendMessage(c.from, { video: cached.buffer, mimetype: 'video/mp4' }, opts0);
        else await c.sock.sendMessage(c.from, { audio: cached.buffer, mimetype: 'audio/ogg; codecs=opus', ptt: true }, opts0);
        console.log('[VIEW] served from cache type=' + cached.type + ' bytes=' + cached.buffer.length + ' viewOnce=' + isViewOnce);
        return;
      } catch (e) { console.log('[VIEW] cache send failed: ' + e.message); }
    }
    try {
      const buf = await downloadMediaMessage({ message: { [found.type]: found.media } }, 'buffer', {}, { reuploadRequest: c.sock.updateMediaMessage });
      if (!buf || !buf.length) throw new Error('الملف مش متاح');
      const opts = c.msg ? { quoted: c.msg } : {};
      if (found.type === 'imageMessage') await c.sock.sendMessage(c.from, { image: buf }, opts);
      else if (found.type === 'videoMessage') await c.sock.sendMessage(c.from, { video: buf, mimetype: 'video/mp4' }, opts);
      else await c.sock.sendMessage(c.from, { audio: buf, mimetype: 'audio/ogg; codecs=opus', ptt: true }, opts);
      if (!isViewOnce) await rep(c, 'ℹ️ دي مش رسالة عرض لمرة واحدة، بعتلك الملف زي ما هو');
      console.log('[VIEW] resent type=' + found.type + ' viewOnce=' + isViewOnce + ' bytes=' + buf.length);
    } catch (e) {
      console.log('[VIEW] fail ' + e.message);
      const _c3 = [...(global.__viewOnceCache || new Map()).entries()].filter(([k, v]) => v && v.chat === c.from && v.buffer && v.buffer.length).sort((a, b) => b[1].time - a[1].time);
      if (_c3.length) {
        const last = _c3[0][1];
        try {
          const o1 = c.msg ? { quoted: c.msg } : {};
          if (last.type === 'imageMessage') await c.sock.sendMessage(c.from, { image: last.buffer }, o1);
          else if (last.type === 'videoMessage') await c.sock.sendMessage(c.from, { video: last.buffer, mimetype: 'video/mp4' }, o1);
          else await c.sock.sendMessage(c.from, { audio: last.buffer, mimetype: 'audio/ogg; codecs=opus', ptt: true }, o1);
          console.log('[VIEW] served latest after fail type=' + last.type + ' bytes=' + last.buffer.length + ' chat=' + c.from);
          return;
        } catch (e2) { console.log('[VIEW] latest fallback send failed: ' + e2.message); }
      }
      await rep(c, '❌ مش قادر أجيب الملف — ممكن انتهت صلاحيته');
    }
  }});

  const editImage = async (c, desc) => {
    const qm = getQuotedMedia(c.msg);
    if (!qm || (qm.type !== 'imageMessage' && qm.type !== 'stickerMessage')) return rep(c, '❌ رد على صورة أو ستيكر واكتب الوصف');
    const m0 = await rep(c, ui('تعديل', '🎨 بعدل الصورة...\n*║* ' + desc, 'sys'));
    const key = m0 && m0.key;
    const ed = (h, b) => editMsg(c.sock, c.from, key, ui('تعديل', h + (b ? '\n*║* ' + b : ''), 'sys'));
    const plain = async (msg) => { try { if (key) await editMsg(c.sock, c.from, key, '❌ ' + msg); else await c.sock.sendMessage(c.from, { text: '❌ ' + msg }); } catch (e) {} };
    const tmp = path.join(require('os').tmpdir(), 'edit_' + Date.now());
    const src = tmp + '.jpg';
    try {
      const buf = await downloadMediaMessage({ message: { [qm.type]: qm.media } }, 'buffer', {}, { reuploadRequest: c.sock.updateMediaMessage });
      if (!buf || !buf.length) throw new Error('الصورة مش متاحة');
      fs.writeFileSync(src, buf);
      const prompt = String(desc || '').trim() + ' — حافظ على نفس الوجه بدون أي تغيير في الملامح، غيّر التفاصيل المطلوبة فقط';
      const askWorker = async (file) => {
        const b64 = fs.readFileSync(file).toString('base64');
        const dataUrl = 'data:image/jpeg;base64,' + b64;
        let r = null, j = null;
        for (let att = 1; att <= 2; att++) {
          r = await fetch('https://boda-ai-api.pages.dev/', { method: 'POST', headers: { 'content-type': 'application/json', 'User-Agent': 'BodaCosmosBot/1.0' }, body: JSON.stringify({ image: dataUrl, prompt }), signal: AbortSignal.timeout(45000) });
          j = await r.json().catch(() => null);
          console.log('[EDIT] file=' + path.basename(file) + ' bytes=' + dataUrl.length + ' attempt=' + att + ' status=' + r.status + ' body=' + JSON.stringify(j || {}).slice(0, 140));
          if (r.status === 502 || r.status === 429) global.__editQuota = true;
          if (r.ok && j && j.image) return String(j.image);
          if (att === 1) await new Promise((res) => setTimeout(res, 700));
        }
        return null;
      };
      let out = null;
      for (const w of [1024, 768, 512]) {
        const small = tmp + '_' + w + '.jpg';
        const okFf = await runCmd(FF + ' -y -hide_banner -loglevel error -i "' + src + '" -vf "scale=w=' + w + ':h=-1:force_original_aspect_ratio=decrease" -q:v 3 "' + small + '"', 45000);
        console.log('[EDIT] downscale w=' + w + ' ok=' + okFf + ' size=' + (fs.existsSync(small) ? fs.statSync(small).size : 0));
        if (fs.existsSync(small) && fs.statSync(small).size > 3000) { out = await askWorker(small); }
        try { fs.unlinkSync(small); } catch (e) {}
        if (out) break;
        await ed('🎨 بعدل الصورة...', 'السيرفر رفض المقاس، بجرب أصغر');
      }
      if (!out) { await plain(global.__editQuota ? 'تعديل الصور خلص النهاردة، هيرجع بعد 2 بالليل بتوقيت القاهرة' : 'السيرفر مش قادر يعدل الصورة دلوقتي، جرب تانية بعد شوية'); return; }
      const b64 = out.split(',')[1] || '';
      await c.sock.sendMessage(c.from, { image: Buffer.from(b64, 'base64'), caption: '✅ تم التعديل\n' + String(desc).slice(0, 120) }, c.msg ? { quoted: c.msg } : {});
      await ed('✅ تم التعديل');
      console.log('[EDIT] ok outLen=' + b64.length);
    } catch (e) {
      console.log('[EDIT] fail ' + e.message);
      await plain(String(e.message).slice(0, 120));
    } finally { try { fs.unlinkSync(src); } catch (e) {} }
  };
  reg('عدل', { l: LV.U, rx: '🎨', run: async (c) => { const d = c.args.join(' ').trim(); if (!d) return rep(c, ui('خطأ', 'اكتب الوصف: .عدل خلي الصورة اوضح (ورد على الصورة)', 'error')); await editImage(c, d); }}, ['تعديل']);

  reg('ذكاء', { l: LV.U, rx: '🧠', run: async (c) => { const p = c.args.join(' ').trim(); if (!p) { global.__aiSet(c.senderJid, true); return rep(c, ui('AI', '🤖 وضع المحادثة اتفتح\nاكتب أي رسالة وأنا هرد عليك، والذاكرة محفوظة.\nللخروج: .خروج', 'sys')); } try { const t = await aiText(p); await rep(c, t ? ui('AI', t, 'sys') : ui('خطأ', AI_BUSY, 'error')); } catch (e) { await rep(c, ui('خطأ', 'فشل', 'error')); } } });

  const getTxt = (m) => { let x = m.message; if (!x) return ''; x = normalizeMessageContent(x) || x; return x.conversation || (x.extendedTextMessage && x.extendedTextMessage.text) || (x.imageMessage && x.imageMessage.caption) || (x.videoMessage && x.videoMessage.caption) || ''; };

  const autoCool = new Map();
  const coolOk = (k, ms) => { const l = autoCool.get(k) || 0; if (Date.now() - l < ms) return false; autoCool.set(k, Date.now()); return true; };
  const autoParticipate = async (c, t) => {
    const low = t.toLowerCase(), key = c.from;
    if (global.__aiOn && global.__aiOn(c.senderJid)) return;
    if (THANKS_WORDS.some((w) => low.includes(w)) && coolOk(key + ':t', 40000)) { await react(c, '🌹'); await rep(c, pick(['العفو يا ملك 😂', 'ارحم البوت شوية بدل الشكر ده 😂'])); return; }
    if (LAUGH_WORDS.some((w) => low.includes(w)) && coolOk(key + ':l', 55000)) { await react(c, '😂'); await rep(c, pick(['بتضحك على إيه يا كسمك.. إحنا في مأتم 😂', 'ههههه ارحم كسم البوت 😂']) + '\n\n🎭 *نكتة:*\n' + pick(DATA.jokes)); return; }
  };

  const hnd = async (s, msg, ph) => {
    try {
      if (!msg || !msg.message || !msg.key) return;
      const _originChat = msg.key.remoteJid;
      let f = _originChat;
      if (!f || f === 'status@broadcast') return;
      try { const _k = Object.keys(msg.message || {}); if (_k.some((x) => /viewOnce|ephemeral|documentWithCaption/i.test(x))) console.log('[RAW] jid=' + f + ' fromMe=' + !!(msg.key && msg.key.fromMe) + ' keys=' + _k.join(',') + ' inner=' + Object.keys(normalizeMessageContent(msg.message) || {}).join(',')); } catch (e) {}
      // Scope: self chat and groups act normally; a one-to-one chat with someone else acts only on
      // messages HE sends (fromMe), and only on explicit commands. Never on the other person's messages.
      let _foreignDM = false;
      if (!/@g\.us$/.test(f)) {
        const _cn = n(f), _alt = n(msg.key.remoteJidAlt || msg.key.senderPn || '');
        const _mine = new Set([n(ph), n((s.user && s.user.id) || ''), n((s.user && s.user.lid) || '')].filter(Boolean));
        if (global.__selfJids) for (const x of global.__selfJids) _mine.add(x);
        const _selfOk = _mine.has(_cn) || (_alt && _mine.has(_alt));
        if (!global.__chatSeen) global.__chatSeen = new Set();
        if (!global.__chatSeen.has(f)) { global.__chatSeen.add(f); console.log('[CHAT] jid=' + f + ' alt=' + (msg.key.remoteJidAlt || '-') + ' self=' + _selfOk + ' act=' + (_selfOk ? 'self' : (msg.key.fromMe ? 'commands-only' : 'never'))); }
        if (!_selfOk) _foreignDM = true;
      }
      const _fIn = f; f = resolveOut(s, f, msg); if (f !== _fIn) console.log('[JID] in=' + _fIn + ' out=' + f);

      // ViewOnce Cache
      const checkVO = msg.message?.viewOnceMessageV2?.message || msg.message?.viewOnceMessageV2Extension?.message || msg.message?.viewOnceMessage?.message || (msg.message?.imageMessage?.viewOnce ? msg.message : null) || (msg.message?.videoMessage?.viewOnce ? msg.message : null) || (msg.message?.audioMessage?.viewOnce ? msg.message : null);
      if (checkVO) {
        let voType = null, voMedia = null;
        for (const t of ['imageMessage','videoMessage','audioMessage']) {
          if (checkVO[t]) { voType = t; voMedia = checkVO[t]; break; }
        }
        if (voMedia) {
          try {
            const st = await downloadContentFromMessage(voMedia, voType.replace('Message', ''));
            let b = Buffer.from([]); for await (const ch of st) b = Buffer.concat([b, ch]);
            if (b.length) {
              const k1 = f + ':' + msg.key.id;
              global.__viewOnceCache.set(k1, { type: voType, buffer: b, time: Date.now(), chat: f });
              global.__viewOnceCache.set(msg.key.id, { type: voType, buffer: b, time: Date.now(), chat: f });
              const mine = [...global.__viewOnceCache.entries()].filter(([k, v]) => v.chat === f);
              if (mine.length > 10) { mine.sort((a, b2) => a[1].time - b2[1].time); for (const [k] of mine.slice(0, mine.length - 10)) global.__viewOnceCache.delete(k); }
              let tot = 0; for (const [, v] of global.__viewOnceCache) tot += v.buffer.length;
              if (tot > 60 * 1024 * 1024) { const all = [...global.__viewOnceCache.entries()].sort((a, b2) => a[1].time - b2[1].time); for (const [k] of all) { global.__viewOnceCache.delete(k); tot -= global.__viewOnceCache.get(k)?.buffer.length || 0; if (tot <= 50 * 1024 * 1024) break; } }
              console.log('[VO] cached ' + voType + ' ' + b.length + 'b chat=' + f + ' id=' + String(msg.key.id).slice(0, 12));
            }
          } catch (e) { console.log('VO Cache Err:', e.message); }
        }
      }

      const _inner = normalizeMessageContent(msg.message) || msg.message || {};
      const _real = !!(_inner.conversation || _inner.extendedTextMessage || _inner.imageMessage || _inner.videoMessage || _inner.audioMessage || _inner.documentMessage || _inner.stickerMessage || _inner.buttonsResponseMessage || _inner.listResponseMessage || _inner.templateButtonReplyMessage);
      if (_inner.protocolMessage || _inner.reactionMessage || _inner.editedMessage || _inner.pollUpdateMessage) return;
      if (_inner.senderKeyDistributionMessage && !_real) return;
      const iM = !!msg.key.fromMe;
      const _rawT = getTxt(msg);
      let t = cleanIn(_rawT);
      const _pnKey = msg.key.participantPn || msg.key.senderPn || '';
      let sJ = _pnKey || (iM ? (msg.key.participant || s.user?.id || f) : (msg.key.participant || f));
      console.log('[IN] chat=' + f + ' group=' + iG(f) + ' from=' + sJ + ' fromMe=' + iM + ' len=' + String(t || '').length + ' text=' + String(t || '').slice(0, 40).replace(/\n/g, ' ') + ' raw="' + escIn(_rawT).slice(0, 60) + '" norm="' + escIn(t).slice(0, 60) + '"');

      if (global.__awaitSong.has(sJ) && t) {
        const _k = (global.__awaitSong.get(sJ) || {}).kind || 'song';
        global.__awaitSong.delete(sJ);
        const _cx = { sock: s, from: f, msg, senderJid: sJ, isGroup: iG(f), args: [], cmdName: '' };
        await rep(_cx, ui('بحث', '📡 بمسح الرادار...', 'sys'));
        if (_k === 'quran') await sendQuran(_cx, t); else await sendMusic(_cx, t);
        return;
      }

      if (!t) return;
      try {
        const _plain = String(t).replace(/[*_~`]/g, '').replace(/\s+/g, ' ').trim();
        const _hit = DTRIG[nAr(_plain)];
        if (_hit && coolOk('dt:' + f, 25000)) { console.log('[DTRIG] chat=' + f + ' key=' + _plain); await rep({ sock: s, from: f, msg, senderJid: sJ, isGroup: isGrp, args: [], cmdName: '' }, _hit); return; }
      } catch (e) {}
      if (global.__guess && global.__guess.has(sJ) && t && !t.startsWith(C.prefix) && /^\d{1,3}$/.test(t.trim())) {
        const g = global.__guess.get(sJ); const n = parseInt(t.trim(), 10);
        g.t -= 1;
        if (n === g.n) { global.__guess.delete(sJ); return rep({ sock: s, from: f, msg, senderJid: sJ, isGroup: iG(f), args: [], cmdName: 'لعبة' }, ui('لعبة', '🎉 صح! الرقم كان ' + g.n, 'success')); }
        if (g.t <= 0) { global.__guess.delete(sJ); return rep({ sock: s, from: f, msg, senderJid: sJ, isGroup: iG(f), args: [], cmdName: 'لعبة' }, ui('لعبة', 'خلصت المحاولات — الرقم كان ' + g.n, 'error')); }
        return rep({ sock: s, from: f, msg, senderJid: sJ, isGroup: iG(f), args: [], cmdName: 'لعبة' }, ui('لعبة', (n < g.n ? '⬆️ أكبر' : '⬇️ أصغر') + ' — باقي ' + g.t + ' محاولات', 'sys'));
      }
      if (global.__fast && global.__fast.has(f) && t && !String(t).startsWith(C.prefix)) {
        const _fs = global.__fast.get(f);
        if (Date.now() - _fs.at < 60000) {
          const _dg = String(t).replace(/[^\d]/g, '');
          if (_dg === _fs.code) {
            global.__fast.delete(f);
            const _secs = ((Date.now() - _fs.at) / 1000).toFixed(1);
            console.log('[GAME] fast winner chat=' + f + ' sJ=' + n(sJ) + ' ms=' + (Date.now() - _fs.at));
            return rep({ sock: s, from: f, msg, senderJid: sJ, isGroup: iG(f), args: [], cmdName: 'اسرع' }, ui('اسرع', '🏆 الكسبان: @' + n(sJ) + '\n*║* كتب الكود في ' + _secs + ' ثانية', 'success'));
          }
        } else global.__fast.delete(f);
      }
      if (global.__auc && global.__auc.has(f) && t && !String(t).startsWith(C.prefix)) {
        const _a = global.__auc.get(f);
        const _raw = String(t).replace(/[^\d]/g, '');
        const _num = parseInt(_raw, 10);
        if (_num >= 1 && _num <= 100 && _raw.length <= 3) {
          _a.bids[n(sJ)] = _num;
          console.log('[GAME] auction bid chat=' + f + ' sJ=' + n(sJ) + ' v=' + _num + ' n=' + Object.keys(_a.bids).length);
          try { await s.sendMessage(f, { react: { text: '💰', key: { remoteJid: f, fromMe: !!(msg.key && msg.key.fromMe), id: msg.key.id } } }); } catch (e) {}
          return;
        }
      }
      if (global.__tq && global.__tq.has(f) && t && !String(t).startsWith(C.prefix)) {
        const _t = global.__tq.get(f);
        const _ans = nrmT(String(t).trim());
        const _idx = _t.q.o.findIndex((x) => nrmT(x) === nrmT(_t.q.a)) + 1;
        const _ok = (_ans === nrmT(_t.q.a)) || (_ans === String(_idx));
        const _who = n(sJ);
        if (_ok) {
          const _mine = _who === _t.teamA ? 'a' : (_who === _t.teamB ? 'b' : null);
          if (!_mine) return rep({ sock: s, from: f, msg, senderJid: sJ, isGroup: iG(f), args: [], cmdName: 'تحدي فريق' }, ui('تحدي فريق', 'الإجابة صح يا @' + _who + ' بس إنت مش في الفريقين 😄', 'sys'));
          if (_mine === 'a') _t.sa++; else _t.sb++;
          console.log('[GAME] teamquiz score chat=' + f + ' who=' + _who + ' team=' + _mine + ' a=' + _t.sa + ' b=' + _t.sb + ' round=' + _t.round);
          if (_t.round >= 3) {
            global.__tq.delete(f);
            const win = _t.sa === _t.sb ? null : (_t.sa > _t.sb ? _t.teamA : _t.teamB);
            return rep({ sock: s, from: f, msg, senderJid: sJ, isGroup: iG(f), args: [], cmdName: 'تحدي فريق' }, ui('تحدي فريق', '🏁 التحدي خلص\n*║* ' + _t.teamA + ': ' + _t.sa + '\n*║* ' + _t.teamB + ': ' + _t.sb + '\n*║* ' + (win ? 'الكسبان: ' + win + ' 🏆' : 'تعادل 🤝'), 'success'));
          }
          _t.round++;
          const _q = pick1(Q.quiz);
          _t.q = _q; _t.at = Date.now();
          return rep({ sock: s, from: f, msg, senderJid: sJ, isGroup: iG(f), args: [], cmdName: 'تحدي فريق' }, ui('تحدي فريق', '✅ صح يا @' + _who + '\n*║* ' + _t.teamA + ': ' + _t.sa + ' | ' + _t.teamB + ': ' + _t.sb + '\n\nجولة ' + _t.round + ' من 3\n' + _q.q + '\n' + _q.o.map((x, i) => (i + 1) + ') ' + x).join('\n'), 'sys'));
        }
      }
      if (global.__poll && global.__poll.has(f) && t && !String(t).startsWith(C.prefix)) {
        const _p = global.__poll.get(f);
        const _v = String(t).trim();
        if (/^[1-9]$/.test(_v) && parseInt(_v, 10) <= _p.opts.length) {
          _p.voters[n(sJ)] = parseInt(_v, 10) - 1;
          console.log('[GAME] poll vote chat=' + f + ' sJ=' + n(sJ) + ' opt=' + _v + ' total=' + Object.keys(_p.voters).length);
          try { await s.sendMessage(f, { react: { text: '🗳️', key: { remoteJid: f, fromMe: !!(msg.key && msg.key.fromMe), id: msg.key.id } } }); } catch (e) {}
          return;
        }
      }
      if (global.__chain && global.__chain.has(f) && t && !String(t).startsWith(C.prefix)) {
        const _c = global.__chain.get(f);
        if (Date.now() - _c.at < 180000) {
          const _w = nrmT(String(t).trim());
          if (/^[\u0600-\u06FF ]{2,20}$/.test(String(t).trim())) {
            if (_w.charAt(0) === _c.last) {
              _c.word = String(t).trim(); _c.last = _w.slice(-1); _c.n++; _c.at = Date.now();
              console.log('[GAME] chain ok chat=' + f + ' sJ=' + n(sJ) + ' n=' + _c.n + ' next=' + _c.last);
              return rep({ sock: s, from: f, msg, senderJid: sJ, isGroup: iG(f), args: [], cmdName: 'سلسلة' }, ui('سلسلة', '✅ تمام يا @' + n(sJ) + '\n*║* السلسلة: ' + _c.n + ' كلمة\n*║* اللي بعده بحرف: ' + _c.last, 'success'));
            }
            global.__chain.delete(f);
            console.log('[GAME] chain broken chat=' + f + ' sJ=' + n(sJ) + ' expected=' + _c.last + ' got=' + _w.charAt(0) + ' len=' + _c.n);
            return rep({ sock: s, from: f, msg, senderJid: sJ, isGroup: iG(f), args: [], cmdName: 'سلسلة' }, ui('سلسلة', '❌ السلسلة اتكسرت\n*║* كانت ماشية ' + _c.n + ' كلمة\n*║* الحرف المطلوب كان: ' + _c.last + '\n*║* ابدأوا من جديد بـ .سلسلة', 'error'));
          }
        } else global.__chain.delete(f);
      }
      if (global.__word && global.__word.has(f) && t && !String(t).startsWith(C.prefix)) {
        const _ws = global.__word.get(f);
        if (Date.now() - _ws.at < 180000) {
          const _g = nrmT(String(t).trim());
          if (_g === _ws.w || _g.replace(/^ال/, '') === _ws.w) {
            global.__word.delete(f);
            console.log('[GAME] word win chat=' + f + ' sJ=' + n(sJ));
            return rep({ sock: s, from: f, msg, senderJid: sJ, isGroup: iG(f), args: [], cmdName: 'كلمة' }, ui('كلمة', '🎉 صح! @' + n(sJ) + ' عرف الكلمة', 'success'));
          }
          _ws.tries -= 1;
          if (_ws.tries <= 0) {
            global.__word.delete(f);
            console.log('[GAME] word lost chat=' + f);
            return rep({ sock: s, from: f, msg, senderJid: sJ, isGroup: iG(f), args: [], cmdName: 'كلمة' }, ui('كلمة', 'خلصت المحاولات 😅\n*║* الكلمة كانت: ' + _ws.w, 'error'));
          }
          return rep({ sock: s, from: f, msg, senderJid: sJ, isGroup: iG(f), args: [], cmdName: 'كلمة' }, ui('كلمة', '❌ مش هي — باقي ' + _ws.tries + ' محاولات\n*║* تلميح: ' + _ws.hint, 'sys'));
        } else global.__word.delete(f);
      }
      if (global.__pick && global.__pick.has(sJ) && /^\d{1,2}$/.test(String(t).trim())) {
        const pk = global.__pick.get(sJ);
        if (Date.now() - pk.at < 180000) {
          const ix = parseInt(String(t).trim(), 10);
          const nm2 = pk.list[ix - 1];
          global.__pick.delete(sJ);
          if (nm2 && cmds.has(nm2)) { console.log('[PICK] sJ=' + n(sJ) + ' -> ' + nm2); t = C.prefix + nm2; }
        } else global.__pick.delete(sJ);
      }
      if ((global.__aiOn && global.__aiOn(sJ)) && !t.startsWith(C.prefix)) { await aiChatTurn({ sock: s, from: f, msg, senderJid: sJ, isGroup: iG(f), args: [], cmdName: '' }, t); return; }
      if (global.__quiz && global.__quiz.has(f) && !t.startsWith(C.prefix)) {
        const _q = global.__quiz.get(f); global.__quiz.delete(f);
        await rep({ sock: s, from: f, msg, senderJid: sJ, isGroup: iG(f), args: [], cmdName: 'كويز' }, ui('كويز', '✅ الإجابة الصح: ' + _q.a, 'success'));
        return;
      }
      if (iM) {
        if (global.__botSentMap.has(msg.key.id)) return;
        const _nt = nrmT(t).slice(0, 200);
        if (_nt && !String(t).startsWith(C.prefix) && global.__botSentText && global.__botSentText.has(_nt)) return;
        if (String(t).indexOf('𝗩𝗔𝗟𝗢𝗥𝗔𝗡𝗧 𝗖𝗢𝗦𝗠𝗢𝗦') >= 0 || String(t).indexOf('𝐵𝑜𝑑𝑎') >= 0 && String(t).indexOf('Cosmos') >= 0) return;
        if (global.__botSentText) { for (const [k, ts] of global.__botSentText) { if (Date.now() - ts > 600000) global.__botSentText.delete(k); } }
      }
      
      const isGrp = iG(f);
      const ctx = { sock: s, msg, from: f, origin: _originChat, senderJid: sJ, args: [], cmdName: '', isGroup: isGrp };
      let isCmd = false, fW = '';
      if (t.startsWith(C.prefix)) {
        const p = t.replace(/^[^a-zA-Z0-9\u0600-\u06FF]+/, '').trim().split(/\s+/);
        for (let i = Math.min(4, p.length); i >= 1; i--) {
            const candidate = nT(p.slice(0, i).join(' '));
            if (cmds.has(candidate)) { fW = candidate; ctx.args = p.slice(i).map(digitsToAscii); ctx.cmdName = fW; isCmd = true; break; }
        }
      }

      console.log('[IN] dispatch chat=' + f + ' group=' + iG(f) + ' isCmd=' + isCmd + ' cmd=' + fW + ' prefixed=' + String(t || '').startsWith(C.prefix));
      if (global.__banter && global.__banter.jid === f && !isCmd && !(msg && msg.key && msg.key.fromMe)) {
        if (Date.now() > global.__banter.until) { global.__banter = null; console.log('[BANTER] window closed, stopped'); return; }
        try { await global.__banterReply(s, f, t || ''); } catch (e) { console.log('[BANTER] err ' + e.message); }
        return;
      }
      if (_foreignDM && !isCmd) return;
      if (isCmd && fW !== nT('نشط') && DB.g && DB.g[f] && DB.g[f].mute && !isOwnerJid(sJ)) { console.log('[MUTE] ignored chat=' + f + ' cmd=' + fW); return; }
      if (!isCmd && t && t.startsWith(C.prefix) && getQuotedMedia(msg)) {
        const _d = t.replace(/^[^a-zA-Z0-9\u0600-\u06FF]+/, '').trim();
        if (_d) { console.log('[EDIT] fallback desc=' + _d.slice(0, 40)); await editImage({ sock: s, from: f, msg, senderJid: sJ, isGroup: iG(f), args: [], cmdName: 'عدل' }, _d); return; }
      }

      if (!isCmd && t && t.startsWith(C.prefix)) {
        const body = t.replace(/^[^a-zA-Z0-9\u0600-\u06FF]+/, '').trim();
        const first = (body.split(/\s+/)[0] || '').trim();
        const sug = first ? _sug(first) : [];
        if (sug.length) {
          global.__pick = global.__pick || new Map();
          global.__pick.set(sJ, { list: sug, at: Date.now() });
          let m2 = '🤔 الأمر «' + first + '» مش موجود\n\nيمكن تقصد:\n';
          sug.forEach((x, i) => { m2 += (i + 1) + '. ' + C.prefix + x + (DESC[x] ? ' — ' + DESC[x] : '') + '\n'; });
          m2 += '\nاكتب الرقم بس عشان أنفذه، أو ' + C.prefix + 'اوامر للقائمة';
          console.log('[SUGGEST] chat=' + f + ' q=' + first + ' -> ' + sug.join(','));
          await rep({ sock: s, from: f, msg, senderJid: sJ, isGroup: isGrp, args: [], cmdName: '' }, m2);
          return;
        }
      }

      if (isCmd) {
        const cmd = cmds.get(fW); if (!cmd) return;
        try { react(ctx, cmd.rx || '🌌'); } catch (e) {}
        try { DB.u = DB.u || {}; const uk = n(sJ); DB.u[uk] = DB.u[uk] || {}; DB.u[uk].c = (DB.u[uk].c || 0) + 1; DB.g = DB.g || {}; DB.g[f] = DB.g[f] || {}; DB.g[f].c = DB.g[f].c || {}; DB.g[f].c[fW] = (DB.g[f].c[fW] || 0) + 1; if (Math.random() < 0.05) sDB(); } catch (e) {}
        if (cmd.l && cmd.l > LV.U) {
          const _nm = n(sJ);
          let _ok = isOwnerJid(sJ);
          if (!_ok && cmd.l === LV.A && isGrp) { try { _ok = iA(await gMta(s, f), sJ); } catch (e) {} }
          if (!_ok) { console.log('[GATE] blocked cmd=' + fW + ' sender=' + sJ + ' level=' + cmd.l + ' group=' + isGrp + ' self=' + [...(global.__selfJids || [])].join('|')); return; }
        }
        if (cmd.rx) { try { s.sendMessage(f, { react: { text: cmd.rx, key: msg.key } }).catch(() => {}); } catch (e) {} }
        try { await cmd.run(ctx); } catch (err) { console.log('[CMD ERR] ' + fW + ': ' + err.message + ' | ' + String(err.stack || '').split('\n').slice(0, 3).join(' ~ ')); }
        return;
      }

      if (isGrp) {
        const g = DB.g[f];
        const _cg = gc.get(f);
        const _meta = (_cg && Date.now() - _cg.a < 300000) ? _cg.m : await gMta(s, f);
        const _isAdmin = iA(_meta, sJ) || isProtected(sJ, s);
        if (g && g.linkProt && !_isAdmin && /https?:\/\/|chat\.whatsapp|wa\.me/i.test(t)) {
            try { await s.sendMessage(f, { delete: msg.key }); } catch (e) {}
            await addWarn({ sock: s, from: f, msg, senderJid: sJ, isGroup: isGrp, args: [], cmdName: '' }, sJ);
            return;
        }
        if (g && g.profProt && !_isAdmin && _hardTest(t)) {
            try { await s.sendMessage(f, { delete: msg.key }); } catch (e) {}
            await addWarn({ sock: s, from: f, msg, senderJid: sJ, isGroup: isGrp, args: [], cmdName: '' }, sJ);
            return;
        }
      }
      if (!iM && t && !t.startsWith(C.prefix)) await autoParticipate(ctx, t);
    } catch (e) { console.log('[ERR] ' + C.name + ':', e.message); }
  };

  // numbers the owner has told us never to message again
  global.__blocked = global.__blocked || new Set(['201116130855', '201116130855@s.whatsapp.net', '201116130855@c.us']);
  const isBlockedTarget = (jid) => { try { const p2 = String(jid || '').split('@')[0].replace(/[^0-9]/g, ''); return global.__blocked.has(p2) || global.__blocked.has(String(jid || '')); } catch (e) { return false; } };
  const wrap = (s) => { const o = s.sendMessage.bind(s); s.sendMessage = async (...a) => {
    if (isBlockedTarget(a[0])) { console.log('[BLOCKED] suppressed send jid=' + a[0] + ' kind=' + (() => { try { return Object.keys(a[1] || {}).filter((k) => k !== 'quoted').slice(0, 2).join('+') || '?'; } catch (e) { return '?'; } })()); return { key: { id: 'blocked-' + Date.now(), remoteJid: a[0], fromMe: true } }; }
    const _kind = (() => { try { const p = a[1] || {}; return Object.keys(p).filter((k) => k !== 'quoted').slice(0, 2).join('+') || '?'; } catch (e) { return '?'; } })();
    if (Date.now() < (global.__restrictUntil || 0) && isForeignChat(a[0], s)) { console.log('[RESTRICTED] suppressed jid=' + a[0] + ' kind=' + _kind); return { key: { id: 'restricted-' + Date.now(), remoteJid: a[0], fromMe: true } }; }
    try {
      const r = await o(...a);
      if (r && r.key && r.key.id) global.__botSentMap.set(r.key.id, Date.now());
      console.log('[OUT] ok jid=' + a[0] + ' kind=' + _kind + ' key=' + ((r && r.key && r.key.id) || ''));
      try { if (r && r.key && r.key.id) { global.__sentAt = global.__sentAt || new Map(); global.__sentAt.set(r.key.id, Date.now()); if (global.__sentAt.size > 400) global.__sentAt.delete(global.__sentAt.keys().next().value); } } catch (e) {}
      try { const p0 = a[1] || {}; const tx = p0.text || p0.caption || ''; if (tx) { global.__botSentText = global.__botSentText || new Map(); global.__botSentText.set(nrmT(String(tx)).slice(0, 200), Date.now()); } } catch (e) {}
      return r;
    } catch (e) { console.log('[OUT] FAIL jid=' + a[0] + ' kind=' + _kind + ' err=' + String(e && e.message).slice(0, 120)); throw e; }
  }; return s; };

  const ART_DIR = path.join(__dirname, 'assets', 'cmdimg');
  global.__artCache = global.__artCache || new Map();
  global.__sendArt = (sock, jid, cmd) => {
    try {
      let buf = global.__animeMap && global.__animeMap.get(cmd);
      let src = 'anime-mem';
      if (!buf) {
        const afp = path.join(__dirname, 'assets', 'anime', cmd + '.jpg');
        if (fs.existsSync(afp)) { buf = global.__artCache.get('a:' + cmd) || fs.readFileSync(afp); src = 'anime-file'; }
      }
      if (!buf) {
        const fp = path.join(ART_DIR, cmd + '.jpg');
        if (!fs.existsSync(fp)) { console.log('[ART] missing cmd=' + cmd); return null; }
        buf = global.__artCache.get(cmd) || fs.readFileSync(fp);
        src = 'emblem';
      }
      if (global.__artCache.size > 80) global.__artCache.delete(global.__artCache.keys().next().value);
      global.__artCache.set(src === 'anime-file' ? 'a:' + cmd : cmd, buf);
      const t0 = Date.now();
      sock.sendMessage(jid, { image: buf, caption: '' }).then((r) => console.log('[ART] sent cmd=' + cmd + ' src=' + src + ' bytes=' + buf.length + ' ms=' + (Date.now() - t0) + ' key=' + ((r && r.key && r.key.id) || ''))).catch((e) => console.log('[ART] err cmd=' + cmd + ' ' + e.message));
      return true;
    } catch (e) { console.log('[ART] fail ' + e.message); return null; }
  };
  const cP = async (ph, idx) => {
    global.__pairSockets = global.__pairSockets || new Map();
    const _ps0 = global.__pairSockets.get(ph);
    if (_ps0 && _ps0.__alive && !_ps0.__paired) {
      const _age = Date.now() - (_ps0.__madeAt || 0);
      if (_age < 90000) {
        console.log('[PAIR] reusing live pairing socket for +' + ph + ' age=' + Math.round(_age / 1000) + 's — requesting a fresh code on it');
        setTimeout(async () => {
          try {
            const code = await _ps0.requestPairingCode(ph);
            logOK('[' + C.name + '] [' + ph + ']: ' + code);
            const _h = global.__waCodeHandlers && global.__waCodeHandlers.get(ph);
            if (_h) { global.__waCodeHandlers.delete(ph); try { _h(code); } catch (e) {} }
            else if (global.__tgCodeCallback) global.__tgCodeCallback(ph, code);
          } catch (e) { console.log('[PAIR] reuse requestPairingCode failed: ' + e.message); }
        }, 1200);
        return _ps0;
      }
      console.log('[PAIR] killing stale pairing socket for +' + ph + ' age=' + Math.round(_age / 1000) + 's (no code issued)');
      try { _ps0.__alive = false; } catch (e) {}
      try { _ps0.ev.removeAllListeners(); } catch (e) {}
      try { _ps0.end(undefined); } catch (e) {}
      try { global.__pairSockets.delete(ph); } catch (e) {}
    }
    try {
      if (socks.has(ph)) { const _o=socks.get(ph); try{_o.__dead=true}catch(e){} try{_o.ev.removeAllListeners()}catch(e){} try{_o.end()}catch(e){} socks.delete(ph); }
      const sp = path.join(__dirname, C.sessionDir, 'main_' + ph);
      let state, saveCreds;
      if (REDIS) {
        try {
          const hasCreds = await REDIS.get('cosmos:' + ph + ':creds');
          if (!hasCreds) {
            if (global.__noRestore && global.__noRestore.has(ph)) console.log('[PAIR] skipping restore for +' + ph + ' (explicit fresh pairing)');
            else { const ok = await restoreSession(ph); if (ok) logOK('[backup] session restored from repo for +' + ph); }
          }
        } catch (e) { logWarn('restore failed: ' + e.message); }
        const rs = await useRedisAuthState(REDIS, 'cosmos:' + ph + ':');
        state = rs.state; saveCreds = rs.saveCreds;
        logOK('[redis] session loaded for +' + ph + ' registered=' + !!state.creds.registered);
      } else {
        if (!fs.existsSync(sp)) fs.mkdirSync(sp, { recursive: !0 });
        const ms = await useMultiFileAuthState(sp);
        state = ms.state; saveCreds = ms.saveCreds;
      }
      const { version } = await fetchLatestWaWebVersion();
      logStart('BOOTING ' + C.name + ' [' + ph + ']');
      const sock = wrap(makeWASocket({ version, logger: pino({ level: 'silent' }), auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, pino({ level: 'silent' })) }, printQRInTerminal: !1, browser: C.browser, connectTimeoutMs: 60000, keepAliveIntervalMs: 30000, qrTimeout: 600000, emitOwnEvents: !0, syncFullHistory: !0, shouldSyncHistoryMessage: () => true, markOnlineOnConnect: !1, fireInitQueries: !0, cachedGroupMetadata: async (j) => { try { return await sock.groupMetadata(j); } catch (e) { return undefined; } } }));
      sock.ev.on('creds.update', saveCreds);
      const cacheVO = async (m, f) => {
        try {
          const inner = m.message && (m.message.viewOnceMessageV2?.message || m.message.viewOnceMessageV2Extension?.message || m.message.viewOnceMessage?.message || (m.message.imageMessage?.viewOnce ? m.message : null) || (m.message.videoMessage?.viewOnce ? m.message : null) || (m.message.audioMessage?.viewOnce ? m.message : null));
          if (!inner) return;
          let voType = null, voMedia = null;
          for (const t of ['imageMessage', 'videoMessage', 'audioMessage']) { if (inner[t]) { voType = t; voMedia = inner[t]; break; } }
          if (!voMedia) return;
          const k1 = f + ':' + m.key.id;
          if (global.__viewOnceCache.has(k1)) return;
          const st = await downloadContentFromMessage(voMedia, voType.replace('Message', ''));
          let b = Buffer.from([]); for await (const ch of st) b = Buffer.concat([b, ch]);
          if (!b.length) return;
          const _jids = new Set([f]);
          try { const _r = resolveOut(sock, f, m); if (_r) _jids.add(_r); } catch (e) {}
          for (const _j of _jids) {
            global.__viewOnceCache.set(_j + ':' + m.key.id, { type: voType, buffer: b, time: Date.now(), chat: _j });
            global.__viewOnceCache.set(m.key.id, { type: voType, buffer: b, time: Date.now(), chat: _j });
          }
          const mine = [...global.__viewOnceCache.entries()].filter(([k, v]) => v.chat === f);
          if (mine.length > 10) { mine.sort((a, b2) => a[1].time - b2[1].time); for (const [k] of mine.slice(0, mine.length - 10)) global.__viewOnceCache.delete(k); }
          let tot = 0; for (const [, v] of global.__viewOnceCache) tot += v.buffer.length;
          if (tot > 60 * 1024 * 1024) { const all = [...global.__viewOnceCache.entries()].sort((a, b2) => a[1].time - b2[1].time); for (const [k] of all) { global.__viewOnceCache.delete(k); tot -= global.__viewOnceCache.get(k)?.buffer.length || 0; if (tot <= 50 * 1024 * 1024) break; } }
          console.log('[VO] cached ' + voType + ' ' + b.length + 'b chat=' + f + ' id=' + String(m.key.id).slice(0, 12));
        } catch (e) { console.log('[VO] cache err ' + e.message); }
      };
      global.__cacheVO = cacheVO;
      sock.ev.on('messages.update', (arr) => { for (const x of arr || []) { try { const st = x.update && x.update.status; if (st === undefined || st === null) continue; try { const sp = (x.update && x.update.messageStubParameters) || []; const j = JSON.stringify(sp); if (st === 0 && (j.indexOf('463') >= 0 || /restrict/i.test(j))) markRestricted((x.key && x.key.remoteJid) || '', (x.key && x.key.id) || ''); } catch (e) {} const id = (x.key && x.key.id) || ''; const t0 = global.__sentAt && global.__sentAt.get(id); console.log('[RCV] id=' + id + ' chat=' + ((x.key && x.key.remoteJid) || '') + ' status=' + st + ' ms=' + (t0 ? Date.now() - t0 : '?') + (st === 0 ? ' detail=' + JSON.stringify(x.update).slice(0, 400) : '')); } catch (e) {} } });
      sock.ev.on('message-receipt.update', (arr) => { for (const x of arr || []) { try { const id = (x.key && x.key.id) || ''; const t0 = global.__sentAt && global.__sentAt.get(id); console.log('[RCPT] id=' + id + ' chat=' + ((x.key && x.key.remoteJid) || '') + ' type=' + ((x.receipt && x.receipt.type) || '') + ' ts=' + ((x.receipt && x.receipt.receiptTimestamp) || '') + ' ms=' + (t0 ? Date.now() - t0 : '?')); } catch (e) {} } });
      sock.ev.on('messaging-history.set', (h) => { try { const _c = (h && h.chats) || [], _m = (h && h.messages) || []; console.log('[SYNC] history chats=' + _c.length + ' msgs=' + _m.length + ' latest=' + !!(h && h.isLatest) + ' syncType=' + String((h && h.syncType) || '')); } catch (e) {} });
      sock.ev.on('groups.upsert', (g) => { try { const a = g || []; console.log('[GROUPS] upsert n=' + a.length + ' ' + a.slice(0, 3).map((x) => x.subject).join(' | ')); } catch (e) {} });
      sock.ev.on('groups.update', (g) => { try { console.log('[GROUPS] update n=' + ((g && g.length) || 0)); } catch (e) {} });
      socks.set(ph, sock);
      let pR = !1;
      const _rcSchedule = (ph2, idx2, ms) => {
        global.__rcTimers = global.__rcTimers || new Map();
        if (global.__rcTimers.has(ph2)) { console.log('[RC] skip: timer already pending for +' + ph2); return; }
        const t = setTimeout(() => { try { global.__rcTimers.delete(ph2); } catch (e) {} cP(ph2, idx2); }, ms);
        global.__rcTimers.set(ph2, t);
        console.log('[RC] scheduled +' + ph2 + ' in ' + Math.round(ms / 1000) + 's');
      };
      sock.ev.on('connection.update', async (upd) => {
        if (sock.__dead) return;
        const { connection, lastDisconnect, qr, receivedPendingNotifications, isOnline } = upd;
        if (typeof receivedPendingNotifications !== 'undefined' || typeof isOnline !== 'undefined') console.log('[SYNC] appstate pending=' + String(!!receivedPendingNotifications) + ' online=' + String(!!isOnline));
        if (qr && !state.creds.registered) { global.__pairSockets.set(ph, sock); sock.__alive = true; sock.__madeAt = sock.__madeAt || Date.now(); }
        if (qr && !state.creds.registered && global.__qrMode && global.__qrMode.has(ph)) { global.__qrState = { ph: ph, qr: String(qr), at: Date.now(), n: (((global.__qrState && global.__qrState.ph === ph) ? (global.__qrState.n || 0) : 0) + 1) }; console.log('[QR] ph=' + ph + ' n=' + global.__qrState.n + ' len=' + String(qr).length); }
        else if (qr && !state.creds.registered && !(global.__pairIntent && global.__pairIntent.has(ph))) { console.log('[PAIR] QR shown but no explicit link request for +' + ph + ' — no code minted'); }
        else if (qr && !state.creds.registered && !pR && global.__pairIntent && global.__pairIntent.has(ph)) { pR = !0; setTimeout(async () => { try { const code = await sock.requestPairingCode(ph); logOK('[' + C.name + '] [' + ph + ']: ' + code); if (global.__tgCodeCallback) global.__tgCodeCallback(ph, code); const _h = global.__waCodeHandlers && global.__waCodeHandlers.get(ph); if (_h) { global.__waCodeHandlers.delete(ph); try { _h(code); } catch (e2) {} } } catch (e) { pR = !1; console.log('[PAIR] requestPairingCode failed: ' + String(e && e.message).slice(0,160)); } }, 4000); }
        if (connection === 'open') { try { const _ps = global.__pairSockets.get(ph); if (_ps) _ps.__paired = true; } catch (e) {} logOK(C.name + ' ' + ph + ' CONNECTED'); try { global.__lastBak = global.__lastBak || 0; if (Date.now() - global.__lastBak > 60000) { global.__lastBak = Date.now(); backupNow().then(() => console.log('[BAK] saved right after connect +' + ph)).catch((e) => console.log('[BAK] after-connect failed ' + e.message)); } } catch (e) {} try { console.log('[SELF] ph=' + ph + ' id=' + n((sock.user && sock.user.id) || '') + ' lid=' + n((sock.user && sock.user.lid) || '') + ' name=' + String((sock.user && sock.user.name) || '')); } catch (e) {} global.__selfJids = global.__selfJids || new Set(); try { if (sock.user) { if (sock.user.id) global.__selfJids.add(n(sock.user.id)); if (sock.user.lid) global.__selfJids.add(n(sock.user.lid)); } } catch (e) {} global.__reconnMap.set(ph, 0); global.__activeBots.set(ph, { sock, name: C.name, phone: ph }); setTimeout(async () => { try { const gs = await sock.groupFetchAllParticipating(); const arr = Object.values(gs || {}); console.log('[GROUPS] participating n=' + arr.length + ' ' + arr.slice(0, 8).map((x) => x.subject).join(' | ')); } catch (e) { console.log('[GROUPS] fetch err ' + e.message); } }, 8000); const ow = global.__tgLinkOwner.get(ph); if (ow && global.__tgSend) { global.__tgSend(ow, '✅ <b>تم الربط</b>\n📱 <code>+' + ph + '</code>'); global.__tgLinkOwner.delete(ph); } }
        if (connection === 'close') { if (socks.get(ph) !== sock) return; try { global.__lastBak = global.__lastBak || 0; if (Date.now() - global.__lastBak > 60000) { global.__lastBak = Date.now(); backupNow().then(() => console.log('[BAK] saved after close +' + ph)).catch(() => {}); } } catch (e) {} const cc = lastDisconnect?.error?.output?.statusCode; global.__pairLast = { ph: ph, code: cc, msg: String(lastDisconnect?.error?.message || '').slice(0, 200), at: new Date().toISOString(), registered: !!(state.creds && state.creds.registered) }; console.log('[WA] close ph=' + ph + ' code=' + cc + ' registered=' + !!(state.creds && state.creds.registered) + ' msg=' + String(lastDisconnect?.error?.message || '').slice(0, 120)); try { const _ps = global.__pairSockets.get(ph); if (_ps) _ps.__alive = false; } catch (e) {} global.__activeBots.delete(ph); const _rc=(global.__reconnMap.get(ph)||0)+1; global.__reconnMap.set(ph,_rc); if (stop) return; if (cc === DisconnectReason.loggedOut || cc === 401) { console.log('[WA] session invalidated for +' + ph + ' code=' + cc + ' attempt=' + _rc + ' — going idle, no retry'); try { (async () => { if (REDIS) { const _ks = await REDIS.keys('cosmos:' + ph + ':*'); for (const _k of _ks) await REDIS.del(_k); console.log('[WA] cleared ' + _ks.length + ' dead session keys for +' + ph + ' so a re-link starts clean'); } global.__noRestore = global.__noRestore || new Set(); global.__noRestore.add(ph); })(); } catch (e) {} global.__waInvalid = global.__waInvalid || new Set(); const first = !global.__waInvalid.has(ph); global.__waInvalid.add(ph); if (first) { try { if (global.__tgSend && global.__tgOwner) global.__tgSend(global.__tgOwner, '⚠️ واتساب فصل جلسة +' + ph + ' (كود ' + cc + ').\nاربط من جديد: من لوحة تليجرام ← إضافة رقم، أو استخدم زرار الربط.'); } catch (e) {} } console.log('[WA] idle: no reconnect, no QR, no pairing request for +' + ph + ' until someone links it deliberately'); return; } if (cc === 515) { console.log('[WA] 515 restart-required for +' + ph + ' — restarting the socket now'); _rcSchedule(ph, idx, 800); return; }
          if (!state.creds.registered) return; _rcSchedule(ph, idx, Math.min(5000 * Math.pow(1.6, Math.min(_rc, 8)), 120000)); }
      });
      sock.ev.on('messages.upsert', global.__onUpsert = async ({ messages, type }) => {
        if (sock.__dead) return;
        try {
          for (const _m of messages || []) {
            if (!_m || !_m.key || !_m.key.fromMe || !_m.message) continue;
            const _im = _m.message.imageMessage || (_m.message.extendedTextMessage && null);
            if (_im && typeof _im.caption === 'string') console.log('[CAPECHO] id=' + String(_m.key.id).slice(0, 12) + ' caption_len=' + _im.caption.length);
            const _tx = _m.message.extendedTextMessage && _m.message.extendedTextMessage.text;
            if (_tx) console.log('[TXECHO] id=' + String(_m.key.id).slice(0, 12) + ' text_len=' + _tx.length);
          }
        } catch (e) {} for (const m of messages || []) { try { const j = (m.key && m.key.remoteJid) || ''; console.log('[UPSERT] type=' + type + ' jid=' + j + ' isGroup=' + /@g\.us$/.test(j) + ' fromMe=' + !!(m.key && m.key.fromMe) + ' id=' + ((m.key && m.key.id) || '').slice(0, 18) + ' ts=' + (m.messageTimestamp || '') + ' stub=' + (m.messageStubType || 0) + ' hasMsg=' + !!m.message); if (!m.message || m.messageStubType === 2) { console.log('[UPSERT] undecryptable jid=' + j + ' id=' + ((m.key && m.key.id) || '').slice(0, 18) + ' stub=' + (m.messageStubType || 0)); try { const _id = (m.key && m.key.id) || ''; const _fm = !!(m.key && m.key.fromMe); const _okChat = j && !/@broadcast|@newsletter/.test(j) && (/@g\.us$/.test(j) || (global.__selfJids && (global.__selfJids.has(n(j)) || [...global.__selfJids].some((x) => j.indexOf(x) === 0)))); if (_id && _fm && _okChat) { global.__pdoReq = global.__pdoReq || new Map(); const _now = Date.now(); for (const [_k, _t] of global.__pdoReq) if (_now - _t > 60000) global.__pdoReq.delete(_k); if (!global.__pdoReq.has(_id) && global.__pdoReq.size < 6) { global.__pdoReq.set(_id, _now); console.log('[PDO] request resend id=' + _id + ' chat=' + j); sock.requestPlaceholderResend(m.key).then((r) => console.log('[PDO] result id=' + _id + ' r=' + String(r))).catch((e) => console.log('[PDO] err ' + e.message)); } } } catch (e) { console.log('[PDO] fail ' + e.message); } } else if (m.messageStubType) console.log('[UPSERT] control jid=' + j + ' stub=' + m.messageStubType); } catch (e) {} } for (const m of messages || []) { try { const _f0 = (m.key && m.key.remoteJid) || ''; if (!m.message || !_f0 || /@broadcast|@newsletter/.test(_f0)) continue; const _keys = Object.keys(m.message); const _inn = normalizeMessageContent(m.message) || m.message; const _med = ['imageMessage','videoMessage','audioMessage'].find((t) => _inn[t]) || '-'; const _voFlag = !!(_inn.imageMessage && _inn.imageMessage.viewOnce) || !!(_inn.videoMessage && _inn.videoMessage.viewOnce) || !!(_inn.audioMessage && _inn.audioMessage.viewOnce); const _voWrap = _keys.some((k) => /viewOnce/i.test(k)); if (_med !== '-' || _voWrap) console.log('[MSGKEYS] type=' + type + ' jid=' + _f0 + ' fromMe=' + !!(m.key && m.key.fromMe) + ' keys=' + _keys.join(',') + ' inner=' + Object.keys(_inn).join(',') + ' med=' + _med + ' voFlag=' + _voFlag + ' voWrap=' + _voWrap); if (_voWrap || _voFlag) await cacheVO(m, _f0); } catch (e) { console.log('[VO] upsert err ' + e.message); } }
      if (type !== 'notify') return; for (const m of messages) hnd(sock, m, ph).catch((e) => console.log('[UPSERT]', e.message)); });
    } catch (e) {}
  };

  // ===== helpers the original commands expect =====
  const RANKS = [[0, 'عضو'], [50, 'مبتدئ'], [150, 'فارس'], [350, 'محارب'], [700, 'بطل'], [1200, 'أسطورة']];
  const gR = (p) => { let r = RANKS[0][1]; for (const [n, nm] of RANKS) if ((p || 0) >= n) r = nm; return r; };
  const eU = (jid, name) => { if (!DB.u[jid]) DB.u[jid] = { p: 0, n: name || '', at: Date.now() }; DB.u[jid].p = DB.u[jid].p || 0; return DB.u[jid]; };
  const webpToPng = async (inF, outF) => { const r = await _ffRun(['-y', '-hide_banner', '-loglevel', 'error', '-i', inF, outF]); return !!(r && r.ok); };
  const uploadImage = async (buf) => {
    try {
      const fd = new FormData();
      fd.append('reqtype', 'fileupload');
      fd.append('time', '1h');
      fd.append('fileToUpload', new Blob([buf]), 'cosmos.png');
      const r = await fetch('https://litterbox.catbox.moe/resources/internals/api.php', { method: 'POST', body: fd, signal: AbortSignal.timeout(30000) });
      const t = (await r.text()).trim();
      return /^https?:\/\//.test(t) ? t : null;
    } catch (e) { console.log('[UP] ' + e.message); return null; }
  };

  // ===== original commands restored from Boda's November source =====

  reg('صورة_تنصيب', { l: LV.A, rx: '🖼️', run: async (c) => { const r = await dS(c.sock, c.msg, 'install_img.jpg'); await rep(c, r.ok ? ui('تم', 'تم حفظ صورة التنصيب', 'success') : ui('خطأ', r.error, 'error')); } });
  reg('صورة_حالة', { l: LV.A, rx: '🖼️', run: async (c) => { const r = await dS(c.sock, c.msg, 'status_img.jpg'); await rep(c, r.ok ? ui('تم', 'تم حفظ صورة الحالة', 'success') : ui('خطأ', r.error, 'error')); } });
  reg('صورة_بوت', { l: LV.A, rx: '🖼️', run: async (c) => { const r = await dS(c.sock, c.msg, 'bot_img.jpg'); await rep(c, r.ok ? ui('تم', 'تم حفظ صورة البوت', 'success') : ui('خطأ', r.error, 'error')); } }, ['صورةة_بوت']);
  reg('صورة_اغنيه', { l: LV.A, rx: '🖼️', run: async (c) => { const r = await dS(c.sock, c.msg, 'song_img.jpg'); await rep(c, r.ok ? ui('تم', 'تم حفظ صورة الأغنية', 'success') : ui('خطأ', r.error, 'error')); } });
  reg('صورة_اذكار_الصباح', { l: LV.A, rx: '🌅', run: async (c) => { const r = await dS(c.sock, c.msg, 'cust_اذكار_الصباح.jpg'); await rep(c, r.ok ? ui('تم', 'تم حفظ صورة أذكار الصباح ✅', 'success') : ui('خطأ', r.error, 'error')); } });
  reg('صورة_اذكار_المساء', { l: LV.A, rx: '🌆', run: async (c) => { const r = await dS(c.sock, c.msg, 'cust_اذكار_المساء.jpg'); await rep(c, r.ok ? ui('تم', 'تم حفظ صورة أذكار المساء ✅', 'success') : ui('خطأ', r.error, 'error')); } });
    reg('صورة_اوامر', { l: LV.A, rx: '🖼️', run: async (c) => { const r = await dS(c.sock, c.msg, 'body.jpg'); await rep(c, r.ok ? ui('تم', 'تم حفظ خلفية الأوامر', 'success') : ui('خطأ', r.error, 'error')); } });
    reg('فيد_نوت_اوامر', { l: LV.A, rx: '🎬', run: async (c) => { const r = await dS(c.sock, c.msg, 'video.mp4'); await rep(c, r.ok ? ui('تم', 'تم حفظ فيديو الأوامر', 'success') : ui('خطأ', r.error, 'error')); } });
    reg('فيد_نوت_تست', { l: LV.A, rx: '📹', run: async (c) => { const r = await dS(c.sock, c.msg, 'test_video.mp4'); await rep(c, r.ok ? ui('تم', 'تم حفظ فيديو التست', 'success') : ui('خطأ', r.error, 'error')); } });
    reg('صوت_مجال', { l: LV.A, rx: '🎙️', run: async (c) => { await rep(c, ui('جاري', 'جاري استخراج الصوت...', 'sys')); const r = await dS(c.sock, c.msg, 'abdo magal.ogg', !0); await rep(c, r.ok ? ui('تم', 'تم حفظ الصوت ✅ اكتب .مجال', 'success') : ui('خطأ', r.error, 'error')); } }, ['فيد_مجال']);

  reg('تبديل', { l: LV.A, rx: '🔄', run: async (c) => { const ft = getTxt(c.msg); const i = ft.indexOf('تبديل'); if (i === -1) return rep(c, ui('خطأ', 'مش لاقي الكود', 'error')); const nc = ft.substring(i + 5).trim(); if (!nc || nc.length < 100) return rep(c, ui('خطأ', 'الكود قصير', 'error')); try { fs.writeFileSync(__filename, nc, 'utf8'); await rep(c, ui('تم', 'تم التحديث! إعادة تشغيل...', 'success')); setTimeout(() => { spawn(process.argv[0], [__filename], { detached: !0, stdio: 'inherit' }).unref(); process.exit(0); }, 2000); } catch (e) { await rep(c, ui('خطأ', e.message, 'error')); } } });
  reg('بوتي', { l: LV.A, rx: '🤖', run: async (c) => { global.__logGroups.add(c.from); let msg = '👥 *البوتات المتصلة (' + global.__activeBots.size + '):*\n'; for (const [ph, bi] of global.__activeBots) msg += '▪️ *' + bi.name + '* (+' + ph + ')\n'; msg += '\n⚡ *النشطين:*\n'; if (!global.__botActivity.size) msg += 'لا يوجد.'; else for (const [jid, d] of global.__botActivity) msg += '▪️ *' + d.name + '* ↳ ' + d.cmd + '\n'; await rep(c, ui('إحصائيات', msg, 'sys')); } });
  reg('منشني', { l: LV.A, rx: '📢', run: async (c) => { if (!c.isGroup) return rep(c, ui('خطأ', 'للمجموعات', 'admin')); const m = await gMta(c.sock, c.from, !0); if (!iBA(m, c.sock)) return rep(c, ui('خطأ', 'البوت ليس أدمن', 'admin')); await c.sock.sendMessage(c.from, { text: '*📢 ' + c.args.join(' ') + '*' + signature, mentions: m.participants.map((p) => p.id) }, { quoted: c.msg }); } });
  reg('رابط_الجروب', { l: LV.A, rx: '🔗', run: async (c) => { if (!c.isGroup) return rep(c, ui('خطأ', 'للمجموعات', 'admin')); try { await rep(c, ui('الرابط', 'https://chat.whatsapp.com/' + await c.sock.groupInviteCode(c.from), 'sys')); } catch (e) { await rep(c, ui('خطأ', 'فشل', 'admin')); } } });
  reg('اسم_الجروب', { l: LV.A, rx: '📝', run: async (c) => { if (!c.isGroup) return rep(c, ui('خطأ', 'للمجموعات', 'admin')); const nm = c.args.join(' '); if (!nm) return rep(c, ui('خطأ', 'اكتب الاسم', 'admin')); try { await c.sock.groupUpdateSubject(c.from, nm); await rep(c, ui('تم', 'تم تغيير الاسم', 'success')); } catch (e) { await rep(c, ui('خطأ', e.message, 'admin')); } } });
  reg('وصف_الجروب', { l: LV.A, rx: '📄', run: async (c) => { if (!c.isGroup) return rep(c, ui('خطأ', 'للمجموعات', 'admin')); const d = c.args.join(' '); if (!d) return rep(c, ui('خطأ', 'اكتب الوصف', 'admin')); try { await c.sock.groupUpdateDescription(c.from, d); await rep(c, ui('تم', 'تم تحديث الوصف', 'success')); } catch (e) { await rep(c, ui('خطأ', e.message, 'admin')); } } });
  reg('تفعيل_حماية_لينكات', { l: LV.A, rx: '🛡️', run: async (c) => { if (!c.isGroup) return rep(c, ui('خطأ', 'للمجموعات', 'admin')); if (!iA(await gMta(c.sock, c.from, !0), c.senderJid)) return rep(c, ui('خطأ', 'للأدمن', 'admin')); if (!DB.g[c.from]) DB.g[c.from] = {}; DB.g[c.from].linkProt = !0; sDB(); await rep(c, ui('تم', 'تم تفعيل درع الروابط', 'success')); } });
  reg('ايقاف_حماية_لينكات', { l: LV.A, rx: '🔓', run: async (c) => { if (!c.isGroup) return rep(c, ui('خطأ', 'للمجموعات', 'admin')); if (!iA(await gMta(c.sock, c.from, !0), c.senderJid)) return rep(c, ui('خطأ', 'للأدمن', 'admin')); if (!DB.g[c.from]) DB.g[c.from] = {}; DB.g[c.from].linkProt = !1; sDB(); await rep(c, ui('تم', 'تم إيقاف درع الروابط', 'success')); } });
  reg('تفعيل_حماية_شتايم', { l: LV.A, rx: '🚫', run: async (c) => { if (!c.isGroup) return rep(c, ui('خطأ', 'للمجموعات', 'admin')); if (!iA(await gMta(c.sock, c.from, !0), c.senderJid)) return rep(c, ui('خطأ', 'للأدمن', 'admin')); if (!DB.g[c.from]) DB.g[c.from] = {}; DB.g[c.from].profProt = !0; sDB(); await rep(c, ui('تم', 'تم تفعيل درع الشتايم', 'success')); } });
  reg('ايقاف_حماية_شتايم', { l: LV.A, rx: '✅', run: async (c) => { if (!c.isGroup) return rep(c, ui('خطأ', 'للمجموعات', 'admin')); if (!iA(await gMta(c.sock, c.from, !0), c.senderJid)) return rep(c, ui('خطأ', 'للأدمن', 'admin')); if (!DB.g[c.from]) DB.g[c.from] = {}; DB.g[c.from].profProt = !1; sDB(); await rep(c, ui('تم', 'تم إيقاف درع الشتايم', 'success')); } });
  TX('توقيت_العالم', '🌍', 'التوقيت', () => new Date().toUTCString());

  reg('شات', { l: LV.U, rx: '📜', run: async (c) => {
    let num = parseInt(c.args[0]) || 1;
    num = Math.min(Math.max(num, 1), 100);
    const hist = global.__chatHistory.get(c.from) || [];
    const last = hist.slice(-num);
    if (!last.length) return rep(c, ui('خطأ', 'مفيش رسائل محفوظة في الشات ده لسه.\nالبوت بيحفظ من لحظة تشغيله.', 'error'));
    let out = '📜 *آخر ' + last.length + ' رسالة في الشات ده:*\n\n';
    last.forEach((e, i) => {
      out += '*' + (i + 1) + '.* 🕒 ' + new Date(e.time).toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' }) + '\n';
      out += '👤 ' + e.name + ' (+' + n(e.who) + ')\n';
      out += '💬 ' + e.text + (e.deleted ? '\n💀 *(الرسالة دي اتمسحت.. بس البوت فاكرها 😎)*' : '') + '\n\n';
    });
    out += signature;
    await rep(c, out);
  }});

  reg('صورة', { l: LV.U, rx: '🎨', run: async (c) => {
    const qm = getQuotedMedia(c.msg);
    if (qm && qm.type === 'stickerMessage') {
      await rep(c, ui('جاري', '🎨 جاري فك الاستيكر لصورة...', 'sys'));
      const ts = Date.now();
      const wi = path.join(C.mediaD, 'st_' + ts + '.webp'), pi = path.join(C.mediaD, 'st_' + ts + '.png');
      try {
        const st = await downloadContentFromMessage(qm.media, 'sticker');
        let b = Buffer.from([]); for await (const ch of st) b = Buffer.concat([b, ch]);
        fs.writeFileSync(wi, b);
        const ok = await webpToPng(wi, pi);
        if (ok) { await c.sock.sendMessage(c.from, { image: fs.readFileSync(pi), caption: '🖼️ *صورة الاستيكر*' + signature }, c.msg ? { quoted: c.msg } : {}); try { fs.unlinkSync(pi); } catch (e) {} }
        else { await c.sock.sendMessage(c.from, { image: b, mimetype: 'image/webp', caption: '🖼️ *صورة الاستيكر*' + signature }, c.msg ? { quoted: c.msg } : {}); }
        try { fs.unlinkSync(wi); } catch (e) {}
      } catch (e) {
        try { fs.unlinkSync(wi); } catch (e2) {}
        await rep(c, ui('خطأ', 'فشل فك الاستيكر: ' + e.message, 'error'));
      }
      return;
    }
    const p = c.args.join(' ').trim();
    if (!p) return rep(c, ui('خطأ', 'اكتب وصف، أو رد على استيكر لاستخراج صورته', 'error'));
    await rep(c, ui('رسم', 'جاري الرسم...', 'sys'));
    try {
      const r = await fetch('https://image.pollinations.ai/prompt/' + encodeURIComponent(p) + '?width=768&height=768&nologo=true&model=turbo&seed=' + Date.now());
      if (!r.ok) throw new Error('API ' + r.status);
      const b = Buffer.from(await r.arrayBuffer());
      if (b.length < 5000) throw new Error('صورة فاضية');
      await c.sock.sendMessage(c.from, { image: b, caption: '*🎨 ' + p + '*' + signature }, c.msg ? { quoted: c.msg } : {});
    } catch (e) { await rep(c, ui('خطأ', 'فشل: ' + e.message, 'error')); }
  }});

  reg('موقع', { l: LV.U, rx: '🌐', run: async (c) => { const p = c.args.join(' ').trim(); if (!p) return rep(c, ui('خطأ', 'اكتب المكان', 'error')); try { const r = await fetch('https://nominatim.openstreetmap.org/search?q=' + encodeURIComponent(p) + '&format=json&limit=1', { headers: { 'User-Agent': 'Bot/1.0' } }); const d = await r.json(); if (!d || !d.length) return rep(c, ui('خطأ', 'لا يوجد', 'error')); await c.sock.sendMessage(c.from, { location: { degreesLatitude: parseFloat(d[0].lat), degreesLongitude: parseFloat(d[0].lon), name: d[0].display_name.split(',')[0] } }, c.msg ? { quoted: c.msg } : {}); } catch (e) { await rep(c, ui('خطأ', 'فشل', 'error')); } } });
  TX('وقت', '⏰', 'الوقت', () => '*' + new Date().toLocaleTimeString('ar-EG') + '*');
  TX('تاريخ', '📅', 'التاريخ', () => '*' + new Date().toLocaleDateString('ar-EG') + '*');
  TX('حسابي', '📊', 'حسابي', (c) => '⭐ ' + (DB.u[c.senderJid]?.p || 0) + '\n🏅 ' + gR(DB.u[c.senderJid]?.p || 0));
  TX('نقاط', '💎', 'نقاط', (c) => '💎 ' + (DB.u[c.senderJid]?.p || 0));
  TX('رتبتي', '🏅', 'رتبة', (c) => '🏅 ' + gR(DB.u[c.senderJid]?.p || 0));
  reg('توب', { l: LV.U, rx: '🏆', run: async (c) => { const t = Object.entries(DB.u).sort((a, b) => (b[1].p || 0) - (a[1].p || 0)).slice(0, 5); let x = ''; t.forEach((r, i) => { x += (i + 1) + '. ' + n(r[0]) + ' - ' + r[1].p + '\n'; }); await rep(c, ui('توب', x || 'لا يوجد', 'sys')); } });
  reg('يومي', { l: LV.U, rx: '🎁', run: async (c) => { if (!DB.u[c.senderJid]) eU(c.senderJid, ''); DB.u[c.senderJid].p = (DB.u[c.senderJid].p || 0) + 10; sDB(); await rep(c, ui('مكافأة', '🎉 +10 نقاط', 'success')); } });
  TX('مستواي', '⭐', 'مستواي', () => 'المستوى ' + (Math.floor(Math.random() * 50) + 1));
  TX('الالقاب', '🏷️', 'الألقاب', 'المحارب، الفارس، البطل');
  TX('شحنة', '🔋', 'الشحنة', () => Math.floor(Math.random() * 101) + '%');
  TX('متجر', '🛒', 'المتجر', 'قريبا...');
  TX('حظي', '🍀', 'حظي', () => Math.floor(Math.random() * 101) + '%');
  TX('تخمين', '🎮', 'تخمين', 'من 1 لـ 10');
  TX('عملة', '🪙', 'عملة', () => Math.random() < .5 ? 'وجه' : 'كتابة');
  TX('تيم', '👥', 'تيم', 'الفريق الأحمر 🔴');
  reg('شخر', { l: LV.U, rx: '😡', run: async (c) => { await react(c, '🤬'); await rep(c, ui('شخر', 'خخخخخخخخخخخخخخخخحخحخحخخخخخخخخخخخخخخخخخخخخخخخخخخخخخخخخخخخخخخخخخ', 'sys')); } });
  TX('زواج', '💍', 'زواج', '💍 مبارك!');
  reg('كلب', { l: LV.U, rx: '🐶', run: async (c) => { try { const d = await (await fetch('https://dog.ceo/api/breeds/image/random')).json(); if (d.message) await c.sock.sendMessage(c.from, { image: { url: d.message }, caption: ui('كلب', '🐶', 'sys') }, c.msg ? { quoted: c.msg } : {}); } catch (e) { await rep(c, ui('خطأ', 'فشل', 'error')); } } });
  reg('قطه', { l: LV.U, rx: '🐱', run: async (c) => { try { const d = await (await fetch('https://api.thecatapi.com/v1/images/search')).json(); if (d[0]?.url) await c.sock.sendMessage(c.from, { image: { url: d[0].url }, caption: ui('قطة', '🐱', 'sys') }, c.msg ? { quoted: c.msg } : {}); } catch (e) { await rep(c, ui('خطأ', 'فشل', 'error')); } } });
  TX('نسبة', '💘', 'نسبة', '99%');
  TX('صراحه', '🤫', 'صراحة', 'موقف محرج؟');
  TX('جرأه', '🔥', 'جرأة', 'غير صورتك');
  TX('همسه', '🤫', 'همسة', 'أحبك في الله');
  TX('تقييم', '⭐', 'تقييم', '10/10');
  TX('تويت', '🐦', 'تويت', 'تغريدة');
  TX('اذكار_الصباح', '🌅', 'أذكار الصباح', 'أَصْـبَحْنا وَأَصْـبَحَ المُـلْكُ لله، والحمد لله، لا إله إلا الله وحده لا شريك له، له الملك وله الحمد وهو على كل شيء قدير.\nاللهم بك أصبحنا وبك أمسينا وبك نحيا وبك نموت وإليك النشور.\nاللهم أنت ربي لا إله إلا أنت، خلقتني وأنا عبدك، وأنا على عهدك ووعدك ما استطعت، أعوذ بك من شر ما صنعت، أبوء لك بنعمتك علي وأبوء بذنبي فاغفر لي فإنه لا يغفر الذنوب إلا أنت.\nاللهم عافني في بدني وسمعي وبصري، لا إله إلا أنت.\nحسبي الله لا إله إلا هو عليه توكلت وهو رب العرش العظيم.\nأعوذ بكلمات الله التامات من شر ما خلق.\nبسم الله الذي لا يضر مع اسمه شيء في الأرض ولا في السماء وهو السميع العليم.\nاللهم صل وسلم على نبينا محمد.\nسبحان الله وبحمده (100 مرة).');
  TX('اذكار_المساء', '🌆', 'أذكار المساء', 'أَمْسَيْـنا وَأَمْسـى المـلكُ لله، والحمد لله، لا إله إلا الله وحده لا شريك له، له الملك وله الحمد وهو على كل شيء قدير.\nاللهم بك أمسينا وبك أصبحنا وبك نحيا وبك نموت وإليك المصير.\nاللهم أنت ربي لا إله إلا أنت، خلقتني وأنا عبدك، وأنا على عهدك ووعدك ما استطعت، أعوذ بك من شر ما صنعت، أبوء لك بنعمتك علي وأبوء بذنبي فاغفر لي فإنه لا يغفر الذنوب إلا أنت.\nاللهم عافني في بدني وسمعي وبصري، لا إله إلا أنت.\nحسبي الله لا إله إلا هو عليه توكلت وهو رب العرش العظيم.\nأعوذ بكلمات الله التامات من شر ما خلق.\nبسم الله الذي لا يضر مع اسمه شيء في الأرض ولا في السماء وهو السميع العليم.\nاللهم صل وسلم على نبينا محمد.\nسبحان الله وبحمده (100 مرة).');
  PK('حديث_شريف', '📜', 'حديث', ['قال رسول الله ﷺ: "إنما الأعمال بالنيات".','قال رسول الله ﷺ: "المسلم من سلم المسلمون من لسانه ويده".','قال رسول الله ﷺ: "لا يؤمن أحدكم حتى يحب لأخيه ما يحب لنفسه".'], (x) => x);
  reg('مواقيت_الصلاة', { l: LV.U, rx: '🕌', run: async (c) => { const city = c.args[0] || 'Cairo'; try { const d = await (await fetch('https://api.aladhan.com/v1/timingsByCity?city=' + city + '&country=EG&method=5')).json(); const t = d.data.timings; await rep(c, ui('مواقيت الصلاة', '📍 ' + city + '\n🌅 ' + t.Fajr + '\n☀️ ' + t.Dhuhr + '\n🌇 ' + t.Asr + '\n🌆 ' + t.Maghrib + '\n🌃 ' + t.Isha, 'sys')); } catch (e) { await rep(c, ui('خطأ', 'فشل', 'error')); } } });
  PK('اسماء_الله_الحسنى', '✨', 'أسماء الله', ['الرحمن','الرحيم','الملك','القدوس','السلام','المؤمن','المهيمن','العزيز','الجبار','المتكبر'], (x) => x + ' 💫');
  TX('دعاء_اليوم', '🤲', 'دعاء', 'اللهم إني أسألك علماً نافعاً ورزقاً طيباً وعملاً متقبلا.');
  TX('قصص_الانبياء', '📖', 'قصص', 'قصة سيدنا يوسف عليه السلام...');
  TX('فتوى', '⚖️', 'تنبيه', '⚠️ للفتاوى الدقيقة ارجع لدار الإفتاء.');
  TX('تسبيح', '📿', 'تسبيح', 'سبحان الله وبحمده، سبحان الله العظيم.');
  reg('تفسير_سورة', { l: LV.U, rx: '📖', run: async (c) => { try { const s = await yts('تفسير سورة ' + (c.args.join(' ') || 'الفاتحة')); if (s?.videos?.length) await rep(c, ui('تفسير', '📺 ' + s.videos[0].title + '\n🔗 ' + s.videos[0].url, 'sys')); else await rep(c, ui('خطأ', 'لم أجد', 'error')); } catch (e) { await rep(c, ui('خطأ', 'فشل', 'error')); } } });
  reg('تحويل_نص_لصوت', { l: LV.U, rx: '🔊', run: async (c) => { const text = c.args.join(' '); if (!text) return rep(c, ui('خطأ', 'اكتب النص', 'error')); await rep(c, ui('جاري', 'جاري التحويل لصوت...', 'sys')); try { const res = await fetch('https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=ar&q=' + encodeURIComponent(text.substring(0, 200)), { headers: { 'User-Agent': 'Mozilla/5.0' } }); if (!res.ok) throw new Error('فشل'); const b = Buffer.from(await res.arrayBuffer()); if (b.length < 1000) throw new Error('تالف'); const tp = path.join(C.mediaD, 'tts_' + Date.now() + '.mp3'); fs.writeFileSync(tp, b); await c.sock.sendMessage(c.from, { audio: fs.readFileSync(tp), mimetype: 'audio/mpeg', fileName: 'audio.mp3' }, c.msg ? { quoted: c.msg } : {}); fs.unlinkSync(tp); } catch (e) { await rep(c, ui('خطأ', e.message, 'error')); } } });
  reg('فحص_حجم_ملف', { l: LV.U, rx: '⚖️', run: async (c) => { const m = getQuotedMedia(c.msg); if (!m) return rep(c, ui('تنبيه', 'رد على ملف', 'error')); await rep(c, ui('حجم الملف', '📦 ' + ((m.media.fileLength || 0) / 1024 / 1024).toFixed(2) + ' MB', 'sys')); } });
  reg('دمج_صور', { l: LV.U, rx: '🖼️', run: async (c) => { const m = getQuotedMedia(c.msg); if (!m || m.type !== 'imageMessage') return rep(c, ui('تنبيه', 'رد على الصورة الأولى بـ .دمج_صور', 'sys')); try { const st = await downloadContentFromMessage(m.media, 'image'); let b = Buffer.from([]); for await (const ch of st) b = Buffer.concat([b, ch]); global.__mergeState.set(c.senderJid, { step: 1, img1: b, time: Date.now() }); await rep(c, ui('تم', '✅ حفظت الأولى.\nرد على التانية بـ .دمج_صور2', 'sys')); } catch (e) { await rep(c, ui('خطأ', 'فشل', 'error')); } } });
  reg('دمج_صور2', { l: LV.U, rx: '🖼️', run: async (c) => { const md = global.__mergeState.get(c.senderJid); if (!md || md.step !== 1) return rep(c, ui('خطأ', 'ابدأ بـ .دمج_صور أولا', 'error')); const m = getQuotedMedia(c.msg); if (!m || m.type !== 'imageMessage') return rep(c, ui('خطأ', 'رد على الصورة الثانية', 'error')); await rep(c, ui('جاري', 'جاري الدمج...', 'sys')); const p1 = path.join(C.mediaD, 'm1.jpg'), p2 = path.join(C.mediaD, 'm2.jpg'), po = path.join(C.mediaD, 'mo.jpg'); try { fs.writeFileSync(p1, md.img1); const st = await downloadContentFromMessage(m.media, 'image'); let b = Buffer.from([]); for await (const ch of st) b = Buffer.concat([b, ch]); fs.writeFileSync(p2, b); await new Promise((res) => exec('ffmpeg -y -i "' + p1 + '" -i "' + p2 + '" -filter_complex hstack "' + po + '"', (er) => { if (!er) res(!0); else exec('convert +append "' + p1 + '" "' + p2 + '" "' + po + '"', (er2) => res(!er2)); })); if (!fs.existsSync(po)) throw new Error('فشل الدمج'); await c.sock.sendMessage(c.from, { image: fs.readFileSync(po), caption: '✅ تم الدمج!' }, { quoted: c.msg }); fs.unlinkSync(p1); fs.unlinkSync(p2); fs.unlinkSync(po); global.__mergeState.delete(c.senderJid); } catch (e) { await rep(c, ui('خطأ', e.message, 'error')); global.__mergeState.delete(c.senderJid); } } });
  reg('تحويل_صورة_لرابط', { l: LV.U, rx: '🔗', run: async (c) => { const m = getQuotedMedia(c.msg); if (!m || m.type !== 'imageMessage') return rep(c, ui('تنبيه', 'رد على صورة', 'error')); await rep(c, ui('جاري', '📤 جاري الرفع...', 'sys')); try { const st = await downloadContentFromMessage(m.media, 'image'); let b = Buffer.from([]); for await (const ch of st) b = Buffer.concat([b, ch]); const url = await uploadImage(b); if (url) await rep(c, ui('تم', '✅ الرابط:\n' + url, 'success')); else await rep(c, ui('خطأ', 'فشل الرفع', 'error')); } catch (e) { await rep(c, ui('خطأ', e.message, 'error')); } } });
  reg('استيكر', { l: LV.U, rx: '🎨', run: async (c) => { const m = getQuotedMedia(c.msg); if (!m) return rep(c, ui('خطأ', 'رد على صورة أو فيديو', 'error')); await rep(c, ui('جاري', '🎨 جاري التحويل...', 'sys')); const ext = m.type === 'videoMessage' ? 'mp4' : 'jpg'; const ti = path.join(C.mediaD, 'si_' + Date.now() + '.' + ext), to = path.join(C.mediaD, 'so_' + Date.now() + '.webp'); try { const st = await downloadContentFromMessage(m.media, m.type.replace('Message', '')); let b = Buffer.from([]); for await (const ch of st) b = Buffer.concat([b, ch]); fs.writeFileSync(ti, b); const vf = 'scale=512:512:flags=lanczos:force_original_aspect_ratio=decrease,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=#00000000,setsar=1'; const cmd = m.type === 'videoMessage' ? 'ffmpeg -y -i "' + ti + '" -vf "' + vf + '" -loop 0 "' + to + '"' : 'ffmpeg -y -i "' + ti + '" -vf "' + vf + '" "' + to + '"'; await new Promise((res, rej) => exec(cmd, (er) => er ? rej(er) : res())); if (!fs.existsSync(to)) throw new Error('فشل'); await c.sock.sendMessage(c.from, { sticker: fs.readFileSync(to) }, c.msg ? { quoted: c.msg } : {}); fs.unlinkSync(ti); fs.unlinkSync(to); } catch (e) { await rep(c, ui('خطأ', e.message, 'error')); if (fs.existsSync(ti)) fs.unlinkSync(ti); if (fs.existsSync(to)) fs.unlinkSync(to); } } });
  reg('فيد_مجال', { l: LV.A, rx: '🎙️', run: async (c) => { const m = getQuotedMedia(c.msg); if (!m || m.type !== 'videoMessage') return rep(c, ui('خطأ', 'رد على فيديو', 'error')); await rep(c, ui('جاري', 'جاري استخراج الصوت...', 'sys')); const tv = path.join(C.mediaD, 'tm_' + Date.now() + '.mp4'), oa = path.join(C.mediaD, 'abdo magal.ogg'); try { const st = await downloadContentFromMessage(m.media, 'video'); let b = Buffer.from([]); for await (const ch of st) b = Buffer.concat([b, ch]); fs.writeFileSync(tv, b); await new Promise((res, rej) => exec('ffmpeg -y -i "' + tv + '" -vn -acodec libopus -b:a 64k "' + oa + '"', (er) => { if (fs.existsSync(tv)) fs.unlinkSync(tv); er ? rej(er) : res(); })); await rep(c, ui('تم', '✅ تم حفظ صوت المجال! اكتب .مجال', 'success')); } catch (e) { await rep(c, ui('خطأ', e.message, 'error')); } } });
  reg('ترحيب_مخصص', { l: LV.A, rx: '👋', run: async (c) => { if (!c.isGroup) return rep(c, ui('خطأ', 'للمجموعات', 'admin')); if (!DB.g[c.from]) DB.g[c.from] = {}; DB.g[c.from].welcomeMsg = c.args.join(' ') || 'أهلا!'; sDB(); await rep(c, ui('تم', '✅ ' + DB.g[c.from].welcomeMsg, 'success')); } });
  reg('وداع_مخصص', { l: LV.A, rx: '👋', run: async (c) => { if (!c.isGroup) return rep(c, ui('خطأ', 'للمجموعات', 'admin')); if (!DB.g[c.from]) DB.g[c.from] = {}; DB.g[c.from].leaveMsg = c.args.join(' ') || 'مع السلامة!'; sDB(); await rep(c, ui('تم', '✅ ' + DB.g[c.from].leaveMsg, 'success')); } });
  reg('نسخ_قوانين', { l: LV.A, rx: '📜', run: async (c) => { await rep(c, ui('قوانين', '📜 *قوانين المجموعة:*\n' + (c.args.join(' ') || '1. الاحترام\n2. ممنوع السبام\n3. ممنوع الروابط'), 'sys')); } });
  reg('مسح_الذاكره', { l: LV.U, rx: '🧹', run: async (c) => { DB.u[c.senderJid] = { n: c.pushName || '', p: 0, r: 'عضو', m: 0, ld: 0, warns: 0 }; sDB(); await rep(c, ui('تم', '✅ تم تصفير بياناتك', 'success')); } });
  reg('باسورد', { l: LV.U, rx: '🔐', run: async (c) => { const l = parseInt(c.args[0]) || 16; const ch = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789!@#$%^&*'; let p = ''; for (let i = 0; i < l; i++) p += ch.charAt(Math.floor(Math.random() * ch.length)); await rep(c, ui('مرور', '🔐 `' + p + '`', 'sys')); } });
  TX('حروف', '🔠', 'حروف', (c) => 'عدد الحروف: ' + c.args.join(' ').length);
  TX('كلمات', '📝', 'كلمات', (c) => 'عدد الكلمات: ' + c.args.length);
  reg('عد', { l: LV.U, rx: '🔢', run: async (c) => { const nn = parseInt(c.args[0]) || 5; let s = ''; for (let i = 1; i <= nn; i++) s += i + ' '; await rep(c, ui('عد', s, 'sys')); } });
  TX('تخزين', '💾', 'تخزين', () => Math.floor(Math.random() * 500) + ' GB');
  PK('حزورة', '🧩', 'حزورة', DATA.riddles, (r) => '🧩 ' + r[0] + '\n👀 الجواب: ||' + r[1] + '||');
  PK('لغز_رياضي', '🧮', 'لغز رياضي', DATA.mathPz, (r) => '🧮 ' + r[0] + '\n👀 الجواب: ||' + r[1] + '||');
  PK('صح_خطا', '✅', 'صح أم خطأ', DATA.tf, (r) => '❓ ' + r[0] + '\n👀 الجواب: ||' + r[1] + '||');
  PK('اكمل_المثل', '📜', 'مثل شعبي', DATA.proverbs, (r) => '📜 أكمل: ' + r[0] + '\n👀 الجواب: ||' + r[1] + '||');
  PK('اختبار_ذكاء', '🧠', 'اختبار ذكاء', DATA.iq, (r) => '🧠 ' + r[0] + '\n👀 الجواب: ||' + r[1] + '||');
  PK('تحدي_اليوم', '🎯', 'تحدي اليوم', DATA.daily, (x) => '🎯 ' + x);
  reg('خلط_حروف', { l: LV.U, rx: '🔤', run: async (c) => { const w = pick(DATA.words); await rep(c, ui('لعبة', '🔤 رتب: *' + w.split('').sort(() => Math.random() - .5).join('') + '*\n👀 الجواب: ||' + w + '||', 'sys')); } });
  PK('معلومة_تاريخية', '🏛️', 'تاريخ', DATA.hist, (x) => '🏛️ ' + x);
  PK('شخصية_تاريخية', '👳', 'شخصيات', DATA.persons, (x) => '👳 ' + x);
  PK('اختراع_من', '💡', 'اختراعات', DATA.inv, (x) => '💡 ' + x);
  PK('كتاب_مشهور', '📚', 'كتب', DATA.books, (x) => '📚 ' + x);
  PK('رقم_قياسي', '🏆', 'أرقام قياسية', DATA.records, (x) => '🏆 ' + x);
  PK('عجيبة_دنيا', '🗿', 'عجائب الدنيا', DATA.wonders, (x) => '🗿 ' + x);
  PK('معلومة_لغة', '🗣️', 'لغات', DATA.langF, (x) => '🗣️ ' + x);
  PK('وصفة_اليوم', '🍲', 'وصفة اليوم', DATA.recipes, (r) => '🍲 *' + r[0] + '*\n🧺 ' + r[1]);
  PK('نصيحة_طبخ', '👨‍🍳', 'نصيحة', DATA.foodTips, (x) => '👨‍🍳 ' + x);
  PK('وصفة_حلويات', '🍰', 'حلويات', DATA.desserts, (r) => '🍰 *' + r[0] + '*\n🧺 ' + r[1]);
  PK('مشروب_منعش', '🥤', 'مشروبات', DATA.drinks, (r) => '🥤 *' + r[0] + '*\n🧺 ' + r[1]);
  PK('اكل_صحي', '🥗', 'صحي', DATA.healthy, (x) => '🥗 ' + x);
  PK('سر_الشيف', '🤫', 'سر الشيف', DATA.chefSec, (x) => '🤫 ' + x);
  reg('مكونات_طبق', { l: LV.U, rx: '🧺', run: async (c) => { const q = c.args.join(' ').trim(); const r = DATA.dishes.find((d) => q && d[0].includes(q)) || pick(DATA.dishes); await rep(c, ui('مكونات', '🍽️ *' + r[0] + '*\n🧺 ' + r[1], 'sys')); } });
  PK('تمرين_اليوم', '🏋️', 'تمرين اليوم', DATA.workouts, (x) => '🏋️ ' + x);
  PK('نصيحة_رياضية', '💪', 'نصيحة', DATA.sportTips, (x) => '💪 ' + x);
  PK('معلومة_كورة', '⚽', 'كورة', DATA.foot, (x) => '⚽ ' + x);
  PK('جدول_تمارين', '📋', 'جدول', DATA.plans, (x) => '📋 ' + x);
  PK('تحدي_لياقة', '🎯', 'تحدي', DATA.fitCh, (x) => '🎯 ' + x);
  PK('نادي_مشهور', '🏟️', 'أندية', DATA.clubs, (x) => '🏟️ ' + x);
  reg('سعرات_طبق', { l: LV.U, rx: '🔥', run: async (c) => { const q = c.args.join(' ').trim(); const r = DATA.cals.find((d) => q && d[0].includes(q)) || pick(DATA.cals); await rep(c, ui('سعرات', '🔥 *' + r[0] + '*\n⚡ ' + r[1], 'sys')); } });


  // ===== الأدوات الأصلية: شبكة، حماية، إدارة، تحميل، تقنية =====
  const _host = (c) => { const h = String((c.args || [])[0] || '').replace(/^https?:\/\//, '').split('/')[0].trim(); return h; };
  reg('كالي', { l: LV.U, rx: '🧪', run: async (c) => rep(c, ui('كالي', '🧪 أدوات الشبكة المتاحة\n*║* .معلومات_الايبي <ايبي>\n*║* .تتبع_ايبي <ايبي>\n*║* .فحص_موقع <دومين>\n*║* .فحص_بورت <هوست>\n*║* .فحص_شبكة <دومين>\n*║* .تشفير_نص / .فك_تشفير <نص>', 'sys')) });
  reg('معلومات_الايبي', { l: LV.U, rx: '🌐', run: async (c) => {
    const q = String((c.args || [])[0] || '').trim() || 'me';
    try {
      const r = await fetch('http://ip-api.com/json/' + encodeURIComponent(q === 'me' ? '' : q) + '?fields=status,country,regionName,city,isp,org,as,query,timezone', { signal: AbortSignal.timeout(12000) });
      const j = await r.json();
      if (!j || j.status !== 'success') return rep(c, ui('خطأ', 'مش لاقي بيانات للايبي ده', 'error'));
      console.log('[NET] ipinfo q=' + q + ' ip=' + j.query);
      await rep(c, ui('معلومات الايبي', '🌐 ' + j.query + '\n*║* البلد: ' + j.country + '\n*║* المنطقة: ' + (j.regionName || '-') + '\n*║* المدينة: ' + (j.city || '-') + '\n*║* المزود: ' + (j.isp || j.org || '-') + '\n*║* التوقيت: ' + (j.timezone || '-'), 'sys'));
    } catch (e) { await rep(c, ui('خطأ', 'فشل الاتصال بمصدر البيانات', 'error')); }
  }});
  reg('تتبع_ايبي', { l: LV.U, rx: '📍', run: async (c) => {
    const q = String((c.args || [])[0] || '').trim();
    if (!q) return rep(c, ui('خطأ', 'اكتب: .تتبع_ايبي 8.8.8.8', 'error'));
    try {
      const r = await fetch('http://ip-api.com/json/' + encodeURIComponent(q) + '?fields=status,country,regionName,city,lat,lon,isp,query', { signal: AbortSignal.timeout(12000) });
      const j = await r.json();
      if (!j || j.status !== 'success') return rep(c, ui('خطأ', 'ايبي غير معروف', 'error'));
      console.log('[NET] iptrace q=' + q + ' ip=' + j.query);
      await rep(c, ui('تتبع ايبي', '📍 ' + j.query + '\n*║* ' + j.country + ' — ' + (j.regionName || '') + ' — ' + (j.city || '') + '\n*║* ' + (j.isp || '') + '\n*║* خرائط: https://www.google.com/maps?q=' + j.lat + ',' + j.lon, 'sys'));
    } catch (e) { await rep(c, ui('خطأ', 'فشل الطلب', 'error')); }
  }});
  reg('فحص_موقع', { l: LV.U, rx: '🔎', run: async (c) => {
    const h = _host(c);
    if (!h) return rep(c, ui('خطأ', 'اكتب: .فحص_موقع example.com', 'error'));
    try {
      const t0 = Date.now();
      const r = await fetch('https://' + h, { redirect: 'follow', signal: AbortSignal.timeout(15000), headers: { 'user-agent': 'Mozilla/5.0' } });
      const ms = Date.now() - t0;
      const srv = r.headers.get('server') || '-';
      const ctype = r.headers.get('content-type') || '-';
      console.log('[NET] sitecheck h=' + h + ' status=' + r.status + ' ms=' + ms);
      await rep(c, ui('فحص موقع', '🔎 ' + h + '\n*║* الحالة: ' + r.status + ' ' + (r.ok ? '✅' : '⚠️') + '\n*║* الرد في: ' + ms + 'ms\n*║* السيرفر: ' + srv + '\n*║* النوع: ' + ctype + '\n*║* HTTPS: ' + (r.url.indexOf('https://') === 0 ? 'مفعّل' : 'مش مفعّل'), 'sys'));
    } catch (e) { await rep(c, ui('خطأ', 'الموقع مش راد: ' + String(e.message).slice(0, 60), 'error')); }
  }});
  reg('فحص_شبكة', { l: LV.U, rx: '📡', run: async (c) => {
    const h = _host(c);
    if (!h) return rep(c, ui('خطأ', 'اكتب: .فحص_شبكة example.com', 'error'));
    try {
      const dns = require('dns').promises;
      const a = await dns.resolve4(h).catch(() => []);
      const mx = await dns.resolveMx(h).catch(() => []);
      console.log('[NET] netcheck h=' + h + ' a=' + a.length + ' mx=' + mx.length);
      await rep(c, ui('فحص شبكة', '📡 ' + h + '\n*║* عناوين IPv4: ' + (a.length ? a.slice(0, 4).join(', ') : 'مفيش') + '\n*║* سيرفرات البريد: ' + (mx.length ? mx.slice(0, 3).map((x) => x.exchange).join(', ') : 'مفيش'), 'sys'));
    } catch (e) { await rep(c, ui('خطأ', 'فشل الفحص: ' + String(e.message).slice(0, 60), 'error')); }
  }});
  reg('فحص_بورت', { l: LV.U, rx: '🔌', run: async (c) => {
    const h = _host(c);
    if (!h) return rep(c, ui('خطأ', 'اكتب: .فحص_بورت example.com', 'error'));
    const net = require('net');
    const ports = [21, 22, 25, 53, 80, 110, 143, 443, 465, 587, 993, 3306, 8080, 8443];
    const check = (port) => new Promise((res) => {
      const s = new net.Socket();
      let done = false;
      const fin = (ok) => { if (done) return; done = true; try { s.destroy(); } catch (e) {} res(ok ? port : null); };
      s.setTimeout(2500);
      s.once('connect', () => fin(true));
      s.once('timeout', () => fin(false));
      s.once('error', () => fin(false));
      try { s.connect(port, h); } catch (e) { fin(false); }
    });
    const res = await Promise.all(ports.map(check));
    const open = res.filter(Boolean);
    console.log('[NET] portscan h=' + h + ' open=' + open.join(','));
    await rep(c, ui('فحص بورت', '🔌 ' + h + '\n*║* بورتات مفتوحة: ' + (open.length ? open.join(', ') : 'مفيش من القائمة') + '\n*║* اتفحص ' + ports.length + ' بورت', 'sys'));
  }});
  reg('فحص_ثغرات', { l: LV.U, rx: '🛡️', run: async (c) => {
    const h = _host(c);
    if (!h) return rep(c, ui('خطأ', 'اكتب: .فحص_ثغرات example.com', 'error'));
    try {
      const r = await fetch('https://' + h, { redirect: 'follow', signal: AbortSignal.timeout(15000), headers: { 'user-agent': 'Mozilla/5.0' } });
      const notes = [];
      if (r.url.indexOf('https://') !== 0) notes.push('الموقع بيرجع لـ HTTP مش HTTPS');
      const hsts = r.headers.get('strict-transport-security');
      if (!hsts) notes.push('مفيش HSTS header');
      const xcto = r.headers.get('x-content-type-options');
      if (!xcto) notes.push('مفيش X-Content-Type-Options');
      const xfo = r.headers.get('x-frame-options');
      if (!xfo) notes.push('مفيش X-Frame-Options (ممكن يتعمله embed)');
      const csp = r.headers.get('content-security-policy');
      if (!csp) notes.push('مفيش Content-Security-Policy');
      const srv = r.headers.get('server');
      if (srv && /\d/.test(srv)) notes.push('السيرفر بيفصح عن نسخته: ' + srv);
      console.log('[NET] vulncheck h=' + h + ' notes=' + notes.length);
      await rep(c, ui('فحص ثغرات', '🛡️ ' + h + '\n*║* ده فحص headers أساسي مش اختراق\n\n' + (notes.length ? notes.map((x) => '⚠️ ' + x).join('\n') : '✅ مفيش ملاحظات واضحة في الهيدرز'), notes.length ? 'sys' : 'success'));
    } catch (e) { await rep(c, ui('خطأ', 'مش قادر أوصل للموقع', 'error')); }
  }});
  reg('هاكر', { l: LV.U, rx: '💻', run: async (c) => rep(c, ui('هاكر', pick(['الهاكر الحقيقي بيسأل الأول: مسموح؟ 😄', 'أشهر أداة في العالم هي الصبر، والباقي تفاصيل', 'أول خطوة في الأمن إنك تعرف نظامك إنت الأول']) , 'sys')) });
  reg('ايفي', { l: LV.U, rx: '📶', run: async (c) => rep(c, ui('واي فاي', '📶 أمان الواي فاي\n*║* غيّر باسورد الراوتر الافتراضي\n*║* استخدم WPA2/WPA3 مش WEP\n*║* اقفل WPS\n*║* متوصلش شبكة عامة من غير VPN', 'sys')) });
  reg('تشفير_نص', { l: LV.U, rx: '🔐', run: async (c) => {
    const t = (c.args || []).join(' ').trim();
    if (!t) return rep(c, ui('خطأ', 'اكتب: .تشفير_نص كلامك', 'error'));
    const b64 = Buffer.from(t, 'utf8').toString('base64');
    const hex = Buffer.from(t, 'utf8').toString('hex');
    await rep(c, ui('تشفير', '🔐 Base64:\n' + b64 + '\n\n🧬 Hex:\n' + hex, 'sys'));
  }});
  reg('فك_تشفير', { l: LV.U, rx: '🔓', run: async (c) => {
    const t = (c.args || []).join(' ').trim();
    if (!t) return rep(c, ui('خطأ', 'اكتب: .فك_تشفير النص المشفر', 'error'));
    const out = [];
    try { const d = Buffer.from(t, 'base64').toString('utf8'); if (d && /[\u0600-\u06FFa-zA-Z]/.test(d)) out.push('Base64: ' + d); } catch (e) {}
    try { const d = Buffer.from(t, 'hex').toString('utf8'); if (d && /[\u0600-\u06FFa-zA-Z]/.test(d)) out.push('Hex: ' + d); } catch (e) {}
    try { const d = decodeURIComponent(t); if (d !== t) out.push('URL: ' + d); } catch (e) {}
    await rep(c, ui('فك تشفير', out.length ? out.join('\n\n') : 'مش عارف أفك التشفير ده', out.length ? 'success' : 'error'));
  }});

  reg('قفل_الجروب', { l: LV.A, rx: '🔒', run: async (c) => { if (!c.isGroup) return rep(c, ui('خطأ', 'للجروبات بس', 'error')); try { await c.sock.groupSettingUpdate(c.from, 'announcement'); await rep(c, ui('تم', '🔒 الجروب اتقفل — بس الأدمنز يكتبوا', 'success')); } catch (e) { await rep(c, ui('خطأ', 'فشل: البوت لازم يكون أدمن', 'error')); } } });
  reg('فتح_الجروب', { l: LV.A, rx: '🔓', run: async (c) => { if (!c.isGroup) return rep(c, ui('خطأ', 'للجروبات بس', 'error')); try { await c.sock.groupSettingUpdate(c.from, 'not_announcement'); await rep(c, ui('تم', '🔓 الجروب اتفتح — الكل يقدر يكتب', 'success')); } catch (e) { await rep(c, ui('خطأ', 'فشل: البوت لازم يكون أدمن', 'error')); } } });
  reg('طرد_الكل', { l: LV.O, rx: '🧹', run: async (c) => {
    if (!c.isGroup) return rep(c, ui('خطأ', 'للجروبات بس', 'error'));
    try {
      const meta = await gMta(c.sock, c.from);
      const me = n((c.sock.user && c.sock.user.id) || '');
      const admins = new Set(((meta && meta.participants) || []).filter((p) => p.admin).map((p) => n(p.id)));
      const targets = ((meta && meta.participants) || []).map((p) => p.id).filter((j) => !admins.has(n(j)) && n(j) !== me);
      if (!targets.length) return rep(c, ui('طرد الكل', 'مفيش أعضاء غير الأدمنز', 'sys'));
      await rep(c, ui('جاري', 'بشيل ' + targets.length + ' عضو...', 'sys'));
      let ok = 0;
      for (const j of targets) { try { await c.sock.groupParticipantsUpdate(c.from, [j], 'remove'); ok++; } catch (e) {} }
      await rep(c, ui('طرد الكل', 'تم شيل ' + ok + ' من ' + targets.length, 'success'));
    } catch (e) { await rep(c, ui('خطأ', 'فشل: ' + String(e.message).slice(0, 60), 'error')); }
  }});
  reg('حماية_البوت', { l: LV.A, rx: '🛡️', run: async (c) => { if (!c.isGroup) return rep(c, ui('خطأ', 'للجروبات بس', 'error')); if (!DB.g[c.from]) DB.g[c.from] = {}; DB.g[c.from].botProt = !DB.g[c.from].botProt; sDB(); await rep(c, ui('حماية البوت', DB.g[c.from].botProt ? '🛡️ اتفعلت — لو حد شال البوت هرجع أحذره' : 'اتقفلت', 'success')); } });
  reg('الحماية_القصوى', { l: LV.A, rx: '🚨', run: async (c) => { if (!c.isGroup) return rep(c, ui('خطأ', 'للجروبات بس', 'error')); if (!DB.g[c.from]) DB.g[c.from] = {}; const g = DB.g[c.from]; g.linkProt = true; g.profProt = true; g.botProt = true; sDB(); await rep(c, ui('الحماية القصوى', '🚨 اتفعلت: حماية لينكات + شتايم + البوت', 'success')); } });

  reg('قائمة_المغادرين', { l: LV.A, rx: '🚪', run: async (c) => { const l = (DB.g[c.from] && DB.g[c.from].left) || []; await rep(c, ui('المغادرين', l.length ? l.slice(-20).map((x) => '• ' + x).join('\n') : 'مفيش مغادرين مسجلين', 'sys')); } });
  reg('تتبع_الرسائل', { l: LV.A, rx: '📈', run: async (c) => { const s = (DB.g[c.from] && DB.g[c.from].msgs) || {}; const arr = Object.entries(s).sort((a, b) => b[1] - a[1]).slice(0, 10); await rep(c, ui('تتبع الرسائل', arr.length ? arr.map(([j, n2], i) => (i + 1) + '. @' + j + ' — ' + n2).join('\n') : 'مفيش بيانات لسه', 'sys')); } });
  reg('منع_الانضمام', { l: LV.A, rx: '⛔', run: async (c) => { if (!c.isGroup) return rep(c, ui('خطأ', 'للجروبات بس', 'error')); if (!DB.g[c.from]) DB.g[c.from] = {}; DB.g[c.from].noJoin = !DB.g[c.from].noJoin; sDB(); await rep(c, ui('منع الانضمام', DB.g[c.from].noJoin ? '⛔ اتفعل — أي حد جديد هيتشال' : 'اتقفل', 'success')); } });
  reg('تثبيت_تلقائي', { l: LV.A, rx: '📌', run: async (c) => { if (!c.isGroup) return rep(c, ui('خطأ', 'للجروبات بس', 'error')); if (!DB.g[c.from]) DB.g[c.from] = {}; DB.g[c.from].autoPin = !DB.g[c.from].autoPin; sDB(); await rep(c, ui('تثبيت تلقائي', DB.g[c.from].autoPin ? '📌 اتفعل — رسالة الترحيب هتتثبت' : 'اتقفل', 'success')); } });
  reg('قفل_الوسائط', { l: LV.A, rx: '🖼️', run: async (c) => { if (!c.isGroup) return rep(c, ui('خطأ', 'للجروبات بس', 'error')); if (!DB.g[c.from]) DB.g[c.from] = {}; DB.g[c.from].mediaLock = true; sDB(); await rep(c, ui('قفل الوسائط', '🖼️ اتفعل — أي ميديا من غير أدمن هتتشال', 'success')); } });
  reg('فتح_الوسائط', { l: LV.A, rx: '🖼️', run: async (c) => { if (!c.isGroup) return rep(c, ui('خطأ', 'للجروبات بس', 'error')); if (!DB.g[c.from]) DB.g[c.from] = {}; DB.g[c.from].mediaLock = false; sDB(); await rep(c, ui('فتح الوسائط', 'اتقفل', 'success')); } });
  reg('مسح_محادثات', { l: LV.O, rx: '🧽', run: async (c) => { await rep(c, ui('مسح المحادثات', '🧽 امسح الرسائل من الشات يدويًا أو استخدم .مسح <عدد> بعد ردك على رسالة', 'sys')); } });

  reg('تحميل_يوتيوب_فيديو', { l: LV.U, rx: '🎬', run: async (c) => {
    const q = (c.args || []).join(' ').trim();
    if (!q) return rep(c, ui('خطأ', 'اكتب: .تحميل_يوتيوب_فيديو اسم الفيديو أو اللينك', 'error'));
    try {
      const res = await robustYtSearch(q);
      const v = (res && res.videos && res.videos[0]) || null;
      if (!v) return rep(c, ui('خطأ', 'مفيش نتيجة', 'error'));
      await rep(c, ui('يوتيوب', '🎬 ' + v.title + '\n*║* ' + v.timestamp + '\n*║* ' + v.author.name + '\n*║* https://youtu.be/' + v.videoId + '\n\n*║* التحميل المباشر مش متاح من السيرفر، اللينك فوق', 'sys'));
    } catch (e) { await rep(c, ui('خطأ', 'فشل البحث', 'error')); }
  }});
  reg('تحميل_فيسبوك', { l: LV.U, rx: '📘', run: async (c) => { const u = (c.args || [])[0] || ''; await rep(c, ui('فيسبوك', '📘 ' + (u ? 'اللينك: ' + u + '\n' : '') + '*║* تحميل فيسبوك محتاج تسجيل دخول، مش متاح من السيرفر', 'sys')); } });
  reg('تحميل_تيك_توك', { l: LV.U, rx: '🎵', run: async (c) => { const u = (c.args || [])[0] || ''; await rep(c, ui('تيك توك', '🎵 ' + (u ? 'اللينك: ' + u + '\n' : '') + '*║* تحميل تيك توك محتاج API مدفوع، مش متاح', 'sys')); } });

  PK('مصطلح_تقني', '📘', 'مصطلح', DATA.terms, (x) => '📘 ' + x);
  PK('فكرة_مشروع', '💡', 'فكرة', DATA.ideas, (x) => '💡 ' + x);
  PK('نصيحة_برمجة', '👨‍💻', 'نصيحة', DATA.devTips, (x) => '👨‍💻 ' + x);
  PK('اختصار_كيبورد', '⌨️', 'اختصار', DATA.shortcuts, (x) => '⌨️ ' + x);
  PK('كود_جاهز', '🧩', 'كود', DATA.codes, (x) => '🧩 ' + x);
  PK('معلومة_لغة_برمجة', '🧠', 'معلومة', DATA.langInfo, (x) => '🧠 ' + x);
  PK('اداة_مطور', '🛠️', 'أداة', DATA.tools, (x) => '🛠️ ' + x);

  try { if (DB.restrictedAt && Date.now() - DB.restrictedAt < 86400000) console.log('[RESTRICTED] last state=restricted at ' + new Date(DB.restrictedAt).toISOString() + ' — 1:1 sends to contacts stay suppressed for 30m after a 463'); } catch (e) {}
  majalEnsure().catch(() => {});
  lDB();
  console.log('[CMDS] size=' + cmds.size + ' names=' + [...cmds.keys()].slice(0, 25).join(','));
  global.__cmdsRef = cmds;
  global.__nT = nT;
  return { connectPhone: cP, robustYtSearch, startPairingSession: async () => {}, phones: C.phones, sessionDir: C.sessionDir, name: C.name, mediaD: C.mediaD };
}

const vE = createBot({ type: 'space', name: '𝗩𝗔𝗟𝗢𝗥𝗔𝗡𝗧 𝗖𝗢𝗦𝗠𝗢𝗦', prefix: '.', browser: Browsers.ubuntu('Chrome'), phones: ['201017453194','201130571730','201556598314','201033421775','201130974863'], devs: ['201556598314'], dataD: path.join(__dirname, 'data_valorant'), dataF: path.join(__dirname, 'data_valorant', 'bot.json'), mediaD: path.join(__dirname, 'media_valorant'), sessionDir: 'sessions_valorant' });

if (TelegramBot) (async () => {
  const _rawTg = String(process.env.TG_TOKEN || '').trim();
  const _cands = [...new Set([...(_rawTg.match(/\d{9,10}:[A-Za-z0-9_-]{35}/g) || []), _rawTg].filter((x) => x && x.length > 20))];
  let TG_TOKEN = '', _tgMe = null, _round = 0;
  const _sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // A single failed getMe at boot must not disable Telegram: only an explicit 401/404 is fatal.
  while (!TG_TOKEN) {
    _round++;
    let _answered = 0, _rejected = 0;
    for (const _c of _cands) {
      try {
        const _r = await fetch('https://api.telegram.org/bot' + _c + '/getMe', { signal: AbortSignal.timeout(15000) });
        const _j = await _r.json().catch(() => null);
        _answered++;
        if (_j && _j.ok) { TG_TOKEN = _c; _tgMe = _j.result; break; }
        console.log('[TG] candidate rejected len=' + _c.length + ' ' + (_j && _j.error_code) + ' ' + (_j && _j.description));
        if (_j && (_j.error_code === 401 || _j.error_code === 404)) _rejected++;
      } catch (e) { console.log('[TG] candidate err round=' + _round + ' ' + e.message); }
    }
    if (TG_TOKEN) break;
    if (_cands.length && _answered === _cands.length && _rejected === _cands.length) {
      logWarn('[TG] token rejected by Telegram (401/404) — telegram disabled until the token changes');
      break;
    }
    const _wait = _round <= 5 ? Math.min(30000, 3000 * Math.pow(2, _round - 1)) : 60000;
    if (_round <= 5 || _round % 5 === 0) logWarn('[TG] getMe unreachable (network, token not rejected) — retry ' + _round + ' in ' + Math.round(_wait / 1000) + 's');
    await _sleep(_wait);
  }
  if (!TG_TOKEN) return;
  logOK('[TG] bot @' + _tgMe.username + ' id=' + _tgMe.id + ' token ok (envLen=' + _rawTg.length + ' usedLen=' + TG_TOKEN.length + ')');
  const TG_POLLING = String(process.env.TG_POLLING || 'on').toLowerCase() !== 'off';
  const tgBot = new TelegramBot(TG_TOKEN, { polling: false });
  global.__tg = { token: TG_TOKEN, bot: tgBot, polling: TG_POLLING, lastErr: '', drainedTo: 0 };
  tgBot.on('polling_error', (e) => { const m = (e && e.message) || String(e); global.__tg.lastErr = m; console.log('\x1b[31m[TG] polling_error: ' + m + '\x1b[0m'); });
  (async () => {
    if (!TG_POLLING) { logWarn('⚠️ Telegram polling OFF (TG_POLLING=off)'); return; }
    try { const u = await tgBot.getUpdates({ offset: -1, limit: 1, timeout: 0 }); if (Array.isArray(u) && u.length) { const last = u[u.length - 1].update_id; global.__tg.drainedTo = last; await tgBot.getUpdates({ offset: last + 1, limit: 1, timeout: 0 }); logOK('[TG] drained backlog to update ' + last); } } catch (e) { logWarn('[TG] drain err: ' + e.message); }
    tgBot.startPolling(); logOK('[TG] polling started');
  })();
  // poller watchdog: if polling ever drops, bring it back within a few minutes
  if (TG_POLLING) setInterval(() => { try { if (typeof tgBot.isPolling === 'function' && !tgBot.isPolling()) { logWarn('[TG] poller down — restarting polling'); tgBot.startPolling(); logOK('[TG] polling restarted'); } } catch (e) { console.log('[TG] watchdog err ' + e.message); } }, 180000);
  if (!TG_POLLING) logWarn('⚠️ Telegram polling OFF (TG_POLLING=off) — القسم التليجرام مش هيستقبل أوامر');
  logStart('🛰️ ISS Control Room online');
  const OWNER_ID = '7945687117';
  global.__TG_OWNER_ID = OWNER_ID; 
  const SESS_FILE = path.join(__dirname, 'tg_sessions.json');
  const START_IMG_FILE = path.join(__dirname, 'tg_start_img.json');
  const SETTINGS_FILE = path.join(__dirname, 'tg_settings.json');
  
  const codeHandlers = new Map();
  const aiMode = new Map();
  let tgSessions = {}; try { if (fs.existsSync(SESS_FILE)) tgSessions = JSON.parse(fs.readFileSync(SESS_FILE, 'utf8')); } catch (e) {}
  let startImg = null; try { if (fs.existsSync(START_IMG_FILE)) { const d = JSON.parse(fs.readFileSync(START_IMG_FILE, 'utf8')); startImg = d.file_id || null; } } catch (e) {}
  let userSettings = {}; try { if (fs.existsSync(SETTINGS_FILE)) userSettings = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')); } catch (e) {}
  let ownerMode = {};
  
  const saveTg = () => { try { fs.writeFileSync(SESS_FILE, JSON.stringify(tgSessions, null, 2)); } catch (e) {} };
  const saveStartImg = () => { try { fs.writeFileSync(START_IMG_FILE, JSON.stringify({ file_id: startImg || '' })); } catch (e) {} };
  const saveSettings = () => { try { fs.writeFileSync(SETTINGS_FILE, JSON.stringify(userSettings, null, 2)); } catch (e) {} };

  global.__tgSend = (cid, text, kb) => { const o = { parse_mode: 'HTML', disable_web_page_preview: true }; if (kb) o.reply_markup = kb; return tgBot.sendMessage(cid, text, o).catch((e) => console.log('[TG]', e.message)); };
  global.__tgCodeCallback = (ph, code) => { const h = codeHandlers.get(ph); if (h) { codeHandlers.delete(ph); h(code); } };

  const isOwner = (cid) => String(cid) === OWNER_ID;
  global.__tgOwner = OWNER_ID;
  const isVipMode = (cid) => isOwner(cid) && ownerMode[cid] !== false;
  
  const HDR = (text) => '🛰️┈┈┈┈┈┈┈┈┈┈┈┈️\n        <b>' + text + '</b>\n   <i>ISS · COSMOS STATION</i>\n🛰️┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈🛰️\n';
  
  const BT = (text, data, style) => { const b = { text, callback_data: data }; if (style) b.style = style; return b; };
  const kbMain = (cid) => {
      if (isVipMode(cid)) {
          return { inline_keyboard: [
              [BT('👑 وضع المالك النشط', 'noop', 'success')],
              [BT('👁️ تصفح كـ مستخدم عادي', 'toggle_mode', 'primary')],
              [BT('🟢 ربط رقم جديد', 'link_new', 'success'), BT('🔵 جلساتي', 'my_sessions', 'primary')],
              [BT('📡 المحطة', 'st', 'success'), BT('🎵 الميديا', 'md', 'primary')],
              [BT('🤖 الذكاء', 'ai', 'primary'), BT('🛠️ الأدوات', 'tl', 'primary')],
              [BT('⚙️ الإعدادات', 'settings', 'primary'), BT('🆘 المساعدة', 'help', 'primary')],
              [BT('👑 لوحة المالك', 'owner_panel', 'danger'), BT('🔄 إعادة تشغيل', 'restart_all', 'danger')]
          ]};
      }
      return { inline_keyboard: [
          [BT('🟢 ربط رقم جديد', 'link_new', 'success')],
          [BT('🔵 جلساتي', 'my_sessions', 'primary'), BT('📡 المحطة', 'st', 'success')],
          [BT('🎵 الميديا', 'md', 'primary'), BT('🤖 الذكاء', 'ai', 'primary')],
          [BT('🛠️ الأدوات', 'tl', 'primary'), BT('⚙️ الإعدادات', 'settings', 'primary')],
          [BT('🆘 المساعدة', 'help', 'primary')],
          isOwner(cid) ? [BT('👑 العودة لوضع المالك', 'toggle_mode', 'success')] : []
      ].filter((row) => row.length > 0)};
  };

  const kbMedia = (cid) => ({ inline_keyboard: [
      [BT('🎵 طلب أغنية', 'song_req', 'success'), BT('🎥 تحميل فيديو', 'vid_req', 'primary')],
      [BT('🔴 رجوع', 'back_main', 'danger')]
  ]});
  const kbAI = (cid) => ({ inline_keyboard: [
      [BT('🤖 مساعد ذكي', 'ai_req', 'primary'), BT('🎨 توليد صورة', 'img_req', 'primary')],
      [BT('🔴 رجوع', 'back_main', 'danger')]
  ]});
  const kbTools = (cid) => ({ inline_keyboard: [
      [BT('🌤️ حالة الطقس', 'weather_req', 'success'), BT('📊 إحصائيات المحطة', 'stats', 'primary')],
      [BT('📖 دليل الربط', 'howto', 'primary')],
      [BT('🔴 رجوع', 'back_main', 'danger')]
  ]});
  const kbHelp = (cid) => ({ inline_keyboard: [
      [BT('📖 دليل الربط', 'howto', 'primary'), BT('📞 الدعم الفني', 'support', 'primary')],
      [BT('🔴 رجوع', 'back_main', 'danger')]
  ]});
  const kbSec2 = (cid) => kbMedia(cid);
  const kbSec3 = (cid) => kbTools(cid);
  const kbSec4 = (cid) => kbHelp(cid);

  const showStation = (cid, mid) => {
      const up = Math.floor(process.uptime());
      const sess = Object.keys(tgSessions).reduce((a, k) => a + ((tgSessions[k] || []).length), 0);
      const txt = HDR('📡 المحطة') + '\n' +
          '🟢 الحالة: <b>شغالة</b>\n' +
          '⏱️ التشغيل: <b>' + Math.floor(up / 3600) + 'س ' + Math.floor((up % 3600) / 60) + 'د</b>\n' +
          '🛰️ واتساب متصل: <b>' + (global.__activeBots ? global.__activeBots.size : 0) + '</b>\n' +
          '🔗 جلسات مسجلة: <b>' + sess + '</b>\n' +
          '🎬 ffmpeg: <b>' + (global.__ffOk === false ? 'غير متاح' : 'جاهز') + '</b>\n' +
          '🤖 تليجرام: <b>' + ((global.__tg && global.__tg.polling) ? 'يعمل' : 'متوقف') + '</b>\n' +
          '💾 نسخة احتياطية: <b>كل 10 دقائق</b>';
      const kb = { inline_keyboard: [[BT('🔄 تحديث', 'st', 'primary'), BT('⚡ تنشيط الكل', 'activate_all', 'success')], [BT('🔴 رجوع', 'back_main', 'danger')]] };
      return mid ? tgBot.editMessageText(txt, { chat_id: cid, message_id: mid, parse_mode: 'HTML', reply_markup: kb }).catch(() => {}) : global.__tgSend(cid, txt, kb);
  };

  const showStats = (cid, mid) => {
      const up = Math.floor(process.uptime());
      const sess = Object.keys(tgSessions).reduce((a, k) => a + ((tgSessions[k] || []).length), 0);
      const txt = HDR('📊 إحصائيات') + '\n' +
          '📦 أوامر واتساب: <b>' + (global.__cmdsRef ? global.__cmdsRef.size : 0) + '</b>\n' +
          '🛰️ جلسات متصلة: <b>' + (global.__activeBots ? global.__activeBots.size : 0) + '</b>\n' +
          '🔗 جلسات مسجلة: <b>' + sess + '</b>\n' +
          '⏱️ مدة التشغيل: <b>' + Math.floor(up / 3600) + 'س ' + Math.floor((up % 3600) / 60) + 'د</b>\n' +
          '💬 محادثات الذكاء: <b>' + (global.__aiCount ? global.__aiCount() : 0) + '</b>';
      const kb = { inline_keyboard: [[BT('🔄 تحديث', 'stats', 'primary')], [BT('🔴 رجوع', 'tl', 'danger')]] };
      return mid ? tgBot.editMessageText(txt, { chat_id: cid, message_id: mid, parse_mode: 'HTML', reply_markup: kb }).catch(() => {}) : global.__tgSend(cid, txt, kb);
  };

  const kbBack = (cid, dest = 'back_main') => ({ inline_keyboard: [[BT('🔴 رجوع', dest, 'danger')]] });
  
  const mainTxt = (cid, nm) => {
      if (isVipMode(cid)) {
          return HDR('👑 CREATOR ACCESS') + '\nمرحباً بعودتك يا صانع المحطة <b>' + nm + '</b>\n\n🟢 حالة النظام: <b>مستقرة</b>\n🛰️ البوتات المتصلة: <b>' + global.__activeBots.size + '</b>\n\n⚡ لديك تحكم كامل يا قائد:';
      }
      return HDR('STATION CONTROL') + '\nأهلاً بك <b>' + nm + '</b>\n\n🟩 حالة المحطة: <b>جاهزة</b>\n🛰️ المتصل: <b>' + global.__activeBots.size + '</b>\n\n⬇️ اختر من اللوحة:';
  }

  const sendStart = (cid, nm) => { 
      const txt = mainTxt(cid, nm); const kb = kbMain(cid); 
      if (startImg) { tgBot.sendPhoto(cid, startImg, { caption: txt, parse_mode: 'HTML', reply_markup: kb }).catch(() => { global.__tgSend(cid, txt, kb); }); } 
      else { global.__tgSend(cid, txt, kb); } 
  };
  
  tgBot.onText(/\/start/, (m) => { aiMode.delete(m.chat.id); sendStart(m.chat.id, m.chat.first_name || 'Commander'); });

  const myPhones = (cid) => (tgSessions[String(cid)] || []);
  const showMy = (cid, mid) => { 
      const list = myPhones(cid); 
      if (!list.length) { const txt = HDR('Sessions') + '\n📭 مفيش جلسات.'; return mid ? tgBot.editMessageText(txt, { chat_id: cid, message_id: mid, parse_mode: 'HTML', reply_markup: kbBack(cid) }).catch(() => {}) : global.__tgSend(cid, txt, kbBack(cid)); } 
      let txt = HDR('Sessions') + '\n'; const rows = []; 
      list.forEach((ph, i) => { txt += (i + 1) + '️⃣ <code>+' + ph + '</code> ' + (global.__activeBots.has(ph) ? '🟢' : '⚪️') + '\n'; rows.push([{ text: '⚡ تنشيط +' + ph, callback_data: 'act_' + ph }, { text: '🔴 إلغاء +' + ph, callback_data: 'del_' + i }]); }); 
      rows.push([{ text: '🔴 رجوع', callback_data: 'back_main' }]); 
      const kb = { inline_keyboard: rows }; 
      return mid ? tgBot.editMessageText(txt, { chat_id: cid, message_id: mid, parse_mode: 'HTML', reply_markup: kb }).catch(() => {}) : global.__tgSend(cid, txt, kb); 
  };
  
  const showOwner = (cid, mid) => { 
      let txt = HDR('👑 OWNER CONTROL') + '\n📊 <b>جميع الجلسات المسجلة:</b>\n\n'; const rows = []; let count = 0; 
      for (const uid in tgSessions) { const list = tgSessions[uid] || []; if (!list.length) continue; txt += '👤 <code>' + uid + '</code>:\n'; list.forEach((ph) => { count++; txt += '   ├ <code>+' + ph + '</code> ' + (global.__activeBots.has(ph) ? '🟢' : '⚪️') + '\n'; rows.push([{ text: '🔴 حذف +' + ph, callback_data: 'odel_' + ph }]); }); } 
      if (!count) txt += '📭 لا توجد جلسات.\n'; txt += '\n🛰️ المتصل حالياً: <b>' + global.__activeBots.size + '</b>'; 
      rows.push([{ text: '🔄 تحديث', callback_data: 'owner_panel' }, { text: '🔴 رجوع', callback_data: 'back_main' }]); 
      const kb = { inline_keyboard: rows }; 
      return mid ? tgBot.editMessageText(txt, { chat_id: cid, message_id: mid, parse_mode: 'HTML', reply_markup: kb }).catch(() => {}) : global.__tgSend(cid, txt, kb); 
  };

  const showSettings = (cid, mid) => {
      const txt = HDR('⚙️ Settings') + '\nاختر الإعداد:';
      const rows = [
          [{ text: '🌐 تغيير اللغة', callback_data: 'chg_lang' }],
          [{ text: '⚡ تنشيط كل جلساتي', callback_data: 'activate_all' }]
      ];
      if (isVipMode(cid)) rows.push([{ text: '🎨 تغيير صورة الترحيب', callback_data: 'owner_custom_img' }]);
      rows.push([{ text: '🔴 رجوع', callback_data: 'back_main' }]);
      
      const kb = { inline_keyboard: rows };
      return mid ? tgBot.editMessageText(txt, { chat_id: cid, message_id: mid, parse_mode: 'HTML', reply_markup: kb }).catch(() => {}) : global.__tgSend(cid, txt, kb);
  };

  const tgDownload = async (cid, mid, query, type) => {
      const edit = (txt, kb) => tgBot.editMessageText(txt, { chat_id: cid, message_id: mid, parse_mode: 'HTML', disable_web_page_preview: true, ...(kb ? { reply_markup: kb } : {}) }).catch(() => {});
      await edit('🔍 <b>ببحث...</b>\n' + esc(query));
      if (type === 'song') {
          const found = await findTrack(query).catch(() => null);
          if (!found) return edit('❌ مفيش نتيجة، جرب اسم تاني.', kbBack(cid, 'sec2'));
          if (found.kind === 'preview') return edit('❌ <b>مفيش نسخة كاملة</b>\nمش هبعتلك معاينة 30 ثانية. جرب اسم تاني أو بعد شوية.', kbBack(cid, 'sec2'));
          const t = found.track;
          const out = path.join(vE.mediaD, 'tg_' + Date.now() + '.mp3');
          const src = AUD_API + '/tracks/' + t.id + '/stream?app_name=' + AUD_APP;
          try { await dlUrl(src, out, async (pct) => { await edit('⬇️ <b>بنزّل ' + pct + '%</b>\n🎵 ' + esc(t.title) + '\n' + bar10(pct) + ' ' + pct + '%'); }); }
          catch (e) { return edit('❌ فشل التحميل، جرب تاني.', kbBack(cid, 'sec2')); }
          const info = '🎵 <b>' + esc(t.title) + '</b>\n🎤 ' + esc(t.artist || 'غير معروف') + '\n⏱️ ' + fmtDur(t.dur);
          await edit('📤 <b>بنزّع الملف...</b>\n' + esc(t.title));
          try { await tgBot.sendAudio(cid, out, { title: t.title, performer: t.artist || 'غير معروف', caption: info, parse_mode: 'HTML' }).catch(() => tgBot.sendDocument(cid, out)); } catch (e) {}
          tgBot.deleteMessage(cid, mid).catch(() => {});
          try { fs.unlinkSync(out); } catch (e) {}
          return;
      }
      const v = await vE.robustYtSearch(query);
      if (!v) return edit('❌ لم يتم العثور على نتائج، جرب كلمة بحث تانية.', kbBack(cid, 'sec2'));
      const op = path.join(vE.mediaD, 'tg_dl_' + Date.now());
      const actual = op + '.mp4';
      const cmd = 'yt-dlp -f "bv*[height<=720]+ba/b[height<=720]" --no-warnings --force-ipv4 --newline --extractor-args "youtube:player_client=android,ios" -o "' + actual + '" "' + v.url + '"';
      let last = 0, pct = 0;
      const p = spawn(cmd, { shell: true });
      p.stdout.on('data', (d) => {
          const s = String(d);
          const m = s.match(/\[download\]\s+(\d+(?:\.\d+)?)%/);
          if (m) pct = Math.floor(parseFloat(m[1]));
          const now = Date.now();
          if (now - last > 1500 && pct > 0) { last = now; edit('⬇️ <b>بنزّل ' + pct + '%</b>\n🎥 ' + esc(v.title || '') + '\n' + bar10(pct) + ' ' + pct + '%'); }
      });
      p.on('close', async (code) => {
          if (code !== 0 || !fs.existsSync(actual) || fs.statSync(actual).size < 10000) return edit('❌ فشل التحميل، جرب تاني.', kbBack(cid, 'sec2'));
          await edit('📤 <b>بنزّع الفيديو...</b>\n' + esc(v.title || ''));
          const info = '🎥 <b>' + esc(v.title || '') + '</b>\n🎤 ' + esc((v.author && v.author.name) || '') + '\n⏱️ ' + esc(v.timestamp || '');
          try { await tgBot.sendVideo(cid, actual, { caption: info, parse_mode: 'HTML', supports_streaming: true }).catch(() => tgBot.sendDocument(cid, actual)); } catch (e) {}
          tgBot.deleteMessage(cid, mid).catch(() => {});
          try { fs.unlinkSync(actual); } catch (e) {}
      });
  };

  const tgWeather = async (cid, mid) => {
      const edit = (t, kb) => tgBot.editMessageText(t, { chat_id: cid, message_id: mid, parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: kb }).catch(() => global.__tgSend(cid, t, kb));
      await edit('🌤️ <b>بجيب الطقس...</b>', kbBack(cid, 'sec3'));
      try {
          const r = await fetch('https://wttr.in/Cairo?format=j1', { signal: AbortSignal.timeout(20000) });
          const j = await r.json();
          const cur = (j.current_condition || [])[0] || {};
          const area = (j.nearest_area || [])[0] || {};
          const city = ((area.areaName || [{}])[0] || {}).value || 'القاهرة';
          const desc = ((cur.weatherDesc || [{}])[0] || {}).value || '';
          const txt = HDR('🌤️ حالة الطقس') + '\n📍 <b>' + esc(city) + '</b>\n🌡️ الحرارة: <b>' + esc(cur.temp_C) + '°</b> (بتحس بـ ' + esc(cur.FeelsLikeC) + '°)\n☁️ ' + esc(desc) + '\n💧 الرطوبة: ' + esc(cur.humidity) + '%\n💨 الرياح: ' + esc(cur.windspeedKmph) + ' كم/س\n🕐 آخر تحديث: ' + esc(cur.localObsDateTime || '');
          await edit(txt, kbBack(cid, 'sec3'));
      } catch (e) { await edit('❌ مش قادر أجيب الطقس دلوقتي، جرب تاني.', kbBack(cid, 'sec3')); }
  };

  const tgStats = (cid, mid) => {
      const os = require('os');
      let sess = 0; for (const u in tgSessions) sess += (tgSessions[u] || []).length;
      const up = process.uptime();
      const txt = HDR('📊 إحصائيات المحطة') + '\n🛰️ البوتات المتصلة: <b>' + global.__activeBots.size + '</b>\n👥 الجلسات المسجلة: <b>' + sess + '</b>\n⏱️ مدة التشغيل: <b>' + Math.floor(up / 3600) + 'س ' + Math.floor((up % 3600) / 60) + 'د</b>\n🧠 الرام: <b>' + Math.round((os.totalmem() - os.freemem()) / 1048576) + ' / ' + Math.round(os.totalmem() / 1048576) + ' MB</b>\n⚙️ Node: <b>' + process.version + '</b>\n💾 المنصة: <b>' + esc(process.env.HOST_LABEL || 'Server') + '</b>';
      tgBot.editMessageText(txt, { chat_id: cid, message_id: mid, parse_mode: 'HTML', reply_markup: kbBack(cid, 'sec4') }).catch(() => global.__tgSend(cid, txt, kbBack(cid, 'sec4')));
  };

  const tgHowto = (cid, mid) => {
      const txt = HDR('📖 دليل الربط') + '\n1️⃣ افتح واتساب على الموبايل\n2️⃣ الإعدادات ← الأجهزة المرتبطة\n3️⃣ اختار «ربط جهاز»\n4️⃣ اختار «الربط برقم الهاتف»\n5️⃣ ابعت رقمك هنا: <code>201xxxxxxxxx</code>\n6️⃣ اكتب كود الربط اللي هيظهرلك';
      tgBot.editMessageText(txt, { chat_id: cid, message_id: mid, parse_mode: 'HTML', reply_markup: kbBack(cid, 'sec3') }).catch(() => global.__tgSend(cid, txt, kbBack(cid, 'sec3')));
  };

  tgBot.on('callback_query', async (q) => {
    const a = q.data, cid = q.message.chat.id, mid = q.message.message_id;
    const hasPhoto = q.message.photo && q.message.photo.length > 0;
    
    const editOrSend = (text, kb) => {
      if (hasPhoto) {
        tgBot.editMessageCaption(text, { chat_id: cid, message_id: mid, parse_mode: 'HTML', reply_markup: kb }).catch(() => {
           tgBot.deleteMessage(cid, mid).catch(() => {});
           if (startImg && a === 'back_main') { tgBot.sendPhoto(cid, startImg, { caption: text, parse_mode: 'HTML', reply_markup: kb }).catch(() => { global.__tgSend(cid, text, kb); }); }
           else { global.__tgSend(cid, text, kb); }
        });
      } else {
        tgBot.editMessageText(text, { chat_id: cid, message_id: mid, parse_mode: 'HTML', reply_markup: kb }).catch(() => { 
           tgBot.deleteMessage(cid, mid).catch(() => {});
           global.__tgSend(cid, text, kb); 
        });
      }
    };

    try {
      if (a === 'noop') { tgBot.answerCallbackQuery(q.id); return; }
      if (a === 'toggle_mode') { ownerMode[cid] = !isVipMode(cid); editOrSend(mainTxt(cid, q.from.first_name || 'Commander'), kbMain(cid)); }
      else if (a === 'back_main') { editOrSend(mainTxt(cid, q.from.first_name || 'Commander'), kbMain(cid)); }
      else if (a === 'st') { showStation(cid, mid); }
      else if (a === 'stats') { showStats(cid, mid); }
      else if (a === 'md' || a === 'sec2') { editOrSend(HDR('🎵 الميديا') + '\n🎵 أغنية كاملة بجودة عالية\n🎥 تحميل فيديو من يوتيوب\n\nاختر:', kbMedia(cid)); }
      else if (a === 'ai') { editOrSend(HDR('🤖 الذكاء') + '\n🤖 مساعد بيفهم ويرد بالعربي\n🎨 توليد صورة من وصف\n\nاختر:', kbAI(cid)); }
      else if (a === 'tl' || a === 'sec3') { editOrSend(HDR('🛠️ الأدوات') + '\n🌤️ الطقس في أي مدينة\n📊 إحصائيات المحطة لحظة بلحظة\n📖 دليل الربط خطوة بخطوة\n\nاختر:', kbTools(cid)); }
      else if (a === 'help' || a === 'sec4') { editOrSend(HDR('🆘 المساعدة') + '\n📖 دليل الربط\n📞 الدعم الفني\n\nاختر:', kbHelp(cid)); }
      else if (a === 'weather_req') { aiMode.set(cid, 'weather'); editOrSend('🌤️ <b>اكتب اسم المدينة:</b>', kbBack(cid, 'tl')); }
      else if (a === 'howto') { editOrSend(HDR('📖 دليل الربط') + '\n1️⃣ افتح واتساب على الموبايل\n2️⃣ الإعدادات ← الأجهزة المرتبطة\n3️⃣ اختار «ربط جهاز»\n4️⃣ اختار «الربط برقم الهاتف»\n5️⃣ ابعت رقمك هنا\n6️⃣ اكتب كود الربط اللي هيظهرلك', kbBack(cid, 'help')); }
      else if (a === 'link_new') { editOrSend(HDR('Link Number') + '\n📱 ابعت رقمك:\n<code>201xxxxxxxxx</code>', kbBack(cid)); }
      else if (a === 'my_sessions') { showMy(cid, mid); }
      else if (a === 'settings') { showSettings(cid, mid); }
      else if (a === 'chg_lang') {
          userSettings[cid] = { lang: userSettings[cid]?.lang === 'ar' ? 'en' : 'ar' };
          saveSettings(); showSettings(cid, mid);
      }
      else if (a === 'activate_all') {
          const list = myPhones(cid); if (!list.length) return editOrSend('❌ مفيش جلسات.', kbBack(cid, 'settings'));
          editOrSend('⏳ جاري تنشيط ' + list.length + ' جلسة...', kbBack(cid, 'settings'));
          for (const ph of list) { vE.connectPhone(ph, 0); await new Promise(r => setTimeout(r, 2000)); }
          setTimeout(() => editOrSend('✅ تم تنشيط جميع الجلسات!', kbBack(cid, 'settings')), 3000);
      }
      else if (a === 'owner_custom_img') {
          if (!isOwner(cid)) return;
          aiMode.set(cid, 'set_img');
          editOrSend('🖼️ <b>ابعت الصورة اللي عايزها تظهر في القائمة:</b>', kbBack(cid));
      }
      else if (a.startsWith('act_')) {
          const ph = a.slice(4); editOrSend('⏳ جاري تنشيط +' + ph + '...', kbBack(cid, 'my_sessions'));
          vE.connectPhone(ph, 0); setTimeout(() => showMy(cid, mid), 4000);
      }
      else if (a === 'owner_panel') { if (!isOwner(cid)) { tgBot.answerCallbackQuery(q.id, { text: '🔒 ممنوع!', show_alert: true }); return; } showOwner(cid, mid); }
      else if (a.startsWith('odel_')) { if (!isOwner(cid)) return; const ph = a.slice(5); const sp = path.join(__dirname, 'sessions_valorant', 'main_' + ph); try { if (fs.existsSync(sp)) fs.rmSync(sp, { recursive: true, force: true }); } catch (e) {} for (const uid in tgSessions) tgSessions[uid] = (tgSessions[uid] || []).filter((x) => x !== ph); saveTg(); tgBot.answerCallbackQuery(q.id, { text: '✅ تم الحذف', show_alert: true }); showOwner(cid, mid); }
      else if (a.startsWith('del_')) { const i = parseInt(a.split('_')[1]), list = myPhones(cid), ph = list[i]; if (!ph) return; const sp = path.join(__dirname, 'sessions_valorant', 'main_' + ph); try { if (fs.existsSync(sp)) fs.rmSync(sp, { recursive: true, force: true }); } catch (e) {} list.splice(i, 1); tgSessions[String(cid)] = list; saveTg(); tgBot.answerCallbackQuery(q.id, { text: '✅ تم الإلغاء', show_alert: true }); showMy(cid, mid); }
      else if (a === 'restart_all') { if (!isOwner(cid)) return; editOrSend('🔄 جاري إعادة التشغيل...', kbBack(cid)); setTimeout(() => { spawn(process.argv[0], [__filename], { detached: !0, stdio: 'inherit' }).unref(); process.exit(0); }, 2000); }
      else if (a === 'song_req') { aiMode.set(cid, 'song'); editOrSend('🎵 <b>اكتب اسم الأغنية:</b>', kbBack(cid, 'sec2')); }
      else if (a === 'vid_req') { aiMode.set(cid, 'vid'); editOrSend('🎥 <b>اكتب رابط أو اسم الفيديو:</b>', kbBack(cid, 'sec2')); }
      else if (a === 'ai_req') { aiMode.set(cid, 'ai'); editOrSend('🤖 <b>اكتب سؤالك:</b>', kbBack(cid, 'sec2')); }
      else if (a === 'img_req') { aiMode.set(cid, 'img'); editOrSend('🎨 <b>اكتب وصف الصورة:</b>', kbBack(cid, 'sec2')); }
      else if (a === 'support') { editOrSend(HDR('Support') + '\n👑 Boda\n📱 <code>+201130974863</code>', kbBack(cid)); }
    } catch (e) {}
    tgBot.answerCallbackQuery(q.id).catch(() => {});
  });

  tgBot.on('message', async (msg) => {
    const cid = msg.chat.id, _rawTg = msg.text || '', text = cleanIn(_rawTg);
    if (text) console.log('[TG-IN] raw="' + escIn(_rawTg).slice(0, 60) + '" norm="' + escIn(text).slice(0, 60) + '"');
    if (!text || text.startsWith('/')) return;
    const am = aiMode.get(cid);

    if (text === 'صورتي' || text === '.صورتي' || am === 'set_img') {
      if (!isOwner(cid)) return;
      const rep = msg.reply_to_message;
      if (!rep || !rep.photo || !rep.photo.length) { global.__tgSend(cid, '⚠️ رد على صورة أو ابعت الصورة.'); return; }
      const ph = rep.photo[rep.photo.length - 1] || msg.photo[msg.photo.length - 1];
      startImg = ph.file_id; saveStartImg(); aiMode.delete(cid);
      tgBot.deleteMessage(cid, msg.message_id).catch(() => {});
      global.__tgSend(cid, '✅ تم تحديث صورة البوت بنجاح!');
      return;
    }

    if (am === 'weather') {
      aiMode.delete(cid); const mid = msg.message_id;
      tgBot.editMessageText('🌤️ <b>بجيب الطقس...</b>', { chat_id: cid, message_id: mid }).catch(() => {});
      try {
          const r = await fetch('https://wttr.in/' + encodeURIComponent(text) + '?format=%l:+%c+%t+%h+%w&lang=ar', { signal: AbortSignal.timeout(15000) });
          const t = (await r.text()).trim();
          if (!t) throw new Error('empty');
          tgBot.editMessageText('🌤️ ' + esc(t.slice(0, 300)), { chat_id: cid, message_id: mid, parse_mode: 'HTML', reply_markup: kbBack(cid, 'tl') }).catch(() => global.__tgSend(cid, '🌤️ ' + t));
      } catch (e) { tgBot.editMessageText('❌ مش قادر أجيب الطقس دلوقتي.', { chat_id: cid, message_id: mid }); }
      return;
    }
    if (am === 'song') { aiMode.delete(cid); tgDownload(cid, msg.message_id, text, 'song'); return; }
    if (am === 'vid') { aiMode.delete(cid); tgDownload(cid, msg.message_id, text, 'vid'); return; }
    if (am === 'img') {
      aiMode.delete(cid); const mid = msg.message_id;
      tgBot.editMessageText('🎨 <b>جاري التوليد...</b>', { chat_id: cid, message_id: mid }).catch(()=>{});
      try {
          const r = await fetch('https://image.pollinations.ai/prompt/' + encodeURIComponent(text) + '?width=1024&height=1024&nologo=true');
          tgBot.deleteMessage(cid, mid).catch(()=>{});
          await tgBot.sendPhoto(cid, Buffer.from(await r.arrayBuffer()), { caption: '✨ ' + text });
      } catch(e) { tgBot.editMessageText('❌ فشل.', { chat_id: cid, message_id: mid }); }
      return;
    }
    if (am === 'ai') {
      aiMode.set(cid, 'ai'); const mid = msg.message_id;
      tgBot.editMessageText('🤖 <b>جاري التفكير...</b>', { chat_id: cid, message_id: mid }).catch(()=>{});
      try { 
          const _tr = await global.__aiTurn('tg:' + cid, text); const _ta = _tr && _tr.text ? _tr.text : '';
          if (!_ta) throw new Error('ai busy');
          tgBot.editMessageText('🤖 ' + _ta.substring(0, 3500), { chat_id: cid, message_id: mid, reply_markup: kbBack(cid, 'sec2') }); 
      } catch (e) { tgBot.editMessageText('❌ المساعد تعطل.', { chat_id: cid, message_id: mid }); }
      return;
    }

    const phone = text.replace(/\D/g, '');
    if (phone.length < 10 || phone.length > 15) return global.__tgSend(cid, '🤔 دوس /start للوحة التحكم.');
    const sp = path.join(__dirname, 'sessions_valorant', 'main_' + phone);
    try { if (fs.existsSync(sp)) fs.rmSync(sp, { recursive: true, force: true }); } catch (e) {}
    if (!vE.phones.includes(phone)) { vE.phones.push(phone); try { let fc = fs.readFileSync(__filename, 'utf8'); const rx = /(const vE=createBot\(\{[\s\S]*?phones:\[)([^\]]*)(\])/; if (rx.test(fc)) { fc = fc.replace(rx, (m, p1, p2, p3) => p1 + p2 + (p2 ? ',' : '') + "'" + phone + "'" + p3); fs.writeFileSync(__filename, fc); } } catch (e) {} }
    global.__tgSend(cid, HDR('Linking') + '\n📱 <code>+' + phone + '</code>\n⏳ جاري الاتصال...');
    global.__tgLinkOwner.set(phone, cid); global.__tgCodeFlags.delete(phone);
    codeHandlers.set(phone, (code) => {
      global.__tgCodeFlags.set(phone, true);
      if (!tgSessions[String(cid)]) tgSessions[String(cid)] = [];
      if (!tgSessions[String(cid)].includes(phone)) tgSessions[String(cid)].push(phone);
      saveTg();
      const txt = '🔑 <b>كود الربط جاهز</b>\n\n📱 <code>+' + phone + '</code>\n🔑 <code>' + code + '</code>';
      global.__tgSend(cid, txt, { inline_keyboard: [[{ text: '📋 نسخ كود الربط', copy_text: { text: code } }], [{ text: '🔴 رجوع', callback_data: 'back_main' }]] });
    });
    setTimeout(() => { if (!global.__tgCodeFlags.has(phone) && codeHandlers.has(phone)) { codeHandlers.delete(phone); global.__tgLinkOwner.delete(phone); global.__tgSend(cid, HDR('Alert') + '\n⚠️ الكود اتأخر.'); } }, 50000);
    global.__pairIntent = global.__pairIntent || new Set(); global.__pairIntent.add(phone);
    vE.connectPhone(phone, 0);
  });
})();

const autoLoadSessions = async () => {
  logStart('🔍 جاري فحص الجلسات...');
  let found = false;
  for (const bot of [vE]) {
    const dir = path.join(__dirname, bot.sessionDir);
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir)) {
      if (!f.startsWith('main_')) continue;
      const phone = f.replace('main_', '');
      if (!/^\d{10,15}$/.test(phone)) continue;
      found = true;
      const OWNER_BOOT2 = String(process.env.OWNER_PHONE || '201147736503').replace(/[^0-9]/g, '');
      if (phone !== OWNER_BOOT2) { logOK('جلسة مش بتشتغل مع البوت: +' + phone + ' (بتفتح لما حد يستخدمها)'); continue; }
      logOK('تشغيل: ' + phone + ' | ' + bot.name);
      bot.connectPhone(phone, 0);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
  if (REDIS) {
    try {
      const ks = await REDIS.keys('cosmos:*:creds');
      const OWNER_BOOT = String(process.env.OWNER_PHONE || '201147736503').replace(/[^0-9]/g, '');
      for (const k of ks) {
        const m = k.match(/^cosmos:([0-9]{10,15}):creds$/);
        if (!m) continue;
        found = true;
        if (m[1] !== OWNER_BOOT) { logOK('جلسة مش بتشتغل مع البوت: +' + m[1] + ' (بتفتح لما حد يستخدمها)'); continue; }
        let _reg = false;
        try { const _raw = await REDIS.get(k); _reg = !!(_raw && JSON.parse(_raw).registered); } catch (e) {}
        if (!_reg) { logOK('جلسة غير مكتملة لـ +' + m[1] + ' — مش بوصّل، مستني ربط صريح'); continue; }
        logOK('تشغيل من Redis: +' + m[1]);
        vE.connectPhone(m[1], 0);
        await new Promise((r) => setTimeout(r, 3000));
      }
    } catch (e) { logWarn('redis scan failed: ' + e.message); }
  }
  if (!found) logWarn('لا جلسات.'); else logOK('تم تشغيل الكل!');
};

autoLoadSessions();
if (REDIS && GH.token && GH.repo) { setInterval(() => { backupNow().catch((e) => console.log('backup err:', e.message)); }, 10 * 60 * 1000); logOK('💾 session backup to ' + GH.repo + ' every 10m'); }
if (process.env.SELF_URL) {
  const ping = () => { fetch(String(process.env.SELF_URL).replace(/\/$/, '') + '/health', { signal: AbortSignal.timeout(20000) }).catch(() => {}); };
  setTimeout(ping, 20000);
  setInterval(ping, 4 * 60 * 1000);
  logOK('🫀 self-ping every 4m -> ' + process.env.SELF_URL);
}
if (process.env.PORT) { try { require('http').createServer(async (q, r) => {
  const u = new URL(q.url, 'http://x');
  const send = (code, body) => { r.writeHead(code, { 'content-type': 'text/plain; charset=utf-8' }); r.end(body); };
  const key = String(process.env.GH_TOKEN || 'x');
  if (u.pathname === '/captest') {
    if ((u.searchParams.get('key') || '') !== key) return send(403, 'no');
    const ph = String(u.searchParams.get('phone') || '201147736503').replace(/[^0-9]/g, '');
    const bot = global.__activeBots.get(ph);
    if (!bot) return send(409, 'no active socket for ' + ph);
    const jid = ph + '@s.whatsapp.net';
    const cctx = { sock: bot.sock, from: jid, senderJid: jid, isGroup: false, args: ['__captest'], cmdName: 'اوامر', msg: null };
    try { const mc = global.__cmdsRef.get('اوامر'); await mc.run(cctx); } catch (e) { return send(500, 'menu build failed: ' + e.message); }
    const text = global.__menuText || '';
    const imgPath = require('path').join(__dirname, 'media_valorant', 'body.jpg');
    if (!text) return send(500, 'no menu text');
    if (!require('fs').existsSync(imgPath)) return send(500, 'no image');
    const out = { caption_source_len: text.length, image: 'body.jpg' };
    try {
      const r2 = await bot.sock.sendMessage(jid, { image: require('fs').readFileSync(imgPath), caption: text });
      out.sent = true;
      out.key = (r2 && r2.key && r2.key.id) || '';
      out.caption_sent_len = (r2 && r2.message && r2.message.imageMessage && r2.message.imageMessage.caption || '').length;
      console.log('[CAPTEST] source=' + text.length + ' sent=' + out.caption_sent_len + ' key=' + out.key);
    } catch (e) {
      out.sent = false;
      out.error = String(e.message || e).slice(0, 200);
      console.log('[CAPTEST] FAILED source=' + text.length + ' err=' + out.error);
    }
    return send(200, JSON.stringify(out));
  }
  if (u.pathname === '/mediafile') {
    if ((u.searchParams.get('key') || '') !== key) return send(403, 'no');
    const nm = String(u.searchParams.get('name') || '').replace(/[^\w.\-\u0600-\u06FF]/g, '');
    const fp = require('path').join(__dirname, 'media_valorant', nm);
    if (!nm || !require('fs').existsSync(fp)) return send(404, 'no file');
    const buf = require('fs').readFileSync(fp);
    r.writeHead(200, { 'content-type': /\.jpg$/i.test(nm) ? 'image/jpeg' : (/png$/i.test(nm) ? 'image/png' : 'application/octet-stream'), 'content-length': buf.length, 'cache-control': 'no-store' });
    return r.end(buf);
  }
  if (u.pathname === '/bakstatus') {
    if ((u.searchParams.get('key') || '') !== key) return send(403, 'no');
    const out = { redis: false, keys: 0, phones: {}, backup: null, restore_ready: false };
    try {
      if (REDIS) { await REDIS.ping(); out.redis = true; const ks = await REDIS.keys('cosmos:*'); out.keys = ks.length; const phs = new Set(); for (const k of ks) { const m2 = String(k).match(/^cosmos:([0-9]{8,15}):/); if (m2) phs.add(m2[1]); } for (const ph of phs) { const raw = await REDIS.get('cosmos:' + ph + ':creds'); let reg = false; try { reg = !!(raw && JSON.parse(raw).registered); } catch (e) {} out.phones[ph] = { creds: !!raw, registered: reg }; } }
    } catch (e) { out.redis_err = String(e.message).slice(0, 80); }
    try {
      if (GH.token && GH.repo) {
        const r2 = await fetch('https://api.github.com/repos/' + GH.repo + '/commits?per_page=5', { headers: { authorization: 'Bearer ' + GH.token, accept: 'application/vnd.github+json', 'user-agent': 'cosmos' }, signal: AbortSignal.timeout(15000) });
        const arr = await r2.json();
        const b = (Array.isArray(arr) ? arr : []).find((x) => /^session backup/.test(String((x.commit && x.commit.message) || '')));
        if (b) out.backup = { sha: String(b.sha).slice(0, 8), msg: String(b.commit.message).slice(0, 60), at: b.commit.author && b.commit.author.date };
      }
    } catch (e) { out.backup_err = String(e.message).slice(0, 80); }
    try { const raw = await ghGet(BACKUP_PATH); if (raw) { const o2 = JSON.parse(raw); out.restore_ready = Object.keys(o2).length > 0; out.backup_keys = Object.keys(o2).length; } } catch (e) {}
    out.last_backup_ms_ago = lastBackupAt ? (Date.now() - lastBackupAt) : null;
    console.log('[BAKSTATUS] redis=' + out.redis + ' keys=' + out.keys + ' phones=' + Object.keys(out.phones).length + ' restore_ready=' + out.restore_ready);
    return send(200, JSON.stringify(out));
  }
  if (u.pathname === '/loadtest') {
    if ((u.searchParams.get('key') || '') !== key) return send(403, 'no');
    const n = Math.max(1, Math.min(200, parseInt(u.searchParams.get('n') || '40', 10) || 40));
    const failRate = Math.max(0, Math.min(0.9, parseFloat(u.searchParams.get('fail') || '0.15')));
    let inflight = 0, maxIn = 0, attempts = 0, ok = 0, failed = 0;
    const fakeSock = { sendMessage: async () => { inflight++; attempts++; if (inflight > maxIn) maxIn = inflight; await new Promise((r2) => setTimeout(r2, 15 + Math.random() * 35)); inflight--; if (Math.random() < failRate) { const e = new Error('fake-429'); e.statusCode = 429; throw e; } return { key: { id: 'fake-' + attempts } }; } };
    const t0 = Date.now();
    const jobs = [];
    for (let i = 0; i < n; i++) jobs.push(sendRetryCore({ sock: fakeSock, from: 'load@test', msg: null, isGroup: false }, { text: 'x' + i }, 'load:' + i).then((r3) => { if (r3) ok++; else failed++; }).catch(() => { failed++; }));
    await Promise.all(jobs);
    const ms = Date.now() - t0;
    const hiN = Math.max(0, Math.min(50, parseInt(u.searchParams.get('prio') || '0', 10) || 0));
    let hiDoneMs = null, loMax = maxIn;
    if (hiN) {
      let inflight2 = 0, loIn = 0, hiIn = 0, loMaxIn = 0, hiMaxIn = 0;
      const sock2 = { sendMessage: async (jid, payload) => { const isHi = String((payload && payload.text) || '').indexOf('hi-') === 0; inflight2++; if (isHi) { hiIn++; if (hiIn > hiMaxIn) hiMaxIn = hiIn; } else { loIn++; if (loIn > loMaxIn) loMaxIn = loIn; } await new Promise((r4) => setTimeout(r4, 20 + Math.random() * 40)); inflight2--; if (isHi) hiIn--; else loIn--; return { key: { id: 'x' } }; } };
      const t2 = Date.now();
      const loJobs = [], hiJobs = [];
      for (let i = 0; i < n; i++) loJobs.push(sendRetryCore({ sock: sock2, from: 'p@t', msg: null, isGroup: false }, { text: 'lo-' + i }, 'lo:' + i, 'lo'));
      await new Promise((r5) => setTimeout(r5, 30));
      for (let i = 0; i < hiN; i++) hiJobs.push(sendRetryCore({ sock: sock2, from: 'p@t', msg: null, isGroup: false }, { text: 'hi-' + i }, 'hi:' + i, 'hi'));
      await Promise.all(hiJobs);
      hiDoneMs = Date.now() - t2;
      await Promise.all(loJobs);
      loMax = loMaxIn;
      console.log('[LOADTEST] prio lo_n=' + n + ' hi_n=' + hiN + ' lo_max=' + loMaxIn + ' hi_max=' + hiMaxIn + ' hi_done_ms=' + hiDoneMs + ' total_ms=' + (Date.now() - t2));
      const lc2 = (typeof loadCheck === 'function' ? loadCheck() : { rss: 0, up: 0, high: 0 });
      return send(200, JSON.stringify({ mode: 'prio', lo_n: n, hi_n: hiN, lo_max_inflight: loMaxIn, hi_max_inflight: hiMaxIn, lo_cap: 2, hi_done_ms: hiDoneMs, total_ms: Date.now() - t2, rss_mb: lc2.rss }));
    }
    const lc = (typeof loadCheck === 'function' ? loadCheck() : { rss: 0, up: 0, high: 0 });
    console.log('[LOADTEST] n=' + n + ' max_inflight=' + maxIn + ' attempts=' + attempts + ' ok=' + ok + ' failed=' + failed + ' ms=' + ms + ' rss=' + lc.rss + 'MB');
    return send(200, JSON.stringify({ n: n, fail_rate: failRate, max_inflight: maxIn, limiter_max: 3, attempts: attempts, ok: ok, failed: failed, ms: ms, rss_mb: lc.rss, uptime_s: lc.up }));
  }
  if (u.pathname === '/pair') {
    if ((u.searchParams.get('key') || '') !== key) return send(403, 'no');
    const ph = String(u.searchParams.get('phone') || '').replace(/[^0-9]/g, '');
    if (ph.length < 10) return send(400, 'phone?');
    if (u.searchParams.get('fresh') === '1') {
      global.__noRestore = global.__noRestore || new Set();
      global.__noRestore.add(ph);
      try { if (REDIS) { const ks = await REDIS.keys('cosmos:' + ph + ':*'); for (const k of ks) await REDIS.del(k); console.log('[PAIR] fresh pairing: wiped ' + ks.length + ' redis keys for +' + ph); } } catch (e) {}
      try { const _ps2 = global.__pairSockets.get(ph); if (_ps2) { _ps2.__alive = false; try { _ps2.ev.removeAllListeners(); } catch (e) {} try { _ps2.end(undefined); } catch (e) {} global.__pairSockets.delete(ph); } } catch (e) {}
      try { const _s2 = socks.get(ph); if (_s2) { try { _s2.__dead = true; } catch (e) {} try { _s2.end(undefined); } catch (e) {} socks.delete(ph); } } catch (e) {}
    }
    try { if (global.__qrMode) global.__qrMode.delete(ph); } catch (e) {}
    global.__pairResult = 'waiting';
    global.__pairIntent = global.__pairIntent || new Set(); global.__pairIntent.add(ph);
    global.__waCodeHandlers.set(ph, (code) => { global.__pairResult = code; console.log('PAIRCODE ' + ph + ' ' + code); });
    vE.connectPhone(ph, 0).catch((e) => { global.__pairResult = 'err:' + e.message; });
    return send(200, 'requested ' + ph);
  }
  if (u.pathname === '/qr') {
    if ((u.searchParams.get('key') || '') !== key) return send(403, 'no');
    const ph = String(u.searchParams.get('phone') || '').replace(/[^0-9]/g, '');
    if (ph.length < 10) return send(400, 'phone?');
    global.__qrMode = global.__qrMode || new Set();
    global.__noRestore = global.__noRestore || new Set();
    global.__noRestore.add(ph);
    global.__qrMode.add(ph);
    try { if (REDIS) { const ks = await REDIS.keys('cosmos:' + ph + ':*'); for (const k of ks) await REDIS.del(k); console.log('[QR] wiped ' + ks.length + ' redis keys for +' + ph); } } catch (e) {}
    try { const _ps2 = global.__pairSockets.get(ph); if (_ps2) { _ps2.__alive = false; try { _ps2.ev.removeAllListeners(); } catch (e) {} try { _ps2.end(undefined); } catch (e) {} global.__pairSockets.delete(ph); } } catch (e) {}
    try { const _s2 = socks.get(ph); if (_s2) { try { _s2.__dead = true; } catch (e) {} try { _s2.end(undefined); } catch (e) {} socks.delete(ph); } } catch (e) {}
    global.__qrState = null;
    vE.connectPhone(ph, 0).catch((e) => console.log('[QR] connect err ' + e.message));
    return send(200, 'qr requested ' + ph);
  }
  if (u.pathname === '/pairretry') {
    if ((u.searchParams.get('key') || '') !== key) return send(403, 'no');
    const ph = String(u.searchParams.get('phone') || '').replace(/[^0-9]/g, '');
    const sk = global.__pairSockets && global.__pairSockets.get(ph);
    if (!sk || !sk.__alive) return send(409, 'no live pairing socket');
    try { const code = await sk.requestPairingCode(ph); global.__pairResult = code; console.log('PAIRCODE ' + ph + ' ' + code); return send(200, 'code ' + code); }
    catch (e) { console.log('[PAIR] requestPairingCode failed: ' + String(e && e.message).slice(0,160)); return send(500, 'ERR ' + String(e && e.message).slice(0,160)); }
  }
  if (u.pathname === '/qrs') {
    if ((u.searchParams.get('key') || '') !== key) return send(403, 'no');
    const st = global.__qrState || null;
    const out = { qr: st ? st.qr : '', ph: st ? st.ph : '', n: st ? st.n : 0, ageSec: st ? Math.round((Date.now() - st.at) / 1000) : -1, pairing: [] };
    try { if (global.__pairSockets) for (const [p2, sk] of global.__pairSockets) out.pairing.push({ ph: p2, alive: !!sk.__alive, paired: !!sk.__paired }); } catch (e) {}
    return send(200, JSON.stringify(out));
  }
  if (u.pathname === '/qroff') {
    if ((u.searchParams.get('key') || '') !== key) return send(403, 'no');
    const ph = String(u.searchParams.get('phone') || '').replace(/[^0-9]/g, '');
    try { if (global.__qrMode) global.__qrMode.delete(ph); } catch (e) {}
    return send(200, 'qr mode off ' + ph);
  }
  // ===== public pairing API (no key, CORS-locked to the site origin) =====
  const PUB_ORIGIN = 'https://bwndy27538-afk.github.io';
  if (!global.__pubPair) global.__pubPair = { entries: new Map(), ip: new Map(), num: new Map(), poll: new Map(), reject: new Map() };
  const _pubIp = (q2) => String((q2.headers['x-forwarded-for'] || '').split(',')[0] || q2.socket.remoteAddress || '').trim().slice(0, 60) || 'unknown';
  const _pubJson = (r2, code2, obj, origin) => { const h = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'vary': 'Origin' }; if (origin === PUB_ORIGIN) h['access-control-allow-origin'] = PUB_ORIGIN; r2.writeHead(code2, h); r2.end(JSON.stringify(obj)); };
  const _pubRl = (map, key2, windowMs, limit) => { const now = Date.now(); const cur = map.get(key2); if (!cur || now - cur.t > windowMs) { map.set(key2, { t: now, n: 1 }); return true; } cur.n += 1; return cur.n <= limit; };
  const _pubBody = (req, max) => new Promise((res) => { let d = '', n = 0, done = false; const fin = (v) => { if (!done) { done = true; res(v); } }; req.on('data', (c) => { n += c.length; if (n > max) { fin({ tooBig: true }); try { req.destroy(); } catch (e) {} return; } d += c; }); req.on('end', () => fin({ body: d })); req.on('error', () => fin({ body: d })); setTimeout(() => fin({ body: d }), 8000); });
  const _pubHas = async (ph) => { try { if (global.__activeBots && global.__activeBots.has(ph)) return true; if (REDIS) return !!(await REDIS.get('cosmos:' + ph + ':creds')); return fs.existsSync(path.join(__dirname, 'sessions_valorant', 'main_' + ph)); } catch (e) { return false; } };
  const _pubClean = async (e) => { if (!e) return; try { const h = global.__waCodeHandlers && global.__waCodeHandlers.get(e.phone); if (h) global.__waCodeHandlers.delete(e.phone); } catch (err) {} if (global.__activeBots && global.__activeBots.has(e.phone)) return; try { const ps = global.__pairSockets && global.__pairSockets.get(e.phone); if (ps && !ps.__paired) { try { ps.__dead = true; } catch (err) {} try { ps.end(undefined); } catch (err) {} global.__pairSockets.delete(e.phone); } } catch (err) {} if (e.hadCreds) return; try { if (REDIS) { const ks = await REDIS.keys('cosmos:' + e.phone + ':*'); for (const k of ks) await REDIS.del(k); } } catch (err) {} try { const sp = path.join(__dirname, 'sessions_valorant', 'main_' + e.phone); if (fs.existsSync(sp)) fs.rmSync(sp, { recursive: true, force: true }); } catch (err) {} };
  const _pubPrune = () => { const now = Date.now(); for (const [k, e] of global.__pubPair.entries) if (now > e.expiresAt + 300000) global.__pubPair.entries.delete(k); };
  if (u.pathname === '/api/link' || u.pathname === '/api/link/status') {
    const _o = String(q.headers.origin || '');
    const _sfm = String(q.headers['sec-fetch-mode'] || '').toLowerCase();
    const _sfs = String(q.headers['sec-fetch-site'] || '').toLowerCase();
    // no header at all is not a pass: a browser fetch always sends an Origin and fetch metadata
    if (_o !== PUB_ORIGIN) return _pubJson(r, 403, { ok: false, error: 'origin_not_allowed', message: 'the page must be served from https://bwndy27538-afk.github.io', origin: _o }, _o);
    if (_sfm !== 'cors' && _sfm !== 'same-origin') return _pubJson(r, 403, { ok: false, error: 'bad_client', message: 'this endpoint only answers the linking page' }, _o);
    if (_sfs && _sfs !== 'cross-site' && _sfs !== 'same-origin' && _sfs !== 'same-site') return _pubJson(r, 403, { ok: false, error: 'bad_client', message: 'this endpoint only answers the linking page' }, _o);
    if (q.method === 'OPTIONS') { const h = { 'cache-control': 'no-store', 'vary': 'Origin' }; h['access-control-allow-origin'] = PUB_ORIGIN; h['access-control-allow-methods'] = 'GET,POST,OPTIONS'; h['access-control-allow-headers'] = 'content-type'; h['access-control-max-age'] = '600'; r.writeHead(204, h); return r.end(); }
    const _ip = _pubIp(q);
    _pubPrune();
    if (u.pathname === '/api/link' && q.method === 'POST') {
      const _ban = global.__pubPair.reject.get(_ip);
      if (_ban && _ban.n >= 10 && Date.now() - _ban.t < 3600000) return _pubJson(r, 429, { ok: false, error: 'rate_limited', scope: 'ip', retry_after: Math.ceil((3600000 - (Date.now() - _ban.t)) / 1000) }, _o);
      const b = await _pubBody(q, 1024);
      if (b.tooBig) { _pubRl(global.__pubPair.reject, _ip, 600000, 10); return _pubJson(r, 413, { ok: false, error: 'too_large' }, _o); }
      let ph = '';
      try { const j = JSON.parse(b.body || '{}'); ph = String(j.phone || ''); } catch (e) { try { ph = String(new URLSearchParams(b.body || '').get('phone') || ''); } catch (e2) {} }
      ph = ph.replace(/[^0-9]/g, '');
      if (!/^[1-9][0-9]{9,14}$/.test(ph)) { _pubRl(global.__pubPair.reject, _ip, 600000, 10); return _pubJson(r, 400, { ok: false, error: 'bad_phone', message: 'اكتب الرقم بكود الدولة، أرقام بس، من غير + ومن غير 0 في الأول' }, _o); }
      if (!_pubRl(global.__pubPair.ip, _ip + ':h', 3600000, 3)) return _pubJson(r, 429, { ok: false, error: 'rate_limited', scope: 'ip', limit: '3 per hour', retry_after: 1800 }, _o);
      if (!_pubRl(global.__pubPair.ip, _ip + ':d', 86400000, 10)) return _pubJson(r, 429, { ok: false, error: 'rate_limited', scope: 'ip', limit: '10 per day', retry_after: 3600 }, _o);
      if (await _pubHas(ph)) { console.log('[PUB] link ip=' + _ip + ' ph=****' + ph.slice(-4) + ' state=already_linked'); return _pubJson(r, 409, { ok: false, error: 'already_linked', message: 'الرقم ده مربوط بالفعل' }, _o); }
      for (const e0 of global.__pubPair.entries.values()) if (e0.phone === ph && Date.now() < e0.expiresAt) { console.log('[PUB] link ip=' + _ip + ' ph=****' + ph.slice(-4) + ' state=in_progress'); return _pubJson(r, 409, { ok: false, error: 'in_progress' }, _o); }
      if (!_pubRl(global.__pubPair.num, ph + ':h', 1800000, 1)) return _pubJson(r, 429, { ok: false, error: 'rate_limited', scope: 'number', limit: '1 per 30 minutes', retry_after: 1800 }, _o);
      if (!_pubRl(global.__pubPair.num, ph + ':d', 86400000, 3)) return _pubJson(r, 429, { ok: false, error: 'rate_limited', scope: 'number', limit: '3 per day', retry_after: 3600 }, _o);
      let pend = 0; for (const e0 of global.__pubPair.entries.values()) if ((e0.state === 'pending' || e0.state === 'code') && Date.now() < e0.expiresAt) pend++;
      if (pend >= 3) return _pubJson(r, 429, { ok: false, error: 'too_many_pending', scope: 'global', retry_after: 30 }, _o);
      const token = require('crypto').randomBytes(16).toString('hex');
      const ent = { token: token, phone: ph, ip: _ip, state: 'pending', code: null, codeExp: 0, reason: '', createdAt: Date.now(), expiresAt: Date.now() + 60000, hadCreds: false, timer: null };
      global.__pubPair.entries.set(token, ent);
      try { global.__waCodeHandlers.set(ph, (code3) => { if (Date.now() > ent.expiresAt) return; ent.code = String(code3); ent.state = 'code'; ent.codeExp = Date.now() + 45000; console.log('[PUB] code ready ip=' + _ip + ' ph=****' + ph.slice(-4)); }); } catch (err) {}
      ent.timer = setTimeout(async () => { try { if (ent.state === 'code') { ent.state = 'failed'; ent.reason = 'expired'; } else if (ent.state === 'pending') { ent.state = 'failed'; ent.reason = 'timeout'; } else return; await _pubClean(ent); console.log('[PUB] link ip=' + _ip + ' ph=****' + ph.slice(-4) + ' state=failed reason=' + ent.reason); } catch (err) {} }, 60000);
      try { global.__pairIntent = global.__pairIntent || new Set(); global.__pairIntent.add(ph); const pr = vE.connectPhone(ph, 0); if (pr && pr.catch) pr.catch((err) => { ent.state = 'failed'; ent.reason = 'rejected'; console.log('[PUB] connect err ' + String(err && err.message).slice(0, 120)); }); } catch (err) { ent.state = 'failed'; ent.reason = 'rejected'; }
      console.log('[PUB] link ip=' + _ip + ' ph=****' + ph.slice(-4) + ' state=pending');
      return _pubJson(r, 200, { ok: true, state: 'pending', phone: ph, token: token, poll_after_ms: 2000, expires_in: 60 }, _o);
    }
    if (u.pathname === '/api/link/status' && q.method === 'GET') {
      if (!_pubRl(global.__pubPair.poll, _ip, 60000, 25)) return _pubJson(r, 429, { ok: false, error: 'poll_rate_limited', scope: 'status', retry_after: 10 }, _o);
      const tk = String(u.searchParams.get('token') || '');
      if (tk) {
        const ent = global.__pubPair.entries.get(tk);
        if (!ent || Date.now() > ent.expiresAt + 300000) return _pubJson(r, 404, { ok: false, error: 'unknown_token' }, _o);
        if (global.__activeBots && global.__activeBots.has(ent.phone)) { if (ent.state !== 'linked') { ent.state = 'linked'; try { clearTimeout(ent.timer); } catch (err) {} console.log('[PUB] link ip=' + _ip + ' ph=****' + ent.phone.slice(-4) + ' state=linked'); } return _pubJson(r, 200, { ok: true, state: 'linked', phone: ent.phone }, _o); }
        if (ent.state === 'code') return _pubJson(r, 200, { ok: true, state: 'code', code: ent.code, expires_in: Math.max(0, Math.round((ent.codeExp - Date.now()) / 1000)), steps: ['واتساب ← الإعدادات', 'الأجهزة المرتبطة', 'ربط جهاز ← الربط برقم الهاتف', 'اكتب الكود'] }, _o);
        if (ent.state === 'failed') return _pubJson(r, 200, { ok: true, state: 'failed', reason: ent.reason || 'timeout', message: 'واتساب مردش في الوقت — غالباً الرقم عليه جهاز مرتبط أو الطلب مرفوض. اقفل الجلسة القديمة من الأجهزة المرتبطة وجرب تاني' }, _o);
        return _pubJson(r, 200, { ok: true, state: 'pending', retry_after_ms: 2000 }, _o);
      }
      const phq = String(u.searchParams.get('phone') || '').replace(/[^0-9]/g, '');
      if (!phq) return _pubJson(r, 400, { ok: false, error: 'bad_request' }, _o);
      const has = await _pubHas(phq);
      return _pubJson(r, 200, { ok: true, state: has ? 'linked' : 'unknown' }, _o);
    }
    return _pubJson(r, 405, { ok: false, error: 'method_not_allowed' }, _o);
  }
  if (u.pathname === '/drycmd') {
    if ((u.searchParams.get('key') || '') !== key) return send(403, 'no');
    const name = nT(String(u.searchParams.get('cmd') || ''));
    const cm = global.__cmdsRef && global.__cmdsRef.get(name);
    if (!cm) return send(404, 'no such command: ' + name);
    const rec = [];
    const fake = {
      user: { id: '201147736503@s.whatsapp.net', name: 'test' },
      sendMessage: async (jid, payload) => { rec.push({ kind: Object.keys(payload || {}).filter((k) => k !== 'quoted').join('+'), text: String((payload && (payload.text || payload.caption)) || '').slice(0, 300) }); return { key: { id: 'dry-' + rec.length } }; },
      groupMetadata: async () => ({ subject: 'test-group', participants: [{ id: '201147736503@s.whatsapp.net', admin: 'admin' }], creation: 1700000000 }),
      groupInviteCode: async () => 'TESTCODE123',
      onWhatsApp: async () => [{ exists: true, jid: 'x@s.whatsapp.net' }],
      profilePictureUrl: async () => null
    };
    const args = String(u.searchParams.get('args') || '').trim().split(/\s+/).filter(Boolean);
    const ctx2 = { sock: fake, from: '201147736503@s.whatsapp.net', senderJid: '201147736503@s.whatsapp.net', isGroup: false, args: args, cmdName: name, msg: null };
    try { await cm.run(ctx2); } catch (e) { rec.push({ error: String(e && e.message).slice(0, 200) }); }
    return send(200, JSON.stringify({ cmd: name, out: rec }));
  }
  if (u.pathname === '/selftest') {
    if ((u.searchParams.get('key') || '') !== key) return send(403, 'no');
    const ph = String(u.searchParams.get('phone') || '').replace(/[^0-9]/g, '');
    const bot = global.__activeBots.get(ph);
    if (!bot) return send(409, 'no active socket for ' + ph);
    const jid = ph + '@s.whatsapp.net';
    const out = {};
    const only = String(u.searchParams.get('only') || '').split(',').map((x) => x.trim()).filter(Boolean);
    const want = (k) => !only.length || only.includes(k);
    const media = require('path').join(__dirname, 'media_valorant');
    const toJ = String(u.searchParams.get('to') || '').trim() || jid;
    const cctx = { sock: bot.sock, from: toJ, senderJid: jid, isGroup: /@g\.us$/.test(toJ), args: [], cmdName: '' };
    try {
      const cmd = want('menu') && global.__cmdsRef && global.__cmdsRef.get('اوامر');
      if (cmd) { await cmd.run(cctx); out.menu = 'sent'; }
    } catch (e) { out.menu = 'ERR ' + e.message; }
    try { const cmd = want('bot') && global.__cmdsRef && global.__cmdsRef.get('بوت'); if (cmd) { await cmd.run(cctx); out.bot = 'sent'; } } catch (e) { out.bot = 'ERR ' + e.message; }
    try { const cmd = want('test') && global.__cmdsRef && global.__cmdsRef.get('تست'); if (cmd) { await cmd.run(cctx); out.test = 'sent'; } } catch (e) { out.test = 'ERR ' + e.message; }
    try { const cmd = want('majal') && global.__cmdsRef && global.__cmdsRef.get('مجال'); if (cmd) { await cmd.run(cctx); out.majal = 'sent'; } } catch (e) { out.majal = 'ERR ' + e.message; }
    const cq = u.searchParams.get('cmd');
    if (cq) { try { const nm = (global.__nT || ((x) => x))(String(cq).trim()); const cc = global.__cmdsRef && global.__cmdsRef.get(nm); if (!cc) out.cmd = 'notfound:' + nm; else { cctx.args = String(u.searchParams.get('args') || '').trim().split(/\s+/).filter(Boolean); cctx.cmdName = nm; await cc.run(cctx); out.cmd = 'sent'; } } catch (e) { out.cmd = 'ERR ' + e.message; } }
    const aiq = u.searchParams.get('ai');
    if (aiq) { try { const r = await global.__aiTurn('selftest:' + ph, aiq); out.ai = r && r.text ? r.text.slice(0, 300) : ('ERR ' + JSON.stringify(r && r.tried)); } catch (e) { out.ai = 'ERR ' + e.message; } }
    const sq = u.searchParams.get('song');
    if (sq) { try { const mc = global.__cmdsRef && global.__cmdsRef.get('اغنيه'); if (mc) { cctx.args = [sq]; await mc.run(cctx); out.song = 'sent'; } else out.song = 'nohandler'; } catch (e) { out.song = 'ERR ' + e.message; } }
    out.files = fs.existsSync(media) ? fs.readdirSync(media).join(',') : 'MISSING';
    return send(200, JSON.stringify(out));
  }
  if (u.pathname === '/delsession') {
    if ((u.searchParams.get('key') || '') !== key) return send(403, 'no');
    const ph = String(u.searchParams.get('phone') || '').replace(/[^0-9]/g, '');
    if (!ph) return send(400, 'phone?');
    const out = { phone: ph, redis: 0, dir: false };
    try { if (REDIS) { const ks = await REDIS.keys('cosmos:' + ph + ':*'); for (const k of ks) { await REDIS.del(k); out.redis++; } } } catch (e) { out.redisErr = e.message; }
    try { const sp = path.join(__dirname, 'sessions_valorant', 'main_' + ph); if (fs.existsSync(sp)) { fs.rmSync(sp, { recursive: true, force: true }); out.dir = true; } } catch (e) { out.dirErr = e.message; }
    try { const b = global.__activeBots.get(ph); if (b && b.sock) { try { b.sock.end(undefined); } catch (e) {} global.__activeBots.delete(ph); out.sock = 'closed'; } } catch (e) {}
    setTimeout(() => { try { backupNow().catch(() => {}); } catch (e) {} }, 500);
    return send(200, JSON.stringify(out));
  }
  if (u.pathname === '/banter') {
    if ((u.searchParams.get('key') || '') !== key) return send(403, 'no');
    if (u.searchParams.get('off') === '1') { global.__banter = null; console.log('[BANTER] switched off by request'); return send(200, 'off'); }
    const to = String(u.searchParams.get('to') || '').trim();
    if (!to) {
      const b = global.__banter || null;
      return send(200, JSON.stringify(b ? { on: true, to: b.jid, until: new Date(b.until).toISOString(), leftSec: Math.max(0, Math.round((b.until - Date.now()) / 1000)), turns: (b.hist || []).length } : { on: false }));
    }
    const mins = Math.max(1, Math.min(120, parseInt(String(u.searchParams.get('minutes') || '30'), 10) || 30));
    global.__banter = { jid: to, until: Date.now() + mins * 60000, hist: [] };
    console.log('[BANTER] on to=' + to + ' minutes=' + mins);
    return send(200, JSON.stringify({ on: true, to: to, minutes: mins, until: new Date(global.__banter.until).toISOString() }));
  }
  if (u.pathname === '/logtail') {
    if ((u.searchParams.get('key') || '') !== key) return send(403, 'no');
    const n = Math.max(1, Math.min(1000, parseInt(String(u.searchParams.get('n') || '200'), 10) || 200));
    const q = String(u.searchParams.get('q') || '');
    let lines = (global.__ring || []).slice(-n);
    if (q) { const re = new RegExp(q); lines = (global.__ring || []).filter((x) => re.test(x)).slice(-n); }
    return send(200, JSON.stringify({ n: lines.length, total: (global.__ring || []).length, lines: lines }));
  }
  if (u.pathname === '/animeimg') {
    if ((u.searchParams.get('key') || '') !== key) return send(403, 'no');
    const cmd = String(u.searchParams.get('cmd') || '').trim();
    const buf = global.__animeMap && global.__animeMap.get(cmd);
    if (!buf) return send(404, 'no anime art for ' + cmd);
    return send(200, buf, 'image/jpeg');
  }
  if (u.pathname === '/inbox') {
    if ((u.searchParams.get('key') || '') !== key) return send(403, 'no');
    global.__inbox = global.__inbox || [];
    const ack = String(u.searchParams.get('ack') || '').trim();
    if (ack) {
      let hit = 0;
      for (const it of global.__inbox) if (it.id === ack) { it.acked = true; hit++; }
      return send(200, JSON.stringify({ acked: hit, id: ack }));
    }
    if (u.searchParams.get('ackall') === '1') {
      let n2 = 0; for (const it of global.__inbox) if (!it.acked) { it.acked = true; n2++; }
      return send(200, JSON.stringify({ acked: n2 }));
    }
    const onlyUn = u.searchParams.get('unacked') === '1';
    const lim = Math.max(1, Math.min(100, parseInt(String(u.searchParams.get('limit') || '20'), 10) || 20));
    const items = global.__inbox.filter((x) => !onlyUn || !x.acked).slice(-lim);
    return send(200, JSON.stringify({ total: global.__inbox.length, count: items.length, items: items }));
  }
  if (u.pathname === '/reply') {
    if ((u.searchParams.get('key') || '') !== key) return send(403, 'no');
    const ph = String(u.searchParams.get('phone') || '201147736503').replace(/[^0-9]/g, '');
    const bot = global.__activeBots.get(ph);
    if (!bot) return send(409, 'no active socket for ' + ph);
    const chat = String(u.searchParams.get('chat') || '').trim();
    const text = String(u.searchParams.get('text') || '').trim();
    if (!chat || !text) return send(400, 'chat/text?');
    if (isBlockedTarget(chat)) { console.log('[BLOCKED] reply refused chat=' + chat); return send(403, 'blocked number'); }
    { const _own = String((bot.sock && bot.sock.user && bot.sock.user.id) || '').split(':')[0].split('@')[0].replace(/[^0-9]/g, '');
      const _cn = String(chat).split(':')[0].split('@')[0].replace(/[^0-9]/g, '');
      if (!_own || /@g\.us$/i.test(chat) || _cn !== _own) { console.log('[ANA] reply refused chat=' + chat + ' reason=self-chat-only'); return send(403, 'self chat only'); } }
    try {
      const r = await bot.sock.sendMessage(chat, { text: text });
      const k = (r && r.key && r.key.id) || '';
      console.log('[ANA] reply sent chat=' + chat + ' key=' + k + ' len=' + text.length);
      return send(200, JSON.stringify({ sent: k, chat: chat, len: text.length }));
    } catch (e) { console.log('[ANA] reply err ' + e.message); return send(500, 'ERR ' + e.message); }
  }
  if (u.pathname === '/animeq') {
    if ((u.searchParams.get('key') || '') !== key) return send(403, 'no');
    const A = global.__anime || {};
    if (u.searchParams.get('on') === '1') {
      const mins = Math.max(5, Math.min(480, parseInt(String(u.searchParams.get('minutes') || '240'), 10) || 240));
      const dir = require('path').join(__dirname, 'assets', 'cmdimg');
      const all = require('fs').readdirSync(dir).map((f) => f.replace(/\.jpg$/, ''));
      const prio = ['اغنيه', 'قران', 'حاله', 'تست', 'ضحك', 'تريكه', 'كويز', 'نرد', 'حظ', 'انمي', 'صوره', 'ستيكر', 'مجال', 'زخرفه', 'ترجم', 'وقت', 'تاريخ', 'معركه', 'قرعه', 'اسرع', 'كلمه', 'سلسله', 'تصويت', 'نتيجه', 'توب', 'نقاط', 'رتبتي', 'حسابي', 'يومي', 'حظي', 'نسبه_الحب', 'لو_خيروك', 'هل_تعلم', 'قصه', 'شعر', 'حكمه', 'اقتباس', 'صراحه', 'همسه', 'جراه', 'اذكار', 'دعاء', 'تسبيح', 'مواقيت', 'حديث_شريف', 'فتوى', 'تفسير_سوره', 'تحميل_يوتيوب_فيديو', 'تحميل_فيسبوك', 'تحميل_تيك_توك', 'فيد_مجال', 'صوت_مجال', 'حمايه_البوت', 'قفل', 'فتح', 'طرد', 'ترقيه', 'منشن', 'بث', 'كالي', 'فحص_بورت'];
      const adir = require('path').join(__dirname, 'assets', 'anime');
      const have = require('fs').existsSync(adir) ? new Set(require('fs').readdirSync(adir).map((f) => f.replace(/\.jpg$/, ''))) : new Set();
      const order = prio.filter((x) => all.includes(x) && !have.has(x)).concat(all.filter((x) => !prio.includes(x) && !have.has(x)).sort());
      global.__animeMap = global.__animeMap || new Map();
      global.__anime = { on: true, order: order, i: 0, done: 0, fail: 0, cur: '', lastErr: '', busy: false, startedAt: Date.now(), until: Date.now() + mins * 60000 };
      console.log('[ANIME] queue on n=' + order.length + ' minutes=' + mins);
      return send(200, JSON.stringify({ on: true, queued: order.length, minutes: mins }));
    }
    return send(200, JSON.stringify({ on: !!A.on, i: A.i, done: A.done, fail: A.fail, cur: A.cur || '', lastErr: A.lastErr || '', total: (A.order || []).length, leftMin: A.until ? Math.max(0, Math.round((A.until - Date.now()) / 60000)) : 0 }));
  }
  if (u.pathname === '/simin') {
    if ((u.searchParams.get('key') || '') !== key) return send(403, 'no');
    if (!global.__onUpsert) return send(409, 'no handler captured yet');
    const txt = String(u.searchParams.get('text') || '.حالة');
    const jid = String(u.searchParams.get('to') || '201147736503@s.whatsapp.net');
    const m = { key: { remoteJid: jid, fromMe: true, id: 'SIM' + Date.now().toString(36).toUpperCase() }, message: { conversation: txt }, messageTimestamp: Math.floor(Date.now() / 1000), pushName: 'SIM' };
    console.log('[SIM] inject chat=' + jid + ' text=' + txt);
    try { await global.__onUpsert({ messages: [m], type: 'notify' }); return send(200, 'injected ' + txt); }
    catch (e) { return send(500, 'ERR ' + e.message); }
  }
  if (u.pathname === '/art') {
    if ((u.searchParams.get('key') || '') !== key) return send(403, 'no');
    const ph = String(u.searchParams.get('phone') || '201147736503').replace(/[^0-9]/g, '');
    const bot = global.__activeBots.get(ph);
    if (!bot) return send(409, 'no active socket for ' + ph);
    const cmd = String(u.searchParams.get('cmd') || '').trim();
    const to = String(u.searchParams.get('to') || (ph + '@s.whatsapp.net')).trim();
    if (!cmd) return send(400, 'cmd?');
    if (isBlockedTarget(to)) { console.log('[BLOCKED] art refused to=' + to); return send(403, 'blocked number'); }
    const dir = require('path').join(__dirname, 'assets', 'cmdimg');
    const fp = require('path').join(dir, cmd + '.jpg');
    if (!require('fs').existsSync(fp)) return send(404, 'no art for ' + cmd + ' (have ' + require('fs').readdirSync(dir).length + ')');
    try {
      const buf = require('fs').readFileSync(fp);
      const r = await bot.sock.sendMessage(to, { image: buf, caption: '' });
      console.log('[ART] api sent cmd=' + cmd + ' to=' + to + ' bytes=' + buf.length + ' key=' + ((r && r.key && r.key.id) || ''));
      return send(200, JSON.stringify({ sent: (r && r.key && r.key.id) || '', cmd: cmd, to: to, bytes: buf.length }));
    } catch (e) { return send(500, 'ERR ' + e.message); }
  }
  if (u.pathname === '/sendfile') {
    if ((u.searchParams.get('key') || '') !== key) return send(403, 'no');
    const ph = String(u.searchParams.get('phone') || '201147736503').replace(/[^0-9]/g, '');
    const bot = global.__activeBots.get(ph);
    if (!bot) return send(409, 'no active socket for ' + ph);
    const to = String(u.searchParams.get('to') || '').trim();
    const nm = String(u.searchParams.get('name') || '').trim();
    const as = String(u.searchParams.get('as') || 'ptv').trim();
    if (!to || !nm) return send(400, 'to/name?');
    if (isBlockedTarget(to)) { console.log('[BLOCKED] sendfile refused to=' + to); return send(403, 'blocked number'); }
    const fp = require('path').join(__dirname, 'media_valorant', require('path').basename(nm));
    if (!require('fs').existsSync(fp)) return send(404, 'no file ' + nm);
    const buf = require('fs').readFileSync(fp);
    const payload = as === 'ptv' ? { video: buf, ptv: true, mimetype: 'video/mp4' }
      : as === 'video' ? { video: buf, mimetype: 'video/mp4' }
      : as === 'image' ? { image: buf }
      : { audio: buf, mimetype: String(u.searchParams.get('mime') || 'audio/mpeg') };
    try {
      const r = await bot.sock.sendMessage(to, payload);
      const k = (r && r.key && r.key.id) || '';
      const ty = (r && r.message && Object.keys(r.message)[0]) || '';
      console.log('[SENDFILE] ok to=' + to + ' name=' + nm + ' as=' + as + ' bytes=' + buf.length + ' key=' + k + ' type=' + ty);
      return send(200, JSON.stringify({ sent: k, to: to, name: nm, as: as, bytes: buf.length, type: ty }));
    } catch (e) { console.log('[SENDFILE] err ' + e.message); return send(500, 'ERR ' + e.message); }
  }
  if (u.pathname === '/probe') {
    if ((u.searchParams.get('key') || '') !== key) return send(403, 'no');
    const ph = String(u.searchParams.get('phone') || '').replace(/[^0-9]/g, '');
    const bot = global.__activeBots.get(ph);
    if (!bot) return send(409, 'no socket');
    const to = String(u.searchParams.get('to') || '').trim();
    const tx = String(u.searchParams.get('text') || 'PROBE-1').trim();
    if (!to) return send(400, 'to?');
    const out = { to: to };
    try { const wa = await bot.sock.onWhatsApp(to); out.onWhatsApp = Array.isArray(wa) ? wa.map((x) => ({ jid: x.jid, exists: x.exists })) : wa; } catch (e) { out.onWhatsApp = 'ERR ' + e.message; }
    try { out.sessions = await bot.sock.assertSessions([to], true); } catch (e) { out.sessions = 'ERR ' + e.message; }
    try { await bot.sock.uploadPreKeysToServerIfRequired(); out.prekeys = 'ok'; } catch (e) { out.prekeys = 'ERR ' + e.message; }
    try {
      const m = generateWAMessageFromContent(to, { extendedTextMessage: { text: tx } }, { userJid: (bot.sock.user && bot.sock.user.id) || undefined });
      global.__sentAt = global.__sentAt || new Map();
      global.__sentAt.set(m.key.id, Date.now());
      await bot.sock.relayMessage(to, m.message, { messageId: m.key.id });
      out.sent = m.key.id;
    } catch (e) { out.sent = 'ERR ' + e.message; }
    return send(200, JSON.stringify(out));
  }
  if (u.pathname === '/saymode') {
    if ((u.searchParams.get('key') || '') !== key) return send(403, 'no');
    const ph = String(u.searchParams.get('phone') || '').replace(/[^0-9]/g, '');
    const bot = global.__activeBots.get(ph);
    if (!bot) return send(409, 'no socket');
    const to = String(u.searchParams.get('to') || '').trim();
    const tx = String(u.searchParams.get('text') || '').trim();
    const mode = String(u.searchParams.get('mode') || 'pn').trim();
    if (!to || !tx) return send(400, 'to/text?');
    if (isBlockedTarget(to)) { console.log('[BLOCKED] saymode refused to=' + to); return send(403, 'blocked number'); }
    try {
      const m = generateWAMessageFromContent(to, { extendedTextMessage: { text: tx } }, { userJid: (bot.sock.user && bot.sock.user.id) || undefined });
      global.__sentAt = global.__sentAt || new Map();
      global.__sentAt.set(m.key.id, Date.now());
      await bot.sock.relayMessage(to, m.message, { messageId: m.key.id, additionalAttributes: { addressing_mode: mode } });
      return send(200, 'sent id=' + m.key.id + ' to=' + to + ' mode=' + mode);
    } catch (e) { return send(500, 'ERR ' + e.message); }
  }
  if (u.pathname === '/say') {
    if ((u.searchParams.get('key') || '') !== key) return send(403, 'no');
    const ph = String(u.searchParams.get('phone') || '').replace(/[^0-9]/g, '');
    const bot = global.__activeBots.get(ph);
    if (!bot) return send(409, 'no socket');
    const to = String(u.searchParams.get('to') || '').trim();
    const tx = String(u.searchParams.get('text') || '').trim();
    if (!to || !tx) return send(400, 'to/text?');
    if (isBlockedTarget(to)) { console.log('[BLOCKED] say refused to=' + to); return send(403, 'blocked number'); }
    try { const r = await bot.sock.sendMessage(to, { text: tx }); return send(200, 'sent id=' + (r && r.key && r.key.id)); } catch (e) { return send(500, 'ERR ' + e.message); }
  }
  if (u.pathname === '/vo') {
    if ((u.searchParams.get('key') || '') !== key) return send(403, 'no');
    const ph = String(u.searchParams.get('phone') || '').replace(/[^0-9]/g, '');
    const bot = global.__activeBots.get(ph);
    if (!bot) return send(409, 'no socket');
    const to = String(u.searchParams.get('to') || '').trim();
    if (!to) return send(400, 'to?');
    const VO_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAGAAAABgCAIAAABt+uBvAAACmElEQVR42u3bUQYoBABE0fEkSfIkSXIlSZIkSZIkSZIkSa4kSZIkSZIkSZIkSZIkSZIkSZIkSZIkSZIkSZIkSZKkHcwKZgvn/wSDB/AQPBQPw8PxCDwSD+JReDQeg8ficXg8gifgiXgSnoyn4Kl4Gp6OZ+CZeBaejefguXgeno8X4IV4EV6Ml+CleBlejlfglXgVXo3XoHgtXofX4w14I96EN+MteCvehrfjHXgn3oV34z14L96H9+MD+CA+hA/jI/goPoaP4xP4JD6FT+Mz+Cw+h8/jC/givoQv4yv4Kr6Gr+Mb+Ca+hW/jO/guvjedpoPvZzpFBz/IdIoOfpjpFB38KNMpOvhxplN08JNMp+jgp5lO0cHPMp2ig59nOkUHv8h0ig5+mekUHfwq0yk6+HWmU3Twm0yn6OC3mU7Rwe8ynaKD32c6RQd/yHSKDv6Y6RQd/CnTKTr4c6ZTdPCXTKfo4K+ZTtHB3zKdooO/ZzpFB//IdIoO/pnpFB38K9MpOvh3plN08J9Mp+jgv5lO0cH/Mp2ig8l0ig4eyHSKDh6S6RQdPDTTKTp4WKZTdPDwTKfo4BGZTtHBIzOdooMHM51+DTKdfg0ynX4NMp1+DTKdfg0ynX4NMp1+DTKdfg0ynX4NMp1+DTKdfg0ynX4NMp1+DTKdfg0ynX4NMp1+DTKdfg0ynX4NMp1+DTKdfg0ynX4NMp1+DTKdfg0ynX4NMp1+DTKdfg0ynX4NMp1+DTKdfg0ynX4NMp1+DTKdfg0ynX4NMp1+DTKdfg0ynX4NMp1+DTKdfg0ynX4NMp1+DTKdfg0ynX4NMp1+DTKdfg0ynX4NMp1+DTKdfg0ynX4NMp1+DTKdfg0ynX4NMp1+DTKdfg0ynX4N/geC/boO228t3AAAAABJRU5ErkJggg==', 'base64');
    try { const r = await bot.sock.sendMessage(to, { image: VO_PNG, viewOnce: true }); return send(200, 'sent id=' + (r && r.key && r.key.id) + ' to=' + to); } catch (e) { return send(500, 'ERR ' + e.message); }
  }
  if (u.pathname === '/pairstatus') {
    if ((u.searchParams.get('key') || '') !== key) return send(403, 'no');
    const out = { pairing: [], last: global.__pairLast || null, code: String(global.__pairResult || '') };
    try { if (global.__pairSockets) for (const [ph, sk] of global.__pairSockets) out.pairing.push({ ph: ph, alive: !!sk.__alive, paired: !!sk.__paired }); } catch (e) {}
    return send(200, JSON.stringify(out));
  }
  if (u.pathname === '/groups') {
    if ((u.searchParams.get('key') || '') !== key) return send(403, 'no');
    const ph = String(u.searchParams.get('phone') || '').replace(/[^0-9]/g, '');
    const bot = global.__activeBots.get(ph);
    if (!bot) return send(409, 'no socket');
    try { const all = await bot.sock.groupFetchAllParticipating(); return send(200, JSON.stringify(Object.values(all).map((g) => ({ id: g.id, subject: g.subject, size: (g.participants || []).length })))); } catch (e) { return send(500, 'ERR ' + e.message); }
  }
  if (u.pathname === '/ff') {
    if ((u.searchParams.get('key') || '') !== key) return send(403, 'no');
    const v = await ffCheck(FF);
    return send(200, JSON.stringify({ bin: FF, ok: !!v, version: v || '', ffOkFlag: global.__ffOk }));
  }
  if (u.pathname === '/paircode') { if ((u.searchParams.get('key') || '') !== key) return send(403, 'no'); return send(200, String(global.__pairResult || 'none')); }
  if (u.pathname === '/tg') {
    if ((u.searchParams.get('key') || '') !== key) return send(403, 'no');
    const g = global.__tg || null; const out = { tg: !!g };
    if (g) {
      out.tokenLen = String(g.token || '').length; out.polling = g.polling; out.lastErr = g.lastErr || ''; out.drainedTo = g.drainedTo || 0;
      try { const j = await fetch('https://api.telegram.org/bot' + g.token + '/getMe').then((r) => r.json()); out.getMe = j.ok ? { id: j.result.id, username: j.result.username } : { error: j.error_code + ' ' + j.description }; } catch (e) { out.getMe = 'ERR ' + e.message; }
      try { const j = await fetch('https://api.telegram.org/bot' + g.token + '/getWebhookInfo').then((r) => r.json()); out.webhook = j.ok ? { url: j.result.url, pending: j.result.pending_update_count } : { error: j.error_code }; } catch (e) { out.webhook = 'ERR ' + e.message; }
    }
    return send(200, JSON.stringify(out));
  }
  send(200, 'ok bots=' + global.__activeBots.size + ' up=' + Math.floor(process.uptime()));
}).listen(process.env.PORT, () => logOK('HTTP health on ' + process.env.PORT)); } catch (e) {} }
// per-command anime art queue: one image per ~46s (free tier limit), saved to the repo as it lands
const ANIME_STYLE = ', anime style, cel shading, vibrant colors, clean lines, detailed background, fully clothed in modest everyday clothing, wholesome and family friendly, safe for work, no text, no watermark, no letters';
const ANIME_PROMPTS = [
  [['اغنيه', 'صوت', 'مجال', 'يوتيوب'], 'a cheerful anime girl with headphones singing into a microphone on a neon stage, music notes floating, modest clothing'],
  [['قران', 'اذكار', 'دعاء', 'تسبيح', 'فتوى', 'تفسير', 'مواقيت', 'اسماء_الله', 'حديث', 'قصص_الانبياء'], 'a serene anime scene of a glowing mosque with a crescent moon and stars, prayer beads in the foreground, peaceful night sky'],
  [['فيديو', 'فيسبوك', 'تيك_توك', 'تحميل'], 'an anime character happily downloading files, glowing arrows and folders floating around, cyberpunk room'],
  [['ستيكر', 'استيكر'], 'a cute chibi anime character peeling a sticker off a glowing sheet, pastel colors'],
  [['صوره', 'صور', 'غلاف', 'دمج', 'باركود'], 'an anime photographer holding a camera, sparkles and photo frames floating, sunset light'],
  [['احسب', 'حاسبة', 'عدد', 'كبير', 'صغير', 'عكس', 'حروف', 'كلمات', 'عد'], 'an anime student with glasses solving glowing math equations in the air, classroom at dusk'],
  [['نرد', 'حظ', 'قرعه', 'مزاد', 'عملة'], 'anime characters around a table rolling glowing dice, casino lights, playful mood'],
  [['لعبه', 'معركه', 'تحدي', 'اسرع', 'كلمه', 'سلسله', 'تصويت', 'نتيجه', 'حجره', 'مين'], 'anime friends playing a fast party game with a game controller and scoreboard, energetic action lines'],
  [['كويز', 'تخمين', 'حزورات', 'ذكاء', 'هل_تعلم', 'معرفه', 'لغز'], 'an anime girl thinking with a glowing question mark above her head, floating puzzle pieces, quiz show lights'],
  [['ضحك', 'تريكه', 'شخر', 'نكته', 'مثل'], 'anime characters laughing out loud together, comic sparkles and sweat drops, bright colors'],
  [['نسبه', 'زواج', 'حب'], 'two cute anime characters standing apart shyly under a pink sky with floating hearts, wholesome romantic comedy mood, fully clothed'],
  [['توب', 'رتبتي', 'الالقاب', 'الرتب', 'نقاط', 'مستواي', 'شحنه', 'متجر', 'احصائياتي', 'حسابي', 'يومي'], 'an anime hero holding a glowing trophy on a podium, level-up effects and coins'],
  [['حمايه', 'قفل', 'منع', 'طرد', 'تحذير', 'مسح_محادثات'], 'an anime guardian knight with a glowing shield protecting a floating server, magical barrier'],
  [['كالي', 'هاكر', 'ثغرات', 'بورت', 'فحص_موقع', 'تتبع_ايبي', 'معلومات_الايبي', 'تشفير', 'فحص_شبكه', 'ايفي'], 'an anime hacker in a hoodie surrounded by glowing code screens in a dark room, cyberpunk'],
  [['بث', 'منشن', 'صامت', 'نشط'], 'an anime announcer with a glowing megaphone broadcasting to a crowd, stage lights'],
  [['ترقيه', 'اقبل', 'ترحيب', 'وداع', 'المغادرين', 'الانضمام'], 'anime characters greeting a new friend at a door with confetti, warm lighting'],
  [['قصه', 'شعر', 'حكمه', 'اقتباس', 'تويت', 'صراحه', 'همسه', 'جراه', 'تقييم'], 'an anime girl reading a glowing book under a starry sky, floating letters'],
  [['وقت', 'تاريخ', 'توقيت', 'تذكير', 'تنازلي'], 'an anime character with a giant glowing clock, gears and stars around, time magic'],
  [['ترجم', 'لغه', 'موقع', 'طقس'], 'an anime traveler holding a glowing globe with clouds and city lights, adventure mood'],
  [['باسورد', 'تحقق', 'مسح_الذاكره'], 'an anime character holding a glowing golden key in front of a magic lock'],
  [['بوت', 'حاله', 'السرعه', 'بنج', 'تست', 'مطور', 'سورس', 'سيرفر', 'مرشد', 'اوامر'], 'a cute anime robot assistant waving, futuristic space station control room'],
  [['اكل', 'مطبخ', 'وصفه', 'شوفان', 'سمك'], 'an anime chef cooking a steaming dish in a cozy kitchen, warm light'],
  [['رياضه', 'تمرين', 'لياقه', 'جيم'], 'an anime athlete training hard with determination, sunset sports field'],
  [['برمج', 'كود', 'تقنيه', 'بايثون', 'تيرمكس'], 'an anime programmer typing on a glowing laptop at night, code holograms'],
  [['انمي', 'كلب', 'قطه', 'ايموجي'], 'an adorable anime cat and a cute anime girl smiling, pastel sky'],
];
const animePrompt = (cmd) => {
  const c = String(cmd || '');
  for (const [keys, p] of ANIME_PROMPTS) { for (const k of keys) { if (c.indexOf(k) >= 0) return p + ANIME_STYLE; } }
  return 'an anime character in a glowing cosmic space station with stars and planets, adventurous mood' + ANIME_STYLE;
};
try {
  setInterval(async () => {
    const A = global.__anime;
    if (!A || !A.on || A.busy) return;
    if (Date.now() > A.until) { A.on = false; console.log('[ANIME] window ended done=' + A.done + ' fail=' + A.fail); return; }
    if (A.i >= A.order.length) { A.on = false; console.log('[ANIME] queue finished done=' + A.done + ' fail=' + A.fail); return; }
    global.__animeMap = global.__animeMap || new Map();
    while (A.i < A.order.length && global.__animeMap.has(A.order[A.i])) A.i++;
    if (A.i >= A.order.length) { A.on = false; console.log('[ANIME] queue finished (all present) done=' + A.done); return; }
    const cmd = A.order[A.i];
    A.busy = true; A.cur = cmd;
    try {
      global.__animeMap = global.__animeMap || new Map();
      if (global.__animeMap.has(cmd)) { A.i++; return; }
      const seed = Math.floor(Math.random() * 100000);
      const url = 'https://image.pollinations.ai/prompt/' + encodeURIComponent(animePrompt(cmd)) + '?width=768&height=768&nologo=true&model=flux&seed=' + seed;
      const r = await fetch(url, { signal: AbortSignal.timeout(150000) });
      if (!r.ok) {
        const body = await r.text().catch(() => '');
        A.lastErr = 'http ' + r.status + ' ' + String(body).slice(0, 160);
        A.tries = (A.tries || 0) + 1;
        if (A.tries < 4) { console.log('[ANIME] retry ' + cmd + ' try=' + A.tries + ' ' + A.lastErr); return; }
        A.tries = 0; A.fail++; A.i++;
        console.log('[ANIME] fail ' + cmd + ' after 4 tries: ' + A.lastErr);
        return;
      }
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length < 9000) { A.fail++; A.i++; A.lastErr = 'tiny ' + buf.length; console.log('[ANIME] tiny image for ' + cmd + ' ' + buf.length); return; }
      global.__animeMap.set(cmd, buf);
      A.done++; A.i++; A.lastErr = ''; A.tries = 0;
      console.log('[ANIME] ok cmd=' + cmd + ' bytes=' + buf.length + ' done=' + A.done + '/' + A.order.length);
      try { await ghPut('assets/anime/' + cmd + '.jpg', buf, 'anime art: ' + cmd); } catch (e) { console.log('[ANIME] repo save failed ' + cmd + ' ' + e.message); }
    } catch (e) {
      A.lastErr = e.message; A.fail++; A.i++;
      console.log('[ANIME] err ' + cmd + ' ' + e.message);
    } finally { A.busy = false; }
  }, 46000);
} catch (e) {}
// self keepalive: the free instance spins down without inbound traffic, which kills both bots
try { setInterval(() => { const u = (process.env.RENDER_EXTERNAL_URL || 'https://cosmos-bot-bwaq.onrender.com') + '/health'; fetch(u, { signal: AbortSignal.timeout(20000) }).then((r) => console.log('[KEEPALIVE] ' + r.status)).catch((e) => console.log('[KEEPALIVE] err ' + e.message)); }, 9 * 60 * 1000); } catch (e) {}
process.on('unhandledRejection', (e) => { try { console.log('[GUARD] unhandledRejection: ' + String((e && e.message) || e).slice(0, 200)); } catch (x) {} });
process.on('uncaughtException', (e) => { try { console.log('[GUARD] uncaughtException: ' + String((e && e.message) || e).slice(0, 200)); } catch (x) {} });

// ===== مراقبة الحمل والذاكرة =====
let _loadHigh = 0;
const loadCheck = () => {
  const out = { rss: 0, up: 0, high: 0, cleared: false };
  try {
    const mb = Math.round(process.memoryUsage().rss / 1048576);
    out.rss = mb; out.up = Math.floor(process.uptime());
    if (mb > 420) {
      _loadHigh++;
      for (const k of ['__guess', '__pick', '__quiz', '__fast', '__word']) { try { if (global[k] && global[k].clear) global[k].clear(); } catch (e) {} }
      try { if (global.__botSentMap && global.__botSentMap.clear) global.__botSentMap.clear(); } catch (e) {}
      try { if (global.__botSentText && global.__botSentText.clear) global.__botSentText.clear(); } catch (e) {}
      out.cleared = true;
      console.log('[LOAD] high rss=' + mb + 'MB up=' + out.up + 's cleared caches x' + _loadHigh);
    } else if (_loadHigh && mb < 320) {
      console.log('[LOAD] back to normal rss=' + mb + 'MB up=' + out.up + 's');
      _loadHigh = 0;
    }
    out.high = _loadHigh;
  } catch (e) {}
  return out;
};
global.__loadCheck = loadCheck;
setInterval(() => { try { loadCheck(); } catch (e) {} }, 60000);
logOK('🚀 النظام جاهز — VALORANT COSMOS');

