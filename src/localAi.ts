// Local AI (Ollama) & Document OCR Module.
// Handles:
// 1. Local Ollama chat + vision calls (defaults to http://127.0.0.1:11434, gemma3:4b, num_ctx 4096)
// 2. Runtime URL / API-key override so a published Render app can connect to a laptop's Local AI bridge
// 3. Local OCR for Telegram photos, PDFs (via pdftoppm + tesseract + Ollama Vision), and public CamScanner links
// 4. Persistent disk cache (.tg-ocr-cache.json) so attachments/links are never OCR'd twice

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

// ───────────────────────── Configuration & Runtime Override ─────────────────────────

export interface LocalAiConfig {
  url: string;
  model: string;
  numCtx: number;
  keepAlive: string;
  apiKey: string;
  source: 'env' | 'runtime';
}

const RUNTIME_CONFIG_FILE = path.resolve('.local-ai-config.json');
const OCR_CACHE_FILE = path.resolve('.tg-ocr-cache.json');
const MAX_OCR_CACHE_ENTRIES = 1500;

let runtimeOverride: Partial<Pick<LocalAiConfig, 'url' | 'model' | 'numCtx' | 'apiKey'>> = {};

function loadRuntimeOverride(): void {
  try {
    if (fs.existsSync(RUNTIME_CONFIG_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(RUNTIME_CONFIG_FILE, 'utf-8'));
      if (parsed && typeof parsed === 'object') {
        runtimeOverride = {
          url: typeof parsed.url === 'string' && parsed.url.trim() ? parsed.url.trim().replace(/\/+$/, '') : undefined,
          model: typeof parsed.model === 'string' && parsed.model.trim() ? parsed.model.trim() : undefined,
          numCtx: Number.isFinite(Number(parsed.numCtx)) && Number(parsed.numCtx) >= 1024 ? Number(parsed.numCtx) : undefined,
          apiKey: typeof parsed.apiKey === 'string' ? parsed.apiKey.trim() : undefined,
        };
      }
    }
  } catch {
    runtimeOverride = {};
  }
}

loadRuntimeOverride();

export function getLocalAiConfig(): LocalAiConfig {
  const envUrl = (process.env.LOCAL_AI_URL || process.env.OLLAMA_URL || 'http://127.0.0.1:11434')
    .trim()
    .replace(/\/+$/, '');
  const envModel = (process.env.LOCAL_AI_MODEL || process.env.OLLAMA_MODEL || 'gemma3:4b').trim() || 'gemma3:4b';
  const envCtx = Number(process.env.LOCAL_AI_NUM_CTX || process.env.OLLAMA_NUM_CTX || '4096');
  const envKeepAlive = (process.env.OLLAMA_KEEP_ALIVE || '10m').trim() || '10m';
  const envKey = (process.env.LOCAL_AI_API_KEY || process.env.OLLAMA_API_KEY || '').trim();

  const hasRuntime = Boolean(runtimeOverride.url || runtimeOverride.model || runtimeOverride.numCtx || runtimeOverride.apiKey);

  return {
    url: runtimeOverride.url || envUrl,
    model: runtimeOverride.model || envModel,
    numCtx: runtimeOverride.numCtx || (Number.isFinite(envCtx) && envCtx >= 1024 ? envCtx : 4096),
    keepAlive: envKeepAlive,
    apiKey: runtimeOverride.apiKey !== undefined ? runtimeOverride.apiKey : envKey,
    source: hasRuntime ? 'runtime' : 'env',
  };
}

