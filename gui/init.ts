import { createLiveSpeed, formatSpeed, SPEED_EVENTS, STEP_ENDED, type SpeedEventData } from "../src/live-speed.ts"
import plugin from "@opencode/plugin"
import ui from "@opencode/ui"
import {
  cacheHitPercent,
  computeDetailedStats,
  formatCount,
  formatDuration,
  formatTokens,
  type DetailedMeterStats,
  type MessageLike,
} from "../src/stats.ts"
import {
  parseInferenceResponse,
  parseLimitsResponse,
  type GoUsageState,
  type GoWindow,
} from "../src/go-usage.ts"

// Desktop GUI part of opencode-meter. The meter sits inside the composer
// toolbar as a strip of small rings — one per reading, the arc is the share
// — and clicking one opens a detail popover anchored above the toolbar. A
// side panel with the same detail serves /meter.
//
// Context and cost come from the host's Sessions service (no HTTP needed);
// speed and the turn detail need message timestamps, so messages are
// fetched only when a session's messagesVersion changes. OpenCode Go
// quota windows come from GET /api/experimental/usage/limits when the
// location is signed in to a Console workspace, and fall back to
// https://opencode.ai/inference/go/v1/usage with the plugin's
// `goApiKey` option when that returns null; the meter then hides the
// quota section, like codex-meter shows dashes without fresh quota
// samples. Render callbacks stay synchronous and read the per-session
// cache; all fetching happens in tasks and signal handlers, then fires
// `changed` so memos rebuild.

const PANEL_ID = "usage"
const POPOVER_ID = "usage"
const TOOLBAR_KEY = "meter-toolbar"
const POPOVER_WIDTH = 420
const POPOVER_GAP = 8
const SHADOW_INSET = 12
const POLL_INTERVAL_SECONDS = 5
const REFRESH_DEBOUNCE_MS = 600
const GO_USAGE_INTERVAL_SECONDS = 60
const MESSAGE_PAGE_LIMIT = 100
const HISTORY_LIMIT = 20
const MIN_TOOLBAR_COST = 0.001
// Context tone follows the *remaining* share, like codex-meter: red when
// little is left, amber when getting low.
const CRITICAL_REMAINING_PERCENT = 10
const LOW_REMAINING_PERCENT = 20

const LIVE_HELP = "按最近 3 秒收到的正文、推理和工具参数估算，步骤完成后按实际 token 统计"

interface Reading {
  live?: number | null
  detail: DetailedMeterStats | null
  /** Session cost from Sessions.Get, authoritative over per-message sums. */
  cost: number | null
  modelLabel: string
}

interface FetchState {
  retryForced?: boolean
  messagesVersion: number | null
  lastFetchAt: number
  inFlight: boolean
}

const readings = new Map<string, Reading>()
const fetchStates = new Map<string, FetchState>()

let goUsage: GoUsageState | null = null
let goPublished = false
let goLastFetchAt = 0
let goInFlight = false

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS

/** Countdown text like codex-meter's `remaining()`. */
function remainingText(milliseconds: number): string {
  if (milliseconds >= DAY_MS) {
    return `${Math.floor(milliseconds / DAY_MS)}天 ${Math.floor((milliseconds % DAY_MS) / HOUR_MS)}小时`
  }
  if (milliseconds >= HOUR_MS) {
    return `${Math.floor(milliseconds / HOUR_MS)}小时 ${Math.floor((milliseconds % HOUR_MS) / MINUTE_MS)}分`
  }
  return milliseconds >= MINUTE_MS ? `${Math.ceil(milliseconds / MINUTE_MS)}分钟` : "不到一分钟"
}

function fetchState(sessionID: string): FetchState {
  let state = fetchStates.get(sessionID)
  if (!state) {
    state = { messagesVersion: null, lastFetchAt: 0, inFlight: false }
    fetchStates.set(sessionID, state)
  }
  return state
}

// --- presentation helpers --------------------------------------------------

function remainingPercent(percent: number): number {
  return 100 - Math.round(percent)
}

function toneForRemaining(percent: number | null): "danger" | "warning" | undefined {
  if (percent === null) return undefined
  const remaining = remainingPercent(percent)
  if (remaining <= CRITICAL_REMAINING_PERCENT) return "danger"
  if (remaining <= LOW_REMAINING_PERCENT) return "warning"
  return undefined
}

interface ContextView {
  /** Raw used / cap * 100, for the bar. */
  fraction: number
  percent: number
  /** "184k / 524k". */
  tokens: string
}

function contextView(reading: Reading): ContextView | null {
  const detail = reading.detail
  if (!detail || detail.contextPercent === null || detail.contextUsed === null || detail.contextCap === null) {
    return null
  }
  return {
    fraction: detail.contextPercent,
    percent: Math.round(detail.contextPercent),
    tokens: `${formatTokens(detail.contextUsed)} / ${formatTokens(detail.contextCap)}`
  }
}

