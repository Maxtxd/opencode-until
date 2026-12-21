import { test } from "node:test"
import assert from "node:assert/strict"
import { runCheck } from "../src/check.ts"

const node = process.execPath

test("passing command returns exit 0 and its output", async () => {
  const result = await runCheck({
    command: `"${node}" -e "console.log('hello from check')"`,
    cwd: process.cwd(),
    timeoutMs: 10_000,
  })
  assert.equal(result.exitCode, 0)
  assert.equal(result.timedOut, false)
  assert.equal(result.aborted, false)
  assert.match(result.output, /hello from check/)
  assert.ok(result.durationMs >= 0)
  assert.match(result.hash, /^[0-9a-f]{16}$/)
})

test("failing command returns its exit code, stdout and stderr", async () => {
  const result = await runCheck({
    command: `"${node}" -e "console.log('out-line'); console.error('err-line'); process.exit(3)"`,
    cwd: process.cwd(),
    timeoutMs: 10_000,
  })
  assert.equal(result.exitCode, 3)
  assert.equal(result.timedOut, false)
  assert.match(result.output, /out-line/)
  assert.match(result.output, /err-line/)
})

test("runs in the requested cwd", async () => {
  const cwd = process.cwd()
  const result = await runCheck({
    command: `"${node}" -e "console.log(process.cwd())"`,
    cwd,
    timeoutMs: 10_000,
  })
  assert.equal(result.exitCode, 0)
  assert.equal(result.output.trim().toLowerCase(), cwd.toLowerCase())
})

test("timeout kills the command tree and reports timedOut", async () => {
  const started = Date.now()
  const result = await runCheck({
    command: `"${node}" -e "console.log('before-hang'); setTimeout(() => {}, 30000)"`,
    cwd: process.cwd(),
    timeoutMs: 500,
  })
  const elapsed = Date.now() - started
  assert.equal(result.timedOut, true)
  assert.equal(result.exitCode, null)
  assert.equal(result.aborted, false)
  assert.match(result.output, /before-hang/)
  assert.ok(elapsed < 8000, `took ${elapsed}ms`)
})

test("abort signal cancels a running check and marks it aborted", async () => {
  const controller = new AbortController()
  setTimeout(() => controller.abort(), 300)
  const started = Date.now()
  const result = await runCheck({
    command: `"${node}" -e "setTimeout(() => {}, 30000)"`,
    cwd: process.cwd(),
    timeoutMs: 20_000,
    signal: controller.signal,
  })
  assert.equal(result.aborted, true)
  assert.equal(result.timedOut, false)
  assert.equal(result.exitCode, null)
  assert.ok(Date.now() - started < 8000)
})

test("pre-aborted signal resolves immediately without spawning", async () => {
  const controller = new AbortController()
  controller.abort()
  const result = await runCheck({
    command: "echo should-not-run",
    cwd: process.cwd(),
    timeoutMs: 5000,
    signal: controller.signal,
  })
  assert.equal(result.aborted, true)
  assert.equal(result.output, "")
  assert.equal(result.durationMs, 0)
})

test("output is capped and keeps the tail", async () => {
  const script = "for (let i = 0; i < 200; i++) console.log('line-' + i + '-' + 'x'.repeat(60)); console.log('FINAL-MARKER')"
  const result = await runCheck({
    command: `"${node}" -e "${script}"`,
    cwd: process.cwd(),
    timeoutMs: 10_000,
    maxOutputChars: 400,
  })
  assert.equal(result.exitCode, 0)
  assert.ok(result.output.length <= 400, `length ${result.output.length}`)
  assert.match(result.output, /FINAL-MARKER/)
  assert.match(result.output, /truncated/)
  assert.doesNotMatch(result.output, /line-0-/)
})

test("ANSI color codes are stripped from captured output", async () => {
  const script = "console.log('\\u001b[31mRED FAIL\\u001b[0m')"
  const result = await runCheck({
    command: `"${node}" -e "${script}"`,
    cwd: process.cwd(),
    timeoutMs: 10_000,
  })
  assert.equal(result.exitCode, 0)
  assert.equal(result.output, "RED FAIL")
})

test("hash is stable for identical results and changes when output changes", async () => {
  const command = `"${node}" -e "console.log('same'); process.exit(1)"`
  const a = await runCheck({ command, cwd: process.cwd(), timeoutMs: 10_000 })
  const b = await runCheck({ command, cwd: process.cwd(), timeoutMs: 10_000 })
  assert.equal(a.hash, b.hash)
  const c = await runCheck({ command: `"${node}" -e "console.log('different'); process.exit(1)"`, cwd: process.cwd(), timeoutMs: 10_000 })
  assert.notEqual(a.hash, c.hash)
})

test("missing working directory resolves as a failure instead of throwing", async () => {
  const result = await runCheck({
    command: "echo hi",
    cwd: "Z:\\definitely-missing-open-until-dir-xyz",
    timeoutMs: 5000,
  })
  assert.notEqual(result.exitCode, 0)
  assert.equal(result.timedOut, false)
})
