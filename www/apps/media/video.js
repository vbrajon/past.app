// Progressive playback for an encrypted object: the sample table names every
// frame, Range-reads pull only those bytes, and a tiny remux (mp4.js) feeds a
// MediaSource. First seconds play while the rest is still coming; a seek reads
// where it lands. A codec MSE refuses (AVI, some ProRes/HEVC) falls back to the
// whole object — the only honest option when the browser cannot fragment it.
import { drive } from "../../drive.js"
import { concat, extractMoov, initSegment, mediaSegment, movie, sampleAt } from "./mp4.js"

const HEAD = 2 << 20 // moov almost always sits in the first or last 2 MB of a phone recording
const AHEAD = 30 // seconds buffered ahead before the reader waits
const BEHIND = 15 // seconds kept behind the playhead
// A phone's 4K clip runs 100+ Mbit/s: 30 s ahead and 90 s behind is a gigabyte of media the
// WebContent process holds, and iOS kills it (the shell then reloads the page). Seconds are
// what playback needs; bytes are what the process pays, so the window is whichever is smaller.
const BUDGET = 96 << 20 // bytes of media held across both directions
const FLOOR = 4 // seconds ahead, however fat the stream: below this playback starves
// The whole-file path holds every byte in the page: past this, a phone's WebContent process is killed (the shell then
// reloads the page — what looks like a crash). A file this size that cannot stream is refused, not loaded.
const WHOLE_MAX = 256 << 20
const HYST = 3 // seconds of slack before a trim: one remove per few seconds, not per timeupdate
const SAMPLES = 60 // samples per fragment handed to the SourceBuffer
const LEAD = 12 // the fragment a start or a seek lands on: a quarter second of 4K beats two seconds of it

export function videoType(name) {
  if (/\.mov$/i.test(name)) return "video/quicktime"
  if (/\.m4v$/i.test(name)) return "video/x-m4v"
  if (/\.avi$/i.test(name)) return "video/x-msvideo"
  return "video/mp4"
}

const Source = typeof ManagedMediaSource !== "undefined" ? ManagedMediaSource : typeof MediaSource !== "undefined" ? MediaSource : null
const mimeOf = (track) => `${track.type === "audio" ? "audio" : "video"}/mp4; codecs="${track.codec}"`
const playableTracks = (info) => {
  const tracks = info.tracks.filter((t) => (t.type === "video" || t.type === "audio") && t.codec && Source.isTypeSupported(mimeOf(t)))
  // A Live Photo's clip carries LPCM sound no MediaSource takes: play the picture rather than
  // download the whole file for a soundtrack the browser cannot decode there either.
  return tracks.some((t) => t.type === "video") ? tracks : null
}

async function loadMovie(path, size, k, signal) {
  const headN = Math.min(size, HEAD)
  const head = await drive.plainRange(path, 0, headN, { size, k, signal })
  if (extractMoov(head) || movie(head)) return movie(head)
  if (size <= headN) return null
  const tail = await drive.plainRange(path, Math.max(0, size - HEAD), size, { size, k, signal })
  return movie(tail)
}

