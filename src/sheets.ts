// Storage layer: Google Sheets.
// Entries are append-only versioned rows; the Node.js server is the sole writer.
try {
  process.loadEnvFile?.('.env');
} catch {}

import { google } from 'googleapis';
import { UserError, natCompare, type Kind, type Status, type Source } from './domain.js';

export interface Entry {
  id: string;
  version: number;
  savedAt: string;
  savedBy: string;
  weekStart: string;
  eventDate: string;
  unit: string;
  kind: Kind;
  amountCents: number;
  note: string;
  status: Status;
  statusNote: string;
  source: Source;
  sourceRef: string;
  weekReason: string;
  voided: boolean;
  voidReason: string;
  createdAt: string;
  createdBy: string;
  party: 'driver' | 'owner';
}

export interface Unit {
  unit: string;
  driver: string;
  owner?: string;
  createdAt: string;
}

export interface Archived extends Unit {
  terminatedAt: string;
  terminatedBy: string;
  reason: string;
  owner?: string;
}

/** One escrow plan per unit at a time. Append-only versioned rows, latest version wins (same pattern as entries). */
export interface Plan {
  id: string;
  version: number;
  savedAt: string;
  savedBy: string;
  unit: string;
  totalCents: number;
  weeks: number;
  startWeek: string;
  note: string;
  status: 'active' | 'cancelled' | 'closed';
  statusNote: string;
}

const HEADERS = {
  units: ['unit', 'driver', 'created_at', 'owner'],
  archive_units: ['unit', 'driver', 'created_at', 'terminated_at', 'terminated_by', 'reason', 'owner'],
  entries: [
    'id',
    'version',
    'saved_at',
    'saved_by',
    'week_start',
    'event_date',
    'unit',
    'kind',
    'amount_cents',
    'note',
    'status',
    'status_note',
    'source',
    'source_ref',
    'week_reason',
    'voided',
    'void_reason',
    'created_at',
    'created_by',
    'party',
  ],
  escrow_plans: [
    'plan_id',
    'version',
    'saved_at',
    'saved_by',
    'unit',
    'total_cents',
    'weeks',
    'start_week',
    'note',
    'status',
    'status_note',
  ],
  // Telegram pinned-message tracker (see pinned.ts). Rewritten in place by the app; safe to read/filter, do not hand-edit.
  pinned_snapshots: [
    'chat_id',
    'message_id',
    'chat_title',
    'text',
    'edit_date',
    'sender_name',
    'message_url',
    'last_scanned_at',
    'msg_date',
  ],
  pinned_events: [
    'event_id',
    'kind',
    'chat_id',
    'chat_title',
    'sender_name',
    'message_id',
    'message_url',
    'edited_at',
    'detected_at',
    'summary',
    'preview',
    'diff_json',
    'read',
  ],
  pinned_state: ['key', 'value'],
  // Off Days module (see offdays.ts)
  offdays: [
    'id',
    'version',
    'unit',
    'driver',
    'start_date',
    'end_date',
    'ongoing',
    'hours_lost',
    'party',
    'reason_id',
    'load_no',
    'note',
    'source',
    'created_at',
    'created_by',
    'saved_at',
    'voided',
    'void_reason',
    'parties',
  ],
  offday_reasons: ['id', 'party', 'name', 'active'],
  offday_fleet: ['unit', 'active_from', 'active_to'],
  offday_settings: ['key', 'value'],
  fleet_performance_monthly: [
    'month',
    'active_trucks',
    'days_in_month',
    'home_time',
    'shop_truck_issue',
    'transit_eld_weather',
    'dispatch_broker_fault',
    'accident',
    'hr_no_driver',
    'driver_fault',
    'updated_at',
    'updated_by',
  ],
  // AI-analyzed pinned loads saved in their own sheet tab so AI tokens are never spent twice (see loadAudit.ts)
  ai_load_audit: [
    'unit',
    'chat_title',
    'load_number',
    'pu_date',
    'pu_time',
    'del_date',
    'del_time',
    'broker',
    'origin',
    'destination',
    'status_note',
    'is_load',
    'confidence',
    'extracted_by',
    'message_url',
    'updated_at',
    'cache_key',
    'chat_id',
    'message_id',
    'text_hash',
  ],
  // Site & API access audit log (see access.ts)
  access_log: ['id', 'at', 'event', 'user', 'channel', 'ip', 'client', 'path', 'details', 'user_agent'],
  // Persistent Local AI off-day review proposals (see loadAudit.ts)
  ai_offday_proposals: [
    'id',
    'chat_id',
    'unit',
    'driver',
    'chat_title',
    'trigger_type',
    'certainty',
    'confidence_score',
    'start_date',
    'end_date',
    'hours_lost',
    'parties',
    'reason_id',
    'reason_name',
    'load_no',
    'scheduled_del',
    'actual_del',
    'actual_del_source',
    'delivery_delay_hours',
    'next_pu',
    'gap_hours',
    'why_late',
    'verify_with',
    'note',
    'evidence_json',
    'dismissed',
    'updated_at',
  ],
};

