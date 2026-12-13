import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sha1 } from './util.js';

export const ttsProvider = (cfg) => (cfg.ttsProvider === 'kokoro' ? 'kokoro' : cfg.openaiKey && cfg.ttsProvider !== 'off' ? 'openai' : 'none');
export const ttsEnabled = (cfg) => ttsProvider(cfg) !== 'none';

/** The URL a line's clip will have for the current voice settings. Kokoro keys are versioned ('kokoro16' = 16-bit WAV). */
export function clipUrl(cfg, who, text) {
  const kokoro = ttsProvider(cfg) === 'kokoro';
  const voice = kokoro ? (who === 'lotti' ? cfg.kokoroVoiceLotti : cfg.kokoroVoiceBram) : who === 'lotti' ? cfg.voiceLotti : cfg.voiceBram;
  return `/audio/${sha1(`${kokoro ? 'kokoro16' : cfg.ttsModel}|${voice}|${who}|${text}`)}.${kokoro ? 'wav' : 'mp3'}`;
}

const exists = (f) => fs.access(f).then(() => true, () => false);

// ---- OpenAI voices (paid) ----
async function synth(text, who, cfg, deps) {
  const voice = who === 'lotti' ? cfg.voiceLotti : cfg.voiceBram;
  const body = { model: cfg.ttsModel, voice, input: text, response_format: 'mp3' };
  if (cfg.ttsModel.startsWith('gpt-4o')) {
    body.instructions =
      who === 'lotti'
        ? 'Speak as a bright, quick, friendly news anchor with lively energy.'
        : 'Speak as a calm, deadpan news anchor with a low, steady delivery.';
  }
  const res = await deps.fetchImpl('https://api.openai.com/v1/audio/speech', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.openaiKey}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`TTS request failed with ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

// ---- Kokoro: free, open-source, runs on this server (CPU). The model downloads once into DATA_DIR/models. ----
// It runs in a separate, low-priority process so a busy CPU or a memory spike cannot stall the website or the news fetching.
export const kokoroState = { ready: false, error: '' };
const WORKER = fileURLToPath(new URL('./kokoro-worker.mjs', import.meta.url));
let child = null;
let nextId = 1;
const pending = new Map();
let kokoroQueue = Promise.resolve();

function failAll(message) {
  for (const p of pending.values()) { clearTimeout(p.timer); p.reject(new Error(message)); }
  pending.clear();
}
function getChild(cfg) {
  if (child && child.connected) return child;
  const c = fork(WORKER, [], {
    execArgv: [],
    env: { ...process.env, KOKORO_CACHE_DIR: path.join(cfg.dataDir, 'models'), KOKORO_DTYPE: cfg.kokoroDtype },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  try { os.setPriority(c.pid, 19); } catch { /* not allowed here: fine */ }
  c.on('message', (m) => {
    if (m && m.ready) { kokoroState.ready = true; kokoroState.error = ''; return; }
    const p = m && pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    clearTimeout(p.timer);
    if (m.error) { kokoroState.error = m.error; p.reject(new Error(m.error)); } else p.resolve(Buffer.from(m.wav, 'base64'));
  });
  c.on('exit', (code, signal) => {
    if (child === c) child = null;
    kokoroState.ready = false;
    const why = `voice process stopped (${signal || 'code ' + code})`;
    if (pending.size) kokoroState.error = why;
    failAll(why);
  });
  c.on('error', (e) => { kokoroState.error = e.message; failAll(e.message); });
  child = c;
  return c;
}
function kokoroRequest(text, voice, cfg) {
  return new Promise((resolve, reject) => {
    let c;
    try { c = getChild(cfg); } catch (e) { kokoroState.error = e.message; return reject(e); }
    const id = nextId++;
    // The first clip waits for the model download, so it gets longer.
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('voice clip timed out')); }, kokoroState.ready ? 120_000 : 900_000);
    pending.set(id, { resolve, reject, timer });
    c.send({ id, text, voice }, (err) => { if (err) { pending.delete(id); clearTimeout(timer); reject(err); } });
  });
}
function synthKokoro(text, who, cfg, deps) {
  const voice = who === 'lotti' ? cfg.kokoroVoiceLotti : cfg.kokoroVoiceBram;
  if (deps.kokoroSynth) return deps.kokoroSynth(text, voice);
  // One clip at a time: the model is CPU bound.
  const job = kokoroQueue.then(() => kokoroRequest(text, voice, cfg), () => kokoroRequest(text, voice, cfg));
  kokoroQueue = job.catch(() => {});
  return job;
}
export function stopKokoro() { if (child) { try { child.kill(); } catch { /* gone */ } child = null; } failAll('stopped'); }

/**
 * Give every line an audio clip. All or nothing per story: if any line fails,
 * the story goes out without audio and the page falls back to the browser's voices.
 */
export async function attachAudio(story, cfg, deps) {
  if (!ttsEnabled(cfg)) return story;
  const dir = path.join(cfg.dataDir, 'audio');
  const kokoro = ttsProvider(cfg) === 'kokoro';
  const ext = kokoro ? 'wav' : 'mp3';
  try {
    await fs.mkdir(dir, { recursive: true });
    const lines = [];
    for (const [who, text] of story.lines) {
      const voice = kokoro ? (who === 'lotti' ? cfg.kokoroVoiceLotti : cfg.kokoroVoiceBram) : who === 'lotti' ? cfg.voiceLotti : cfg.voiceBram;
      const key = sha1(`${kokoro ? 'kokoro16' : cfg.ttsModel}|${voice}|${who}|${text}`);
      const file = path.join(dir, key + '.' + ext);
      if (!(await exists(file))) {
        let buf;
        if (kokoro) {
          // The voice process can be restarted or busy: try each line a few times before giving up on the whole story.
          for (let attempt = 1; ; attempt++) {
            try { buf = await synthKokoro(text, who, cfg, deps); break; } catch (e) {
              if (attempt >= 3) throw e;
              deps.log?.('voice clip failed, retrying:', e.message);
              await new Promise((r) => setTimeout(r, deps.retryDelayMs ?? 2000));
            }
          }
        } else buf = await synth(text, who, cfg, deps);
        const tmp = file + '.tmp';
        await fs.writeFile(tmp, buf);
        await fs.rename(tmp, file);
      }
      lines.push([who, text, `/audio/${key}.${ext}`]);
    }
    story.lines = lines;
  } catch (e) {
    deps.log?.('tts failed for', story.id, '-', e.message);
    story.lines = story.lines.map(([who, text]) => [who, text]);
  }
  return story;
}

/** Remove clips that no current story points at (and are not brand new). */
export async function pruneAudio(cfg, segments, now = Date.now()) {
  const dir = path.join(cfg.dataDir, 'audio');
  let files;
  try {
    files = await fs.readdir(dir);
  } catch {
    return 0;
  }
  const keep = new Set();
  for (const s of segments) for (const l of s.lines || []) if (l[2]) keep.add(path.basename(l[2]));
  let removed = 0;
  for (const f of files) {
    if (keep.has(f) || !/^[a-f0-9]{40}\.(mp3|wav)(\.tmp)?$/.test(f)) continue;
    try {
      const st = await fs.stat(path.join(dir, f));
      if (now - st.mtimeMs > 2 * 3.6e6) {
        await fs.unlink(path.join(dir, f));
        removed++;
      }
    } catch {
      /* already gone */
    }
  }
  return removed;
}

let backfilling = false;
/** Give stories that were built before voices were on (or whose voicing failed) their clips. Newest first, one at a time. */
export async function backfillAudio(cfg, deps, store) {
  if (!ttsEnabled(cfg) || backfilling) return 0;
  backfilling = true;
  let done = 0;
  try {
    for (const story of store.state.stories) {
      // Voice stories with no clips, or clips made with other voice settings or an older format.
      const stale = (st) => st.lines.some(([who, text, url]) => url !== clipUrl(cfg, who, text));
      if (!stale(story)) continue;
      const out = await attachAudio({ ...story, lines: story.lines.map(([w, t]) => [w, t]) }, cfg, deps);
      // Keep the old clips if the new ones could not be made.
      if (out && out.lines && out.lines.every((l) => l[2])) story.lines = out.lines;
      if (!stale(story)) {
        done++;
        await store.save();
      }
    }
  } finally {
    backfilling = false;
  }
  if (done) deps.log?.(`voiced ${done} older ${done === 1 ? 'story' : 'stories'}`);
  return done;
}