export function updateLocalAiConfig(patch: {
  url?: string;
  model?: string;
  numCtx?: number;
  apiKey?: string;
  reset?: boolean;
}): LocalAiConfig {
  if (patch.reset) {
    runtimeOverride = {};
    try {
      if (fs.existsSync(RUNTIME_CONFIG_FILE)) fs.unlinkSync(RUNTIME_CONFIG_FILE);
    } catch {}
    return getLocalAiConfig();
  }

  if (patch.url !== undefined) {
    const clean = patch.url.trim().replace(/\/+$/, '');
    if (clean && !/^https?:\/\//i.test(clean)) {
      throw new Error('Local AI URL must start with http:// or https://');
    }
    runtimeOverride.url = clean || undefined;
  }
  if (patch.model !== undefined) {
    runtimeOverride.model = patch.model.trim() || undefined;
  }
  if (patch.numCtx !== undefined) {
    const n = Number(patch.numCtx);
    if (Number.isFinite(n) && n >= 1024 && n <= 32768) {
      runtimeOverride.numCtx = Math.round(n);
    }
  }
  if (patch.apiKey !== undefined) {
    runtimeOverride.apiKey = patch.apiKey.trim();
  }

  try {
    fs.writeFileSync(RUNTIME_CONFIG_FILE, JSON.stringify(runtimeOverride, null, 2));
  } catch (err) {
    console.warn('[LocalAI] Failed to persist runtime config:', (err as any)?.message || err);
  }
  return getLocalAiConfig();
}

function buildAuthHeaders(cfg: LocalAiConfig): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (cfg.apiKey) {
    headers['Authorization'] = `Bearer ${cfg.apiKey}`;
    headers['x-local-ai-key'] = cfg.apiKey;
  }
  return headers;
}

export interface LocalAiStatus {
  online: boolean;
  url: string;
  model: string;
  numCtx: number;
  hasApiKey: boolean;
  source: 'env' | 'runtime';
  installedModels: string[];
  modelReady: boolean;
  message: string;
}

export async function checkLocalAiStatus(timeoutMs = 5000): Promise<LocalAiStatus> {
  const cfg = getLocalAiConfig();
  const base: LocalAiStatus = {
    online: false,
    url: cfg.url,
    model: cfg.model,
    numCtx: cfg.numCtx,
    hasApiKey: Boolean(cfg.apiKey),
    source: cfg.source,
    installedModels: [],
    modelReady: false,
    message: '',
  };

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const res = await fetch(`${cfg.url}/api/tags`, {
      method: 'GET',
      headers: buildAuthHeaders(cfg),
      signal: controller.signal,
    });
    clearTimeout(timer);

    if (!res.ok) {
      return {
        ...base,
        message: `Local AI returned HTTP ${res.status} at ${cfg.url}`,
      };
    }

    const data: any = await res.json();
    const names: string[] = Array.isArray(data?.models)
      ? data.models.map((m: any) => String(m?.name || '')).filter(Boolean)
      : [];
    const modelReady = names.some(
      (n) => n === cfg.model || n.startsWith(`${cfg.model}:`) || cfg.model.startsWith(`${n}:`)
    );

    return {
      ...base,
      online: true,
      installedModels: names,
      modelReady,
      message: modelReady
        ? `Local AI online (${cfg.model})`
        : `Ollama online at ${cfg.url}, but model "${cfg.model}" not found (installed: ${names.join(', ') || 'none'})`,
    };
  } catch (err: any) {
    return {
      ...base,
      message: `Cannot reach Local AI at ${cfg.url} (${err?.name === 'AbortError' ? 'timeout' : err?.message || 'offline'})`,
    };
  }
}

// ───────────────────────── Ollama Chat & Vision API ─────────────────────────

export async function callLocalAiChat(params: {
  prompt: string;
  system?: string;
  imagesBase64?: string[];
  temperature?: number;
  formatJson?: boolean;
  timeoutMs?: number;
  numCtxOverride?: number;
}): Promise<string> {
  const cfg = getLocalAiConfig();
  const messages: Array<Record<string, unknown>> = [];
  if (params.system) {
    messages.push({ role: 'system', content: params.system });
  }
  const userMsg: Record<string, unknown> = { role: 'user', content: params.prompt };
  if (params.imagesBase64?.length) {
    userMsg.images = params.imagesBase64;
  }
  messages.push(userMsg);

  const payload: Record<string, unknown> = {
    model: cfg.model,
    messages,
    stream: false,
    keep_alive: cfg.keepAlive,
    options: {
      num_ctx: params.numCtxOverride || cfg.numCtx,
      temperature: params.temperature ?? 0.1,
    },
  };
  if (params.formatJson) {
    payload.format = 'json';
  }

  const controller = new AbortController();
  const timeoutMs = params.timeoutMs ?? 180_000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(`${cfg.url}/api/chat`, {
      method: 'POST',
      headers: buildAuthHeaders(cfg),
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`Local AI HTTP ${res.status}: ${txt.slice(0, 200)}`);
    }
    const data: any = await res.json();
    if (data?.error) throw new Error(`Local AI error: ${data.error}`);
    return String(data?.message?.content ?? '').trim();
  } finally {
    clearTimeout(timer);
  }
}