if (!process.env.GOOGLE_SERVICE_ACCOUNT_JSON) {
  throw new Error('Missing GOOGLE_SERVICE_ACCOUNT_JSON in .env');
}
if (!process.env.SHEET_ID) {
  throw new Error('Missing SHEET_ID in .env');
}

const api = google.sheets({
  version: 'v4',
  auth: new google.auth.GoogleAuth({
    credentials: JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON),
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  }),
  retry: false,
});

const spreadsheetId = process.env.SHEET_ID;
const str = (v: unknown) => String(v ?? '');

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const DEFAULT_RETRY_DELAYS_MS = [4_000, 8_000, 15_000, 22_000, 25_000];

function isRetryableSheetsError(err: unknown): { retryable: boolean; status?: number } {
  const e = err as {
    status?: number;
    code?: number | string;
    response?: { status?: number };
    errors?: Array<{ reason?: string }>;
  };
  const status = Number(e?.status ?? e?.response?.status ?? (typeof e?.code === 'number' ? e.code : NaN));
  if (status === 429 || status === 408 || (status >= 500 && status <= 599)) {
    return { retryable: true, status };
  }
  const reasons = (e?.errors ?? []).map((x) => x?.reason);
  if (reasons.includes('rateLimitExceeded') || reasons.includes('userRateLimitExceeded')) {
    return { retryable: true, status: 429 };
  }
  const code = String(e?.code ?? '');
  if (['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'ECONNREFUSED'].includes(code)) {
    return { retryable: true };
  }
  return { retryable: false, status: Number.isFinite(status) ? status : undefined };
}

async function withSheetsRetry<T>(
  label: string,
  fn: () => Promise<T>,
  delays: readonly number[] = DEFAULT_RETRY_DELAYS_MS
): Promise<T> {
  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (err) {
      const { retryable, status } = isRetryableSheetsError(err);
      if (!retryable || attempt >= delays.length) throw err;
      const waitMs = delays[attempt] + Math.floor(Math.random() * 1_500);
      attempt += 1;
      console.warn(
        `[Sheets] ${label} hit ${status ?? 'transient error'} (attempt ${attempt}/${delays.length}); retrying in ${(waitMs / 1000).toFixed(1)}s...`
      );
      await sleep(waitMs);
    }
  }
}

/**
 * Fetches multiple tabs in a SINGLE Google Sheets values.batchGet request (counts as 1 read request
 * against Google's 60 reads/min/user quota instead of N separate requests).
 */
export async function readTabs(
  tabs: readonly string[],
  opts: { retry?: boolean } = {}
): Promise<Record<string, unknown[][]>> {
  const out: Record<string, unknown[][]> = {};
  if (!tabs.length) return out;
  const doCall = async () =>
    api.spreadsheets.values.batchGet({
      spreadsheetId,
      ranges: tabs.map((t) => `${t}!A2:Z`),
      valueRenderOption: 'UNFORMATTED_VALUE',
    });
  const res =
    opts.retry === false
      ? await doCall()
      : await withSheetsRetry(`batchGet(${tabs.join(',')})`, doCall);
  const valueRanges = res.data.valueRanges ?? [];
  tabs.forEach((tab, i) => {
    out[tab] = valueRanges[i]?.values ?? [];
  });
  return out;
}

const read = async (tab: string) => (await readTabs([tab]))[tab] ?? [];

