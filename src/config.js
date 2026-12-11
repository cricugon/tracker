import { validateImei } from './teltonika/imei.js';

const KAAM_READING_URL = 'https://coreplugin.nubekaam.dev/api/v1/sensorentidades/LecturaSensorica';

function integer(env, name, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = env[name];
  const value = raw === undefined || raw === '' ? fallback : Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function boolean(env, name, fallback = false) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  throw new Error(`${name} must be true or false`);
}

function loadDestination(env, { url, urlLabel, suffix = '', allowHttp, auth = 'hmac', payloadFormat }) {
  const parsedUrl = typeof url === 'string' && URL.canParse(url) ? new URL(url) : null;
  if (!parsedUrl || parsedUrl.username || parsedUrl.password || parsedUrl.hash) {
    throw new Error(`${urlLabel} must be an absolute URL without credentials or a fragment`);
  }
  if (parsedUrl.protocol !== 'https:' && !(allowHttp && parsedUrl.protocol === 'http:')) {
    throw new Error(`${urlLabel} must use HTTPS (local HTTP requires ALLOW_INSECURE_RENDER_URL=true outside production)`);
  }

  if (auth === 'bearer') {
    const tokenName = `TRACKER_API_TOKEN${suffix}`;
    const apiToken = env[tokenName]?.trim();
    if (!apiToken || apiToken === 'CHANGE_ME' || !/^[A-Za-z0-9._~+/-]+=*$/.test(apiToken)) {
      throw new Error(`${tokenName} must be configured with a Bearer token`);
    }
    const readingUrl = `${parsedUrl.origin}${parsedUrl.pathname.replace(/\/$/, '')}`;
    return {
      renderUrl: parsedUrl.href, auth, apiToken,
      payloadFormat: payloadFormat ?? (readingUrl === KAAM_READING_URL ? 'kaam_json' : 'tracker'),
    };
  }

  const secretName = `TRACKER_SHARED_SECRET${suffix}`;
  const sharedSecret = env[secretName];
  if (!sharedSecret?.trim() || sharedSecret.trim() === 'CHANGE_ME') {
    throw new Error(`${secretName} must be configured and must not be CHANGE_ME`);
  }
  return { renderUrl: parsedUrl.href, auth, sharedSecret, trackerKeyId: env[`TRACKER_KEY_ID${suffix}`] || 'gateway-v1' };
}

function loadCompanyRoutes(env, allowHttp) {
  let companies;
  try { companies = JSON.parse(env.TRACKER_COMPANIES); }
  catch { throw new Error('TRACKER_COMPANIES must be valid JSON'); }
  if (!Array.isArray(companies) || companies.length === 0) {
    throw new Error('TRACKER_COMPANIES must be a non-empty array of companies');
  }

  const routesByImei = new Map();
  const companyIds = new Set();
  for (const entry of companies) {
    const { id, url, imeis, auth = 'hmac', payloadFormat } = entry ?? {};
    if (typeof id !== 'string' || !/^[a-z][a-z0-9_]*$/.test(id)) {
      throw new Error('TRACKER_COMPANIES company id must start with a lowercase letter and use only lowercase letters, digits or underscores');
    }
    if (companyIds.has(id)) throw new Error(`TRACKER_COMPANIES has duplicate company id: ${id}`);
    companyIds.add(id);
    if (!Array.isArray(imeis) || !imeis.every(validateImei)) {
      throw new Error(`TRACKER_COMPANIES ${id}.imeis must be an array of IMEI strings (14–17 digits)`);
    }
    if (auth !== 'hmac' && auth !== 'bearer') {
      throw new Error(`TRACKER_COMPANIES ${id}.auth must be hmac or bearer`);
    }
    if (payloadFormat !== undefined && payloadFormat !== 'tracker' && !(payloadFormat === 'kaam_json' && auth === 'bearer')) {
      throw new Error(`TRACKER_COMPANIES ${id}.payloadFormat must be tracker, or kaam_json with bearer authentication`);
    }

    const destination = loadDestination(env, {
      url, urlLabel: `TRACKER_COMPANIES ${id}.url`, suffix: `_${id.toUpperCase()}`, allowHttp, auth, payloadFormat,
    });
    const route = Object.freeze({ ...destination, company: id });
    for (const imei of imeis) {
      if (routesByImei.has(imei)) {
        throw new Error(`TRACKER_COMPANIES has a duplicate IMEI in ${id} (already listed in ${routesByImei.get(imei).company})`);
      }
      routesByImei.set(imei, route);
    }
  }
  return routesByImei;
}

export function loadConfig(env = process.env) {
  const nodeEnv = env.NODE_ENV || 'development';
  const eyeSensorByteOrder = env.EYE_SENSOR_BYTE_ORDER || 'big';
  const allowInsecureRenderUrl = boolean(env, 'ALLOW_INSECURE_RENDER_URL');
  const allowHttp = nodeEnv !== 'production' && allowInsecureRenderUrl;
  if (!['big', 'little'].includes(eyeSensorByteOrder)) {
    throw new Error('EYE_SENSOR_BYTE_ORDER must be big or little');
  }

  const routesByImei = env.TRACKER_COMPANIES ? loadCompanyRoutes(env, allowHttp) : null;
  const destination = routesByImei ? {} : loadDestination(env, {
    url: env.RENDER_TRACKER_URL || 'https://budisa.onrender.com/tracker',
    urlLabel: 'RENDER_TRACKER_URL',
    allowHttp,
  });

  const allowedImeis = new Set(
    (env.ALLOWED_IMEIS || '').split(',').map((value) => value.trim()).filter(Boolean),
  );

  return Object.freeze({
    nodeEnv,
    tcpPort: integer(env, 'TCP_PORT', 5000, { min: 1, max: 65535 }),
    healthPort: integer(env, 'HEALTH_PORT', Number(env.PORT) || 3000, { min: 1, max: 65535 }),
    trackerModel: env.TRACKER_MODEL || 'FTC887',
    eyeSensorByteOrder,
    ...destination,
    routesByImei,
    allowedImeis,
    renderTimeoutMs: integer(env, 'RENDER_TIMEOUT_MS', 5000, { min: 100, max: 60000 }),
    renderMaxRetries: integer(env, 'RENDER_MAX_RETRIES', 2, { min: 0, max: 10 }),
    tcpIdleTimeoutMs: integer(env, 'TCP_IDLE_TIMEOUT_MS', 120000, { min: 1000 }),
    maxAvlDataLength: integer(env, 'MAX_AVL_DATA_LENGTH', 4096, { min: 64, max: 1048576 }),
    logLevel: env.LOG_LEVEL || 'info',
    logFullImei: boolean(env, 'LOG_FULL_IMEI'),
    logRawPackets: boolean(env, 'LOG_RAW_PACKETS'),
    allowInsecureRenderUrl,
  });
}
