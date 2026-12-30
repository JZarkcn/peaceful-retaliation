#!/usr/bin/env node
/**
 * follow-audit — who do you follow that doesn't follow you back? (X/Twitter)
 *
 * Browser route (ZERO API cost): reads the follow graph through an already
 * logged-in browser (CDP), then visits each followed profile and reads the
 * "Follows you" badge. REPORT ONLY — this tool contains no unfollow/follow/
 * like code path, by design. Every action is a manual human decision.
 *
 * Safety rules baked in:
 *   - Never automates login; never reads/prints/persists AUTH cookie or token
 *     values (the UI `lang` preference is the one exception — a display setting,
 *     saved/switched/restored around each scan, crash-safe via data/lang-backup.json).
 *   - SILENT: one persistent worker tab parked on x.com/robots.txt, reused
 *     across runs; never brings it to front; never launches the browser;
 *     fails with a clear message if CDP is unreachable.
 *   - Polite pacing: >=600ms between profile visits.
 *
 * Env:
 *   AUDIT_DIR    output dir (default ~/follow-audit)
 *   CDP_HTTP     CDP endpoint (default http://127.0.0.1:9222)
 *   AUDIT_HANDLE default account handle
 *
 * Usage:
 *   node follow-audit.js scan <handle> [--fresh] [--max-visits N]
 *   node follow-audit.js report
 *
 * Platform findings this implementation relies on: see docs/x-findings.md
 */
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

const CDP_HTTP = process.env.CDP_HTTP || 'http://127.0.0.1:9222';
const DIR = process.env.AUDIT_DIR || path.join(os.homedir(), 'follow-audit');
const DATA = path.join(DIR, 'data');
const KEEP_FILE = path.join(DIR, 'keep.txt');
const WORKER_BASE = 'https://x.com/robots.txt';
const WORKER_MARKER = /x\.com\/robots\.txt/;
const DEFAULT_HANDLE = process.env.AUDIT_HANDLE || null;
const VISIT_DELAY_MS = 600;   // politeness delay between profile visits
const PAGE_POLL_MS = 400;     // poll interval while a profile renders
const PAGE_POLL_MAX = 22;     // ~9s max per profile

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.error(...a);
const die = (m) => { console.error('FOLLOW-AUDIT FAILED: ' + m); process.exit(1); };

// ---------- CDP plumbing ----------

async function cdpJson(pathname, method = 'GET') {
  const r = await fetch(CDP_HTTP + pathname, { method });
  if (!r.ok) throw new Error(`CDP HTTP ${r.status} on ${pathname}`);
  return r.json();
}

function connectWs(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => reject(new Error('ws connect timeout')), 10000);
    ws.addEventListener('open', () => { clearTimeout(timer); resolve(ws); }, { once: true });
    ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('ws connect error')); }, { once: true });
  });
}

function makeSender(ws) {
  let id = 0;
  const pending = new Map();
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const { res, rej } = pending.get(m.id);
      pending.delete(m.id);
      m.error ? rej(new Error(m.error.message)) : res(m.result);
    }
  });
  return (method, params = {}) => new Promise((res, rej) => {
    const i = ++id;
    pending.set(i, { res, rej });
    ws.send(JSON.stringify({ id: i, method, params }));
    setTimeout(() => { if (pending.has(i)) { pending.delete(i); rej(new Error('CDP timeout: ' + method)); } }, 45000);
  });
}

async function evaluate(send, expression) {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error('eval: ' + JSON.stringify(r.exceptionDetails).slice(0, 300));
  return r.result ? r.result.value : undefined;
}

async function acquireWorker() {
  let tabs;
  try {
    tabs = await cdpJson('/json/list');
  } catch (e) {
    die(`CDP ${CDP_HTTP} unreachable (${e.message}). Is the automation browser running with the platform session logged in? NOT relaunching it.`);
  }
  let w = tabs.find((t) => t.type === 'page' && WORKER_MARKER.test(t.url));
  if (!w) {
    w = await cdpJson(`/json/new?${encodeURIComponent(WORKER_BASE)}`, 'PUT');
    log(`[note] created worker tab ${w.id} (parked on robots.txt, reused across runs)`);
  } else {
    log(`[note] reusing worker tab ${w.id}`);
  }
  const ws = await connectWs(w.webSocketDebuggerUrl);
  const send = makeSender(ws);
  await send('Runtime.enable', {});
  return { ws, send, worker: w };
}

