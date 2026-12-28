// Pure usage calculations over OpenCode session messages.
//
// Message shapes follow the OpenAPI schemas Session.Message.Assistant and
// Session.Message.User: assistant messages carry `tokens`
// ({ input, output, reasoning, cache: { read, write } }), `content`,
// `finish` and `time` ({ created, firstToken, streamed, completed });
// user messages carry `time.created`. All timestamps are epoch milliseconds.
//
// `input` counts only uncached prompt tokens, so a prompt's full size is
// input + cache.read + cache.write. Session aggregates are cumulative and
// must not be used as context usage; the last completed assistant message
// is the one that reflects the current context.

export interface TokenUsageLike {
  input?: number
  output?: number
  reasoning?: number
  cache?: { read?: number; write?: number }
}

/** One content part of an assistant message; only reasoning text is read. */
export interface MessageContentLike {
  type?: string
  text?: string
}

export interface MessageLike {
  type?: string
  time?: { created?: number; firstToken?: number; streamed?: number; completed?: number }
  tokens?: TokenUsageLike | null
  content?: readonly MessageContentLike[]
  finish?: string | null
  /** USD cost of the message, when the server recorded one. */
  cost?: number | null
}

/** The prompt-token breakdown of the last completed assistant message. */
export interface PromptBreakdown {
  /** Uncached input tokens. */
  input: number
  /** Tokens read from the prompt cache. */
  cacheRead: number
  /** Tokens written to the prompt cache. */
  cacheWrite: number
}

/** The share of prompt tokens served from the prompt cache, 0..100, for
 * one prompt's breakdown or a session-wide sum of them. A high share
 * means most of the prompt was reused from earlier turns; null when
 * there is no prompt to measure. Measured on one step's breakdown the
 * figure is flattering — mid-turn continuations replay a fully cached
 * prompt — so the meter aggregates the session. */
export function cacheHitPercent(breakdown: PromptBreakdown | null | undefined): number | null {
  if (!breakdown) return null
  const total = breakdown.input + breakdown.cacheRead + breakdown.cacheWrite
  if (total <= 0) return null
  return (breakdown.cacheRead / total) * 100
}

/** The last completed turn: the completed assistant messages after the
 * last user message, timed from that user message. */
export interface TurnDetail {
  /** time.created of the last user message, or of the last completed
   * message when there is no preceding user message. */
  startedAt: number | null
  /** time.completed of the last completed message of the turn. */
  completedAt: number | null
  /** Summed model generation time of the turn's steps, in seconds: each
   * step's streamed time (first token to end of stream). Time to first
   * token, tool execution and gaps between steps are excluded. */
  elapsedSeconds: number | null
  /** Number of completed assistant messages in the turn. */
  steps: number
  /** Uncached input tokens, summed over the turn's messages. */
  input: number
  /** Output tokens, summed over the turn. */
  output: number
  /** Reasoning tokens, summed over the turn. */
  reasoning: number
  /** output + reasoning. */
  generated: number
  /** Cache-read tokens, summed over the turn. */
  cacheRead: number
  /** Cache-write tokens, summed over the turn. */
  cacheWrite: number
  /** Prompt tokens of the turn's last completed message (the current
   * context size), not the sum: every step re-sends the context. */
  lastPromptTokens: number | null
  /** generated / elapsedSeconds: model generation speed over the turn's
   * streamed steps. */
  speed: number | null
  /** Sum of the turn's message costs, or null when none recorded one. */
  cost: number | null
}

/** Aggregates over all completed assistant messages in the page. */
export interface SessionTotals {
  completedSteps: number
  userMessages: number
  input: number
  output: number
  reasoning: number
  generated: number
  cacheRead: number
  cacheWrite: number
  /** Sum of recorded message costs, or null when none recorded one. */
  cost: number | null
}

/** One completed assistant message, for a context-usage trend. */
export interface HistoryPoint {
  completedAt: number
  contextUsed: number
  generated: number
  cost: number | null
}

export interface DetailedMeterStats extends MeterStats {
  /** Last completed turn, or null when no assistant message completed. */
  last: TurnDetail | null
  totals: SessionTotals
  /** Completed assistant messages, oldest first. */
  history: HistoryPoint[]
  /** Prompt breakdown of the last completed message, or null. */
  lastBreakdown: PromptBreakdown | null
}

export interface MeterStats {
  /** Prompt tokens of the last completed assistant message. */
  contextUsed: number | null
  /** Model context limit, when known. */
  contextCap: number | null
  /** contextUsed / contextCap * 100, when both are known. */
  contextPercent: number | null
  /** Model generation speed of the last completed turn: (output + reasoning)
   * per second of streamed generation time (summed per step, excluding time
   * to first token, tool execution and gaps between steps). */
  speed: number | null
  /** time.completed of the last completed assistant message. */
  completedAt: number | null
}

