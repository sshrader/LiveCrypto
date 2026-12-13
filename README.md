# Purr & Bark: live crypto news desk

Two animated anchors (Mochi Purr the cat, Biscuit Bark the dog) read stories that a small Node server builds on a timer:

1. Every `REFRESH_MINUTES` the server reads RSS feeds (nine crypto outlets plus four Google News searches for Solana, Pump.fun and meme coins) and DexScreener's Solana data.
2. It drops stale items and duplicates, groups the same story from several outlets, and ranks what is left.
3. A language model writes one short segment per new item. Free models work (see below); Claude gives the best results.
4. Code checks each segment before it can air (see Safeguards). Failures are discarded.
5. Optionally, OpenAI TTS makes one audio clip per line; otherwise the page uses browser voices.
6. The page polls `/api/stories` every 30 s and airs unseen segments first.

No npm dependencies. Node 20+.

## Deploy on Railway

1. Push this folder to a GitHub repo.
2. Railway: **New Project → Deploy from GitHub repo**. It detects Node and uses `railway.json` (start `node src/server.js`, health check `/api/health`).
3. **Variables**: add `LLM_API_KEY` (free, see "Free writer" below) or `ANTHROPIC_API_KEY`. Optional: `OPENAI_API_KEY` (AI voices), `ADMIN_TOKEN` (enables `POST /api/refresh`). Do not set `PORT`; Railway sets it.
4. **Volume**: add one, mount path `/data`, and set `DATA_DIR=/data`. This keeps stories, the seen-list and audio across deploys. Without it everything rebuilds after each deploy.
5. **Settings → Networking → Generate Domain**, open it. The stream view is the default; add `?mode=full` for the page with controls, then press *Go live*.
6. Check `https://<your-domain>/api/status`. It shows each feed's health, the last cycle (picked/built/rejected), and the last error. The first cycle runs about 3 s after boot.

