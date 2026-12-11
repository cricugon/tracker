import { setTimeout as delay } from 'node:timers/promises';
import { sha256Hex, signBody } from './signature.js';

export class RenderForwardError extends Error {
  constructor(message, options) { super(message, options); this.name = 'RenderForwardError'; }
}

export function createRenderClient(config, { fetchImpl = globalThis.fetch, logger } = {}) {
  if (typeof fetchImpl !== 'function') throw new TypeError('fetch implementation is required');

  async function confirmKaamDuplicate(payload, url, headers, id) {
    const lookup = new URL(url);
    lookup.pathname = `${lookup.pathname.replace(/\/$/, '')}/${id}`;
    const response = await fetchImpl(lookup.href, {
      method: 'GET',
      headers: { authorization: headers.authorization, accept: 'application/json' },
      signal: AbortSignal.timeout(config.renderTimeoutMs),
      redirect: 'error',
    });
    if (!response.ok) return false;
    const stored = await response.json().catch(() => null);
    let reading = stored?.json;
    if (typeof reading === 'string') {
      try { reading = JSON.parse(reading); }
      catch { return false; }
    }
    return stored?.id === id && reading?.device?.imei === payload.device.imei
      && reading?.packet?.packetId === payload.packet.packetId;
  }

  async function attempt(payload, destination, rawBody, kaamId) {
    const usesBearer = destination.auth === 'bearer';
    const headers = usesBearer
      ? { 'content-type': 'application/json', authorization: `Bearer ${destination.apiToken}` }
      : signBody(rawBody, { secret: destination.sharedSecret, keyId: destination.trackerKeyId });
    const response = await fetchImpl(destination.renderUrl, {
      method: 'POST', headers, body: rawBody, signal: AbortSignal.timeout(config.renderTimeoutMs),
      ...(config.routesByImei || usesBearer ? { redirect: 'error' } : {}),
    });
    if (usesBearer) {
      if (response.status === 409 && kaamId && await confirmKaamDuplicate(payload, destination.renderUrl, headers, kaamId)) {
        return { ok: true, accepted: payload.records.length };
      }
      if (!response.ok) {
        const remote = await response.json().catch(() => null);
        const code = remote?.error?.codigo ?? remote?.code;
        const traceId = response.headers.get('x-kaam-trace-id') ?? remote?.error?.idTrazabilidad;
        const error = new RenderForwardError(`Bearer destination returned HTTP ${response.status}`);
        error.httpStatus = response.status;
        if (typeof code === 'string' && /^[A-Z][A-Z_0-9]{0,63}$/.test(code)) error.remoteCode = code;
        if (typeof traceId === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(traceId)) {
          error.traceId = traceId;
        }
        throw error;
      }
      let body = null;
      if (response.headers.get('content-type')?.toLowerCase().includes('json')) {
        const text = await response.text();
        try { body = text.trim() ? JSON.parse(text) : null; }
        catch { throw new RenderForwardError('Bearer destination returned invalid JSON'); }
      }
      if (body?.correcto === false || body?.ok === false
        || (Object.hasOwn(body ?? {}, 'accepted') && body.accepted !== payload.records.length)) {
        throw new RenderForwardError('Bearer destination did not confirm the entire packet');
      }
      return body;
    }
    let body;
    try { body = await response.json(); } catch { throw new RenderForwardError(`Render returned non-JSON HTTP ${response.status}`); }
    if (!response.ok) throw new RenderForwardError(`Render returned HTTP ${response.status} (${body?.code || 'unknown'})`);
    if (body?.ok !== true || !Number.isInteger(body.accepted) || body.accepted !== payload.records.length) {
      throw new RenderForwardError('Render response did not confirm every record');
    }
    return body;
  }

  return {
    async forward(payload) {
      const destination = config.routesByImei ? config.routesByImei.get(payload.device?.imei) : config;
      if (!destination) throw new RenderForwardError('IMEI is not assigned to a company');
      const json = JSON.stringify(payload);
      let rawBody = json;
      let kaamId;
      if (destination.payloadFormat === 'kaam_json') {
        const digest = sha256Hex(`${payload.device.imei}:${payload.packet.packetId}`);
        // Keep client-generated IDs negative and stable across retries and TCP resends.
        kaamId = (-1n - (BigInt(`0x${digest.slice(0, 16)}`) >> 1n)).toString();
        rawBody = JSON.stringify({ id: kaamId, json });
      }
      let lastError;
      for (let attemptNumber = 0; attemptNumber <= config.renderMaxRetries; attemptNumber += 1) {
        try { return await attempt(payload, destination, rawBody, kaamId); } catch (error) {
          lastError = error;
          logger?.warn('render_forward_failed', {
            company: destination.company, payloadFormat: destination.payloadFormat ?? 'tracker',
            attempt: attemptNumber + 1, error: error.message,
            httpStatus: error.httpStatus, remoteCode: error.remoteCode, traceId: error.traceId,
          });
          if (attemptNumber < config.renderMaxRetries) await delay(100 * (2 ** attemptNumber));
        }
      }
      throw new RenderForwardError('Render forwarding exhausted retries', { cause: lastError });
    },
  };
}

