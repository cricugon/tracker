import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.js';
import { createRenderClient, RenderForwardError } from '../src/forwarding/renderClient.js';

const config = {
  sharedSecret: '0123456789abcdef0123456789abcdef', trackerKeyId: 'gateway-v1',
  renderUrl: 'https://example.test/tracker', renderTimeoutMs: 1000, renderMaxRetries: 0,
};
const payload = { records: [{ eventId: 'x' }] };

test('accepts only a complete Render confirmation', async () => {
  const client = createRenderClient(config, { fetchImpl: async (_url, request) => {
    assert.match(request.headers['x-tracker-signature'], /^v1=[0-9a-f]{64}$/);
    return new Response(JSON.stringify({ ok: true, accepted: 1 }), { status: 200, headers: { 'content-type': 'application/json' } });
  } });
  assert.deepEqual(await client.forward(payload), { ok: true, accepted: 1 });
});

test('rejects HTTP failure or incomplete accepted count', async () => {
  const httpFailure = createRenderClient(config, { fetchImpl: async () => new Response('{"ok":false}', { status: 500 }) });
  await assert.rejects(() => httpFailure.forward(payload), RenderForwardError);
  const partial = createRenderClient(config, { fetchImpl: async () => new Response('{"ok":true,"accepted":0}', { status: 200 }) });
  await assert.rejects(() => partial.forward(payload), RenderForwardError);
});

const fruitsImei = '356000000000002';
const fruitsPayload = {
  schemaVersion: 1,
  device: { imei: fruitsImei },
  packet: { packetId: 'packet-1', recordCount: 2 },
  records: [{ io: { raw: { 10816: 244 } } }, { io: { raw: { 10832: 65511 } } }],
};
const fruitsEnv = {
  NODE_ENV: 'production',
  RENDER_MAX_RETRIES: '0',
  TRACKER_COMPANIES: JSON.stringify([
    { id: 'frutos', url: 'https://fruits.example/lecturas', imeis: [fruitsImei], auth: 'bearer' },
  ]),
};
const fakeToken = 'kaam_v1_test-only';

test('sends the entire company packet with a Bearer token and accepts an empty success response', async () => {
  assert.throws(() => loadConfig(fruitsEnv), /TRACKER_API_TOKEN_FRUTOS/);
  const bearerConfig = loadConfig({ ...fruitsEnv, TRACKER_API_TOKEN_FRUTOS: fakeToken });
  const client = createRenderClient(bearerConfig, { fetchImpl: async (url, request) => {
    assert.equal(url, 'https://fruits.example/lecturas');
    assert.equal(request.method, 'POST');
    assert.equal(request.redirect, 'error');
    assert.deepEqual(request.headers, { 'content-type': 'application/json', authorization: `Bearer ${fakeToken}` });
    assert.equal(request.body, JSON.stringify(fruitsPayload));
    return new Response(null, { status: 204 });
  } });
  assert.equal(await client.forward(fruitsPayload), null);
});

test('Bearer destination errors and partial acceptances fail forwarding', async () => {
  const bearerConfig = loadConfig({ ...fruitsEnv, TRACKER_API_TOKEN_FRUTOS: fakeToken });
  const success = createRenderClient(bearerConfig, { fetchImpl: async () => Response.json({ correcto: true }, { status: 201 }) });
  assert.deepEqual(await success.forward(fruitsPayload), { correcto: true });
  const responses = [
    new Response(null, { status: 401 }),
    Response.json({ correcto: false }),
    Response.json({ ok: true, accepted: 1 }),
  ];
  for (const response of responses) {
    const client = createRenderClient(bearerConfig, { fetchImpl: async () => response });
    await assert.rejects(() => client.forward(fruitsPayload), RenderForwardError);
  }
});
