// Progressive playback for an encrypted object: the sample table names every
// frame, Range-reads pull only those bytes, and a tiny remux (mp4.js) feeds a
// MediaSource. First seconds play while the rest is still coming; a seek reads
// where it lands. A codec MSE refuses (AVI, some ProRes/HEVC) falls back to the
// whole object — the only honest option when the browser cannot fragment it.
import { drive } from "./drive.js"
import { concat, extractMoov, initSegment, mediaSegment, movie, sampleAt } from "./mp4.js"

const HEAD = 2 << 20 // moov almost always sits in the first or last 2 MB of a phone recording
const AHEAD = 30 // seconds buffered ahead before the reader waits
const BEHIND = 90 // seconds kept behind the playhead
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
    const ms = new Source()
    const buffers = new Map() // track id → { sb, queue, next, seq }
    const url = URL.createObjectURL(ms)
    let info = null
    let tracks = []
    let reading = false
    let started = false
    let stopped = false
    let ended = false
    let got = 0
    let seekGen = 0 // bumped by every seek: the read in flight belongs to the position we just left
    let reader = new AbortController() // the reads of this position, dropped on the next seek

    const stop = () => {
      if (stopped) return
      stopped = true
      reader.abort()
      signal?.removeEventListener("abort", stop)
      video.removeEventListener("seeking", onSeek)
      video.removeEventListener("timeupdate", onTime)
      ms.removeEventListener("sourceopen", onOpen)
      ms.removeEventListener("startstreaming", pump)
      URL.revokeObjectURL(url)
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
      return buffered() < video.currentTime + AHEAD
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

    async function pump() {
      if (reading) return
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
            flush(b)
            if (!started) { started = true; resolve() }
          }
          if (mine !== seekGen) continue // a seek landed mid-round: read again, at the new position
          if (!any) { finish(); break }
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
    function flush(b) {
      if (b.sb.updating || !b.queue.length || ms.readyState === "closed") return
      try { b.sb.appendBuffer(b.queue.shift()) } catch (e) { fail(e) }
    }
    function evict(b) {
      if (b.sb.updating || b.queue.length) return
      const keep = video.currentTime - BEHIND
      if (keep > 0 && b.sb.buffered.length && b.sb.buffered.start(0) < keep) {
        try { b.sb.remove(0, keep) } catch {}
      }
    }

    const onOpen = async () => {
      try {
        info = await loadMovie(path, size, k, signal)
        if (stopped) return
        tracks = info && playableTracks(info)
        if (!tracks) return fail(Object.assign(new Error("unsupported codec"), { fallback: true }))
        if (info.duration) ms.duration = info.duration
        // Every SourceBuffer first: Chromium refuses addSourceBuffer once the demuxer saw an init
        // segment, so appending the video init before adding the audio buffer loses the sound track
        // — and with it the whole playback.
        const pairs = tracks.map((track) => {
          const sb = ms.addSourceBuffer(mimeOf(track))
          const b = { sb, queue: [], next: 0, seq: 1, lead: true }
          buffers.set(track.id, b)
          sb.addEventListener("updateend", () => { flush(b); evict(b); close(); pump() })
          sb.addEventListener("error", () => fail(new Error("Couldn't buffer this video")))
          return [track, b]
        })
        for (const [track, b] of pairs) {
          b.queue.push(initSegment([track]))
          flush(b)
        }
        pump()
      } catch (e) {
        fail(Object.assign(e, { fallback: true }))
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
    const onTime = () => {
      for (const b of buffers.values()) evict(b)
      pump()
    }

    if ("streaming" in ms) video.disableRemotePlayback = true
    ms.addEventListener("sourceopen", onOpen, { once: true })
    ms.addEventListener("startstreaming", pump)
    video.addEventListener("seeking", onSeek)
    video.addEventListener("timeupdate", onTime)
    signal?.addEventListener("abort", stop, { once: true })
    video.src = url
  })
}

export async function playBlob(video, { path, size, k, type, signal, onProgress }) {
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
