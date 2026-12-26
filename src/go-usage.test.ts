import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { parseInferenceResponse, parseLimitsResponse } from "./go-usage.ts"

describe("parseLimitsResponse", () => {
  test("reads the three windows from data.go", () => {
    const state = parseLimitsResponse({
      data: {
        go: {
          rolling: { percent: 0, limited: false, resetsAt: 1798289872000 },
          weekly: { percent: 30, limited: false, resetsAt: 1798464000000 },
          monthly: { percent: 15, limited: true, resetsAt: 1800355208000 },
        },
      },
    })
    assert.equal(state?.rolling.percent, 0)
    assert.equal(state?.weekly.percent, 30)
    assert.equal(state?.monthly.limited, true)
    assert.equal(state?.monthly.resetsAt, 1800355208000)
  })

  test("returns null when data is null or a window is malformed", () => {
    assert.equal(parseLimitsResponse({ data: null }), null)
    assert.equal(
      parseLimitsResponse({
        data: {
          go: {
            rolling: { percent: 120, limited: false, resetsAt: 1 },
            weekly: { percent: 1, limited: false, resetsAt: 1 },
            monthly: { percent: 1, limited: false, resetsAt: 1 },
          },
        },
      }),
      null,
    )
  })
})

describe("parseInferenceResponse", () => {
  test("converts ISO resetsAt and rate-limited status", () => {
    const state = parseInferenceResponse({
      usage: {
        rolling: { status: "ok", percent: 30, resetsAt: "2026-12-26T15:37:52.000Z" },
        weekly: { status: "rate-limited", percent: 100, resetsAt: "2026-12-28T00:00:00.000Z" },
        monthly: { status: "ok", percent: 15, resetsAt: "2027-01-19T00:30:08.000Z" },
      },
    })
    assert.equal(state?.rolling.percent, 30)
    assert.equal(state?.rolling.resetsAt, Date.parse("2026-12-26T15:37:52.000Z"))
    assert.equal(state?.weekly.limited, true)
    assert.equal(state?.monthly.limited, false)
  })

  test("returns null on missing or malformed windows", () => {
    assert.equal(parseInferenceResponse({}), null)
    assert.equal(
      parseInferenceResponse({
        usage: {
          rolling: { status: "ok", percent: 1, resetsAt: "not-a-date" },
          weekly: { status: "ok", percent: 1, resetsAt: "2026-12-28T00:00:00.000Z" },
          monthly: { status: "ok", percent: 1, resetsAt: "2027-01-19T00:30:08.000Z" },
        },
      }),
      null,
    )
  })
})
