// Parsing of OpenCode Go allowance windows from the two sources the
// meter reads: the server's GET /api/experimental/usage/limits
// (needs a Console workspace sign-in) and the inference endpoint
// https://opencode.ai/inference/go/v1/usage (needs only the Go API
// key). Both report the same three windows: rolling (5-hour), weekly
// and monthly, with `percent` as the *used* share, 0..100.

export interface GoWindow {
  percent: number
  /** The window's limit has been reached. */
  limited: boolean
  /** Epoch milliseconds when the window resets. */
  resetsAt: number
}

export interface GoUsageState {
  rolling: GoWindow
  weekly: GoWindow
  monthly: GoWindow
  sampledAt: number
}

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value)

function parseLimitsWindow(value: unknown): GoWindow | null {
  if (!value || typeof value !== "object") return null
  const record = value as Record<string, unknown>
  if (!isFiniteNumber(record.percent) || record.percent < 0 || record.percent > 100) return null
  if (!isFiniteNumber(record.resetsAt) || record.resetsAt <= 0) return null
  return { percent: record.percent, limited: record.limited === true, resetsAt: record.resetsAt }
}

function parseInferenceWindow(value: unknown): GoWindow | null {
  if (!value || typeof value !== "object") return null
  const record = value as Record<string, unknown>
  if (!isFiniteNumber(record.percent) || record.percent < 0 || record.percent > 100) return null
  if (typeof record.resetsAt !== "string") return null
  const resetsAt = Date.parse(record.resetsAt)
  if (!Number.isFinite(resetsAt) || resetsAt <= 0) return null
  return { percent: record.percent, limited: record.status === "rate-limited", resetsAt }
}

function buildState(
  source: Record<string, unknown>,
  parse: (value: unknown) => GoWindow | null,
): GoUsageState | null {
  const rolling = parse(source.rolling)
  const weekly = parse(source.weekly)
  const monthly = parse(source.monthly)
  if (!rolling || !weekly || !monthly) return null
  return { rolling, weekly, monthly, sampledAt: Date.now() }
}

/** Parse `{ data: { go: { rolling, weekly, monthly } } }` from
 * GET /api/experimental/usage/limits. Returns null when `data` is
 * null (not signed in) or any window is malformed. */
export function parseLimitsResponse(json: unknown): GoUsageState | null {
  const go = (json as { data?: { go?: unknown } } | null)?.data?.go
  if (!go || typeof go !== "object") return null
  return buildState(go as Record<string, unknown>, parseLimitsWindow)
}

/** Parse `{ usage: { rolling, weekly, monthly } }` from
 * https://opencode.ai/inference/go/v1/usage. */
export function parseInferenceResponse(json: unknown): GoUsageState | null {
  const usage = (json as { usage?: unknown } | null)?.usage
  if (!usage || typeof usage !== "object") return null
  return buildState(usage as Record<string, unknown>, parseInferenceWindow)
}
