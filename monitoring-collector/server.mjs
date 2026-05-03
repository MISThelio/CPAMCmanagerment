import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const dataDir = process.env.CPAMC_MONITORING_DATA_DIR || path.join(rootDir, 'monitoring-data');
const dbPath = process.env.CPAMC_MONITORING_DB || path.join(dataDir, 'monitoring.sqlite');
const port = Number(process.env.CPAMC_COLLECTOR_PORT || 8787);
const defaultPollIntervalMs = Number(process.env.CPAMC_POLL_INTERVAL_MS || 2000);
const defaultBatchSize = Number(process.env.CPAMC_POLL_BATCH_SIZE || 200);

fs.mkdirSync(path.dirname(dbPath), { recursive: true });

const db = new DatabaseSync(dbPath);
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;

CREATE TABLE IF NOT EXISTS request_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dedupe_key TEXT NOT NULL UNIQUE,
  request_id TEXT,
  timestamp TEXT NOT NULL,
  ts_ms INTEGER NOT NULL,
  latency_ms INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT '',
  auth_index TEXT NOT NULL DEFAULT '',
  provider TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  endpoint TEXT NOT NULL DEFAULT '',
  auth_type TEXT NOT NULL DEFAULT '',
  api_key_hash TEXT NOT NULL DEFAULT '',
  api_key_masked TEXT NOT NULL DEFAULT '',
  failed INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens INTEGER NOT NULL DEFAULT 0,
  cached_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  raw_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_request_logs_ts ON request_logs(ts_ms DESC);
CREATE INDEX IF NOT EXISTS idx_request_logs_provider ON request_logs(provider);
CREATE INDEX IF NOT EXISTS idx_request_logs_model ON request_logs(model);
CREATE INDEX IF NOT EXISTS idx_request_logs_source ON request_logs(source);
CREATE INDEX IF NOT EXISTS idx_request_logs_api_key ON request_logs(api_key_masked);
CREATE INDEX IF NOT EXISTS idx_request_logs_failed ON request_logs(failed);
`);

const insertLog = db.prepare(`
INSERT OR IGNORE INTO request_logs (
  dedupe_key, request_id, timestamp, ts_ms, latency_ms, source, auth_index, provider, model,
  endpoint, auth_type, api_key_hash, api_key_masked, failed, input_tokens, output_tokens,
  reasoning_tokens, cached_tokens, total_tokens, raw_json
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);

const state = {
  apiBase: process.env.CPAMC_API_BASE || '',
  managementKey: process.env.CPAMC_MANAGEMENT_KEY || '',
  pollIntervalMs: defaultPollIntervalMs,
  batchSize: defaultBatchSize,
  timer: null,
  collecting: false,
  pollInFlight: false,
  lastPollAt: null,
  lastEventAt: null,
  lastError: null,
};

const clampNumber = (value, fallback, min, max) => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
};

const sha256 = (value) => createHash('sha256').update(value).digest('hex');

const toText = (value) => (value === undefined || value === null ? '' : String(value));

const toNumber = (value) => {
  const numberValue = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(numberValue) ? numberValue : 0;
};

const maskKey = (value) => {
  const text = toText(value).trim();
  if (!text) return '未提供';
  if (text.includes('...')) return text;
  if (text.length <= 8) return `${text.slice(0, 2)}***${text.slice(-2)}`;
  return `${text.slice(0, 4)}...${text.slice(-4)}`;
};

const normalizeApiBase = (value) => {
  const trimmed = toText(value).trim();
  if (!trimmed) return '';
  const withProtocol = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  const url = new URL(withProtocol);
  url.pathname = url.pathname.replace(/\/v0\/management\/?$/i, '').replace(/\/+$/, '');
  url.search = '';
  url.hash = '';
  return url.toString().replace(/\/$/, '');
};

const managementBase = (apiBase) => `${normalizeApiBase(apiBase)}/v0/management`;

