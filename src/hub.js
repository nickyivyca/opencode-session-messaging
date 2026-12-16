// The message hub: a small standalone HTTP relay between OpenCode servers on several machines.
// It keeps the session list each plugin reports and a per-machine queue of undelivered messages.
// It runs nothing and reads no files beyond its config and token files. Node built-ins only.

import { createHash, randomBytes } from "node:crypto"
import { readFile } from "node:fs/promises"
import { createServer } from "node:http"
import { byteLength, createLog, DEFAULT_MAX_BYTES, expandHome, MACHINE_RE, oneLine, SESSION_RE } from "./common.js"

export const HUB_DEFAULTS = {
  host: "127.0.0.1",
  port: 4790,
  queueTtlHours: 24,
  maxQueue: 200,
  maxBytes: DEFAULT_MAX_BYTES,
  maxSessions: 500,
  // How long a send waits for the receiving plugin's receipt before it reports "queued".
  ackWaitMs: 10_000,
  // A machine counts as online while it has polled within this time.
  onlineMs: 45_000,
  // Longest long-poll the hub holds open.
  maxPollMs: 30_000,
  // A message handed to a poll is not handed out again for this long unless acknowledged.
  redeliverMs: 60_000,
  // Open connections the hub accepts at once, and how long a client may take to send its request.
  maxConnections: 256,
  requestTimeoutMs: 15_000,
}

// The plugin's send request times out after 30 s; a receipt wait must end well before that.
const MAX_ACK_WAIT_MS = 15_000
// One auth-failure log line per remote address per minute, with a count.
const AUTH_LOG_WINDOW_MS = 60_000

const MIN_TOKEN_LENGTH = 16

function hashToken(token) {
  return createHash("sha256").update(token, "utf8").digest("hex")
}

/**
 * Tokens file: `{ "<machine>": "<token>", ... }`, or the same under a `machines` key.
 * One token per machine. The file lives outside any repository.
 */
export function parseTokens(value) {
  const map = value && typeof value === "object" && !Array.isArray(value) && value.machines ? value.machines : value
  if (!map || typeof map !== "object" || Array.isArray(map)) throw new Error("tokens file must map machine names to tokens")
  const byHash = new Map()
  for (const [machine, token] of Object.entries(map)) {
    if (!MACHINE_RE.test(machine)) throw new Error(`tokens file: invalid machine name ${JSON.stringify(machine)}`)
    if (typeof token !== "string" || token.length < MIN_TOKEN_LENGTH) {
      throw new Error(`tokens file: the token for ${machine} must be a string of at least ${MIN_TOKEN_LENGTH} characters`)
    }
    const hash = hashToken(token)
    if (byHash.has(hash)) throw new Error("tokens file: two machines share a token")
    byHash.set(hash, machine)
  }
  return byHash
}

export async function loadHubConfig(path) {
  const raw = JSON.parse(await readFile(expandHome(path), "utf8"))
  const config = { ...HUB_DEFAULTS, ...raw }
  if (typeof config.tokensFile !== "string") throw new Error("hub config needs tokensFile")
  config.tokens = parseTokens(JSON.parse(await readFile(expandHome(config.tokensFile), "utf8")))
  return config
}

class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

/**
 * Creates the hub. `config.tokens` is the map from `parseTokens`. Returns `{ server, listen(), close() }`.
 */