Run `npm run check-sources` (locally or in Railway's shell) to test every feed, DexScreener, and which writer/voice is configured.

## Free writer (no cost)

The writer can be any OpenAI-compatible chat endpoint. Set `LLM_API_KEY` and the server uses it instead of Anthropic.

**OpenRouter (default).** Make a free account at openrouter.ai, create a key, set `LLM_API_KEY`. `LLM_MODEL` takes one model or a comma-separated list; if the first is gone (free models rotate, a 404 means it was moved or removed) the next is used. The defaults are Nemotron 3 Ultra, Ling 3.2 Flash and Inkling 2 Small. Pick others ending in `:free` from openrouter.ai/collections/free-models. Free models are rate-limited (and the free pool changes), so the server sends one request per story with `LLM_DELAY_MS` (4000) between them.

**Google AI Studio (Gemini free tier).** Get a key at aistudio.google.com, then set:
`LLM_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai`, `LLM_MODEL=<a current Gemini Flash model>`, `LLM_API_KEY=<key>`.

**Local (Ollama or LM Studio).** `LLM_BASE_URL=http://localhost:11434/v1`, `LLM_MODEL=<your model>`. Only works if the server runs on your own computer, not on Railway.

Free models are less reliable at following the format and sticking to the source. The checker rejects bad output, and an item gets two tries before it is dropped, so expect fewer stories than with Claude. If a model gives mostly rejects, check `/api/status` (shows the rejected count) and try another model. The Gemini and OpenRouter endpoints were not tested from the build sandbox; the request format was tested against a fake server.

## Settings (env vars)

See `.env.example`. The main ones:

| Variable | Default | Meaning |
|---|---|---|
| `LLM_API_KEY` / `LLM_BASE_URL` / `LLM_MODEL` | none / OpenRouter / three free models | Free or any OpenAI-compatible writer |
| `LLM_DELAY_MS` | 4000 | Pause between per-story requests |
| `ANTHROPIC_API_KEY` | none | Use Claude instead (paid) |
| `ANTHROPIC_MODEL` | `claude-sonnet-5-5` | `claude-haiku-5-5` is cheaper |
| `REFRESH_MINUTES` | 10 | Cycle interval |
| `MAX_NEW_PER_CYCLE` | 3 | New segments per cycle (doubled while fewer than 6 exist) |
| `MAX_STORIES` / `STORY_TTL_HOURS` | 12 / 24 | Rolling window |
| `MAX_ITEM_AGE_HOURS` | 36 | Ignore older articles |
| `FEEDS` | built-in list | `Name|url;Name|url` |
| `DEXSCREENER` | on | Set `0` to disable the movers segment |
| `MIN_LIQUIDITY_USD`, `MIN_VOLUME_1H_USD` | 50000 / 10000 | Filters out thin pools |
| `TTS_PROVIDER` | none | `kokoro` = free AI voices made on this server (see below). Without it, `OPENAI_API_KEY` (paid) or the browser's own voices |
| `KOKORO_VOICE_LOTTI`, `KOKORO_VOICE_BRAM`, `KOKORO_DTYPE` | `af_heart`, `am_michael`, `q8` | Kokoro voices (other options: `af_bella`, `af_nova`, `am_adam`, `am_eric`, `bm_george`...) and model size |
| `OPENAI_API_KEY`, `TTS_VOICE_LOTTI`, `TTS_VOICE_BRAM` | none, coral, onyx | OpenAI voices (paid) |
| `MOCK_LLM` | off | `1` writes template stories with no API call (for testing) |
| `ADMIN_TOKEN` | none | Enables `POST /api/refresh` with header `x-admin-token` |

## Coin launcher (`/admin`)

A private page for launching **one** coin on pump.fun (or Raydium LaunchLab) from your own wallet. It is the SpamPad launcher, moved into `launcher/`, locked down and capped at one coin.

- **Not public.** `/admin` shows a login. Without `ADMIN_TOKEN` set, `/admin` does not exist at all (404).
- **Your keys stay in your wallet.** The browser builds the launch and your wallet (Phantom, Solflare) signs it. The server never sees a private key. Before signing, a built-in check allows only your coin and no more SOL than your first buy.
- **One wallet only.** Launch sessions are accepted only for `ADMIN_WALLET`, and only after the signed-in admin proves it owns that wallet with a free signature.
- **Devnet by default.** Nothing touches real SOL until you set `CLUSTER=mainnet`. Do a full test launch on devnet first.

Variables (Railway):

| Variable | Meaning |
|---|---|
| `ADMIN_TOKEN` | Login password for `/admin` (use 32+ random characters) |
| `ADMIN_WALLET` | The one wallet address allowed to launch |
| `PLATFORM_WALLET` | Set to the same wallet. pump.fun launches are off without it, and your own wallet takes no fee split |
| `CLUSTER` | `devnet` (default) or `mainnet` |
| `RPC_URL` / `DEVNET_RPC_URL` | A private RPC (Helius, QuickNode, Alchemy free tiers work). The public one rate-limits launches |
| `PUBLIC_URL` | `https://memedesk.live`. Coin images and metadata are served from here |
| `LAUNCH_MAX_BATCH` | Coins per launch, 1 to 3. Default 1 |

Use: open `/admin`, sign in, Launch tab, fill in name, ticker, image, first buy, choose pump.fun, Review Launch, approve in your wallet. `/admin/tools` has the platform tools (creating a Raydium platform, listing a coin by hand).

If you change files in `launcher/src`, rebuild the browser bundle with `npm install && npm run build:launcher` and commit `launcher/dist/launch.js`. The server does not need the packages at runtime, only that file.

**This code launches real coins with real money.** It has tests, but the SpamPad README says it was never run against a live network. Test on devnet, then mainnet with a tiny first buy. Disclose on the stream that you launched the coin, and none of this is financial advice.

## Steering toward Solana meme coins

Stories matching `PRIORITY_TOPICS` (Solana, memecoin, Pump.fun, BONK, WIF, Raydium, Jupiter, and so on) get a ranking boost, so they air before general crypto news. Change the list with `PRIORITY_TOPICS=a,b,c`. Google News items carry a headline only (no article text), so the writer is told to report just what the headline says. Add or replace feeds with `FEEDS="Name|url;Name|url"`; any Google News search works as `https://news.google.com/rss/search?q=<query>+when:2d&hl=en-US&gl=US&ceid=US:en`. A feed that fails shows up in `/api/status` and doesn't stop the others.

## Safeguards

- Feed text and token names are treated as untrusted: cleaned, length-limited, wrapped as data in the prompt.
- Every number over 31 (other than years) in a segment must appear in the source text (K/M/B normalised, 2% tolerance), or the segment is rejected.
- Rejects advice/hype wording ("buy now", "moon"), URLs, @handles, control characters, bad lengths.
- Code, not the model, supplies links, dates, outlet names, and the market stat and facts.
- DexScreener "boosts" are paid promotion; the segment says so, and only pools above the liquidity and volume floors are used.
- Hash-named audio route, path-traversal-safe static serving, rate limit (120/min/IP), CSP on the page.

## Limits you should know

- **Not tested here against live feeds, the real Claude API, or OpenAI TTS.** The sandbox could only reach a local fake feed. 33 automated tests plus a browser run with a fake feed and `MOCK_LLM=1` pass. Feed URLs are from public docs and may need adjusting: use `npm run check-sources` and `/api/status` after the first deploy.
- RSS gives headlines and short summaries, so segments rest on that, not full articles.
- No X/Telegram KOL feeds (Ansem, Cupsey, etc.). RSS can't provide them. Adding them needs an X API plan or another source, as a new module next to `src/rss.js`.
- The number check is best-effort. Spelled-out numbers aren't checked, and it can't catch a claim that is wrong but uses source numbers. Keep the "not financial advice" framing.
- One instance only (state is a JSON file on the volume).

## Cost (rough)

At defaults a cycle sends ~3 items to Claude (a few thousand tokens), so roughly 400 to 600 calls a day on Sonnet; Haiku is several times cheaper. TTS adds one clip per line (~5 per segment). Lower `REFRESH_MINUTES` cost scales linearly.

## Develop

```
npm run dev     # MOCK_LLM=1, no keys needed
npm test
```

## Free AI voices (Kokoro)

Set `TTS_PROVIDER=kokoro` on Railway and keep the Volume at `/data`. The server downloads the open-source Kokoro model (about 100 MB, once, into `/data/models`) and makes one clip per spoken line, saved in `/data/audio` and reused. It needs a few hundred MB of RAM and runs on the CPU, one clip at a time, so the first stories after a deploy appear a little later. If the model cannot load, `/api/status` shows `voiceError`, the stories still go out, and the page uses the browser's voices. The page needs "Studio voices (AI)" selected, which is the default when clips exist.

## Backup writer (free Gemini)

If the main writer (for example OpenRouter's free models) hits its daily limit, set a second one and the server will use it for whatever the main writer could not do:

| Variable | Default | What it is |
|---|---|---|
| `LLM2_API_KEY` | none | A free key from Google AI Studio (aistudio.google.com/apikey). Setting it turns the backup on. |
| `LLM2_BASE_URL` | `https://generativelanguage.googleapis.com/v1beta/openai` | Gemini's OpenAI-compatible address |
| `LLM2_MODEL` | `gemini-3.8-flash,gemini-2.5-flash` | Comma separated; tried in order if one is unavailable |

`/api/status` shows `writer` with the backup named once it is on. To use Gemini as the only writer, set `LLM_API_KEY`, `LLM_BASE_URL` and `LLM_MODEL` to the same values instead.
