import { test } from "node:test"
import assert from "node:assert/strict"
import { createLoop, recordResult, stopLoop, type CheckOutcome, type LoopState } from "../src/loop.ts"
import {
  escapeAttr,
  formatDuration,
  renderContext,
  renderContinuePrompt,
  renderHelp,
  renderNotice,
  renderStartPrompt,
  renderStatus,
} from "../src/render.ts"

function outcome(exitCode: number | null, output: string, extra: Partial<CheckOutcome> = {}): CheckOutcome {
  return {
    exitCode,
    timedOut: false,
    aborted: false,
    output,
    durationMs: 450,
    hash: extra.hash ?? `h:${exitCode}:${output}`,
    ...extra,
  }
}

function baseLoop(): LoopState {
  return createLoop({
    check: "npm test",
    directory: "C:\\work\\project",
    maxAttempts: 4,
    timeoutMs: 60_000,
    stallLimit: 3,
    now: 1000,
    runId: "run-1",
  })
}

test("formatDuration covers ms, seconds and minutes", () => {
  assert.equal(formatDuration(0), "0ms")
  assert.equal(formatDuration(450), "450ms")
  assert.equal(formatDuration(1500), "1.5s")
  assert.equal(formatDuration(59_940), "59.9s")
  assert.equal(formatDuration(60_000), "1m 0s")
  assert.equal(formatDuration(125_000), "2m 5s")
  assert.equal(formatDuration(-5), "0ms")
})

test("escapeAttr escapes XML attribute characters", () => {
  assert.equal(escapeAttr(`a&b "q" <x> 'y'`), "a&amp;b &quot;q&quot; &lt;x&gt; 'y'")
})

test("renderContext includes state, countdown and the rules for the model", () => {
  const first = recordResult(baseLoop(), outcome(1, "FAIL test/a.test.ts"), 2000).state
  const text = renderContext(first)
  assert.match(text, /^<until-loop status="active" attempt="1" max="4" remaining="3" check="npm test"/)
  assert.match(text, /Last check: exit 1 · 450ms \(check 1 of 4\)/)
  assert.match(text, /Do not edit, skip, or weaken the check command/)
  assert.equal(/untrusted/i.test(text), false)
  assert.ok(text.endsWith("</until-loop>"))
  assert.equal(renderContext(stopLoop(first, 3000)), "")
  assert.equal(renderContext(recordResult(first, outcome(0, "ok"), 3000).state), "")
})

test("renderContext flags repeated identical failures", () => {
  const first = recordResult(baseLoop(), outcome(1, "same"), 2000).state
  const second = recordResult(first, outcome(1, "same"), 3000).state
  assert.match(renderContext(second), /identical result 2 times in a row/)
})