const getWindow = (range) => {
  const now = new Date();
  const end = now.getTime();
  if (range === 'today') {
    const start = new Date(now);
    start.setHours(0, 0, 0, 0);
    return { startMs: start.getTime(), endMs: end };
  }
  const days = range === '14d' ? 14 : range === '30d' ? 30 : 7;
  return { startMs: end - days * 24 * 60 * 60 * 1000, endMs: end };
};

const formatDay = (timestamp) => {
  const date = new Date(timestamp);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};

const formatHour = (timestamp) => {
  const date = new Date(timestamp);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const hour = String(date.getHours()).padStart(2, '0');
  return `${year}-${month}-${day} ${hour}:00`;
};

const encodeCommand = (args) => {
  const parts = [`*${args.length}\r\n`];
  args.forEach((arg) => {
    const text = String(arg);
    const bytes = Buffer.byteLength(text);
    parts.push(`$${bytes}\r\n${text}\r\n`);
  });
  return Buffer.from(parts.join(''), 'utf8');
};

const readLine = (buffer, offset) => {
  const end = buffer.indexOf('\r\n', offset);
  if (end === -1) return null;
  return { line: buffer.slice(offset, end).toString('utf8'), nextOffset: end + 2 };
};

const tryParseResp = (buffer, offset = 0) => {
  if (offset >= buffer.length) return null;
  const prefix = String.fromCharCode(buffer[offset]);
  const line = readLine(buffer, offset + 1);
  if (!line) return null;

  if (prefix === '+') return { value: line.line, nextOffset: line.nextOffset };
  if (prefix === '-') throw new Error(line.line || 'RESP error');
  if (prefix === ':') return { value: Number(line.line), nextOffset: line.nextOffset };

  if (prefix === '$') {
    const length = Number(line.line);
    if (length === -1) return { value: null, nextOffset: line.nextOffset };
    const end = line.nextOffset + length;
    if (buffer.length < end + 2) return null;
    return {
      value: buffer.slice(line.nextOffset, end).toString('utf8'),
      nextOffset: end + 2,
    };
  }

  if (prefix === '*') {
    const count = Number(line.line);
    if (count === -1) return { value: null, nextOffset: line.nextOffset };
    const values = [];
    let cursor = line.nextOffset;
    for (let index = 0; index < count; index += 1) {
      const parsed = tryParseResp(buffer, cursor);
      if (!parsed) return null;
      values.push(parsed.value);
      cursor = parsed.nextOffset;
    }
    return { value: values, nextOffset: cursor };
  }

  throw new Error(`Unsupported RESP prefix: ${prefix}`);
};

const connectResp = (apiBase) =>
  new Promise((resolve, reject) => {
    const url = new URL(normalizeApiBase(apiBase));
    const isTls = url.protocol === 'https:';
    const socketOptions = {
      host: url.hostname,
      port: Number(url.port || (isTls ? 443 : 80)),
      timeout: 12000,
    };
    const socket = isTls
      ? tls.connect({
          ...socketOptions,
          servername: url.hostname,
          rejectUnauthorized: process.env.CPAMC_TLS_REJECT_UNAUTHORIZED !== 'false',
        })
      : net.connect(socketOptions);

    const cleanup = () => {
      socket.removeListener('connect', handleConnect);
      socket.removeListener('secureConnect', handleConnect);
      socket.removeListener('error', handleError);
      socket.removeListener('timeout', handleTimeout);
    };
    const handleConnect = () => {
      cleanup();
      resolve(socket);
    };
    const handleError = (error) => {
      cleanup();
      reject(error);
    };
    const handleTimeout = () => {
      cleanup();
      socket.destroy();
      reject(new Error('RESP connection timeout'));
    };

    socket.once(isTls ? 'secureConnect' : 'connect', handleConnect);
    socket.once('error', handleError);
    socket.once('timeout', handleTimeout);
  });

