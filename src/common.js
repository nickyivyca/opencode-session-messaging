// Shared by the plugin and the hub. Node built-ins only.

import { appendFile, mkdir } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

export const DEFAULT_MAX_BYTES = 32 * 1024
export const MACHINE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
export const SESSION_RE = /^ses[A-Za-z0-9_]{1,96}$/
export const MESSAGE_ID_RE = /^m_[A-Za-z0-9_-]{8,64}$/

export function expandHome(path) {
  if (typeof path !== "string") return path
  if (path === "~") return homedir()
  return path.startsWith("~/") || path.startsWith("~\\") ? join(homedir(), path.slice(2)) : path
}

/** `$XDG_STATE_HOME/opencode/session-messaging/<name>`, else `~/.local/state/...`. */
export function defaultStatePath(name) {
  const state = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state")
  return join(state, "opencode", "session-messaging", name)
}

/** An append-only JSONL log. Failures to write are ignored: logging never breaks a send. */
export function createLog(path) {
  let queue = Promise.resolve()
  return (record) => {
    if (!path) return queue
    const line = JSON.stringify({ ts: new Date().toISOString(), ...record }) + "\n"
    queue = queue
      .then(async () => {
        await mkdir(dirname(path), { recursive: true })
        await appendFile(path, line, { mode: 0o600 })
      })
      .catch(() => undefined)
    return queue
  }
}

export function byteLength(text) {
  return Buffer.byteLength(text, "utf8")
}

/** One line of printable text: control characters become spaces, then the length is capped. */
export function oneLine(value, max = 200) {
  if (typeof value !== "string") return ""
  // Control characters, line and paragraph separators, and the invisible format characters
  // (zero-width and bidi controls) that could make a field read differently from what it holds.
  const flat = value
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, "")
    .trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}
