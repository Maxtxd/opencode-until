import { test } from "node:test"
import assert from "node:assert/strict"
import { parseUntilArgs } from "../src/parse.ts"

test("empty input is help", () => {
  assert.deepEqual(parseUntilArgs(""), { kind: "help" })
  assert.deepEqual(parseUntilArgs("   \n\t"), { kind: "help" })
  assert.deepEqual(parseUntilArgs("help"), { kind: "help" })
  assert.deepEqual(parseUntilArgs("?"), { kind: "help" })
})

test("bare status and stop keywords", () => {
  assert.deepEqual(parseUntilArgs("status"), { kind: "status" })
  assert.deepEqual(parseUntilArgs("STOP"), { kind: "stop" })
  assert.deepEqual(parseUntilArgs("cancel"), { kind: "stop" })
  assert.deepEqual(parseUntilArgs("off"), { kind: "stop" })
})

test("plain command starts with no overrides", () => {
  assert.deepEqual(parseUntilArgs("npm test"), { kind: "start", spec: { command: "npm test" } })
  assert.deepEqual(parseUntilArgs("  npm   run   test  "), {
    kind: "start",
    spec: { command: "npm run test" },
  })
})

test("stop as part of a longer command is not a stop keyword", () => {
  assert.deepEqual(parseUntilArgs("stop the server"), {
    kind: "start",
    spec: { command: "stop the server" },
  })
  assert.deepEqual(parseUntilArgs("status --short"), {
    kind: "start",
    spec: { command: "status --short" },
  })
})

test("flags before the command parse into overrides", () => {
  assert.deepEqual(parseUntilArgs("--max 5 npm test"), {
    kind: "start",
    spec: { command: "npm test", maxAttempts: 5 },
  })
  assert.deepEqual(parseUntilArgs("--max=5 --timeout 300 --stall 4 npm test"), {
    kind: "start",
    spec: { command: "npm test", maxAttempts: 5, timeoutMs: 300_000, stallLimit: 4 },
  })
  assert.deepEqual(parseUntilArgs("--timeout=60 -- npm test -- --max 2"), {
    kind: "start",
    spec: { command: "npm test -- --max 2", timeoutMs: 60_000 },
  })
})

test("flags after the command belong to the command", () => {
  assert.deepEqual(parseUntilArgs("npm test -- --max 5"), {
    kind: "start",
    spec: { command: "npm test -- --max 5" },
  })
  assert.deepEqual(parseUntilArgs("node script.mjs --timeout 5"), {
    kind: "start",
    spec: { command: "node script.mjs --timeout 5" },
  })
})

test("invalid flag values are rejected with usage", () => {
  for (const input of [
    "--max",
    "--max 0 npm test",
    "--max 51 npm test",
    "--max abc npm test",
    "--max= npm test",
    "--timeout 0 npm test",
    "--timeout 3601 npm test",
    "--stall 1 npm test",
    "--stall 21 npm test",
  ]) {
    const parsed = parseUntilArgs(input)
    assert.equal(parsed.kind, "error", input)
    if (parsed.kind === "error") assert.match(parsed.message, /usage: \/until/)
  }
})

test("unknown flag, missing command and over-long command are errors", () => {
  const unknown = parseUntilArgs("--force npm test")
  assert.equal(unknown.kind, "error")
  if (unknown.kind === "error") assert.match(unknown.message, /unknown option "--force"/)

  const missing = parseUntilArgs("--max 5")
  assert.equal(missing.kind, "error")
  const missingAfterDash = parseUntilArgs("--max 5 --")
  assert.equal(missingAfterDash.kind, "error")

  const long = parseUntilArgs("x".repeat(2001))
  assert.equal(long.kind, "error")
  if (long.kind === "error") assert.match(long.message, /too long/)
})

test("flag boundary values are accepted", () => {
  assert.deepEqual(parseUntilArgs("--max 1 --timeout 1 --stall 2 a"), {
    kind: "start",
    spec: { command: "a", maxAttempts: 1, timeoutMs: 1000, stallLimit: 2 },
  })
  assert.deepEqual(parseUntilArgs("--max 50 --timeout 3600 --stall 20 a"), {
    kind: "start",
    spec: { command: "a", maxAttempts: 50, timeoutMs: 3_600_000, stallLimit: 20 },
  })
})