// ---------- in-page fetch (cookie auth, same-origin context) ----------

async function inPageFetch(send, url, maxBytes = 900000) {
  const js = `(async () => {
    try {
      const r = await fetch(${JSON.stringify(url)}, { credentials: 'include' });
      const t = await r.text();
      return JSON.stringify({ status: r.status, body: t.slice(0, ${maxBytes}) });
    } catch (e) { return JSON.stringify({ error: String(e).slice(0, 200) }); }
  })()`;
  const raw = await evaluate(send, js);
  const out = JSON.parse(raw);
  if (out.error) throw new Error('in-page fetch failed: ' + out.error);
  return out; // { status, body }
}

// ---------- following list ----------

async function fetchFollowing(send, handle) {
  const users = [];
  const seenIds = new Set();
  const seenCursors = new Set();
  let cursor = '-1';
  for (let page = 0; page < 40; page++) {
    const url = `https://api.x.com/1.1/friends/list.json?screen_name=${encodeURIComponent(handle)}&skip_status=true&count=200&cursor=${cursor}`;
    const r = await inPageFetch(send, url);
    if (r.status === 401 || r.status === 403 || r.status === 400) {
      throw new Error(`friends/list HTTP ${r.status} (${r.body.slice(0, 120)}). The platform session in the automation browser may have expired — log in manually there (never automated).`);
    }
    if (r.status !== 200) throw new Error(`friends/list HTTP ${r.status}: ${r.body.slice(0, 150)}`);
    let j;
    try { j = JSON.parse(r.body); } catch (e) { throw new Error('friends/list: non-JSON body on page ' + page); }
    let added = 0;
    for (const x of j.users || []) {
      if (!x || !x.id_str || !x.screen_name || seenIds.has(x.id_str)) continue;
      seenIds.add(x.id_str);
      users.push({
        id: x.id_str, sn: x.screen_name, name: x.name || '',
        followers: x.followers_count, following: x.friends_count, tweets: x.statuses_count,
        created_at: x.created_at || '', protected: !!x.protected, verified: !!x.verified,
      });
      added++;
    }
    log(`[scan] following page ${page + 1}: +${added} (total ${users.length})`);
    // next_cursor_str is a STRING: cursors are 19-digit ints, beyond Number precision.
    const m = r.body.match(/"next_cursor_str"\s*:\s*"(\d+)"/) || r.body.match(/"next_cursor"\s*:\s*"?(\d+)"?/);
    const next = m ? m[1] : null;
    if (!next || next === '0') break;
    if (seenCursors.has(next)) { log('[scan] repeated cursor, stopping'); break; }
    seenCursors.add(next);
    cursor = next;
    await sleep(800);
  }
  return users;
}

// ---------- profile classification ----------

const CLASSIFY_JS = `(() => {
  try {
    const txt = document.body ? document.body.innerText : '';
    const main = document.querySelector('main');
    const scope = (main && main.innerText && main.innerText.length > 20) ? main.innerText : txt;
    const btn = document.querySelector('button[aria-label^="Unfollow @"], button[aria-label^="Follow @"]');
    const aria = btn ? (btn.getAttribute('aria-label') || '') : '';
    return JSON.stringify({
      href: location.href,
      aria: aria,
      followsYouScoped: /Follows you/i.test(scope),
      followsYouBody: /Follows you/i.test(txt),
      suspended: !btn && /suspended/i.test(txt),
      deleted: !btn && /account doesn't exist|accounts may have been deactivated/i.test(txt),
      hasMain: !!main,
      scopeLen: scope.length,
      txtLen: txt.length,
    });
  } catch (e) { return JSON.stringify({ error: String(e).slice(0, 150) }); }
})()`;

// Did the profile header actually render? Used when the follow-button's
// aria-label is missing (~3% of X profiles). Evidence: <main> exists with
// substantive header text AND we are still on the expected profile URL.
function renderedOk(d, expectedSn) {
  if (!d || d.error || !d.hasMain) return false;
  if (!(d.scopeLen >= 150)) return false;
  try {
    const u = new URL(d.href);
    if (u.hostname !== 'x.com' && u.hostname !== 'twitter.com') return false;
    const p = decodeURIComponent(u.pathname).replace(/\/+$/, '');
    if (p.toLowerCase() !== '/' + String(expectedSn || '').toLowerCase()) return false;
  } catch (e) { return false; }
  return true;
}

