import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { toPcm16Wav } from '../src/kokoro-worker.mjs';
import { clipUrl, attachAudio, backfillAudio, pruneAudio, ttsProvider, ttsEnabled, stopKokoro, kokoroState } from '../src/tts.js';
import { testConfig } from './helpers.js';

const story = () => ({ id: 's1', lines: [['lotti', 'Hello there.'], ['bram', 'Good evening.']] });

test('provider choice: kokoro when asked, openai when keyed, otherwise browser voices', () => {
  assert.equal(ttsProvider(testConfig({ ttsProvider: 'kokoro' })), 'kokoro');
  assert.equal(ttsProvider(testConfig({ ttsProvider: 'kokoro', openaiKey: 'k' })), 'kokoro');
  assert.equal(ttsProvider(testConfig({ ttsProvider: '', openaiKey: 'k' })), 'openai');
  assert.equal(ttsProvider(testConfig({ ttsProvider: 'off', openaiKey: 'k' })), 'none');
  assert.equal(ttsEnabled(testConfig({ ttsProvider: '', openaiKey: '' })), false);
});

test('kokoro clips are saved as .wav, one voice per anchor, and reused next time', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tts-'));
  const cfg = testConfig({ dataDir, ttsProvider: 'kokoro', kokoroVoiceLotti: 'af_heart', kokoroVoiceBram: 'am_michael' });
  const calls = [];
  const deps = { log: () => {}, kokoroSynth: async (text, voice) => { calls.push([text, voice]); return Buffer.from('RIFFfake'); } };
  const a = await attachAudio(story(), cfg, deps);
  assert.deepEqual(calls, [['Hello there.', 'af_heart'], ['Good evening.', 'am_michael']]);
  for (const l of a.lines) assert.match(l[2], /^\/audio\/[a-f0-9]{40}\.wav$/);
  assert.equal((await fs.readFile(path.join(dataDir, 'audio', path.basename(a.lines[0][2])))).toString(), 'RIFFfake');
  await attachAudio(story(), cfg, deps);
  assert.equal(calls.length, 2); // cached, not made again
});

test('if Kokoro fails, the story goes out without audio so the page uses browser voices', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tts-'));
  const cfg = testConfig({ dataDir, ttsProvider: 'kokoro' });
  const logs = [];
  const out = await attachAudio(story(), cfg, { log: (...a) => logs.push(a.join(' ')), retryDelayMs: 1, kokoroSynth: async () => { throw new Error('model missing'); } });
  assert.deepEqual(out.lines, [['lotti', 'Hello there.'], ['bram', 'Good evening.']]);
  assert.match(logs.join(), /model missing/);
});

test('a flaky clip is retried before the story loses its audio', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tts-'));
  let n = 0;
  const deps = { log: () => {}, retryDelayMs: 1, kokoroSynth: async () => { if (++n < 3) throw new Error('busy'); return Buffer.from('RIFFok'); } };
  const out = await attachAudio({ id: 's', lines: [['lotti', 'One.']] }, testConfig({ dataDir, ttsProvider: 'kokoro' }), deps);
  assert.match(out.lines[0][2], /\.wav$/);
  assert.equal(n, 3);
});

test('pruning removes old .wav clips nobody uses and keeps current ones', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tts-'));
  const dir = path.join(dataDir, 'audio'); await fs.mkdir(dir);
  const keep = 'a'.repeat(40) + '.wav', drop = 'b'.repeat(40) + '.wav';
  await fs.writeFile(path.join(dir, keep), 'x'); await fs.writeFile(path.join(dir, drop), 'x');
  const removed = await pruneAudio(testConfig({ dataDir }), [{ lines: [['lotti', 't', '/audio/' + keep]] }], Date.now() + 10 * 3.6e6);
  assert.equal(removed, 1);
  assert.deepEqual(await fs.readdir(dir), [keep]);
});

test('the voice runs in its own process and comes back as a .wav clip', async () => {
  process.env.KOKORO_FAKE = '1';
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tts-'));
  try {
    const out = await attachAudio(story(), testConfig({ dataDir, ttsProvider: 'kokoro' }), { log: () => {} });
    assert.equal(out.lines.length, 2);
    for (const l of out.lines) assert.match(l[2], /\.wav$/);
    const wav = await fs.readFile(path.join(dataDir, 'audio', path.basename(out.lines[1][2])));
    assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
    assert.equal(wav.readUInt16LE(20), 1); // plain 16-bit PCM, not float
    assert.equal(wav.readUInt16LE(34), 16);
    assert.equal(kokoroState.ready, true);
  } finally { stopKokoro(); delete process.env.KOKORO_FAKE; }
});

test('older stories without voices get them filled in, and a failure leaves them alone', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tts-'));
  const cfg = testConfig({ dataDir, ttsProvider: 'kokoro' });
  let saves = 0;
  const store = { state: { stories: [
    { id: 'old', lines: [['lotti', 'Old news.'], ['bram', 'Still news.']] },
    { id: 'done', lines: [['lotti', 'x', clipUrl(cfg, 'lotti', 'x')]] },
  ] }, save: async () => { saves++; } };
  const deps = { log: () => {}, retryDelayMs: 1, kokoroSynth: async () => Buffer.from('RIFFx') };
  assert.equal(await backfillAudio(cfg, deps, store), 1);
  assert.ok(store.state.stories[0].lines.every((l) => /\.wav$/.test(l[2])));
  assert.equal(saves, 1);
  const bad = { state: { stories: [{ id: 'o', lines: [['lotti', 'Nope.']] }] }, save: async () => {} };
  assert.equal(await backfillAudio(cfg, { ...deps, kokoroSynth: async () => { throw new Error('x'); } }, bad), 0);
  assert.equal(bad.state.stories[0].lines[0][2], undefined);
});

test('toPcm16Wav writes a valid 16-bit mono WAV', () => {
  const w = toPcm16Wav(new Float32Array([0, 1, -1, 0.5]), 24000);
  assert.equal(w.toString('ascii', 0, 4), 'RIFF');
  assert.equal(w.toString('ascii', 8, 12), 'WAVE');
  assert.equal(w.readUInt16LE(20), 1);
  assert.equal(w.readUInt16LE(22), 1);
  assert.equal(w.readUInt32LE(24), 24000);
  assert.equal(w.readUInt32LE(40), 8);
  assert.equal(w.length, 44 + 8);
  assert.equal(w.readInt16LE(46), 32767);
  assert.equal(w.readInt16LE(48), -32768);
});

test('clips made in the older float format are re-voiced', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tts-'));
  const cfg = testConfig({ dataDir, ttsProvider: 'kokoro' });
  const store = { state: { stories: [{ id: 'o', lines: [['lotti', 'Hi.', '/audio/' + 'd'.repeat(40) + '.wav']] }] }, save: async () => {} };
  const deps = { log: () => {}, retryDelayMs: 1, kokoroSynth: async () => Buffer.from('RIFFx') };
  assert.equal(await backfillAudio(cfg, deps, store), 1);
  assert.equal(store.state.stories[0].lines[0][2], clipUrl(cfg, 'lotti', 'Hi.'));
  // and if the new clip cannot be made, the old one stays
  const keep = { state: { stories: [{ id: 'o', lines: [['lotti', 'Yo.', '/audio/' + 'e'.repeat(40) + '.wav']] }] }, save: async () => {} };
  await backfillAudio(cfg, { ...deps, kokoroSynth: async () => { throw new Error('x'); } }, keep);
  assert.equal(keep.state.stories[0].lines[0][2], '/audio/' + 'e'.repeat(40) + '.wav');
});
