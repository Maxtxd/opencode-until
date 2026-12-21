import { test } from "node:test"
import assert from "node:assert/strict"
import { cleanOutput, stripAnsi, tailText } from "../src/ansi.ts"

test("stripAnsi removes SGR colors and CSI cursor codes", () => {
  assert.equal(stripAnsi("\u001b[31mFAIL\u001b[39m \u001b[1;32mok\u001b[0m"), "FAIL ok")
  assert.equal(stripAnsi("\u001b[2K\u001b[1Gdone"), "done")
})

test("stripAnsi removes OSC hyperlinks and keeps their text", () => {
  const link = "\u001b]8;;https://example.com\u0007example\u001b]8;;\u0007"
  assert.equal(stripAnsi(link), "example")
})

test("cleanOutput normalizes newlines and strips control bytes", () => {
  assert.equal(cleanOutput("a\r\nb\rc\u0000d\u0007e\u0008f"), "a\nb\ncdef")
  assert.equal(cleanOutput("tab\tkept\nnewline kept"), "tab\tkept\nnewline kept")
  assert.equal(cleanOutput("  padded \n"), "padded")
})

test("cleanOutput keeps trailing failure text intact after ANSI stripping", () => {
  const raw = "\u001b[31mAssertionError\u001b[0m: expected 1 to equal 2\r\n    at test.js:3:5\r\n"
  assert.equal(cleanOutput(raw), "AssertionError: expected 1 to equal 2\n    at test.js:3:5")
})

test("tailText returns short text unchanged and marks truncation", () => {
  assert.equal(tailText("short", 20), "short")
  assert.equal(tailText("exact", 5), "exact")
  const cut = tailText("0123456789abcdefghij", 18)
  assert.equal(cut.length, 18)
  assert.ok(cut.startsWith("[… truncated] "))
  assert.ok(cut.endsWith("ghij"))
  // A cap smaller than the marker falls back to plain tail slicing rather than overrunning it.
  assert.equal(tailText("0123456789", 6), "456789")
  assert.equal(tailText("anything", 0), "")
})