/** Raw rows of a tab (header row excluded). Used by the pinned-message tracker. */
export const readTab = read;

/**
 * Overwrites a tab's data rows (row 2 downwards) with `rows`, then blanks any leftover rows from a
 * previous, longer version. Writing first and clearing only the tail means a failed call can never
 * leave the tab emptier than it was.
 */
export async function replaceRows(tab: string, rows: unknown[][], prevCount: number) {
  if (rows.length) {
    await withSheetsRetry(`update(${tab})`, () =>
      api.spreadsheets.values.update({
        spreadsheetId,
        range: `${tab}!A2`,
        valueInputOption: 'RAW',
        requestBody: { values: rows },
      })
    );
  }
  if (prevCount > rows.length) {
    await withSheetsRetry(`clear(${tab})`, () =>
      api.spreadsheets.values.clear({
        spreadsheetId,
        range: `${tab}!A${rows.length + 2}:Z${prevCount + 1}`,
      })
    );
  }
}

let state = {
  latest: new Map<string, Entry>(),
  versions: new Map<string, Entry[]>(),
  units: [] as Unit[],
  archived: [] as Archived[],
  plans: new Map<string, Plan>(),
};

export const snapshot = () => state;

export const CORE_TABS = ['units', 'archive_units', 'entries', 'escrow_plans'] as const;

export async function refresh(prefetched?: Record<string, unknown[][]>) {
  const data = prefetched ?? (await readTabs(CORE_TABS));
  const u = data.units ?? [];
  const a = data.archive_units ?? [];
  const e = data.entries ?? [];
  const p = data.escrow_plans ?? [];

  const plans = new Map<string, Plan>();
  for (const r of p.filter((r) => str(r[0]) !== '')) {
    const row: Plan = {
      id: str(r[0]),
      version: Number(r[1]),
      savedAt: str(r[2]),
      savedBy: str(r[3]),
      unit: str(r[4]).trim(),
      totalCents: Number(r[5]),
      weeks: Number(r[6]),
      startWeek: str(r[7]),
      note: str(r[8]),
      status: (str(r[9]) || 'active') as Plan['status'],
      statusNote: str(r[10]),
    };
    if (!Number.isSafeInteger(row.totalCents) || !Number.isInteger(row.weeks) || !Number.isInteger(row.version)) {
      throw new Error(`Corrupt row for escrow plan ${r[0]}`);
    }
    const prev = plans.get(row.id);
    if (!prev || row.version > prev.version) plans.set(row.id, row);
  }

  const archived = a
    .filter((r) => str(r[0]) !== '')
    .map((r) => ({
      unit: str(r[0]).trim(),
      driver: str(r[1]),
      createdAt: str(r[2]),
      terminatedAt: str(r[3]),
      terminatedBy: str(r[4]),
      reason: str(r[5]),
      owner: str(r[6] ?? '').trim(),
    }));

  const gone = new Set(archived.map((x) => x.unit)); // archive wins if a crash left a unit in both tabs
  const versions = new Map<string, Entry[]>();

  for (const r of e.filter((r) => str(r[0]) !== '')) {
    const amountCents = Number(r[8]);
    const version = Number(r[1]);
    if (!Number.isSafeInteger(amountCents) || !Number.isInteger(version)) {
      throw new Error(`Corrupt row for entry ${r[0]}`);
    }
    const row: Entry = {
      id: str(r[0]),
      version,
      savedAt: str(r[2]),
      savedBy: str(r[3]),
      weekStart: str(r[4]),
      eventDate: str(r[5]),
      unit: str(r[6]).trim(),
      kind: r[7] as Kind,
      amountCents,
      note: str(r[9]),
      status: (str(r[10]) || 'incomplete') as Status,
      statusNote: str(r[11]),
      source: (str(r[12]) || 'manual') as Source,
      sourceRef: str(r[13]),
      weekReason: str(r[14]),
      voided: r[15] === true || r[15] === 'TRUE',
      voidReason: str(r[16]),
      createdAt: str(r[17]),
      createdBy: str(r[18]),
      party: (str(r[19]).toLowerCase() === 'owner' ? 'owner' : 'driver'),
    };
    versions.set(row.id, [...(versions.get(row.id) ?? []), row]);
  }

  const latest = new Map<string, Entry>();
  for (const [id, vs] of versions) {
    vs.sort((x, y) => x.version - y.version);
    latest.set(id, vs[vs.length - 1]);
  }

  state = {
    latest,
    versions,
    plans,
    archived,
    units: u
      .filter((r) => str(r[0]) !== '' && !gone.has(str(r[0]).trim()))
      .map((r) => ({
        unit: str(r[0]).trim(),
        driver: str(r[1]),
        createdAt: str(r[2]),
        owner: str(r[3] ?? '').trim(),
      })),
  };
}

