import { randomUUID } from 'node:crypto';
import type { Request } from 'express';

export type AccessEventKind =
  | 'login'
  | 'visit'
  | 'logout'
  | 'failed_login'
  | 'api_ingest'
  | 'api_call'
  | 'api_unauthorized';

export type AccessChannel = 'browser' | 'api';

export interface AccessEvent {
  id: string;
  at: string;
  event: AccessEventKind;
  user: string;
  channel: AccessChannel;
  ip: string;
  client: string;
  path: string;
  details: string;
  userAgent: string;
}

export const ACCESS_LOG_TAB = 'access_log';
const MAX_IN_MEMORY = 1000;
const VISIT_THROTTLE_MS = 15 * 60_000; // returning browser visit with existing cookie: at most once per 15m per user+ip+ua
const API_THROTTLE_MS = 5 * 60_000; // repeated programmatic API hits / unauth probes: at most once per 5m per key
const FLUSH_QUIET_MS = 3_000;
const FLUSH_MAX_WAIT_MS = 15_000;
const FLUSH_RETRY_MS = 20_000;

const str = (v: unknown) => String(v ?? '');
const clip = (s: string, max: number) => (s.length > max ? s.slice(0, max - 1) + '…' : s);

/** Extracts the real client IP (handling Render / reverse proxy X-Forwarded-For and IPv4-mapped IPv6). */
export function extractClientIp(req: Pick<Request, 'headers' | 'ip' | 'socket'>): string {
  const xff = req.headers?.['x-forwarded-for'];
  const rawXff = Array.isArray(xff) ? xff[0] : xff;
  let ip =
    (typeof rawXff === 'string' && rawXff.split(',')[0]?.trim()) ||
    req.ip ||
    req.socket?.remoteAddress ||
    'unknown';
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  if (ip === '::1') ip = '127.0.0.1';
  return clip(ip.trim() || 'unknown', 64);
}

