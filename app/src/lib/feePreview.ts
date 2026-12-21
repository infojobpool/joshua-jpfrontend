import axiosInstance from "@/lib/axiosInstance";

export type FeePreviewRole = "poster" | "tasker";

/** Taskmaster checkout: platform fee + GST are added on top of the task budget. */
export const POSTER_FEES_ON_TOP_NOTE =
  "Platform fee and GST on that fee are added at checkout. Your total payment is shown below.";

/** @deprecated Use POSTER_FEES_ON_TOP_NOTE — kept for imports that may still reference the old name. */
export const POSTER_INCLUSIVE_FEE_NOTE = POSTER_FEES_ON_TOP_NOTE;

/** Line item in the fee breakdown (`kind` may include `"total"` for a summary row). */
export interface FeeLine {
  id?: string;
  label: string;
  amount: number;
  kind?: string;
}

/** Poster-side fee preview (checkout / post-task estimate). */
export interface PosterFeeData {
  role?: "poster";
  bid_amount?: number;
  platform_fee?: number;
  taxes?: number;
  commission_amount?: number;
  gst_amount?: number;
  payable_amount?: number;
  /** Razorpay total — task budget + platform fee + GST when fees_on_top. */
  fees_on_top?: boolean;
  /** Approx. tasker payout after tasker-side deductions from the bid. */
  tasker_net_amount?: number;
  promo_fees_waived?: boolean;
  promo_waiver_amount?: number;
  lines?: FeeLine[];
  tasker_net_preview?: TaskerFeeData;
  [key: string]: unknown;
}

/** Tasker-side estimate: platform fee + GST on fee deducted from the bid. */
export interface TaskerFeeData {
  role?: "tasker";
  bid_amount?: number;
  platform_fee?: number;
  platform_fee_rate?: number;
  gst_rate?: number;
  /** GST on platform fee (mirrors `gst_amount` when both are returned). */
  reference_taxes?: number;
  commission_amount?: number;
  gst_amount?: number;
  estimated_net?: number;
  payable_amount?: number;
  fees_deducted_from_bid?: boolean;
  promo_fees_waived?: boolean;
  promo_waiver_amount?: number;
  lines?: FeeLine[];
  [key: string]: unknown;
}

type FeePreviewApiEnvelope = {
  status_code?: number;
  message?: string;
  data?: PosterFeeData | TaskerFeeData;
};

/** Global fee rates from GET /fee-config/ — drives instant local estimates; batch/API refresh for promos. */
export type FeeConfig = {
  poster_platform_rate?: number;
  tasker_platform_rate?: number;
  gst_rate?: number;
  fees_on_top?: boolean;
  promo_fees_waived?: boolean;
  /** When true, checkout uses POST /demo/complete-task-payment/ instead of Razorpay. */
  demo_payment?: boolean;
  version?: number;
};

function readConfigRate(raw: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const v = raw[key];
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string" && v.trim() && !Number.isNaN(Number(v))) return Number(v);
  }
  return undefined;
}

/** API returns poster_platform_fee_rate / tasker_platform_fee_rate — normalize to one shape. */
export function normalizeFeeConfig(raw: unknown): FeeConfig | null {
  if (!raw || typeof raw !== "object") return null;
  const bag = raw as Record<string, unknown>;
  const poster = readConfigRate(
    bag,
    "poster_platform_rate",
    "poster_platform_fee_rate",
    "poster_fee_rate",
  );
  const tasker = readConfigRate(
    bag,
    "tasker_platform_rate",
    "tasker_platform_fee_rate",
    "tasker_fee_rate",
  );
  const gst = readConfigRate(bag, "gst_rate", "gst");
  if (poster == null && tasker == null && gst == null) return null;
  return {
    poster_platform_rate: poster,
    tasker_platform_rate: tasker,
    gst_rate: gst,
    fees_on_top: bag.fees_on_top === true || bag.fees_on_top === 1,
    promo_fees_waived:
      bag.promo_fees_waived === true ||
      bag.promo_fees_waived === 1 ||
      bag.promo_fees_waived === "true",
    demo_payment:
      bag.demo_payment === true || bag.demo_payment === 1 || bag.demo_payment === "true",
    version: typeof bag.version === "number" ? bag.version : undefined,
  };
}

function truthyDemoFlag(value: unknown): boolean {
  return value === true || value === 1 || value === "true";
}

/** Demo/staging checkout — no Razorpay; server marks payment captured via /demo/complete-task-payment/. */
export function isDemoPaymentEnabled(fees?: PosterFeeData | null): boolean {
  if (process.env.NEXT_PUBLIC_DEMO_PAYMENT === "true") return true;
  if (fees && truthyDemoFlag(fees.demo_payment)) return true;
  const cfg = getFeeConfigSync();
  return truthyDemoFlag(cfg?.demo_payment);
}

