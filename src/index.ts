// opencode-until — a verifiable completion loop for OpenCode V2.
//
// One session, one active loop, stored under `until/session/<sessionID>`. The model never decides
// when the loop is done: the plugin runs the user's check command itself after every idle turn and
// either passes the loop, continues it, or ends it on attempts/stall. Commands register the loop
// and answer status; the context hook keeps the goal in front of the model across compaction.

import { Plugin } from "@opencode/plugin"
import { runCheck } from "./check.ts"
import { createLoop, isLoopState, recordResult, stopLoop, type LoopState } from "./loop.ts"
import { parseUntilArgs, type StartSpec } from "./parse.ts"
import {
  renderContext,
  renderContinuePrompt,
  renderHelp,
  renderNotice,
  renderStartPrompt,
  renderStatus,
} from "./render.ts"

const KEY_PREFIX = "until/session/"

const keyFor = (sessionID: string): string => KEY_PREFIX + String(sessionID).replace(/[^a-zA-Z0-9_-]/g, "")

// Tool executors do not always pass the session id in the same field; probe the shapes that exist.
function sessionOf(context: any): string {
  const candidates = [
    context?.sessionID,
    context?.session?.id,
    context?.session?.sessionID,
    context?.context?.sessionID,
    context?.ctx?.sessionID,
    context?.input?.sessionID,
  ]
  for (const value of candidates) if (typeof value === "string" && value) return value
  return ""
}

