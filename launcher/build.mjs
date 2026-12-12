import { build } from 'esbuild';
await build({
  absWorkingDir: new URL('.', import.meta.url).pathname, entryPoints: ['src/launch.js'], bundle: true, outfile: 'dist/launch.js', format: 'iife', globalName: 'SpamPadLaunch',
  platform: 'browser', target: 'es2020', minify: true, inject: ['src/shim.js'],
  define: { global: 'globalThis', 'process.env.NODE_ENV': '"production"' }, logLevel: 'info',
});
