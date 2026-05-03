import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { UIEvent } from 'react';
import { providersApi } from '@/services/api/providers';
import {
  DEFAULT_MONITORING_COLLECTOR_URL,
  monitoringApi,
  readCollectorUrl,
  saveCollectorUrl,
} from '@/services/api/monitoring';
import { useAuthStore, useConfigStore, useNotificationStore } from '@/stores';
import type {
  ChannelStat,
  FailureSourceStat,
  MonitoringHealth,
  MonitoringLogEntry,
  MonitoringLogQuery,
  MonitoringLogRange,
  MonitoringLogsResponse,
  MonitoringRange,
  MonitoringSummary,
  RequestStatusFilter,
} from '@/types/monitoring';
import type { Config } from '@/types/config';
import styles from './MonitoringPage.module.scss';

const MAIN_RANGES: Array<{ value: MonitoringRange; label: string }> = [
  { value: 'today', label: '今天' },
  { value: '7d', label: '7 天' },
  { value: '14d', label: '14 天' },
  { value: '30d', label: '30 天' },
];

const LOG_RANGES: Array<{ value: MonitoringLogRange; label: string }> = [
  ...MAIN_RANGES,
  { value: 'custom', label: '自定义' },
];

const REFRESH_OPTIONS = [
  { value: 0, label: '手动刷新' },
  { value: 5, label: '5 秒' },
  { value: 10, label: '10 秒' },
  { value: 15, label: '15 秒' },
  { value: 30, label: '30 秒' },
  { value: 60, label: '60 秒' },
];

const HOUR_WINDOWS = [
  { value: 6, label: '最近 6 小时' },
  { value: 12, label: '最近 12 小时' },
  { value: 24, label: '最近 24 小时' },
  { value: 0, label: '全部' },
];

const ROW_HEIGHT = 58;
const LOG_VIEWPORT_HEIGHT = 560;
const LOG_LIMIT = 96;
const CHART_COLORS = ['#2f80ed', '#27ae60', '#f2994a', '#9b51e0', '#eb5757', '#00a7a7'];

const emptyLogs: MonitoringLogsResponse = {
  total: 0,
  offset: 0,
  limit: LOG_LIMIT,
  rows: [],
};

function formatNumber(value: number, maximumFractionDigits = 0) {
  return new Intl.NumberFormat('zh-CN', { maximumFractionDigits }).format(value);
}

function formatPercent(value: number) {
  return `${value.toFixed(1)}%`;
}

function formatDateTime(value: string | null) {
  if (!value) return '-';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString('zh-CN', { hour12: false });
}

function formatShortHour(value: string) {
  const date = new Date(value.replace(' ', 'T'));
  if (Number.isNaN(date.getTime())) return value.slice(-5);
  return `${String(date.getMonth() + 1).padStart(2, '0')}/${String(date.getDate()).padStart(
    2,
    '0'
  )} ${String(date.getHours()).padStart(2, '0')}:00`;
}

function maskKey(value: string) {
  const text = value.trim();
  if (!text) return '未提供';
  if (text.includes('...')) return text;
  if (text.length <= 8) return `${text.slice(0, 2)}***${text.slice(-2)}`;
  return `${text.slice(0, 4)}...${text.slice(-4)}`;
}

function normalizeProviderName(value: string) {
  const text = value.trim();
  if (!text) return 'Unknown';
  const map: Record<string, string> = {
    openai: 'OpenAI',
    gemini: 'Gemini',
    claude: 'Claude',
    codex: 'Codex',
    vertex: 'Vertex',
    ampcode: 'Ampcode',
  };
  return map[text.toLowerCase()] || text;
}

function buildProviderLabelMap(config: Config | null) {
  const labels = new Map<string, string>();
  config?.apiKeys?.forEach((key) => labels.set(maskKey(key), '代理 API Key'));
  config?.geminiApiKeys?.forEach((item, index) =>
    labels.set(maskKey(item.apiKey), `Gemini #${index + 1}`)
  );
  config?.codexApiKeys?.forEach((item, index) =>
    labels.set(maskKey(item.apiKey), `Codex #${index + 1}`)
  );
  config?.claudeApiKeys?.forEach((item, index) =>
    labels.set(maskKey(item.apiKey), `Claude #${index + 1}`)
  );
  config?.vertexApiKeys?.forEach((item, index) =>
    labels.set(maskKey(item.apiKey), `Vertex #${index + 1}`)
  );
  config?.openaiCompatibility?.forEach((provider) => {
    provider.apiKeyEntries?.forEach((entry, index) => {
      labels.set(maskKey(entry.apiKey), `${provider.name || 'OpenAI'} #${index + 1}`);
    });
  });
  return labels;
}

function statusLabel(status: boolean) {
  return status ? '成功' : '失败';
}

function logQueryKey(query: MonitoringLogQuery) {
  return JSON.stringify(query);
}

function EmptyChart({ label }: { label: string }) {
  return <div className={styles.emptyChart}>{label}</div>;
}

