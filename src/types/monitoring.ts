export type MonitoringRange = 'today' | '7d' | '14d' | '30d';

export type MonitoringLogRange = MonitoringRange | 'custom';

export type RequestStatusFilter = 'all' | 'success' | 'failed';

export interface MonitoringKpis {
  totalRequests: number;
  successRequests: number;
  failedRequests: number;
  successRate: number;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
  avgTpm: number;
  avgRpm: number;
  avgRpd: number;
}

export interface ModelUsageEntry {
  model: string;
  requests: number;
  totalTokens: number;
}

export interface DailyTrendPoint {
  date: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
}

export interface HourlyModelRequestPoint {
  hour: string;
  model: string;
  requests: number;
}

export interface HourlyTokenPoint {
  hour: string;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
}

export interface ChannelModelStat {
  model: string;
  requests: number;
  success: number;
  failed: number;
  totalTokens: number;
}

export interface ChannelStat {
  channelKey: string;
  source: string;
  provider: string;
  authIndex: string;
  apiKeyMasked: string;
  requests: number;
  success: number;
  failed: number;
  successRate: number;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  recentStatuses: boolean[];
  lastRequestAt: string | null;
  models: ChannelModelStat[];
}

export interface FailureRequestDetail {
  id: number;
  timestamp: string;
  provider: string;
  model: string;
  endpoint: string;
  source: string;
  apiKeyMasked: string;
  requestId: string;
}

export interface FailureSourceStat {
  channelKey: string;
  source: string;
  provider: string;
  authIndex: string;
  apiKeyMasked: string;
  failures: number;
  lastFailureAt: string | null;
  models: string[];
  requests: FailureRequestDetail[];
}

export interface MonitoringFilters {
  apiKeys: string[];
  providers: string[];
  models: string[];
  sources: string[];
}

export interface MonitoringSummary {
  range: MonitoringRange;
  windowStart: string;
  windowEnd: string;
  generatedAt: string;
  kpis: MonitoringKpis;
  modelUsage: ModelUsageEntry[];
  dailyTrend: DailyTrendPoint[];
  hourlyModelRequests: HourlyModelRequestPoint[];
  hourlyTokenUsage: HourlyTokenPoint[];
  channelStats: ChannelStat[];
  failureSources: FailureSourceStat[];
  filters: MonitoringFilters;
}

export interface MonitoringLogEntry {
  id: number;
  timestamp: string;
  latencyMs: number;
  source: string;
  authIndex: string;
  provider: string;
  model: string;
  endpoint: string;
  authType: string;
  apiKeyMasked: string;
  apiKeyHash: string;
  failed: boolean;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
  totalTokens: number;
  requestId: string;
}

export interface MonitoringLogsResponse {
  total: number;
  offset: number;
  limit: number;
  rows: MonitoringLogEntry[];
}

export interface MonitoringHealth {
  ok: boolean;
  configured: boolean;
  collecting: boolean;
  dbPath: string;
  totalRows: number;
  lastPollAt: string | null;
  lastEventAt: string | null;
  lastError: string | null;
  target: string | null;
  pollIntervalMs: number;
  batchSize: number;
}

export interface MonitoringLogQuery {
  range?: MonitoringLogRange;
  from?: string;
  to?: string;
  apiKey?: string;
  provider?: string;
  model?: string;
  source?: string;
  status?: RequestStatusFilter;
  offset?: number;
  limit?: number;
}
