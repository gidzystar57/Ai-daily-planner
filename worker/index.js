const ALLOWED_ORIGIN = 'https://gidzystar57.github.io';
const GEMINI_UPSTREAM_URL = 'https://generativelanguage.googleapis.com/v1/interactions';
const GROQ_UPSTREAM_URL = 'https://api.groq.com/openai/v1/chat/completions';
const OPENROUTER_UPSTREAM_URL = 'https://openrouter.ai/api/v1/chat/completions';
const SAMBANOVA_UPSTREAM_URL = 'https://api.sambanova.ai/v1/chat/completions';
const COHERE_UPSTREAM_URL = 'https://api.cohere.com/v2/chat';

const GEMINI_MODEL = 'gemini-helium';
const GROQ_MODELS = ['openai/gpt-oss-120b', 'openai/gpt-oss-20b'];
const OPENROUTER_MODELS = ['openai/gpt-oss-20b:free', 'meta-llama/llama-3.3-70b-instruct:free'];
const SAMBANOVA_MODEL = 'Meta-Llama-3.3-70B-Instruct';
const COHERE_MODEL = 'command-a-03-2025';
const WORKERS_AI_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';

const TIMEOUTS_MS = {
  gemini: 20000,
  groqPrimary: 15000,
  groqSecondary: 12000,
  openrouter: 15000,
  sambanova: 15000,
  cohere: 15000,
  workersAi: 18000
};

const EDGE_CACHE_TTL_SECONDS = 300;
const MAX_BODY_BYTES = 65536;
const MAX_INPUT_CHARS = 32000;
const MAX_SYSTEM_INSTRUCTION_CHARS = 4000;
const ALLOWED_THINKING_LEVELS = new Set(['low', 'medium', 'high']);

function buildCorsHeaders(origin) {
  const headers = new Headers();
  headers.set('Vary', 'Origin');
  if (origin === ALLOWED_ORIGIN) {
    headers.set('Access-Control-Allow-Origin', ALLOWED_ORIGIN);
    headers.set('Access-Control-Expose-Headers', 'X-AI-Model, X-AI-Provider, X-Cache');
  }
  return headers;
}

function jsonResponse(payload, status, origin, extraHeaders = {}) {
  const headers = buildCorsHeaders(origin);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  headers.set('Cache-Control', 'no-store');
  headers.set('X-Content-Type-Options', 'nosniff');
  for (const [key, value] of Object.entries(extraHeaders)) {
    headers.set(key, value);
  }
  return new Response(JSON.stringify(payload), { status, headers });
}

function getBindingString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function sanitizeSecret(rawMessage, secrets = []) {
  if (typeof rawMessage !== 'string' || !rawMessage.trim()) {
    return '';
  }
  let sanitized = rawMessage;
  for (const secret of secrets) {
    if (secret) {
      sanitized = sanitized.replaceAll(secret, '[redacted]');
    }
  }
  return sanitized
    .replace(/AIza[0-9A-Za-z_-]{10,}/g, '[redacted]')
    .replace(/gsk_[0-9A-Za-z_-]{10,}/g, '[redacted]')
    .replace(/sk-or-v1-[0-9A-Za-z_-]{10,}/g, '[redacted]')
    .replace(/Bearer\s+[0-9A-Za-z._-]+/gi, 'Bearer [redacted]')
    .trim()
    .slice(0, 220);
}

async function readErrorDetails(response, secrets) {
  let message = '';
  try {
    const errJson = await response.json();
    const errObj = Array.isArray(errJson) ? errJson[0]?.error : errJson?.error;
    if (typeof errObj?.message === 'string') {
      message = errObj.message;
    } else if (typeof errJson?.message === 'string') {
      message = errJson.message;
    } else if (typeof errJson?.error === 'string') {
      message = errJson.error;
    }
  } catch {
    // Ignore non-JSON error bodies.
  }
  return sanitizeSecret(message, secrets);
}

function stripJsonCodeFences(text) {
  const trimmed = text.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return fenced ? fenced[1].trim() : trimmed;
}

function normalizeModelText(rawText, expectsJson) {
  if (typeof rawText !== 'string') {
    throw new Error('Model returned non-string text.');
  }
  const cleaned = expectsJson ? stripJsonCodeFences(rawText) : rawText.trim();
  if (!cleaned) {
    throw new Error('Model returned empty text.');
  }
  if (expectsJson) {
    const parsed = JSON.parse(cleaned);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Model JSON output was not an object.');
    }
    return JSON.stringify(parsed);
  }
  return cleaned;
}