function KpiCard({
  label,
  value,
  sub,
  tone,
}: {
  label: string;
  value: string;
  sub: string;
  tone: 'blue' | 'green' | 'orange' | 'red' | 'teal' | 'violet';
}) {
  return (
    <div className={`${styles.kpiCard} ${styles[`tone${tone}`]}`}>
      <span className={styles.kpiLabel}>{label}</span>
      <strong>{value}</strong>
      <span className={styles.kpiSub}>{sub}</span>
    </div>
  );
}

function PieChart({
  data,
  metric,
}: {
  data: MonitoringSummary['modelUsage'];
  metric: 'requests' | 'tokens';
}) {
  const segments = useMemo(() => {
    const sorted = [...data].sort((a, b) =>
      metric === 'requests' ? b.requests - a.requests : b.totalTokens - a.totalTokens
    );
    const top = sorted.slice(0, 5);
    const rest = sorted.slice(5);
    const otherValue = rest.reduce(
      (total, item) => total + (metric === 'requests' ? item.requests : item.totalTokens),
      0
    );
    const base = top.map((item) => ({
      label: item.model,
      value: metric === 'requests' ? item.requests : item.totalTokens,
    }));
    return otherValue > 0 ? [...base, { label: '其他', value: otherValue }] : base;
  }, [data, metric]);

  const total = segments.reduce((sum, item) => sum + item.value, 0);
  if (total <= 0) return <EmptyChart label="暂无模型用量数据" />;

  let cursor = 0;
  const gradient = segments
    .map((item, index) => {
      const start = (cursor / total) * 100;
      cursor += item.value;
      const end = (cursor / total) * 100;
      const color = CHART_COLORS[index % CHART_COLORS.length];
      return `${color} ${start}% ${end}%`;
    })
    .join(', ');

  return (
    <div className={styles.pieWrap}>
      <div className={styles.pie} style={{ background: `conic-gradient(${gradient})` }}>
        <span>{formatNumber(total)}</span>
      </div>
      <div className={styles.legend}>
        {segments.map((item, index) => (
          <div className={styles.legendItem} key={item.label}>
            <span style={{ background: CHART_COLORS[index % CHART_COLORS.length] }} />
            <strong title={item.label}>{item.label}</strong>
            <em>{formatPercent((item.value / total) * 100)}</em>
          </div>
        ))}
      </div>
    </div>
  );
}

interface LineSeries {
  label: string;
  color: string;
  values: number[];
}

function LineChart({ labels, series }: { labels: string[]; series: LineSeries[] }) {
  const width = 720;
  const height = 260;
  const paddingX = 34;
  const paddingTop = 22;
  const paddingBottom = 36;
  const maxValue = Math.max(1, ...series.flatMap((item) => item.values));
  const usableWidth = width - paddingX * 2;
  const usableHeight = height - paddingTop - paddingBottom;

  if (labels.length === 0) return <EmptyChart label="暂无每日趋势数据" />;

  const getPoint = (value: number, index: number) => {
    const x = labels.length === 1 ? width / 2 : paddingX + (index / (labels.length - 1)) * usableWidth;
    const y = paddingTop + (1 - value / maxValue) * usableHeight;
    return `${x.toFixed(2)},${y.toFixed(2)}`;
  };

  return (
    <div className={styles.lineChartWrap}>
      <svg className={styles.lineChart} viewBox={`0 0 ${width} ${height}`} role="img">
        {[0, 0.25, 0.5, 0.75, 1].map((ratio) => {
          const y = paddingTop + ratio * usableHeight;
          return (
            <g key={ratio}>
              <line x1={paddingX} x2={width - paddingX} y1={y} y2={y} />
              <text x={8} y={y + 4}>
                {formatNumber(maxValue * (1 - ratio))}
              </text>
            </g>
          );
        })}
        {series.map((item) => (
          <polyline
            key={item.label}
            points={item.values.map((value, index) => getPoint(value, index)).join(' ')}
            stroke={item.color}
          />
        ))}
        {labels.map((label, index) => {
          const x = labels.length === 1 ? width / 2 : paddingX + (index / (labels.length - 1)) * usableWidth;
          return (
            <text key={label} x={x} y={height - 10} textAnchor="middle">
              {label.slice(5)}
            </text>
          );
        })}
      </svg>
      <div className={styles.inlineLegend}>
        {series.map((item) => (
          <span key={item.label}>
            <i style={{ background: item.color }} />
            {item.label}
          </span>
        ))}
      </div>
    </div>
  );
}