// Serialized write queue prevents concurrent race conditions on Google Sheets
let tail: Promise<unknown> = Promise.resolve();
const serial = <T>(fn: () => Promise<T>): Promise<T> => {
  const run = tail.then(fn);
  tail = run.catch(() => {});
  return run;
};

export const runSerial = serial;

const append = (tab: string, values: unknown[][]) =>
  withSheetsRetry(`append(${tab})`, () =>
    api.spreadsheets.values.append({
      spreadsheetId,
      range: `${tab}!A1`,
      valueInputOption: 'RAW',
      insertDataOption: 'INSERT_ROWS',
      requestBody: { values },
    })
  );

export const appendRows = append;

const settle = () =>
  refresh().catch((err) => console.error('refresh after write failed (next poll retries)', err));

const toRow = (e: Entry) => [
  e.id,
  e.version,
  e.savedAt,
  e.savedBy,
  e.weekStart,
  e.eventDate,
  e.unit,
  e.kind,
  e.amountCents,
  e.note,
  e.status,
  e.statusNote,
  e.source,
  e.sourceRef,
  e.weekReason,
  e.voided,
  e.voidReason,
  e.createdAt,
  e.createdBy,
  e.party || 'driver',
];

export const createEntries = (rows: Entry[]) =>
  serial(async () => {
    await append('entries', rows.map(toRow));
    await settle();
  });

/** Edits and voids append a NEW versioned row. Optimistic locking rejects stale versions. */
export const saveVersion = (next: Entry, expectedVersion: number) =>
  serial(async () => {
    const cur = state.latest.get(next.id);
    if (!cur) throw new UserError('Entry not found', 404);
    if (cur.version !== expectedVersion) {
      throw new UserError('Someone else modified this entry. Refresh and try again.', 409);
    }
    await append('entries', [toRow(next)]);
    await settle();
  });

const applyUnits = async (r: { units: Unit[]; archived?: Archived }) => {
  if (r.archived) {
    const a = r.archived;
    await append('archive_units', [
      [a.unit, a.driver, a.createdAt, a.terminatedAt, a.terminatedBy, a.reason, a.owner || ''],
    ]);
  }
  const rows = [...r.units]
    .sort((a, b) => natCompare(a.unit, b.unit))
    .map((u) => [u.unit, u.driver, u.createdAt, u.owner || '']);
  await withSheetsRetry('clear(units)', () =>
    api.spreadsheets.values.clear({ spreadsheetId, range: 'units!A2:D' })
  );
  if (rows.length) {
    await withSheetsRetry('update(units)', () =>
      api.spreadsheets.values.update({
        spreadsheetId,
        range: 'units!A2',
        valueInputOption: 'RAW',
        requestBody: { values: rows },
      })
    );
  }
};

/** Updates active units and optionally appends a terminated unit record to archive_units. */
export const changeUnits = (
  fn: (units: Unit[], archived: Archived[]) => { units: Unit[]; archived?: Archived }
) =>
  serial(async () => {
    await applyUnits(fn(state.units, state.archived));
    await settle();
  });

const planRow = (p: Plan) => [
  p.id,
  p.version,
  p.savedAt,
  p.savedBy,
  p.unit,
  p.totalCents,
  p.weeks,
  p.startWeek,
  p.note,
  p.status,
  p.statusNote,
];

export interface Intent {
  entries?: Entry[]; // new rows to append (new entries AND new versions of existing ones)
  expect?: Array<[id: string, version: number]>; // optimistic-lock checks, verified before anything is written
  plans?: Plan[]; // new plan versions to append
  plansFirst?: boolean; // write plans before entries (used when a plan is created together with its first installment)
  units?: (units: Unit[], archived: Archived[]) => { units: Unit[]; archived?: Archived };
}

