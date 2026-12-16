import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { connect } from "node:net"
import { join } from "node:path"
import { test } from "node:test"
import { parseTokens } from "../src/hub.js"
import { startHub, TOKENS } from "./helpers.js"

const api = (url, token) => async (method, path, body) => {
  const response = await fetch(`${url}${path}`, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  return { status: response.status, body: await response.json() }
}

test("tokens: one per machine, long enough, names checked", () => {
  assert.throws(() => parseTokens({ main: "short" }))
  assert.throws(() => parseTokens({ "bad name": "x".repeat(20) }))
  assert.throws(() => parseTokens({ a: "x".repeat(20), b: "x".repeat(20) }))
  assert.equal(parseTokens({ machines: { a: "x".repeat(20) } }).size, 1)
})

test("every request needs a known token, and the log never holds one", async () => {
  const { hub, url, dir } = await startHub()
  try {
    assert.equal((await api(url)("GET", "/v1/sessions")).status, 401)
    assert.equal((await api(url, "wrong-token-0123456789")("GET", "/v1/sessions")).status, 401)
    assert.equal((await api(url, TOKENS.main)("GET", "/v1/whoami")).body.machine, "main")
    await new Promise((resolve) => setTimeout(resolve, 50))
    const log = await readFile(join(dir, "hub.jsonl"), "utf8")
    assert.ok(log.includes("auth_failed"))
    for (const token of [...Object.values(TOKENS), "wrong-token-0123456789"]) assert.ok(!log.includes(token))
  } finally {
    await hub.close()
  }
})

test("a forged sender machine in the body is ignored; the token names the sender", async () => {
  const { hub, url } = await startHub()
  try {
    const edge = api(url, TOKENS.edge)
    await edge("POST", "/v1/report", { sessions: [] })
    const sent = await api(url, TOKENS.main)("POST", "/v1/send", {
      to: { machine: "edge", session: "ses_target" },
      from: { machine: "edge", session: "ses_sender", title: "t" },
      text: "hi",
    })
    assert.equal(sent.body.result, "rejected")
    assert.match(sent.body.reason, /unknown session/)

    await edge("POST", "/v1/report", { sessions: [{ id: "ses_target", title: "Lab" }] })
    const queued = await api(url, TOKENS.main)("POST", "/v1/send", {
      to: { machine: "edge", session: "ses_target" },
      from: { machine: "edge", session: "ses_sender", title: "t" },
      text: "hi",
    })
    assert.equal(queued.body.result, "queued")
    const polled = await edge("GET", "/v1/poll?wait=0")
    assert.equal(polled.body.messages.length, 1)
    assert.equal(polled.body.messages[0].from.machine, "main")
  } finally {
    await hub.close()
  }
})

test("rejects an unknown machine, the sender's own machine, an oversize text, a bad title and a full queue", async () => {
  const { hub, url } = await startHub({ maxBytes: 100, maxQueue: 1 })
  try {
    const main = api(url, TOKENS.main)
    await api(url, TOKENS.edge)("POST", "/v1/report", { sessions: [{ id: "ses_a", title: "Same" }, { id: "ses_b", title: "Same" }, { id: "ses_c", title: "Only" }] })
    const send = (to, text = "hi") => main("POST", "/v1/send", { to, from: { session: "ses_me" }, text }).then((r) => r.body)
    assert.match((await send({ machine: "ghost", session: "ses_a" })).reason, /unknown machine/)
    assert.match((await send({ machine: "main", session: "ses_a" })).reason, /sending machine/)
    assert.match((await send({ machine: "edge", session: "ses_a" }, "x".repeat(101))).reason, /limit is 100/)
    assert.match((await send({ machine: "edge", session: "Same" })).reason, /2 sessions/)
    assert.match((await send({ machine: "edge", session: "Nope" })).reason, /no session titled/)
    const byTitle = await send({ machine: "edge", session: "Only" })
    assert.equal(byTitle.result, "queued")
    assert.equal(byTitle.to, "edge:ses_c")
    assert.match((await send({ machine: "edge", session: "ses_a" })).reason, /queue for edge is full/)
  } finally {
    await hub.close()
  }
})

test("an online machine's receipt comes back in the send; an ack removes the message", async () => {
  const { hub, url } = await startHub()
  try {
    const edge = api(url, TOKENS.edge)
    await edge("POST", "/v1/report", { sessions: [{ id: "ses_t", title: "T" }] })
    const poll = edge("GET", "/v1/poll?wait=5")
    await new Promise((resolve) => setTimeout(resolve, 50))
    const send = api(url, TOKENS.main)("POST", "/v1/send", { to: { machine: "edge", session: "ses_t" }, from: { session: "ses_me" }, text: "hi" })
    const { body } = await poll
    assert.equal(body.messages.length, 1)
    await edge("POST", "/v1/ack", { id: body.messages[0].id, result: "delivered" })
    assert.equal((await send).body.result, "delivered")
    assert.equal(hub.machines.get("edge").queue.length, 0)

    const poll2 = edge("GET", "/v1/poll?wait=5")
    await new Promise((resolve) => setTimeout(resolve, 50))
    const send2 = api(url, TOKENS.main)("POST", "/v1/send", { to: { machine: "edge", session: "ses_t" }, from: { session: "ses_me" }, text: "hi" })
    const id = (await poll2).body.messages[0].id
    await edge("POST", "/v1/ack", { id, result: "rejected", reason: "session archived" })
    assert.deepEqual({ result: (await send2).body.result, reason: (await send2).body.reason }, { result: "rejected", reason: "session archived" })
  } finally {
    await hub.close()
  }
})

test("queued messages expire after the time limit", async () => {
  let clock = 1_000_000
  const { hub, url } = await startHub({ now: () => clock, queueTtlHours: 1 })
  try {
    await api(url, TOKENS.main)("POST", "/v1/send", { to: { machine: "edge", session: "ses_t" }, from: { session: "ses_me" }, text: "hi" })
    assert.equal(hub.machines.get("edge").queue.length, 1)
    clock += 2 * 3_600_000
    const { body } = await api(url, TOKENS.edge)("GET", "/v1/poll?wait=0")
    assert.equal(body.messages.length, 0)
    assert.equal(hub.machines.get("edge").queue.length, 0)
  } finally {
    await hub.close()
  }
})

test("a bad token on send gets 401 and queues nothing", async () => {
  const { hub, url } = await startHub()
  try {
    const sent = await api(url, "wrong-token-0123456789")("POST", "/v1/send", { to: { machine: "edge", session: "ses_t" }, from: { session: "ses_me" }, text: "hi" })
    assert.equal(sent.status, 401)
    assert.equal(hub.machines.get("edge").queue.length, 0)
  } finally {
    await hub.close()
  }
})

test("a malformed request path does not stop the hub", async () => {
  const { hub, url } = await startHub()
  try {
    const { port } = new URL(url)
    for (const path of ["//", "//@", "//[", "//%"]) {
      await new Promise((resolve) => {
        const socket = connect(Number(port), "127.0.0.1", () => socket.end(`GET ${path} HTTP/1.1\r\nHost: x\r\n\r\n`))
        socket.on("data", () => socket.destroy())
        socket.on("close", resolve)
        socket.on("error", resolve)
      })
    }
    assert.equal((await api(url, TOKENS.main)("GET", "/v1/whoami")).body.machine, "main")
  } finally {
    await hub.close()
  }
})

test("failed logins are logged once per address per minute, without the path", async () => {
  const { hub, url, dir } = await startHub()
  try {
    for (let i = 0; i < 30; i++) await api(url)("GET", `/${"x".repeat(2000)}`)
    await new Promise((resolve) => setTimeout(resolve, 50))
    const lines = (await readFile(join(dir, "hub.jsonl"), "utf8")).split("\n").filter((line) => line.includes("auth_failed"))
    assert.equal(lines.length, 1)
    assert.ok(!lines[0].includes("xxxx"))
  } finally {
    await hub.close()
  }
})

test("a second server polling as the same machine is refused", async () => {
  const { hub, url } = await startHub()
  try {
    const edge = api(url, TOKENS.edge)
    const first = edge("GET", "/v1/poll?wait=2")
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal((await edge("GET", "/v1/poll?wait=0")).status, 409)
    assert.equal((await first).status, 200)
  } finally {
    await hub.close()
  }
})

test("a machine cannot acknowledge another machine's message; an offline machine's unknown ID is rejected", async () => {
  const { hub, url } = await startHub()
  try {
    await api(url, TOKENS.edge)("POST", "/v1/report", { sessions: [{ id: "ses_t", title: "T" }] })
    const sent = await api(url, TOKENS.main)("POST", "/v1/send", { to: { machine: "edge", session: "ses_t" }, from: { session: "ses_me" }, text: "hi" })
    assert.equal(sent.body.result, "queued")
    assert.equal((await api(url, TOKENS.main)("POST", "/v1/ack", { id: sent.body.id, result: "delivered" })).body.ok, false)
    assert.equal(hub.machines.get("edge").queue.length, 1)
    const unknown = await api(url, TOKENS.main)("POST", "/v1/send", { to: { machine: "edge", session: "ses_other" }, from: { session: "ses_me" }, text: "hi" })
    assert.match(unknown.body.reason, /unknown session ses_other on edge \(offline/)
    const resolved = await api(url, TOKENS.main)("POST", "/v1/resolve", { to: { machine: "edge", session: "T" } })
    assert.deepEqual(resolved.body, { machine: "edge", session: "ses_t" })
  } finally {
    await hub.close()
  }
})