const sendRespCommand = (socket, args) =>
  new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error(`RESP command timeout: ${args[0]}`));
    }, 15000);
    const cleanup = () => {
      clearTimeout(timeout);
      socket.removeListener('data', handleData);
      socket.removeListener('error', handleError);
      socket.removeListener('close', handleClose);
    };
    const handleError = (error) => {
      cleanup();
      reject(error);
    };
    const handleClose = () => {
      cleanup();
      reject(new Error('RESP connection closed'));
    };
    const handleData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      try {
        const parsed = tryParseResp(buffer);
        if (!parsed) return;
        cleanup();
        resolve(parsed.value);
      } catch (error) {
        cleanup();
        reject(error);
      }
    };

    socket.on('data', handleData);
    socket.once('error', handleError);
    socket.once('close', handleClose);
    socket.write(encodeCommand(args));
  });

async function enableUsageStatistics(apiBase, managementKey) {
  const response = await fetch(`${managementBase(apiBase)}/usage-statistics-enabled`, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${managementKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ value: true }),
  });
  if (!response.ok) {
    throw new Error(`usage-statistics-enabled returned ${response.status}`);
  }
}

function normalizePayload(payload) {
  const tokens = payload && typeof payload.tokens === 'object' ? payload.tokens : {};
  const timestamp = toText(payload?.timestamp) || new Date().toISOString();
  const parsedTs = Date.parse(timestamp);
  const tsMs = Number.isFinite(parsedTs) ? parsedTs : Date.now();
  const apiKey = toText(payload?.api_key);
  const rawJson = JSON.stringify(payload);
  const requestId = toText(payload?.request_id);
  const dedupeSeed = requestId || rawJson;

  return {
    dedupeKey: sha256(dedupeSeed),
    requestId,
    timestamp: new Date(tsMs).toISOString(),
    tsMs,
    latencyMs: toNumber(payload?.latency_ms),
    source: toText(payload?.source),
    authIndex: toText(payload?.auth_index),
    provider: toText(payload?.provider),
    model: toText(payload?.model),
    endpoint: toText(payload?.endpoint),
    authType: toText(payload?.auth_type),
    apiKeyHash: apiKey ? sha256(apiKey).slice(0, 20) : '',
    apiKeyMasked: maskKey(apiKey),
    failed: payload?.failed ? 1 : 0,
    inputTokens: toNumber(tokens.input_tokens),
    outputTokens: toNumber(tokens.output_tokens),
    reasoningTokens: toNumber(tokens.reasoning_tokens),
    cachedTokens: toNumber(tokens.cached_tokens),
    totalTokens:
      toNumber(tokens.total_tokens) ||
      toNumber(tokens.input_tokens) +
        toNumber(tokens.output_tokens) +
        toNumber(tokens.reasoning_tokens) +
        toNumber(tokens.cached_tokens),
    rawJson,
  };
}

function insertPayload(payload) {
  const row = normalizePayload(payload);
  const result = insertLog.run(
    row.dedupeKey,
    row.requestId,
    row.timestamp,
    row.tsMs,
    row.latencyMs,
    row.source,
    row.authIndex,
    row.provider,
    row.model,
    row.endpoint,
    row.authType,
    row.apiKeyHash,
    row.apiKeyMasked,
    row.failed,
    row.inputTokens,
    row.outputTokens,
    row.reasoningTokens,
    row.cachedTokens,
    row.totalTokens,
    row.rawJson
  );
  return result.changes > 0;
}

async function pollOnce() {
  if (!state.apiBase || !state.managementKey) {
    throw new Error('Collector is not configured');
  }

  let socket = null;
  try {
    state.pollInFlight = true;
    socket = await connectResp(state.apiBase);
    await sendRespCommand(socket, ['AUTH', state.managementKey]);
    const response = await sendRespCommand(socket, ['LPOP', 'queue', String(state.batchSize)]);
    const items = Array.isArray(response) ? response : response ? [response] : [];
    let inserted = 0;

    items.forEach((item) => {
      if (typeof item !== 'string' || !item.trim()) return;
      const payload = JSON.parse(item);
      if (insertPayload(payload)) inserted += 1;
    });

    const now = new Date().toISOString();
    state.lastPollAt = now;
    if (inserted > 0) state.lastEventAt = now;
    state.lastError = null;
    return { received: items.length, inserted, lastError: null };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    state.lastError = message;
    throw error;
  } finally {
    state.pollInFlight = false;
    if (socket) socket.end();
  }
}

