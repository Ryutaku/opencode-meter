const WINDOW_MS = 3000
const UPDATE_MS = 500
const ASCII_CHARS_PER_TOKEN = 4
const MS_PER_SECOND = 1000

export const STEP_ENDED = "session.step.ended"
const DELTAS = ["session.text.delta", "session.reasoning.delta", "session.tool.input.delta"] as const
export const SPEED_EVENTS = [
  ...DELTAS, STEP_ENDED, "session.step.failed", "session.execution.interrupted",
  "session.execution.failed", "session.idle",
] as const

export interface SpeedEventData {
  sessionID: string
  assistantMessageID?: string
  delta?: string
}

export function formatSpeed(live: number | null, average?: number | null): string {
  return (live ?? average)?.toFixed(1) ?? "—"
}

// The stream carries text, not token counts. Keep only numeric samples,
// never the response or tool arguments. The first chunk anchors the clock.
export function createLiveSpeed() {
  let message: string | undefined
  let started = 0
  let published = 0
  let samples: { at: number; tokens: number }[] = []
  let value: number | null = null

  function update(type: string, data: SpeedEventData, now: number) {
    if (!DELTAS.some((event) => event === type)) {
      if (data.assistantMessageID && data.assistantMessageID !== message) return
      message = undefined
      samples = []
      value = null
      return
    }
    if (!data.delta || !data.assistantMessageID) return
    if (message !== data.assistantMessageID) {
      message = data.assistantMessageID
      started = published = now
      samples = []
      value = null
      return
    }
    let tokens = 0
    for (const char of data.delta) tokens += char.charCodeAt(0) < 128 ? 1 / ASCII_CHARS_PER_TOKEN : 1
    samples.push({ at: now, tokens })
    if (now - published < UPDATE_MS) return
    published = now
    samples = samples.filter((sample) => sample.at > now - WINDOW_MS)
    const elapsed = Math.min(now - started, WINDOW_MS)
    value = samples.reduce((sum, sample) => sum + sample.tokens, 0) * MS_PER_SECOND / elapsed
  }

  return {
    get value() { return value },
    get active() { return message !== undefined },
    update,
  }
}