/** True when amounts were computed client-side from fee-config (not yet confirmed by API). */
export type FeePreviewMeta = {
  isEstimate?: boolean;
  isRefreshing?: boolean;
};

type FeeConfigEnvelope = {
  status_code?: number;
  message?: string;
  data?: FeeConfig;
};

let feeConfigCache: { data: FeeConfig; at: number } | null = null;
let feeConfigInflight: Promise<FeeConfig | null> | null = null;
const FEE_CONFIG_CACHE_MS = 300_000;

export async function fetchFeeConfig(): Promise<FeeConfig | null> {
  if (feeConfigCache && Date.now() - feeConfigCache.at < FEE_CONFIG_CACHE_MS) {
    return feeConfigCache.data;
  }
  if (feeConfigInflight) return feeConfigInflight;

  feeConfigInflight = (async () => {
    try {
      const { data: raw } = await axiosInstance.get<FeeConfigEnvelope | FeeConfig>("/fee-config/");
      const body = raw as FeeConfigEnvelope;
      let config: FeeConfig | null = null;
      if (body && typeof body === "object" && "status_code" in body) {
        if (body.status_code === 200 && body.data) config = normalizeFeeConfig(body.data);
      } else if (raw && typeof raw === "object") {
        config = normalizeFeeConfig(raw);
      }
      if (config) {
        feeConfigCache = { data: config, at: Date.now() };
      }
      return config;
    } catch {
      return null;
    } finally {
      feeConfigInflight = null;
    }
  })();

  return feeConfigInflight;
}

/** Cached config for synchronous local estimates (null until first fetch). */
export function getFeeConfigSync(): FeeConfig | null {
  return feeConfigCache?.data ?? null;
}

/** Call once on app load — idempotent. */
export function warmFeeEngine(): Promise<FeeConfig | null> {
  return fetchFeeConfig();
}

function normalizeRate(rate: number | undefined): number {
  if (rate == null || !Number.isFinite(rate)) return 0;
  return rate <= 1 ? rate : rate / 100;
}

function normalizeFeePreviewData(data: PosterFeeData | TaskerFeeData): PosterFeeData | TaskerFeeData {
  if (Array.isArray(data.lines)) {
    data.lines = data.lines
      .filter((line): line is FeeLine => line != null && typeof line === "object")
      .map((line) => ({
        id: typeof line.id === "string" ? line.id : undefined,
        label: typeof line.label === "string" ? line.label : "",
        amount: Number(line.amount) || 0,
        kind: typeof line.kind === "string" ? line.kind : undefined,
      }));
  } else {
    delete data.lines;
  }
  return data;
}

/** Instant estimate from cached fee-config (no network). */
export function estimateFeePreviewLocal(
  bidAmount: number,
  role: FeePreviewRole,
  config: FeeConfig,
): PosterFeeData | TaskerFeeData | null {
  const bid = Math.round(bidAmount);
  if (bid <= 0) return null;

  const gstRate = normalizeRate(config.gst_rate);

  if (role === "tasker") {
    const platformRate = normalizeRate(config.tasker_platform_rate);
    const platformFee = Math.round(bid * platformRate);
    const gst = Math.round(platformFee * gstRate);
    const net = bid - platformFee - gst;
    return {
      role: "tasker",
      bid_amount: bid,
      platform_fee: platformFee,
      commission_amount: platformFee,
      gst_amount: gst,
      reference_taxes: gst,
      estimated_net: net,
      fees_deducted_from_bid: true,
      platform_fee_rate: config.tasker_platform_rate,
      gst_rate: config.gst_rate,
      _is_local_estimate: true,
    } as TaskerFeeData;
  }

  const platformRate = normalizeRate(config.poster_platform_rate);
  const platformFee = Math.round(bid * platformRate);
  const gst = Math.round(platformFee * gstRate);
  const payable = bid + platformFee + gst;
  const taskerRate = normalizeRate(config.tasker_platform_rate);
  const taskerPlatformFee = Math.round(bid * taskerRate);
  const taskerGst = Math.round(taskerPlatformFee * gstRate);
  const taskerNet = bid - taskerPlatformFee - taskerGst;

  return {
    role: "poster",
    bid_amount: bid,
    platform_fee: platformFee,
    commission_amount: platformFee,
    gst_amount: gst,
    payable_amount: payable,
    fees_on_top: config.fees_on_top ?? true,
    tasker_net_amount: taskerNet,
    _is_local_estimate: true,
  } as PosterFeeData;
}

