// Check output is untrusted terminal text: strip escape sequences and control bytes before it
// ever reaches a prompt, a notice, or the stall hash.

// CSI, OSC, DCS, and two-byte escapes. Covers what test runners and build tools emit.
const ANSI_PATTERN = new RegExp(
  [
    "[\\u001B\\u009B][[\\]()#;?]*(?:(?:(?:[a-zA-Z\\d]*(?:;[-a-zA-Z\\d/#&.:=?%@~_]*)*)?\\u0007)",
    "|(?:(?:\\d{1,4}(?:[;:]\\d{0,4})*)?[\\dA-PR-TZcf-nq-uy=><~]))",
  ].join(""),
  "g",
)

// Remaining C0 controls except tab (0x09) and newline (0x0A), plus DEL and C1 controls.
const CONTROL_PATTERN = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g

export function stripAnsi(input: string): string {
  return input.replace(ANSI_PATTERN, "")
}

export function cleanOutput(input: string): string {
  return stripAnsi(input)
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(CONTROL_PATTERN, "")
    .trim()
}

/** Keep the last `max` characters. A leading marker makes truncation explicit. */
export function tailText(input: string, max: number): string {
  if (max <= 0) return ""
  if (input.length <= max) return input
  const marker = "[… truncated] "
  if (max <= marker.length) return input.slice(input.length - max)
  return marker + input.slice(input.length - (max - marker.length))
}
