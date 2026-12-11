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
const frutosUrl = 'https://coreplugin.nubekaam.dev/api/v1/sensorentidades/LecturaSensorica';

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

test('uses the Frutos envelope with existing settings and logs safe API error metadata', async () => {
  const config = loadConfig({
    ...fruitsEnv,
    TRACKER_API_TOKEN_FRUTOS: fakeToken,
    TRACKER_COMPANIES: JSON.stringify([{ id: 'frutos', url: frutosUrl, imeis: [fruitsImei], auth: 'bearer' }]),
  });
  const warnings = [];
  const traceId = 'c0ffee00-0000-4000-8000-0123456789ab';
  const client = createRenderClient(config, {
    logger: { warn: (...args) => warnings.push(args) },
    fetchImpl: async (url, request) => {
      assert.equal(url, frutosUrl);
      assert.equal(request.headers.authorization, `Bearer ${fakeToken}`);
      assert.equal(JSON.parse(request.body).json, JSON.stringify(fruitsPayload));
      return Response.json({ error: { codigo: 'VALIDACION', mensaje: fakeToken } }, {
        status: 400, headers: { 'x-kaam-trace-id': traceId },
      });
    },
  });
  await assert.rejects(() => client.forward(fruitsPayload), RenderForwardError);
  assert.deepEqual(warnings, [['render_forward_failed', {
    company: 'frutos', payloadFormat: 'kaam_json', attempt: 1,
    error: 'Bearer destination returned HTTP 400', httpStatus: 400, remoteCode: 'VALIDACION', traceId,
  }]]);
});

const kaamEnv = {
  ...fruitsEnv,
  TRACKER_API_TOKEN_FRUTOS: fakeToken,
  TRACKER_COMPANIES: JSON.stringify(JSON.parse(fruitsEnv.TRACKER_COMPANIES).map(
    (route) => ({ ...route, payloadFormat: 'kaam_json' }),
  )),
};

test('KAAM wraps the complete packet in a JSON string and keeps the int64 ID across TCP resends', async () => {
  const requests = [];
  const client = createRenderClient(loadConfig(kaamEnv), { fetchImpl: async (url, request) => {
    assert.equal(url, 'https://fruits.example/lecturas');
    assert.equal(request.method, 'POST');
    assert.equal(request.headers.authorization, `Bearer ${fakeToken}`);
    const body = JSON.parse(request.body);
    assert.deepEqual(Object.keys(body), ['id', 'json']);
    assert.match(body.id, /^-[0-9]+$/);
    assert.ok(BigInt(body.id) >= -(2n ** 63n));
    requests.push(body);
    return Response.json({ id: body.id }, { status: 201 });
  } });
  const resent = { ...fruitsPayload, packet: { ...fruitsPayload.packet, receivedAt: '2026-12-11T08:30:00Z' } };
  await client.forward(fruitsPayload);
  await client.forward(resent);
  assert.equal(requests[0].json, JSON.stringify(fruitsPayload));
  assert.equal(requests[1].json, JSON.stringify(resent));
  assert.equal(requests[0].id, requests[1].id);
});

test('KAAM confirms a conflict only when the stored reading matches the tracker packet', async () => {
  for (const samePacket of [true, false]) {
    let requestId;
    const client = createRenderClient(loadConfig(kaamEnv), { fetchImpl: async (url, request) => {
      assert.equal(request.headers.authorization, `Bearer ${fakeToken}`);
      if (request.method === 'POST') {
        requestId = JSON.parse(request.body).id;
        return new Response(null, { status: 409 });
      }
      assert.equal(request.method, 'GET');
      assert.equal(url, `https://fruits.example/lecturas/${requestId}`);
      const stored = samePacket ? fruitsPayload : { ...fruitsPayload, packet: { packetId: 'another-packet' } };
      return Response.json({ id: requestId, json: JSON.stringify(stored) });
    } });
    if (samePacket) assert.deepEqual(await client.forward(fruitsPayload), { ok: true, accepted: 2 });
    else await assert.rejects(() => client.forward(fruitsPayload), (error) => (
      error instanceof RenderForwardError && error.cause?.message === 'Bearer destination returned HTTP 409'
    ));
  }
});