function stopCollector() {
  if (state.timer) {
    clearInterval(state.timer);
    state.timer = null;
  }
  state.collecting = false;
}

function startCollector() {
  stopCollector();
  state.collecting = true;
  state.timer = setInterval(() => {
    if (state.pollInFlight) return;
    pollOnce().catch(() => {
      // lastError is already recorded for the health endpoint.
    });
  }, state.pollIntervalMs);
  pollOnce().catch(() => {
    // Keep the interval alive; the UI will display the error.
  });
}

const rowToLogEntry = (row) => ({
  id: row.id,
  timestamp: row.timestamp,
  latencyMs: row.latency_ms,
  source: row.source,
  authIndex: row.auth_index,
  provider: row.provider,
  model: row.model,
  endpoint: row.endpoint,
  authType: row.auth_type,
  apiKeyMasked: row.api_key_masked,
  apiKeyHash: row.api_key_hash,
  failed: Boolean(row.failed),
  inputTokens: row.input_tokens,
  outputTokens: row.output_tokens,
  reasoningTokens: row.reasoning_tokens,
  cachedTokens: row.cached_tokens,
  totalTokens: row.total_tokens,
  requestId: row.request_id || '',
});

const getTotalRows = () => db.prepare('SELECT COUNT(*) AS total FROM request_logs').get().total;

function healthPayload() {
  return {
    ok: true,
    configured: Boolean(state.apiBase && state.managementKey),
    collecting: state.collecting,
    dbPath,
    totalRows: getTotalRows(),
    lastPollAt: state.lastPollAt,
    lastEventAt: state.lastEventAt,
    lastError: state.lastError,
    target: state.apiBase ? normalizeApiBase(state.apiBase) : null,
    pollIntervalMs: state.pollIntervalMs,
    batchSize: state.batchSize,
  };
}

function buildWhere(query) {
  const where = [];
  const params = [];

  if (query.startMs !== undefined) {
    where.push('ts_ms >= ?');
    params.push(query.startMs);
  }
  if (query.endMs !== undefined) {
    where.push('ts_ms <= ?');
    params.push(query.endMs);
  }
  if (query.apiKey && query.apiKey !== 'all') {
    where.push('api_key_masked = ?');
    params.push(query.apiKey);
  }
  if (query.provider && query.provider !== 'all') {
    where.push('provider = ?');
    params.push(query.provider);
  }
  if (query.model && query.model !== 'all') {
    where.push('model = ?');
    params.push(query.model);
  }
  if (query.source && query.source !== 'all') {
    where.push('source = ?');
    params.push(query.source);
  }
  if (query.status === 'success') {
    where.push('failed = 0');
  }
  if (query.status === 'failed') {
    where.push('failed = 1');
  }

  return {
    clause: where.length ? `WHERE ${where.join(' AND ')}` : '',
    params,
  };
}

function getRowsByWindow(startMs, endMs) {
  return db
    .prepare('SELECT * FROM request_logs WHERE ts_ms >= ? AND ts_ms <= ? ORDER BY ts_ms ASC, id ASC')
    .all(startMs, endMs);
}

