#!/usr/bin/env node
// Runs the message hub. Usage: node bin/hub.js <config.json>
// Config: { "host": "127.0.0.1", "port": 4790, "tokensFile": "<path>", "queueTtlHours": 24, "maxQueue": 200, "maxBytes": 32768, "log": "<path>" }

import { defaultStatePath } from "../src/common.js"
import { createHub, loadHubConfig } from "../src/hub.js"

const path = process.argv[2]
if (!path) {
  console.error("usage: node bin/hub.js <config.json>")
  process.exit(2)
}

// A bug in one request must not stop the hub and drop its queues.
process.on("unhandledRejection", (error) => console.error(`hub: unhandled error: ${error?.message ?? error}`))

try {
  const config = await loadHubConfig(path)
  const hub = createHub({ log: defaultStatePath("hub.jsonl"), ...config })
  const address = await hub.listen()
  console.log(`session-messaging hub on ${address.address}:${address.port}, ${config.tokens.size} machines`)
  const stop = () => void hub.close().then(() => process.exit(0))
  process.on("SIGINT", stop)
  process.on("SIGTERM", stop)
} catch (error) {
  console.error(`hub: ${error?.message ?? error}`)
  process.exit(1)
}
