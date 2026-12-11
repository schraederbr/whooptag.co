import test from 'node:test';
import assert from 'node:assert/strict';
import { handleSignup } from '../server/signup.mjs';

const origin = 'https://whooptag.co';
const segmentId = '769d073f-d0b2-4f12-9802-7038d6839895';
const env = { RESEND_API_KEY: 're_test_server_secret', RESEND_SEGMENT_ID: segmentId };
const now = new Date('2026-12-11T04:05:06.000Z');
const signup = {
  name: 'Alex Pilot',
  email: 'Alex+Whoop@Example.com',
  testing_interest: true,
  buy_interest: false,
  note: 'I fly with a local club.',
};

function request(body = signup, options = {}) {
  const { path = '/signup/resend', method = 'POST', requestOrigin = origin, rawBody, headers = {} } = options;
  const requestHeaders = { Origin: requestOrigin, 'Content-Type': 'application/json', ...headers };
  const init = { method, headers: requestHeaders };
  if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
    init.body = rawBody ?? JSON.stringify(body);
  }
  return new Request(`https://signup.example${path}`, init);
}

function json(body, status = 200, headers = {}) {
  return Response.json(body, { status, headers });
}

function provider(...responses) {
  const calls = [];
  const mockFetch = async (input, init) => {
    const outbound = input instanceof Request ? input : new Request(input, init);
    const body = await outbound.text();
    calls.push({
      url: outbound.url,
      method: outbound.method,
      headers: outbound.headers,
      body: body ? JSON.parse(body) : undefined,
    });
    assert.ok(responses.length, 'Unexpected Resend API request');
    const next = responses.shift();
    return typeof next === 'function' ? next(outbound) : next;
  };
  return { calls, fetch: mockFetch, remaining: () => responses.length };
}

async function invoke(req, upstream, environment = env) {
  return handleSignup(req, environment, { fetch: upstream.fetch, now: () => now });
}

async function assertSuccess(response) {
  assert.ok(response.ok, `Expected successful response, received ${response.status}`);
  assert.deepEqual(await response.json(), { ok: true });
}

async function assertFailure(response, status) {
  if (status !== undefined) assert.equal(response.status, status);
  assert.ok(response.status >= 400, `Expected failure, received ${response.status}`);
  const body = await response.json();
  assert.equal(body.ok, false);
  assert.equal(typeof body.error, 'string');
  assert.ok(body.error.length > 0);
  assert.deepEqual(Object.keys(body).sort(), ['error', 'ok']);
  assert.doesNotMatch(JSON.stringify(body), /re_test_server_secret|provider-private|contact-secret/);
  return body;
}

for (const path of ['/signup', '/signup/resend']) {
  test(`${path}: creates a contact in General using the existing property names and types`, async () => {
    const upstream = provider(json({ message: 'Contact not found' }, 404), json({ id: 'contact-secret' }, 201));
    const response = await invoke(request(signup, { path }), upstream);

    await assertSuccess(response);
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), origin);
    assert.equal(upstream.calls.length, 2);
    assert.equal(upstream.calls[0].url, 'https://api.resend.com/contacts/alex%2Bwhoop%40example.com');
    assert.equal(upstream.calls[0].method, 'GET');
    assert.equal(upstream.calls[1].url, 'https://api.resend.com/contacts');
    assert.equal(upstream.calls[1].method, 'POST');
    assert.deepEqual(upstream.calls[1].body, {
      email: 'alex+whoop@example.com',
      unsubscribed: false,
      properties: {
        name: 'Alex Pilot',
        testing_interest: '1',
        buy_interest: '0',
        note: 'I fly with a local club.',
        created_at: now.toISOString(),
      },
      segments: [{ id: segmentId }],
    });
    for (const call of upstream.calls) {
      assert.equal(call.headers.get('Authorization'), `Bearer ${env.RESEND_API_KEY}`);
    }
  });
}