/** Robust JSON extraction from LLM responses (handles markdown fences and surrounding prose). */
export function parseLooseJson<T = any>(raw: string): T | null {
  const s = String(raw || '').trim();
  if (!s) return null;
  const cleaned = s
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  try {
    return JSON.parse(cleaned) as T;
  } catch {}

  // Try matching outer array or object
  const firstObj = cleaned.indexOf('{');
  const firstArr = cleaned.indexOf('[');
  let start = -1;
  let openCh = '';
  let closeCh = '';
  if (firstArr >= 0 && (firstObj < 0 || firstArr < firstObj)) {
    start = firstArr;
    openCh = '[';
    closeCh = ']';
  } else if (firstObj >= 0) {
    start = firstObj;
    openCh = '{';
    closeCh = '}';
  }
  if (start < 0) return null;
  const end = cleaned.lastIndexOf(closeCh);
  if (end <= start) return null;
  try {
    return JSON.parse(cleaned.slice(start, end + 1)) as T;
  } catch {
    return null;
  }
}

// ───────────────────────── OCR Cache & Structured Document Result ─────────────────────────

export type DocOcrKind = 'POD' | 'BOL' | 'RateCon' | 'Shop/Repair' | 'Receipt/Scale' | 'ELD/Chat' | 'Other' | 'Unreadable';

export interface DocumentOcrResult {
  cacheKey: string;
  sourceType: 'photo' | 'pdf' | 'camscanner';
  status: 'ok' | 'manual_check' | 'error';
  docType: DocOcrKind;
  loadNumber: string;
  actualDate: string | null; // YYYY-MM-DD (delivery/arrival/service date from document)
  timeIn: string | null; // HH:mm
  timeOut: string | null; // HH:mm (delivery completion / departure)
  signed: boolean;
  lateOrIssueNote: string;
  summary: string;
  rawTextSnippet: string;
  url?: string;
  processedAt: string;
}

const ocrCache = new Map<string, DocumentOcrResult>();
let ocrCacheLoaded = false;

function ensureOcrCacheLoaded(): void {
  if (ocrCacheLoaded) return;
  ocrCacheLoaded = true;
  try {
    if (fs.existsSync(OCR_CACHE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(OCR_CACHE_FILE, 'utf-8'));
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (item && typeof item.cacheKey === 'string') {
            ocrCache.set(item.cacheKey, item);
          }
        }
      }
    }
  } catch {}
}

function saveOcrCache(): void {
  try {
    const arr = [...ocrCache.values()]
      .sort((a, b) => (b.processedAt || '').localeCompare(a.processedAt || ''))
      .slice(0, MAX_OCR_CACHE_ENTRIES);
    fs.writeFileSync(OCR_CACHE_FILE, JSON.stringify(arr, null, 2));
  } catch (err) {
    console.warn('[LocalAI] Failed to save OCR cache:', (err as any)?.message || err);
  }
}

export function getCachedOcr(cacheKey: string): DocumentOcrResult | undefined {
  ensureOcrCacheLoaded();
  return ocrCache.get(cacheKey);
}

export function setCachedOcr(result: DocumentOcrResult): void {
  ensureOcrCacheLoaded();
  ocrCache.set(result.cacheKey, result);
  saveOcrCache();
}

// ───────────────────────── Image / PDF / Tesseract Helpers ─────────────────────────

/** Runs local `tesseract` CLI if available for fast, exact printed text extraction on POD/BOL images. */
async function runTesseractText(imgBuffer: Buffer): Promise<string> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'recon-ocr-'));
  const imgPath = path.join(tmpDir, 'doc.png');
  try {
    fs.writeFileSync(imgPath, imgBuffer);
    const { stdout } = await execFileAsync('tesseract', [imgPath, 'stdout', '--psm', '6'], {
      timeout: 20_000,
      maxBuffer: 2 * 1024 * 1024,
    });
    return String(stdout || '').replace(/\s+\n/g, '\n').trim().slice(0, 2200);
  } catch {
    return '';
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
}

