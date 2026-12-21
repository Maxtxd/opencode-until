// `/until` argument grammar. Flags come before the check command, or after `--`.
// Anything after the first command token belongs to the command itself.

export interface StartSpec {
  command: string
  maxAttempts?: number
  timeoutMs?: number
  stallLimit?: number
}

export type ParsedUntil =
  | { kind: "start"; spec: StartSpec }
  | { kind: "status" }
  | { kind: "stop" }
  | { kind: "help" }
  | { kind: "error"; message: string }

export const MAX_COMMAND_LENGTH = 2000
export const MAX_ATTEMPTS_RANGE = { min: 1, max: 50 } as const
export const TIMEOUT_SECONDS_RANGE = { min: 1, max: 3600 } as const
export const STALL_RANGE = { min: 2, max: 20 } as const

const HELP_USAGE = "usage: /until [--max N] [--timeout SECONDS] [--stall N] <command> | /until status | /until stop"

function parseBounded(
  flag: string,
  raw: string | undefined,
  range: { min: number; max: number },
): { value: number } | { error: string } {
  if (raw === undefined) return { error: `${flag} needs a number` }
  if (!/^\d+$/.test(raw)) return { error: `${flag} must be a whole number, got "${raw}"` }
  const value = Number(raw)
  if (value < range.min || value > range.max) {
    return { error: `${flag} must be between ${range.min} and ${range.max}` }
  }
  return { value }
}

export function parseUntilArgs(raw: string): ParsedUntil {
  const input = String(raw ?? "").trim()
  if (!input) return { kind: "help" }

  const tokens = input.split(/\s+/)
  const first = (tokens[0] ?? "").toLowerCase()

  if (tokens.length === 1) {
    if (first === "stop" || first === "cancel" || first === "off") return { kind: "stop" }
    if (first === "status") return { kind: "status" }
    if (first === "help" || first === "?" || first === "--help" || first === "-h") return { kind: "help" }
  }

  const spec: StartSpec = { command: "" }
  let index = 0
  let explicitEnd = false

  while (index < tokens.length) {
    const token = tokens[index] ?? ""
    if (token === "--") {
      index += 1
      explicitEnd = true
      break
    }
    if (!token.startsWith("--")) break

    const eq = token.indexOf("=")
    const flag = eq === -1 ? token : token.slice(0, eq)
    let inline: string | undefined = eq === -1 ? undefined : token.slice(eq + 1)
    const take = (): string | undefined => {
      if (inline !== undefined) {
        const value = inline
        inline = undefined
        return value
      }
      index += 1
      return tokens[index]
    }

    if (flag === "--max") {
      const parsed = parseBounded("--max", take(), MAX_ATTEMPTS_RANGE)
      if ("error" in parsed) return { kind: "error", message: `${parsed.error}. ${HELP_USAGE}` }
      spec.maxAttempts = parsed.value
    } else if (flag === "--timeout") {
      const parsed = parseBounded("--timeout", take(), TIMEOUT_SECONDS_RANGE)
      if ("error" in parsed) return { kind: "error", message: `${parsed.error}. ${HELP_USAGE}` }
      spec.timeoutMs = parsed.value * 1000
    } else if (flag === "--stall") {
      const parsed = parseBounded("--stall", take(), STALL_RANGE)
      if ("error" in parsed) return { kind: "error", message: `${parsed.error}. ${HELP_USAGE}` }
      spec.stallLimit = parsed.value
    } else {
      return { kind: "error", message: `unknown option "${flag}". ${HELP_USAGE}` }
    }
    index += 1
  }

  const rest = tokens.slice(index)
  if (!rest.length) {
    return { kind: "error", message: `${explicitEnd ? "missing check command after --" : "missing check command"}. ${HELP_USAGE}` }
  }

  const command = rest.join(" ").trim()
  if (!command) return { kind: "error", message: `${HELP_USAGE}` }
  if (command.length > MAX_COMMAND_LENGTH) {
    return { kind: "error", message: `check command is too long (${command.length} chars, max ${MAX_COMMAND_LENGTH})` }
  }
  // The token split already replaced whitespace runs with single spaces; reject the rest.
  if (/[\u0000-\u001F\u007F]/.test(command)) {
    return { kind: "error", message: "check command contains control characters" }
  }

  spec.command = command
  return { kind: "start", spec }
}