function StackedBars({
  labels,
  series,
  empty,
}: {
  labels: string[];
  series: Array<{ label: string; color: string; values: number[] }>;
  empty: string;
}) {
  const totals = labels.map((_, index) =>
    series.reduce((sum, item) => sum + (item.values[index] || 0), 0)
  );
  const max = Math.max(1, ...totals);

  if (!labels.length || totals.every((item) => item === 0)) return <EmptyChart label={empty} />;

  return (
    <div className={styles.stackedChart}>
      <div className={styles.stackedPlot}>
        {labels.map((label, index) => {
          const total = totals[index] || 0;
          return (
            <div className={styles.stackedColumn} key={label}>
              <div className={styles.stackedBar} style={{ height: `${Math.max(4, (total / max) * 100)}%` }}>
                {series.map((item) => {
                  const value = item.values[index] || 0;
                  if (value <= 0) return null;
                  return (
                    <span
                      key={item.label}
                      title={`${item.label}: ${formatNumber(value)}`}
                      style={{ height: `${(value / total) * 100}%`, background: item.color }}
                    />
                  );
                })}
              </div>
              <em>{formatShortHour(label)}</em>
            </div>
          );
        })}
      </div>
      <div className={styles.inlineLegend}>
        {series.map((item) => (
          <span key={item.label}>
            <i style={{ background: item.color }} />
            {item.label}
          </span>
        ))}
      </div>
    </div>
  );
}

function RecentStatusBar({ statuses }: { statuses: boolean[] }) {
  const padded = [...Array.from({ length: Math.max(0, 10 - statuses.length) }, () => null), ...statuses];
  return (
    <div className={styles.statusTrail}>
      {padded.map((status, index) => (
        <span
          className={
            status === null ? styles.statusIdle : status ? styles.statusSuccess : styles.statusFailed
          }
          key={`${String(status)}-${index}`}
          title={status === null ? '无请求' : statusLabel(status)}
        />
      ))}
    </div>
  );
}

function useProviderLabels(config: Config | null) {
  return useMemo(() => buildProviderLabelMap(config), [config]);
}