function classify(d, expectedSn) {
  if (!d || d.error) return 'unknown';
  if (d.deleted) return 'deleted';
  if (d.suspended) return 'suspended';
  const aria = d.aria || '';
  if (/^Follow @/i.test(aria)) return 'already_unfollowed';
  if (/^(Unfollow|Requested) @/i.test(aria)) {
    if (d.followsYouScoped) return 'follows_back';
    if (d.followsYouBody) return 'ambiguous'; // body says yes, header scope says no
    return 'non_follower';
  }
  // Fallback when the button's aria-label didn't render: the "Follows you"
  // chip only appears on profiles of people who follow the viewer, and we
  // scope it to <main> (the profile column), so it cannot come from sidebar
  // suggestions. Chip present -> follows back. No chip inside a fully
  // rendered header -> not mutual (a body-only "Follows you" would be
  // sidebar pollution, so it does NOT count as follows_back here).
  if (d.followsYouScoped) return 'follows_back';
  if (renderedOk(d, expectedSn)) return 'non_follower';
  return 'unknown';
}

// ---------- locale handling (the detector requires English UI) ----------
// On a localized UI (e.g. zh) the "Follows you" chip and the follow-button
// aria-labels are localized too — every signal would fail and EVERY followed
// account would classify as non_follower. So: save the original lang cookie,
// switch to en, VERIFY on a real profile, scan, then restore. Crash-safe via
// a backup file: a previous run that died mid-switch gets repaired at start.

const LANG_BACKUP = path.join(DATA, 'lang-backup.json');

function langGetJs() {
  return `(() => { const c = document.cookie.split(';').map((s) => s.trim()).find((s) => s.startsWith('lang=')); return c ? decodeURIComponent(c.slice(5)) : null; })()`;
}

function langSetJs(value) {
  if (!(value === null || /^[A-Za-z-]{2,10}$/.test(value))) {
    throw new Error('refusing to set the lang cookie to an unexpected value');
  }
  const del = `document.cookie = 'lang=; path=/; max-age=0'; document.cookie = 'lang=; path=/; domain=.x.com; max-age=0';`;
  if (value === null) return del + ` 'deleted';`;
  // Delete variants first (a stale wildcard-domain cookie can shadow the new one), then set host-only.
  return del + `document.cookie = 'lang=${value}; path=/; max-age=31536000'; ` + langGetJs() + ';';
}

const LABEL_CHECK_JS = `(() => {
  try {
    const txt = document.body ? document.body.innerText : '';
    return JSON.stringify({
      en: /Followers/.test(txt) && /Following/.test(txt),
      zh: /关注者|正在关注/.test(txt),
      txtLen: txt.length,
    });
  } catch (e) { return JSON.stringify({ en: false, zh: false, txtLen: 0 }); }
})()`;

async function restoreLocaleFromBackup(send) {
  if (!fs.existsSync(LANG_BACKUP)) return;
  let b;
  try { b = JSON.parse(fs.readFileSync(LANG_BACKUP, 'utf8')); } catch (e) { return; }
  if (!b.switched || b.restored) return;
  try {
    await evaluate(send, langSetJs(b.originalLang));
    b.restored = true;
    fs.writeFileSync(LANG_BACKUP, JSON.stringify(b));
    log(`[locale] restored original language setting (${b.originalLang || 'unset'})`);
  } catch (e) {
    log('[locale] RESTORE FAILED: ' + e.message + ' — restore the x.com lang cookie manually');
  }
}

async function ensureEnglishUi(send, handle) {
  const original = await evaluate(send, langGetJs());
  fs.mkdirSync(DATA, { recursive: true });
  fs.writeFileSync(LANG_BACKUP, JSON.stringify({ originalLang: original, switched: true, restored: false, at: new Date().toISOString() }));
  const actual = await evaluate(send, langSetJs('en'));
  if (actual !== 'en') throw new Error('setting lang=en on x.com did not take effect (readback: ' + actual + ')');
  // Verify on the audited handle's own profile — guaranteed to render, stats labels always present.
  await send('Page.navigate', { url: `https://x.com/${encodeURIComponent(handle)}` });
  for (let i = 0; i < 12; i++) {
    await sleep(500);
    let d;
    try { d = JSON.parse(await evaluate(send, LABEL_CHECK_JS)); } catch (e) { continue; }
    if (d.en && !d.zh) {
      log(`[locale] UI verified English (original setting saved: ${original || 'unset'})`);
      return;
    }
    if (d.zh) throw new Error('X UI is still Chinese after setting lang=en — the cookie switch did not take effect. Refusing to scan: a localized UI would make every account look like a non-follower.');
  }
  throw new Error('could not verify English UI (no Followers/Following labels on the profile header after ~6s). Refusing to scan.');
}