function wrapInInteractionsResponse(text, provider, model) {
  return {
    status: 'completed',
    provider,
    model,
    steps: [
      {
        type: 'model_output',
        content: [
          {
            type: 'text',
            text
          }
        ]
      }
    ]
  };
}

function extractGeminiText(responseJson) {
  if (!responseJson || typeof responseJson !== 'object') {
    throw new Error('Empty Gemini response.');
  }
  if (responseJson.status && responseJson.status !== 'completed') {
    throw new Error(`Gemini interaction ended with status "${responseJson.status}".`);
  }
  if (!Array.isArray(responseJson.steps)) {
    throw new Error('Gemini response missing steps.');
  }
  const outputChunks = [];
  for (let i = responseJson.steps.length - 1; i >= 0; i--) {
    const step = responseJson.steps[i];
    if (!step || step.type !== 'model_output') {
      if (outputChunks.length > 0) break;
      continue;
    }
    if (Array.isArray(step.content)) {
      const stepTexts = [];
      for (const item of step.content) {
        if (item && item.type === 'text' && typeof item.text === 'string') {
          stepTexts.push(item.text);
        }
      }
      outputChunks.unshift(stepTexts.join(''));
    }
  }
  const combined = outputChunks.join('').trim();
  if (!combined) {
    throw new Error('Gemini returned no text output.');
  }
  return combined;
}

function buildEffectiveSystemInstruction(systemInstruction, responseFormat) {
  const parts = [];
  if (systemInstruction) {
    parts.push(systemInstruction);
  }
  if (responseFormat && responseFormat.mime_type === 'application/json') {
    parts.push('Respond with ONLY a valid JSON object matching the requested schema. Do not include markdown fences or extra commentary.');
    if (responseFormat.schema && typeof responseFormat.schema === 'object') {
      parts.push(`JSON Schema:\n${JSON.stringify(responseFormat.schema)}`);
    }
  }
  return parts.join('\n\n').trim();
}

function buildChatMessages(systemInstruction, userInput) {
  const messages = [];
  if (systemInstruction) {
    messages.push({ role: 'system', content: systemInstruction });
  }
  messages.push({ role: 'user', content: userInput });
  return messages;
}

function withTimeout(promise, timeoutMs, label) {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`${label} timed out after ${timeoutMs}ms`);
      err.name = 'TimeoutError';
      reject(err);
    }, timeoutMs);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
}

async function computeCacheKey(normalizedRequest) {
  const serialized = JSON.stringify({
    v: 1,
    input: normalizedRequest.input,
    system_instruction: normalizedRequest.systemInstruction || '',
    thinking_level: normalizedRequest.thinkingLevel || '',
    response_format: normalizedRequest.responseFormat || null
  });
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(serialized));
  const hashHex = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return new Request(`https://cache.daily-planner-proxy.internal/plan/${hashHex}`, { method: 'GET' });
}

async function tryGemini({ apiKey, req, secrets }) {
  const payload = {
    model: GEMINI_MODEL,
    store: false,
    input: req.input
  };
  if (req.systemInstruction) {
    payload.system_instruction = req.systemInstruction;
  }
  if (req.thinkingLevel) {
    payload.generation_config = { thinking_level: req.thinkingLevel };
  }
  if (req.responseFormat) {
    payload.response_format = req.responseFormat;
  }

  const res = await fetch(GEMINI_UPSTREAM_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(TIMEOUTS_MS.gemini)
  });

  if (!res.ok) {
    const detail = await readErrorDetails(res, secrets);
    const err = new Error(detail || `Gemini HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }

  const data = await res.json();
  const text = extractGeminiText(data);
  if (req.expectsJson) {
    // Validate JSON before returning or caching so bad outputs trigger fallback.
    normalizeModelText(text, true);
  }
  return {
    provider: 'gemini',
    model: GEMINI_MODEL,
    body: JSON.stringify(data)
  };
}

async function tryOpenAiCompatible({ provider, url, apiKey, model, timeoutMs, req, secrets, extraHeaders = {} }) {
  const systemText = buildEffectiveSystemInstruction(req.systemInstruction, req.responseFormat);
  const payload = {
    model,
    messages: buildChatMessages(systemText, req.input),
    temperature: 0.3
  };
  if (req.expectsJson) {
    payload.response_format = { type: 'json_object' };
  }

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
      ...extraHeaders
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs)
  });

  if (!res.ok) {
    const detail = await readErrorDetails(res, secrets);
    const err = new Error(detail || `${provider} HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }

  const data = await res.json();
  const content = data?.choices?.[0]?.message?.content;
  const rawText = Array.isArray(content)
    ? content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('')
    : content;

  const text = normalizeModelText(rawText, req.expectsJson);
  return {
    provider,
    model,
    body: JSON.stringify(wrapInInteractionsResponse(text, provider, model))
  };
}

