import { test } from "node:test"
import assert from "node:assert/strict"
import {
  createLoop,
  isLoopState,
  isTerminal,
  recordResult,
  stopLoop,
  type CheckOutcome,
  type LoopState,
} from "../src/loop.ts"

function make(): LoopState {
  return createLoop({
    check: "npm test",
    directory: "/repo",
    maxAttempts: 3,
    timeoutMs: 5000,
    stallLimit: 3,
    now: 1000,
    runId: "run-1",
  })
}

function outcome(exitCode: number | null, output: string, extra: Partial<CheckOutcome> = {}): CheckOutcome {
  return {
    exitCode,
    timedOut: false,
    aborted: false,
    output,
    durationMs: 120,
    hash: extra.hash ?? `h:${exitCode}:${output}`,
    ...extra,
  }
}

test("new loop is active with zero attempts", () => {
  const state = make()
  assert.equal(state.status, "active")
  assert.equal(state.attempts, 0)
  assert.equal(state.sameCount, 0)
  assert.equal(isTerminal(state.status), false)
  assert.equal(isLoopState(state), true)
})

test("first check passes and closes the loop", () => {
  const { state, decision } = recordResult(make(), outcome(0, "ok"), 2000)
  assert.equal(decision.kind, "passed")
  assert.equal(state.status, "passed")
  assert.equal(state.attempts, 1)
  assert.equal(state.finishedAt, 2000)
  assert.equal(isTerminal(state.status), true)
})

test("failure continues, later pass closes", () => {
  const first = recordResult(make(), outcome(1, "one failing test"), 2000)
  assert.equal(first.decision.kind, "continue")
  assert.equal(first.state.status, "active")
  assert.equal(first.state.attempts, 1)
  assert.equal(first.state.sameCount, 1)
  if (first.decision.kind === "continue") assert.equal(first.decision.repetitive, false)

  const second = recordResult(first.state, outcome(1, "different failure"), 3000)
  assert.equal(second.decision.kind, "continue")
  assert.equal(second.state.sameCount, 1)

  const third = recordResult(second.state, outcome(0, "all green"), 4000)
  assert.equal(third.decision.kind, "passed")
  assert.equal(third.state.status, "passed")
  assert.equal(third.state.attempts, 3)
})

test("exhausted when attempts run out", () => {
  let state = make()
  state = recordResult(state, outcome(1, "a"), 2000).state
  state = recordResult(state, outcome(1, "b"), 3000).state
  const last = recordResult(state, outcome(1, "c"), 4000)
  assert.equal(last.decision.kind, "exhausted")
  assert.equal(last.state.status, "exhausted")
  assert.equal(last.state.attempts, 3)
})

test("stalled after identical failures, resets when output changes", () => {
  const loop = createLoop({
    check: "npm test",
    directory: "/repo",
    maxAttempts: 10,
    timeoutMs: 5000,
    stallLimit: 3,
    now: 1000,
    runId: "run-2",
  })
  const one = recordResult(loop, outcome(1, "same"), 2000)
  assert.equal(one.state.sameCount, 1)
  assert.equal(one.decision.kind, "continue")

  const two = recordResult(one.state, outcome(1, "same"), 3000)
  assert.equal(two.state.sameCount, 2)
  assert.equal(two.decision.kind, "continue")
  if (two.decision.kind === "continue") assert.equal(two.decision.repetitive, true)

  const different = recordResult(two.state, outcome(1, "moved"), 3500)
  assert.equal(different.state.sameCount, 1)
  if (different.decision.kind === "continue") assert.equal(different.decision.repetitive, false)

  const a = recordResult(different.state, outcome(1, "same again"), 4000)
  const b = recordResult(a.state, outcome(1, "same again"), 5000)
  const c = recordResult(b.state, outcome(1, "same again"), 6000)
  assert.equal(c.decision.kind, "stalled")
  assert.equal(c.state.status, "stalled")
  assert.equal(c.state.sameCount, 3)
  assert.equal(c.state.attempts, 6)
})

test("hash, not just exit code and output string fields, decides repetition", () => {
  const loop = createLoop({
    check: "x",
    directory: "/repo",
    maxAttempts: 10,
    timeoutMs: 5000,
    stallLimit: 2,
    now: 1000,
    runId: "run-3",
  })
  const first = recordResult(loop, outcome(1, "same", { hash: "h1" }), 2000)
  const second = recordResult(first.state, outcome(1, "same", { hash: "h2" }), 3000)
  assert.equal(second.decision.kind, "continue")
  assert.equal(second.state.sameCount, 1)
})

test("timed out check counts as failure even with null exit code", () => {
  const loop = createLoop({
    check: "sleep 99",
    directory: "/repo",
    maxAttempts: 2,
    timeoutMs: 1000,
    stallLimit: 5,
    now: 1000,
    runId: "run-4",
  })
  const first = recordResult(
    loop,
    outcome(null, "", { timedOut: true, hash: "h:timeout" }),
    2000,
  )
  assert.equal(first.decision.kind, "continue")
  assert.equal(first.state.last?.timedOut, true)
  const second = recordResult(
    first.state,
    outcome(null, "", { timedOut: true, hash: "h:timeout" }),
    3000,
  )
  assert.equal(second.decision.kind, "exhausted")
})

test("aborted outcome is ignored and does not consume an attempt", () => {
  const loop = make()
  const result = recordResult(loop, outcome(null, "", { aborted: true }), 2000)
  assert.equal(result.decision.kind, "ignore")
  assert.equal(result.state, loop)
  assert.equal(result.state.attempts, 0)
})

test("terminal states ignore late results", () => {
  const stopped = stopLoop(make(), 2000)
  assert.equal(stopped.status, "stopped")
  assert.equal(stopped.finishedAt, 2000)
  assert.equal(stopLoop(stopped, 3000), stopped)

  const late = recordResult(stopped, outcome(0, "ok"), 4000)
  assert.equal(late.decision.kind, "ignore")
  assert.equal(late.state.status, "stopped")

  const passed = recordResult(make(), outcome(0, "ok"), 2000).state
  const extra = recordResult(passed, outcome(1, "late failure"), 3000)
  assert.equal(extra.decision.kind, "ignore")
  assert.equal(extra.state.attempts, 1)
})

test("isLoopState rejects malformed stored values", () => {
  const valid = make()
  assert.equal(isLoopState(valid), true)
  assert.equal(isLoopState(null), false)
  assert.equal(isLoopState("state"), false)
  assert.equal(isLoopState([]), false)
  assert.equal(isLoopState({ ...valid, version: 2 }), false)
  assert.equal(isLoopState({ ...valid, status: "weird" }), false)
  assert.equal(isLoopState({ ...valid, attempts: "1" }), false)
  assert.equal(isLoopState({ ...valid, last: { hash: 5 } }), false)
  assert.equal(isLoopState({ ...valid, last: { exitCode: 0, timedOut: false, output: "", durationMs: 1, at: 1, hash: "h" } }), true)
})