function loadKeep() {
  const keeps = new Set();
  if (fs.existsSync(KEEP_FILE)) {
    for (const line of fs.readFileSync(KEEP_FILE, 'utf8').split('\n')) {
      const t = line.trim();
      if (t && !t.startsWith('#')) keeps.add(t.replace(/^@/, '').toLowerCase());
    }
  }
  return keeps;
}

const MONTHS = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
function ageDays(ca) {
  // v1.1 format: "Tue Mar 15 14:22:01 +0000 2020"
  const m = String(ca || '').match(/^\w{3}\s+(\w{3})\s+(\d{1,2})\s+[\d:]+\s+[+-]\d{4}\s+(\d{4})$/);
  if (!m) return null;
  const mo = MONTHS[m[1]];
  if (mo === undefined) return null;
  const dt = new Date(Date.UTC(Number(m[3]), mo, Number(m[2])));
  if (isNaN(dt.getTime())) return null;
  return Math.floor((Date.now() - dt.getTime()) / 86400000);
}

async function classifyAll(send, handle, users, opts) {
  const progressPath = path.join(DATA, 'progress.json');
  const done = {};
  if (!opts.fresh && fs.existsSync(progressPath)) {
    try {
      const p = JSON.parse(fs.readFileSync(progressPath, 'utf8'));
      if (p && p.handle === handle && p.done) {
        Object.assign(done, p.done);
        log(`[scan] resuming: ${Object.keys(done).length} profiles already classified`);
      }
    } catch (e) { log('[scan] progress file unreadable, starting fresh'); }
  }
  const saveProgress = () => {
    fs.mkdirSync(DATA, { recursive: true });
    fs.writeFileSync(progressPath, JSON.stringify({ handle, updated_at: new Date().toISOString(), done }, null, 1));
  };

  const results = {}; // id -> { status, info }
  for (const u of users) {
    if (done[u.id] && done[u.id].info) {
      // Re-classify from STORED RAW signals, so improved classifier logic
      // applies to already-visited profiles without re-visiting them.
      results[u.id] = { status: classify(done[u.id].info, u.sn), info: done[u.id].info };
    }
  }
  const pending = users.filter((u) => !results[u.id]);
  if (opts.maxVisits) pending.length = Math.min(pending.length, opts.maxVisits);
  log(`[scan] classifying ${pending.length} profiles (~${Math.round(pending.length * 2.8 / 60)} min), ${Object.keys(done).length} from checkpoint`);

  let n = 0;
  let currentSend = send;
  for (const u of pending) {
    let info = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await currentSend('Page.navigate', { url: `https://x.com/${encodeURIComponent(u.sn)}` });
        for (let i = 0; i < PAGE_POLL_MAX; i++) {
          await sleep(PAGE_POLL_MS);
          const raw = await evaluate(currentSend, CLASSIFY_JS).catch(() => null);
          if (!raw) continue;
          let d;
          try { d = JSON.parse(raw); } catch (e) { continue; }
          if (d.error) continue;
          if (d.aria || d.suspended || d.deleted || d.followsYouScoped || d.followsYouBody) { info = d; break; }
          if (i === PAGE_POLL_MAX - 1) info = d; // no signal after ~9s -> unknown
        }
        if (info) break;
      } catch (e) {
        if (attempt === 0) {
          log('[scan] CDP hiccup (' + e.message.slice(0, 80) + '), re-acquiring worker...');
          saveProgress();
          try {
            const again = await acquireWorker();
            currentSend = again.send;
            await sleep(1500);
            continue;
          } catch (e2) {
            saveProgress();
            die(`worker tab lost mid-scan and re-acquire failed: ${e2.message}. Progress saved — re-run to resume.`);
          }
        }
        throw e;
      }
    }
    results[u.id] = { status: classify(info, u.sn), info: info || { error: 'no data' } };
    done[u.id] = { info: info || { error: 'no data' } };
    n++;
    if (n % 25 === 0 || n === pending.length) {
      saveProgress();
      log(`[scan] ${n}/${pending.length} visited`);
    }
    await sleep(VISIT_DELAY_MS);
  }
  saveProgress();
  return results;
}

