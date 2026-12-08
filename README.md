# mpg-proxy

A tiny, zero-dependency proxy server for the **Master Prompt Generator**
website (https://mubashirari1.github.io/master-prompt-generator/).

The public website calls Gemini directly when a visitor has saved their own
API key. When they haven't, it calls this proxy instead. The proxy holds the
site owner's Gemini API key **server-side** (in an environment variable), so
the public can use the AI features — Enhance, Image to Prompt, Prompt to
Image and Prompt to Video — without ever seeing or needing a key.

The key is never logged and never returned to clients. There are no admin
endpoints.

## Requirements

- Node.js 18 or newer (uses the built-in `http` module and global `fetch`).
- No npm dependencies — nothing to install.

## Environment variables

| Variable         | Required | Default | Purpose                                             |
| ---------------- | -------- | ------- | --------------------------------------------------- |
| `GEMINI_API_KEY` | Yes      | —       | The owner's Gemini API key from Google AI Studio.   |
| `PORT`           | No       | `8080`  | Port the server listens on (Render sets this).      |

If `GEMINI_API_KEY` is not set, the server still starts: `GET /health`
reports `keyConfigured: false` and every AI endpoint returns
`503 {"error":"Server key is not configured yet."}`.

## Run locally

```sh
cd mpg_proxy
GEMINI_API_KEY=your-key-here node server.js
# or
npm start
```

Then:

```sh
curl http://localhost:8080/health
# {"ok":true,"keyConfigured":true}

curl -X POST http://localhost:8080/api/enhance \
  -H 'Content-Type: application/json' \
  -H 'Origin: http://localhost:8080' \
  -d '{"prompt":"SUBJECT: a cat on a roof"}'
```

## Deploy on Render

1. Create a new **Web Service** from this folder/repo.
2. Runtime: **Node**. Build command: *(leave empty — no dependencies)*.
   Start command: `node server.js`.
3. In **Environment**, add `GEMINI_API_KEY` with the owner's key. (Render
   provides `PORT` automatically.)
4. Health check path: `/health`.
5. After deploy, note the service URL (e.g. `https://mpg-proxy.onrender.com`)
   and put it in the website's `MPG_PROXY` constant in
   `master_prompt_generator/index.html`, then republish the site.

Note: Render's free tier sleeps when idle, so the first request after a quiet
period can take ~a minute while the service wakes up. The website already
explains this to visitors.

## Endpoint contract

All request/response bodies are JSON. All errors are JSON:
`{"error": "<friendly message>"}`.

| Endpoint | Body / Query | Success response |
| --- | --- | --- |
| `GET /health` | — | `{"ok": true, "keyConfigured": <bool>}` |
| `POST /api/enhance` | `{"prompt": "..."}` | `{"text": "<enhanced prompt>"}` |
| `POST /api/image-to-prompt` | `{"image": "<base64, no data: prefix>", "mimeType": "image/jpeg", "style": "match\|cinematic\|product\|anime"}` | `{"prompt": "...", "negative": "..."}` |
| `POST /api/generate-image` | `{"prompt": "...", "aspectRatio": "1:1\|9:16\|16:9\|4:5\|3:4"}` | `{"image": "data:image/png;base64,..."}` |
| `POST /api/generate-video` | `{"prompt": "...", "aspectRatio": "9:16\|16:9"}` | `{"op": "<operation name>"}` |
| `GET /api/video-status?op=<name>` | — | `{"done": false}` or `{"done": true}` or `{"done": true, "error": "..."}` |
| `GET /api/video-file?op=<name>` | — | Streams the finished video as `video/mp4` (fetched from Google server-side, with the key) |

Video flow: `generate-video` starts a Veo long-running operation
(`veo-3.1-generate-preview`, falling back to `veo-3.0-generate-001`, then
`veo-2.0-generate-001` on 404) and returns its operation name. The client
polls `video-status` (each call polls Google once) until `done`, then plays
or downloads from `video-file` — so the browser never needs the key.
Operations are kept in memory for 30 minutes, then expire (unknown/expired
ops get `404`). Veo requires a **paid** key with Veo enabled.

### Limits & protections

- **CORS:** only `https://mubashirari1.github.io` and `http://localhost` /
  `http://127.0.0.1` (any port) receive CORS headers; other origins get none.
- **Rate limits** (per IP, per hour): enhance 30, image-to-prompt 20,
  generate-image 10, generate-video 3 → `429 {"error":"Too many requests — please try again later."}`
- **Body limit:** 8 MB → `413`.
- **Gemini errors** pass through with friendly messages: 400/403 →
  "API key is not valid or not enabled for this feature.", 429 → quota
  message, 5xx → server-error message.
- Text models: `gemini-2.5-flash`, falling back to `gemini-2.0-flash` on a
  model 404. Image model: `gemini-2.5-flash-image` (retries once without
  `imageConfig` if the config is rejected).