export function getCachedFeePreview(
  bidAmount: number,
  role: FeePreviewRole,
): PosterFeeData | TaskerFeeData | null {
  const key = feePreviewCacheKey(bidAmount, role);
  const hit = feePreviewCache.get(key);
  if (hit && Date.now() - hit.at < FEE_PREVIEW_CACHE_MS) {
    return hit.data;
  }
  return null;
}

/** Cache → local config math. No network. */
export function resolveFeePreviewInstant(
  bidAmount: number,
  role: FeePreviewRole,
): PosterFeeData | TaskerFeeData | null {
  const cached = getCachedFeePreview(bidAmount, role);
  if (cached) return cached;
  const config = getFeeConfigSync();
  if (!config) return null;
  return estimateFeePreviewLocal(bidAmount, role, config);
}

const FEE_BATCH_DEBOUNCE_MS = 600;
const batchTimers = new Map<string, ReturnType<typeof setTimeout>>();
const batchPendingAmounts = new Map<string, Set<number>>();
const batchCallbacks = new Map<string, Set<(amount: number, data: PosterFeeData | TaskerFeeData) => void>>();

function batchKey(role: FeePreviewRole): string {
  return role;
}

/** Debounced POST /fee-preview/batch/ — one call after typing stops, not per keystroke. */
export function scheduleFeePreviewBatchRefresh(
  bidAmount: number,
  role: FeePreviewRole,
  onUpdated?: (data: PosterFeeData | TaskerFeeData) => void,
): void {
  const amount = Math.round(bidAmount);
  if (amount <= 0) return;

  const key = batchKey(role);
  if (onUpdated) {
    let cbs = batchCallbacks.get(key);
    if (!cbs) {
      cbs = new Set();
      batchCallbacks.set(key, cbs);
    }
    cbs.add((amt, data) => {
      if (amt === amount) onUpdated(data);
    });
  }

  let amounts = batchPendingAmounts.get(key);
  if (!amounts) {
    amounts = new Set();
    batchPendingAmounts.set(key, amounts);
  }
  amounts.add(amount);

  const existing = batchTimers.get(key);
  if (existing) clearTimeout(existing);

  batchTimers.set(
    key,
    setTimeout(() => {
      batchTimers.delete(key);
      const toFetch = [...(batchPendingAmounts.get(key) ?? [])];
      batchPendingAmounts.set(key, new Set());
      const callbacks = batchCallbacks.get(key);
      batchCallbacks.set(key, new Set());

      if (toFetch.length === 0) return;

      void fetchFeePreviewBatch(toFetch, role)
        .then((map) => {
          map.forEach((data, amt) => {
            callbacks?.forEach((cb) => cb(amt, data));
          });
        })
        .catch(() => {
          /* keep local estimate visible */
        });
    }, FEE_BATCH_DEBOUNCE_MS),
  );
}

export function cancelFeePreviewBatchRefresh(role: FeePreviewRole): void {
  const key = batchKey(role);
  const t = batchTimers.get(key);
  if (t) clearTimeout(t);
  batchTimers.delete(key);
  batchPendingAmounts.delete(key);
  batchCallbacks.delete(key);
}

export function formatFeeRatePercent(rate: number | undefined): string {
  if (rate == null || !Number.isFinite(rate)) return "";
  const pct = rate <= 1 ? rate * 100 : rate;
  return `${Math.round(pct)}%`;
}

const FEE_PREVIEW_CACHE_MS = 90_000;
const feePreviewCache = new Map<string, { data: PosterFeeData | TaskerFeeData; at: number }>();
const feePreviewInflight = new Map<string, Promise<PosterFeeData | TaskerFeeData>>();

function feePreviewCacheKey(bidAmount: number, role: FeePreviewRole): string {
  return `${role}:${Math.round(bidAmount)}`;
}

/**
 * POST /fee-preview/ — single source of truth for fee math (matches backend fee_breakdown).
 * In-memory cache + in-flight dedupe so bid modal opens with data already loaded.
 */
