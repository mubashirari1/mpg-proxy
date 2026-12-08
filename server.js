"use strict";

/*
 * mpg-proxy — a tiny zero-dependency proxy for the Master Prompt Generator.
 *
 * It holds the site owner's Gemini API key server-side (env GEMINI_API_KEY)
 * so visitors of the public website can use the AI features (Enhance,
 * Image to Prompt, Prompt to Image, Prompt to Video) without their own key.
 * The key is never logged and never sent to clients.
 *
 * Raw Node.js http + global fetch. Node 18+ required.
 */

const http = require("http");
const { Readable } = require("stream");

const PORT = process.env.PORT || 8080;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
const API_BASE = "https://generativelanguage.googleapis.com/v1beta";
const BODY_LIMIT_BYTES = 8 * 1024 * 1024; // 8 MB JSON body limit
const OP_TTL_MS = 30 * 60 * 1000; // video operations are remembered for 30 min
const MAX_PROMPT_CHARS = 20000;

// ---------- CORS ----------
// Only the live site and local dev origins may call this proxy.
const STATIC_ALLOWED_ORIGINS = new Set(["https://mubashirari1.github.io"]);

function corsOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return null;
  if (STATIC_ALLOWED_ORIGINS.has(origin)) return origin;
  if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return origin;
  return null;
}

function applyCors(req, res) {
  const origin = corsOrigin(req);
  if (origin) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }
  return origin;
}

// ---------- responses / errors ----------