export function playStream(video, { path, size, k, signal, onProgress }) {
  if (!Source || size == null) return Promise.reject(Object.assign(new Error("no media source"), { fallback: true }))
  return new Promise((resolve, reject) => {
    const buffers = new Map() // track id → { sb, queue, next, seq }
    let ms = null
    let url = ""
    let reattached = false
    let info = null
    let moov = null // the moov read, kicked once and awaited by every sourceopen
    let tracks = []
    let ahead = AHEAD // seconds ahead and behind, narrowed to BUDGET once the bitrate is known
    let behind = BEHIND
    let reading = false
    let started = false
    let stopped = false
    let ended = false
    let got = 0
    let seekGen = 0 // bumped by every seek: the read in flight belongs to the position we just left
    let reader = new AbortController() // the reads of this position, dropped on the next seek

    // The MediaSource is attached synchronously, so the tap that opened the viewer still counts as
    // the gesture WebKit wants. A ManagedMediaSource that closed while the moov was being read is
    // replaced by a fresh one: with the movie already in hand, its sourceopen builds the buffers
    // without another await, and playback streams instead of falling back to the whole file.
    const attach = () => {
      ms = new Source()
      url = URL.createObjectURL(ms)
      if ("streaming" in ms) video.disableRemotePlayback = true
      ms.addEventListener("sourceopen", setup)
      ms.addEventListener("startstreaming", pump)
      video.src = url
    }
    const detach = () => {
      if (!ms) return
      ms.removeEventListener("sourceopen", setup)
      ms.removeEventListener("startstreaming", pump)
      URL.revokeObjectURL(url)
    }
    const stop = () => {
      if (stopped) return
      stopped = true
      reader.abort()
      signal?.removeEventListener("abort", stop)
      video.removeEventListener("seeking", onSeek)
      video.removeEventListener("timeupdate", onTime)
      video.removeEventListener("waiting", onTime)
      video.removeEventListener("stalled", onTime)
      detach()
    }
    const fail = (e) => {
      const done = started || stopped
      stop()
      if (!done) reject(e)
    }
    const hungry = () => {
      // "ended" is not the end of the road: an append after endOfStream reopens the source, which
      // is exactly what a seek out of the buffered ranges needs.
      if (ms.readyState === "closed" || stopped || ended) return false
      if ("streaming" in ms && !ms.streaming && started) return false
      for (const b of buffers.values()) if (b.queue.length > 1) return false
      return buffered() < video.currentTime + ahead
    }
    const buffered = () => {
      let end = video.currentTime
      for (const { sb } of buffers.values()) {
        let track = 0
        for (let i = 0; i < sb.buffered.length; i++) if (sb.buffered.start(i) <= video.currentTime + 0.1) track = Math.max(track, sb.buffered.end(i))
        if (!track) return video.currentTime
        end = buffers.size === 1 ? track : Math.min(end === video.currentTime ? track : end, track)
      }
      return end
    }
    const inBuffer = (t) => {
      try {
        const b = video.buffered
        for (let i = 0; i < b.length; i++) if (t >= b.start(i) && t <= b.end(i) + 0.5) return true
      } catch {}
      return false
    }

    async function fragment(track, b) {
      const samples = track.samples.slice(b.next, b.next + (b.lead ? LEAD : SAMPLES))
      if (!samples.length) return null
      const from = Math.min(...samples.map((s) => s.off))
      const to = Math.max(...samples.map((s) => s.off + s.size))
      const mine = seekGen
      let bytes
      // A seek drops this read: its bytes are the picture the viewer just left, and appending them
      // would move b.next past the samples the new position needs.
      try { bytes = await drive.plainRange(path, from, to, { size, k, signal: reader.signal }) }
      catch (e) { if (mine !== seekGen) return null; throw e }
      if (stopped || mine !== seekGen) return null
      const payload = concat(samples.map((s) => bytes.subarray(s.off - from, s.off - from + s.size)))
      b.next += samples.length
      b.lead = false
      got = Math.max(got, to)
      onProgress?.(got, size)
      return mediaSegment(track, samples, payload, b.seq++)
    }

    // `startstreaming` can fire before the moov is in: pumping without buffers used to read nothing,
    // call it the end of the file, and leave the stream ended before a byte of media was appended.
    async function pump() {
      if (reading || !buffers.size) return
      reading = true
      try {
        while (hungry()) {
          const mine = seekGen
          let any = false
          for (const track of tracks) {
            const b = buffers.get(track.id)
            if (!b || b.next >= track.samples.length) continue
            const seg = await fragment(track, b)
            if (stopped) return
            if (!seg) continue
            any = true
            b.queue.push(seg)
            step(b)
            if (!started) { started = true; resolve() }
          }
          if (mine !== seekGen) continue // a seek landed mid-round: read again, at the new position
          if (!any) { if (tracks.every((t) => (buffers.get(t.id)?.next ?? 0) >= t.samples.length)) finish(); break }
        }
      } catch (e) {
        if (e?.name !== "AbortError") fail(e)
        else stop()
      } finally {
        reading = false
      }
    }

    function finish() {
      if (ended) return
      ended = true
      close()
    }
    function close() {
      if (!ended || ms.readyState !== "open") return
      for (const b of buffers.values()) if (b.sb.updating || b.queue.length) return
      try { ms.endOfStream() } catch {}
    }
    // One SourceBuffer runs one operation at a time, so appending and evicting share a turn.
    // Eviction goes first: an append onto a window already over budget is what grew the media
    // buffer past what a WebContent process may hold. HYST keeps the removes rare.
    // WebKit's own buffer quota is smaller than it looks (it counts what it decoded, not what we
    // appended): a QuotaExceededError is an order to keep less, not a dead stream — the segment
    // goes back at the head of the queue, the window halves, and the next turn retries.
    function step(b) {
      if (b.sb.updating || ms.readyState === "closed") return
      const keep = video.currentTime - behind
      if (keep > 0 && b.sb.buffered.length && b.sb.buffered.start(0) < keep - HYST) {
        try { b.sb.remove(0, keep); return } catch {}
      }
      if (!b.queue.length) return
      const seg = b.queue.shift()
      try { b.sb.appendBuffer(seg) } catch (e) {
        if (e?.name !== "QuotaExceededError") return fail(e)
        b.queue.unshift(seg)
        behind = Math.max(1, behind / 2)
        ahead = Math.max(FLOOR, ahead / 2)
        const cut = video.currentTime - behind
        if (cut > 0 && b.sb.buffered.length && b.sb.buffered.start(0) < cut) { try { b.sb.remove(0, cut) } catch {} }
      }
    }

    // The moov read is a network round trip, and a ManagedMediaSource closes while it is in flight
    // (nothing is streaming yet): touching `duration` or `addSourceBuffer` then throws, and the
    // whole file used to be downloaded instead. Reading it once and re-attaching a fresh source
    // keeps playback on the streaming path.
    const setup = async () => {
      try {
        moov ??= loadMovie(path, size, k, signal)
        info = await moov
        if (stopped || buffers.size) return pump()
        tracks = info && playableTracks(info)
        if (!tracks) return fail(Object.assign(new Error(`unsupported codec: ${info ? info.tracks.map((t) => t.codec).join(" ") : "no moov"}`), { fallback: true }))
        // WebKit's MediaSource ignores the track's matrix and the remux hands every browser an unrotated track: the
        // element turns instead (app.css). A poster would turn with it — the still beneath the player stands in.
        if (info.rotation) { video.dataset.rotate = info.rotation; video.removeAttribute("poster") }
        if (ms.readyState !== "open") {
          if (reattached) return fail(Object.assign(new Error("media source closed"), { fallback: true }))
          reattached = true
          detach()
          return attach() // its sourceopen runs this again, movie in hand, with nothing to await
        }
        if (info.duration) ms.duration = info.duration
        // Bytes per second of playback, straight off the sample table: the window is the
        // budget divided by it, never wider than the seconds playback wants (a 6 Mbit/s clip
        // keeps the full 30 s, a 4K 120 Mbit/s one keeps ~6 s and stays inside the budget).
        const bps = tracks.reduce((n, t) => n + t.samples.reduce((s, x) => s + x.size, 0), 0) / Math.max(info.duration || 0, 1)
        ahead = Math.max(FLOOR, Math.min(AHEAD, (BUDGET * 0.75) / bps))
        behind = Math.max(1, Math.min(BEHIND, (BUDGET * 0.25) / bps))
        // Every SourceBuffer first: Chromium refuses addSourceBuffer once the demuxer saw an init
        // segment, so appending the video init before adding the audio buffer loses the sound track
        // — and with it the whole playback.
        const pairs = tracks.map((track) => {
          const sb = ms.addSourceBuffer(mimeOf(track))
          const b = { sb, queue: [], next: 0, seq: 1, lead: true }
          buffers.set(track.id, b)
          sb.addEventListener("updateend", () => { step(b); close(); pump() })
          sb.addEventListener("error", () => fail(new Error("Couldn't buffer this video")))
          return [track, b]
        })
        for (const [track, b] of pairs) {
          b.queue.push(initSegment([track]))
          step(b)
        }
        pump()
      } catch (e) {
        // A read that failed (offline, a busy store, a missing object, the viewer closed) is the network's: the whole
        // file would fail the same way, or worse, load gigabytes into the page. Only what the MediaSource itself
        // refused falls back.
        const network = e?.name === "AbortError" || e?.name === "TypeError" || e?.status != null
        fail(network ? e : Object.assign(e, { fallback: true }))
      }
    }
    const onSeek = () => {
      if (stopped || inBuffer(video.currentTime)) return
      seekGen++
      reader.abort() // whatever is downloading is for the old playhead: stop paying for it
      reader = new AbortController()
      for (const track of tracks) {
        const b = buffers.get(track.id)
        if (!b) continue
        b.queue = []
        b.next = sampleAt(track, video.currentTime)
        b.lead = true
        try { if (b.sb.updating) b.sb.abort() } catch {}
      }
      ended = false
      pump()
    }
    // WebKit evicts on its own under memory pressure, and what it drops can be the range about to
    // play: the playhead then sits outside every buffered range and no append ever lands there,
    // because the reader has moved on. Reading from the playhead again is what a seek does.
    const onTime = () => {
      if (!stopped && buffers.size && video.readyState < 3 && !inBuffer(video.currentTime)) onSeek()
      for (const b of buffers.values()) step(b)
      pump()
    }

    video.addEventListener("seeking", onSeek)
    video.addEventListener("timeupdate", onTime)
    video.addEventListener("waiting", onTime) // a stalled element stops ticking: starvation is heard here
    video.addEventListener("stalled", onTime)
    signal?.addEventListener("abort", stop, { once: true })
    attach()
  })
}

export async function playBlob(video, { path, size, k, type, signal, onProgress }) {
  if (size > WHOLE_MAX) throw new Error("This video can't stream here and is too big to load whole: download it to watch")
  const parts = []
  let at = 0
  while (at < size) {
    const bytes = await drive.plainRange(path, at, Math.min(size, at + (2 << 20)), { size, k, signal })
    if (!bytes.length) break
    parts.push(bytes)
    at += bytes.length
    onProgress?.(at, size)
  }
  if (signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" })
  video.src = URL.createObjectURL(new Blob(parts, { type }))
}