/**
 * Runs `fn` inside the write queue against the latest snapshot, then writes whatever it asks for.
 * Everything that must be decided from current state (escrow roll-over, termination, ...) goes through
 * here so two requests can never both decide to create the same row.
 * Return `{ result }` alone to write nothing.
 */
export const locked = <T>(
  fn: (s: typeof state) => { result: T; intent?: Intent },
  opts: { fresh?: boolean } = {}
): Promise<T> =>
  serial(async () => {
    if (opts.fresh) await refresh();
    const { result, intent } = fn(state);
    if (!intent) return result;
    for (const [id, v] of intent.expect ?? []) {
      const cur = state.latest.get(id);
      if (!cur) throw new UserError('Entry not found', 404);
      if (cur.version !== v) throw new UserError('Someone else modified this entry. Refresh and try again.', 409);
    }
    const writeEntries = async () => {
      if (intent.entries?.length) await append('entries', intent.entries.map(toRow));
    };
    const writePlans = async () => {
      if (intent.plans?.length) await append('escrow_plans', intent.plans.map(planRow));
    };
    if (intent.plansFirst) {
      await writePlans();
      await writeEntries();
    } else {
      await writeEntries();
      await writePlans();
    }
    if (intent.units) await applyUnits(intent.units(state.units, state.archived));
    await settle();
    return result;
  });

/** Creates any missing tab (e.g. escrow_plans) so the owner does not have to add it by hand. */
async function ensureTabs() {
  const meta = await withSheetsRetry('spreadsheets.get(tabs)', () =>
    api.spreadsheets.get({ spreadsheetId, fields: 'sheets.properties.title' })
  );
  const have = new Set((meta.data.sheets ?? []).map((x) => x.properties?.title));
  const missing = Object.keys(HEADERS).filter((t) => !have.has(t));
  if (missing.length) {
    await withSheetsRetry('batchUpdate(addSheet)', () =>
      api.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: { requests: missing.map((title) => ({ addSheet: { properties: { title } } })) },
      })
    );
    console.log(`Created missing sheet tab(s): ${missing.join(', ')}`);
  }
}

export async function ensureHeaders() {
  await ensureTabs();
  const entries = Object.entries(HEADERS);
  // Fetch all tab header rows in ONE batchGet call (1 read request instead of 11)
  const res = await withSheetsRetry('batchGet(headers)', () =>
    api.spreadsheets.values.batchGet({
      spreadsheetId,
      ranges: entries.map(([tab]) => `${tab}!A1:Z1`),
    })
  );
  const valueRanges = res.data.valueRanges ?? [];

  for (let idx = 0; idx < entries.length; idx++) {
    const [tab, cols] = entries[idx];
    const got = valueRanges[idx]?.values?.[0] ?? [];
    if (!got.length) {
      await withSheetsRetry(`updateHeader(${tab})`, () =>
        api.spreadsheets.values.update({
          spreadsheetId,
          range: `${tab}!A1`,
          valueInputOption: 'RAW',
          requestBody: { values: [cols] },
        })
      );
    } else if (got.length < cols.length && got.every((v, i) => v === cols[i])) {
      await withSheetsRetry(`updateHeader(${tab})`, () =>
        api.spreadsheets.values.update({
          spreadsheetId,
          range: `${tab}!A1`,
          valueInputOption: 'RAW',
          requestBody: { values: [cols] },
        })
      );
      console.log(`Updated header row for tab "${tab}" with new columns: ${cols.slice(got.length).join(', ')}`);
    } else if (cols.some((c, i) => got[i] !== c)) {
      // Self-heal: clear row 1 and write canonical headers, keeping all data rows 2+ safe
      await withSheetsRetry(`clearHeader(${tab})`, () =>
        api.spreadsheets.values.clear({ spreadsheetId, range: `${tab}!1:1` })
      );
      await withSheetsRetry(`updateHeader(${tab})`, () =>
        api.spreadsheets.values.update({
          spreadsheetId,
          range: `${tab}!A1`,
          valueInputOption: 'RAW',
          requestBody: { values: [cols] },
        })
      );
      console.log(`Self-healed header row for tab "${tab}" to canonical schema.`);
    }
  }
}
