const ALLOWED_ORIGIN = 'https://gidzystar57.github.io';
const UPSTREAM_URL = 'https://generativelanguage.googleapis.com/v1/interactions';
const DEFAULT_MODEL = 'gemini-helium';
const MAX_BODY_BYTES = 65536;
const MAX_INPUT_CHARS = 32000;
const MAX_SYSTEM_INSTRUCTION_CHARS = 4000;
const ALLOWED_THINKING_LEVELS = new Set(['low', 'medium', 'high']);

function buildCorsHeaders(origin) {
  const headers = new Headers();
  headers.set('Vary', 'Origin');
  if (origin === ALLOWED_ORIGIN) {
    headers.set('Access-Control-Allow-Origin', ALLOWED_ORIGIN);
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

function sanitizeErrorMessage(rawMessage, apiKey) {
  if (typeof rawMessage !== 'string' || !rawMessage.trim()) {
    return '';
  }
  let sanitized = rawMessage;
  if (apiKey) {
    sanitized = sanitized.replaceAll(apiKey, '[redacted]');
  }
  return sanitized
    .replace(/AIza[0-9A-Za-z_-]{10,}/g, '[redacted]')
    .trim()
    .slice(0, 240);
}

export default {
  async fetch(request, env) {
    const startedAt = Date.now();
    const origin = request.headers.get('Origin');

    // Enforce strict CORS origin allowlist. Browsers sending any other Origin are rejected.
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

    // Handle CORS preflight strictly for the allowed origin.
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

    const apiKey = typeof env.GEMINI_API_KEY === 'string' ? env.GEMINI_API_KEY.trim() : '';
    if (!apiKey) {
      console.error(JSON.stringify({ message: 'missing GEMINI_API_KEY secret' }));
      return jsonResponse(
        {
          error: {
            code: 'MISSING_API_KEY',
            message: 'Server GEMINI_API_KEY secret is not configured.'
          }
        },
        503,
        origin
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

    let body;
    try {
      body = JSON.parse(rawBody);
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

    if (!body || typeof body !== 'object' || Array.isArray(body)) {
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

    if (typeof body.input !== 'string' || !body.input.trim()) {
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

    if (body.input.length > MAX_INPUT_CHARS) {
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

    // Always enforce gemini-helium (replacing deprecated gemini-2.5-flash and preventing
    // callers from substituting costlier models) and opt out of server-side storage.
    const upstreamPayload = {
      model: DEFAULT_MODEL,
      store: false,
      input: body.input
    };

    if (typeof body.system_instruction === 'string' && body.system_instruction.trim()) {
      upstreamPayload.system_instruction = body.system_instruction
        .trim()
        .slice(0, MAX_SYSTEM_INSTRUCTION_CHARS);
    }

    if (
      body.generation_config &&
      typeof body.generation_config === 'object' &&
      !Array.isArray(body.generation_config)
    ) {
      const level = body.generation_config.thinking_level;
      if (typeof level === 'string' && ALLOWED_THINKING_LEVELS.has(level)) {
        upstreamPayload.generation_config = { thinking_level: level };
      }
    }

    if (
      body.response_format &&
      typeof body.response_format === 'object' &&
      !Array.isArray(body.response_format)
    ) {
      upstreamPayload.response_format = body.response_format;
    }

    let upstream;
    try {
      upstream = await fetch(UPSTREAM_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey
        },
        body: JSON.stringify(upstreamPayload)
      });
    } catch (err) {
      console.error(
        JSON.stringify({
          message: 'upstream fetch failed',
          error: err instanceof Error ? err.message : String(err),
          durationMs: Date.now() - startedAt
        })
      );
      return jsonResponse(
        {
          error: {
            code: 'UPSTREAM_UNREACHABLE',
            message: 'Could not reach the Gemini API. Please try again shortly.'
          }
        },
        502,
        origin
      );
    }

    if (!upstream.ok) {
      let apiMsg = '';
      let apiReason = '';
      try {
        const errJson = await upstream.json();
        const errObj = Array.isArray(errJson) ? errJson[0]?.error : errJson?.error;
        apiMsg = typeof errObj?.message === 'string' ? errObj.message : '';
        if (Array.isArray(errObj?.details)) {
          const info = errObj.details.find((d) => d && typeof d.reason === 'string');
          if (info) apiReason = info.reason;
        }
      } catch {
        // Ignore unparseable error bodies from upstream.
      }

      const sanitizedMessage = sanitizeErrorMessage(apiMsg, apiKey);
      console.error(
        JSON.stringify({
          message: 'upstream gemini error',
          status: upstream.status,
          reason: apiReason || undefined,
          durationMs: Date.now() - startedAt
        })
      );

      return jsonResponse(
        {
          error: {
            code: 'UPSTREAM_ERROR',
            status: upstream.status,
            reason: apiReason || undefined,
            message: sanitizedMessage || `Gemini API request failed (HTTP ${upstream.status}).`
          }
        },
        upstream.status,
        origin
      );
    }

    console.log(
      JSON.stringify({
        message: 'proxied interaction',
        model: DEFAULT_MODEL,
        status: upstream.status,
        durationMs: Date.now() - startedAt
      })
    );

    const responseHeaders = buildCorsHeaders(origin);
    responseHeaders.set(
      'Content-Type',
      upstream.headers.get('Content-Type') || 'application/json; charset=utf-8'
    );
    responseHeaders.set('Cache-Control', 'no-store');
    responseHeaders.set('X-Content-Type-Options', 'nosniff');

    return new Response(upstream.body, {
      status: upstream.status,
      headers: responseHeaders
    });
  }
};