const EMPTY: MeterStats = {
  contextUsed: null,
  contextCap: null,
  contextPercent: null,
  speed: null,
  completedAt: null,
}

/** OpenCode treats a step's reasoning as hidden when its visible reasoning
 * text has fewer characters than its reasoning token count. */
const MIN_REASONING_CHARS_PER_TOKEN = 1

/** A step reporting more than this many generated tokens per second is
 * treated as a first-token timing artefact (for example reasoning tokens
 * streamed before firstToken was recorded) and falls back to the whole
 * streamed window, matching OpenCode's own speed calculation. */
const MAX_PLAUSIBLE_TOKENS_PER_SECOND = 3000

const num = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null

const generated = (tokens: TokenUsageLike): number =>
  (tokens.output ?? 0) + (tokens.reasoning ?? 0)

const promptTokens = (tokens: TokenUsageLike): number =>
  (tokens.input ?? 0) + (tokens.cache?.read ?? 0) + (tokens.cache?.write ?? 0)

const isCompletedAssistant = (message: MessageLike): boolean =>
  message.type === "assistant" &&
  message.finish !== "error" &&
  num(message.time?.completed) !== null &&
  message.tokens != null

const sortedMessages = (messages: readonly MessageLike[]): MessageLike[] =>
  [...messages].sort((a, b) => (num(a.time?.created) ?? 0) - (num(b.time?.created) ?? 0))

const completedMessages = (sorted: readonly MessageLike[]): MessageLike[] =>
  sorted.filter(isCompletedAssistant)

/** The completed assistant messages of the last turn and when it started:
 * everything after the last user message. When no completed message
 * follows the last user message (or there is no user message), the turn
 * is just the last completed message, timed from its own creation. */
function lastTurn(sorted: readonly MessageLike[], completed: readonly MessageLike[]): {
  turn: MessageLike[]
  startedAt: number | null
} {
  const last = completed[completed.length - 1]
  if (!last) return { turn: [], startedAt: null }
  const lastUserIndex = sorted
    .map((message, index) => ({ message, index }))
    .filter(({ message }) => message.type === "user")
    .at(-1)?.index
  if (lastUserIndex === undefined) return { turn: [last], startedAt: num(last.time?.created) }
  const turn = completed.filter((message) => sorted.indexOf(message) > lastUserIndex)
  if (turn.length === 0) return { turn: [last], startedAt: num(last.time?.created) }
  return { turn, startedAt: num(sorted[lastUserIndex]?.time?.created) }
}

const hasHiddenReasoning = (message: MessageLike): boolean => {
  const reasoning = num(message.tokens?.reasoning) ?? 0
  if (reasoning <= 0 || message.content === undefined) return false
  const chars = message.content.reduce(
    (sum, part) => sum + (part.type === "reasoning" ? (part.text?.length ?? 0) : 0),
    0,
  )
  return chars < reasoning * MIN_REASONING_CHARS_PER_TOKEN
}

/** Time a step spent streaming generated tokens, in ms. Uses firstToken to
 * streamed; steps without a usable firstToken (or whose reasoning text was
 * not streamed) fall back to the whole streamed window (created to streamed),
 * then to the whole step (created to completed) for older data. */
function generationMs(message: MessageLike): number | null {
  const created = num(message.time?.created)
  const streamed = num(message.time?.streamed)
  const completed = num(message.time?.completed)
  if (streamed !== null) {
    const fullStream = created !== null ? streamed - created : null
    const firstToken = num(message.time?.firstToken)
    if (firstToken !== null && !hasHiddenReasoning(message)) {
      const streamMs = streamed - firstToken
      if (streamMs > 0) {
        const tokens = message.tokens ? generated(message.tokens) : 0
        if (tokens / (streamMs / 1000) <= MAX_PLAUSIBLE_TOKENS_PER_SECOND) return streamMs
      }
    }
    return fullStream
  }
  if (created !== null && completed !== null) return completed - created
  return null
}

/** Generated tokens and summed streamed seconds over the steps that have a
 * positive generation time. */
function generationTotals(turn: readonly MessageLike[]): { tokens: number; seconds: number | null } {
  let tokens = 0
  let ms = 0
  for (const message of turn) {
    if (!message.tokens) continue
    const stepMs = generationMs(message)
    if (stepMs === null || stepMs <= 0) continue
    tokens += generated(message.tokens)
    ms += stepMs
  }
  return { tokens, seconds: ms > 0 ? ms / 1000 : null }
}

function turnSpeed(turn: readonly MessageLike[]): number | null {
  const totals = generationTotals(turn)
  if (totals.seconds === null || totals.tokens <= 0) return null
  return totals.tokens / totals.seconds
}