// ---------- report ----------

function renderReport(payload) {
  const c = payload.counts;
  const L = [];
  L.push(`# Follow Audit — @${payload.user}`);
  L.push('');
  L.push(`- scanned: ${payload.scanned_at} · method: browser (CDP, $0 API cost)`);
  L.push(`- following ${c.following}${payload.partial ? ` · PARTIAL SCAN: visited ${c.visited}/${c.following}` : ''}`);
  L.push(`- follows you back: ${c.follows_back} · does NOT follow back: ${c.non_followers} · ambiguous: ${c.ambiguous} · unknown: ${c.unknown} · suspended: ${c.suspended} · deactivated: ${c.deleted} · already unfollowed: ${c.already_unfollowed}`);
  L.push(`- kept via keep-list: ${c.kept} · **unfollow candidates: ${c.candidates}**`);
  L.push('');
  L.push('⚠ = 0 followers and account younger than 180 days (likely spam/bot). P = protected, V = verified.');
  L.push('This tool does NOT unfollow anyone — open a profile to decide manually.');
  L.push('');
  const rows = payload.candidates_detail;
  L.push(`## Unfollow candidates (${rows.length})`);
  L.push('');
  L.push('| # | @handle | name | followers | following | tweets | age(d) | flags | profile |');
  L.push('|---|---------|------|-----------|-----------|--------|--------|-------|---------|');
  rows.forEach((r, i) => {
    const flags = [];
    if (r.followers === 0 && r.age !== null && r.age < 180) flags.push('⚠');
    if (r.protected) flags.push('P');
    if (r.verified) flags.push('V');
    const name = String(r.name || '').replace(/\|/g, '\\|').slice(0, 28);
    L.push(`| ${i + 1} | @${r.sn}${flags.length ? ' ' + flags.join('') : ''} | ${name} | ${r.followers} | ${r.following} | ${r.tweets} | ${r.age === null ? '?' : r.age} | ${flags.join(' ') || '—'} | https://x.com/${r.sn} |`);
  });
  if (payload.ambiguous_detail.length) {
    L.push('');
    L.push(`## Ambiguous / needs manual check (${payload.ambiguous_detail.length})`);
    for (const r of payload.ambiguous_detail) L.push(`- @${r.sn} — https://x.com/${r.sn}`);
  }
  if (payload.unknown_detail.length) {
    L.push('');
    L.push(`## Unknown (header didn't render — re-run scan or check manually) (${payload.unknown_detail.length})`);
    for (const r of payload.unknown_detail) L.push(`- @${r.sn} — https://x.com/${r.sn}`);
  }
  if (payload.gone_detail.length) {
    L.push('');
    L.push(`## Suspended / deactivated (${payload.gone_detail.length})`);
    for (const r of payload.gone_detail) L.push(`- @${r.sn} (${r.status})`);
  }
  return L.join('\n') + '\n';
}

// ---------- commands ----------

