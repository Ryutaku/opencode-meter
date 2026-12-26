import assert from "node:assert/strict"
import { describe, test } from "node:test"
import {
  cacheHitPercent,
  computeDetailedStats,
  computeStats,
  formatCount,
  formatDuration,
  formatTokens,
  type MessageLike,
} from "./stats.ts"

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

  test("turn speed spans the last user message and sums generated tokens", () => {
    const stats = computeStats(
      [
        { type: "user", time: { created: 1000 } },
        assistant({ time: { created: 1100, completed: 2100 }, tokens: { input: 1, output: 50, reasoning: 0, cache: { read: 0, write: 0 } } }),
        assistant({ time: { created: 2200, completed: 3100 }, tokens: { input: 1, output: 30, reasoning: 20, cache: { read: 0, write: 0 } } }),
      ],
      100000,
    )
    // 100 generated tokens over 2.1 s from the user message.
    assert.ok(Math.abs((stats.speed ?? 0) - 100 / 2.1) < 1e-9)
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
      time: { created: 1100, completed: 2100 },
      tokens: { input: 10, output: 50, reasoning: 0, cache: { read: 900, write: 0 } },
      finish: "stop",
      cost: 0.01,
    },
    {
      type: "assistant",
      time: { created: 2200, completed: 3100 },
      tokens: { input: 5, output: 30, reasoning: 20, cache: { read: 1000, write: 10 } },
      finish: "stop",
      cost: 0.02,
    },
  ]

  test("last turn aggregates its steps and times from the user message", () => {
    const stats = computeDetailedStats(turn, 100000)
    assert.equal(stats.last?.steps, 2)
    assert.equal(stats.last?.startedAt, 1000)
    assert.equal(stats.last?.completedAt, 3100)
    assert.equal(stats.last?.elapsedSeconds, 2.1)
    assert.equal(stats.last?.input, 15)
    assert.equal(stats.last?.output, 80)
    assert.equal(stats.last?.reasoning, 20)
    assert.equal(stats.last?.generated, 100)
    assert.equal(stats.last?.cacheRead, 1900)
    assert.equal(stats.last?.cacheWrite, 10)
    assert.equal(stats.last?.lastPromptTokens, 1015)
    assert.ok(Math.abs((stats.last?.speed ?? 0) - 100 / 2.1) < 1e-9)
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
