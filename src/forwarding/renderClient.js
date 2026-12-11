import { setTimeout as delay } from 'node:timers/promises';
import { signBody } from './signature.js';

export class RenderForwardError extends Error {
  constructor(message, options) { super(message, options); this.name = 'RenderForwardError'; }
}

export function createRenderClient(config, { fetchImpl = globalThis.fetch, logger } = {}) {
  if (typeof fetchImpl !== 'function') throw new TypeError('fetch implementation is required');

  async function attempt(payload, destination) {
    const rawBody = JSON.stringify(payload);
    const usesBearer = destination.auth === 'bearer';
    const headers = usesBearer
      ? { 'content-type': 'application/json', authorization: `Bearer ${destination.apiToken}` }
      : signBody(rawBody, { secret: destination.sharedSecret, keyId: destination.trackerKeyId });
    const response = await fetchImpl(destination.renderUrl, {
      method: 'POST', headers, body: rawBody, signal: AbortSignal.timeout(config.renderTimeoutMs),
      ...(config.routesByImei || usesBearer ? { redirect: 'error' } : {}),
    });
    if (usesBearer) {
      if (!response.ok) throw new RenderForwardError(`Bearer destination returned HTTP ${response.status}`);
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
      let lastError;
      for (let attemptNumber = 0; attemptNumber <= config.renderMaxRetries; attemptNumber += 1) {
        try { return await attempt(payload, destination); } catch (error) {
          lastError = error;
          logger?.warn('render_forward_failed', { company: destination.company, attempt: attemptNumber + 1, error: error.message });
          if (attemptNumber < config.renderMaxRetries) await delay(100 * (2 ** attemptNumber));
        }
      }
      throw new RenderForwardError('Render forwarding exhausted retries', { cause: lastError });
    },
  };
}

