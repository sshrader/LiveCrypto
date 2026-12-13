// Runs the Kokoro model in its own low-priority process, so a busy CPU or a memory spike here can never stall the website.
// Talks to src/tts.js over the process's IPC channel: { id, text, voice } in, { id, wav (base64) } or { id, error } out.
// 16-bit PCM WAV plays everywhere, including iPhones. (The library's own toWav() writes 32-bit float, which many phone browsers reject.)
export function toPcm16Wav(samples, rate) {
  const n = samples.length;
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVE', 8); buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    buf.writeInt16LE(Math.round(v < 0 ? v * 0x8000 : v * 0x7fff), 44 + i * 2);
  }
  return buf;
}

let tts = null;
let loading = null;

async function load() {
  if (tts) return tts;
  if (!loading) {
    loading = (async () => {
      if (process.env.KOKORO_FAKE === '1') return { generate: async () => ({ audio: new Float32Array([0, 0.5, -0.5, 1, -1]), sampling_rate: 24000 }) };
      const { KokoroTTS, env } = await import('kokoro-js');
      if (process.env.KOKORO_CACHE_DIR) { try { env.cacheDir = process.env.KOKORO_CACHE_DIR; } catch { /* default cache */ } }
      return KokoroTTS.from_pretrained('onnx-community/Kokoro-82M-v1.0-ONNX', { dtype: process.env.KOKORO_DTYPE || 'q8', device: 'cpu' });
    })().then((m) => { tts = m; process.send({ ready: true }); return m; }, (e) => { loading = null; throw e; });
  }
  return loading;
}

process.on('message', async (msg) => {
  if (!msg || typeof msg.id !== 'number') return;
  try {
    const model = await load();
    const audio = await model.generate(String(msg.text), { voice: String(msg.voice) });
    process.send({ id: msg.id, wav: toPcm16Wav(audio.audio, audio.sampling_rate).toString('base64') });
  } catch (e) {
    process.send({ id: msg.id, error: e && e.message ? e.message : String(e) });
  }
});
process.on('disconnect', () => process.exit(0));
