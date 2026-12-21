// Drives the real plugin through a mock V2 context: commands, event stream, prompts, context hook
// and the read-only tool. This is the end-to-end test of the state machine as wired, not just the
// pure modules.

import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import plugin from "../src/index.ts"

type Listener<T> = (value: T) => void

class EventStream<T> {
  private queue: T[] = []
  private waiting: Array<(value: T) => void> = []
  private closed = false
  private listeners: Array<Listener<T>> = []

  push(value: T): void {
    if (this.closed) return
    for (const listener of this.listeners) listener(value)
    const waiter = this.waiting.shift()
    if (waiter) waiter(value)
    else this.queue.push(value)
  }

  onPush(listener: Listener<T>): void {
    this.listeners.push(listener)
  }

  close(): void {
    this.closed = true
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        if (this.queue.length) return Promise.resolve({ value: this.queue.shift() as T, done: false })
        if (this.closed) return Promise.resolve({ value: undefined as unknown as T, done: true })
        return new Promise((resolve) => this.waiting.push((value) => resolve({ value, done: false })))
      },
      return: () => {
        this.closed = true
        return Promise.resolve({ value: undefined as unknown as T, done: true })
      },
    }
  }
}

type AnyEvent = { type?: string; data?: { sessionID?: string } }

interface MockOptions {
  permissionPending?: boolean
}

