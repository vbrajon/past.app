// Google Drive as a zip source for the Takeout importer. Takeout can write the export into Drive; from there the
// browser reads the picked zips by Range straight from Google, seals and uploads. Nothing but this page sees the bytes.
// Needs a Google Cloud project with the Drive and Picker APIs on, a Web OAuth client for this origin and an API key;
// the authorizer serves them in <meta name="google" content="<client id> <api key>">. Without the meta there is no button.
// Scope drive.file: the app can only read what the user picked, so Google asks for no security assessment.
// Google's scripts load at the first click, never before.
const cfg = document.querySelector('meta[name="google"]')?.content.split(" ")
export const configured = !!cfg?.[1]
const SCOPE = "https://www.googleapis.com/auth/drive.file"

let token = null, expires = 0
let waiting = null // { resolve, reject } while a renewal needs a click: the fetches queue on it
function script(src) {
  return new Promise((ok, ko) => {
    if (document.querySelector(`script[src="${src}"]`)) return ok()
    const s = document.createElement("script")
    s.src = src
    s.onload = ok
    s.onerror = () => ko(new Error(`${src} did not load`))
    document.head.append(s)
  })
}
async function ask(prompt) {
  await script("https://accounts.google.com/gsi/client")
  const r = await new Promise((ok, ko) => {
    google.accounts.oauth2.initTokenClient({
      client_id: cfg[0], scope: SCOPE, prompt,
      callback: (r) => (r.error ? ko(new Error(r.error_description || r.error)) : ok(r)),
      error_callback: (e) => ko(Object.assign(new Error(e.message || e.type), { type: e.type })),
    }).requestAccessToken()
  })
  token = r.access_token
  expires = Date.now() + Number(r.expires_in) * 1000
  return token
}
// A live access token. Tokens last an hour; Google renews one in a popup that closes itself while it still knows the
// user, but a browser opens a popup only from a click: mid-import, `onWait` is told and the import waits for `resume()`.
export async function accessToken(onWait) {
  if (token && Date.now() < expires - 60_000) return token
  if (waiting) return new Promise((resolve, reject) => waiting.q.push({ resolve, reject }))
  try { return await ask("") }
  catch (e) {
    if (e.type !== "popup_failed_to_open" && e.type !== "popup_closed") throw e
    waiting = { q: [] }
    onWait?.()
    return new Promise((resolve, reject) => waiting.q.push({ resolve, reject }))
  }
}
// From a click: the renewal the popup blocker refused. Everything queued on it goes on.
export async function resume() {
  const w = waiting
  if (!w) return
  try { const t = await ask(""); waiting = null; for (const p of w.q) p.resolve(t) }
  catch (e) { waiting = null; for (const p of w.q) p.reject(e) }
}
export const paused = () => !!waiting

// The picker: the user's Drive, zips only, many at once. drive.file grants the picked files, not a folder's children:
// the zips themselves must be selected. The grant goes to the app named by `setAppId` — the Cloud project number, the
// prefix of the OAuth client id; without it the picked ids answer 404 on the Drive API.
export async function pickZips(onWait) {
  const tok = await accessToken(onWait)
  await script("https://apis.google.com/js/api.js")
  await new Promise((ok) => gapi.load("picker", ok))
  const docs = await new Promise((ok) => {
    new google.picker.PickerBuilder()
      .addView(new google.picker.DocsView(google.picker.ViewId.DOCS).setIncludeFolders(true).setMimeTypes("application/zip,application/x-zip-compressed,application/x-zip"))
      .enableFeature(google.picker.Feature.MULTISELECT_ENABLED)
      .setOAuthToken(tok)
      .setDeveloperKey(cfg[1])
      .setAppId(cfg[0].split("-")[0])
      .setTitle("Your Takeout zips - select them all")
      .setCallback((d) => { if (d.action === "picked") ok(d.docs); else if (d.action === "cancel") ok([]) })
      .build()
      .setVisible(true)
  })
  return docs.map((d) => driveZip(d, onWait))
}

// What the importer reads: the shape of a File - name, size, lastModified, slice(a, b) → { arrayBuffer(), stream() } -
// over Drive's media endpoint and its Range support. A 401 is an expired token: renew, retry; 429/5xx back off three times.
function driveZip(doc, onWait) {
  const { id, name } = doc, size = Number(doc.sizeBytes)
  async function fetchRange(a, b) {
    for (let tries = 0; ; tries++) {
      const tok = await accessToken(onWait)
      const r = await fetch(`https://www.googleapis.com/drive/v3/files/${id}?alt=media`, { headers: { authorization: `Bearer ${tok}`, range: `bytes=${a}-${b - 1}` } })
      if (r.ok) return r
      await r.body?.cancel()
      if (r.status === 401) { expires = 0; if (tries < 2) continue }
      if ((r.status === 429 || r.status >= 500) && tries < 3) { await new Promise((w) => setTimeout(w, 1000 * 2 ** tries)); continue }
      throw new Error(`Google Drive: ${name}: ${r.status}`)
    }
  }
  return {
    id, name, size, lastModified: doc.lastEditedUtc ?? Date.now(),
    slice(a = 0, b = size) {
      const end = Math.min(b, size), length = Math.max(0, end - a)
      return {
        size: length,
        arrayBuffer: async () => (length ? (await fetchRange(a, end)).arrayBuffer() : new ArrayBuffer(0)),
        stream() {
          let reader = null
          return new ReadableStream({
            async pull(c) {
              if (!length) return c.close()
              reader ??= (await fetchRange(a, end)).body.getReader()
              const { done, value } = await reader.read()
              if (done) c.close(); else c.enqueue(value)
            },
            cancel() { reader?.cancel() },
          })
        },
      }
    },
  }
}