function sendJson(req, res, status, obj) {
  applyCors(req, res);
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function sendError(req, res, status, message) {
  sendJson(req, res, status, { error: message });
}

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

class GeminiError extends Error {
  constructor(status, raw) {
    super(geminiErrorMessage(status));
    this.status = status;
    this.raw = raw || "";
    this.isGemini = true;
  }
}

function geminiErrorMessage(status) {
  if (status === 400 || status === 403) {
    return "API key is not valid or not enabled for this feature.";
  }
  if (status === 429) {
    return "Gemini quota reached — please wait a minute and try again.";
  }
  if (status === 404) {
    return "The requested Gemini model was not found for this key.";
  }
  if (status >= 500) {
    return "Google's Gemini service returned a server error (" + status + "). Please try again in a moment.";
  }
  return "Gemini returned an error (" + status + "). Please try again.";
}

// ---------- rate limiting (per IP, fixed 1-hour window) ----------

const rateBuckets = new Map(); // "<route>:<ip>" -> { start, count }
const RATE_WINDOW_MS = 60 * 60 * 1000;

function clientIp(req) {
  const fwd = req.headers["x-forwarded-for"];
  if (typeof fwd === "string" && fwd.trim()) return fwd.split(",")[0].trim();
  return req.socket.remoteAddress || "unknown";
}

function rateLimited(route, ip, limit) {
  const key = route + ":" + ip;
  const now = Date.now();
  let bucket = rateBuckets.get(key);
  if (!bucket || now - bucket.start >= RATE_WINDOW_MS) {
    bucket = { start: now, count: 0 };
    rateBuckets.set(key, bucket);
  }
  bucket.count += 1;
  return bucket.count > limit;
}

// ---------- request body ----------

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    req.on("data", (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > BODY_LIMIT_BYTES) {
        settled = true;
        reject(httpError(413, "Request is too large (8 MB limit)."));
        req.resume(); // drain the rest so the socket can finish cleanly
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!settled) {
        settled = true;
        resolve(Buffer.concat(chunks).toString("utf8"));
      }
    });
    req.on("error", (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

async function readJson(req) {
  const raw = await readBody(req);
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch (e) {
    throw httpError(400, "Invalid JSON body.");
  }
}

// ---------- Gemini helpers ----------

async function geminiFetch(url, options) {
  const res = await fetch(url, options);
  const text = await res.text();
  if (!res.ok) throw new GeminiError(res.status, text);
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error("Google returned an unreadable response. Please try again.");
  }
}

function geminiHeaders() {
  return { "Content-Type": "application/json" };
}

// New-style AI Studio keys (starting "AQ.") can return an empty 404 on
// generateContent when the key is sent via the x-goog-api-key header, so the
// key always travels as the ?key= query parameter instead — never as a header.
function withKey(url) {
  return (
    url +
    (url.indexOf("?") > -1 ? "&" : "?") +
    "key=" +
    encodeURIComponent(GEMINI_API_KEY)
  );
}

const TEXT_MODELS = ["gemini-3.8-flash", "gemini-3.5-flash-lite", "gemini-2.5-flash"];

// Text generation with the same model fallback the website uses: try the
// current models in order, falling through on a model 404 / "not found" or
// a transient 500/503 (e.g. 3.8-flash under high demand).
async function geminiText(parts) {
  let lastErr = null;
  for (let i = 0; i < TEXT_MODELS.length; i++) {
    try {
      const data = await geminiFetch(
        withKey(API_BASE + "/models/" + TEXT_MODELS[i] + ":generateContent"),
        {
          method: "POST",
          headers: geminiHeaders(),
          body: JSON.stringify({ contents: [{ parts: parts }] }),
        }
      );
      const cand = data.candidates && data.candidates[0];
      const partsOut = cand && cand.content && cand.content.parts;
      let out = "";
      if (partsOut) {
        for (const p of partsOut) {
          if (p.text) out += p.text;
        }
      }
      if (!out.trim()) {
        throw new Error(
          "Gemini replied with an empty result (it may have been filtered). Try rephrasing and try again."
        );
      }
      return out.trim();
    } catch (err) {
      lastErr = err;
      const modelIssue =
        err.isGemini &&
        (err.status === 404 ||
          err.status === 503 ||
          err.status === 500 ||
          /not found/i.test(err.raw) ||
          /not supported/i.test(err.raw));
      if (!modelIssue) throw err;
    }
  }
  throw lastErr;
}

// ---------- shared instructions (kept in sync with the website) ----------

const ENHANCE_INSTRUCTION =
  "You are an expert prompt engineer. Rewrite the following prompt as a professional master prompt for AI generation. " +
  "Keep every detail and requirement from the original, keep the same labelled section structure " +
  "(SUBJECT / STYLE & MEDIUM / COMPOSITION / LIGHTING / COLOUR & MOOD / TECHNICAL DETAILS / NEGATIVE PROMPT), " +
  "sharpen the wording, add precise professional vocabulary where it genuinely improves results, and do not add unrelated content. " +
  "Return only the rewritten prompt, no explanations.\n\nPROMPT:\n";

const IMG_STYLE_INSTRUCTIONS = {
  match: "Describe the image faithfully so it can be recreated as closely as possible.",
  cinematic:
    "Reimagine the image as a cinematic film still: dramatic lighting, filmic colour grading, anamorphic feel.",
  product:
    "Reimagine the subject as a clean commercial product shot: studio lighting, plain premium background, advertising quality.",
  anime:
    "Reimagine the image as an anime illustration: cel shading, expressive linework, vibrant anime colour palette.",
};

const DEFAULT_NEGATIVE =
  "blurry, low quality, distorted, deformed, watermark, text, noisy, oversaturated";

function parsePromptNegative(text) {
  let prompt = text;
  let negative = "";
  const m = text.match(/NEGATIVE:\s*/i);
  if (m) {
    prompt = text.slice(0, m.index).replace(/^\s*PROMPT:\s*/i, "").trim();
    negative = text.slice(m.index + m[0].length).trim();
  } else {
    prompt = prompt.replace(/^\s*PROMPT:\s*/i, "").trim();
  }
  if (!negative) negative = DEFAULT_NEGATIVE;
  return { prompt: prompt, negative: negative };
}

// ---------- image generation ----------

const GEN_RATIOS = ["1:1", "9:16", "16:9", "4:5", "3:4"];
const IMAGE_MODELS = ["gemini-3.1-flash-lite-image", "gemini-2.5-flash-image"];

async function geminiImage(prompt, aspectRatio) {
  async function attempt(model, includeImageConfig) {
    const genCfg = { responseModalities: ["TEXT", "IMAGE"] };
    if (includeImageConfig) genCfg.imageConfig = { aspectRatio: aspectRatio };
    const data = await geminiFetch(
      withKey(API_BASE + "/models/" + model + ":generateContent"),
      {
        method: "POST",
        headers: geminiHeaders(),
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: genCfg,
        }),
      }
    );
    const cand = data.candidates && data.candidates[0];
    const parts = cand && cand.content && cand.content.parts;
    let imgData = null;
    let imgMime = "image/png";
    let textOut = "";
    if (parts) {
      for (const p of parts) {
        const inline = p.inlineData || p.inline_data;
        if (inline && inline.data) {
          imgData = inline.data;
          imgMime = inline.mimeType || inline.mime_type || imgMime;
        }
        if (p.text) textOut += p.text;
      }
    }
    if (!imgData) {
      throw httpError(
        502,
        textOut
          ? "Gemini replied without an image: " + textOut
          : "Gemini replied without an image (it may have been filtered). Try rephrasing the prompt and generate again."
      );
    }
    return "data:" + imgMime + ";base64," + imgData;
  }

  function isConfigError(err) {
    if (!err || !err.isGemini || err.status !== 400 || !err.raw) return false;
    const raw = err.raw.toLowerCase();
    return (
      raw.indexOf("imageconfig") > -1 ||
      raw.indexOf("image_config") > -1 ||
      raw.indexOf("generationconfig") > -1 ||
      raw.indexOf("generation_config") > -1 ||
      raw.indexOf("responsemodalities") > -1 ||
      raw.indexOf("response_modalities") > -1 ||
      raw.indexOf("modalit") > -1
    );
  }

  function isModelIssue(err) {
    return (
      !!err &&
      err.isGemini &&
      (err.status === 404 ||
        err.status === 429 ||
        err.status === 503 ||
        err.status === 500 ||
        /not found/i.test(err.raw || "") ||
        /not supported/i.test(err.raw || ""))
    );
  }

  // Try each image model in order; per model, a config error earns one retry
  // without imageConfig, and a model 404 / "not found", a per-model quota 429
  // or a transient 500/503 falls through to the next model.
  let lastErr = null;
  for (let i = 0; i < IMAGE_MODELS.length; i++) {
    try {
      return await attempt(IMAGE_MODELS[i], true);
    } catch (err) {
      if (isConfigError(err)) {
        try {
          return await attempt(IMAGE_MODELS[i], false);
        } catch (err2) {
          lastErr = err2;
          if (!isModelIssue(err2)) throw err2;
        }
      } else {
        lastErr = err;
        if (!isModelIssue(err)) throw err;
      }
    }
  }
  throw lastErr;
}