export async function fetchFeePreview(
  bidAmount: number,
  role: FeePreviewRole,
): Promise<PosterFeeData | TaskerFeeData> {
  const key = feePreviewCacheKey(bidAmount, role);
  const hit = feePreviewCache.get(key);
  if (hit && Date.now() - hit.at < FEE_PREVIEW_CACHE_MS) {
    return hit.data;
  }

  const pending = feePreviewInflight.get(key);
  if (pending) return pending;

  const promise = (async () => {
    const { data: raw } = await axiosInstance.post<FeePreviewApiEnvelope | PosterFeeData | TaskerFeeData>(
      "/fee-preview/",
      { bid_amount: bidAmount, role },
    );

    const body = raw as FeePreviewApiEnvelope;
    let data: PosterFeeData | TaskerFeeData;
    if (body && typeof body === "object" && "status_code" in body) {
      if (body.status_code !== 200 || body.data == null) {
        throw new Error(body.message || "Unable to load fees");
      }
      data = body.data;
    } else {
      data = raw as PosterFeeData | TaskerFeeData;
    }

    data = normalizeFeePreviewData(data);

    feePreviewCache.set(key, { data, at: Date.now() });
    return data;
  })();

  feePreviewInflight.set(key, promise);
  try {
    return await promise;
  } finally {
    feePreviewInflight.delete(key);
  }
}

type FeePreviewBatchEnvelope = {
  status_code?: number;
  message?: string;
  data?: { previews?: (PosterFeeData | TaskerFeeData)[] } | (PosterFeeData | TaskerFeeData)[];
};

function previewBidAmount(row: PosterFeeData | TaskerFeeData): number {
  const n = row.bid_amount ?? (row as { bidAmount?: number }).bidAmount;
  return typeof n === "number" && Number.isFinite(n) ? Math.round(n) : 0;
}

/** POST /fee-preview/batch/ — pricing tiers and other multi-amount UIs. */
export async function fetchFeePreviewBatch(
  amounts: number[],
  role: FeePreviewRole,
): Promise<Map<number, PosterFeeData | TaskerFeeData>> {
  const unique = [...new Set(amounts.map((a) => Math.round(a)).filter((a) => a > 0))];
  const out = new Map<number, PosterFeeData | TaskerFeeData>();
  if (unique.length === 0) return out;

  const { data: raw } = await axiosInstance.post<FeePreviewBatchEnvelope>(
    "/fee-preview/batch/",
    { role, amounts: unique, bid_amounts: unique },
  );

  const body = raw as FeePreviewBatchEnvelope;
  let rows: (PosterFeeData | TaskerFeeData)[] = [];
  if (body && typeof body === "object" && "status_code" in body) {
    if (body.status_code !== 200) {
      throw new Error(body.message || "Unable to load fees");
    }
    const payload = body.data;
    if (Array.isArray(payload)) rows = payload;
    else if (payload && typeof payload === "object" && Array.isArray(payload.previews)) {
      rows = payload.previews;
    }
  } else if (Array.isArray(raw)) {
    rows = raw as (PosterFeeData | TaskerFeeData)[];
  }

  rows.forEach((row, index) => {
    const key = previewBidAmount(row) || unique[index];
    if (key > 0) {
      const normalized = normalizeFeePreviewData({ ...row });
      out.set(key, normalized);
      feePreviewCache.set(feePreviewCacheKey(key, role), { data: normalized, at: Date.now() });
    }
  });

  return out;
}

/** Tasker fee object returned on POST /bid-a-job/ (authoritative after submit). */
export function parseTaskerFeePreviewFromBidResponse(raw: unknown): TaskerFeeData | null {
  if (!raw || typeof raw !== "object") return null;
  const root = raw as Record<string, unknown>;
  const data = (root.data ?? root) as Record<string, unknown>;
  const fp = data.fee_preview ?? data.feePreview ?? root.fee_preview ?? root.feePreview;
  if (!fp || typeof fp !== "object") return null;
  return fp as TaskerFeeData;
}

export function cacheFeePreview(
  bidAmount: number,
  role: FeePreviewRole,
  data: PosterFeeData | TaskerFeeData,
): void {
  feePreviewCache.set(feePreviewCacheKey(bidAmount, role), { data, at: Date.now() });
}

export function formatInr(amount: number): string {
  return `₹${Math.round(amount).toLocaleString("en-IN")}`;
}

/** Strip rate hints like "(10%)" from API line labels — amounts stay from API. */
export function sanitizeFeeLineLabel(label: string | null | undefined): string {
  const text = typeof label === "string" ? label : "";
  return text
    .replace(/\s*\([^)]*\d+(?:\.\d+)?\s*%[^)]*\)/gi, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

