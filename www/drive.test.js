import { expect, test } from "bun:test"
import { drive } from "./drive.js"

test("exists true on 200 and cancels body", async () => {
  let cancelled = false
  const origFetch = globalThis.fetch
  const origSign = drive.sign
  drive.sign = async () => "https://example.test/o/abc"
  globalThis.fetch = async (url, opts) => {
    expect(url).toBe("https://example.test/o/abc")
    expect(opts.method).toBe("GET")
    return { ok: true, status: 200, body: { cancel: async () => { cancelled = true } } }
  }
  try {
    expect(await drive.exists("/o/abc")).toBe(true)
    expect(cancelled).toBe(true)
  } finally {
    globalThis.fetch = origFetch
    drive.sign = origSign
  }
})

test("exists false on 404", async () => {
  let cancelled = false
  const origFetch = globalThis.fetch
  const origSign = drive.sign
  drive.sign = async () => "https://example.test/o/missing"
  globalThis.fetch = async () => ({
    ok: false, status: 404, body: { cancel: async () => { cancelled = true } },
  })
  try {
    expect(await drive.exists("/o/missing")).toBe(false)
    expect(cancelled).toBe(true)
  } finally {
    globalThis.fetch = origFetch
    drive.sign = origSign
  }
})
