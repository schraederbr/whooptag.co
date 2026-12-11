const RESEND_URL = "https://api.resend.com";
const DEFAULT_ORIGINS = "https://whooptag.co,https://www.whooptag.co";
const MAX_BODY_BYTES = 16 * 1024;

class SignupError extends Error {
  constructor(status, message, headers = {}) {
    super(message);
    this.status = status;
    this.headers = headers;
  }
}

async function readSignup(request) {
  if (!request.headers.get("Content-Type")?.toLowerCase().startsWith("application/json")) {
    throw new SignupError(415, "Please submit the signup form as JSON.");
  }
  const reader = request.body?.getReader();
  if (!reader) throw new SignupError(400, "Please complete the signup form.");
  const chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      throw new SignupError(413, "Your submission is too long.");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let input;
  try {
    input = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new SignupError(400, "Please complete the signup form.");
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new SignupError(400, "Please complete the signup form.");
  }
  // A hidden field catches simple form bots without storing any visitor data.
  if (typeof input.website === "string" && input.website.trim()) return null;
  if (typeof input.name !== "string" || !input.name.trim() || input.name.trim().length > 100) {
    throw new SignupError(400, "Please enter a name of 100 characters or fewer.");
  }
  if (typeof input.email !== "string" || input.email.trim().length > 320 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.email.trim())) {
    throw new SignupError(400, "Please enter a valid email address.");
  }
  if (typeof input.testing_interest !== "boolean" || typeof input.buy_interest !== "boolean") {
    throw new SignupError(400, "Please check your interest selections.");
  }
  if (input.note !== undefined && (typeof input.note !== "string" || input.note.trim().length > 2000)) {
    throw new SignupError(400, "Please keep your note to 2,000 characters or fewer.");
  }
  return {
    email: input.email.trim().toLowerCase(),
    properties: {
      name: input.name.trim(),
      testing_interest: input.testing_interest ? "1" : "0",
      buy_interest: input.buy_interest ? "1" : "0",
      note: (input.note || "").trim(),
    },
  };
}

export async function handleSignup(request, env, dependencies = {}) {
  const origin = request.headers.get("Origin");
  const allowedOrigins = (env.ALLOWED_ORIGINS || DEFAULT_ORIGINS).split(",").map(value => value.trim());
  const allowed = allowedOrigins.includes(origin);
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Vary": "Origin",
    ...(allowed ? { "Access-Control-Allow-Origin": origin } : {}),
  };
  const respond = (status, body, extraHeaders = {}) => new Response(JSON.stringify(body), {
    status,
    headers: { ...headers, ...extraHeaders },
  });
  if (!["/signup", "/signup/resend"].includes(new URL(request.url).pathname)) {
    return respond(404, { ok: false, error: "Not found." });
  }
  if (!allowed) return respond(403, { ok: false, error: "Please use the signup form on WhoopTag.co." });
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        ...headers,
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
        "Access-Control-Max-Age": "86400",
      },
    });
  }
  if (request.method !== "POST") {
    return respond(405, { ok: false, error: "Method not allowed." }, { Allow: "POST, OPTIONS" });
  }

  try {
    const signup = await readSignup(request);
    if (!signup) return respond(200, { ok: true });
    if (!env.RESEND_API_KEY || !env.RESEND_SEGMENT_ID) {
      throw new SignupError(503, "Signups are temporarily unavailable. Please try again later.");
    }
    const fetchResend = dependencies.fetch || globalThis.fetch;
    // One overall deadline bounds all upstream requests, including repeat signups.
    const signal = AbortSignal.timeout(12000);
    const call = async (path, method = "GET", body) => {
      const response = await fetchResend(`${RESEND_URL}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${env.RESEND_API_KEY}`,
          "Content-Type": "application/json",
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal,
      });
      if (response.status === 429) {
        const retryAfter = response.headers.get("Retry-After");
        throw new SignupError(503, "Signups are busy right now. Please try again shortly.", {
          "Retry-After": retryAfter && /^\d+$/.test(retryAfter) ? retryAfter : "30",
        });
      }
      return response;
    };
    const requireSuccess = response => {
      if (!response.ok) throw new SignupError(503, "Could not submit right now. Please try again shortly.");
    };

    const contactPath = `/contacts/${encodeURIComponent(signup.email)}`;
    const updateExisting = async response => {
      requireSuccess(response);
      const contact = await response.json();
      if (!contact.id) throw new Error("Contact response missing ID");
      const path = `/contacts/${encodeURIComponent(contact.id)}`;
      // Preserve the original created_at and global/topic subscription choices.
      requireSuccess(await call(path, "PATCH", { properties: signup.properties }));
      requireSuccess(await call(`${path}/segments/${encodeURIComponent(env.RESEND_SEGMENT_ID)}`, "POST"));
    };

    const existing = await call(contactPath);
    if (existing.status === 404) {
      const created = await call("/contacts", "POST", {
        email: signup.email,
        unsubscribed: false,
        properties: {
          ...signup.properties,
          created_at: (dependencies.now ? dependencies.now() : new Date()).toISOString(),
        },
        segments: [{ id: env.RESEND_SEGMENT_ID }],
      });
      if (created.status === 409) {
        // Another submission may have created this address after our lookup.
        await updateExisting(await call(contactPath));
      } else {
        requireSuccess(created);
      }
    } else {
      await updateExisting(existing);
    }
    // Do not expose contact IDs, existing membership, or provider responses.
    return respond(200, { ok: true });
  } catch (error) {
    if (error instanceof SignupError) {
      return respond(error.status, { ok: false, error: error.message }, error.headers);
    }
    return respond(503, { ok: false, error: "Could not submit right now. Please try again shortly." });
  }
}

export default { fetch: handleSignup };
