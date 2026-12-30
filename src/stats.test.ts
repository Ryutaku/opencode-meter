import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { createLiveSpeed, formatSpeed } from "./live-speed.ts"
import {
  cacheHitPercent,
  computeDetailedStats,
  computeStats,
  formatCount,
  formatDuration,
  formatTokens,
  type MessageLike,
} from "./stats.ts"

describe("live speed", () => {
  const step = { sessionID: "s", assistantMessageID: "a" }

  test("throttles mixed deltas and drops samples outside the rolling window", () => {
    const stream = createLiveSpeed()
    stream.update("session.reasoning.delta", { ...step, delta: "首块" }, 0)
    stream.update("session.reasoning.delta", { ...step, delta: "思考" }, 499)
    assert.equal(stream.value, null)
    stream.update("session.text.delta", { ...step, delta: "abcd" }, 500)
    assert.equal(formatSpeed(stream.value, 42), "6.0")
    stream.update("session.tool.input.delta", { ...step, delta: "12345678" }, 1000)
    assert.equal(stream.value, 5)
    stream.update("session.text.delta", { ...step, delta: "字" }, 3500)
    assert.equal(stream.value, 1)
    stream.update("session.step.ended", step, 3600)
    assert.equal(formatSpeed(stream.value, 42), "42.0")
  })

  test("isolates steps and clears the estimate on interruption", () => {
    const stream = createLiveSpeed()
    const next = { ...step, assistantMessageID: "b", delta: "字" }
    stream.update("session.text.delta", { ...step, delta: "字" }, 0)
    stream.update("session.text.delta", next, 10000)
    assert.equal(stream.value, null)
    stream.update("session.text.delta", next, 10500)
    stream.update("session.step.ended", step, 10600)
    assert.equal(stream.value, 2)
    stream.update("session.execution.interrupted", { sessionID: "s" }, 10700)
    assert.equal(stream.active, false)
    assert.equal(stream.value, null)
  })
})

const assistant = (over: Partial<MessageLike>): MessageLike => ({
  type: "assistant",
  time: { created: 1000, completed: 3000 },
  tokens: { input: 10, output: 100, reasoning: 20, cache: { read: 900, write: 0 } },
  finish: "stop",
  ...over,
})

describe("computeStats", () => {
  test("context usage adds input and cache tokens", () => {
    const stats = computeStats([assistant({})], 524288)
    assert.equal(stats.contextUsed, 910)
    assert.equal(stats.contextCap, 524288)
    assert.ok(Math.abs((stats.contextPercent ?? 0) - (910 / 524288) * 100) < 1e-9)
  })

  test("in-progress and error messages keep the last completed reading", () => {
    const stats = computeStats(
      [
        assistant({}),
        assistant({ time: { created: 4000 } }), // no completed yet
        assistant({
          time: { created: 5000, completed: 6000 },
          tokens: { input: 999, output: 999, reasoning: 0, cache: { read: 0, write: 0 } },
          finish: "error",
        }),
      ],
      100000,
    )
    assert.equal(stats.contextUsed, 910)
    assert.equal(stats.completedAt, 3000)
  })

  test("turn speed sums streamed generation time, excluding first-token and tool waits", () => {
    const stats = computeStats(
      [
        { type: "user", time: { created: 1000 } },
        assistant({
          time: { created: 1100, firstToken: 1600, streamed: 2600, completed: 2800 },
          tokens: { input: 1, output: 50, reasoning: 0, cache: { read: 0, write: 0 } },
        }),
        assistant({
          time: { created: 6000, firstToken: 6500, streamed: 7500, completed: 7700 },
          tokens: { input: 1, output: 30, reasoning: 20, cache: { read: 0, write: 0 } },
        }),
      ],
      100000,
    )
    // 100 generated tokens over 1.0 s + 1.0 s of streaming; the 3.2 s wait
    // between steps and the 0.5 s time to first token are excluded.
    assert.ok(Math.abs((stats.speed ?? 0) - 50) < 1e-9)
  })

  test("falls back to the full streamed window when first token is unknown", () => {
    const stats = computeStats(
      [assistant({ time: { created: 1000, streamed: 3000, completed: 3200 } })],
      100000,
    )
    assert.ok(Math.abs((stats.speed ?? 0) - 60) < 1e-9) // 120 tokens / 2.0 s
  })

  test("hidden reasoning falls back to the full streamed window", () => {
    const time = { created: 1000, firstToken: 1500, streamed: 3000, completed: 3100 }
    const hidden = computeStats([assistant({ time, content: [] })], 100000)
    const visible = computeStats(
      [assistant({ time, content: [{ type: "reasoning", text: "x".repeat(20) }] })],
      100000,
    )
    assert.ok(Math.abs((hidden.speed ?? 0) - 60) < 1e-9) // 120 tokens / 2.0 s
    assert.ok(Math.abs((visible.speed ?? 0) - 80) < 1e-9) // 120 tokens / 1.5 s
  })

  test("implausibly fast first-token timing falls back to the full streamed window", () => {
    const stats = computeStats(
      [
        assistant({
          time: { created: 1000, firstToken: 1900, streamed: 2000, completed: 2100 },
          tokens: { input: 0, output: 1000, reasoning: 0, cache: { read: 0, write: 0 } },
        }),
      ],
      100000,
    )
    assert.ok(Math.abs((stats.speed ?? 0) - 1000) < 1e-9) // 1000 tokens / 1.0 s
  })

  test("falls back to a single message when there is no preceding user message", () => {
    const stats = computeStats([assistant({})], 100000)
    assert.equal(stats.speed, 60) // 120 generated tokens over 2 s
  })

  test("empty or incomplete input yields no readings", () => {
    assert.deepEqual(computeStats([]), {
      contextUsed: null,
      contextCap: null,
      contextPercent: null,
      speed: null,
      completedAt: null,
    })
    assert.equal(computeStats([{ type: "user", time: { created: 1 } }]).speed, null)
  })
})