function formatUpdated(completedAt: number | null): string {
  if (completedAt === null) return ""
  // The plugin sandbox has limited Intl: toLocaleString falls back to a
  // raw ISO string, so format the clock by hand.
  const d = new Date(completedAt)
  const pad = (n: number) => (n < 10 ? `0${n}` : `${n}`)
  return `${d.getMonth() + 1}月${d.getDate()}日 ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

// OpenCode has no backdrop blur. Keep the base opaque so transcript
// text cannot bleed through, and paint the reflected light above it.
const RADIUS = 19
const GLINT_RADIUS = 300
const LIGHT_ANGLE = 125
const DARK_ANGLE = 165

const PALETTE = Object.freeze({
  dark: Object.freeze({
    glass: "#232429",
    sectionHover: "#ffffff08",
    edge: "#ffffff17",
    outline: "#00000059",
    glint: "#ffffff08",
    hairline: "#ffffff1a",
    track: "#ffffff17",
    context: "#4fd1c5",
    speed: "#a78bfa",
    rolling: "#6cb6f5",
    weekly: "#79cf9a",
    monthly: "#94a9d6",
    amber: "#f2b23e",
    vermilion: "#f0776f",
  }),
  light: Object.freeze({
    glass: "#fbfcff",
    sectionHover: "#38548c07",
    edge: "#526f9259",
    outline: "#425a7759",
    glint: "#ffffffad",
    hairline: "#1b27401a",
    track: "#1b274014",
    context: "#0d9488",
    speed: "#6d5ae0",
    rolling: "#0b7ec4",
    weekly: "#14804a",
    monthly: "#35568f",
    amber: "#c07a10",
    vermilion: "#d5453c",
  }),
})

function paletteOf(dark: boolean) {
  return dark ? PALETTE.dark : PALETTE.light
}

function glassFrame(dark: boolean, props: UiFrameProps): UiFrameProps {
  const palette = paletteOf(dark)
  return {
    direction: "col",
    fill: palette.glass,
    radius: RADIUS,
    borderWidth: 1,
    border: palette.edge,
    outline: palette.outline,
    outlineWidth: 1,
    shadow: "floating",
    clip: true,
    ...props,
  }
}

// The cool diagonal tint follows codex-meter. The panel is a dark
// graphite sheet, so the tint rides on the panel's base with a fine
// teal-to-violet shift from top-left to bottom-right; the base itself is
// a flat deep grey that keeps the surface from going milky.
function acrylicLayers(dark: boolean): UiNode {
  const { glint } = paletteOf(dark)
  const pin = { top: 0, left: 0, right: 0, bottom: 0 }
  return ui.box({ key: "acrylic", pin, radius: RADIUS }, [
    ui.box({
      key: "acrylic-tint",
      pin,
      radius: RADIUS,
      gradient: dark
        ? ["#4fd1c516", "#4fd1c500", "#a78bfa14"]
        : ["#59ccbc1f", "#59ccbc00", "#8478d81d"],
      angle: dark ? DARK_ANGLE : LIGHT_ANGLE,
    }),
    dark
      ? ui.box({
          key: "acrylic-glint",
          pin,
          radius: RADIUS,
          gradient: [glint, "#ffffff00", "#ffffff00"],
          angle: DARK_ANGLE,
        })
      : null,
    dark ? null : ui.box({
      key: "acrylic-glow",
      pin,
      radius: RADIUS,
      gradient: [glint, "#ffffff40", "#ffffff00"],
      radial: GLINT_RADIUS,
      cx: 0,
      cy: 0,
    }),
    ui.box({
      key: "acrylic-edge",
      pin: { top: 0, left: RADIUS, right: RADIUS },
      h: 1,
      gradient: ["#ffffff00", glint, glint, "#ffffff00"],
      angle: 90,
    }),
  ])
}

// Keep both shadows inside the host surface. The outer rounded layer casts
// the soft shadow and the card adds a tighter shadow along its edge.
function popoverSheet(dark: boolean, children: UiNode[]): UiNode {
  return ui.col({ w: "full", pad: SHADOW_INSET }, [
    ui.col({ w: "full", radius: RADIUS, fill: paletteOf(dark).glass, shadow: "overlay" }, [
      ui.frame(glassFrame(dark, { w: "full", pad: PAD, gap: GAP, shadow: "raised" }), children),
    ]),
  ])
}

// --- detail sections, shared by the popover and the side panel -------------
//
// The context section leads with a bar split into the parts a prompt is
// actually made of — that split is the thing being measured, where a ring
// around a duplicate of the same percentage said nothing. The Go windows
// share one column grid so the three of them compare against each other.

/** Go table columns: shared by the header row and the window rows. */
const GO_LABEL_W = 62
const GO_PCT_W = 52
const GO_RESET_W = 82

/** Frame rhythm: the panel is meant to breathe. */
const PAD = 20
const GAP = 10
const SPEED_ICON = "waveform"

const TITLE_STYLE = Object.freeze({ size: 15, weight: "semibold" as const, color: "text-strong" as const })
const HERO_STYLE = Object.freeze({ size: 26, weight: "semibold" as const, lineHeight: 30, tabular: true })
const SECTION_LABEL_STYLE = Object.freeze({ size: 13, weight: "semibold" as const, color: "text-strong" as const })
const ROW_STYLE = Object.freeze({ size: 12, color: "text-base" as const })
const ROW_VALUE_STYLE = Object.freeze({ size: 13, weight: "semibold" as const, tabular: true })
const HINT_STYLE = Object.freeze({ size: 11, color: "text-weak" as const })
const SMALL_STYLE = Object.freeze({ size: 12, color: "text-weak" as const })

function toneInk(tone: "danger" | "warning" | undefined, dark: boolean, healthy: Color): Color {
  const palette = paletteOf(dark)
  return tone === "danger" ? palette.vermilion : tone === "warning" ? palette.amber : healthy
}

/** The pointer feedback on a section: nothing at rest, a soft tint under the
 * cursor. `mx` pulls the tint out past the frame's padding so the band reads
 * as the panel lighting up, while the content stays aligned. */
function hoverable(dark: boolean, children: UiNode[]): UiNode {
  return ui.box(
    {
      radius: 12,
      mx: -10,
      px: 10,
      py: 8,
      fill: "#00000000",
      hover: paletteOf(dark).sectionHover,
      hoverTransition: 0.2,
    },
    children,
  )
}

function rule(dark: boolean): UiNode {
  return ui.divider({ color: paletteOf(dark).hairline })
}

function metricLabel(icon: BuiltinIconName, label: string, color: Color, help?: string): UiNode {
  return ui.row({ gap: 7, align: "center" }, [
    ui.icon(icon, { size: 16, color }),
    ui.text(label, { ...SECTION_LABEL_STYLE, help }),
  ])
}

function panelHeader(dark: boolean, model?: string, updated?: string, refresh?: () => void): UiNode {
  const ink = paletteOf(dark).context
  return ui.row({ w: "full", gap: 10, align: "center" }, [
    ui.row({ w: 34, h: 34, radius: 10, fill: `${ink}1a`, align: "center", justify: "center" }, [
      ui.icon("window-analytics", { size: 20, color: ink }),
    ]),
    ui.col({ grow: 1, shrink: true, minW: 0, gap: 2 }, [
      ui.text("用量详情", TITLE_STYLE),
      model ? ui.text(model, { ...HINT_STYLE, truncate: true, help: model }) : null,
    ]),
    updated ? ui.row({ gap: 5, align: "center" }, [
      ui.icon("clock", { size: 13, color: "icon-weak" }),
      ui.text(updated, { ...HINT_STYLE, tabular: true, help: "上次更新时间" }),
    ]) : null,
    refresh ? ui.iconButton({ icon: "refresh", label: "刷新", size: "small", onPress: refresh }) : null,
  ])
}

function section(title: UiNode, aside: UiNode | null, children: UiNode[]): UiNode {
  return ui.col({ gap: 10, w: "full" }, [
    ui.row({ justify: "between", align: "center", w: "full" }, [title, aside]),
    ...children,
  ])
}

/** A bar split into weighted parts across the full width. */
function stackedBar(parts: { weight: number; fill: Color }[], height: number, track: Color): UiNode {
  const visible = parts.filter((part) => part.weight > 0)
  const total = visible.reduce((sum, part) => sum + part.weight, 0)
  return ui.box({ w: "full", h: height, radius: Math.round(height / 2), fill: track, clip: true }, [
    ui.row(
      { w: "full", h: "full" },
      visible.map((part, index) => ui.box({ key: `seg${index}`, grow: part.weight / total, h: "full", fill: part.fill })),
    ),
  ])
}

function contextSection(reading: Reading, dark: boolean): UiNode {
  const context = contextView(reading)
  const palette = paletteOf(dark)
  if (!context) {
    return section(metricLabel("brain", "上下文", palette.context), null, [ui.text("等待上下文统计", ROW_STYLE)])
  }
  const tone = toneForRemaining(reading.detail?.contextPercent ?? null)
  const breakdown = reading.detail?.lastBreakdown
  const base = tone === "danger" ? palette.vermilion : tone === "warning" ? palette.amber : palette.context
  // A plain used/free usage bar: this bar answers "how full is the
  // context", one question. What the used part is made of — the cache
  // split — belongs to the hit-rate row below, not to this bar.
  const hit = cacheHitPercent(reading.detail?.totals)
  const lastHit = cacheHitPercent(breakdown)
  const hitInk = hit === null ? palette.rolling : hit < 10 ? palette.vermilion : hit < 30 ? palette.amber : palette.rolling
  return hoverable(dark, [
    ui.col({ gap: 10, w: "full" }, [
      ui.row({ justify: "between", align: "center", w: "full" }, [
        ui.row({ gap: 10, align: "center", wrap: true, shrink: true }, [
          metricLabel("brain", "上下文", base),
          ui.text(context.tokens, { ...SMALL_STYLE, tabular: true }),
        ]),
        ui.text(`${context.percent}%`, { ...HERO_STYLE, color: toneInk(tone, dark, palette.context) }),
      ]),
      // stackedBar, not progressBar: the semantic tones would render this
      // bar in the app's accent blue, the cache row's colour. The context
      // keeps its own teal (amber / vermilion as the tone tightens).
      stackedBar(
        [
          { weight: context.percent, fill: base },
          { weight: Math.max(0, 100 - context.percent), fill: palette.track },
        ],
        6,
        palette.track,
      ),
      hit === null
        ? null
        : ui.col({ gap: 5, w: "full" }, [
            ui.row({ justify: "between", align: "center", w: "full" }, [
              ui.row({ gap: 6, align: "center" }, [
                ui.icon("archive", { size: 14, color: hitInk }),
                ui.text("缓存命中率", SMALL_STYLE),
              ]),
              ui.text(`${hit.toFixed(2)}%`, { ...ROW_VALUE_STYLE, color: hitInk }),
            ]),
            stackedBar([{ weight: hit, fill: hitInk }, { weight: 100 - hit, fill: palette.track }], 6, palette.track),
            breakdown
              ? ui.text(
                  `未缓存 ${formatTokens(breakdown.input)} · 读缓存 ${formatTokens(breakdown.cacheRead)} · 写缓存 ${formatTokens(breakdown.cacheWrite)}${
                    lastHit === null ? "" : ` · 最近一步 ${lastHit.toFixed(2)}%`
                  }`,
                  HINT_STYLE,
                )
              : null,
          ]),
    ]),
  ])
}

function costText(cost: number | null): string {
  if (cost === null || cost <= 0) return "—"
  if (cost < 0.00005) return "< $0.0001"
  return `$${cost.toFixed(4)}`
}

function stat(label: string, value: string): UiNode {
  return ui.col({ gap: 3 }, [
    ui.text(label, HINT_STYLE),
    ui.text(value, { ...ROW_VALUE_STYLE, color: "text-base" }),
  ])
}

function speedSection(reading: Reading, dark: boolean): UiNode | null {
  const detail = reading.detail
  if (!detail) return null
  const live = reading.live ?? null
  const speed = live ?? detail.speed
  const palette = paletteOf(dark)
  const last = detail.last
  if (!last && speed == null) {
    if (reading.cost == null || reading.cost <= 0) return null
    return ui.row({ justify: "between", align: "center", w: "full" }, [
      metricLabel("speech-bubble", "会话累计费用", palette.speed),
      ui.text(costText(reading.cost), ROW_VALUE_STYLE),
    ])
  }
  return hoverable(dark, [
    ui.col({ gap: 10, w: "full" }, [
      ui.row({ justify: "between", align: "center", w: "full" }, [
        metricLabel(SPEED_ICON, live === null ? "上一轮生成速度" : "实时生成速度", palette.speed, live !== null ? LIVE_HELP : "模型生成速度：生成和推理 token 除以各步流式生成耗时之和（首 token 到流式结束），不含首 token 等待、工具执行和步骤间隔"),
        ui.rich([
          { text: formatSpeed(live, detail.speed), size: 26, weight: "semibold", color: palette.speed },
          { text: " tok/s", size: 13, color: "text-weaker" },
        ]),
      ]),
      last && live === null
        ? ui.row({ justify: "between", wrap: true, gap: 8, w: "full" }, [
            stat("生成 token", formatCount(last.generated)),
            stat("生成用时", formatDuration(last.elapsedSeconds)),
            stat("本轮费用", costText(last.cost)),
            stat("会话累计", costText(reading.cost)),
          ])
        : null,
    ]),
  ])
}

function goColumns(text: string, style: UiTextProps, key?: string): UiNode {
  return ui.text(text, { ...style, w: GO_PCT_W, textAlign: "end", shrink: true, key })
}

function goResetColumns(text: string, style: UiTextProps): UiNode {
  return ui.text(text, { ...style, w: GO_RESET_W, textAlign: "end", noWrap: true, shrink: true })
}

function goRow(label: string, window: GoWindow, hue: HexColor, dark: boolean): UiNode {
  const palette = paletteOf(dark)
  const now = Date.now()
  // The panel and the toolbar ring say the same number for the same window,
  // so both speak in the used share.
  const used = Math.min(100, Math.max(0, window.percent))
  const remaining = 100 - used
  const expired = window.resetsAt <= now
  const low = remaining <= CRITICAL_REMAINING_PERCENT
  const tight = remaining <= LOW_REMAINING_PERCENT
  const ink = expired || low ? palette.vermilion : tight ? palette.amber : "text-strong"
  const barHue = expired ? palette.track : low ? palette.vermilion : tight ? palette.amber : hue
  return ui.row({ gap: 12, align: "center", w: "full" }, [
    ui.row({ gap: 7, align: "center", w: GO_LABEL_W, shrink: true }, [
      ui.box({ w: 6, h: 6, radius: 3, fill: barHue }),
      ui.text(label, { ...ROW_STYLE, shrink: true, truncate: true }),
    ]),
    ui.box(
      { grow: 1, minW: 24 },
      [stackedBar([{ weight: used, fill: barHue }, { weight: remaining, fill: palette.track }], 8, palette.track)],
    ),
    goColumns(expired ? "—" : `${Math.floor(used)}%`, {
      ...ROW_VALUE_STYLE,
      color: ink,
    }),
    goResetColumns(
      expired ? "等待更新" : window.limited ? "已限流" : remainingText(window.resetsAt - now),
      window.limited || expired ? { ...HINT_STYLE, color: palette.vermilion } : HINT_STYLE,
    ),
  ])
}

function goSection(dark: boolean): UiNode | null {
  if (!goUsage) return null
  const palette = paletteOf(dark)
  return hoverable(dark, [
    section(
      metricLabel("cube", "OpenCode Go", palette.rolling),
      ui.row({ gap: 12, align: "center" }, [
        goColumns("已用", HINT_STYLE),
        goResetColumns("重置", { ...HINT_STYLE, textAlign: "end" }),
      ]),
      [
        goRow("5 小时", goUsage.rolling, palette.rolling, dark),
        goRow("每周", goUsage.weekly, palette.weekly, dark),
        goRow("每月", goUsage.monthly, palette.monthly, dark),
      ],
    ),
  ])
}

function detailSections(reading: Reading, dark: boolean): UiNode[] {
  const sections: UiNode[] = [contextSection(reading, dark)]
  const speed = speedSection(reading, dark)
  if (speed) sections.push(rule(dark), speed)
  const go = goSection(dark)
  if (go) sections.push(rule(dark), go)
  return sections
}

export default plugin.defineWindow((ctx) => {
  const Sessions = ctx.GetService("Sessions")
  const Models = ctx.GetService("Models")
  const Server = ctx.GetService("Server")
  const Http = ctx.GetService("Http")
  const Popover = ctx.GetService("Popover")
  const Layout = ctx.GetService("Layout")
  const changed = ctx.CreateSignal()
  let disposed = false
  const streams = new Map<string, ReturnType<typeof createLiveSpeed>>()
  const emptyDetail = computeDetailedStats([])

  function displayReading(id: string): Reading | undefined {
    const reading = readings.get(id)
    const live = streams.get(id)?.value
    if (live == null) return reading
    return { cost: null, modelLabel: "", ...reading, detail: reading?.detail ?? emptyDetail, live }
  }

  function waitingText(reading?: Reading) {
    return reading?.live == null ? "暂无用量数据，等待第一条完成回复。" : `实时生成速度 ${formatSpeed(reading.live)} tok/s`
  }

  function lookupCap(session: Session): number | undefined {
    const providerID = session.usageProviderId ?? session.providerId
    const modelID = session.usageModelId ?? session.modelId
    if (!providerID || !modelID) return undefined
    try {
      const cap = Models.Get(providerID, modelID).contextLimit
      return typeof cap === "number" && cap > 0 ? cap : undefined
    } catch {
      return undefined
    }
  }

  function modelLabelOf(session: Session): string {
    const providerID = session.usageProviderId ?? session.providerId
    const modelID = session.usageModelId ?? session.modelId
    if (!modelID) return ""
    return providerID ? `${providerID}/${modelID}` : modelID
  }

  function usageReading(session: Session, previous: Reading | undefined): Reading {
    // Keep the last detailed reading while a turn is in progress; the
    // Sessions service alone cannot give speed or a turn breakdown.
    return {
      detail: previous?.detail ?? null,
      cost: typeof session.cost === "number" && Number.isFinite(session.cost) ? session.cost : (previous?.cost ?? null),
      modelLabel: modelLabelOf(session) || previous?.modelLabel || "",
    }
  }

  async function refresh(sessionID: string, force = false): Promise<void> {
    const state = fetchState(sessionID)
    if (state.inFlight) {
      if (force) state.retryForced = true
      return
    }
    const now = Date.now()
    if (!force && now - state.lastFetchAt < REFRESH_DEBOUNCE_MS) return
    const session = Sessions.Get(sessionID)
    if (!session) return
    state.lastFetchAt = now
    const previous = readings.get(sessionID)
    readings.set(sessionID, usageReading(session, previous))
    changed.Fire()

    // Speed and the turn detail need the recent messages; only fetch
    // when they actually changed.
    if (!force && session.messagesVersion === state.messagesVersion) return
    state.inFlight = true
    try {
      const res = await Server.RequestAsync(
        "GET",
        `/api/session/${Server.EncodeUri(sessionID)}/message?order=desc&limit=${MESSAGE_PAGE_LIMIT}`,
      )
      const data = res.ok ? res.json?.data : undefined
      if (Array.isArray(data)) {
        state.messagesVersion = session.messagesVersion
        const detail = computeDetailedStats([...data].reverse() as MessageLike[], lookupCap(session))
        if (detail.completedAt !== null) {
          readings.set(sessionID, {
            detail,
            cost: typeof session.cost === "number" && Number.isFinite(session.cost) ? session.cost : (previous?.cost ?? null),
            modelLabel: modelLabelOf(session) || previous?.modelLabel || "",
          })
          changed.Fire()
        }
      }
    } catch {
      // Keep the last good reading; the next refresh retries.
    } finally {
      state.inFlight = false
      if (state.retryForced && !disposed) {
        state.retryForced = false
        await refresh(sessionID, true)
      }
    }
  }

  async function fetchGoUsage(): Promise<void> {
    if (goInFlight || Date.now() - goLastFetchAt < GO_USAGE_INTERVAL_SECONDS * 1000) return
    goInFlight = true
    goLastFetchAt = Date.now()
    try {
      const res = await Server.RequestAsync("GET", "/api/experimental/usage/limits")
      let parsed = res.ok ? parseLimitsResponse(res.json) : null
      if (!parsed) {
        // Fall back to the inference endpoint, which needs only the Go
        // API key from the plugin's `goApiKey` option.
        const key = ctx.options.goApiKey
        if (typeof key === "string" && key.trim()) {
          const direct = await Http.FetchAsync({
            url: "https://opencode.ai/inference/go/v1/usage",
            method: "GET",
            headers: { Authorization: `Bearer ${key.trim()}` },
          })
          if (direct.ok) parsed = parseInferenceResponse(direct.json)
        }
      }
      if (parsed) {
        goUsage = parsed
        Models.SetGoUsage({
          rolling: parsed.rolling,
          weekly: parsed.weekly,
          monthly: parsed.monthly,
        })
        goPublished = true
      } else if (goPublished) {
        Models.SetGoUsage()
        goPublished = false
        goUsage = null
      } else {
        goUsage = null
      }
      changed.Fire()
    } catch {
      // Keep the last quota sample; the next interval retries.
    } finally {
      goInFlight = false
    }
  }

  function scheduleRefresh(sessionID: string, force = false): void {
    if (disposed) return
    task.spawn(async () => {
      await task.wait(REFRESH_DEBOUNCE_MS / 1000)
      if (!disposed) await refresh(sessionID, force)
    })
  }

  for (const type of SPEED_EVENTS) {
    Server.OnEvent<SpeedEventData>(type).Connect((event) => {
      const data = event.data
      if (disposed || event.type !== type || !data?.sessionID) return
      const id = data.sessionID
      const existing = streams.get(id)
      if (!existing && Sessions.Routed()?.id !== id) return
      const stream = existing ?? createLiveSpeed()
      const before = stream.value
      stream.update(type, data, Date.now())
      if (stream.active) streams.set(id, stream)
      else streams.delete(id)
      if (stream.value !== before) changed.Fire()
      if (type === STEP_ENDED) task.spawn(async () => {
        if (!disposed) await refresh(id, true)
      })
    })
  }

  Sessions.Changed.Connect((session) => scheduleRefresh(session.id))
  Sessions.RoutedChanged.Connect((session) => {
    if (session) scheduleRefresh(session.id, true)
  })
  ctx.Disposing.Connect(() => {
    disposed = true
  })

  // Fallback poll for the routed session, in case an event is missed.
  task.spawn(async () => {
    while (!disposed) {
      await task.wait(POLL_INTERVAL_SECONDS)
      const routed = Sessions.Routed()
      if (routed) await refresh(routed.id)
      await fetchGoUsage()
    }
  })
  task.spawn(async () => {
    await fetchGoUsage()
  })

  ctx.AddPopover<{ sessionId?: string }>({
    id: POPOVER_ID,
    title: "用量详情",
    width: POPOVER_WIDTH,
    render: (view, props) => {
      const sessionId = props.data?.sessionId ?? Sessions.Routed()?.id
      const reading = sessionId ? displayReading(sessionId) : undefined
      return view.Memo(`meter-popover:${sessionId ?? "none"}`, `${view.dark}:${changed.Version()}:${sessionId ?? ""}`, () => {
        if (!reading?.detail || reading.detail.completedAt === null) {
          return popoverSheet(view.dark, [
            acrylicLayers(view.dark),
            panelHeader(view.dark),
            ui.text(waitingText(reading), { size: 13, color: "text-weak" }),
          ])
        }
        const updated = formatUpdated(reading.detail.completedAt)
        try {
          // The panel brings its own acrylic sheet on a veiled ground: the
          // host popover surface is translucent, so a bare content stack
          // would let the timeline read straight through the text.
          return popoverSheet(view.dark, [
            acrylicLayers(view.dark),
            panelHeader(view.dark, reading.modelLabel, updated),
            rule(view.dark),
            ...detailSections(reading, view.dark),
          ])
        } catch (error) {
          // Surface content build failures inside the popover instead of
          // letting the host tear it down silently.
          return popoverSheet(view.dark, [
            acrylicLayers(view.dark),
            panelHeader(view.dark),
            ui.text(`详情构建失败：${String(error)}`, { size: 12, color: "status-danger" }),
          ])
        }
      })
    },
  })

  // Inline in the composer toolbar, before its spacer: a ring per reading,
  // each a button in its own right, so a press has an anchor to open the
  // detail popover against.
  const toolbar: SlotSpec<"composer.toolbar"> = {
    id: "meter",
    at: "composer.toolbar",
    order: 10,
    render: (view, props) => {
      const sessionId = props.sessionId
      if (!sessionId) return null
      const reading = displayReading(sessionId)
      if (!reading?.detail || (reading.detail.completedAt === null && reading.live == null)) return null
      const context = contextView(reading)
      const live = reading.live ?? null
      const palette = paletteOf(view.dark)
      const tone = toneForRemaining(reading.detail.contextPercent)
      // The toolbar row reads like an instrument strip: one small ring per
      // reading in its own hue, so the arc carries the share and the number
      // next to it stays readable. The Go rings show the *used* share, the
      // way the reference does; the panel is the one that shows what is left.
      // Keep the slot root separate from its anchors. A press has no
      // viewport coordinates, so center on the specific metric pressed.
      const metrics: {
        id: string
        label: string | null
        value: string
        /** The arc of a share; null for figures that are not a share. */
        ring: number | null
        /** A glyph for a figure with no arc to draw, e.g. a rate. */
        icon: IconName | null
        /** The metric's hue, shared with the matching row in the panel. */
        hue: Color
        /** The number's ink: severity at a low budget, otherwise the metric. */
        ink: Color
        help: string
      }[] = [
        {
          id: "context",
          label: "上下文已用",
          value: context ? `${context.percent}%` : formatTokens(reading.detail.contextUsed),
          ring: context ? context.percent : null,
          icon: null,
          hue: tone === "danger" ? palette.vermilion : tone === "warning" ? palette.amber : palette.context,
          ink: toneInk(tone, view.dark, "text-strong"),
          help: "最近一条完成回复的 prompt token 占模型上下文窗口的比例",
        },
        {
          // A rate has no share to draw, so speed carries no ring.
          id: "speed",
          label: null,
          value: `${formatSpeed(live, reading.detail.speed)} tok/s`,
          ring: null,
          icon: SPEED_ICON,
          hue: palette.speed,
          ink: palette.speed,
          help: live !== null ? LIVE_HELP : "上一轮模型生成速度：生成和推理 token 除以各步流式生成耗时之和（首 token 到流式结束），不含首 token 等待、工具执行和步骤间隔",
        },
      ]
      if (reading.detail.completedAt === null) metrics.shift()
      const totals = reading.detail.totals
      // Session-wide, not the last step: a mid-turn continuation replays a
      // fully cached prompt, so a single step's hit rate reads 100%.
      const hit = cacheHitPercent(totals)
      const lastHit = cacheHitPercent(reading.detail.lastBreakdown)
      if (hit !== null) {
        // The prompt cache share is what the breakdown is really about, so
        // it takes the toolbar slot the 5h window used to hold. High hits
        // need no alarm: the identity hue stands; a thin cache is the news.
        const hitSeverity = (thresholds: [number, number]): Color | null =>
          hit < thresholds[0] ? palette.vermilion : hit < thresholds[1] ? palette.amber : null
        metrics.push({
          id: "cache",
          label: "缓存",
          value: `${hit.toFixed(2)}%`,
          ring: hit,
          icon: null,
          hue: hitSeverity([10, 30]) ?? palette.rolling,
          ink: hitSeverity([10, 30]) ?? "text-strong",
          help: `会话缓存命中率：本会话全部 prompt token 中从 prompt 缓存读取的占比${
            lastHit === null ? "" : `；最近一步 ${lastHit.toFixed(2)}%`
          }`,
        })
      }
      if (goUsage) {
        const used = (window: GoWindow) => Math.round(window.percent)
        // The ring colour is the window's identity colour; a low budget
        // overrides it. Exactly the rule the panel rows use.
        const hueFor = (window: GoWindow, identity: HexColor) =>
          100 - used(window) <= CRITICAL_REMAINING_PERCENT
            ? palette.vermilion
            : 100 - used(window) <= LOW_REMAINING_PERCENT
              ? palette.amber
              : identity
        // The figure turns amber / vermilion on the same thresholds as its
        // ring, so a low window is unmistakable in the strip.
        const inkFor = (window: GoWindow) =>
          window.resetsAt <= Date.now() || 100 - used(window) <= CRITICAL_REMAINING_PERCENT
            ? palette.vermilion
            : 100 - used(window) <= LOW_REMAINING_PERCENT
              ? palette.amber
              : "text-strong"
        metrics.push({
          id: "go-weekly",
          label: "周",
          value: `${used(goUsage.weekly)}%`,
          ring: used(goUsage.weekly),
          icon: null,
          hue: hueFor(goUsage.weekly, palette.weekly),
          ink: inkFor(goUsage.weekly),
          help: "每周窗口已用额度",
        })
        metrics.push({
          id: "go-monthly",
          label: "月",
          value: `${used(goUsage.monthly)}%`,
          ring: used(goUsage.monthly),
          icon: null,
          hue: hueFor(goUsage.monthly, palette.monthly),
          ink: inkFor(goUsage.monthly),
          help: "每月窗口已用额度",
        })
      }
      if (reading.cost !== null && reading.cost >= MIN_TOOLBAR_COST) {
        metrics.push({
          id: "cost",
          label: null,
          value: `$${reading.cost.toFixed(3)}`,
          ring: null,
          icon: null,
          hue: "text-strong",
          ink: "text-strong",
          help: "会话累计费用",
        })
      }
      const version = `${view.dark}:${changed.Version()}:${sessionId}`
      return view.Memo(`${TOOLBAR_KEY}:${sessionId}`, version, () => {
        return ui.row(
          { align: "center", gap: 10 },
          metrics.map((metric) => {
            const key = `${TOOLBAR_KEY}:${sessionId}:${metric.id}`
            return ui.row(
              {
                key,
                role: "button",
                focusable: true,
                cursor: "pointer",
                help: metric.help,
                menuTrigger: true,
                gap: 5,
                align: "center",
                // The trigger lights up under the pointer: a fill, and the
                // label comes up, so it reads as clickable. Kept tight so the
                // strip reads as one group of figures.
                px: 4,
                radius: 7,
                hover: "surface-hover",
                press: "surface-press",
                hoverTransition: 0.15,
                hoverGroup: true,
                onPress: view.Handler(() => {
                  Popover.Toggle({
                    id: POPOVER_ID,
                    anchorKey: key,
                    triggerKey: key,
                    side: "top",
                    align: "center",
                    gap: POPOVER_GAP,
                    data: { sessionId },
                  })
                }),
              },
              [
                metric.icon
                  ? ui.icon(metric.icon, { size: 14, color: metric.hue })
                  : metric.ring === null
                    ? null
                    : ui.progressCircle({
                      key: `${key}-ring`,
                      percentage: metric.ring,
                      appearance: "compact",
                      size: 14,
                      strokeWidth: 2,
                        track: palette.track,
                        progress: metric.hue,
                      }),
                metric.label ? ui.text(metric.label, { size: 13, color: "text-weak", hoverGroupColor: "text-base" }) : null,
                ui.text(metric.value, {
                  size: 13,
                  weight: "medium",
                  color: metric.ink,
                  tabular: true,
                }),
              ],
            )
          }),
        )
      })
    },
  }
  ctx.AddSlot(toolbar)

  // OpenCode 2.7.0: window Refresh() only bumps half.epoch. The outer
  // composer-body memo uses composer_surfaces_version (scopes.rs), which
  // ignores that epoch. AddSlot replaces the same key and advances the
  // composer scope (bridge/ctx.rs). Avoid registry churn on unchanged polls.
  let lastToolbarState = ""
  changed.Connect(() => {
    if (disposed) return
    const id = Sessions.Routed()?.id
    if (!id) return
    const reading = displayReading(id)
    const detail = reading?.detail
    const live = reading?.live ?? null
    const now = Date.now()
    const state = detail?.completedAt == null && live === null ? "" : [
      id, live !== null, formatSpeed(live, detail?.speed),
      detail?.completedAt != null, detail?.contextPercent, detail?.contextUsed,
      cacheHitPercent(detail?.totals)?.toFixed(2), cacheHitPercent(detail?.lastBreakdown)?.toFixed(2),
      reading?.cost != null && reading.cost >= MIN_TOOLBAR_COST ? reading.cost.toFixed(3) : "",
      goUsage?.weekly.percent, goUsage && goUsage.weekly.resetsAt <= now,
      goUsage?.monthly.percent, goUsage && goUsage.monthly.resetsAt <= now,
    ].join("|")
    if (state === lastToolbarState) return
    ctx.AddSlot(toolbar)
    lastToolbarState = state
  })

  ctx.AddPanel({
    id: PANEL_ID,
    title: "用量详情",
    description: "上下文占用构成和 OpenCode Go 额度，桌面右侧面板另画最近二十轮的上下文走势",
    mobile: { title: "用量详情", order: 10, kind: "drawer" },
    render: (view, props) => {
      const reading = displayReading(props.sessionId)
      return view.Memo(`meter-panel:${props.sessionId}`, `${view.dark}:${changed.Version()}:${props.sessionId}`, () => {
        if (!reading?.detail || reading.detail.completedAt === null) {
          return ui.frame(glassFrame(view.dark, { w: "full", pad: PAD, gap: 12 }), [
            acrylicLayers(view.dark),
            panelHeader(view.dark),
            ui.text(waitingText(reading), { size: 13, color: "text-weak" }),
          ])
        }
        const updated = formatUpdated(reading.detail.completedAt)
        return ui.frame(glassFrame(view.dark, { w: "full", pad: PAD, gap: GAP }), [
          acrylicLayers(view.dark),
          panelHeader(view.dark, reading.modelLabel, updated, () => {
            task.spawn(async () => {
              await refresh(props.sessionId, true)
            })
          }),
          rule(view.dark),
          ...detailSections(reading, view.dark),
          reading.detail.history.length >= 2
            ? ui.col({ w: "full" }, [
                rule(view.dark),
                hoverable(view.dark, [
                  section(metricLabel("arrow-up-right", "上下文走势", paletteOf(view.dark).context), null, [
                    ui.chart({
                      kind: "sparkline",
                      w: "full",
                      h: 48,
                      series: [
                        {
                          name: "上下文 token",
                          color: paletteOf(view.dark).context,
                          values: reading.detail.history.slice(-HISTORY_LIMIT).map((point) => point.contextUsed),
                        },
                      ],
                    }),
                  ]),
                ]),
              ])
            : null,
        ])
      })
    },
  })

  ctx.AddCommand({
    id: "usage",
    title: "用量详情",
    description: "打开上下文占用构成、OpenCode Go 额度和上下文走势的详情面板",
    keywords: "meter usage tokens cost 上下文 用量 费用",
    slash: { name: "meter" },
    requiresSession: true,
    run: () => {
      Layout.OpenPanel(PANEL_ID)
    },
  })
})
