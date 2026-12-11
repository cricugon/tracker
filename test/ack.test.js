import net from 'node:net';
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { loadConfig } from '../src/config.js';
import { createRenderClient } from '../src/forwarding/renderClient.js';
import { createTcpServer } from '../src/tcp/server.js';
import { createMetrics } from '../src/metrics.js';
import { encodeImeiHandshake } from '../src/teltonika/imei.js';
import { verifyTrackerRequest } from '../render-integration/tracker-auth.js';
import { makeCodec8eFrame } from './helpers/fixture.js';

const silentLogger = { info() {}, warn() {}, error() {}, debug() {} };
const baseConfig = { maxAvlDataLength: 4096, tcpIdleTimeoutMs: 5000, allowedImeis: new Set(), logRawPackets: false };

async function startGateway(t, renderClient, config = baseConfig) {
  const metrics = createMetrics();
  const { server, sockets } = createTcpServer({ config, logger: silentLogger, metrics, renderClient });
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    return new Promise((resolve) => server.close(resolve));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, metrics };
}

async function exchange(server, { imei = '356000000000001', bytewise = false, responseLength = 5 } = {}) {
  const socket = net.createConnection({ port: server.address().port, host: '127.0.0.1' });
  await once(socket, 'connect');
  const replies = [];
  socket.on('data', (data) => replies.push(...data));
  const input = Buffer.concat([encodeImeiHandshake(imei), makeCodec8eFrame()]);
  if (bytewise) for (const byte of input) socket.write(Buffer.from([byte]));
  else socket.write(input);
  const deadline = Date.now() + 2000;
  while (replies.length < responseLength && !socket.destroyed && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  socket.destroy();
  return Buffer.from(replies);
}

test('Render acceptance produces ACK N even for bytewise TCP input', async (t) => {
  const { server, metrics } = await startGateway(t, { forward: async () => ({ ok: true, accepted: 1 }) });
  const reply = await exchange(server, { bytewise: true });
  assert.equal(reply.subarray(0, 1).toString('hex'), '01');
  assert.equal(reply.subarray(1, 5).readUInt32BE(), 1);
  assert.equal(metrics.packetsForwarded, 1);
});

test('Render failure never produces a positive ACK', async (t) => {
  const { server, metrics } = await startGateway(t, { forward: async () => { throw new Error('down'); } });
  const reply = await exchange(server);
  assert.equal(reply.subarray(0, 1).toString('hex'), '01');
  assert.equal(reply.subarray(1, 5).readUInt32BE(), 0);
  assert.equal(metrics.packetsForwarded, 0);
  assert.equal(metrics.renderErrors, 1);
});

test('routes TCP packets to their company with independent credentials and rejects unassigned devices', async (t) => {
  const budisaImei = '356000000000001';
  const otherImei = '356000000000002';
  const unassignedImei = '356000000000003';
  const budisaUrl = 'https://budisa.example/tracker';
  const otherUrl = 'https://other.example/telemetria';
  const config = loadConfig({
    NODE_ENV: 'production',
    ALLOWED_IMEIS: unassignedImei,
    TRACKER_COMPANIES: JSON.stringify([
      { id: 'budisa', url: budisaUrl, imeis: [budisaImei] },
      { id: 'other', url: otherUrl, imeis: [otherImei] },
    ]),
    TRACKER_SHARED_SECRET_BUDISA: 'budisa-test-secret',
    TRACKER_SHARED_SECRET_OTHER: 'other-test-secret',
    TRACKER_KEY_ID_OTHER: 'other-v1',
    RENDER_MAX_RETRIES: '1',
  });
  const posts = [];
  const renderClient = createRenderClient(config, { fetchImpl: async (url, request) => {
    posts.push({ url, request });
    return url === budisaUrl
      ? new Response('{"ok":true,"accepted":1}')
      : new Response('{"ok":false}', { status: 503 });
  } });
  const { server, metrics } = await startGateway(t, renderClient, config);
  const [budisaReply, otherReply, unassignedReply] = await Promise.all([
    exchange(server, { imei: budisaImei }),
    exchange(server, { imei: otherImei }),
    exchange(server, { imei: unassignedImei, responseLength: 1 }),
  ]);

  assert.equal(budisaReply.toString('hex'), '0100000001');
  assert.equal(otherReply.toString('hex'), '0100000000');
  assert.equal(unassignedReply.toString('hex'), '00');
  assert.equal(metrics.imeiRejected, 1);
  assert.deepEqual(posts.map(({ url }) => url).sort(), [budisaUrl, otherUrl, otherUrl]);
  for (const { url, request } of posts) {
    const isBudisa = url === budisaUrl;
    assert.equal(JSON.parse(request.body).device.imei, isBudisa ? budisaImei : otherImei);
    assert.equal(request.redirect, 'error');
    assert.ok(verifyTrackerRequest({ headers: request.headers, rawBody: Buffer.from(request.body) }, {
      secret: isBudisa ? 'budisa-test-secret' : 'other-test-secret',
      expectedKeyId: isBudisa ? 'gateway-v1' : 'other-v1',
    }));
  }
});

test('rejects invalid company configuration at startup', () => {
  const imei = '356000000000001';
  const budisa = { id: 'budisa', url: 'https://budisa.example/tracker', imeis: [imei] };
  const other = { id: 'other', url: 'https://other.example/tracker', imeis: [imei] };
  const env = { NODE_ENV: 'production', TRACKER_SHARED_SECRET_BUDISA: 'budisa-secret', TRACKER_SHARED_SECRET_OTHER: 'other-secret' };
  assert.throws(() => loadConfig({ ...env, TRACKER_COMPANIES: '{' }), /valid JSON/);
  assert.throws(() => loadConfig({ ...env, TRACKER_COMPANIES: JSON.stringify([budisa, other]) }), /duplicate IMEI/);
  assert.throws(() => loadConfig({ TRACKER_COMPANIES: JSON.stringify([budisa]) }), /TRACKER_SHARED_SECRET_BUDISA/);
  const httpRoute = { ...budisa, url: 'http://budisa.example/tracker' };
  assert.throws(() => loadConfig({ ...env, TRACKER_COMPANIES: JSON.stringify([httpRoute]) }), /must use HTTPS/);
});