export function computeStats(
  messages: readonly MessageLike[],
  contextLimit?: number,
): MeterStats {
  const sorted = sortedMessages(messages)
  const completed = completedMessages(sorted)
  const last = completed[completed.length - 1]
  if (!last || !last.tokens) return EMPTY

  const cap = num(contextLimit)
  const used = promptTokens(last.tokens)
  const completedAt = num(last.time?.completed)
  const { turn } = lastTurn(sorted, completed)

  return {
    contextUsed: used,
    contextCap: cap,
    contextPercent: cap !== null && cap > 0 ? (used / cap) * 100 : null,
    speed: turnSpeed(turn),
    completedAt,
  }
}

const ZERO_TOTALS: SessionTotals = {
  completedSteps: 0,
  userMessages: 0,
  input: 0,
  output: 0,
  reasoning: 0,
  generated: 0,
  cacheRead: 0,
  cacheWrite: 0,
  cost: null,
}

const sumCosts = (messages: readonly MessageLike[]): number | null => {
  let total = 0
  let seen = false
  for (const message of messages) {
    const cost = num(message.cost)
    if (cost !== null) {
      total += cost
      seen = true
    }
  }
  return seen ? total : null
}

/** computeStats plus the last turn's detail, session aggregates and a
 * per-step history, for the Desktop panel. The headline readings use
 * exactly the same definitions as computeStats. */
export function computeDetailedStats(
  messages: readonly MessageLike[],
  contextLimit?: number,
): DetailedMeterStats {
  const sorted = sortedMessages(messages)
  const completed = completedMessages(sorted)
  const last = completed[completed.length - 1]
  const base = computeStats(messages, contextLimit)
  if (!last || !last.tokens || base.completedAt === null) {
    return {
      ...EMPTY,
      last: null,
      totals: { ...ZERO_TOTALS, userMessages: sorted.filter((m) => m.type === "user").length },
      history: [],
      lastBreakdown: null,
    }
  }

  const { turn, startedAt } = lastTurn(sorted, completed)
  const completedAt = base.completedAt
  const elapsedSeconds = generationTotals(turn).seconds
  const lastDetail: TurnDetail = {
    startedAt,
    completedAt,
    elapsedSeconds,
    steps: turn.length,
    input: turn.reduce((sum, m) => sum + (m.tokens?.input ?? 0), 0),
    output: turn.reduce((sum, m) => sum + (m.tokens?.output ?? 0), 0),
    reasoning: turn.reduce((sum, m) => sum + (m.tokens?.reasoning ?? 0), 0),
    generated: turn.reduce((sum, m) => sum + generated(m.tokens!), 0),
    cacheRead: turn.reduce((sum, m) => sum + (m.tokens?.cache?.read ?? 0), 0),
    cacheWrite: turn.reduce((sum, m) => sum + (m.tokens?.cache?.write ?? 0), 0),
    lastPromptTokens: last.tokens ? promptTokens(last.tokens) : null,
    speed: base.speed,
    cost: sumCosts(turn),
  }

  const totals: SessionTotals = {
    completedSteps: completed.length,
    userMessages: sorted.filter((m) => m.type === "user").length,
    input: completed.reduce((sum, m) => sum + (m.tokens?.input ?? 0), 0),
    output: completed.reduce((sum, m) => sum + (m.tokens?.output ?? 0), 0),
    reasoning: completed.reduce((sum, m) => sum + (m.tokens?.reasoning ?? 0), 0),
    generated: completed.reduce((sum, m) => sum + generated(m.tokens!), 0),
    cacheRead: completed.reduce((sum, m) => sum + (m.tokens?.cache?.read ?? 0), 0),
    cacheWrite: completed.reduce((sum, m) => sum + (m.tokens?.cache?.write ?? 0), 0),
    cost: sumCosts(completed),
  }

  const history: HistoryPoint[] = completed
    .filter((m) => m.tokens && num(m.time?.completed) !== null)
    .map((m) => ({
      completedAt: num(m.time?.completed)!,
      contextUsed: promptTokens(m.tokens!),
      generated: generated(m.tokens!),
      cost: num(m.cost),
    }))

  return {
    ...base,
    last: lastDetail,
    totals,
    history,
    lastBreakdown: {
      input: last.tokens.input ?? 0,
      cacheRead: last.tokens.cache?.read ?? 0,
      cacheWrite: last.tokens.cache?.write ?? 0,
    },
  }
}

export function formatTokens(tokens: number | null): string {
  if (tokens === null) return "—"
  return `${Math.round(tokens / 1000)}k`
}

/** Exact token count with thousands separators, for breakdown rows. */
export function formatCount(tokens: number | null): string {
  if (tokens === null) return "—"
  return Math.round(tokens).toLocaleString("en-US")
}

/** Whole seconds as "2m 05s" or "42s"; null as a dash. */
export function formatDuration(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return "—"
  const total = Math.round(seconds)
  if (total < 60) return `${total}s`
  const minutes = Math.floor(total / 60)
  return `${minutes}m ${String(total % 60).padStart(2, "0")}s`
}
