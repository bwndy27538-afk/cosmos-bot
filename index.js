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
  const r = await fetch('https://api.github.com/repos/' + GH.repo + '/contents/' + path_, { headers: ghHeaders(), signal: AbortSignal.timeout(15000) });
  if (!r.ok) return null;
  const j = await r.json();
  return Buffer.from(String(j.content || ''), 'base64').toString('utf8');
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
const AFTER_LIST = ['ارحم ميتين أم البوت 😂 قائمة أوامر أطول من رواية نجيب محفوظ','البوت تعب وهو بيكتب القائمة دي.. حد يقول له شكراً بقا 😂'];
const DATA = { jokes: ['مرة واحد غبي بيقول لصاحبه: أنا حاسس إني بوت واتساب.. صاحبه قاله: يا ابن الكلب أوعى تكون بتبعتلي رسايل في نص الليل 😂','واحد بخيل ركب تاكسي، السواق قاله: الأجرة 50 جنيه.. قاله: طيب وصلني لـ 25 جنيه وأنا الباقي هروح مشي 😂'] };

function createBot(C) {
  const bW = ['كسمك','احا','خرا','كلب','حمار','شرموط','عاهر','زبالة','خول','عرص','كس','زب'];
  const pW = new Set(); let DB = { u: {}, w: {}, g: {}, p: {} }, stop = !1, sT = null;
  const n = (j) => j ? j.split('@')[0].split(':')[0] : '';
  const iG = (j) => typeof j === 'string' && j.endsWith('@g.us');
  const nT = (t) => t ? t.replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/_/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase() : '';
  const socks = new Map(), pL = new Set(), gc = new Map(), cmds = new Map();
  if (!fs.existsSync(C.mediaD)) fs.mkdirSync(C.mediaD, { recursive: !0 });
  const gM = (f) => { const p = path.join(C.mediaD, f); return fs.existsSync(p) ? p : null; };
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
  const IMG_SKIP = new Set(['بنج','اسبام','منشن','طرد','ترقية','قفل','فتح','مسح','اقبل','اقبلهم','ايقاف','ريستارت','بث','حماية','الغاء حماية','حماية شتايم','الغاء حماية شتايم','اوامر','غلاف','فيديو','صورة تست','فيد تست','اغنيه','قران','مجال','انمي','باركود','بوت','تست']);
  const cmdImg = (name) => { const p = path.join(C.mediaD, 'cmd', name + '.jpg'); return fs.existsSync(p) ? p : null; };
  const sendRetry = async (ctx, payload, label) => {
    const opts = ctx.msg ? { quoted: ctx.msg } : {};
    const t0 = Date.now();
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const r = await ctx.sock.sendMessage(ctx.from, payload, opts);
        console.log('[SEND] ok ' + (label || '') + ' chat=' + ctx.from + ' group=' + !!ctx.isGroup + ' attempt=' + attempt + ' ms=' + (Date.now() - t0) + ' key=' + ((r && r.key && r.key.id) || ''));
        return r;
      } catch (e) {
        const code = (e && (e.statusCode || e.output?.statusCode)) || '';
        console.log('[SEND] FAIL ' + (label || '') + ' chat=' + ctx.from + ' group=' + !!ctx.isGroup + ' attempt=' + attempt + ' ms=' + (Date.now() - t0) + ' code=' + code + ' err=' + String(e && e.message).slice(0, 160));
        if (attempt === 1) {
          try { if (ctx.isGroup) await ctx.sock.groupMetadata(ctx.from, true); } catch (e2) { console.log('[SEND] metadata refresh failed: ' + e2.message); }
          await new Promise((r) => setTimeout(r, 700));
        } else return null;
      }
    }
    return null;
  };
  const rep = async (ctx, txt) => {
    const m = ctx.isGroup ? [ctx.senderJid] : undefined;
    const opts = ctx.msg ? { quoted: ctx.msg } : {};
    try {
      if (ctx.cmdName && !ctx.__img && !IMG_SKIP.has(ctx.cmdName)) {
        const ip = cmdImg(ctx.cmdName);
        if (ip) {
          ctx.__img = true;
          const body = String(txt);
          if (body.length <= 1000) return await sendRetry(ctx, { image: fs.readFileSync(ip), caption: body, mentions: m }, 'img:' + ctx.cmdName);
          await sendRetry(ctx, { image: fs.readFileSync(ip), caption: ui(ctx.cmdName, '👇 اللي تحت', 'sys'), mentions: m }, 'img2:' + ctx.cmdName);
          await new Promise((r) => setTimeout(r, 600));
          return await sendRetry(ctx, { text: body, mentions: m }, 'text:' + ctx.cmdName);
        }
      }
      return await sendRetry(ctx, { text: String(txt), mentions: m }, 'text:' + (ctx.cmdName || ''));
    } catch (e) { console.log('[REP] ' + e.message); }
  };
  const ckR = (res, act = 'العملية') => { if (!res || !Array.isArray(res)) return '❌ ' + act + ': لا رد.'; const bad = res.filter((r) => r.status !== '200'); if (!bad.length) return null; const s = bad.map((r) => r.status).join(','); if (s.includes('403') || s.includes('401')) return '❌ ' + act + ': البوت ليس أدمن!'; return '❌ ' + act + ': فشل.'; };

  reg('بوت', { l: LV.U, rx: '🤖', run: async (c) => { const txt = ui('بوت', 'أنا ' + C.name, 'sys'); const img = imgFor('بوت') || gM('bot_img.jpg'); if (img) await c.sock.sendMessage(c.from, { image: fs.readFileSync(img), caption: txt }, c.msg ? { quoted: c.msg } : {}); else await rep(c, txt); } });
  reg('غلاف', { l: LV.A, rx: '🖼️', run: async (c) => { const r = await dS(c.sock, c.msg, 'body.jpg'); await rep(c, r.ok ? ui('تم', 'تم حفظ الصورة', 'success') : ui('خطأ', r.error, 'error')); } });
  reg('فيديو', { l: LV.A, rx: '🎬', run: async (c) => { const r = await dS(c.sock, c.msg, 'video.mp4'); await rep(c, r.ok ? ui('تم', 'تم حفظ الفيديو', 'success') : ui('خطأ', r.error, 'error')); } });
  reg('صورة تست', { l: LV.A, rx: '📸', run: async (c) => { const r = await dS(c.sock, c.msg, 'test_img.jpg'); await rep(c, r.ok ? ui('تم', 'تم حفظ الصورة', 'success') : ui('خطأ', r.error, 'error')); } });
  reg('فيد تست', { l: LV.A, rx: '🎞️', run: async (c) => { const r = await dS(c.sock, c.msg, 'test_video.mp4'); await rep(c, r.ok ? ui('تم', 'تم حفظ الفيديو', 'success') : ui('خطأ', r.error, 'error')); } });
  
  reg('بنج', { l: LV.U, rx: '⚡', run: async (c) => { const s = Date.now(); const m = await c.sock.sendMessage(c.from, { text: '*جاري الحساب...*' }); await c.sock.sendMessage(c.from, { text: ui('البنج', (Date.now() - s) + 'ms', 'sys'), edit: m.key }).catch(() => {}); } });
  reg('منشن', { l: LV.U, rx: '📢', run: async (c) => { if (!c.isGroup) return rep(c, ui('خطأ', 'للمجموعات', 'error')); const m = await gMta(c.sock, c.from, !0); if (!m || !m.participants) return rep(c, ui('خطأ', 'فشل', 'error')); await c.sock.sendMessage(c.from, { text: ui('تنبيه هام', '🚨 *اجتماع طارئ* 🚨\n@الكل @all', 'admin'), mentions: m.participants.map((p) => p.id) }, c.msg ? { quoted: c.msg } : {}); } });
  reg('مسح', { l: LV.O, rx: '☄️', run: async (c) => { const i = c.msg.message?.extendedTextMessage?.contextInfo; if (!i?.stanzaId) return rep(c, ui('خطأ', 'رد على الرسالة', 'admin')); await c.sock.sendMessage(c.from, { delete: { remoteJid: c.from, id: i.stanzaId, fromMe: !1, participant: i.participant } }); } });
  reg('ايقاف', { l: LV.O, rx: '🛑', run: async (c) => { await rep(c, '*هتوحشني يامعلمي*... 😔🖐'); setTimeout(() => process.exit(0), 3000); } });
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

  reg('زخرفة', { l: LV.U, rx: '✨', run: async (c) => {
    const t = c.args.join(' ').trim();
    if (!t) return rep(c, ui('خطأ', 'اكتب: .زخرفة <النص>', 'error'));
    await rep(c, ui('زخرفة', deco(t) + '\n' + deco(t.split('').reverse().join('')) + '\n' + '﴾ ' + t + ' ﴿', 'sys'));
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

  const SECS = [
    ['مركز القيادة', ['اوامر','تست','بوت','حالة','بنج','مطور','سورس','سرعة','لغة']],
    ['مختبر الفضاء', ['اغنيه','قران','مجال','ذكاء','صوت','ترجم','اختصر','زخرفة','باركود','انمي','كويز']],
    ['الترفيه', ['اقتباس','حكمة','ضحك','قصة','شعر','تحدي','لو خيروك','هل تعلم','نسبة الحب']],
    ['الدين والمعلومات', ['دعاء','اذكار','مواقيت','طقس','اسعار','عمرك']],
    ['أدوات', ['حاسبة','يوتيوب','ويكي','كتاب','اخبار','باركود','ترجم','اختصر']],
    ['ترفيه إضافي', ['مثل','حظ','برج','لعبة','ايموجي']],
    ['التحكم والحماية', ['منشن','طرد','ترقية','اقبل','اقبلهم','قفل','فتح','بث','حماية','الغاء حماية','حماية شتايم','الغاء حماية شتايم','عرض','غلاف','فيديو']]
  ];

  reg('اوامر', { l: LV.U, rx: '🌌', run: async (c) => {
    const up = process.uptime();
    const ip = C.type === 'space' ? '🌌' : '🛸';
    let t = '👤 المستخدم ⇦ @' + n(c.senderJid) + '\n';
    t += '┃ 📦 الأوامر ⇦ ' + cmds.size + ' أمر\n';
    t += '┃ 🟢 الحالة ⇦ نشط ومستقر\n';
    t += '┃ ⏱️ التشغيل ⇦ ' + Math.floor(up / 60) + 'د ' + Math.floor(up % 60) + 'ث\n';
    t += '┃ 📅 الوقت ⇦ ' + new Date().toLocaleString('ar-EG') + '\n';
    t += '┃ 👑 المطور ⇦ 𝐵𝑜𝑑𝑎\n';
    t += '╰━━━━━━━━━━━━━━━━━━━━━━━━━━╯\n\n▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰\n🔻 اختر القسم المطلوب:\n\n';
    t += ui('قائمة الأوامر', 'محطة الفضاء 🚀', 'sys');
    for (const [ti, list0] of SECS) { const list = global.__ffOk === false ? list0.filter((x) => x !== 'اغنيه') : list0; t += '*╭─〔 🌠 ' + ti + ' 🌠 〕─╮*\n'; list.forEach((cn) => { t += '*│ ' + ip + '* ' + C.prefix + cn + '\n'; }); t += '*╰──────────────────────╯*\n\n'; }
    t += signature;
    const img = imgFor('اوامر') || gM('body.jpg');
    const mns = c.isGroup ? [c.senderJid] : void 0;
    console.log('[MENU] full img=' + img + ' exists=' + fs.existsSync(img) + ' size=' + (fs.existsSync(img) ? fs.statSync(img).size : 0) + ' group=' + !!c.isGroup + ' chat=' + c.from + ' capLen=' + t.length);
    if (img) { const r = await sendRetry(c, { image: fs.readFileSync(img), caption: t, mentions: mns }, 'menu-full'); console.log('[MENU] full send ' + (r ? 'ok key=' + ((r.key && r.key.id) || '') : 'FAILED')); }
    else await rep(c, t);
    setTimeout(() => { rep(c, pick(AFTER_LIST)); }, 1500);
    const vid = gM('video.mp4');
    if (vid) setTimeout(async () => { try { await c.sock.sendMessage(c.from, { video: fs.readFileSync(vid), ptv: !0, mimetype: 'video/mp4' }); } catch (e) { try { await c.sock.sendMessage(c.from, { video: fs.readFileSync(vid), mimetype: 'video/mp4' }); } catch (e2) {} } }, 2600);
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
  
  reg('حالة', { l: LV.U, rx: '🖥️', run: async (c) => { const txt = ui('الحالة', '🟢 المحطة تعمل بكفاءة\n⏱️ منذ ' + Math.floor(process.uptime() / 60) + ' دقيقة', 'sys'); await rep(c, txt); } });
  TX('مطور', '👑', 'المطور', 'wa.me/201130974863\nwa.me/201033421775');
  TX('سورس', '💻', 'السورس', 'github.com/BodaCreates/Cosmos');
  TX('السرعة', '🚀', 'السرعة', 'سريع جداً 🚀');
  TX('سيرفر', '🖥️', 'السيرفر', 'يعمل بكفاءة عالية');
  TX('الرتب', '🎖️', 'الرتب', 'عضو -> مبتدئ -> فارس -> محارب -> بطل -> أسطورة');
  PK('ضحك', '😂', 'نكتة', DATA.jokes, (x) => x);
  
  reg('لغة', { l: LV.U, rx: '🗣️', run: async (c) => { if(!DB.u[c.senderJid]) DB.u[c.senderJid]={}; DB.u[c.senderJid].lang = DB.u[c.senderJid].lang === 'en' ? 'ar' : 'en'; sDB(); await rep(c, ui('Language', DB.u[c.senderJid].lang === 'en' ? 'Language changed to English ✅' : 'تم تغيير اللغة للعربية ✅', 'success')); } });

  reg('بث', { l: LV.O, rx: '📣', run: async (c) => {
    const msgText = c.args.join(' '); if (!msgText) return rep(c, ui('خطأ', 'اكتب الرسالة', 'error'));
    await rep(c, ui('جاري', 'بدأ البث العام...', 'sys'));
    const bots = Array.from(global.__activeBots.values());
    let sent = 0, fail = 0;
    for (const bi of bots) {
        if (!bi.sock.user) continue;
        try {
            const gs = await bi.sock.groupFetchAllParticipating();
            for (const gid in gs) {
                try { await bi.sock.sendMessage(gid, { text: '*📢 بث عام*\n\n' + msgText + signature }); sent++; await new Promise(r => setTimeout(r, 2000)); } catch (e) { fail++; }
            }
        } catch(e) {}
    }
    await rep(c, ui('تم', '✅ ' + sent + ' | ❌ ' + fail, 'success'));
  }});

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
  const runCmd = (cmd, ms) => new Promise((res) => exec(cmd, { timeout: ms || 120000 }, (e) => res(!e)));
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
    if (w && w.quota) return { err: 'QUOTA' };
    let out = (w && w.text) || null;
    const errs = [];
    if (!out) { const convo = h.map((m) => (m.r === 'u' ? 'المستخدم: ' : 'المساعد: ') + m.t).join('\n'); const prompt = sys + '\nالمحادثة:\n' + convo + '\nالمساعد:'; for (const mdl of AI_MODELS) { out = await aiText(prompt, 1, mdl); if (out) break; errs.push(mdl); } }
    if (!out) { sDB(); return { err: 'AI_BUSY', tried: errs }; }
    h.push({ r: 'a', t: out.slice(0, 1500) });
    while (h.length > 12) h.shift();
    sDB();
    return { text: out };
  };
  const aiOn = (jid) => { DB.aiMode = DB.aiMode || {}; return !!(DB.aiMode[jid]); };
  const aiSet = (jid, on) => { DB.aiMode = DB.aiMode || {}; if (on) DB.aiMode[jid] = 1; else delete DB.aiMode[jid]; try { sDB(); } catch (e) {} if (on) { global.__aiChat = global.__aiChat || new Set(); global.__aiChat.add(jid); } else if (global.__aiChat) global.__aiChat.delete(jid); };
  global.__aiOn = aiOn; global.__aiSet = aiSet;
  const aiChatTurn = async (c, text) => {
    await rep(c, ui('AI', '🤖 بفكر...', 'sys'));
    let r = { err: 'EXC' };
    try { r = await global.__aiTurn(c.senderJid, text); } catch (e) { console.log('[AI] turn threw: ' + e.message); r = { err: 'EXC', tried: [e.message.slice(0, 60)] }; }
    if (r && r.err === 'QUOTA') { await rep(c, '⚠️ الردود المجانية خلصت النهاردة، هترجع تاني بعد 2 بالليل بتوقيت القاهرة'); console.log('[AI] quota key=' + c.senderJid); return; }
    if (!r || r.err || !r.text) { const sent = await rep(c, '⚠️ النموذج مشغول دلوقتي، جرب تاني بعد شوية'); console.log('[AI] busy key=' + c.senderJid + ' sent=' + !!sent); return; }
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
    try { const a = []; for (const v of vars) { try { a.push(...await withTimeout(audSearch(v), 15000, 'audius')); } catch (e) {} if (a.length >= 8) break; } for (const t of mergeRank(a, query).slice(0, 4)) cands.push({ ...t, kind: 'audius' }); } catch (e) { console.log('[MUSIC] audius search', e.message); }
    if (Date.now() - (global.__scBadAt || 0) < 600000) console.log('[MUSIC] soundcloud skipped (cooling down after ffmpeg crash)');
    try { const sc = []; if (Date.now() - (global.__scBadAt || 0) >= 600000) for (const v of vars) { try { sc.push(...await withTimeout(scSearch(v), 15000, 'sc')); } catch (e) { console.log('[MUSIC] sc search', e.message); } if (sc.length >= 8) break; } for (const t of mergeRank(sc, query).slice(0, 4)) cands.push({ ...t, kind: 'soundcloud' }); } catch (e) { console.log('[MUSIC] sc', e.message); }
    try { const ia = []; for (const v of vars) { try { ia.push(...await withTimeout(iaSearch(v), 15000, 'ia')); } catch (e) { console.log('[MUSIC] ia search', e.message); } if (ia.length >= 4) break; } for (const t of mergeRank(ia, query).slice(0, 3)) cands.push({ ...t, kind: 'archive' }); } catch (e) { console.log('[MUSIC] ia', e.message); }
    try { const hh = []; for (const v of vars) { try { hh.push(...await withTimeout(hhSearch(v), 15000, 'hh')); } catch (e) { console.log('[MUSIC] hh search', e.message); } if (hh.length >= 4) break; } for (const t of mergeRank(hh, query).slice(0, 3)) cands.push({ ...t, kind: 'hearthis' }); } catch (e) { console.log('[MUSIC] hh', e.message); }
    const SORD = { audius: 0, archive: 1, hearthis: 2, soundcloud: 3 };
    cands.sort((x, y) => ((SORD[x.kind] || 0) - (SORD[y.kind] || 0)) || (y.score - x.score));
    const good = cands.filter((t) => t.score >= 0.35).slice(0, 5);
    console.log('[MUSIC] q=' + query + ' cands=' + good.map((t) => t.kind + ':' + Math.round(t.score * 100) / 100 + ':' + t.title.slice(0, 28)).join(' | '));
    if (!good.length) { await ed('❌ مفيش نتيجة', '*║* جرب اسم تاني يا معلم'); return false; }
    let pick = null, file = null, dur = 0;
    for (const t of good) {
      const srcName = t.kind === 'audius' ? 'Audius' : (t.kind === 'soundcloud' ? 'SoundCloud' : (t.kind === 'archive' ? 'Archive.org' : 'hearthis.at'));
      const out = path.join(C.mediaD, 'trk_' + Date.now() + '_' + Math.floor(Math.random() * 999) + '.mp3');
      await ed('✅ لقيتها: ' + t.title + ' — ' + (t.artist || 'غير معروف'), '*║* ⏱️ ' + fmtDur(t.dur) + '\n*║* 📡 المصدر: ' + srcName + '\n*║* ⬇️ بجهّز التحميل...');
      const prog = async (pct, g, tt) => { const body = '*║* ' + bar10(pct) + ' ' + (pct || 0) + '%' + (tt ? ('\n*║* ' + mbF(g) + ' / ' + mbF(tt)) : '') + '\n*║* 🎵 ' + t.title + '\n*║* 📡 ' + srcName; await ed('⬇️ بنزّل ' + (pct || 0) + '%', body); };
      let ok = false;
      try {
        if (t.kind === 'audius') { const r = await Promise.race([dlUrl(AUD_API + '/tracks/' + t.id + '/stream?app_name=' + AUD_APP, out, prog), new Promise((res, rej) => setTimeout(() => rej(new Error('timeout dl')), 120000))]); ok = r.size > 20000; }
        else if (t.kind === 'soundcloud') { const hls = await scStream(t.id); await dlHls(hls, out, t.dur, (pct) => prog(pct)); ok = true; }
        else { const r = await Promise.race([dlUrl(t.url, out, prog), new Promise((res, rej) => setTimeout(() => rej(new Error('timeout dl')), 120000))]); ok = r.size > 20000; }
      } catch (e) { console.log('[MUSIC] dl ' + t.kind, e.message); if (t.kind === 'soundcloud' && /sig=|SIGSEGV/.test(e.message)) { global.__scFails = (global.__scFails || 0) + 1; if (global.__scFails >= 2) global.__scBadAt = Date.now(); } ok = false; }
      if (!ok) { try { fs.unlinkSync(out); } catch (e) {} continue; }
      const real = await probeDur(out);
      const tol = Math.max(8, (t.dur || 0) * 0.04);
      if (!real) { console.log('[MUSIC] dur unreadable, reject', t.kind); try { fs.unlinkSync(out); } catch (e) {} continue; }
      if (t.dur && Math.abs(real - t.dur) > tol) { console.log('[MUSIC] dur mismatch ' + t.kind + ' file=' + Math.round(real) + ' stated=' + t.dur); try { fs.unlinkSync(out); } catch (e) {} continue; }
      pick = t; file = out; dur = real; break;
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
      file = await sendBig(c, file, 'audio/mpeg', fn + '.mp3', true);
    } catch (e) { await ed('❌ فشل الإرسال', '*║* ' + e.message); }
    try { fs.unlinkSync(file); } catch (e) {}
    console.log('[MUSIC] sent ' + pick.title + ' src=' + srcName + ' dur=' + Math.round(dur) + 's stated=' + pick.dur + 's');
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
    const params = { display_text: '📋 نسخ الكود', copy_code: code };
    const content = { interactiveMessage: { body: { text: body }, footer: { text: '𝐵𝑜𝑑𝑎' }, nativeFlowMessage: { messageParamsJson: '{}', buttons: [{ name: 'cta_copy', buttonParamsJson: JSON.stringify(params) }] } } };
    try {
      const m = generateWAMessageFromContent(c.from, content, { userJid: (c.sock.user && c.sock.user.id) || undefined, quoted: c.msg || undefined });
      await c.sock.relayMessage(c.from, m.message, { messageId: m.key.id });
      console.log('[PAIR] sent shape=interactive/nativeFlow btn=cta_copy params=' + Object.keys(params).join(',') + ' code=' + code);
      return;
    } catch (e) { console.log('[PAIR] interactive failed: ' + e.message); }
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
    if (!fs.existsSync(majalFile('m4a')) && !fs.existsSync(majalFile('ogg'))) return rep(c, ui('مجال', 'لسه مفيش مجال محفوظ 🎙️', 'sys'));
    const f = await majalOgg();
    if (!f) return rep(c, ui('خطأ', '❌ ملف المجال مش موجود.', 'error'));
    const isOgg = f.endsWith('.ogg');
    const mime = isOgg ? 'audio/ogg; codecs=opus' : 'audio/mp4';
    const q = c.msg ? { quoted: c.msg } : {};
    const buf = fs.readFileSync(f);
    const secs = Math.max(1, Math.round(Number(global.__majalSecs || 9)));
    console.log('[MAJAL] send file=' + path.basename(f) + ' bytes=' + buf.length + ' mime=' + mime + ' ptt=true seconds=' + secs);
    try {
      const r = await c.sock.sendMessage(c.from, { audio: buf, mimetype: mime, ptt: true, seconds: secs }, q);
      const am = (r && r.message && (r.message.audioMessage || (r.message.viewOnceMessage && r.message.viewOnceMessage.message && r.message.viewOnceMessage.message.audioMessage))) || {};
      console.log('[MAJAL] ok key=' + ((r && r.key && r.key.id) || '') + ' type=' + ((r && r.message && Object.keys(r.message)[0]) || '') + ' am.ptt=' + !!am.ptt + ' am.seconds=' + (am.seconds || 0) + ' am.mime=' + (am.mimetype || '') + ' am.wave=' + ((am.waveform && am.waveform.length) || 0));
    } catch (e) {
      console.log('[MAJAL ERR] ' + e.message);
      try { const r2 = await c.sock.sendMessage(c.from, { audio: buf, mimetype: mime, ptt: true, seconds: secs }, q); console.log('[MAJAL] ok2 key=' + ((r2 && r2.key && r2.key.id) || '')); }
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
    if (!ci || !ci.quotedMessage) return rep(c, '❌ رد على الرسالة اللي عايز تشوفها');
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
    } catch (e) { console.log('[VIEW] fail ' + e.message); await rep(c, '❌ مش قادر أجيب الملف — ممكن انتهت صلاحيته'); }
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
      const f = msg.key.remoteJid;
      if (!f || f === 'status@broadcast') return;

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
      if (_inner.protocolMessage || _inner.reactionMessage || _inner.editedMessage || _inner.senderKeyDistributionMessage || _inner.pollUpdateMessage || _inner.buttonsResponseMessage === undefined && false) return;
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
      if (global.__guess && global.__guess.has(sJ) && t && !t.startsWith(C.prefix) && /^\d{1,3}$/.test(t.trim())) {
        const g = global.__guess.get(sJ); const n = parseInt(t.trim(), 10);
        g.t -= 1;
        if (n === g.n) { global.__guess.delete(sJ); return rep({ sock: s, from: f, msg, senderJid: sJ, isGroup: iG(f), args: [], cmdName: 'لعبة' }, ui('لعبة', '🎉 صح! الرقم كان ' + g.n, 'success')); }
        if (g.t <= 0) { global.__guess.delete(sJ); return rep({ sock: s, from: f, msg, senderJid: sJ, isGroup: iG(f), args: [], cmdName: 'لعبة' }, ui('لعبة', 'خلصت المحاولات — الرقم كان ' + g.n, 'error')); }
        return rep({ sock: s, from: f, msg, senderJid: sJ, isGroup: iG(f), args: [], cmdName: 'لعبة' }, ui('لعبة', (n < g.n ? '⬆️ أكبر' : '⬇️ أصغر') + ' — باقي ' + g.t + ' محاولات', 'sys'));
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
        if (_nt && global.__botSentText && global.__botSentText.has(_nt)) return;
        if (String(t).indexOf('𝗩𝗔𝗟𝗢𝗥𝗔𝗡𝗧 𝗖𝗢𝗦𝗠𝗢𝗦') >= 0 || String(t).indexOf('𝐵𝑜𝑑𝑎') >= 0 && String(t).indexOf('Cosmos') >= 0) return;
        if (global.__botSentText) { for (const [k, ts] of global.__botSentText) { if (Date.now() - ts > 600000) global.__botSentText.delete(k); } }
      }
      
      const isGrp = iG(f);
      const ctx = { sock: s, msg, from: f, senderJid: sJ, args: [], cmdName: '', isGroup: isGrp };
      let isCmd = false, fW = '';
      if (t.startsWith(C.prefix)) {
        const p = t.replace(/^[^a-zA-Z0-9\u0600-\u06FF]+/, '').trim().split(/\s+/);
        for (let i = Math.min(4, p.length); i >= 1; i--) {
            const candidate = nT(p.slice(0, i).join(' '));
            if (cmds.has(candidate)) { fW = candidate; ctx.args = p.slice(i).map(digitsToAscii); ctx.cmdName = fW; isCmd = true; break; }
        }
      }

      console.log('[IN] dispatch chat=' + f + ' group=' + iG(f) + ' isCmd=' + isCmd + ' cmd=' + fW + ' prefixed=' + String(t || '').startsWith(C.prefix));
      if (!isCmd && t && t.startsWith(C.prefix) && getQuotedMedia(msg)) {
        const _d = t.replace(/^[^a-zA-Z0-9\u0600-\u06FF]+/, '').trim();
        if (_d) { console.log('[EDIT] fallback desc=' + _d.slice(0, 40)); await editImage({ sock: s, from: f, msg, senderJid: sJ, isGroup: iG(f), args: [], cmdName: 'عدل' }, _d); return; }
      }

      if (isCmd) {
        const cmd = cmds.get(fW); if (!cmd) return;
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
        if (g && g.profProt && !_isAdmin && bW.some((w) => t.includes(w))) {
            try { await s.sendMessage(f, { delete: msg.key }); } catch (e) {}
            await addWarn({ sock: s, from: f, msg, senderJid: sJ, isGroup: isGrp, args: [], cmdName: '' }, sJ);
            return;
        }
      }
      if (!iM && t && !t.startsWith(C.prefix)) await autoParticipate(ctx, t);
    } catch (e) { console.log('[ERR] ' + C.name + ':', e.message); }
  };

  const wrap = (s) => { const o = s.sendMessage.bind(s); s.sendMessage = async (...a) => { const r = await o(...a); if (r && r.key && r.key.id) global.__botSentMap.set(r.key.id, Date.now()); try { const p0 = a[1] || {}; const tx = p0.text || p0.caption || ''; if (tx) { global.__botSentText = global.__botSentText || new Map(); global.__botSentText.set(nrmT(String(tx)).slice(0, 200), Date.now()); } } catch (e) {} return r; }; return s; };

  const cP = async (ph, idx) => {
    global.__pairSockets = global.__pairSockets || new Map();
    const _ps0 = global.__pairSockets.get(ph);
    if (_ps0 && _ps0.__alive && !_ps0.__paired) { console.log('[PAIR] reusing live pairing socket for +' + ph + ' (not killing it)'); return _ps0; }
    try {
      if (socks.has(ph)) { const _o=socks.get(ph); try{_o.__dead=true}catch(e){} try{_o.ev.removeAllListeners()}catch(e){} try{_o.end()}catch(e){} socks.delete(ph); }
      const sp = path.join(__dirname, C.sessionDir, 'main_' + ph);
      let state, saveCreds;
      if (REDIS) {
        try {
          const hasCreds = await REDIS.get('cosmos:' + ph + ':creds');
          if (!hasCreds) { const ok = await restoreSession(ph); if (ok) logOK('[backup] session restored from repo for +' + ph); }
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
      const sock = wrap(makeWASocket({ version, logger: pino({ level: 'silent' }), auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, pino({ level: 'silent' })) }, printQRInTerminal: !1, browser: C.browser, connectTimeoutMs: 60000, keepAliveIntervalMs: 30000, emitOwnEvents: !0, syncFullHistory: !0, shouldSyncHistoryMessage: () => true, markOnlineOnConnect: !1, fireInitQueries: !0, cachedGroupMetadata: async (j) => { try { return await sock.groupMetadata(j); } catch (e) { return undefined; } } }));
      sock.ev.on('creds.update', saveCreds);
      sock.ev.on('messaging-history.set', (h) => { try { const _c = (h && h.chats) || [], _m = (h && h.messages) || []; console.log('[SYNC] history chats=' + _c.length + ' msgs=' + _m.length + ' latest=' + !!(h && h.isLatest) + ' syncType=' + String((h && h.syncType) || '')); } catch (e) {} });
      sock.ev.on('groups.upsert', (g) => { try { const a = g || []; console.log('[GROUPS] upsert n=' + a.length + ' ' + a.slice(0, 3).map((x) => x.subject).join(' | ')); } catch (e) {} });
      sock.ev.on('groups.update', (g) => { try { console.log('[GROUPS] update n=' + ((g && g.length) || 0)); } catch (e) {} });
      socks.set(ph, sock);
      let pR = !1;
      sock.ev.on('connection.update', async (upd) => {
        if (sock.__dead) return;
        const { connection, lastDisconnect, qr, receivedPendingNotifications, isOnline } = upd;
        if (typeof receivedPendingNotifications !== 'undefined' || typeof isOnline !== 'undefined') console.log('[SYNC] appstate pending=' + String(!!receivedPendingNotifications) + ' online=' + String(!!isOnline));
        if (qr && !state.creds.registered) { global.__pairSockets.set(ph, sock); sock.__alive = true; }
        if (qr && !state.creds.registered && !pR) { pR = !0; setTimeout(async () => { try { const code = await sock.requestPairingCode(ph); logOK('[' + C.name + '] [' + ph + ']: ' + code); if (global.__tgCodeCallback) global.__tgCodeCallback(ph, code); const _h = global.__waCodeHandlers && global.__waCodeHandlers.get(ph); if (_h) { global.__waCodeHandlers.delete(ph); try { _h(code); } catch (e2) {} } } catch (e) { pR = !1; } }, 4000); }
        if (connection === 'open') { try { const _ps = global.__pairSockets.get(ph); if (_ps) _ps.__paired = true; } catch (e) {} logOK(C.name + ' ' + ph + ' CONNECTED'); global.__selfJids = global.__selfJids || new Set(); try { if (sock.user) { if (sock.user.id) global.__selfJids.add(n(sock.user.id)); if (sock.user.lid) global.__selfJids.add(n(sock.user.lid)); } } catch (e) {} global.__reconnMap.set(ph, 0); global.__activeBots.set(ph, { sock, name: C.name, phone: ph }); setTimeout(async () => { try { const gs = await sock.groupFetchAllParticipating(); const arr = Object.values(gs || {}); console.log('[GROUPS] participating n=' + arr.length + ' ' + arr.slice(0, 8).map((x) => x.subject).join(' | ')); } catch (e) { console.log('[GROUPS] fetch err ' + e.message); } }, 8000); const ow = global.__tgLinkOwner.get(ph); if (ow && global.__tgSend) { global.__tgSend(ow, '✅ <b>تم الربط</b>\n📱 <code>+' + ph + '</code>'); global.__tgLinkOwner.delete(ph); } }
        if (connection === 'close') { if (socks.get(ph) !== sock) return; const cc = lastDisconnect?.error?.output?.statusCode; global.__pairLast = { ph: ph, code: cc, msg: String(lastDisconnect?.error?.message || '').slice(0, 200), at: new Date().toISOString(), registered: !!(state.creds && state.creds.registered) }; console.log('[WA] close ph=' + ph + ' code=' + cc + ' registered=' + !!(state.creds && state.creds.registered) + ' msg=' + String(lastDisconnect?.error?.message || '').slice(0, 120)); try { const _ps = global.__pairSockets.get(ph); if (_ps) _ps.__alive = false; } catch (e) {} global.__activeBots.delete(ph); const _rc=(global.__reconnMap.get(ph)||0)+1; global.__reconnMap.set(ph,_rc); if (stop) return; if (cc === DisconnectReason.loggedOut || cc === 401) { console.log('[WA] session invalidated for +' + ph + ' code=' + cc + ' attempt=' + _rc); global.__waInvalid = global.__waInvalid || new Set(); const first = !global.__waInvalid.has(ph); global.__waInvalid.add(ph); if (first) { try { if (global.__tgSend && global.__tgOwner) global.__tgSend(global.__tgOwner, '⚠️ واتساب فصل جلسة +' + ph + ' (كود ' + cc + ').\nاربط من جديد: من لوحة تليجرام ← إضافة رقم، أو استخدم زرار الربط.'); } catch (e) {} } if (_rc > 3) { console.log('[WA] stopping reconnect for +' + ph + ' after 3 invalidated attempts'); return; } setTimeout(() => cP(ph, idx), 300000); return; } if (!state.creds.registered) return; setTimeout(() => cP(ph, idx), Math.min(5000 * Math.pow(1.6, Math.min(_rc, 8)), 120000)); }
      });
      sock.ev.on('messages.upsert', async ({ messages, type }) => { if (sock.__dead) return; for (const m of messages || []) { try { const j = (m.key && m.key.remoteJid) || ''; console.log('[UPSERT] type=' + type + ' jid=' + j + ' isGroup=' + /@g\.us$/.test(j) + ' fromMe=' + !!(m.key && m.key.fromMe) + ' id=' + ((m.key && m.key.id) || '').slice(0, 18) + ' ts=' + (m.messageTimestamp || '') + ' stub=' + (m.messageStubType || 0) + ' hasMsg=' + !!m.message); if (!m.message || m.messageStubType === 2) console.log('[UPSERT] undecryptable jid=' + j + ' id=' + ((m.key && m.key.id) || '').slice(0, 18) + ' stub=' + (m.messageStubType || 0)); else if (m.messageStubType) console.log('[UPSERT] control jid=' + j + ' stub=' + m.messageStubType); } catch (e) {} } if (type !== 'notify') return; for (const m of messages) hnd(sock, m, ph).catch((e) => console.log('[UPSERT]', e.message)); });
    } catch (e) {}
  };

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
          return {
              inline_keyboard: [
                  [BT('👑 وضع المالك النشط', 'noop', 'success')],
                  [BT('👁️ تصفح كـ مستخدم عادي', 'toggle_mode', 'primary')],
                  [BT('🟢 ربط رقم جديد', 'link_new', 'success'), BT('🔵 جلساتي', 'my_sessions', 'primary')],
                  [BT('⚙️ إعدادات المحطة', 'settings', 'primary'), BT('🟣 القسم الثاني', 'sec2', 'primary')],
                  [BT('🟠 القسم الثالث', 'sec3', 'primary'), BT('🔴 القسم الرابع', 'sec4', 'danger')],
                  [BT('🖼️ تخصيص صورة', 'owner_custom_img', 'primary'), BT('🔄 إعادة تشغيل', 'restart_all', 'danger')]
              ]
          };
      }
      return {
          inline_keyboard: [
              [BT('🟢 ربط رقم جديد', 'link_new', 'success')],
              [BT('🔵 جلساتي', 'my_sessions', 'primary'), BT('🟡 الإعدادات', 'settings', 'primary')],
              [BT('🟣 القسم الثاني', 'sec2', 'primary'), BT('🟠 القسم الثالث', 'sec3', 'primary')],
              [BT('🔴 القسم الرابع', 'sec4', 'danger'), BT('🆘 الدعم', 'support', 'primary')],
              isOwner(cid) ? [BT('👑 العودة لوضع المالك', 'toggle_mode', 'success')] : []
          ].filter(row => row.length > 0)
      };
  };
  
  const kbSec2 = (cid) => ({ inline_keyboard: [
      [BT('🎵 طلب أغنية', 'song_req', 'success'), BT('🎥 تحميل فيديو', 'vid_req', 'primary')],
      [BT('🤖 مساعد ذكي', 'ai_req', 'primary'), BT('🎨 توليد صورة', 'img_req', 'primary')],
      [BT('🔴 رجوع', 'back_main', 'danger')]
  ]});

  const kbSec3 = (cid) => ({ inline_keyboard: [
      [BT('🌤️ حالة الطقس', 'weather_req', 'success'), BT('📖 دليل الربط', 'howto', 'primary')],
      [BT('🔴 رجوع', 'back_main', 'danger')]
  ]});

  const kbSec4 = (cid) => ({ inline_keyboard: [
      [BT('📊 إحصائيات المحطة', 'stats', 'primary'), BT('📞 الدعم الفني', 'support', 'primary')],
      [BT('🔴 رجوع', 'back_main', 'danger')]
  ]});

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
      else if (a === 'sec2') { editOrSend(HDR('SECTION 2'), kbSec2(cid)); }
      else if (a === 'sec3') { editOrSend(HDR('SECTION 3'), kbSec3(cid)); }
      else if (a === 'sec4') { editOrSend(HDR('SECTION 4'), kbSec4(cid)); }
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
      found = true; logOK('تشغيل: ' + phone + ' | ' + bot.name);
      bot.connectPhone(phone, 0);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
  if (REDIS) {
    try {
      const ks = await REDIS.keys('cosmos:*:creds');
      for (const k of ks) {
        const m = k.match(/^cosmos:([0-9]{10,15}):creds$/);
        if (!m) continue;
        found = true; logOK('تشغيل من Redis: +' + m[1]);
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
  if (u.pathname === '/pair') {
    if ((u.searchParams.get('key') || '') !== key) return send(403, 'no');
    const ph = String(u.searchParams.get('phone') || '').replace(/[^0-9]/g, '');
    if (ph.length < 10) return send(400, 'phone?');
    global.__pairResult = 'waiting';
    global.__waCodeHandlers.set(ph, (code) => { global.__pairResult = code; console.log('PAIRCODE ' + ph + ' ' + code); });
    vE.connectPhone(ph, 0).catch((e) => { global.__pairResult = 'err:' + e.message; });
    return send(200, 'requested ' + ph);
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
  if (u.pathname === '/say') {
    if ((u.searchParams.get('key') || '') !== key) return send(403, 'no');
    const ph = String(u.searchParams.get('phone') || '').replace(/[^0-9]/g, '');
    const bot = global.__activeBots.get(ph);
    if (!bot) return send(409, 'no socket');
    const to = String(u.searchParams.get('to') || '').trim();
    const tx = String(u.searchParams.get('text') || '').trim();
    if (!to || !tx) return send(400, 'to/text?');
    try { const r = await bot.sock.sendMessage(to, { text: tx }); return send(200, 'sent id=' + (r && r.key && r.key.id)); } catch (e) { return send(500, 'ERR ' + e.message); }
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
logOK('🚀 النظام جاهز — VALORANT COSMOS');