function intOption(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, Math.round(parsed)))
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export default Plugin.define({
  id: "until",
  async setup(ctx) {
    const config = {
      maxAttempts: intOption(ctx.options.maxAttempts, 10, 1, 50),
      timeoutMs: intOption(ctx.options.timeoutSeconds, 180, 1, 3600) * 1000,
      stallLimit: intOption(ctx.options.stallLimit, 3, 2, 20),
      tailChars: intOption(ctx.options.tailChars, 4000, 400, 16000),
    }

    const cache = new Map<string, LoopState>()
    const locks = new Map<string, Promise<unknown>>()
    const running = new Map<string, AbortController>()
    const checking = new Set<string>()
    // Set between sending a continuation prompt and the execution it triggers starting. While set,
    // stray idle events belong to the turn we already answered.
    const awaited = new Set<string>()

    const withLock = <T>(sessionID: string, fn: () => Promise<T>): Promise<T> => {
      const previous = locks.get(sessionID) ?? Promise.resolve()
      const run = previous.then(fn, fn)
      locks.set(
        sessionID,
        run.then(
          () => undefined,
          () => undefined,
        ),
      )
      return run
    }

    const readState = async (sessionID: string): Promise<LoopState | undefined> => {
      const cached = cache.get(sessionID)
      if (cached) return cached
      try {
        const stored = await ctx.storage.get(keyFor(sessionID))
        if (isLoopState(stored)) {
          cache.set(sessionID, stored)
          return stored
        }
      } catch (error) {
        console.error("[until] storage read failed", error)
      }
      return undefined
    }

    // Storage is the durable copy; the cache is the live one. A failed write is logged, not fatal.
    type StoredValue = Parameters<typeof ctx.storage.set>[1]
    const writeState = async (sessionID: string, state: LoopState): Promise<void> => {
      cache.set(sessionID, state)
      try {
        await ctx.storage.set(keyFor(sessionID), state as unknown as StoredValue)
      } catch (error) {
        console.error("[until] storage write failed", error)
      }
    }

    const forgetState = async (sessionID: string): Promise<void> => {
      cache.delete(sessionID)
      try {
        await ctx.storage.remove(keyFor(sessionID))
      } catch (error) {
        console.error("[until] storage remove failed", error)
      }
    }

    const notice = async (sessionID: string, text: string): Promise<void> => {
      try {
        await ctx.session.synthetic({ sessionID, text, description: "until", resume: false })
      } catch (error) {
        console.error("[until] failed to post notice", error)
      }
    }

    const resolveDirectory = async (sessionID: string): Promise<string> => {
      try {
        const info = await ctx.session.get({ sessionID })
        const directory = info?.location?.directory
        if (typeof directory === "string" && directory) return directory
      } catch (error) {
        console.error("[until] session lookup failed; using plugin directory", error)
      }
      return ctx.location.directory
    }

    // One check per session at a time. A new run or a stop aborts the previous one.
    const runTracked = async (state: LoopState, sessionID: string) => {
      const previous = running.get(sessionID)
      if (previous && !previous.signal.aborted) previous.abort()
      const controller = new AbortController()
      running.set(sessionID, controller)
      try {
        return await runCheck({
          command: state.check,
          cwd: state.directory,
          timeoutMs: state.timeoutMs,
          signal: controller.signal,
        })
      } finally {
        if (running.get(sessionID) === controller) running.delete(sessionID)
      }
    }

    const activeState = async (sessionID: string): Promise<LoopState | undefined> => {
      const state = await readState(sessionID)
      return state && state.status === "active" ? state : undefined
    }

    const cancelRunning = (sessionID: string): void => {
      awaited.delete(sessionID)
      const controller = running.get(sessionID)
      if (controller && !controller.signal.aborted) controller.abort()
    }

    const startLoop = async (
      sessionID: string,
      draft: Omit<Parameters<typeof ctx.session.prompt>[0], "sessionID" | "text" | "delivery">,
      delivery: "steer" | "queue",
      spec: StartSpec,
    ): Promise<void> => {
      cancelRunning(sessionID)
      const directory = await resolveDirectory(sessionID)
      const created = createLoop({
        check: spec.command,
        directory,
        maxAttempts: spec.maxAttempts ?? config.maxAttempts,
        timeoutMs: spec.timeoutMs ?? config.timeoutMs,
        stallLimit: spec.stallLimit ?? config.stallLimit,
      })
      await withLock(sessionID, () => writeState(sessionID, created))

      // Verify before the model spends a turn: a check that already passes ends here.
      const outcome = await runTracked(created, sessionID)
      const applied = await withLock(sessionID, async () => {
        const current = await activeState(sessionID)
        if (!current || current.runId !== created.runId) return undefined
        const result = recordResult(current, outcome, Date.now())
        if (result.decision.kind === "ignore") return undefined
        await writeState(sessionID, result.state)
        return result
      })
      if (!applied) return

      const { state, decision } = applied
      if (decision.kind !== "continue") {
        await notice(sessionID, renderNotice(state))
        return
      }

      awaited.add(sessionID)
      try {
        await ctx.session.prompt({
          ...draft,
          sessionID,
          delivery,
          text: renderStartPrompt(state, config.tailChars),
        })
      } catch (error) {
        awaited.delete(sessionID)
        console.error("[until] failed to send start prompt", error)
        await notice(
          sessionID,
          `until: loop is active (\`${state.check}\`) but the first prompt could not be sent — ${errorMessage(error)}. Send any message to resume it, or run /until stop.`,
        )
      }
    }

    const stopActive = async (sessionID: string): Promise<boolean> => {
      cancelRunning(sessionID)
      return withLock(sessionID, async () => {
        const current = await readState(sessionID)
        if (!current) return false
        const stopped = stopLoop(current, Date.now())
        if (stopped !== current) await writeState(sessionID, stopped)
        return stopped.status === "stopped"
      })
    }

    const evaluate = async (sessionID: string): Promise<void> => {
      if (checking.has(sessionID)) return
      const before = await readState(sessionID)
      if (!before || before.status !== "active") return
      if (awaited.has(sessionID)) return

      // A pending permission dialog idles the session; nudging now would orphan the request.
      try {
        const pending = await ctx.permission.list({ sessionID })
        if (Array.isArray(pending) && pending.length > 0) return
      } catch (error) {
        console.error("[until] permission check failed; not nudging", error)
        return
      }

      const current = await readState(sessionID)
      if (!current || current.status !== "active" || awaited.has(sessionID)) return

      checking.add(sessionID)
      try {
        const outcome = await runTracked(current, sessionID)
        const applied = await withLock(sessionID, async () => {
          const fresh = await activeState(sessionID)
          if (!fresh || fresh.runId !== current.runId) return undefined
          const result = recordResult(fresh, outcome, Date.now())
          if (result.decision.kind === "ignore") return undefined
          await writeState(sessionID, result.state)
          return result
        })
        if (!applied) return

        const { state, decision } = applied
        if (decision.kind === "continue") {
          awaited.add(sessionID)
          try {
            await ctx.session.prompt({
              sessionID,
              text: renderContinuePrompt(state, { repetitive: decision.repetitive }, config.tailChars),
              delivery: "queue",
            })
          } catch (error) {
            awaited.delete(sessionID)
            console.error("[until] failed to send continuation prompt", error)
            await notice(
              sessionID,
              `until: loop is active at check ${state.attempts}/${state.maxAttempts} but the continuation prompt could not be sent — ${errorMessage(error)}. Send any message to resume it, or run /until stop.`,
            )
          }
          return
        }
        await notice(sessionID, renderNotice(state))
      } finally {
        checking.delete(sessionID)
      }
    }

    // Context hook: the goal survives compaction and every new step, not just the first prompt.
    await ctx.session.hook("context", async (event) => {
      const sessionID = typeof event?.sessionID === "string" ? event.sessionID : ""
      if (!sessionID) return
      const state = await readState(sessionID)
      if (!state || state.status !== "active") return
      event.system.push({ type: "text", text: renderContext(state) })
    })

    // Read-only model tool so the agent can see where the loop stands without a command turn.
    await ctx.tool.transform((editor) => {
      editor.namespace({ name: "until", description: "Inspect the active /until verifiable completion loop." })
      editor.add({
        name: "status",
        description:
          "Show the /until loop for this session: check command, checks used and left, last exit code. Read-only.",
        input: { type: "object", properties: {}, additionalProperties: false },
        execute: async (_input: unknown, context: any) => {
          const sessionID = sessionOf(context)
          if (!sessionID) return { content: "until: the tool runner did not pass a session id" }
          const state = await readState(sessionID)
          return { content: renderStatus(state) }
        },
      })
    })

    await ctx.command.transform((editor) => {
      editor.add({
        name: "until",
        description:
          "Keep working until a shell command exits 0: /until <command> [--max N] [--timeout S] [--stall N]; /until status; /until stop",
        execute: async ({ sessionID, prompt, delivery }) => {
          try {
            const parsed = parseUntilArgs(String(prompt.text ?? ""))
            switch (parsed.kind) {
              case "help":
                await notice(sessionID, renderHelp())
                return
              case "error":
                await notice(sessionID, `until: ${parsed.message}`)
                return
              case "status":
                await notice(sessionID, renderStatus(await readState(sessionID)))
                return
              case "stop": {
                const had = await readState(sessionID)
                const stopped = await stopActive(sessionID)
                if (stopped) {
                  const state = await readState(sessionID)
                  await notice(sessionID, renderNotice(state ?? { ...(had as LoopState), status: "stopped" }))
                } else {
                  await notice(sessionID, "until: no loop is set for this session.")
                }
                return
              }
              case "start":
                await startLoop(sessionID, prompt, delivery, parsed.spec)
                return
            }
          } catch (error) {
            console.error("[until] command failed", error)
            await notice(sessionID, `until: command failed — ${errorMessage(error)}`)
          }
        },
      })
    })

    const stream = new AbortController()
    void (async () => {
      try {
        const events = ctx.event.subscribe({
          types: ["session.idle", "session.execution.started", "session.deleted"],
          signal: stream.signal,
        })
        for await (const event of events) {
          const raw = event as unknown as { type?: string; data?: { sessionID?: string } }
          const sessionID = typeof raw.data?.sessionID === "string" ? raw.data.sessionID : ""
          if (!sessionID) continue
          if (raw.type === "session.execution.started") {
            awaited.delete(sessionID)
            continue
          }
          if (raw.type === "session.deleted") {
            cancelRunning(sessionID)
            checking.delete(sessionID)
            await withLock(sessionID, () => forgetState(sessionID))
            continue
          }
          if (raw.type === "session.idle") {
            await evaluate(sessionID)
          }
        }
      } catch (error) {
        if (!stream.signal.aborted) console.error("[until] event stream ended", error)
      }
    })()

    return async () => {
      stream.abort()
      for (const controller of running.values()) controller.abort()
      running.clear()
      awaited.clear()
      checking.clear()
    }
  },
})
