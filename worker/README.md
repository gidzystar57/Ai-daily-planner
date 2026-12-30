# Daily Planner Gemini Proxy Worker

Cloudflare Worker (`daily-planner-proxy`) deployed at:

`https://daily-planner-proxy.gidzystar57.workers.dev`

## What it does

- Accepts `POST` requests (and `OPTIONS` preflight) exclusively from `https://gidzystar57.github.io` (non-matching `Origin` headers receive `403`).
- Forwards validated JSON payloads to `https://generativelanguage.googleapis.com/v1/interactions` using the `x-goog-api-key` header backed by the Worker secret `env.GEMINI_API_KEY`.
- Uses `model: "gemini-helium"` as the primary model with `store: false`, and automatically falls back to `gemini-4-hydrogen` and `gemini-3.5-flash-lite` on transient upstream `429`/`5xx`/timeout errors (returning the serving model in `X-AI-Model`).
- Streams successful JSON responses back with strict CORS headers and `Cache-Control: no-store`.
- Returns structured, redacted JSON errors when `GEMINI_API_KEY` is missing or upstream fails.

## Configure the secret

Set `GEMINI_API_KEY` directly in Cloudflare (never commit it to git):

1. Open Cloudflare Dashboard → **Workers & Pages** → **daily-planner-proxy** → **Settings** → **Variables and Secrets**.
2. Add a **Secret** named `GEMINI_API_KEY` with your Gemini API key.

Or via Wrangler CLI:

```bash
npx wrangler secret put GEMINI_API_KEY --name daily-planner-proxy
```