async function tryCohereV2({ apiKey, req, secrets }) {
  const systemText = buildEffectiveSystemInstruction(req.systemInstruction, req.responseFormat);
  const payload = {
    model: COHERE_MODEL,
    messages: buildChatMessages(systemText, req.input),
    temperature: 0.3
  };
  if (req.expectsJson) {
    payload.response_format = { type: 'json_object' };
  }

  const res = await fetch(COHERE_UPSTREAM_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(TIMEOUTS_MS.cohere)
  });

  if (!res.ok) {
    const detail = await readErrorDetails(res, secrets);
    const err = new Error(detail || `Cohere HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }

  const data = await res.json();
  const blocks = data?.message?.content;
  const rawText = Array.isArray(blocks)
    ? blocks
        .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text)
        .join('')
    : '';

  const text = normalizeModelText(rawText, req.expectsJson);
  return {
    provider: 'cohere',
    model: COHERE_MODEL,
    body: JSON.stringify(wrapInInteractionsResponse(text, 'cohere', COHERE_MODEL))
  };
}

async function tryWorkersAi({ binding, req }) {
  const systemText = buildEffectiveSystemInstruction(req.systemInstruction, req.responseFormat);
  const result = await withTimeout(
    binding.run(WORKERS_AI_MODEL, {
      messages: buildChatMessages(systemText, req.input),
      max_tokens: 2048,
      temperature: 0.3
    }),
    TIMEOUTS_MS.workersAi,
    'Workers AI'
  );

  let rawText = '';
  if (typeof result?.response === 'string') {
    rawText = result.response;
  } else if (result?.response && typeof result.response === 'object') {
    rawText = JSON.stringify(result.response);
  } else if (typeof result?.choices?.[0]?.message?.content === 'string') {
    rawText = result.choices[0].message.content;
  }

  const text = normalizeModelText(rawText, req.expectsJson);
  return {
    provider: 'workers-ai',
    model: WORKERS_AI_MODEL,
    body: JSON.stringify(wrapInInteractionsResponse(text, 'workers-ai', WORKERS_AI_MODEL))
  };
}

export default {
  async fetch(request, env, ctx) {
    const startedAt = Date.now();
    const origin = request.headers.get('Origin');

    // Enforce strict CORS origin allowlist.
    if (origin !== null && origin !== ALLOWED_ORIGIN) {
      return jsonResponse(
        {
          error: {
            code: 'ORIGIN_NOT_ALLOWED',
            message: 'Requests from this origin are not allowed.'
          }
        },
        403,
        origin
      );
    }

    if (request.method === 'OPTIONS') {
      if (origin !== ALLOWED_ORIGIN) {
        return jsonResponse(
          {
            error: {
              code: 'ORIGIN_NOT_ALLOWED',
              message: 'Preflight requires an allowed Origin header.'
            }
          },
          403,
          origin
        );
      }

      const headers = buildCorsHeaders(origin);
      headers.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
      headers.set('Access-Control-Allow-Headers', 'Content-Type');
      headers.set('Access-Control-Max-Age', '86400');
      headers.set('X-Content-Type-Options', 'nosniff');
      return new Response(null, { status: 204, headers });
    }

    if (request.method !== 'POST') {
      return jsonResponse(
        {
          error: {
            code: 'METHOD_NOT_ALLOWED',
            message: 'Only POST requests are supported.'
          }
        },
        405,
        origin,
        { Allow: 'POST, OPTIONS' }
      );
    }

    const contentLengthHeader = request.headers.get('Content-Length');
    if (contentLengthHeader !== null) {
      const contentLength = Number(contentLengthHeader);
      if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
        return jsonResponse(
          {
            error: {
              code: 'PAYLOAD_TOO_LARGE',
              message: 'Request body exceeds maximum allowed size.'
            }
          },
          413,
          origin
        );
      }
    }

    let rawBody;
    try {
      rawBody = await request.text();
    } catch {
      return jsonResponse(
        {
          error: {
            code: 'INVALID_BODY',
            message: 'Could not read request body.'
          }
        },
        400,
        origin
      );
    }

    if (new TextEncoder().encode(rawBody).byteLength > MAX_BODY_BYTES) {
      return jsonResponse(
        {
          error: {
            code: 'PAYLOAD_TOO_LARGE',
            message: 'Request body exceeds maximum allowed size.'
          }
        },
        413,
        origin
      );
    }

    let parsedBody;
    try {
      parsedBody = JSON.parse(rawBody);
    } catch {
      return jsonResponse(
        {
          error: {
            code: 'INVALID_JSON',
            message: 'Request body must be valid JSON.'
          }
        },
        400,
        origin
      );
    }

    if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
      return jsonResponse(
        {
          error: {
            code: 'INVALID_REQUEST',
            message: 'Request body must be a JSON object.'
          }
        },
        400,
        origin
      );
    }

    if (typeof parsedBody.input !== 'string' || !parsedBody.input.trim()) {
      return jsonResponse(
        {
          error: {
            code: 'INVALID_INPUT',
            message: 'Request must include a non-empty string "input" field.'
          }
        },
        400,
        origin
      );
    }

    if (parsedBody.input.length > MAX_INPUT_CHARS) {
      return jsonResponse(
        {
          error: {
            code: 'INPUT_TOO_LARGE',
            message: 'Input exceeds maximum allowed length.'
          }
        },
        413,
        origin
      );
    }

    const systemInstruction =
      typeof parsedBody.system_instruction === 'string' && parsedBody.system_instruction.trim()
        ? parsedBody.system_instruction.trim().slice(0, MAX_SYSTEM_INSTRUCTION_CHARS)
        : '';

    let thinkingLevel = '';
    if (
      parsedBody.generation_config &&
      typeof parsedBody.generation_config === 'object' &&
      !Array.isArray(parsedBody.generation_config)
    ) {
      const level = parsedBody.generation_config.thinking_level;
      if (typeof level === 'string' && ALLOWED_THINKING_LEVELS.has(level)) {
        thinkingLevel = level;
      }
    }

    const responseFormat =
      parsedBody.response_format &&
      typeof parsedBody.response_format === 'object' &&
      !Array.isArray(parsedBody.response_format)
        ? parsedBody.response_format
        : null;

    const reqContext = {
      input: parsedBody.input,
      systemInstruction,
      thinkingLevel,
      responseFormat,
      expectsJson: Boolean(responseFormat && responseFormat.mime_type === 'application/json')
    };

    // Edge cache lookup for duplicate plans.
    const cache = caches.default;
    const cacheKey = await computeCacheKey(reqContext);
    try {
      const cached = await cache.match(cacheKey);
      if (cached) {
        const headers = buildCorsHeaders(origin);
        headers.set('Content-Type', 'application/json; charset=utf-8');
        headers.set('Cache-Control', `public, max-age=${EDGE_CACHE_TTL_SECONDS}`);
        headers.set('X-Content-Type-Options', 'nosniff');
        headers.set('X-Cache', 'HIT');
        const cachedProvider = cached.headers.get('X-AI-Provider');
        const cachedModel = cached.headers.get('X-AI-Model');
        if (cachedProvider) headers.set('X-AI-Provider', cachedProvider);
        if (cachedModel) headers.set('X-AI-Model', cachedModel);
        console.log(
          JSON.stringify({
            message: 'edge cache hit',
            provider: cachedProvider || 'unknown',
            model: cachedModel || 'unknown',
            durationMs: Date.now() - startedAt
          })
        );
        return new Response(cached.body, { status: 200, headers });
      }
    } catch (err) {
      console.error(
        JSON.stringify({
          message: 'edge cache lookup failed',
          error: err instanceof Error ? err.message : String(err)
        })
      );
    }

    const geminiKey = getBindingString(env.GEMINI_API_KEY);
    const groqKey = getBindingString(env.GROQ_API_KEY);
    const openRouterKey = getBindingString(env.OPENROUTER_API_KEY);
    const sambaNovaKey = getBindingString(env.SAMBANOVA_API_KEY);
    const cohereKey = getBindingString(env.COHERE_API_KEY);
    const secrets = [geminiKey, groqKey, openRouterKey, sambaNovaKey, cohereKey].filter(Boolean);

    // Fallback chain: Gemini -> Groq (120b/20b) -> OpenRouter (:free) -> SambaNova -> Cohere v2 -> Workers AI.
    const hops = [];

    if (geminiKey) {
      hops.push({
        provider: 'gemini',
        model: GEMINI_MODEL,
        run: () => tryGemini({ apiKey: geminiKey, req: reqContext, secrets })
      });
    }

    if (groqKey) {
      GROQ_MODELS.forEach((model, idx) => {
        hops.push({
          provider: 'groq',
          model,
          run: () =>
            tryOpenAiCompatible({
              provider: 'groq',
              url: GROQ_UPSTREAM_URL,
              apiKey: groqKey,
              model,
              timeoutMs: idx === 0 ? TIMEOUTS_MS.groqPrimary : TIMEOUTS_MS.groqSecondary,
              req: reqContext,
              secrets
            })
        });
      });
    }

    if (openRouterKey) {
      OPENROUTER_MODELS.forEach((model) => {
        hops.push({
          provider: 'openrouter',
          model,
          run: () =>
            tryOpenAiCompatible({
              provider: 'openrouter',
              url: OPENROUTER_UPSTREAM_URL,
              apiKey: openRouterKey,
              model,
              timeoutMs: TIMEOUTS_MS.openrouter,
              req: reqContext,
              secrets,
              extraHeaders: {
                'HTTP-Referer': ALLOWED_ORIGIN,
                'X-Title': 'AI Daily Planner'
              }
            })
        });
      });
    }

    if (sambaNovaKey) {
      hops.push({
        provider: 'sambanova',
        model: SAMBANOVA_MODEL,
        run: () =>
          tryOpenAiCompatible({
            provider: 'sambanova',
            url: SAMBANOVA_UPSTREAM_URL,
            apiKey: sambaNovaKey,
            model: SAMBANOVA_MODEL,
            timeoutMs: TIMEOUTS_MS.sambanova,
            req: reqContext,
            secrets
          })
      });
    }

    if (cohereKey) {
      hops.push({
        provider: 'cohere',
        model: COHERE_MODEL,
        run: () => tryCohereV2({ apiKey: cohereKey, req: reqContext, secrets })
      });
    }

    if (env.AI && typeof env.AI.run === 'function') {
      hops.push({
        provider: 'workers-ai',
        model: WORKERS_AI_MODEL,
        run: () => tryWorkersAi({ binding: env.AI, req: reqContext })
      });
    }

    if (hops.length === 0) {
      return jsonResponse(
        {
          error: {
            code: 'NO_PROVIDERS_CONFIGURED',
            message: 'No AI providers are configured on the server.'
          }
        },
        503,
        origin
      );
    }

    const attempts = [];
    for (let i = 0; i < hops.length; i++) {
      const hop = hops[i];
      const hopStart = Date.now();
      try {
        const result = await hop.run();
        console.log(
          JSON.stringify({
            message: 'plan generated',
            provider: result.provider,
            model: result.model,
            fallbackUsed: i > 0,
            hopIndex: i,
            hopDurationMs: Date.now() - hopStart,
            totalDurationMs: Date.now() - startedAt
          })
        );

        const cacheHeaders = new Headers({
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': `public, max-age=${EDGE_CACHE_TTL_SECONDS}`,
          'X-AI-Provider': result.provider,
          'X-AI-Model': result.model
        });
        ctx.waitUntil(
          cache
            .put(cacheKey, new Response(result.body, { status: 200, headers: cacheHeaders }))
            .catch((err) => {
              console.error(
                JSON.stringify({
                  message: 'edge cache write failed',
                  error: err instanceof Error ? err.message : String(err)
                })
              );
            })
        );

        const responseHeaders = buildCorsHeaders(origin);
        responseHeaders.set('Content-Type', 'application/json; charset=utf-8');
        responseHeaders.set('Cache-Control', `public, max-age=${EDGE_CACHE_TTL_SECONDS}`);
        responseHeaders.set('X-Content-Type-Options', 'nosniff');
        responseHeaders.set('X-Cache', 'MISS');
        responseHeaders.set('X-AI-Provider', result.provider);
        responseHeaders.set('X-AI-Model', result.model);

        return new Response(result.body, { status: 200, headers: responseHeaders });
      } catch (err) {
        const isTimeout = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
        const reason = sanitizeSecret(err instanceof Error ? err.message : String(err), secrets);
        attempts.push({
          provider: hop.provider,
          model: hop.model,
          status: typeof err?.status === 'number' ? err.status : isTimeout ? 504 : 502,
          error: isTimeout ? 'timeout' : reason
        });
        console.error(
          JSON.stringify({
            message: isTimeout ? 'provider timeout' : 'provider failed',
            provider: hop.provider,
            model: hop.model,
            status: typeof err?.status === 'number' ? err.status : undefined,
            error: reason,
            willFallback: i < hops.length - 1,
            hopDurationMs: Date.now() - hopStart
          })
        );
      }
    }

    return jsonResponse(
      {
        error: {
          code: 'ALL_PROVIDERS_FAILED',
          message: 'All configured AI providers are temporarily unavailable. Please try again shortly.',
          attempts: attempts.map((a) => ({
            provider: a.provider,
            model: a.model,
            status: a.status
          }))
        }
      },
      502,
      origin
    );
  }
};
