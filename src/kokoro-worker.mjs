// Runs the Kokoro model in its own low-priority process, so a busy CPU or a memory spike here can never stall the website.
// Talks to src/tts.js over the process's IPC channel: { id, text, voice } in, { id, wav (base64) } or { id, error } out.
let tts = null;
let loading = null;

async function load() {
  if (tts) return tts;
  if (!loading) {
    loading = (async () => {
      if (process.env.KOKORO_FAKE === '1') return { generate: async () => ({ toWav: () => Buffer.from('RIFFfake') }) };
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
    process.send({ id: msg.id, wav: Buffer.from(audio.toWav()).toString('base64') });
  } catch (e) {
    process.send({ id: msg.id, error: e && e.message ? e.message : String(e) });
  }
});
process.on('disconnect', () => process.exit(0));