/** Parses a User-Agent string and request headers into a friendly client label and channel ('browser' | 'api'). */
export function classifyClient(
  userAgent: string,
  opts: { hasApiKey?: boolean; secFetchMode?: string; secFetchSite?: string } = {}
): { channel: AccessChannel; client: string } {
  const ua = (userAgent || '').trim();
  const lower = ua.toLowerCase();

  // Explicit API key always counts as API channel
  const explicitApi = Boolean(opts.hasApiKey);

  // Known CLI / script / API clients
  const apiMatch =
    /^(curl)\/([\d.]+)/i.exec(ua) ||
    /(python-requests|python-urllib|httpx|aiohttp)\/([\d.]+)/i.exec(ua) ||
    /(postmanruntime|insomnia|httpie|wget|okhttp|go-http-client|node-fetch|undici|axios|got)\/?([\d.]*)/i.exec(ua) ||
    /(node)\/([\d.]+)/i.exec(ua);

  if (apiMatch) {
    const name = apiMatch[1];
    const ver = apiMatch[2] ? `/${apiMatch[2]}` : '';
    return { channel: 'api', client: clip(`${name}${ver}`, 80) };
  }

  if (!ua) {
    return { channel: 'api', client: 'Unknown client (no User-Agent)' };
  }

  // Known bots / monitors / scrapers
  if (/(bot|crawler|spider|uptimerobot|render|headless|playwright|puppeteer|lighthouse|monitoring)/i.test(lower)) {
    const botName = ua.split(/[\s/(;]/).find((p) => /bot|crawl|spider|uptime|render|headless|playwright|puppeteer/i.test(p)) || ua.slice(0, 32);
    return { channel: 'api', client: clip(`Bot: ${botName}`, 80) };
  }

  // Browser detection
  let browser = '';
  const edge = /Edg(?:e|A|iOS)?\/([\d.]+)/.exec(ua);
  const opr = /OPR\/([\d.]+)/.exec(ua);
  const crios = /CriOS\/([\d.]+)/.exec(ua);
  const fxios = /FxiOS\/([\d.]+)/.exec(ua);
  const chrome = /Chrome\/([\d.]+)/.exec(ua);
  const firefox = /Firefox\/([\d.]+)/.exec(ua);
  const safari = /Version\/([\d.]+).*Safari\//.exec(ua);

  const major = (v?: string) => (v ? v.split('.')[0] : '');

  if (edge) browser = `Edge ${major(edge[1])}`;
  else if (opr) browser = `Opera ${major(opr[1])}`;
  else if (crios) browser = `Chrome ${major(crios[1])}`;
  else if (fxios) browser = `Firefox ${major(fxios[1])}`;
  else if (chrome) browser = `Chrome ${major(chrome[1])}`;
  else if (firefox) browser = `Firefox ${major(firefox[1])}`;
  else if (safari) browser = `Safari ${major(safari[1])}`;
  else if (/Safari\//.test(ua)) browser = 'Safari';

  // OS / Device detection
  let os = '';
  if (/iPhone/.test(ua)) os = 'iPhone';
  else if (/iPad/.test(ua)) os = 'iPad';
  else if (/Android/.test(ua)) os = 'Android';
  else if (/Windows NT/.test(ua)) os = 'Windows';
  else if (/Mac OS X|Macintosh/.test(ua)) os = 'macOS';
  else if (/CrOS/.test(ua)) os = 'ChromeOS';
  else if (/Linux/.test(ua)) os = 'Linux';

  if (browser) {
    const label = os ? `${browser} · ${os}` : browser;
    return { channel: explicitApi ? 'api' : 'browser', client: clip(label, 80) };
  }

  // Fallback: if Sec-Fetch headers exist, it's a browser; otherwise treat as API/custom client
  const looksBrowser = Boolean(opts.secFetchMode || opts.secFetchSite || /^Mozilla\/5\.0/.test(ua));
  return {
    channel: explicitApi || !looksBrowser ? 'api' : 'browser',
    client: clip(ua.slice(0, 60), 80),
  };
}

// ───────── In-memory store + debounced Sheets append ─────────
let events: AccessEvent[] = []; // newest first
const pendingRows: AccessEvent[] = [];
const throttleMap = new Map<string, number>();

let loaded = false;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let firstDirtyAt = 0;
let flushChain: Promise<void> = Promise.resolve();

function toRow(e: AccessEvent): unknown[] {
  return [e.id, e.at, e.event, e.user, e.channel, e.ip, e.client, e.path, e.details, e.userAgent];
}

function fromRow(r: unknown[]): AccessEvent | null {
  const id = str(r[0]).trim();
  const at = str(r[1]).trim();
  const event = str(r[2]).trim() as AccessEventKind;
  if (!id || !at || !event) return null;
  const ch = str(r[4]).trim() === 'api' ? 'api' : 'browser';
  return {
    id,
    at,
    event,
    user: str(r[3]).trim() || 'anonymous',
    channel: ch,
    ip: str(r[5]).trim() || 'unknown',
    client: str(r[6]).trim() || 'Unknown',
    path: str(r[7]).trim(),
    details: str(r[8]).trim(),
    userAgent: str(r[9]).trim(),
  };
}

function scheduleFlush(delayOverride?: number) {
  if (!loaded || !pendingRows.length) return;
  const now = Date.now();
  if (!firstDirtyAt) firstDirtyAt = now;
  if (flushTimer) clearTimeout(flushTimer);
  const wait =
    delayOverride ?? Math.max(0, Math.min(FLUSH_QUIET_MS, firstDirtyAt + FLUSH_MAX_WAIT_MS - now));
  flushTimer = setTimeout(() => {
    flushTimer = null;
    firstDirtyAt = 0;
    flushChain = flushChain.then(doFlush);
  }, wait);
  flushTimer.unref?.();
}

async function doFlush(): Promise<void> {
  if (!loaded || !pendingRows.length) return;
  const batch = pendingRows.splice(0, pendingRows.length);
  try {
    const sheets = await import('./sheets.js');
    await sheets.appendRows(ACCESS_LOG_TAB, batch.map(toRow));
  } catch (err) {
    // Re-queue at front so nothing is lost if Sheets has a transient hiccup
    pendingRows.unshift(...batch);
    if (pendingRows.length > MAX_IN_MEMORY) pendingRows.length = MAX_IN_MEMORY;
    console.error('[AccessLog] Failed to flush to Google Sheets (will retry):', (err as Error)?.message || err);
    scheduleFlush(FLUSH_RETRY_MS);
  }
}

export async function flushAccessLog(): Promise<void> {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
    firstDirtyAt = 0;
  }
  flushChain = flushChain.then(doFlush);
  await flushChain;
}

/** Loads historical access events from prefetched tab rows (0 extra Sheets reads) or via readTab. */
export async function initAccessLog(prefetched?: Record<string, unknown[][]>): Promise<void> {
  let rawRows: unknown[][];
  if (prefetched && ACCESS_LOG_TAB in prefetched) {
    rawRows = prefetched[ACCESS_LOG_TAB] ?? [];
  } else {
    const sheets = await import('./sheets.js');
    rawRows = await sheets.readTab(ACCESS_LOG_TAB);
  }

  const parsed: AccessEvent[] = [];
  for (const r of rawRows) {
    const item = fromRow(r);
    if (item) parsed.push(item);
  }
  parsed.sort((a, b) => b.at.localeCompare(a.at));
  events = parsed.slice(0, MAX_IN_MEMORY);
  loaded = true;
  console.log(`[AccessLog] Loaded ${events.length} access event(s) from Google Sheets.`);
  if (pendingRows.length) scheduleFlush();
}

function pruneThrottle(now: number) {
  if (throttleMap.size < 250) return;
  for (const [k, exp] of throttleMap) {
    if (exp <= now) throttleMap.delete(k);
  }
}

export interface RecordAccessInput {
  event: AccessEventKind;
  user: string;
  req: Pick<Request, 'headers' | 'ip' | 'socket' | 'originalUrl' | 'path' | 'method'>;
  channel?: AccessChannel;
  details?: string;
  throttleKey?: string;
  throttleMs?: number;
}

/** Records an access event into memory immediately and queues a batched append to Google Sheets. */
export function recordAccess(input: RecordAccessInput): AccessEvent | null {
  const now = Date.now();
  const ua = clip(String(input.req.headers?.['user-agent'] ?? ''), 300);
  const ip = extractClientIp(input.req);
  const hasApiKey = Boolean(input.req.headers?.['x-api-key']);
  const secFetchMode = String(input.req.headers?.['sec-fetch-mode'] ?? '');
  const secFetchSite = String(input.req.headers?.['sec-fetch-site'] ?? '');

  const classified = classifyClient(ua, { hasApiKey, secFetchMode, secFetchSite });
  const channel: AccessChannel = input.channel ?? classified.channel;
  const user = clip(input.user.trim() || 'anonymous', 60);
  const path = clip(
    `${input.req.method || 'GET'} ${input.req.originalUrl || input.req.path || '/'}`,
    140
  );

  // Throttle repetitive events (returning browser visits, repeated API hits, unauth probes)
  const defaultThrottleMs =
    input.event === 'visit'
      ? VISIT_THROTTLE_MS
      : input.event === 'api_call' || input.event === 'api_unauthorized'
      ? API_THROTTLE_MS
      : 0;
  const tMs = input.throttleMs ?? defaultThrottleMs;

  if (tMs > 0) {
    const key = input.throttleKey ?? `${input.event}|${user}|${ip}|${classified.client}|${input.event === 'visit' ? '' : path}`;
    const until = throttleMap.get(key) ?? 0;
    if (until > now) return null;
    throttleMap.set(key, now + tMs);
    pruneThrottle(now);
  }

  const item: AccessEvent = {
    id: randomUUID(),
    at: new Date(now).toISOString(),
    event: input.event,
    user,
    channel,
    ip,
    client: classified.client,
    path,
    details: clip(input.details ?? '', 200),
    userAgent: ua,
  };

  events.unshift(item);
  if (events.length > MAX_IN_MEMORY) events.length = MAX_IN_MEMORY;

  pendingRows.push(item);
  scheduleFlush();
  return item;
}

export interface AccessLogResponse {
  items: AccessEvent[];
  summary: {
    totalStored: number;
    last24hTotal: number;
    last24hBrowser: number;
    last24hApi: number;
    last24hFailed: number;
    uniqueIps24h: number;
    users: Array<{
      user: string;
      lastSeenAt: string;
      lastEvent: AccessEventKind;
      lastChannel: AccessChannel;
      lastIp: string;
      lastClient: string;
      count24h: number;
    }>;
  };
}

export function getAccessLog(limit = 300): AccessLogResponse {
  const safeLimit = Math.max(1, Math.min(MAX_IN_MEMORY, Number(limit) || 300));
  const cutoff24h = Date.now() - 24 * 3600_000;

  let last24hTotal = 0;
  let last24hBrowser = 0;
  let last24hApi = 0;
  let last24hFailed = 0;
  const ips24h = new Set<string>();

  const userMap = new Map<
    string,
    {
      user: string;
      lastSeenAt: string;
      lastEvent: AccessEventKind;
      lastChannel: AccessChannel;
      lastIp: string;
      lastClient: string;
      count24h: number;
    }
  >();

  for (const e of events) {
    const ts = Date.parse(e.at);
    const in24h = Number.isFinite(ts) && ts >= cutoff24h;
    if (in24h) {
      last24hTotal += 1;
      if (e.channel === 'api') last24hApi += 1;
      else last24hBrowser += 1;
      if (e.event === 'failed_login' || e.event === 'api_unauthorized') last24hFailed += 1;
      if (e.ip && e.ip !== 'unknown') ips24h.add(e.ip);
    }

    if (e.event !== 'failed_login' && e.event !== 'api_unauthorized' && e.user && e.user !== 'anonymous') {
      const existing = userMap.get(e.user);
      if (!existing) {
        userMap.set(e.user, {
          user: e.user,
          lastSeenAt: e.at,
          lastEvent: e.event,
          lastChannel: e.channel,
          lastIp: e.ip,
          lastClient: e.client,
          count24h: in24h ? 1 : 0,
        });
      } else if (in24h) {
        existing.count24h += 1;
      }
    }
  }

  return {
    items: events.slice(0, safeLimit),
    summary: {
      totalStored: events.length,
      last24hTotal,
      last24hBrowser,
      last24hApi,
      last24hFailed,
      uniqueIps24h: ips24h.size,
      users: [...userMap.values()].sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt)),
    },
  };
}

/** Test helper to reset in-memory state cleanly. */
export function _resetAccessLogForTest() {
  events = [];
  pendingRows.length = 0;
  throttleMap.clear();
  loaded = false;
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  firstDirtyAt = 0;
}
