// A fake OpenCode 2.x server for the plugin, and a hub on a free local port.

import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createHub, parseTokens } from "../src/hub.js"
import { createPlugin } from "../src/plugin.js"

export const TOKENS = { main: "main-token-0123456789abcdef", edge: "edge-token-0123456789abcdef" }

export async function tempDir() {
  return mkdtemp(join(tmpdir(), "session-messaging-"))
}

export async function startHub(extra = {}) {
  const dir = await tempDir()
  const hub = createHub({ host: "127.0.0.1", port: 0, tokens: parseTokens(TOKENS), log: join(dir, "hub.jsonl"), ...extra })
  const address = await hub.listen()
  return { hub, url: `http://127.0.0.1:${address.port}`, dir }
}

export function session(id, title, extra = {}) {
  return { id, title, location: { directory: "/home/dev/project" }, time: { created: 1, updated: 2 }, ...extra }
}

/**
 * One OpenCode server: sessions, the synthetic messages it received, and the permission asks.
 * `deny` makes permission.assert fail, as a rejected ask does.
 */
export async function fakeServer({ options, sessions = [], deny = false }) {
  const dir = await tempDir()
  const state = { sessions: new Map(sessions.map((item) => [item.id, item])), inbox: [], asserts: [], created: [], tools: new Map(), deny }
  const context = {
    options: { log: join(dir, "messages.jsonl"), ...options },
    tool: { transform: async (fn) => fn({ add: (tool) => state.tools.set(tool.name, tool) }) },
    permission: {
      assert: async (request) => {
        state.asserts.push(request)
        if (state.deny) throw new Error("permission rejected")
      },
    },
    session: {
      list: async () => ({ data: [...state.sessions.values()], cursor: {} }),
      get: async ({ sessionID }) => {
        const info = state.sessions.get(sessionID)
        if (!info) throw new Error(`Session not found: ${sessionID}`)
        return { data: info }
      },
      create: async (input) => {
        state.created.push(input)
        if (state.createError) throw new Error(state.createError)
        const id = `ses_peer${state.created.length}`
        const info = { id, title: input.title ?? "", location: input.location ?? { directory: "/" }, time: { created: 3, updated: 3 } }
        state.sessions.set(id, info)
        return { data: info }
      },
      synthetic: async (input) => {
        if (!state.sessions.has(input.sessionID)) throw new Error("Session not found")
        state.inbox.push(input)
        return { data: { id: `msg_${state.inbox.length}`, type: "synthetic" } }
      },
    },
  }
  const holder = {}
  const plugin = createPlugin(holder)
  const cleanup = await plugin.setup(context)
  const call = (name, input, sessionID) =>
    state.tools.get(name).execute(input, { sessionID, agent: "build", messageID: "msg_caller", id: `call_${Math.random()}` })
  return { state, context, call, cleanup, logPath: context.options.log, dir }
}

export async function until(check, timeoutMs = 5000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const value = await check()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error("timed out waiting")
}

export async function writeToken(dir, token) {
  const path = join(dir, "token")
  await writeFile(path, `${token}\n`)
  return path
}