test('existing unsubscribed contacts retain subscription status and their original signup date', async () => {
  const existing = {
    id: 'existing-contact',
    email: 'alex+whoop@example.com',
    unsubscribed: true,
    created_at: '2025-01-01T00:00:00.000Z',
    properties: { created_at: '2025-02-03T00:00:00.000Z', unrelated: 'keep this' },
  };
  const upstream = provider(json(existing), json({ id: existing.id }), json({ id: segmentId }, 201));
  const response = await invoke(request({ ...signup, testing_interest: false, buy_interest: true }), upstream);

  await assertSuccess(response);
  assert.equal(upstream.calls.length, 3);
  assert.equal(upstream.calls[1].url, 'https://api.resend.com/contacts/existing-contact');
  assert.equal(upstream.calls[1].method, 'PATCH');
  assert.deepEqual(upstream.calls[1].body, {
    properties: {
      name: signup.name,
      testing_interest: '0',
      buy_interest: '1',
      note: signup.note,
    },
  });
  assert.equal(upstream.calls[2].method, 'POST');
  assert.equal(upstream.calls[2].url, `https://api.resend.com/contacts/existing-contact/segments/${segmentId}`);
});

test('a concurrent create is recovered by looking up and updating the existing contact', async () => {
  const upstream = provider(
    json({ message: 'Not found' }, 404),
    json({ message: 'Contact exists' }, 409),
    json({ id: 'concurrent-contact', unsubscribed: true }),
    json({ id: 'concurrent-contact' }),
    json({ id: segmentId }, 201),
  );
  const response = await invoke(request(), upstream);

  await assertSuccess(response);
  assert.deepEqual(upstream.calls.map(call => call.method), ['GET', 'POST', 'GET', 'PATCH', 'POST']);
  assert.equal(upstream.calls[2].url, upstream.calls[0].url);
  assert.equal(upstream.calls[3].url, 'https://api.resend.com/contacts/concurrent-contact');
  assert.equal(Object.hasOwn(upstream.calls[3].body, 'unsubscribed'), false);
  assert.equal(Object.hasOwn(upstream.calls[3].body.properties, 'created_at'), false);
});

test('honeypot submissions succeed without contacting Resend', async () => {
  const upstream = provider();
  const response = await invoke(request({ ...signup, website: 'https://spam.example' }), upstream);
  await assertSuccess(response);
  assert.equal(upstream.calls.length, 0);
});

for (const requestOrigin of [origin, 'https://www.whooptag.co']) {
  test(`CORS preflight permits ${requestOrigin} without an API request`, async () => {
    const upstream = provider();
    const response = await invoke(request(undefined, {
      method: 'OPTIONS',
      requestOrigin,
      headers: { 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type' },
    }), upstream);
    assert.ok(response.ok);
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), requestOrigin);
    assert.match(response.headers.get('Access-Control-Allow-Methods') ?? '', /POST/);
    assert.match(response.headers.get('Access-Control-Allow-Headers') ?? '', /content-type/i);
    assert.equal(upstream.calls.length, 0);
  });
}

test('rejects an untrusted origin before calling Resend', async () => {
  const upstream = provider();
  const response = await invoke(request(signup, { requestOrigin: 'https://whooptag.co.evil.example' }), upstream);
  await assertFailure(response, 403);
  assert.notEqual(response.headers.get('Access-Control-Allow-Origin'), 'https://whooptag.co.evil.example');
  assert.equal(upstream.calls.length, 0);
});

test('ALLOWED_ORIGINS overrides the production origins for local development', async () => {
  const upstream = provider(json({}, 404), json({ id: 'new-contact' }, 201));
  const developmentEnv = { ...env, ALLOWED_ORIGINS: 'http://localhost:8080, http://127.0.0.1:8080' };
  const response = await invoke(request(signup, { requestOrigin: 'http://127.0.0.1:8080' }), upstream, developmentEnv);
  await assertSuccess(response);
  assert.equal(response.headers.get('Access-Control-Allow-Origin'), 'http://127.0.0.1:8080');

  const rejected = provider();
  await assertFailure(await invoke(request(), rejected, developmentEnv), 403);
  assert.equal(rejected.calls.length, 0);
});

