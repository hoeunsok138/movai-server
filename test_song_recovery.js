// Song-recovery verification (2026-12-06) — mocked, no network, no keys.
// Part 1: extracts the real functions from server.js into a vm and runs
// them against stubbed fetch / Cloudinary / kv_docs / history.
// Part 2: boots the real server with dummy Supabase env and hits the new
// endpoint + the client-report allowlist over HTTP.
// Run: node test_song_recovery.js   (exit 0 = all pass)
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { spawn } = require('child_process');

const SRC = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
let pass = 0, fail = 0;
function ok(cond, label, extra) {
  if (cond) { pass++; console.log('  PASS ' + label); }
  else { fail++; console.log('  FAIL ' + label + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : '')); }
}
function eq(a, b, label) { ok(a === b, label + ' (got ' + JSON.stringify(a) + ', want ' + JSON.stringify(b) + ')'); }

// ---- extract a top-level function (brace matching, string/comment aware) ----
function extractFn(src, name) {
  const re = new RegExp('(?:^|\\n)[ \\t]*(?:async\\s+)?function\\s+' + name + '\\s*\\(');
  const m = re.exec(src);
  if (!m) throw new Error('function not found: ' + name);
  let i = src.indexOf('{', m.index);
  if (i < 0) throw new Error('no body: ' + name);
  const start = m.index + (src[m.index] === '\n' ? 1 : 0);
  let depth = 0, j = i, quote = null, esc = false, lineComment = false, blockComment = false;
  for (; j < src.length; j++) {
    const c = src[j], n = src[j + 1];
    if (lineComment) { if (c === '\n') lineComment = false; continue; }
    if (blockComment) { if (c === '*' && n === '/') { blockComment = false; j++; } continue; }
    if (quote) {
      if (esc) { esc = false; continue; }
      if (c === '\\') { esc = true; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '/' && n === '/') { lineComment = true; continue; }
    if (c === '/' && n === '*') { blockComment = true; continue; }
    if (c === "'" || c === '"' || c === '`') { quote = c; continue; }
    if (c === '{') depth++;
    if (c === '}') { depth--; if (depth === 0) { j++; break; } }
  }
  return src.slice(start, j);
}

const FN_NAMES = ['sunoStreamKey', 'sunoStreamSongsFromData', 'sunoStreamLyricsFromData',
  'sunoFailReasonFromData', 'sunoStreamMerge', 'sunoStreamPersist', 'sunoStreamLoad',
  'sunoStreamToSongs', 'sunoMissingSongs', 'sunoStatusIsFailed', 'sunoErrText',
  'sunoStreamSave', 'appendRepairLog', 'sunoRecoveryEnsureHistory', 'sunoSongRecoveryCheck'];
const parts = ['const SUNO_EXPECTED_SONGS = 2;'];
for (const n of FN_NAMES) parts.push(extractFn(SRC, n));

// ---- mocks ----
const mocks = {
  kv: {},
  history: {},
  cloudinaryCalls: [],
  cloudinaryFailUrls: new Set(),
  // taskId -> record-info sunoData (full clips) or null = only 1 clip
  recordClips: {},
};
const ctx = {
  console, Map, Set, Promise, JSON, Math, Date,
  setTimeout, clearTimeout, AbortSignal,
  sunoStreamState: new Map(),
  sunoRecInfoCache: new Map(),
  _sunoRecoveryRunning: new Set(),
  __mocks: mocks,
  loadKvDoc: async (name, dflt) => {
    const v = mocks.kv[name];
    return v === undefined ? JSON.parse(JSON.stringify(dflt)) : JSON.parse(JSON.stringify(v));
  },
  saveKvDoc: async (name, data) => { mocks.kv[name] = JSON.parse(JSON.stringify(data)); },
  loadHistory: async () => JSON.parse(JSON.stringify(mocks.history)),
  saveHistory: async (h) => { mocks.history = JSON.parse(JSON.stringify(h)); },
  cloudinaryStoreSong: async (url, title) => {
    mocks.cloudinaryCalls.push({ url, title });
    if (mocks.cloudinaryFailUrls.has(url)) return null;
    // Like the real deterministic public_id, the permanent URL derives
    // from the SOURCE url — two clips must not collide (same title!).
    return { publicId: 'det-' + encodeURIComponent(url), mp3Url: 'https://cloud.test/perm-' + encodeURIComponent(url) + '.mp3', accountId: 'a1' };
  },
  withProviderKeyRotation: async (provider, fn) => fn('FAKEKEY', 'https://gateway.test'),
  adminProviderKeyList: async () => [{ key: 'FAKEKEY', endpoint: 'https://gateway.test' }],
  rotErr: (m, s) => { const e = new Error(m); e.httpStatus = s; return e; },
  fetch: async (url) => {
    const taskId = decodeURIComponent(String(url).split('taskId=')[1] || '');
    const clips = mocks.recordClips[taskId];
    const data = clips ? { status: 'SUCCESS', taskId, response: { sunoData: clips } }
      : { status: 'SUCCESS', taskId, response: { sunoData: [clipAFull(taskId)] } };
    return { status: 200, json: async () => ({ code: 200, data }) };
  },
};
function clipAFull(taskId) {
  return { id: 'clip-a', title: 'Test Song', audio_url: 'https://prov.test/a-' + taskId + '.mp3', stream_audio_url: 'https://prov.test/a-' + taskId + '-stream.mp3', duration: 180 };
}
function clipBFull(taskId) {
  return { id: 'clip-b', title: 'Test Song', audio_url: 'https://prov.test/b-' + taskId + '.mp3', stream_audio_url: 'https://prov.test/b-' + taskId + '-stream.mp3', duration: 175 };
}
vm.createContext(ctx);
vm.runInContext(parts.join('\n'), ctx);
const V = ctx; // extracted functions live on the context

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeoutMs, label) {
  const t0 = Date.now();
  for (;;) {
    if (fn()) return true;
    if (Date.now() - t0 > timeoutMs) { ok(false, label + ' (timed out)'); return false; }
    await sleep(50);
  }
}
function repairLog() { return Array.isArray(mocks.kv['repair-log']) ? mocks.kv['repair-log'] : []; }
function logOf(type, taskId) { return repairLog().filter((e) => e.type === type && (!taskId || e.taskId === taskId)); }