export function createHub(config) {
  const settings = { ...HUB_DEFAULTS, ...config }
  settings.ackWaitMs = Math.min(Math.max(Number(settings.ackWaitMs) || 0, 0), MAX_ACK_WAIT_MS)
  const log = createLog(settings.log === false ? undefined : expandHome(settings.log))
  const now = settings.now ?? Date.now
  const machines = new Map()
  const receipts = new Map()
  const authFailures = new Map()

  const machineState = (name) => {
    let state = machines.get(name)
    if (!state) {
      state = { sessions: undefined, reportedAt: undefined, lastPoll: 0, polls: new Set(), queue: [] }
      machines.set(name, state)
    }
    return state
  }
  for (const name of settings.tokens.values()) machineState(name)

  const isOnline = (state) => state.polls.size > 0 || now() - state.lastPoll < settings.onlineMs

  const authenticate = (request) => {
    const header = request.headers.authorization ?? ""
    const match = /^Bearer\s+(\S+)$/.exec(header)
    const machine = match ? settings.tokens.get(hashToken(match[1])) : undefined
    if (!machine) throw new HttpError(401, "missing or unknown token")
    return machine
  }

  const readBody = async (request) => {
    // JSON escapes a control character as six bytes, so allow for that before the text-size check.
    const limit = settings.maxBytes * 6 + 64 * 1024
    const chunks = []
    let size = 0
    for await (const chunk of request) {
      size += chunk.length
      if (size > limit) throw new HttpError(413, "request too large")
      chunks.push(chunk)
    }
    if (size === 0) return {}
    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8"))
    } catch {
      throw new HttpError(400, "body is not JSON")
    }
  }

  const sweep = () => {
    const cutoff = now() - settings.queueTtlHours * 3_600_000
    for (const [name, state] of machines) {
      const kept = []
      for (const message of state.queue) {
        if (message.created >= cutoff) kept.push(message)
        else void log({ event: "expired", id: message.id, from: address(message.from), to: `${name}:${message.to.session}` })
      }
      state.queue = kept
    }
  }
  const sweepTimer = setInterval(sweep, 60_000)
  sweepTimer.unref?.()

  const wakePolls = (state) => {
    for (const wake of [...state.polls]) wake()
  }

  const takeDeliverable = (state) => {
    sweep()
    const at = now()
    const ready = state.queue.filter((message) => !message.handedOut || at - message.handedOut > settings.redeliverMs)
    for (const message of ready) message.handedOut = at
    return ready.map(({ handedOut, ...message }) => message)
  }

  const resolveTarget = (to) => {
    const machine = typeof to?.machine === "string" ? to.machine : ""
    const session = typeof to?.session === "string" ? to.session.trim() : ""
    if (![...settings.tokens.values()].includes(machine)) return { error: `unknown machine ${JSON.stringify(oneLine(machine, 64))}` }
    if (!session) return { error: "no target session" }
    const state = machineState(machine)
    if (SESSION_RE.test(session)) {
      // An online machine checks the ID itself on delivery and answers with a receipt: its last
      // report can miss a new session or a child session. Only an offline machine's list decides.
      if (!isOnline(state) && state.sessions && !state.sessions.some((item) => item.id === session)) {
        return { error: `unknown session ${session} on ${machine} (offline; not in its last session list)` }
      }
      return { machine, session }
    }
    if (!state.sessions) return { error: `${machine} has not reported its sessions yet, so a title cannot be resolved; use the session ID` }
    const matches = state.sessions.filter((item) => item.title === session)
    if (matches.length === 0) return { error: `no session titled ${JSON.stringify(oneLine(session))} on ${machine}` }
    if (matches.length > 1) return { error: `${matches.length} sessions on ${machine} have that title; use the session ID` }
    return { machine, session: matches[0].id }
  }

  const routes = {
    "GET /v1/whoami": async (machine) => ({ machine }),

    // Resolves a target to machine and session ID without sending, so the sender's permission
    // check can name the session ID.
    "POST /v1/resolve": async (_machine, request) => {
      const body = await readBody(request)
      const target = resolveTarget(body.to)
      return target.error ? { error: target.error } : { machine: target.machine, session: target.session }
    },

    "POST /v1/report": async (machine, request) => {
      const body = await readBody(request)
      if (!Array.isArray(body.sessions)) throw new HttpError(400, "sessions must be a list")
      const state = machineState(machine)
      state.sessions = body.sessions.slice(0, settings.maxSessions).flatMap((item) =>
        item && typeof item.id === "string" && SESSION_RE.test(item.id)
          ? [{
              id: item.id,
              title: oneLine(item.title ?? ""),
              directory: oneLine(item.directory ?? "", 400),
              status: item.status === "busy" ? "busy" : "idle",
              lastActivity: typeof item.lastActivity === "string" ? oneLine(item.lastActivity, 40) : undefined,
            }]
          : [],
      )
      state.reportedAt = new Date(now()).toISOString()
      return { sessions: state.sessions.length }
    },

    "GET /v1/sessions": async () => ({
      machines: [...machines].map(([name, state]) => ({
        machine: name,
        online: isOnline(state),
        reportedAt: state.reportedAt,
        sessions: state.sessions ?? [],
      })),
    }),

    "GET /v1/poll": async (machine, request, url) => {
      const state = machineState(machine)
      // One server per machine name: a second server with the same token would take the first
      // one's messages and replace its session list.
      if (state.polls.size > 0) {
        void log({ event: "poll_refused", machine, remote: request.socket.remoteAddress })
        throw new HttpError(409, `another server is already connected as ${machine}; each server needs its own machine name and token`)
      }
      state.lastPoll = now()
      const waitMs = Math.min(Math.max(Number(url.searchParams.get("wait") ?? 25) * 1000 || 0, 0), settings.maxPollMs)
      let messages = takeDeliverable(state)
      if (messages.length === 0 && waitMs > 0) {
        await new Promise((resolve) => {
          const done = () => {
            clearTimeout(timer)
            state.polls.delete(done)
            request.off("close", done)
            resolve()
          }
          const timer = setTimeout(done, waitMs)
          state.polls.add(done)
          request.on("close", done)
        })
        state.lastPoll = now()
        messages = takeDeliverable(state)
      }
      return { messages }
    },

    "POST /v1/ack": async (machine, request) => {
      const body = await readBody(request)
      const state = machineState(machine)
      const index = state.queue.findIndex((message) => message.id === body.id)
      if (index < 0) return { ok: false }
      const [message] = state.queue.splice(index, 1)
      const result = body.result === "delivered" ? "delivered" : "rejected"
      const reason = result === "rejected" ? oneLine(String(body.reason ?? "rejected by the receiving machine"), 300) : undefined
      void log({ event: "receipt", id: message.id, from: address(message.from), to: `${machine}:${message.to.session}`, result, ...(reason ? { reason } : {}) })
      receipts.get(message.id)?.({ result, ...(reason ? { reason } : {}) })
      return { ok: true }
    },

    "POST /v1/send": async (sender, request) => {
      const body = await readBody(request)
      const reject = (reason, extra = {}) => {
        void log({ event: "send", from: `${sender}:${oneLine(String(body.from?.session ?? ""), 100)}`, to: `${oneLine(String(body.to?.machine ?? ""), 64)}:${oneLine(String(body.to?.session ?? ""), 100)}`, bytes: typeof body.text === "string" ? byteLength(body.text) : 0, result: "rejected", reason })
        return { result: "rejected", reason, ...extra }
      }
      if (typeof body.text !== "string" || body.text.length === 0) return reject("empty text")
      const bytes = byteLength(body.text)
      if (bytes > settings.maxBytes) return reject(`text is ${bytes} bytes; the limit is ${settings.maxBytes}`)
      const fromSession = typeof body.from?.session === "string" ? body.from.session : ""
      if (!SESSION_RE.test(fromSession)) return reject("invalid sender session")
      if (body.to?.machine === sender) return reject("the target is on the sending machine; the plugin delivers that in-process")
      const target = resolveTarget(body.to)
      if (target.error) return reject(target.error)
      const state = machineState(target.machine)
      sweep()
      if (state.queue.length >= settings.maxQueue) return reject(`the queue for ${target.machine} is full (${settings.maxQueue} messages)`)

      const message = {
        id: `m_${randomBytes(12).toString("base64url")}`,
        created: now(),
        // The sender's machine is the one its token names, never a value from the request body.
        from: {
          machine: sender,
          session: fromSession,
          title: oneLine(String(body.from?.title ?? "")),
          directory: oneLine(String(body.from?.directory ?? ""), 400),
        },
        to: { machine: target.machine, session: target.session },
        text: body.text,
        expectReply: body.expectReply === true,
      }
      const online = isOnline(state)
      const receipt = online
        ? new Promise((resolve) => {
            const timer = setTimeout(() => {
              receipts.delete(message.id)
              resolve(undefined)
            }, settings.ackWaitMs)
            receipts.set(message.id, (value) => {
              clearTimeout(timer)
              receipts.delete(message.id)
              resolve(value)
            })
          })
        : Promise.resolve(undefined)
      state.queue.push(message)
      wakePolls(state)
      const settled = await receipt
      const result = settled ?? {
        result: "queued",
        reason: online
          ? `${target.machine} has not confirmed delivery yet; the hub keeps the message for ${settings.queueTtlHours} h`
          : `${target.machine} is offline; the hub delivers the message when it connects, within ${settings.queueTtlHours} h`,
      }
      void log({ event: "send", id: message.id, from: address(message.from), to: `${target.machine}:${target.session}`, bytes, result: result.result, ...(result.reason ? { reason: result.reason } : {}) })
      return { ...result, id: message.id, to: `${target.machine}:${target.session}` }
    },
  }

  const logAuthFailure = (remote) => {
    const at = now()
    const entry = authFailures.get(remote)
    if (entry && at - entry.since < AUTH_LOG_WINDOW_MS) {
      entry.count++
      return
    }
    if (entry && entry.count > 0) void log({ event: "auth_failed", remote, count: entry.count, sinceLast: true })
    authFailures.set(remote, { since: at, count: 0 })
    if (authFailures.size > 1000) authFailures.delete(authFailures.keys().next().value)
    void log({ event: "auth_failed", remote })
  }

  const handle = async (request, response) => {
    const reply = (status, body) => {
      if (response.headersSent || response.destroyed) return
      response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" })
      response.end(JSON.stringify(body))
    }
    try {
      const raw = typeof request.url === "string" ? request.url : "/"
      const query = raw.indexOf("?")
      const pathname = query < 0 ? raw : raw.slice(0, query)
      const url = { pathname, searchParams: new URLSearchParams(query < 0 ? "" : raw.slice(query + 1)) }
      const route = routes[`${request.method} ${pathname}`]
      let machine
      try {
        machine = authenticate(request)
      } catch (error) {
        logAuthFailure(String(request.socket.remoteAddress ?? "unknown"))
        throw error
      }
      if (!route) throw new HttpError(404, "not found")
      reply(200, await route(machine, request, url))
    } catch (error) {
      reply(error instanceof HttpError ? error.status : 500, { error: error instanceof HttpError ? error.message : "internal error" })
    }
  }

  const server = createServer((request, response) => {
    handle(request, response).catch(() => {
      if (!response.headersSent && !response.destroyed) {
        response.writeHead(500, { "content-type": "application/json" })
        response.end('{"error":"internal error"}')
      }
    })
  })
  server.maxConnections = settings.maxConnections
  server.requestTimeout = settings.requestTimeoutMs
  server.headersTimeout = Math.min(settings.requestTimeoutMs, 10_000)

  return {
    server,
    machines,
    listen() {
      return new Promise((resolve, reject) => {
        server.once("error", reject)
        server.listen(settings.port, settings.host, () => {
          server.off("error", reject)
          void log({ event: "listening", host: settings.host, port: server.address().port })
          resolve(server.address())
        })
      })
    },
    close() {
      clearInterval(sweepTimer)
      for (const state of machines.values()) wakePolls(state)
      return new Promise((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections?.()
      })
    },
  }
}

function address(from) {
  return `${from.machine}:${from.session}`
}