test('rejects unsupported methods without calling Resend', async () => {
  const upstream = provider();
  await assertFailure(await invoke(request(undefined, { method: 'GET' }), upstream), 405);
  assert.equal(upstream.calls.length, 0);
});

const invalidPayloads = [
  ['missing name', { ...signup, name: undefined }],
  ['blank name', { ...signup, name: '   ' }],
  ['non-string name', { ...signup, name: { unexpected: true } }],
  ['oversized name', { ...signup, name: 'a'.repeat(101) }],
  ['missing email', { ...signup, email: undefined }],
  ['malformed email', { ...signup, email: 'not-an-email' }],
  ['non-string email', { ...signup, email: 12345 }],
  ['oversized email', { ...signup, email: `${'a'.repeat(310)}@example.com` }],
  ['string testing flag', { ...signup, testing_interest: 'true' }],
  ['numeric buying flag', { ...signup, buy_interest: 1 }],
  ['non-string note', { ...signup, note: ['text'] }],
  ['oversized note', { ...signup, note: 'a'.repeat(2001) }],
  ['null body', null],
  ['array body', [signup]],
];

for (const [label, payload] of invalidPayloads) {
  test(`rejects ${label} without creating or updating a contact`, async () => {
    const upstream = provider();
    const response = await invoke(request(payload), upstream);
    assert.ok(response.status >= 400 && response.status < 500);
    await assertFailure(response);
    assert.equal(upstream.calls.length, 0);
  });
}

test('rejects malformed JSON', async () => {
  const upstream = provider();
  const response = await invoke(request(undefined, { rawBody: '{invalid json' }), upstream);
  await assertFailure(response, 400);
  assert.equal(upstream.calls.length, 0);
});

test('rejects a request body over 16 KB even without a Content-Length header', async () => {
  const upstream = provider();
  const response = await invoke(request({ ...signup, ignored: 'x'.repeat(16 * 1024) }), upstream);
  await assertFailure(response, 413);
  assert.equal(upstream.calls.length, 0);
});

test('missing server credentials fail without contacting Resend', async () => {
  for (const incompleteEnv of [{ RESEND_SEGMENT_ID: segmentId }, { RESEND_API_KEY: env.RESEND_API_KEY }]) {
    const upstream = provider();
    await assertFailure(await invoke(request(), upstream, incompleteEnv));
    assert.equal(upstream.calls.length, 0);
  }
});

for (const [label, responses] of [
  ['lookup', [json({ message: 'provider-private' }, 401)]],
  ['create', [json({}, 404), json({ message: 'provider-private' }, 422)]],
  ['update', [json({ id: 'existing-contact' }), json({ message: 'provider-private' }, 500)]],
  ['segment assignment', [json({ id: 'existing-contact' }), json({ id: 'existing-contact' }), json({ message: 'provider-private' }, 500)]],
]) {
  test(`a Resend ${label} failure cannot appear as a successful signup`, async () => {
    const upstream = provider(...responses);
    await assertFailure(await invoke(request(), upstream));
    assert.equal(upstream.remaining(), 0);
  });
}

test('Resend rate limits become retryable 503 responses', async () => {
  const upstream = provider(json({ message: 'provider-private' }, 429, { 'Retry-After': '7' }));
  const response = await invoke(request(), upstream);
  await assertFailure(response, 503);
  assert.equal(response.headers.get('Retry-After'), '7');
});

test('a timed-out Resend request becomes a retryable 503 response', async () => {
  const upstream = provider(() => { throw new DOMException('provider-private timeout', 'TimeoutError'); });
  await assertFailure(await invoke(request(), upstream), 503);
});

test('unexpected network failures return a safe error instead of escaping the handler', async () => {
  const upstream = provider(() => { throw new TypeError('provider-private connection failure'); });
  await assertFailure(await invoke(request(), upstream));
});