describe("formatTokens", () => {
  test("rounds to thousands and uses a dash for missing data", () => {
    assert.equal(formatTokens(151199), "151k")
    assert.equal(formatTokens(null), "—")
  })
})

describe("computeDetailedStats", () => {
  const turn: MessageLike[] = [
    { type: "user", time: { created: 1000 } },
    {
      type: "assistant",
      time: { created: 1100, firstToken: 1300, streamed: 1900, completed: 2100 },
      tokens: { input: 10, output: 50, reasoning: 0, cache: { read: 900, write: 0 } },
      finish: "stop",
      cost: 0.01,
    },
    {
      type: "assistant",
      time: { created: 3200, firstToken: 3400, streamed: 4000, completed: 4100 },
      tokens: { input: 5, output: 30, reasoning: 20, cache: { read: 1000, write: 10 } },
      finish: "stop",
      cost: 0.02,
    },
  ]

  test("last turn aggregates its steps and their streamed generation times", () => {
    const stats = computeDetailedStats(turn, 100000)
    assert.equal(stats.last?.steps, 2)
    assert.equal(stats.last?.startedAt, 1000)
    assert.equal(stats.last?.completedAt, 4100)
    assert.equal(stats.last?.elapsedSeconds, 1.2)
    assert.equal(stats.last?.input, 15)
    assert.equal(stats.last?.output, 80)
    assert.equal(stats.last?.reasoning, 20)
    assert.equal(stats.last?.generated, 100)
    assert.equal(stats.last?.cacheRead, 1900)
    assert.equal(stats.last?.cacheWrite, 10)
    assert.equal(stats.last?.lastPromptTokens, 1015)
    assert.ok(Math.abs((stats.last?.speed ?? 0) - 100 / 1.2) < 1e-9)
    assert.ok(Math.abs((stats.last?.cost ?? 0) - 0.03) < 1e-9)
    assert.equal(stats.speed, stats.last?.speed)
  })

  test("breakdown, totals and history come from the completed messages", () => {
    const stats = computeDetailedStats(turn, 100000)
    assert.deepEqual(stats.lastBreakdown, { input: 5, cacheRead: 1000, cacheWrite: 10 })
    assert.equal(stats.totals.completedSteps, 2)
    assert.equal(stats.totals.userMessages, 1)
    assert.equal(stats.totals.generated, 100)
    assert.ok(Math.abs((stats.totals.cost ?? 0) - 0.03) < 1e-9)
    assert.equal(stats.history.length, 2)
    assert.equal(stats.history[0].contextUsed, 910)
    assert.equal(stats.history[1].contextUsed, 1015)
  })

  test("empty input yields zeroed detail, and missing costs stay null", () => {
    const empty = computeDetailedStats([])
    assert.equal(empty.last, null)
    assert.deepEqual(empty.history, [])
    assert.equal(empty.totals.cost, null)
    const noCost = computeDetailedStats([assistant({})])
    assert.equal(noCost.last?.cost, null)
    assert.equal(noCost.totals.cost, null)
  })
})

describe("formatCount / formatDuration", () => {
  test("exact counts and durations", () => {
    assert.equal(formatCount(327680), "327,680")
    assert.equal(formatCount(null), "—")
    assert.equal(formatDuration(42), "42s")
    assert.equal(formatDuration(125), "2m 05s")
    assert.equal(formatDuration(null), "—")
  })
})

describe("cacheHitPercent", () => {
  test("null without a prompt to measure", () => {
    assert.equal(cacheHitPercent(null), null)
    assert.equal(cacheHitPercent({ input: 0, cacheRead: 0, cacheWrite: 0 }), null)
  })
  test("cache reads over the whole prompt", () => {
    assert.equal(cacheHitPercent({ input: 100, cacheRead: 900, cacheWrite: 0 }), 90)
    // Writes count toward the prompt, reads are the hit.
    assert.equal(cacheHitPercent({ input: 250, cacheRead: 500, cacheWrite: 250 }), 50)
  })
  test("all-cached prompt hits 100", () => {
    assert.equal(cacheHitPercent({ input: 0, cacheRead: 48000, cacheWrite: 0 }), 100)
  })
})