async function part1() {
  console.log('Part 1 — mocked recovery flow (extracted real code)');
  const email = 'test@example.com';

  // --- Scenario A: 1-of-2 terminal task, auto-recovers from record-info ---
  console.log(' Scenario A: FIRST_SUCCESS(2 clips) -> SUCCESS(1 clip) -> auto recovery');
  mocks.recordClips['task-a'] = [clipAFull('task-a'), clipBFull('task-a')];
  V.sunoStreamMerge('task-a', { taskId: 'task-a', response: { sunoData: [
    { id: 'clip-a', title: 'Test Song', stream_audio_url: 'https://prov.test/a-task-a-stream.mp3', duration: 180 },
    { id: 'clip-b', title: 'Test Song', stream_audio_url: 'https://prov.test/b-task-a-stream.mp3', duration: 175 },
  ] } }, 'FIRST_SUCCESS');
  V.sunoStreamMerge('task-a', { taskId: 'task-a', response: { sunoData: [clipAFull('task-a')] } }, 'SUCCESS');
  let stA = V.sunoStreamState.get('task-a');
  eq(stA.songs.length, 2, 'A: both clips in state after SUCCESS(1 clip)');
  await V.sunoStreamSave('task-a');
  stA = V.sunoStreamState.get('task-a');
  eq(stA.status, 'ready', 'A: task becomes ready');
  eq(stA.songs.filter((s) => s.status === 'ready').length, 1, 'A: only 1 song ready after save');
  await waitFor(() => logOf('song-recovered', 'task-a').length >= 1, 5000, 'A: auto recovery logs song-recovered');
  stA = V.sunoStreamState.get('task-a');
  eq(stA.songs.filter((s) => s.status === 'ready').length, 2, 'A: 2 songs ready after auto recovery');
  const missA = logOf('song-missing', 'task-a');
  eq(missA.length, 1, 'A: exactly one song-missing log');
  // Clip B arrived at FIRST_SUCCESS as a preview (stream URL only) and
  // its final audio URL never came — that IS the true reason.
  ok(missA[0] && missA[0].reason === 'provider never sent the final audio URL for this clip (only a preview); provider gave no reason', 'A: song-missing has the TRUE reason (no invented cause)', missA[0] && missA[0].reason);
  const recA = logOf('song-recovered', 'task-a');
  ok(recA[0] && recA[0].title === 'Test Song', 'A: song-recovered names the title', recA[0] && recA[0].title);
  ok(mocks.cloudinaryCalls.some((c) => c.url.indexOf('b-task-a.mp3') >= 0), 'A: Cloudinary save re-ran for the missing clip');
  // on-demand check with email: complete now, ensures history
  const chkA = await V.sunoSongRecoveryCheck('task-a', email, 20000);
  eq(chkA.recovered, false, 'A: on-demand check on complete task reports recovered=false');
  eq(chkA.reason, 'ok', 'A: on-demand check reason ok');
  eq(chkA.songs.length, 2, 'A: on-demand check returns 2 songs');
  ok(Array.isArray(mocks.history[email]) && mocks.history[email].length === 2, 'A: both songs added to history_items', mocks.history[email] && mocks.history[email].length);

  // --- Scenario B: record-info also has only 1 clip -> unrecoverable ---
  console.log(' Scenario B: SUCCESS(1 clip), provider record also 1 clip');
  mocks.recordClips['task-b'] = null; // fetch mock returns only clip A
  V.sunoStreamMerge('task-b', { taskId: 'task-b', response: { sunoData: [clipAFull('task-b')] } }, 'SUCCESS');
  await V.sunoStreamSave('task-b');
  await waitFor(() => logOf('song-unrecoverable', 'task-b').length >= 1, 5000, 'B: auto recovery logs song-unrecoverable');
  eq(logOf('song-missing', 'task-b').length, 1, 'B: exactly one song-missing log');
  eq(logOf('song-unrecoverable', 'task-b').length, 1, 'B: exactly one song-unrecoverable log');
  const chkB = await V.sunoSongRecoveryCheck('task-b', email, 20000);
  eq(chkB.recovered, false, 'B: on-demand check recovered=false');
  ok(chkB.reason.indexOf('only 1 of 2 clips') >= 0, 'B: reason states the provider record has only 1 of 2 clips', chkB.reason);
  ok(Array.isArray(chkB.missing) && chkB.missing.length === 1 && chkB.missing[0].reason.indexOf('only 1 of 2 clips') >= 0, 'B: missing[] carries the true reason', chkB.missing);
  eq(logOf('song-unrecoverable', 'task-b').length, 1, 'B: no duplicate unrecoverable log on retry');
  eq(chkB.songs.length, 1, 'B: songs[] still has the 1 ready song');

  // --- Scenario C (L4): SUCCESS lists clip B with id+title but NO urls ---
  console.log(' Scenario C: URL-less clip in SUCCESS data is kept in state (L4)');
  mocks.recordClips['task-c'] = [clipAFull('task-c'), clipBFull('task-c')];
  V.sunoStreamMerge('task-c', { taskId: 'task-c', response: { sunoData: [
    clipAFull('task-c'),
    { id: 'clip-b', title: 'Test Song', duration: 175 },
  ] } }, 'SUCCESS');
  const stC0 = V.sunoStreamState.get('task-c');
  eq(stC0.songs.length, 2, 'C: URL-less clip kept in state (was dropped before fix)');
  // Pre-save, clip A is legitimately still 'saving' (its save is
  // pending) — the assertion is that clip B is present with the true
  // no-URL reason, not that it is the ONLY entry yet.
  const missC = V.sunoMissingSongs(stC0);
  ok(missC.some((e) => e.audioId === 'clip-b' && e.reason === 'provider gave no audio URL for this clip'), 'C: missing entry names clip-b with true reason', missC);
  await V.sunoStreamSave('task-c');
  await waitFor(() => logOf('song-recovered', 'task-c').length >= 1, 5000, 'C: URL-less clip recovered from record-info');
  eq(V.sunoStreamState.get('task-c').songs.filter((s) => s.status === 'ready').length, 2, 'C: 2 ready after recovery');

  // --- Scenario D (L2): same title, no audioIds, different stream URLs ---
  console.log(' Scenario D: two same-title clips without audioIds stay separate (L2)');
  V.sunoStreamMerge('task-d', { taskId: 'task-d', response: { sunoData: [
    { title: 'Same Title', stream_audio_url: 'https://prov.test/d1-stream.mp3', duration: 180 },
    { title: 'Same Title', stream_audio_url: 'https://prov.test/d2-stream.mp3', duration: 175 },
  ] } }, 'FIRST_SUCCESS');
  eq(V.sunoStreamState.get('task-d').songs.length, 2, 'D: 2 songs, not collapsed into 1');

  // --- Scenario E (L1): Cloudinary failure is recorded, then retried ---
  console.log(' Scenario E: failed permanent save recorded (L1), retried on demand');
  mocks.recordClips['task-e'] = [clipAFull('task-e'), clipBFull('task-e')];
  mocks.cloudinaryFailUrls.add('https://prov.test/a-task-e.mp3');
  V.sunoStreamMerge('task-e', { taskId: 'task-e', response: { sunoData: [clipAFull('task-e'), clipBFull('task-e')] } }, 'SUCCESS');
  await V.sunoStreamSave('task-e');
  const stE = V.sunoStreamState.get('task-e');
  const songEA = stE.songs.find((s) => s.audioId === 'clip-a');
  eq(songEA.status, 'ready', 'E: failed-save song stays playable (ready)');
  eq(songEA.saveFailed, true, 'E: saveFailed recorded (was silently marked ready)');
  ok(typeof songEA.saveError === 'string' && songEA.saveError.length > 0, 'E: saveError recorded', songEA.saveError);
  const outE = V.sunoStreamToSongs(stE, true);
  ok(outE.find((s) => s.audioId === 'clip-a').saveFailed === true, 'E: saveFailed exposed in status response');
  mocks.cloudinaryFailUrls.delete('https://prov.test/a-task-e.mp3');
  const chkE = await V.sunoSongRecoveryCheck('task-e', email, 20000);
  eq(chkE.reason, 'ok', 'E: on-demand check ok after retry');
  const stE2 = V.sunoStreamState.get('task-e');
  const songEA2 = stE2.songs.find((s) => s.audioId === 'clip-a');
  eq(songEA2.saveFailed, false, 'E: saveFailed cleared after successful retry');
  ok(!!songEA2.permanentMp3Url, 'E: permanent URL present after retry', songEA2.permanentMp3Url);

  // --- Scenario F: sunoMissingSongs unit cases ---
  console.log(' Scenario F: sunoMissingSongs reasons');
  eq(V.sunoMissingSongs({ songs: [
    { audioId: 'a', title: 'T', status: 'ready', audioUrl: 'u', permanentMp3Url: 'p' },
    { audioId: 'b', title: 'T', status: 'ready', audioUrl: 'u2', permanentMp3Url: 'p2' },
  ] }).length, 0, 'F: 2 ready -> no missing');
  const fFail = V.sunoMissingSongs({ failReason: 'GENERATE_AUDIO_FAILED: content blocked', songs: [
    { audioId: 'a', title: 'T', status: 'failed', audioUrl: '', streamAudioUrl: '', permanentMp3Url: '' },
    { audioId: 'b', title: 'T', status: 'ready', audioUrl: 'u2', permanentMp3Url: 'p2' },
  ] });
  ok(fFail.length === 1 && fFail[0].reason.indexOf('content blocked') >= 0, 'F: failed clip reports provider reason', fFail[0] && fFail[0].reason);
  const fAbsent = V.sunoMissingSongs({ songs: [
    { audioId: 'a', title: 'My Song', status: 'ready', audioUrl: 'u', permanentMp3Url: 'p' },
  ] });
  ok(fAbsent.length === 1 && fAbsent[0].reason.indexOf('only 1 of 2 clips arrived') >= 0, 'F: absent clip filler reason', fAbsent[0] && fAbsent[0].reason);

  // --- Scenario G: no credit code reachable from the recovery path ---
  console.log(' Scenario G: recovery path touches no credits');
  const recSrc = ['sunoStreamSave', 'appendRepairLog', 'sunoRecoveryEnsureHistory', 'sunoSongRecoveryCheck']
    .map((n) => extractFn(SRC, n)).join('\n');
  for (const bad of ['deductForGeneration(', 'refundForGeneration(', 'coverPendingRefund(', '.songCredits', 'songCredits -', 'songCredits +']) {
    ok(recSrc.indexOf(bad) < 0, 'G: no ' + bad + ' in recovery path');
  }
  const newVisible = (SRC.match(/song-missing|song-recovered|song-unrecoverable/g) || []).length;
  ok(newVisible > 0, 'G: new event types present in server.js');
}