// ---------- video (Veo long-running operations) ----------

const VEO_MODELS = [
  "veo-3.1-generate-preview",
  "veo-3.0-generate-001",
  "veo-2.0-generate-001",
];
const VID_RATIOS = ["9:16", "16:9"];

// operation name -> { createdAt, done, videoUri, error }
const videoOps = new Map();

function getOp(name) {
  const op = videoOps.get(name);
  if (!op) return null;
  if (Date.now() - op.createdAt > OP_TTL_MS) {
    videoOps.delete(name);
    return null;
  }
  return op;
}

setInterval(() => {
  const now = Date.now();
  for (const [name, op] of videoOps) {
    if (now - op.createdAt > OP_TTL_MS) videoOps.delete(name);
  }
  for (const [key, bucket] of rateBuckets) {
    if (now - bucket.start >= RATE_WINDOW_MS) rateBuckets.delete(key);
  }
}, 5 * 60 * 1000).unref();

async function veoStart(prompt, aspectRatio) {
  let lastErr = null;
  for (let i = 0; i < VEO_MODELS.length; i++) {
    try {
      const data = await geminiFetch(
        withKey(API_BASE + "/models/" + VEO_MODELS[i] + ":predictLongRunning"),
        {
          method: "POST",
          headers: geminiHeaders(),
          body: JSON.stringify({
            instances: [{ prompt: prompt }],
            parameters: { aspectRatio: aspectRatio, durationSeconds: 8 },
          }),
        }
      );
      if (!data.name) {
        throw new Error("Google did not return a video job. Please try again.");
      }
      return data.name;
    } catch (err) {
      lastErr = err;
      if (!(err.isGemini && err.status === 404)) throw err;
    }
  }
  throw lastErr;
}

function extractVideoUri(data) {
  const resp = data.response || {};
  const samples =
    resp.generateVideoResponse && resp.generateVideoResponse.generatedSamples;
  if (samples && samples[0] && samples[0].video && samples[0].video.uri) {
    return samples[0].video.uri;
  }
  const vids = resp.generatedVideos;
  if (vids && vids[0] && vids[0].video && vids[0].video.uri) {
    return vids[0].video.uri;
  }
  return "";
}