/** Downscales image to <= 1024px JPEG using local Python Pillow if available (saves GTX 1650 VRAM); falls back to raw bytes. */
async function prepareImageForVision(imgBuffer: Buffer): Promise<string> {
  // If already small (< 260 KB), send directly to Ollama without spawning a subprocess
  if (imgBuffer.length <= 260_000) {
    return imgBuffer.toString('base64');
  }

  const pyCandidates = [
    path.resolve('..', '.venv', 'bin', 'python3'),
    path.resolve('.venv', 'bin', 'python3'),
    'python3',
  ];
  const pyBin = pyCandidates.find((p) => p === 'python3' || fs.existsSync(p));
  if (!pyBin) return imgBuffer.toString('base64');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'recon-img-'));
  const inPath = path.join(tmpDir, 'in.bin');
  const outPath = path.join(tmpDir, 'out.jpg');
  try {
    fs.writeFileSync(inPath, imgBuffer);
    const script = `
from PIL import Image
import sys
im = Image.open(sys.argv[1]).convert("RGB")
im.thumbnail((1024, 1024))
im.save(sys.argv[2], format="JPEG", quality=82)
`;
    await execFileAsync(pyBin, ['-c', script, inPath, outPath], { timeout: 10_000 });
    if (fs.existsSync(outPath)) {
      return fs.readFileSync(outPath).toString('base64');
    }
  } catch {
    // Fallback to raw bytes if Pillow is unavailable
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
  return imgBuffer.toString('base64');
}

/** Converts first 1-2 pages of a PDF buffer into PNG buffers via `pdftoppm`, or calls remote bridge if configured. */
export async function renderPdfToPngs(pdfBuffer: Buffer, maxPages = 2): Promise<Buffer[]> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'recon-pdf-'));
  const pdfPath = path.join(tmpDir, 'doc.pdf');
  const outPrefix = path.join(tmpDir, 'page');
  try {
    fs.writeFileSync(pdfPath, pdfBuffer);
    await execFileAsync('pdftoppm', ['-png', '-r', '140', '-f', '1', '-l', String(maxPages), pdfPath, outPrefix], {
      timeout: 25_000,
    });
    const files = fs
      .readdirSync(tmpDir)
      .filter((f) => f.startsWith('page') && f.endsWith('.png'))
      .sort();
    return files.slice(0, maxPages).map((f) => fs.readFileSync(path.join(tmpDir, f)));
  } catch {
    // If local pdftoppm isn't available (e.g., on Render), try calling the laptop Local AI bridge helper
    const cfg = getLocalAiConfig();
    if (!cfg.url.includes('127.0.0.1') && !cfg.url.includes('localhost')) {
      try {
        const res = await fetch(`${cfg.url}/bridge/pdf-to-png`, {
          method: 'POST',
          headers: buildAuthHeaders(cfg),
          body: JSON.stringify({ pdfBase64: pdfBuffer.toString('base64'), maxPages }),
        });
        if (res.ok) {
          const data: any = await res.json();
          if (Array.isArray(data?.pages)) {
            return data.pages.map((b64: string) => Buffer.from(b64, 'base64'));
          }
        }
      } catch {}
    }
    return [];
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
}

/** Fallback plain-text extraction from uncompressed PDF text streams if rendering fails. */
function extractFallbackPdfStrings(pdfBuffer: Buffer): string {
  const raw = pdfBuffer.toString('latin1');
  const matches = raw.match(/\(([^()\\]{3,140})\)/g) ?? [];
  const words = matches
    .map((m) => m.slice(1, -1).replace(/[^\x20-\x7E]/g, ' ').trim())
    .filter((s) => /[A-Za-z0-9]{2,}/.test(s));
  return words.join(' ').slice(0, 1800);
}

// ───────────────────────── Vision OCR for Trucking Documents (BOL / POD / Shop) ─────────────────────────