async function cmdScan(args) {
  const handle = (args.handle || DEFAULT_HANDLE || '').replace(/^@/, '');
  if (!handle) die('no handle. Usage: node follow-audit.js scan <handle> (or set AUDIT_HANDLE)');
  const opts = { fresh: !!args.fresh, maxVisits: args.maxVisits || 0 };
  fs.mkdirSync(DATA, { recursive: true });

  const { ws, send } = await acquireWorker();
  let users = [];
  let results = {};
  try {
    // ensure the worker sits on a clean same-origin doc for API calls
    const href = await evaluate(send, 'location.href');
    if (href !== WORKER_BASE) {
      await send('Page.navigate', { url: WORKER_BASE });
      await sleep(1500);
    }

    // crash recovery: a previous run may have died after switching language
    await restoreLocaleFromBackup(send);

    log(`[scan] fetching following list of @${handle} ...`);
    users = await fetchFollowing(send, handle);
    if (!users.length) die('following list is empty — wrong handle or session issue?');
    log(`[scan] following total: ${users.length}`);

    // Detector requires English UI — save original language, switch, verify.
    await ensureEnglishUi(send, handle);

    results = await classifyAll(send, handle, users, opts);

    // merge + build payload
    const keeps = loadKeep();
    const statusCounts = { follows_back: 0, non_follower: 0, ambiguous: 0, unknown: 0, suspended: 0, deleted: 0, already_unfollowed: 0 };
    const candidates = [], ambiguous = [], unknown = [], gone = [], alreadyGone = [];
    let visited = 0;
    for (const u of users) {
      const r = results[u.id];
      if (!r) continue; // not visited (partial)
      visited++;
      statusCounts[r.status] = (statusCounts[r.status] || 0) + 1;
      const age = ageDays(u.created_at);
      const row = { id: u.id, sn: u.sn, name: u.name, followers: u.followers, following: u.following, tweets: u.tweets, age, protected: u.protected, verified: u.verified };
      if (r.status === 'non_follower') {
        if (keeps.has(u.sn.toLowerCase())) continue; // kept -> not a candidate
        candidates.push(row);
      } else if (r.status === 'ambiguous') ambiguous.push(row);
      else if (r.status === 'unknown') unknown.push(row);
      else if (r.status === 'suspended' || r.status === 'deleted') gone.push({ ...row, status: r.status });
      else if (r.status === 'already_unfollowed') alreadyGone.push(row);
    }
    // Default: followers_count DESCENDING (operator preference; flip for ascending).
    candidates.sort((a, b) => (b.followers || 0) - (a.followers || 0) || a.sn.toLowerCase().localeCompare(b.sn.toLowerCase()));

    const partial = visited < users.length;
    const payload = {
      scanned_at: new Date().toISOString().replace('T', ' ').slice(0, 16) + ' (local)',
      user: handle,
      partial,
      counts: {
        following: users.length, visited,
        follows_back: statusCounts.follows_back, non_followers: statusCounts.non_follower,
        ambiguous: statusCounts.ambiguous, unknown: statusCounts.unknown,
        suspended: statusCounts.suspended, deleted: statusCounts.deleted,
        already_unfollowed: statusCounts.already_unfollowed,
        kept: statusCounts.non_follower - candidates.length,
        candidates: candidates.length,
      },
      candidates_detail: candidates,
      ambiguous_detail: ambiguous,
      unknown_detail: unknown,
      gone_detail: gone,
      already_unfollowed_detail: alreadyGone,
      following_full: users.map((u) => {
        const r = results[u.id];
        return { id: u.id, sn: u.sn, status: r ? r.status : 'not_visited', followers: u.followers };
      }),
    };

    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
    const md = renderReport(payload);
    fs.writeFileSync(path.join(DATA, `scan-${stamp}.json`), JSON.stringify(payload, null, 1));
    fs.writeFileSync(path.join(DATA, `scan-${stamp}.md`), md);
    fs.writeFileSync(path.join(DATA, 'latest.json'), JSON.stringify(payload, null, 1));
    fs.writeFileSync(path.join(DATA, 'latest.md'), md);
    fs.writeFileSync(path.join(DATA, 'latest-handles.txt'), candidates.map((r) => '@' + r.sn).join('\n') + (candidates.length ? '\n' : ''));
    log(`[scan] report: ${path.join(DATA, 'latest.md')}`);
    console.log(md);
  } finally {
    try { await restoreLocaleFromBackup(send); } catch (e) { /* logged inside */ }
    try { await send('Page.navigate', { url: WORKER_BASE }); } catch (e) { /* park best-effort */ }
    try { ws.close(); } catch (e) { /* noop */ }
  }
}

function cmdReport() {
  const p = path.join(DATA, 'latest.md');
  if (!fs.existsSync(p)) die('no scan yet. Run: node follow-audit.js scan <handle>');
  console.log(fs.readFileSync(p, 'utf8'));
}

// ---------- main ----------

function parseArgs(argv) {
  const args = { cmd: argv[0] || 'help', handle: null, fresh: false, maxVisits: 0 };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--fresh') args.fresh = true;
    else if (a === '--max-visits') args.maxVisits = Number(argv[++i]) || 0;
    else if (!a.startsWith('--') && !args.handle) args.handle = a;
  }
  return args;
}

(async () => {
  const args = parseArgs(process.argv.slice(2));
  if (args.cmd === 'scan') await cmdScan(args);
  else if (args.cmd === 'report') cmdReport();
  else {
    console.log(`follow-audit — who do you follow that doesn't follow you back? (browser route, $0, REPORT ONLY)

Usage:
  node follow-audit.js scan <handle> [--fresh] [--max-visits N]
  node follow-audit.js report

Env: AUDIT_DIR, CDP_HTTP, AUDIT_HANDLE.
Never unfollows anyone — list + report only.`);
    process.exit(args.cmd === 'help' ? 0 : 2);
  }
})().catch((e) => die(e.message || String(e)));