function buildSummary(range) {
  const safeRange = ['today', '7d', '14d', '30d'].includes(range) ? range : 'today';
  const { startMs, endMs } = getWindow(safeRange);
  const rows = getRowsByWindow(startMs, endMs);
  const durationMinutes = Math.max(1, (endMs - startMs) / 60000);
  const durationDays = Math.max(1, (endMs - startMs) / 86400000);

  const kpis = rows.reduce(
    (acc, row) => {
      acc.totalRequests += 1;
      if (row.failed) acc.failedRequests += 1;
      else acc.successRequests += 1;
      acc.totalTokens += row.total_tokens;
      acc.inputTokens += row.input_tokens;
      acc.outputTokens += row.output_tokens;
      acc.reasoningTokens += row.reasoning_tokens;
      acc.cachedTokens += row.cached_tokens;
      return acc;
    },
    {
      totalRequests: 0,
      successRequests: 0,
      failedRequests: 0,
      successRate: 100,
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      cachedTokens: 0,
      avgTpm: 0,
      avgRpm: 0,
      avgRpd: 0,
    }
  );

  kpis.successRate =
    kpis.totalRequests > 0 ? (kpis.successRequests / kpis.totalRequests) * 100 : 100;
  kpis.avgTpm = kpis.totalTokens / durationMinutes;
  kpis.avgRpm = kpis.totalRequests / durationMinutes;
  kpis.avgRpd = kpis.totalRequests / durationDays;

  const models = new Map();
  const daily = new Map();
  const hourlyModels = new Map();
  const hourlyTokens = new Map();
  const channels = new Map();
  const failures = new Map();
  const filters = {
    apiKeys: new Set(),
    providers: new Set(),
    models: new Set(),
    sources: new Set(),
  };

  rows.forEach((row) => {
    const modelName = row.model || 'unknown';
    const providerName = row.provider || 'unknown';
    const sourceName = row.source || 'unknown';
    filters.apiKeys.add(row.api_key_masked);
    filters.providers.add(providerName);
    filters.models.add(modelName);
    filters.sources.add(sourceName);

    const model = models.get(modelName) || { model: modelName, requests: 0, totalTokens: 0 };
    model.requests += 1;
    model.totalTokens += row.total_tokens;
    models.set(modelName, model);

    const dayKey = formatDay(row.ts_ms);
    const day = daily.get(dayKey) || {
      date: dayKey,
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      cachedTokens: 0,
    };
    day.requests += 1;
    day.inputTokens += row.input_tokens;
    day.outputTokens += row.output_tokens;
    day.reasoningTokens += row.reasoning_tokens;
    day.cachedTokens += row.cached_tokens;
    daily.set(dayKey, day);

    const hourKey = formatHour(row.ts_ms);
    const hourlyModelKey = `${hourKey}|${modelName}`;
    const hourlyModel = hourlyModels.get(hourlyModelKey) || {
      hour: hourKey,
      model: modelName,
      requests: 0,
    };
    hourlyModel.requests += 1;
    hourlyModels.set(hourlyModelKey, hourlyModel);

    const hourlyToken = hourlyTokens.get(hourKey) || {
      hour: hourKey,
      inputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      cachedTokens: 0,
    };
    hourlyToken.inputTokens += row.input_tokens;
    hourlyToken.outputTokens += row.output_tokens;
    hourlyToken.reasoningTokens += row.reasoning_tokens;
    hourlyToken.cachedTokens += row.cached_tokens;
    hourlyTokens.set(hourKey, hourlyToken);

    const channelKey = `${sourceName}|${providerName}|${row.auth_index}|${row.api_key_hash}`;
    const channel = channels.get(channelKey) || {
      channelKey,
      source: sourceName,
      provider: providerName,
      authIndex: row.auth_index,
      apiKeyMasked: row.api_key_masked,
      requests: 0,
      success: 0,
      failed: 0,
      successRate: 100,
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      recentStatusSeed: [],
      lastRequestAt: null,
      models: new Map(),
    };
    channel.requests += 1;
    if (row.failed) channel.failed += 1;
    else channel.success += 1;
    channel.totalTokens += row.total_tokens;
    channel.inputTokens += row.input_tokens;
    channel.outputTokens += row.output_tokens;
    channel.recentStatusSeed.push({ tsMs: row.ts_ms, success: !row.failed });
    channel.lastRequestAt = row.timestamp;
    const channelModel = channel.models.get(modelName) || {
      model: modelName,
      requests: 0,
      success: 0,
      failed: 0,
      totalTokens: 0,
    };
    channelModel.requests += 1;
    if (row.failed) channelModel.failed += 1;
    else channelModel.success += 1;
    channelModel.totalTokens += row.total_tokens;
    channel.models.set(modelName, channelModel);
    channels.set(channelKey, channel);

    if (row.failed) {
      const failure = failures.get(channelKey) || {
        channelKey,
        source: sourceName,
        provider: providerName,
        authIndex: row.auth_index,
        apiKeyMasked: row.api_key_masked,
        failures: 0,
        lastFailureAt: null,
        modelSet: new Set(),
        requests: [],
      };
      failure.failures += 1;
      failure.lastFailureAt = row.timestamp;
      failure.modelSet.add(modelName);
      failure.requests.push({
        id: row.id,
        timestamp: row.timestamp,
        provider: providerName,
        model: modelName,
        endpoint: row.endpoint,
        source: sourceName,
        apiKeyMasked: row.api_key_masked,
        requestId: row.request_id || '',
      });
      failures.set(channelKey, failure);
    }
  });

  return {
    range: safeRange,
    windowStart: new Date(startMs).toISOString(),
    windowEnd: new Date(endMs).toISOString(),
    generatedAt: new Date().toISOString(),
    kpis,
    modelUsage: [...models.values()].sort((a, b) => b.requests - a.requests),
    dailyTrend: [...daily.values()].sort((a, b) => a.date.localeCompare(b.date)),
    hourlyModelRequests: [...hourlyModels.values()].sort((a, b) => a.hour.localeCompare(b.hour)),
    hourlyTokenUsage: [...hourlyTokens.values()].sort((a, b) => a.hour.localeCompare(b.hour)),
    channelStats: [...channels.values()]
      .map((channel) => ({
        channelKey: channel.channelKey,
        source: channel.source,
        provider: channel.provider,
        authIndex: channel.authIndex,
        apiKeyMasked: channel.apiKeyMasked,
        requests: channel.requests,
        success: channel.success,
        failed: channel.failed,
        successRate: channel.requests > 0 ? (channel.success / channel.requests) * 100 : 100,
        totalTokens: channel.totalTokens,
        inputTokens: channel.inputTokens,
        outputTokens: channel.outputTokens,
        recentStatuses: channel.recentStatusSeed
          .sort((a, b) => b.tsMs - a.tsMs)
          .slice(0, 10)
          .reverse()
          .map((item) => item.success),
        lastRequestAt: channel.lastRequestAt,
        models: [...channel.models.values()].sort((a, b) => b.requests - a.requests),
      }))
      .sort((a, b) => b.requests - a.requests),
    failureSources: [...failures.values()]
      .map((failure) => ({
        channelKey: failure.channelKey,
        source: failure.source,
        provider: failure.provider,
        authIndex: failure.authIndex,
        apiKeyMasked: failure.apiKeyMasked,
        failures: failure.failures,
        lastFailureAt: failure.lastFailureAt,
        models: [...failure.modelSet],
        requests: failure.requests.sort((a, b) => b.timestamp.localeCompare(a.timestamp)).slice(0, 50),
      }))
      .sort((a, b) => b.failures - a.failures),
    filters: {
      apiKeys: [...filters.apiKeys].sort(),
      providers: [...filters.providers].sort(),
      models: [...filters.models].sort(),
      sources: [...filters.sources].sort(),
    },
  };
}