// ---------- route handlers ----------

function requireKey(req, res) {
  if (GEMINI_API_KEY) return true;
  sendError(req, res, 503, "Server key is not configured yet.");
  return false;
}

function checkRate(req, res, route, limit) {
  if (rateLimited(route, clientIp(req), limit)) {
    sendError(req, res, 429, "Too many requests — please try again later.");
    return false;
  }
  return true;
}

function cleanPrompt(value) {
  return typeof value === "string" ? value.trim() : "";
}

async function handleEnhance(req, res) {
  if (!requireKey(req, res)) return;
  if (!checkRate(req, res, "enhance", 30)) return;
  const body = await readJson(req);
  const prompt = cleanPrompt(body.prompt);
  if (!prompt) throw httpError(400, "Please provide a prompt to enhance.");
  if (prompt.length > MAX_PROMPT_CHARS) {
    throw httpError(400, "That prompt is too long to enhance (20,000 character limit).");
  }
  const text = await geminiText([{ text: ENHANCE_INSTRUCTION + prompt }]);
  sendJson(req, res, 200, { text: text });
}

async function handleImageToPrompt(req, res) {
  if (!requireKey(req, res)) return;
  if (!checkRate(req, res, "image-to-prompt", 20)) return;
  const body = await readJson(req);
  const image = typeof body.image === "string" ? body.image.trim() : "";
  if (!image) throw httpError(400, "Please provide an image (base64 data).");
  let mimeType =
    typeof body.mimeType === "string" ? body.mimeType.trim() : "image/jpeg";
  if (!/^image\/(jpeg|png|webp|gif)$/.test(mimeType)) {
    throw httpError(400, "Unsupported image type. Use JPG, PNG, WebP or GIF.");
  }
  const styleKey = IMG_STYLE_INSTRUCTIONS[body.style] ? body.style : "match";
  const instruction =
    "You are an expert prompt engineer. Analyse this image and write a detailed image-generation prompt that would recreate it. " +
    IMG_STYLE_INSTRUCTIONS[styleKey] +
    " " +
    "Cover the subject, setting, composition, camera angle, lighting, colours, mood, style and fine details. " +
    "Reply in exactly this format and nothing else:\n" +
    "PROMPT: <the detailed prompt, one paragraph>\n" +
    "NEGATIVE: <a comma-separated negative prompt of flaws to avoid>";
  const text = await geminiText([
    { text: instruction },
    { inline_data: { mime_type: mimeType, data: image } },
  ]);
  const parsed = parsePromptNegative(text);
  sendJson(req, res, 200, { prompt: parsed.prompt, negative: parsed.negative });
}

async function handleGenerateImage(req, res) {
  if (!requireKey(req, res)) return;
  if (!checkRate(req, res, "generate-image", 10)) return;
  const body = await readJson(req);
  const prompt = cleanPrompt(body.prompt);
  if (!prompt) throw httpError(400, "Please provide a prompt for the image.");
  if (prompt.length > MAX_PROMPT_CHARS) {
    throw httpError(400, "That prompt is too long (20,000 character limit).");
  }
  const aspectRatio = GEN_RATIOS.indexOf(body.aspectRatio) > -1 ? body.aspectRatio : "1:1";
  const image = await geminiImage(prompt, aspectRatio);
  sendJson(req, res, 200, { image: image });
}

async function handleGenerateVideo(req, res) {
  if (!requireKey(req, res)) return;
  if (!checkRate(req, res, "generate-video", 3)) return;
  const body = await readJson(req);
  const prompt = cleanPrompt(body.prompt);
  if (!prompt) throw httpError(400, "Please provide a prompt for the video.");
  if (prompt.length > MAX_PROMPT_CHARS) {
    throw httpError(400, "That prompt is too long (20,000 character limit).");
  }
  const aspectRatio = VID_RATIOS.indexOf(body.aspectRatio) > -1 ? body.aspectRatio : "9:16";
  const name = await veoStart(prompt, aspectRatio);
  videoOps.set(name, { createdAt: Date.now(), done: false, videoUri: "", error: "" });
  sendJson(req, res, 200, { op: name });
}

