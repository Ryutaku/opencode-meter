import { createLiveSpeed, formatSpeed, SPEED_EVENTS, STEP_ENDED } from "./src/live-speed.ts"
import { createSignal, onCleanup, onMount, Show } from "solid-js"
import { Plugin, usePlugin } from "@opencode/plugin/tui"
import type { PanelInput } from "@opencode/plugin/tui/context"
import { computeStats, formatTokens, type MessageLike, type MeterStats } from "./src/stats.ts"

const POLL_INTERVAL_MS = 2000
const BAR_WIDTH = 10
const FULL_BLOCK = "█"
const EMPTY_BLOCK = "░"

type ModelLike = { id?: unknown; providerID?: unknown; limit?: { context?: unknown } }
type CurrentModelLike = { id?: unknown; modelID?: unknown; providerID?: unknown }

// Polls the current session's messages and derives the meter readings.
// Readings from the last completed assistant message are kept while a new
// turn is in progress, and on any sync failure.
function useMeterData(sessionID: string | undefined) {
  const context = usePlugin()
  const [live, setLive] = createSignal<number | null>(null)
  const [stats, setStats] = createSignal<MeterStats | null>(null)
  const [cost, setCost] = createSignal<number | null>(null)
  const [modelLabel, setModelLabel] = createSignal("")

  let revision = 0
  let applied = 0
  async function refresh() {
    if (!sessionID) return
    const request = ++revision
    try {
      await context.data.session.message.sync(sessionID)
      const messages = context.data.session.message.list(sessionID) as MessageLike[]

      let limit: number | undefined
      try {
        const location = context.location ?? context.data.location.default()
        await context.data.location.model.sync(location)
        const current = context.ui.model.current() as CurrentModelLike | null
        const models = context.data.location.model.list(location) as ModelLike[]
        const match = models.find(
          (model) =>
            model.id === current?.id &&
            (current?.providerID === undefined || model.providerID === current.providerID),
        )
        const cap = match?.limit?.context
        if (typeof cap === "number" && cap > 0) limit = cap
        if (typeof current?.id === "string") {
          setModelLabel(
            typeof current.providerID === "string"
              ? `${current.providerID}/${current.id}`
              : current.id,
          )
        }
      } catch {
        // Keep the previous limit instead of clearing the reading.
      }
      if (request < applied) return
      applied = request
      setStats(computeStats(messages, limit))

      const sessionCost = context.data.session.cost(sessionID) as unknown
      if (typeof sessionCost === "number" && Number.isFinite(sessionCost)) setCost(sessionCost)
    } catch {
      // Keep the last good reading; the next poll retries.
    }
  }

  onMount(() => {
    const stream = createLiveSpeed()
    for (const type of SPEED_EVENTS) {
      onCleanup(context.data.on(type, ({ data }) => {
        if (data.sessionID !== sessionID) return
        stream.update(type, data, Date.now())
        setLive(stream.value)
        if (type === STEP_ENDED) void refresh()
      }))
    }
    void refresh()
    const timer = setInterval(() => void refresh(), POLL_INTERVAL_MS)
    onCleanup(() => clearInterval(timer))
  })

  return { live, stats, cost, modelLabel }
}

function bar(percent: number): string {
  const filled = Math.min(BAR_WIDTH, Math.max(0, Math.round((percent / 100) * BAR_WIDTH)))
  return FULL_BLOCK.repeat(filled) + EMPTY_BLOCK.repeat(BAR_WIDTH - filled)
}

function MeterStatus(props: { sessionID?: string }) {
  const context = usePlugin()
  const { live, stats, cost } = useMeterData(props.sessionID)
  const text = () => {
    const current = stats()
    if (!current || current.contextPercent === null || current.contextUsed === null) return live() === null ? "用量 —" : `${formatSpeed(live())} tok/s`
    const price = cost()
    return (
      `上下文 ${Math.round(current.contextPercent)}% ${bar(current.contextPercent)} ` +
      `${formatTokens(current.contextUsed)}/${formatTokens(current.contextCap)} · ` +
      `${formatSpeed(live(), current.speed)} tok/s` +
      (price !== null && price > 0 ? ` · $${price.toFixed(3)}` : "")
    )
  }
  return (
    <box flexDirection="row">
      <text fg={context.theme.text.base}>{text()}</text>
    </box>
  )
}

function MeterPanel(props: { panel: PanelInput }) {
  const context = usePlugin()
  const { live, stats, cost, modelLabel } = useMeterData(props.panel.sessionID)
  const updated = () => {
    const completedAt = stats()?.completedAt
    return completedAt
      ? new Date(completedAt).toLocaleString("zh-CN", {
          month: "numeric",
          day: "numeric",
          hour: "2-digit",
          minute: "2-digit",
          hour12: false,
        })
      : ""
  }
  return (
    <box flexDirection="column" gap={1} padding={1}>
      <text fg={context.theme.text.base}>用量详情</text>
      <Show
        when={stats()?.completedAt !== null && stats()?.completedAt !== undefined}
        fallback={<text fg={context.theme.text.base}>{live() === null ? "暂无用量数据，等待第一条完成回复。" : `实时生成速度 ${formatSpeed(live())} tok/s`}</text>}
      >
        <text fg={context.theme.text.base}>
          上下文占用 {stats()?.contextPercent === null ? "—" : `${Math.round(stats()!.contextPercent!)}%`} ·{" "}
          {formatTokens(stats()?.contextUsed ?? null)}/{formatTokens(stats()?.contextCap ?? null)}
        </text>
        <text fg={context.theme.text.base}>
          {live() === null ? "上一轮生成速度" : "实时生成速度"} {formatSpeed(live(), stats()?.speed)} tok/s
        </text>
        <text fg={context.theme.text.base}>
          会话累计费用 {cost() === null ? "—" : `$${cost()!.toFixed(4)}`}
        </text>
        <Show when={modelLabel()}>
          <text fg={context.theme.text.base}>模型 {modelLabel()}</text>
        </Show>
        <Show when={updated()}>
          <text fg={context.theme.text.base}>更新于 {updated()}</text>
        </Show>
      </Show>
    </box>
  )
}

export default Plugin.define({
  id: "opencode-meter.tui",
  setup(context) {
    const disposeFooter = context.ui.slot({
      append: "prompt.footer",
      render: (props: { sessionID?: string }) => <MeterStatus sessionID={props.sessionID} />,
    })
    const disposePanel = context.ui.slot({
      append: "session.panel",
      render: (panel: PanelInput) =>
        panel.name === "opencode-meter.usage" ? <MeterPanel panel={panel} /> : null,
    })
    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "opencode-meter.usage",
          title: "用量详情",
          slash: { name: "meter" },
          run: () => {
            context.ui.panel.open("opencode-meter.usage")
          },
        },
      ],
    }))
    return () => {
      disposeFooter()
      disposePanel()
    }
  },
})