function parseLogQuery(searchParams) {
  const range = searchParams.get('range') || 'today';
  let startMs;
  let endMs;

  if (range === 'custom') {
    const from = Date.parse(searchParams.get('from') || '');
    const to = Date.parse(searchParams.get('to') || '');
    if (Number.isFinite(from)) startMs = from;
    if (Number.isFinite(to)) endMs = to;
  } else {
    const window = getWindow(range);
    startMs = window.startMs;
    endMs = window.endMs;
  }

  return {
    startMs,
    endMs,
    apiKey: searchParams.get('apiKey') || undefined,
    provider: searchParams.get('provider') || undefined,
    model: searchParams.get('model') || undefined,
    source: searchParams.get('source') || undefined,
    status: searchParams.get('status') || 'all',
    offset: clampNumber(searchParams.get('offset'), 0, 0, 10_000_000),
    limit: clampNumber(searchParams.get('limit'), 80, 1, 500),
  };
}

function buildLogsResponse(searchParams) {
  const query = parseLogQuery(searchParams);
  const { clause, params } = buildWhere(query);
  const total = db.prepare(`SELECT COUNT(*) AS total FROM request_logs ${clause}`).get(...params)
    .total;
  const rows = db
    .prepare(
      `SELECT * FROM request_logs ${clause} ORDER BY ts_ms DESC, id DESC LIMIT ? OFFSET ?`
    )
    .all(...params, query.limit, query.offset)
    .map(rowToLogEntry);

  return {
    total,
    offset: query.offset,
    limit: query.limit,
    rows,
  };
}

