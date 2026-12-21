// Runs the user's check command in the session directory. Bounded output, hard timeout,
// process-tree kill on timeout/abort, and a stable hash of (exit, timeout, output tail) for stall
// detection. Nothing here throws: every failure comes back as a CheckOutcome.

import { spawn, type ChildProcess } from "node:child_process"
import { createHash } from "node:crypto"
import { cleanOutput, tailText } from "./ansi.ts"
import type { CheckOutcome } from "./loop.ts"

export interface RunCheckOptions {
  command: string
  cwd: string
  timeoutMs: number
  signal?: AbortSignal
  /** Maximum characters of output kept (tail). Default 64 000. */
  maxOutputChars?: number
}

const DEFAULT_MAX_OUTPUT_CHARS = 64_000
// If a killed process never emits `close`, resolve anyway rather than hang the loop.
const KILL_GRACE_MS = 3000

export function hashOutcome(exitCode: number | null, timedOut: boolean, output: string): string {
  return createHash("sha256")
    .update(`${timedOut ? "timeout" : "exit"}:${exitCode ?? "null"}\n${output}`)
    .digest("hex")
    .slice(0, 16)
}

export function killTree(child: ChildProcess): void {
  const pid = child.pid
  if (!pid) {
    try {
      child.kill("SIGKILL")
    } catch {
      // already gone
    }
    return
  }
  if (process.platform === "win32") {
    // cmd.exe spawns the real command as a child; taskkill /T reaches the whole tree.
    try {
      const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      })
      killer.on("error", () => {
        try {
          child.kill("SIGKILL")
        } catch {
          // already gone
        }
      })
    } catch {
      try {
        child.kill("SIGKILL")
      } catch {
        // already gone
      }
    }
    return
  }
  // POSIX: the child was spawned detached, so it leads its own process group.
  try {
    process.kill(-pid, "SIGKILL")
  } catch {
    try {
      child.kill("SIGKILL")
    } catch {
      // already gone
    }
  }
}

export function runCheck(options: RunCheckOptions): Promise<CheckOutcome> {
  const started = Date.now()
  const maxOutput = Math.max(200, options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS)

  return new Promise<CheckOutcome>((resolve) => {
    if (options.signal?.aborted) {
      resolve({
        exitCode: null,
        timedOut: false,
        aborted: true,
        output: "",
        durationMs: 0,
        hash: hashOutcome(null, false, ""),
      })
      return
    }

    let buffer = ""
    let timedOut = false
    let aborted = false
    let settled = false
    let exitCode: number | null = null
    let fallback: ReturnType<typeof setTimeout> | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let child: ChildProcess

    const finish = (): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (fallback) clearTimeout(fallback)
      options.signal?.removeEventListener("abort", onAbort)
      const output = tailText(cleanOutput(buffer), maxOutput)
      const normalizedExit = timedOut || aborted ? null : exitCode
      resolve({
        exitCode: normalizedExit,
        timedOut,
        aborted,
        output,
        durationMs: Date.now() - started,
        hash: hashOutcome(normalizedExit, timedOut, output),
      })
    }

    const append = (chunk: string): void => {
      buffer += chunk
      // Keep roughly two caps worth so a runaway command cannot grow memory without bound.
      if (buffer.length > maxOutput * 2) buffer = tailText(buffer, maxOutput)
    }

    const beginKill = (): void => {
      if (settled) return
      killTree(child)
      if (!fallback) fallback = setTimeout(finish, KILL_GRACE_MS)
    }

    const onAbort = (): void => {
      if (settled) return
      aborted = true
      beginKill()
    }

    try {
      child = spawn(options.command, {
        cwd: options.cwd,
        shell: true,
        windowsHide: true,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      })
    } catch (error) {
      const output = tailText(cleanOutput(error instanceof Error ? error.message : String(error)), maxOutput)
      resolve({
        exitCode: null,
        timedOut: false,
        aborted: false,
        output,
        durationMs: Date.now() - started,
        hash: hashOutcome(null, false, output),
      })
      return
    }

    child.stdout?.setEncoding("utf8")
    child.stderr?.setEncoding("utf8")
    child.stdout?.on("data", (chunk: string) => append(String(chunk)))
    child.stderr?.on("data", (chunk: string) => append(String(chunk)))

    child.on("error", (error) => {
      append(`\n${error.message}`)
      exitCode = null
      finish()
    })

    child.on("close", (code) => {
      exitCode = code
      finish()
    })

    options.signal?.addEventListener("abort", onAbort, { once: true })

    timer = setTimeout(() => {
      if (settled) return
      timedOut = true
      beginKill()
    }, Math.max(1, options.timeoutMs))
  })
}