export function MonitoringPage() {
  const apiBase = useAuthStore((state) => state.apiBase);
  const managementKey = useAuthStore((state) => state.managementKey);
  const connectionStatus = useAuthStore((state) => state.connectionStatus);
  const config = useConfigStore((state) => state.config);
  const fetchConfig = useConfigStore((state) => state.fetchConfig);
  const { showNotification } = useNotificationStore();
  const providerLabels = useProviderLabels(config);

  const [range, setRange] = useState<MonitoringRange>('today');
  const [distributionMetric, setDistributionMetric] = useState<'requests' | 'tokens'>('requests');
  const [hourWindow, setHourWindow] = useState(24);
  const [collectorUrl, setCollectorUrl] = useState(readCollectorUrl);
  const [collectorDraft, setCollectorDraft] = useState(collectorUrl);
  const [health, setHealth] = useState<MonitoringHealth | null>(null);
  const [summary, setSummary] = useState<MonitoringSummary | null>(null);
  const [summaryLoading, setSummaryLoading] = useState(false);
  const [summaryError, setSummaryError] = useState<string | null>(null);

  const [channelFilter, setChannelFilter] = useState('all');
  const [channelModelFilter, setChannelModelFilter] = useState('all');
  const [channelStatusFilter, setChannelStatusFilter] = useState<RequestStatusFilter>('all');
  const [expandedChannels, setExpandedChannels] = useState<Set<string>>(() => new Set());
  const [expandedFailures, setExpandedFailures] = useState<Set<string>>(() => new Set());

  const [logRange, setLogRange] = useState<MonitoringLogRange>('today');
  const [logCustomFrom, setLogCustomFrom] = useState('');
  const [logCustomTo, setLogCustomTo] = useState('');
  const [logApiKey, setLogApiKey] = useState('all');
  const [logProvider, setLogProvider] = useState('all');
  const [logModel, setLogModel] = useState('all');
  const [logSource, setLogSource] = useState('all');
  const [logStatus, setLogStatus] = useState<RequestStatusFilter>('all');
  const [refreshSeconds, setRefreshSeconds] = useState(0);
  const [countdown, setCountdown] = useState(0);
  const [logsResponse, setLogsResponse] = useState<MonitoringLogsResponse>(emptyLogs);
  const [logsLoading, setLogsLoading] = useState(false);
  const [logsError, setLogsError] = useState<string | null>(null);
  const [logOffset, setLogOffset] = useState(0);
  const viewportRef = useRef<HTMLDivElement | null>(null);

  const configureCollector = useCallback(async () => {
    if (connectionStatus !== 'connected' || !apiBase || !managementKey) {
      throw new Error('请先连接 CLI Proxy API 管理端');
    }
    return monitoringApi.configure(collectorUrl, {
      apiBase,
      managementKey,
      autoStart: true,
      enableUsageStatistics: true,
    });
  }, [apiBase, collectorUrl, connectionStatus, managementKey]);

  const refreshSummary = useCallback(async () => {
    setSummaryLoading(true);
    setSummaryError(null);
    try {
      const nextHealth = await configureCollector();
      setHealth(nextHealth);
      const nextSummary = await monitoringApi.summary(collectorUrl, range);
      setSummary(nextSummary);
    } catch (error) {
      const message = error instanceof Error ? error.message : '监控数据加载失败';
      setSummaryError(message);
    } finally {
      setSummaryLoading(false);
    }
  }, [collectorUrl, configureCollector, range]);

  const baseLogQuery = useMemo<MonitoringLogQuery>(() => {
    const query: MonitoringLogQuery = {
      range: logRange,
      apiKey: logApiKey,
      provider: logProvider,
      model: logModel,
      source: logSource,
      status: logStatus,
    };
    if (logRange === 'custom') {
      query.from = logCustomFrom ? new Date(logCustomFrom).toISOString() : undefined;
      query.to = logCustomTo ? new Date(logCustomTo).toISOString() : undefined;
    }
    return query;
  }, [
    logApiKey,
    logCustomFrom,
    logCustomTo,
    logModel,
    logOffset,
    logProvider,
    logRange,
    logSource,
    logStatus,
  ]);

  const refreshLogs = useCallback(
    async (offset = 0) => {
      setLogsLoading(true);
      setLogsError(null);
      try {
        const query = { ...baseLogQuery, offset, limit: LOG_LIMIT };
        const response = await monitoringApi.logs(collectorUrl, query);
        setLogsResponse(response);
        setLogOffset(response.offset);
      } catch (error) {
        const message = error instanceof Error ? error.message : '请求日志加载失败';
        setLogsError(message);
      } finally {
        setLogsLoading(false);
      }
    },
    [baseLogQuery, collectorUrl]
  );

  useEffect(() => {
    refreshSummary();
  }, [refreshSummary]);

  const filterKey = useMemo(() => {
    return logQueryKey(baseLogQuery);
  }, [baseLogQuery]);

  useEffect(() => {
    setLogOffset(0);
    viewportRef.current?.scrollTo({ top: 0 });
    refreshLogs(0);
  }, [filterKey, refreshLogs]);

  useEffect(() => {
    if (refreshSeconds <= 0) {
      setCountdown(0);
      return undefined;
    }
    setCountdown(refreshSeconds);
    const timer = window.setInterval(() => {
      setCountdown((value) => {
        if (value <= 1) {
          refreshSummary();
          refreshLogs(0);
          return refreshSeconds;
        }
        return value - 1;
      });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [refreshLogs, refreshSeconds, refreshSummary]);

  const saveCollector = useCallback(() => {
    const normalized = saveCollectorUrl(collectorDraft || DEFAULT_MONITORING_COLLECTOR_URL);
    setCollectorUrl(normalized);
    setCollectorDraft(normalized);
    showNotification('监控采集服务地址已保存', 'success');
  }, [collectorDraft, showNotification]);

  const pollNow = useCallback(async () => {
    try {
      await configureCollector();
      const result = await monitoringApi.poll(collectorUrl);
      showNotification(`已采集 ${formatNumber(result.inserted)} 条新记录`, 'success');
      await Promise.all([refreshSummary(), refreshLogs(0)]);
    } catch (error) {
      const message = error instanceof Error ? error.message : '手动采集失败';
      showNotification(message, 'error');
    }
  }, [collectorUrl, configureCollector, refreshLogs, refreshSummary, showNotification]);

  const filteredChannels = useMemo(() => {
    const list = summary?.channelStats || [];
    return list.filter((channel) => {
      if (channelFilter !== 'all' && channel.channelKey !== channelFilter) return false;
      if (
        channelModelFilter !== 'all' &&
        !channel.models.some((model) => model.model === channelModelFilter)
      ) {
        return false;
      }
      if (channelStatusFilter === 'success' && channel.failed > 0) return false;
      if (channelStatusFilter === 'failed' && channel.failed === 0) return false;
      return true;
    });
  }, [channelFilter, channelModelFilter, channelStatusFilter, summary?.channelStats]);

  const dailySeries = useMemo(() => {
    const rows = summary?.dailyTrend || [];
    return {
      labels: rows.map((item) => item.date),
      series: [
        { label: '请求数', color: '#2f80ed', values: rows.map((item) => item.requests) },
        { label: '输入 Token', color: '#27ae60', values: rows.map((item) => item.inputTokens) },
        { label: '输出 Token', color: '#f2994a', values: rows.map((item) => item.outputTokens) },
        { label: '思考 Token', color: '#9b51e0', values: rows.map((item) => item.reasoningTokens) },
        { label: '缓存 Token', color: '#00a7a7', values: rows.map((item) => item.cachedTokens) },
      ],
    };
  }, [summary?.dailyTrend]);

  const hourlyModelChart = useMemo(() => {
    const rows = summary?.hourlyModelRequests || [];
    const cutoff = hourWindow > 0 ? Date.now() - hourWindow * 60 * 60 * 1000 : 0;
    const filtered = rows.filter((item) => {
      if (!cutoff) return true;
      const value = new Date(item.hour.replace(' ', 'T')).getTime();
      return Number.isFinite(value) && value >= cutoff;
    });
    const labels = [...new Set(filtered.map((item) => item.hour))].sort();
    const modelTotals = new Map<string, number>();
    filtered.forEach((item) => modelTotals.set(item.model, (modelTotals.get(item.model) || 0) + item.requests));
    const models = [...modelTotals.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([model]) => model);
    const series = models.map((model, index) => ({
      label: model,
      color: CHART_COLORS[index % CHART_COLORS.length],
      values: labels.map((label) =>
        filtered
          .filter((item) => item.hour === label && item.model === model)
          .reduce((sum, item) => sum + item.requests, 0)
      ),
    }));
    return { labels, series };
  }, [hourWindow, summary?.hourlyModelRequests]);

  const hourlyTokenChart = useMemo(() => {
    const rows = summary?.hourlyTokenUsage || [];
    const cutoff = hourWindow > 0 ? Date.now() - hourWindow * 60 * 60 * 1000 : 0;
    const filtered = rows.filter((item) => {
      if (!cutoff) return true;
      const value = new Date(item.hour.replace(' ', 'T')).getTime();
      return Number.isFinite(value) && value >= cutoff;
    });
    const labels = filtered.map((item) => item.hour);
    return {
      labels,
      series: [
        { label: '输入 Token', color: '#27ae60', values: filtered.map((item) => item.inputTokens) },
        { label: '输出 Token', color: '#f2994a', values: filtered.map((item) => item.outputTokens) },
        { label: '思考 Token', color: '#9b51e0', values: filtered.map((item) => item.reasoningTokens) },
        { label: '缓存 Token', color: '#00a7a7', values: filtered.map((item) => item.cachedTokens) },
      ],
    };
  }, [hourWindow, summary?.hourlyTokenUsage]);

  const resolveProviderLabel = useCallback(
    (entry: { apiKeyMasked: string; provider: string }) =>
      providerLabels.get(entry.apiKeyMasked) || normalizeProviderName(entry.provider),
    [providerLabels]
  );

  const toggleChannel = useCallback((key: string) => {
    setExpandedChannels((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const toggleFailure = useCallback((key: string) => {
    setExpandedFailures((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const handleLogScroll = useCallback(
    (event: UIEvent<HTMLDivElement>) => {
      const nextOffset = Math.max(0, Math.floor(event.currentTarget.scrollTop / ROW_HEIGHT) - 8);
      if (Math.abs(nextOffset - logOffset) >= 12) {
        refreshLogs(nextOffset);
      }
    },
    [logOffset, refreshLogs]
  );

  const disableModel = useCallback(
    async (row: MonitoringLogEntry) => {
      const model = row.model.trim();
      if (!model) {
        showNotification('当前日志没有模型名称，无法禁用', 'warning');
        return;
      }
      const hint = `${row.provider} ${row.source}`.toLowerCase();
      const findIndex = <T extends { authIndex?: string; apiKey?: string }>(items: T[]) => {
        const byAuthIndex = row.authIndex
          ? items.findIndex((item) => item.authIndex === row.authIndex)
          : -1;
        if (byAuthIndex >= 0) return byAuthIndex;
        const numericIndex = Number(row.authIndex);
        if (Number.isInteger(numericIndex) && numericIndex >= 0 && numericIndex < items.length) {
          return numericIndex;
        }
        return -1;
      };
      const appendModel = <T extends { excludedModels?: string[] }>(item: T) => ({
        ...item,
        excludedModels: [...new Set([...(item.excludedModels || []), model])],
      });

      try {
        if (hint.includes('gemini')) {
          const items = await providersApi.getGeminiKeys();
          const index = findIndex(items);
          if (index < 0) throw new Error('未能匹配 Gemini 渠道，请到 AI 提供商页面手动加入排除模型。');
          await providersApi.updateGeminiKey(index, appendModel(items[index]));
        } else if (hint.includes('codex')) {
          const items = await providersApi.getCodexConfigs();
          const index = findIndex(items);
          if (index < 0) throw new Error('未能匹配 Codex 渠道，请到 AI 提供商页面手动加入排除模型。');
          await providersApi.updateCodexConfig(index, appendModel(items[index]));
        } else if (hint.includes('claude')) {
          const items = await providersApi.getClaudeConfigs();
          const index = findIndex(items);
          if (index < 0) throw new Error('未能匹配 Claude 渠道，请到 AI 提供商页面手动加入排除模型。');
          await providersApi.updateClaudeConfig(index, appendModel(items[index]));
        } else if (hint.includes('vertex')) {
          const items = await providersApi.getVertexConfigs();
          const index = findIndex(items);
          if (index < 0) throw new Error('未能匹配 Vertex 渠道，请到 AI 提供商页面手动加入排除模型。');
          await providersApi.updateVertexConfig(index, appendModel(items[index]));
        } else {
          throw new Error('此渠道类型暂不支持一键禁用模型，请在 AI 提供商配置中手动调整模型列表。');
        }
        await fetchConfig(undefined, true);
        showNotification(`已将 ${model} 加入该渠道的排除模型`, 'success');
      } catch (error) {
        const message = error instanceof Error ? error.message : '禁用模型失败';
        showNotification(message, 'warning');
      }
    },
    [fetchConfig, showNotification]
  );

  const logs = logsResponse.rows;
  const visibleStart = logsResponse.total === 0 ? 0 : logsResponse.offset + 1;
  const visibleEnd = Math.min(logsResponse.total, logsResponse.offset + logs.length);
  const totalHeight = logsResponse.total * ROW_HEIGHT;

  return (
    <div className={styles.monitoring}>
      <section className={styles.header}>
        <div>
          <span className={styles.eyebrow}>Monitoring Center</span>
          <h1>监控中心</h1>
          <p>
            通过官方 RESP 用量队列采集单次请求记录，并写入本地 SQLite。CLI Proxy API
            主程序重启后，已采集的统计数据仍会保留。
          </p>
        </div>
        <div className={styles.headerActions}>
          <select value={range} onChange={(event) => setRange(event.target.value as MonitoringRange)}>
            {MAIN_RANGES.map((item) => (
              <option key={item.value} value={item.value}>
                {item.label}
              </option>
            ))}
          </select>
          <button type="button" onClick={pollNow}>
            手动采集
          </button>
          <button type="button" onClick={refreshSummary}>
            刷新概览
          </button>
        </div>
      </section>

      <section className={styles.notice}>
        <strong>采集状态</strong>
        <span className={health?.collecting ? styles.badgeSuccess : styles.badgeWarning}>
          {health?.collecting ? '采集中' : '未采集'}
        </span>
        <span>记录数 {formatNumber(health?.totalRows || 0)}</span>
        <span>最近采集 {formatDateTime(health?.lastPollAt || null)}</span>
        {health?.lastError || summaryError ? (
          <em>{health?.lastError || summaryError}</em>
        ) : (
          <em>需先通过 API 产生请求，监控中心才会出现统计数据。</em>
        )}
      </section>

      <section className={styles.collectorPanel}>
        <label>
          采集服务地址
          <input
            value={collectorDraft}
            onChange={(event) => setCollectorDraft(event.target.value)}
            placeholder={DEFAULT_MONITORING_COLLECTOR_URL}
          />
        </label>
        <button type="button" onClick={saveCollector}>
          保存地址
        </button>
        <span>数据库：{health?.dbPath || '启动 npm run collector 后显示'}</span>
      </section>

      <section className={styles.kpiGrid} aria-busy={summaryLoading}>
        <KpiCard
          label="请求数"
          value={formatNumber(summary?.kpis.totalRequests || 0)}
          sub={`成功 ${formatNumber(summary?.kpis.successRequests || 0)} / 失败 ${formatNumber(
            summary?.kpis.failedRequests || 0
          )} / 成功率 ${formatPercent(summary?.kpis.successRate || 100)}`}
          tone="blue"
        />
        <KpiCard
          label="Token 数"
          value={formatNumber(summary?.kpis.totalTokens || 0)}
          sub={`输入 ${formatNumber(summary?.kpis.inputTokens || 0)} / 输出 ${formatNumber(
            summary?.kpis.outputTokens || 0
          )}`}
          tone="green"
        />
        <KpiCard
          label="平均 TPM"
          value={formatNumber(summary?.kpis.avgTpm || 0, 1)}
          sub="所选时间范围内每分钟 Token"
          tone="orange"
        />
        <KpiCard
          label="平均 RPM"
          value={formatNumber(summary?.kpis.avgRpm || 0, 2)}
          sub="所选时间范围内每分钟请求"
          tone="teal"
        />
        <KpiCard
          label="日均 RPD"
          value={formatNumber(summary?.kpis.avgRpd || 0, 1)}
          sub="按当前时间窗口折算"
          tone="violet"
        />
        <KpiCard
          label="失败请求"
          value={formatNumber(summary?.kpis.failedRequests || 0)}
          sub="用于定位异常渠道与模型"
          tone="red"
        />
      </section>

      <section className={styles.gridTwo}>
        <div className={styles.panel}>
          <div className={styles.panelHeader}>
            <div>
              <h2>模型用量分布</h2>
              <p>按请求数或 Token 数查看模型占比</p>
            </div>
            <select
              value={distributionMetric}
              onChange={(event) => setDistributionMetric(event.target.value as 'requests' | 'tokens')}
            >
              <option value="requests">请求数</option>
              <option value="tokens">Token 数</option>
            </select>
          </div>
          <PieChart data={summary?.modelUsage || []} metric={distributionMetric} />
        </div>

        <div className={styles.panel}>
          <div className={styles.panelHeader}>
            <div>
              <h2>每日趋势分析</h2>
              <p>请求数、输入/输出/思考/缓存 Token 趋势</p>
            </div>
          </div>
          <LineChart labels={dailySeries.labels} series={dailySeries.series} />
        </div>
      </section>

      <section className={styles.panel}>
        <div className={styles.panelHeader}>
          <div>
            <h2>每小时分析</h2>
            <p>小时级模型请求与 Token 构成</p>
          </div>
          <select value={hourWindow} onChange={(event) => setHourWindow(Number(event.target.value))}>
            {HOUR_WINDOWS.map((item) => (
              <option key={item.value} value={item.value}>
                {item.label}
              </option>
            ))}
          </select>
        </div>
        <div className={styles.gridTwo}>
          <div className={styles.chartSubpanel}>
            <h3>每小时模型请求分布</h3>
            <StackedBars
              labels={hourlyModelChart.labels}
              series={hourlyModelChart.series}
              empty="暂无小时模型请求数据"
            />
          </div>
          <div className={styles.chartSubpanel}>
            <h3>每小时 Token 用量</h3>
            <StackedBars
              labels={hourlyTokenChart.labels}
              series={hourlyTokenChart.series}
              empty="暂无小时 Token 数据"
            />
          </div>
        </div>
      </section>

      <section className={styles.panel}>
        <div className={styles.panelHeader}>
          <div>
            <h2>渠道统计</h2>
            <p>按渠道、模型和状态筛选，并展开查看模型明细</p>
          </div>
        </div>
        <div className={styles.filters}>
          <select value={channelFilter} onChange={(event) => setChannelFilter(event.target.value)}>
            <option value="all">全部渠道</option>
            {(summary?.channelStats || []).map((channel) => (
              <option key={channel.channelKey} value={channel.channelKey}>
                {channel.source || channel.provider} / {channel.apiKeyMasked}
              </option>
            ))}
          </select>
          <select value={channelModelFilter} onChange={(event) => setChannelModelFilter(event.target.value)}>
            <option value="all">全部模型</option>
            {(summary?.filters.models || []).map((model) => (
              <option key={model} value={model}>
                {model}
              </option>
            ))}
          </select>
          <select
            value={channelStatusFilter}
            onChange={(event) => setChannelStatusFilter(event.target.value as RequestStatusFilter)}
          >
            <option value="all">全部状态</option>
            <option value="success">仅成功</option>
            <option value="failed">仅失败</option>
          </select>
        </div>
        <ChannelTable
          channels={filteredChannels}
          expanded={expandedChannels}
          onToggle={toggleChannel}
          resolveProviderLabel={resolveProviderLabel}
        />
      </section>

      <section className={styles.panel}>
        <div className={styles.panelHeader}>
          <div>
            <h2>失败来源分析</h2>
            <p>按渠道聚合失败次数，展开可查看最近失败请求</p>
          </div>
        </div>
        <FailureTable
          rows={summary?.failureSources || []}
          expanded={expandedFailures}
          onToggle={toggleFailure}
          resolveProviderLabel={resolveProviderLabel}
        />
      </section>

      <section className={styles.panel}>
        <div className={styles.panelHeader}>
          <div>
            <h2>请求日志</h2>
            <p>
              当前显示 {formatNumber(visibleStart)} - {formatNumber(visibleEnd)} /{' '}
              {formatNumber(logsResponse.total)}，仅渲染可见行
            </p>
          </div>
          <div className={styles.logActions}>
            <select value={refreshSeconds} onChange={(event) => setRefreshSeconds(Number(event.target.value))}>
              {REFRESH_OPTIONS.map((item) => (
                <option key={item.value} value={item.value}>
                  {item.label}
                </option>
              ))}
            </select>
            {refreshSeconds > 0 && <span>下次刷新 {countdown}s</span>}
            <button type="button" onClick={() => refreshLogs(0)}>
              刷新日志
            </button>
          </div>
        </div>
        <div className={styles.filters}>
          <select value={logRange} onChange={(event) => setLogRange(event.target.value as MonitoringLogRange)}>
            {LOG_RANGES.map((item) => (
              <option key={item.value} value={item.value}>
                {item.label}
              </option>
            ))}
          </select>
          {logRange === 'custom' && (
            <>
              <input
                type="datetime-local"
                value={logCustomFrom}
                onChange={(event) => setLogCustomFrom(event.target.value)}
              />
              <input
                type="datetime-local"
                value={logCustomTo}
                onChange={(event) => setLogCustomTo(event.target.value)}
              />
            </>
          )}
          <select value={logApiKey} onChange={(event) => setLogApiKey(event.target.value)}>
            <option value="all">全部 API Key</option>
            {(summary?.filters.apiKeys || []).map((key) => (
              <option key={key} value={key}>
                {key}
              </option>
            ))}
          </select>
          <select value={logProvider} onChange={(event) => setLogProvider(event.target.value)}>
            <option value="all">全部提供商</option>
            {(summary?.filters.providers || []).map((provider) => (
              <option key={provider} value={provider}>
                {normalizeProviderName(provider)}
              </option>
            ))}
          </select>
          <select value={logModel} onChange={(event) => setLogModel(event.target.value)}>
            <option value="all">全部模型</option>
            {(summary?.filters.models || []).map((model) => (
              <option key={model} value={model}>
                {model}
              </option>
            ))}
          </select>
          <select value={logSource} onChange={(event) => setLogSource(event.target.value)}>
            <option value="all">全部来源渠道</option>
            {(summary?.filters.sources || []).map((source) => (
              <option key={source} value={source}>
                {source}
              </option>
            ))}
          </select>
          <select value={logStatus} onChange={(event) => setLogStatus(event.target.value as RequestStatusFilter)}>
            <option value="all">全部状态</option>
            <option value="success">成功</option>
            <option value="failed">失败</option>
          </select>
        </div>

        {logsError && <div className={styles.inlineError}>{logsError}</div>}
        <div
          className={styles.logViewport}
          onScroll={handleLogScroll}
          ref={viewportRef}
          style={{ height: LOG_VIEWPORT_HEIGHT }}
        >
          <div className={styles.logSpacer} style={{ height: totalHeight || LOG_VIEWPORT_HEIGHT }}>
            {logs.map((row, index) => (
              <LogRow
                key={row.id}
                row={row}
                top={(logsResponse.offset + index) * ROW_HEIGHT}
                resolveProviderLabel={resolveProviderLabel}
                onDisable={disableModel}
              />
            ))}
          </div>
          {logsLoading && <div className={styles.loadingOverlay}>加载中...</div>}
        </div>
      </section>
    </div>
  );
}

function ChannelTable({
  channels,
  expanded,
  onToggle,
  resolveProviderLabel,
}: {
  channels: ChannelStat[];
  expanded: Set<string>;
  onToggle: (key: string) => void;
  resolveProviderLabel: (entry: { apiKeyMasked: string; provider: string }) => string;
}) {
  if (!channels.length) return <EmptyChart label="暂无渠道统计数据" />;
  return (
    <div className={styles.table}>
      <div className={styles.tableHead}>
        <span>渠道</span>
        <span>请求</span>
        <span>成功率</span>
        <span>最近状态</span>
        <span>最近请求</span>
      </div>
      {channels.map((channel) => (
        <div key={channel.channelKey} className={styles.tableGroup}>
          <button type="button" className={styles.tableRow} onClick={() => onToggle(channel.channelKey)}>
            <span>
              <strong>{resolveProviderLabel(channel)}</strong>
              <em>{channel.source || channel.provider} / {channel.apiKeyMasked}</em>
            </span>
            <span>{formatNumber(channel.requests)}</span>
            <span>{formatPercent(channel.successRate)}</span>
            <RecentStatusBar statuses={channel.recentStatuses} />
            <span>{formatDateTime(channel.lastRequestAt)}</span>
          </button>
          {expanded.has(channel.channelKey) && (
            <div className={styles.modelBreakdown}>
              {channel.models.map((model) => (
                <div key={model.model}>
                  <span title={model.model}>{model.model}</span>
                  <span>请求 {formatNumber(model.requests)}</span>
                  <span>成功 {formatNumber(model.success)}</span>
                  <span>失败 {formatNumber(model.failed)}</span>
                  <span>Token {formatNumber(model.totalTokens)}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

function FailureTable({
  rows,
  expanded,
  onToggle,
  resolveProviderLabel,
}: {
  rows: FailureSourceStat[];
  expanded: Set<string>;
  onToggle: (key: string) => void;
  resolveProviderLabel: (entry: { apiKeyMasked: string; provider: string }) => string;
}) {
  if (!rows.length) return <EmptyChart label="暂无失败请求" />;
  return (
    <div className={styles.table}>
      <div className={styles.tableHead}>
        <span>失败来源</span>
        <span>失败次数</span>
        <span>主要模型</span>
        <span>最近失败</span>
      </div>
      {rows.map((row) => (
        <div key={row.channelKey} className={styles.tableGroup}>
          <button type="button" className={styles.failureRow} onClick={() => onToggle(row.channelKey)}>
            <span>
              <strong>{resolveProviderLabel(row)}</strong>
              <em>{row.source || row.provider} / {row.apiKeyMasked}</em>
            </span>
            <span>{formatNumber(row.failures)}</span>
            <span title={row.models.join(', ')}>{row.models.slice(0, 3).join(', ') || '-'}</span>
            <span>{formatDateTime(row.lastFailureAt)}</span>
          </button>
          {expanded.has(row.channelKey) && (
            <div className={styles.failureDetails}>
              {row.requests.map((request) => (
                <div key={request.id}>
                  <span>{formatDateTime(request.timestamp)}</span>
                  <span>{request.model}</span>
                  <span>{request.endpoint || '-'}</span>
                  <span>{request.requestId || '-'}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

function LogRow({
  row,
  top,
  resolveProviderLabel,
  onDisable,
}: {
  row: MonitoringLogEntry;
  top: number;
  resolveProviderLabel: (entry: { apiKeyMasked: string; provider: string }) => string;
  onDisable: (row: MonitoringLogEntry) => void;
}) {
  return (
    <div className={styles.logRow} style={{ transform: `translateY(${top}px)` }}>
      <span>
        <strong>{resolveProviderLabel(row)}</strong>
        <em>{row.apiKeyMasked} / {row.source || '-'}</em>
      </span>
      <span>
        <strong title={row.model}>{row.model || '-'}</strong>
        <em>{row.endpoint || '-'}</em>
      </span>
      <span className={row.failed ? styles.logFailed : styles.logSuccess}>
        {row.failed ? '失败' : '成功'}
      </span>
      <span>
        <strong>{formatNumber(row.totalTokens)}</strong>
        <em>
          In {formatNumber(row.inputTokens)} / Out {formatNumber(row.outputTokens)}
        </em>
      </span>
      <span>
        <strong>{formatDateTime(row.timestamp)}</strong>
        <em>{formatNumber(row.latencyMs)} ms</em>
      </span>
      <button type="button" onClick={() => onDisable(row)}>
        禁用模型
      </button>
    </div>
  );
}
