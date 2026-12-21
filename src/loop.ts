// The loop state machine. Pure: every transition takes a state plus an outcome and returns a new
// state and the decision the plugin should act on. No I/O lives here, so every exit path is testable.

import { randomUUID } from "node:crypto"

export type LoopStatus = "active" | "passed" | "stopped" | "exhausted" | "stalled"

export interface CheckOutcome {
  exitCode: number | null
  timedOut: boolean
  aborted: boolean
  output: string
  durationMs: number
  hash: string
}

export interface LastCheck {
  exitCode: number | null
  timedOut: boolean
  output: string
  durationMs: number
  at: number
  hash: string
}

export interface LoopState {
  version: 1
  runId: string
  status: LoopStatus
  check: string
  directory: string
  maxAttempts: number
  timeoutMs: number
  stallLimit: number
  /** Checks run so far, including the one that started the loop. */
  attempts: number
  /** Consecutive identical failed checks ending at the last one. */
  sameCount: number
  startedAt: number
  updatedAt: number
  finishedAt?: number
  last?: LastCheck
}

export type Decision =
  | { kind: "ignore" }
  | { kind: "passed" }
  | { kind: "continue"; repetitive: boolean }
  | { kind: "exhausted" }
  | { kind: "stalled" }

export interface CreateLoopInput {
  check: string
  directory: string
  maxAttempts: number
  timeoutMs: number
  stallLimit: number
  now?: number
  runId?: string
}

export function createLoop(input: CreateLoopInput): LoopState {
  const now = input.now ?? Date.now()
  return {
    version: 1,
    runId: input.runId ?? randomUUID(),
    status: "active",
    check: input.check,
    directory: input.directory,
    maxAttempts: input.maxAttempts,
    timeoutMs: input.timeoutMs,
    stallLimit: input.stallLimit,
    attempts: 0,
    sameCount: 0,
    startedAt: now,
    updatedAt: now,
  }
}

export function isTerminal(status: LoopStatus): boolean {
  return status !== "active"
}

export function recordResult(
  state: LoopState,
  outcome: CheckOutcome,
  now: number = Date.now(),
): { state: LoopState; decision: Decision } {
  if (state.status !== "active") return { state, decision: { kind: "ignore" } }
  // A cancelled check (stop, new run, plugin unload) says nothing about the code.
  if (outcome.aborted) return { state, decision: { kind: "ignore" } }

  const passed = !outcome.timedOut && outcome.exitCode === 0
  const attempts = state.attempts + 1
  const identical = state.last !== undefined && state.last.hash === outcome.hash
  const sameCount = identical ? state.sameCount + 1 : 1
  const last: LastCheck = {
    exitCode: outcome.exitCode,
    timedOut: outcome.timedOut,
    output: outcome.output,
    durationMs: outcome.durationMs,
    at: now,
    hash: outcome.hash,
  }
  const base = { ...state, attempts, sameCount, last, updatedAt: now }

  if (passed) {
    return {
      state: { ...base, status: "passed", finishedAt: now },
      decision: { kind: "passed" },
    }
  }
  if (attempts >= state.maxAttempts) {
    return {
      state: { ...base, status: "exhausted", finishedAt: now },
      decision: { kind: "exhausted" },
    }
  }
  if (sameCount >= state.stallLimit) {
    return {
      state: { ...base, status: "stalled", finishedAt: now },
      decision: { kind: "stalled" },
    }
  }
  return {
    state: base,
    decision: { kind: "continue", repetitive: sameCount >= 2 },
  }
}

export function stopLoop(state: LoopState, now: number = Date.now()): LoopState {
  if (state.status !== "active") return state
  return { ...state, status: "stopped", updatedAt: now, finishedAt: now }
}

const STATUSES: readonly LoopStatus[] = ["active", "passed", "stopped", "exhausted", "stalled"]

export function isLoopState(value: unknown): value is LoopState {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (record.version !== 1) return false
  if (typeof record.runId !== "string" || !record.runId) return false
  if (typeof record.status !== "string" || !STATUSES.includes(record.status as LoopStatus)) return false
  if (typeof record.check !== "string" || !record.check) return false
  if (typeof record.directory !== "string") return false
  for (const key of ["maxAttempts", "timeoutMs", "stallLimit", "attempts", "sameCount", "startedAt", "updatedAt"]) {
    if (typeof record[key] !== "number" || !Number.isFinite(record[key] as number)) return false
  }
  if (record.last !== undefined) {
    const last = record.last as Record<string, unknown> | null
    if (typeof last !== "object" || last === null) return false
    if (typeof last.hash !== "string" || typeof last.output !== "string") return false
    if (typeof last.at !== "number" || typeof last.durationMs !== "number") return false
    if (typeof last.timedOut !== "boolean") return false
    if (last.exitCode !== null && typeof last.exitCode !== "number") return false
  }
  return true
}