async function handleVideoStatus(req, res, url) {
  if (!requireKey(req, res)) return;
  const name = url.searchParams.get("op") || "";
  const op = getOp(name);
  if (!op) return sendError(req, res, 404, "Unknown or expired video job.");
  if (op.done) {
    if (op.error) return sendJson(req, res, 200, { done: true, error: op.error });
    return sendJson(req, res, 200, { done: true });
  }
  // Poll Google exactly once for this call.
  const data = await geminiFetch(withKey(API_BASE + "/" + name), {});
  if (data.error) {
    op.done = true;
    op.error = (data.error && data.error.message) || "Veo reported an unknown error.";
    return sendJson(req, res, 200, { done: true, error: op.error });
  }
  if (data.done) {
    const uri = extractVideoUri(data);
    if (!uri) {
      op.done = true;
      op.error = "Veo finished but returned no video link.";
      return sendJson(req, res, 200, { done: true, error: op.error });
    }
    op.done = true;
    op.videoUri = uri;
    return sendJson(req, res, 200, { done: true });
  }
  return sendJson(req, res, 200, { done: false });
}

async function handleVideoFile(req, res, url) {
  if (!requireKey(req, res)) return;
  const name = url.searchParams.get("op") || "";
  const op = getOp(name);
  if (!op) return sendError(req, res, 404, "Unknown or expired video job.");
  if (!op.videoUri) return sendError(req, res, 409, "Video is not ready yet.");
  let upstream;
  try {
    upstream = await fetch(withKey(op.videoUri));
  } catch (e) {
    return sendError(req, res, 502, "Could not reach Google to fetch the finished video.");
  }
  if (!upstream.ok || !upstream.body) {
    return sendError(req, res, 502, "Could not fetch the finished video from Google.");
  }
  applyCors(req, res);
  const headers = {
    "Content-Type": upstream.headers.get("content-type") || "video/mp4",
  };
  const len = upstream.headers.get("content-length");
  if (len) headers["Content-Length"] = len;
  res.writeHead(200, headers);
  Readable.fromWeb(upstream.body).pipe(res);
}

// ---------- server ----------

function handleFailure(req, res, err) {
  if (res.headersSent) {
    res.end();
    return;
  }
  if (err && err.isGemini) {
    return sendError(req, res, err.status, err.message);
  }
  if (err && err.status === 413) {
    return sendError(req, res, 413, err.message);
  }
  if (err && err.status === 400) {
    return sendError(req, res, 400, err.message);
  }
  if (err && err.status === 502) {
    return sendError(req, res, 502, err.message);
  }
  if (err instanceof TypeError) {
    return sendError(
      req,
      res,
      502,
      "Could not reach Google's Gemini API. Please try again in a moment."
    );
  }
  console.error("Unexpected error:", err);
  return sendError(req, res, 500, "Something went wrong on the server. Please try again.");
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    const pathname = url.pathname;

    if (req.method === "OPTIONS") {
      const origin = applyCors(req, res);
      if (origin) {
        res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
        res.setHeader("Access-Control-Allow-Headers", "Content-Type");
        res.setHeader("Access-Control-Max-Age", "86400");
      }
      res.writeHead(204);
      res.end();
      return;
    }

    res.setHeader("X-Content-Type-Options", "nosniff");

    if (req.method === "GET" && pathname === "/health") {
      return sendJson(req, res, 200, { ok: true, keyConfigured: !!GEMINI_API_KEY });
    }
    if (req.method === "POST" && pathname === "/api/enhance") {
      return await handleEnhance(req, res);
    }
    if (req.method === "POST" && pathname === "/api/image-to-prompt") {
      return await handleImageToPrompt(req, res);
    }
    if (req.method === "POST" && pathname === "/api/generate-image") {
      return await handleGenerateImage(req, res);
    }
    if (req.method === "POST" && pathname === "/api/generate-video") {
      return await handleGenerateVideo(req, res);
    }
    if (req.method === "GET" && pathname === "/api/video-status") {
      return await handleVideoStatus(req, res, url);
    }
    if (req.method === "GET" && pathname === "/api/video-file") {
      return await handleVideoFile(req, res, url);
    }

    return sendError(req, res, 404, "Not found.");
  } catch (err) {
    handleFailure(req, res, err);
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(
    "mpg-proxy listening on port " + PORT + " (key configured: " + !!GEMINI_API_KEY + ")"
  );
});