function makeMockContext(directory: string, options: MockOptions = {}) {
  const storage = new Map<string, unknown>()
  const prompts: any[] = []
  const synthetics: any[] = []
  const stream = new EventStream<AnyEvent>()
  const commands = new Map<string, any>()
  const tools = new Map<string, any>()
  let contextHook: ((event: any) => Promise<void> | void) | undefined
  let cleanup: (() => Promise<void> | void) | undefined

  const ctx: any = {
    options: {},
    location: { directory },
    storage: {
      async get(key: string) {
        return storage.get(key)
      },
      async set(key: string, value: unknown) {
        storage.set(key, value)
      },
      async remove(key: string) {
        storage.delete(key)
      },
    },
    permission: {
      async list() {
        return options.permissionPending ? [{ id: "perm-1", sessionID: "s1" }] : []
      },
    },
    session: {
      async get() {
        return { location: { directory } }
      },
      async prompt(input: any) {
        prompts.push(input)
        return { id: "msg" }
      },
      async synthetic(input: any) {
        synthetics.push(input)
        return { id: "syn" }
      },
      async hook(name: string, fn: any) {
        if (name === "context") contextHook = fn
      },
    },
    tool: {
      async transform(fn: any) {
        const editor = {
          namespace() {},
          add(def: any) {
            tools.set(def.name, def)
          },
        }
        await fn(editor)
      },
    },
    command: {
      async transform(fn: any) {
        const editor = {
          add(def: any) {
            commands.set(def.name, def)
          },
        }
        await fn(editor)
      },
    },
    event: {
      subscribe(input: { signal?: AbortSignal }) {
        input.signal?.addEventListener("abort", () => stream.close())
        return stream
      },
    },
  }

  const start = async () => {
    const result = await plugin.setup(ctx)
    if (typeof result === "function") cleanup = result
  }

  const emit = async (event: AnyEvent) => {
    stream.push(event)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }

  // Wait for the plugin to finish evaluating an idle event: it resolves when the prompt or notice
  // it produces has been recorded, or after a quiet period. Poll-free by watching counters.
  const settle = async () => {
    const deadline = Date.now() + 15_000
    let last = ""
    let stable = 0
    while (Date.now() < deadline) {
      const snapshot = JSON.stringify([prompts.length, synthetics.length, [...storage.values()].map((s: any) => [s.status, s.attempts])])
      if (snapshot === last) stable += 1
      else {
        stable = 0
        last = snapshot
      }
      if (stable >= 4) return
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
  }

  return { ctx, start, emit, settle, storage, prompts, synthetics, commands, tools, getContextHook: () => contextHook, cleanup: () => cleanup?.() }
}

const node = process.execPath

function workdir(): string {
  return mkdtempSync(join(tmpdir(), "until-test-"))
}

test("plugin registers the /until command and the read-only status tool", async () => {
  const dir = workdir()
  const mock = makeMockContext(dir)
  await mock.start()
  assert.ok(mock.commands.has("until"))
  assert.ok(mock.tools.has("status"))
  const status = await mock.tools.get("status").execute({}, { sessionID: "s1" })
  assert.match(status.content, /no loop is set/)
  await mock.cleanup()
  rmSync(dir, { recursive: true, force: true })
})

test("passing check ends the loop immediately without prompting the model", async () => {
  const dir = workdir()
  const mock = makeMockContext(dir)
  await mock.start()
  const run = mock.commands.get("until").execute({
    sessionID: "s1",
    delivery: "steer",
    prompt: { text: `"${node}" -e "process.exit(0)"` },
  })
  await run
  await mock.settle()
  assert.equal(mock.prompts.length, 0)
  assert.equal(mock.synthetics.length, 1)
  assert.match(mock.synthetics[0].text, /until: passed/)
  const state: any = mock.storage.get("until/session/s1")
  assert.equal(state.status, "passed")
  assert.equal(state.attempts, 1)
  await mock.cleanup()
  rmSync(dir, { recursive: true, force: true })
})

test("failing check prompts once, then passes on a later idle", async () => {
  const dir = workdir()
  writeFileSync(join(dir, "flag.txt"), "")
  const check = `"${node}" -e "process.exit(require('fs').existsSync('fixed.txt') ? 0 : 1)"`
  const mock = makeMockContext(dir)
  await mock.start()

  await mock.commands.get("until").execute({
    sessionID: "s1",
    delivery: "steer",
    prompt: { text: `--max 4 --stall 5 ${check}` },
  })
  await mock.settle()
  assert.equal(mock.prompts.length, 1)
  assert.match(mock.prompts[0].text, /^\[until 1\/4\] Work until this command exits 0:/)
  assert.equal(mock.prompts[0].delivery, "steer")
  const first: any = mock.storage.get("until/session/s1")
  assert.equal(first.status, "active")
  assert.equal(first.attempts, 1)

  // A stray idle while the triggered run is starting must not nudge twice.
  await mock.emit({ type: "session.execution.started", data: { sessionID: "s1" } })
  await mock.emit({ type: "session.idle", data: { sessionID: "s1" } })
  await mock.settle()
  assert.equal(mock.prompts.length, 2, "idle after execution start is a fresh turn")
  assert.match(mock.prompts[1].text, /^\[until check 2\/4\]/)

  // Agent fixed the code; next idle passes.
  writeFileSync(join(dir, "fixed.txt"), "ok")
  await mock.emit({ type: "session.execution.started", data: { sessionID: "s1" } })
  await mock.emit({ type: "session.idle", data: { sessionID: "s1" } })
  await mock.settle()
  const final: any = mock.storage.get("until/session/s1")
  assert.equal(final.status, "passed")
  assert.equal(final.attempts, 3)
  assert.match(mock.synthetics.at(-1).text, /until: passed/)
  assert.equal(mock.prompts.length, 2)
  await mock.cleanup()
  rmSync(dir, { recursive: true, force: true })
})

test("context hook injects the loop block only while active", async () => {
  const dir = workdir()
  const mock = makeMockContext(dir)
  await mock.start()
  const hook = mock.getContextHook()
  assert.ok(hook)

  const idleEvent = { sessionID: "s1", system: [] as any[] }
  await hook(idleEvent)
  assert.equal(idleEvent.system.length, 0)

  await mock.commands.get("until").execute({
    sessionID: "s1",
    delivery: "steer",
    prompt: { text: `--max 3 --stall 5 "${node}" -e "process.exit(1)"` },
  })
  await mock.settle()
  const activeEvent = { sessionID: "s1", system: [] as any[] }
  await hook(activeEvent)
  assert.equal(activeEvent.system.length, 1)
  assert.match(activeEvent.system[0].text, /<until-loop status="active" attempt="1" max="3"/)

  // Other sessions are untouched.
  const other = { sessionID: "s2", system: [] as any[] }
  await hook(other)
  assert.equal(other.system.length, 0)

  await mock.commands.get("until").execute({ sessionID: "s1", delivery: "steer", prompt: { text: "stop" } })
  await mock.settle()
  assert.equal((mock.storage.get("until/session/s1") as any).status, "stopped")
  await hook(activeEvent)
  assert.equal(activeEvent.system.length, 1)
  const after = { sessionID: "s1", system: [] as any[] }
  await hook(after)
  assert.equal(after.system.length, 0)
  await mock.cleanup()
  rmSync(dir, { recursive: true, force: true })
})

test("pending permissions pause continuation; stop cancels an active loop", async () => {
  const dir = workdir()
  const mock = makeMockContext(dir, { permissionPending: true })
  await mock.start()
  await mock.commands.get("until").execute({
    sessionID: "s1",
    delivery: "steer",
    prompt: { text: `--max 5 --stall 6 "${node}" -e "process.exit(1)"` },
  })
  await mock.settle()
  assert.equal(mock.prompts.length, 1)
  await mock.emit({ type: "session.execution.started", data: { sessionID: "s1" } })
  await mock.emit({ type: "session.idle", data: { sessionID: "s1" } })
  await mock.settle()
  assert.equal(mock.prompts.length, 1, "no nudge while a permission request is pending")
  assert.equal((mock.storage.get("until/session/s1") as any).attempts, 1)

  await mock.commands.get("until").execute({ sessionID: "s1", delivery: "steer", prompt: { text: "stop" } })
  await mock.settle()
  assert.equal((mock.storage.get("until/session/s1") as any).status, "stopped")
  assert.match(mock.synthetics.at(-1).text, /until: stopped/)
  await mock.cleanup()
  rmSync(dir, { recursive: true, force: true })
})

test("identical failures stall the loop", async () => {
  const dir = workdir()
  const mock = makeMockContext(dir)
  await mock.start()
  await mock.commands.get("until").execute({
    sessionID: "s1",
    delivery: "steer",
    prompt: { text: `--max 10 --stall 2 "${node}" -e "console.log('stuck'); process.exit(1)"` },
  })
  await mock.settle()
  assert.equal(mock.prompts.length, 1)
  await mock.emit({ type: "session.execution.started", data: { sessionID: "s1" } })
  await mock.emit({ type: "session.idle", data: { sessionID: "s1" } })
  await mock.settle()
  const state: any = mock.storage.get("until/session/s1")
  assert.equal(state.status, "stalled")
  assert.equal(state.attempts, 2)
  assert.match(mock.synthetics.at(-1).text, /until: stalled/)
  await mock.cleanup()
  rmSync(dir, { recursive: true, force: true })
})

test("max attempts exhaust the loop", async () => {
  const dir = workdir()
  const mock = makeMockContext(dir)
  await mock.start()
  await mock.commands.get("until").execute({
    sessionID: "s1",
    delivery: "steer",
    prompt: { text: `--max 2 --stall 9 "${node}" -e "console.log(Date.now()); process.exit(1)"` },
  })
  await mock.settle()
  await mock.emit({ type: "session.execution.started", data: { sessionID: "s1" } })
  await mock.emit({ type: "session.idle", data: { sessionID: "s1" } })
  await mock.settle()
  const state: any = mock.storage.get("until/session/s1")
  assert.equal(state.status, "exhausted")
  assert.match(mock.synthetics.at(-1).text, /until: exhausted/)
  await mock.cleanup()
  rmSync(dir, { recursive: true, force: true })
})

test("session.deleted cleans up loop state", async () => {
  const dir = workdir()
  const mock = makeMockContext(dir)
  await mock.start()
  await mock.commands.get("until").execute({
    sessionID: "s1",
    delivery: "steer",
    prompt: { text: `--max 5 --stall 6 "${node}" -e "process.exit(1)"` },
  })
  await mock.settle()
  await mock.emit({ type: "session.deleted", data: { sessionID: "s1" } })
  await mock.settle()
  assert.equal(mock.storage.has("until/session/s1"), false)
  await mock.cleanup()
  rmSync(dir, { recursive: true, force: true })
})
