import type {
  MonitoringHealth,
  MonitoringLogQuery,
  MonitoringLogsResponse,
  MonitoringRange,
  MonitoringSummary,
} from '@/types/monitoring';

export const DEFAULT_MONITORING_COLLECTOR_URL = 'http://127.0.0.1:8787';
export const MONITORING_COLLECTOR_STORAGE_KEY = 'cpamc.monitoring.collectorUrl';

interface ConfigureCollectorPayload {
  apiBase: string;
  managementKey: string;
  autoStart?: boolean;
  enableUsageStatistics?: boolean;
}

interface PollResult {
  inserted: number;
  received: number;
  lastError: string | null;
}

const trimTrailingSlash = (value: string) => value.replace(/\/+$/, '');

export function normalizeCollectorUrl(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return DEFAULT_MONITORING_COLLECTOR_URL;
  if (/^https?:\/\//i.test(trimmed)) {
    return trimTrailingSlash(trimmed);
  }
  return trimTrailingSlash(`http://${trimmed}`);
}

export function readCollectorUrl(): string {
  if (typeof window === 'undefined') return DEFAULT_MONITORING_COLLECTOR_URL;
  return normalizeCollectorUrl(
    window.localStorage.getItem(MONITORING_COLLECTOR_STORAGE_KEY) ||
      DEFAULT_MONITORING_COLLECTOR_URL
  );
}

export function saveCollectorUrl(url: string): string {
  const normalized = normalizeCollectorUrl(url);
  if (typeof window !== 'undefined') {
    window.localStorage.setItem(MONITORING_COLLECTOR_STORAGE_KEY, normalized);
  }
  return normalized;
}

async function requestCollector<T>(
  collectorUrl: string,
  path: string,
  init?: RequestInit
): Promise<T> {
  const response = await fetch(`${normalizeCollectorUrl(collectorUrl)}${path}`, {
    ...init,
    headers: {
      Accept: 'application/json',
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers || {}),
    },
  });

  const text = await response.text();
  const data = text ? JSON.parse(text) : null;

  if (!response.ok) {
    const message =
      data && typeof data === 'object' && 'error' in data
        ? String((data as { error?: unknown }).error || response.statusText)
        : response.statusText;
    throw new Error(message);
  }

  return data as T;
}

const addQueryParam = (params: URLSearchParams, key: string, value: unknown) => {
  if (value === undefined || value === null || value === '') return;
  params.set(key, String(value));
};

export const monitoringApi = {
  configure: (collectorUrl: string, payload: ConfigureCollectorPayload) =>
    requestCollector<MonitoringHealth>(collectorUrl, '/api/monitoring/configure', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  health: (collectorUrl: string) =>
    requestCollector<MonitoringHealth>(collectorUrl, '/api/monitoring/health'),

  poll: (collectorUrl: string) =>
    requestCollector<PollResult>(collectorUrl, '/api/monitoring/poll', {
      method: 'POST',
    }),

  summary: (collectorUrl: string, range: MonitoringRange) =>
    requestCollector<MonitoringSummary>(
      collectorUrl,
      `/api/monitoring/summary?range=${encodeURIComponent(range)}`
    ),

  logs: (collectorUrl: string, query: MonitoringLogQuery) => {
    const params = new URLSearchParams();
    addQueryParam(params, 'range', query.range);
    addQueryParam(params, 'from', query.from);
    addQueryParam(params, 'to', query.to);
    addQueryParam(params, 'apiKey', query.apiKey);
    addQueryParam(params, 'provider', query.provider);
    addQueryParam(params, 'model', query.model);
    addQueryParam(params, 'source', query.source);
    addQueryParam(params, 'status', query.status);
    addQueryParam(params, 'offset', query.offset ?? 0);
    addQueryParam(params, 'limit', query.limit ?? 80);
    return requestCollector<MonitoringLogsResponse>(
      collectorUrl,
      `/api/monitoring/logs?${params.toString()}`
    );
  },
};