export async function ocrTruckingImage(params: {
  cacheKey: string;
  sourceType: 'photo' | 'pdf' | 'camscanner';
  imageBuffers: Buffer[];
  caption?: string;
  msgDateET?: string;
  url?: string;
  force?: boolean;
}): Promise<DocumentOcrResult> {
  if (!params.force) {
    const cached = getCachedOcr(params.cacheKey);
    if (cached) return cached;
  }

  const nowIso = new Date().toISOString();
  const images = params.imageBuffers.slice(0, 2);
  if (!images.length) {
    const empty: DocumentOcrResult = {
      cacheKey: params.cacheKey,
      sourceType: params.sourceType,
      status: 'manual_check',
      docType: 'Unreadable',
      loadNumber: '',
      actualDate: null,
      timeIn: null,
      timeOut: null,
      signed: false,
      lateOrIssueNote: 'No image page available for OCR',
      summary: 'Document could not be rendered for OCR — check manually.',
      rawTextSnippet: '',
      url: params.url,
      processedAt: nowIso,
    };
    setCachedOcr(empty);
    return empty;
  }

  // 1. Fast local tesseract pass (gives exact printed numbers/stamps to assist gemma3:4b)
  const tessTexts: string[] = [];
  for (const buf of images) {
    const txt = await runTesseractText(buf);
    if (txt) tessTexts.push(txt);
  }
  const combinedTess = tessTexts.join('\n---\n').slice(0, 1600);

  // 2. Prepare resized image(s) for Local Ollama Vision (send 1st page to keep 4GB VRAM super fast)
  const b64 = await prepareImageForVision(images[0]);

  const hintDate = params.msgDateET || '';
  const prompt = `You are a trucking dispatch & POD/BOL document auditor. Read this document image carefully.
Message sent time (ET): ${hintDate || 'unknown'}
Caption/context: ${(params.caption || '').slice(0, 200) || '(none)'}
${combinedTess ? `OCR text helper:\n"""${combinedTess.slice(0, 900)}"""` : ''}

Extract actual delivery / pickup / repair info and respond ONLY with a raw JSON object:
{
  "docType": "POD" | "BOL" | "RateCon" | "Shop/Repair" | "Receipt/Scale" | "ELD/Chat" | "Other",
  "loadNumber": "string or empty",
  "actualDate": "YYYY-MM-DD or null (date stamped/signed on POD/BOL/invoice; use message year if year missing)",
  "timeIn": "HH:mm (24h) or null (check-in / arrival time stamped on document)",
  "timeOut": "HH:mm (24h) or null (check-out / unloaded / signed departure time stamped on document)",
  "signed": true or false,
  "lateOrIssueNote": "brief note on detention, late arrival, OS&D, damaged freight, repair reason, or empty string",
  "summary": "1 concise sentence summarizing what this document proves (e.g. 'Signed POD delivered 2026-12-04, IN 14:15 OUT 18:40, 4h detention')"
}`;

  try {
    const raw = await callLocalAiChat({
      prompt,
      imagesBase64: [b64],
      temperature: 0.05,
      formatJson: true,
      timeoutMs: 120_000,
    });
    const parsed = parseLooseJson<Record<string, any>>(raw) || {};

    const validTypes: DocOcrKind[] = ['POD', 'BOL', 'RateCon', 'Shop/Repair', 'Receipt/Scale', 'ELD/Chat', 'Other'];
    const docType: DocOcrKind = validTypes.includes(parsed.docType) ? parsed.docType : 'Other';
    const actualDate =
      typeof parsed.actualDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(parsed.actualDate.trim())
        ? parsed.actualDate.trim()
        : null;
    const normT = (v: unknown) => {
      const s = String(v ?? '').trim();
      return /^([01]\d|2[0-3]):[0-5]\d$/.test(s) ? s : null;
    };

    const result: DocumentOcrResult = {
      cacheKey: params.cacheKey,
      sourceType: params.sourceType,
      status: 'ok',
      docType,
      loadNumber: String(parsed.loadNumber ?? '').trim().slice(0, 40),
      actualDate,
      timeIn: normT(parsed.timeIn),
      timeOut: normT(parsed.timeOut),
      signed: Boolean(parsed.signed),
      lateOrIssueNote: String(parsed.lateOrIssueNote ?? '').trim().slice(0, 180),
      summary: String(parsed.summary ?? '').trim().slice(0, 220) || `${docType} scanned`,
      rawTextSnippet: combinedTess.slice(0, 400),
      url: params.url,
      processedAt: nowIso,
    };
    setCachedOcr(result);
    return result;
  } catch (err: any) {
    // If Ollama Vision failed/offline, still preserve tesseract text if we got it!
    const fallback: DocumentOcrResult = {
      cacheKey: params.cacheKey,
      sourceType: params.sourceType,
      status: combinedTess ? 'ok' : 'error',
      docType: /\bpod\b|proof of delivery|received by|consignee/i.test(combinedTess)
        ? 'POD'
        : /\bbol\b|bill of lading|shipper/i.test(combinedTess)
        ? 'BOL'
        : /\binvoice|repair|mechanic|tire|shop\b/i.test(combinedTess)
        ? 'Shop/Repair'
        : 'Other',
      loadNumber: (/\b(?:load|bol|pro|order)\s*[#:]?\s*([A-Za-z0-9-]{4,18})/i.exec(combinedTess)?.[1] ?? '').slice(0, 40),
      actualDate: null,
      timeIn: null,
      timeOut: null,
      signed: /\bsign|received\b/i.test(combinedTess),
      lateOrIssueNote: err?.message ? `Vision OCR fallback: ${String(err.message).slice(0, 80)}` : '',
      summary: combinedTess ? `Text OCR: ${combinedTess.slice(0, 150)}` : 'Could not OCR image (Local AI unavailable)',
      rawTextSnippet: combinedTess.slice(0, 400),
      url: params.url,
      processedAt: nowIso,
    };
    if (combinedTess) setCachedOcr(fallback);
    return fallback;
  }
}

export async function ocrTruckingPdf(params: {
  cacheKey: string;
  pdfBuffer: Buffer;
  caption?: string;
  msgDateET?: string;
  url?: string;
  force?: boolean;
}): Promise<DocumentOcrResult> {
  if (!params.force) {
    const cached = getCachedOcr(params.cacheKey);
    if (cached) return cached;
  }

  const pngs = await renderPdfToPngs(params.pdfBuffer, 2);
  if (pngs.length) {
    return ocrTruckingImage({
      cacheKey: params.cacheKey,
      sourceType: 'pdf',
      imageBuffers: pngs,
      caption: params.caption,
      msgDateET: params.msgDateET,
      url: params.url,
      force: params.force,
    });
  }

  // Fallback: extract text strings directly from PDF and parse with Local AI text call
  const fallbackText = extractFallbackPdfStrings(params.pdfBuffer);
  const nowIso = new Date().toISOString();
  if (!fallbackText) {
    const res: DocumentOcrResult = {
      cacheKey: params.cacheKey,
      sourceType: 'pdf',
      status: 'manual_check',
      docType: 'Unreadable',
      loadNumber: '',
      actualDate: null,
      timeIn: null,
      timeOut: null,
      signed: false,
      lateOrIssueNote: 'PDF could not be rendered (install pdftoppm or open manually)',
      summary: 'Scanned PDF requires manual check.',
      rawTextSnippet: '',
      url: params.url,
      processedAt: nowIso,
    };
    setCachedOcr(res);
    return res;
  }

  try {
    const raw = await callLocalAiChat({
      prompt: `Extract BOL/POD delivery details from this PDF text. Message date: ${params.msgDateET || 'unknown'}.\nText:\n"""${fallbackText.slice(0, 1400)}"""\nReturn raw JSON: {"docType":"POD"|"BOL"|"RateCon"|"Shop/Repair"|"Other","loadNumber":"","actualDate":"YYYY-MM-DD or null","timeIn":"HH:mm or null","timeOut":"HH:mm or null","signed":false,"lateOrIssueNote":"","summary":""}`,
      temperature: 0.05,
      formatJson: true,
      timeoutMs: 60_000,
    });
    const p = parseLooseJson<Record<string, any>>(raw) || {};
    const out: DocumentOcrResult = {
      cacheKey: params.cacheKey,
      sourceType: 'pdf',
      status: 'ok',
      docType: (['POD', 'BOL', 'RateCon', 'Shop/Repair', 'Receipt/Scale', 'ELD/Chat', 'Other'].includes(p.docType)
        ? p.docType
        : 'Other') as DocOcrKind,
      loadNumber: String(p.loadNumber ?? '').trim().slice(0, 40),
      actualDate: typeof p.actualDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(p.actualDate) ? p.actualDate : null,
      timeIn: typeof p.timeIn === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(p.timeIn) ? p.timeIn : null,
      timeOut: typeof p.timeOut === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(p.timeOut) ? p.timeOut : null,
      signed: Boolean(p.signed),
      lateOrIssueNote: String(p.lateOrIssueNote ?? '').trim().slice(0, 180),
      summary: String(p.summary ?? '').trim().slice(0, 220) || 'PDF text analyzed',
      rawTextSnippet: fallbackText.slice(0, 400),
      url: params.url,
      processedAt: nowIso,
    };
    setCachedOcr(out);
    return out;
  } catch {
    return {
      cacheKey: params.cacheKey,
      sourceType: 'pdf',
      status: 'manual_check',
      docType: 'Other',
      loadNumber: '',
      actualDate: null,
      timeIn: null,
      timeOut: null,
      signed: false,
      lateOrIssueNote: 'Could not parse PDF with Local AI',
      summary: fallbackText.slice(0, 160),
      rawTextSnippet: fallbackText.slice(0, 400),
      url: params.url,
      processedAt: nowIso,
    };
  }
}

// ───────────────────────── CamScanner Public Share Link Reader ─────────────────────────

const CAMSCANNER_URL_RE =
  /https?:\/\/(?:[a-z0-9-]+\.)?(?:camscanner\.com|cc\.co|intsig\.net)\/[^\s<>"')\]}]+/gi;

export function extractCamScannerUrls(text: string): string[] {
  if (!text) return [];
  const raw = text.match(CAMSCANNER_URL_RE) ?? [];
  const cleaned = raw.map((u) => u.replace(/[.,;:!?]+$/, '').trim()).filter(Boolean);
  return [...new Set(cleaned)];
}

/**
 * Safely fetches a public CamScanner share link (no CAPTCHA/anti-bot bypass).
 * Supports direct PDF/image responses or public HTML pages exposing og:image / embedded share image URLs.
 * If expired, password-protected, or JS/anti-bot gated, returns status="manual_check" with the clickable URL.
 */
export async function fetchAndOcrCamScannerUrl(params: {
  url: string;
  caption?: string;
  msgDateET?: string;
  force?: boolean;
}): Promise<DocumentOcrResult> {
  const urlHash = createHash('sha256').update(params.url).digest('hex').slice(0, 16);
  const cacheKey = `camscanner:${urlHash}`;
  if (!params.force) {
    const cached = getCachedOcr(cacheKey);
    if (cached) return cached;
  }

  const nowIso = new Date().toISOString();
  const manualFallback = (reason: string): DocumentOcrResult => {
    const r: DocumentOcrResult = {
      cacheKey,
      sourceType: 'camscanner',
      status: 'manual_check',
      docType: 'Unreadable',
      loadNumber: '',
      actualDate: null,
      timeIn: null,
      timeOut: null,
      signed: false,
      lateOrIssueNote: reason,
      summary: `CamScanner link (${reason}) — open link manually to verify POD/BOL.`,
      rawTextSnippet: '',
      url: params.url,
      processedAt: nowIso,
    };
    setCachedOcr(r);
    return r;
  };

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    const res = await fetch(params.url, {
      method: 'GET',
      redirect: 'follow',
      headers: {
        'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        Accept: 'text/html,application/pdf,image/*,*/*;q=0.8',
      },
      signal: controller.signal,
    });
    clearTimeout(timer);

    if (!res.ok) {
      return manualFallback(`HTTP ${res.status} — link may be expired or private`);
    }

    const ct = (res.headers.get('content-type') || '').toLowerCase();

    // Case 1: Direct PDF download
    if (ct.includes('application/pdf')) {
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > 12 * 1024 * 1024) return manualFallback('PDF too large (>12 MB)');
      return ocrTruckingPdf({
        cacheKey,
        pdfBuffer: buf,
        caption: params.caption,
        msgDateET: params.msgDateET,
        url: params.url,
        force: params.force,
      });
    }

    // Case 2: Direct Image
    if (ct.startsWith('image/')) {
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > 10 * 1024 * 1024) return manualFallback('Image too large (>10 MB)');
      return ocrTruckingImage({
        cacheKey,
        sourceType: 'camscanner',
        imageBuffers: [buf],
        caption: params.caption,
        msgDateET: params.msgDateET,
        url: params.url,
        force: params.force,
      });
    }

    // Case 3: HTML Share Page -> inspect safely for public image/PDF URLs
    const html = (await res.text()).slice(0, 250_000);
    if (/\b(captcha|verify you are human|cloudflare|turnstile|access denied)\b/i.test(html)) {
      return manualFallback('protected by verification check — open manually');
    }
    if (/\b(enter\s+password|password\s+required|link\s+has\s+expired|share\s+expired|file\s+not\s+found)\b/i.test(html)) {
      return manualFallback('expired or password-protected');
    }

    // Look for direct PDF link in HTML/JSON
    const pdfUrls = html.match(/https?:\/\/[^"'\s\\]+\.pdf(?:\?[^"'\s\\]*)?/gi) ?? [];
    for (const pUrl of [...new Set(pdfUrls)].slice(0, 1)) {
      try {
        const pr = await fetch(pUrl.replace(/\\u002F/g, '/'), { redirect: 'follow' });
        if (pr.ok && (pr.headers.get('content-type') || '').includes('pdf')) {
          const buf = Buffer.from(await pr.arrayBuffer());
          if (buf.length > 1000 && buf.length <= 12 * 1024 * 1024) {
            return ocrTruckingPdf({
              cacheKey,
              pdfBuffer: buf,
              caption: params.caption,
              msgDateET: params.msgDateET,
              url: params.url,
              force: params.force,
            });
          }
        }
      } catch {}
    }

    // Look for embedded document image URLs (exclude logos/icons/avatars)
    const imgCandidates: string[] = [];
    const ogMatch = /<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i.exec(html);
    if (ogMatch?.[1] && !/logo|favicon|icon|banner|share_default/i.test(ogMatch[1])) {
      imgCandidates.push(ogMatch[1]);
    }
    const jsonImgMatches =
      html.matchAll(/"(?:img_url|pic_url|image_url|page_url|thumb_url|share_img|url)"\s*:\s*"(https?:\\?\/\\?\/[^"]+?\.(?:jpg|jpeg|png|webp)[^"]*)"/gi) ??
      [];
    for (const m of jsonImgMatches) {
      const u = m[1].replace(/\\\//g, '/').replace(/\\u0026/g, '&');
      if (!/logo|favicon|icon|avatar|banner|qr/i.test(u)) imgCandidates.push(u);
    }

    const uniqueImgs = [...new Set(imgCandidates)].slice(0, 2);
    const buffers: Buffer[] = [];
    for (const iUrl of uniqueImgs) {
      try {
        const ir = await fetch(iUrl, { redirect: 'follow' });
        const ict = (ir.headers.get('content-type') || '').toLowerCase();
        if (ir.ok && ict.startsWith('image/')) {
          const b = Buffer.from(await ir.arrayBuffer());
          if (b.length > 4000 && b.length <= 10 * 1024 * 1024) buffers.push(b);
        }
      } catch {}
    }

    if (buffers.length) {
      return ocrTruckingImage({
        cacheKey,
        sourceType: 'camscanner',
        imageBuffers: buffers,
        caption: params.caption,
        msgDateET: params.msgDateET,
        url: params.url,
        force: params.force,
      });
    }

    return manualFallback('dynamic share page without direct public image/PDF — open manually');
  } catch (err: any) {
    return manualFallback(err?.name === 'AbortError' ? 'request timed out' : 'could not fetch link');
  }
}