// ---- Part 2: live HTTP smoke test against the real server ----
async function part2() {
  console.log('Part 2 — live HTTP smoke test (real server, dummy Supabase)');
  const PORT = 3457;
  const child = spawn('node', ['server.js'], {
    cwd: __dirname,
    env: Object.assign({}, process.env, {
      PORT: String(PORT),
      SUPABASE_URL: 'https://dummy.supabase.co',
      SUPABASE_SERVICE_ROLE_KEY: 'dummy-key-for-test',
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const base = 'http://127.0.0.1:' + PORT;
  try {
    let up = false;
    for (let i = 0; i < 50; i++) {
      await sleep(200);
      try { const r = await fetch(base + '/api/health'); if (r.status === 200) { up = true; break; } } catch (e) {}
    }
    ok(up, 'live: server boots with dummy Supabase env', out.slice(0, 300));
    if (!up) return;
    const post = async (p, body) => {
      const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      return { status: r.status, json: await r.json().catch(() => null) };
    };
    // Build a 1-of-2 task through the public callback (no keys needed).
    // Shape mirrors the real gateway: taskId + status live inside data.
    const cb1 = await post('/api/suno/callback', { data: { taskId: 'live-1', status: 'FIRST_SUCCESS', response: { sunoData: [
      { id: 'clip-a', title: 'Live Song', stream_audio_url: 'https://prov.test/live-a-stream.mp3', duration: 180 },
      { id: 'clip-b', title: 'Live Song', stream_audio_url: 'https://prov.test/live-b-stream.mp3', duration: 175 },
    ] } } });
    eq(cb1.status, 200, 'live: FIRST_SUCCESS callback accepted');
    const cb2 = await post('/api/suno/callback', { data: { taskId: 'live-1', status: 'SUCCESS', response: { sunoData: [
      { id: 'clip-a', title: 'Live Song', audio_url: 'https://prov.test/live-a.mp3', stream_audio_url: 'https://prov.test/live-a-stream.mp3', duration: 180 },
    ] } } });
    eq(cb2.status, 200, 'live: SUCCESS callback accepted');
    await sleep(1500);
    // Recovery-check endpoint: no provider keys in this env, so the
    // record re-fetch cannot run — the shape + true reason is the check.
    const chk = await post('/api/public/song-recovery-check', { taskId: 'live-1', email: 'test@example.com' });
    eq(chk.status, 200, 'live: recovery-check HTTP 200');
    eq(chk.json && chk.json.ok, true, 'live: recovery-check ok=true');
    eq(chk.json && chk.json.recovered, false, 'live: recovered=false (no keys in test env)');
    ok(chk.json && typeof chk.json.reason === 'string' && chk.json.reason.indexOf('no provider key') >= 0, 'live: reason names the true blocker', chk.json && chk.json.reason);
    // songs[] lists every PLAYABLE url (clip B's stream preview counts),
    // while missing[] flags that clip B has no final audio file.
    ok(Array.isArray(chk.json && chk.json.songs) && chk.json.songs.length === 2, 'live: songs[] has both playable entries', chk.json && chk.json.songs);
    ok(chk.json.songs[0] && chk.json.songs[0].saveFailed === true, 'live: clip A saveFailed recorded (no Cloudinary accounts in test env)', chk.json.songs[0]);
    ok(Array.isArray(chk.json && chk.json.missing) && chk.json.missing.length === 1 && chk.json.missing[0].audioId === 'clip-b' && chk.json.missing[0].reason.indexOf('final audio URL') >= 0, 'live: missing[] names clip-b with the true reason', chk.json && chk.json.missing);
    // Per-task throttle: immediate repeat returns the cached result.
    const chk2 = await post('/api/public/song-recovery-check', { taskId: 'live-1', email: 'test@example.com' });
    eq(chk2.json && chk2.json.throttled, true, 'live: repeat within 30s is throttled');
    // Validation + unknown task.
    const bad = await post('/api/public/song-recovery-check', { email: 'test@example.com' });
    eq(bad.status, 400, 'live: missing taskId -> 400');
    const unk = await post('/api/public/song-recovery-check', { taskId: 'no-such-task', email: 'test@example.com' });
    eq(unk.json && unk.json.ok, true, 'live: unknown task ok=true');
    eq(unk.json && unk.json.reason, 'task not found', 'live: unknown task reason');
    // Client-report allowlist now accepts the new types.
    const rep = await post('/api/public/client-report', { type: 'song-missing', page: 'test', message: 'test report', email: 'test@example.com' });
    eq(rep.status, 200, 'live: client-report song-missing accepted');
    eq(rep.json && rep.json.ok, true, 'live: client-report ok=true');
    const repBad = await post('/api/public/client-report', { type: 'nope', page: 'test', message: 'x' });
    eq(repBad.status, 400, 'live: unknown report type still rejected');
  } finally {
    child.kill('SIGTERM');
    await sleep(300);
  }
}

(async () => {
  try { await part1(); } catch (e) { fail++; console.log('  FAIL part1 threw: ' + (e && e.stack || e)); }
  try { await part2(); } catch (e) { fail++; console.log('  FAIL part2 threw: ' + (e && e.stack || e)); }
  console.log('\nRESULT: ' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})();