const readBody = (request) =>
  new Promise((resolve, reject) => {
    let raw = '';
    request.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1024 * 1024) {
        reject(new Error('Request body too large'));
        request.destroy();
      }
    });
    request.on('end', () => {
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (error) {
        reject(error);
      }
    });
    request.on('error', reject);
  });

const sendJson = (response, statusCode, payload) => {
  response.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-Management-Key',
    'Cache-Control': 'no-store',
  });
  response.end(JSON.stringify(payload));
};

const server = http.createServer(async (request, response) => {
  if (!request.url) {
    sendJson(response, 404, { error: 'Not found' });
    return;
  }

  if (request.method === 'OPTIONS') {
    sendJson(response, 204, {});
    return;
  }

  const url = new URL(request.url, `http://${request.headers.host || '127.0.0.1'}`);

  try {
    if (request.method === 'GET' && url.pathname === '/api/monitoring/health') {
      sendJson(response, 200, healthPayload());
      return;
    }

    if (request.method === 'POST' && url.pathname === '/api/monitoring/configure') {
      const body = await readBody(request);
      const apiBase = normalizeApiBase(body.apiBase);
      const managementKey = toText(body.managementKey).trim();
      if (!apiBase || !managementKey) {
        sendJson(response, 400, { error: 'apiBase and managementKey are required' });
        return;
      }

      state.apiBase = apiBase;
      state.managementKey = managementKey;
      state.pollIntervalMs = clampNumber(body.pollIntervalMs, defaultPollIntervalMs, 500, 60000);
      state.batchSize = clampNumber(body.batchSize, defaultBatchSize, 1, 1000);

      if (body.enableUsageStatistics !== false) {
        await enableUsageStatistics(apiBase, managementKey);
      }
      if (body.autoStart !== false) startCollector();
      sendJson(response, 200, healthPayload());
      return;
    }

    if (request.method === 'POST' && url.pathname === '/api/monitoring/poll') {
      const result = await pollOnce();
      sendJson(response, 200, result);
      return;
    }

    if (request.method === 'GET' && url.pathname === '/api/monitoring/summary') {
      sendJson(response, 200, buildSummary(url.searchParams.get('range') || 'today'));
      return;
    }

    if (request.method === 'GET' && url.pathname === '/api/monitoring/logs') {
      sendJson(response, 200, buildLogsResponse(url.searchParams));
      return;
    }

    sendJson(response, 404, { error: 'Not found' });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    state.lastError = message;
    sendJson(response, 500, { error: message });
  }
});

server.listen(port, '127.0.0.1', () => {
  console.log(`Monitoring collector listening on http://127.0.0.1:${port}`);
  console.log(`SQLite database: ${dbPath}`);
  if (state.apiBase && state.managementKey) {
    startCollector();
  }
});

process.on('SIGINT', () => {
  stopCollector();
  db.close();
  process.exit(0);
});

process.on('SIGTERM', () => {
  stopCollector();
  db.close();
  process.exit(0);
});