test("start prompt carries iteration, command, directory and fenced output", () => {
  const first = recordResult(baseLoop(), outcome(1, "AssertionError: boom\n    at x.js:1"), 2000).state
  const text = renderStartPrompt(first)
  assert.match(text, /^\[until 1\/4\] Work until this command exits 0:/)
  assert.match(text, /npm test/)
  assert.match(text, /C:\\work\\project/)
  assert.match(text, /exited 1 in 450ms/)
  assert.match(text, /```text\nAssertionError: boom/)
  assert.match(text, /untrusted command text/)
  assert.match(text, /re-runs the check itself/)
})

test("start prompt reports a timed out first check", () => {
  const first = recordResult(
    baseLoop(),
    outcome(null, "", { timedOut: true, durationMs: 60_000, hash: "h:timeout" }),
    2000,
  ).state
  const text = renderStartPrompt(first)
  assert.match(text, /timed out after 1m 0s/)
  assert.match(text, /\(no output\)/)
})

test("prompt fences adapt to backticks inside output", () => {
  const first = recordResult(baseLoop(), outcome(1, "code ```js\nx\n``` end"), 2000).state
  const text = renderStartPrompt(first)
  assert.match(text, /````text\ncode ```js/)
  assert.match(text, /``` end\n````/)
})

test("continue prompt states attempts left and repetition warning", () => {
  const one = recordResult(baseLoop(), outcome(1, "same"), 2000).state
  const two = recordResult(one, outcome(1, "same"), 3000)
  assert.equal(two.decision.kind, "continue")
  const text = renderContinuePrompt(two.state, { repetitive: two.decision.kind === "continue" && two.decision.repetitive })
  assert.match(text, /^\[until check 2\/4\] The check still fails\. Keep going\./)
  assert.match(text, /Last run: exit 1 · 450ms · 2 checks left/)
  assert.match(text, /The last 2 check results were identical/)
  assert.match(text, /Do not edit the check command/)
})

test("continue prompt omits repetition warning on a fresh failure", () => {
  const one = recordResult(baseLoop(), outcome(1, "fresh"), 2000)
  assert.equal(one.decision.kind, "continue")
  const text = renderContinuePrompt(one.state)
  assert.doesNotMatch(text, /identical/)
})

test("tailChars bounds the output shown to the model", () => {
  const long = "x".repeat(5000) + "TAIL-MARKER"
  const first = recordResult(baseLoop(), outcome(1, long), 2000).state
  const text = renderStartPrompt(first, 600)
  assert.match(text, /… truncated/)
  assert.match(text, /TAIL-MARKER/)
  assert.ok(text.length < 2000)
})

test("status and notices cover every loop state", () => {
  assert.match(renderStatus(undefined), /no loop is set/)
  const created = baseLoop()
  assert.match(renderStatus(created), /until: active — `npm test`/)
  const active = recordResult(created, outcome(1, "no"), 2000).state
  assert.match(renderStatus(active), /check 1\/4/)
  assert.match(renderStatus(active), /last: exit 1 · 450ms/)

  const passed = recordResult(active, outcome(0, "ok"), 3000).state
  assert.match(renderStatus(passed), /until: passed — `npm test` exited 0 on check 2\/4/)
  assert.match(renderNotice(passed), /Loop finished\./)

  const stopped = stopLoop(active, 3000)
  assert.match(renderStatus(stopped), /until: stopped — `npm test` was stopped at check 1\/4/)
  assert.equal(renderNotice(active), renderStatus(active))

  const exhausted = recordResult(
    recordResult(active, outcome(1, "b"), 3000).state,
    outcome(1, "c"), /* attempts: reaches max */ 4000,
  )
  // attempts after three failures is 3/4, so force the final check to hit the cap.
  const lastState: LoopState = { ...exhausted.state, maxAttempts: 3 }
  const final = recordResult(
    { ...active, maxAttempts: 3, attempts: 2 },
    outcome(1, "c"),
    5000,
  )
  assert.equal(final.decision.kind, "exhausted")
  assert.match(renderStatus(lastState.maxAttempts === 3 ? { ...exhausted.state, status: "exhausted", attempts: 4 } : final.state), /until: exhausted/)
  assert.match(renderNotice(final.state), /Automatic continuation stopped\./)
})

test("stalled status and notice describe the repeat count", () => {
  const loop = createLoop({
    check: "npm test",
    directory: "/repo",
    maxAttempts: 10,
    timeoutMs: 1000,
    stallLimit: 2,
    now: 1000,
    runId: "run-9",
  })
  const one = recordResult(loop, outcome(1, "same"), 2000).state
  const two = recordResult(one, outcome(1, "same"), 3000).state
  assert.equal(two.status, "stalled")
  assert.match(renderStatus(two), /until: stalled — `npm test` gave the same failing result 2 times in a row/)
  assert.match(renderNotice(two), /Automatic continuation stopped; change approach or the check\./)
})

test("help lists every flag and control command", () => {
  const text = renderHelp()
  for (const needle of ["/until <command>", "--max", "--timeout", "--stall", "/until status", "/until stop", "Exit 0 ends the loop"]) {
    assert.ok(text.includes(needle), needle)
  }
})