/** User-facing label for a fee line (no hardcoded rates in copy). */
export function feeLineDisplayLabel(line: FeeLine | null | undefined): string {
  if (!line || typeof line !== "object") return "Fee";
  const id = (line.id || "").toLowerCase();
  if (id === "platform_fee") return "Platform fee";
  if (id === "gst" || id === "taxes") return "GST on platform fee";
  if (id === "bid_amount" || id === "task_budget") return "Task budget";
  if (id === "payable" || id === "total") return sanitizeFeeLineLabel(line.label) || "Total to pay";
  const cleaned = sanitizeFeeLineLabel(line.label);
  if (!cleaned) return id ? id.replace(/_/g, " ") : "Fee";
  if (/^platform fee\b/i.test(cleaned)) return "Platform fee";
  if (/^gst\b/i.test(cleaned)) return "GST on platform fee";
  return cleaned;
}

/** Non-total lines for display; total row often has kind === "total". */
export function feeLinesForDisplay(lines: FeeLine[] | undefined): FeeLine[] {
  if (!Array.isArray(lines) || lines.length === 0) return [];
  return lines.filter((l) => l && typeof l === "object" && (l.kind || "").toLowerCase() !== "total");
}

/** Poster UI: hide tasker payout estimate rows (taskmaster only needs their total). */
export function posterFeeLinesForDisplay(lines: FeeLine[] | undefined): FeeLine[] {
  return feeLinesForDisplay(lines).filter((l) => {
    const id = (l.id || "").toLowerCase();
    if (id === "tasker_net" || id === "tasker_net_preview") return false;
    if (/tasker receives|tasker payout|estimated tasker/i.test(String(l.label ?? ""))) return false;
    return true;
  });
}

/** Tasker UI: API deduction lines only (net/total row is shown in the footer). */
export function taskerFeeLinesForDisplay(lines: FeeLine[] | undefined): FeeLine[] {
  return feeLinesForDisplay(lines).filter((l) => {
    const id = (l.id || "").toLowerCase();
    const kind = (l.kind || "").toLowerCase();
    if (kind === "total") return false;
    if (id === "net") return false;
    if (/estimated you receive|you receive/i.test(String(l.label ?? ""))) return false;
    return true;
  });
}

export function feeTotalLine(lines: FeeLine[] | undefined): FeeLine | undefined {
  return lines?.find((l) => (l.kind || "").toLowerCase() === "total");
}

export function posterPayableAmount(d: PosterFeeData, bidFallback: number): number | undefined {
  const fromApi = d.payable_amount ?? feeTotalLine(d.lines)?.amount;
  if (fromApi != null && Number.isFinite(Number(fromApi))) return Number(fromApi);
  const bid = d.bid_amount ?? bidFallback;
  return bid > 0 ? bid : undefined;
}

export function posterTaskerNetAmount(d: PosterFeeData): number | undefined {
  if (d.tasker_net_amount != null && Number.isFinite(Number(d.tasker_net_amount))) {
    return Number(d.tasker_net_amount);
  }
  const nested = d.tasker_net_preview;
  if (nested?.estimated_net != null) return Number(nested.estimated_net);
  return undefined;
}

export function taskerEstimatedNet(d: TaskerFeeData, bidFallback: number): number {
  return Number(
    d.estimated_net ?? d.payable_amount ?? d.bid_amount ?? bidFallback,
  );
}

/** Build payment_description text from preview lines (poster). */
export function buildPaymentDescriptionFromPosterPreview(
  taskTitle: string,
  d: PosterFeeData,
): string {
  const note = d.promo_fees_waived
    ? "Promo active: fees waived — you pay the task budget only."
    : POSTER_FEES_ON_TOP_NOTE;
  const parts = [`Payment for: ${taskTitle}`, "", note, "", "Cost breakdown:"];
  const lines = d.lines?.length
    ? d.lines
    : [
        { label: "Task budget", amount: d.bid_amount ?? 0 },
        ...(d.commission_amount != null || d.platform_fee != null
          ? [{ label: "Platform fee", amount: Number(d.commission_amount ?? d.platform_fee ?? 0) }]
          : []),
        ...(d.gst_amount != null || d.taxes != null
          ? [{ label: "GST on platform fee", amount: Number(d.gst_amount ?? d.taxes ?? 0) }]
          : []),
      ];
  for (const row of lines) {
    if ((row.kind || "").toLowerCase() === "total") continue;
    if (/tasker receives|tasker payout|estimated tasker/i.test(row.label)) continue;
    parts.push(`• ${feeLineDisplayLabel(row)}: ${formatInr(Number(row.amount))}`);
  }
  const taskerNet = posterTaskerNetAmount(d);
  if (taskerNet != null) {
    parts.push(`• Tasker receives (approx.): ${formatInr(taskerNet)}`);
  }
  const total = posterPayableAmount(d, Number(d.bid_amount ?? 0));
  if (total != null) parts.push(`• Total to pay: ${formatInr(total)}`);
  return parts.join("\n");
}
