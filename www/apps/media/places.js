// Where a photo was taken, in words: the nearest town of 1,000 people or more (places.txt, from GeoNames — see
// design/tools/places.ts) and its country, as a code whose name is ours (countries.js). All on the device: a position
// never leaves it. The list (1.6 MB on the wire) is read the first time a position needs naming, and kept (sw.js keeps
// a file it fetched until the next deploy); a 1° grid holds it, a lookup reads the point's cell and its eight
// neighbours. A point FAR from every town (the sea, a mountain range) gets its country alone; beyond the neighbours,
// an empty code: looked at, nowhere.
//
// Held small, beside a phone's search engine: the text as it came, where each line starts, its position, the lines
// sorted by cell — about 11 MB, where 161,000 objects cost 30 MB of heap and 84 MB of process. A name is cut from the
// text only for the town a photo gets.
import { COUNTRIES } from "./countries.js"

const FAR = 25 // km
// A 1° cell: its row from the south pole, its column from the antimeridian, wrapping; -1 past a pole.
const cellOf = (lat, lon) => { const row = Math.floor(lat) + 90; return row < 0 || row > 179 ? -1 : row * 360 + ((((Math.floor(lon) + 180) % 360) + 360) % 360) }
let list = null
function places() {
  if (list) return list
  list = fetch(new URL("places.txt", import.meta.url)).then(async (res) => { // .txt: text/plain, what the CDN compresses
    if (!res.ok) throw new Error(`places.txt: ${res.status}`)
    const text = await res.text()
    let n = 0
    for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) n++
    const at = new Uint32Array(n), lat = new Float32Array(n), lon = new Float32Array(n), cell = new Uint32Array(n)
    for (let k = 0, s = 0; k < n; k++) { // name \t lat \t lon \t cc \n
      const a = text.indexOf("\t", s), b = text.indexOf("\t", a + 1), c = text.indexOf("\t", b + 1)
      at[k] = s
      lat[k] = +text.slice(a + 1, b)
      lon[k] = +text.slice(b + 1, c)
      cell[k] = cellOf(lat[k], lon[k])
      s = text.indexOf("\n", c) + 1
    }
    // Counting sort by cell: a cell's lines are byCell[start[cell] … start[cell + 1]).
    const start = new Uint32Array(64801)
    for (let k = 0; k < n; k++) start[cell[k] + 1]++
    for (let x = 0; x < 64800; x++) start[x + 1] += start[x]
    const fill = start.slice(0, 64800), byCell = new Uint32Array(n)
    for (let k = 0; k < n; k++) byCell[fill[cell[k]]++] = k
    return { text, at, lat, lon, start, byCell }
  })
  list.catch(() => { list = null }) // offline: the next position asks again
  return list
}

// { city, cc } of a position [lat, lon], { cc } past FAR, { cc: "" } past the neighbours (the open sea).
export async function placeAt([lat, lon]) {
  const { text, at, lat: la, lon: lo, start, byCell } = await places()
  const rad = Math.PI / 180
  let best = -1, km = Infinity
  for (let i = -1; i <= 1; i++) {
    for (let j = -1; j <= 1; j++) {
      const c = cellOf(lat + i, lon + j)
      if (c < 0) continue
      for (let x = start[c]; x < start[c + 1]; x++) {
        const k = byCell[x]
        const d = 6371 * Math.hypot((lo[k] - lon) * rad * Math.cos(((la[k] + lat) / 2) * rad), (la[k] - lat) * rad)
        if (d < km) { km = d; best = k }
      }
    }
  }
  if (best < 0) return { cc: "" }
  const end = text.indexOf("\n", at[best])
  const cc = text.slice(text.lastIndexOf("\t", end) + 1, end)
  return km <= FAR ? { city: text.slice(at[best], text.indexOf("\t", at[best])), cc } : { cc }
}

// A country code's name, the short one ("China", "Laos"), the same on every device.
export const countryName = (cc) => COUNTRIES[cc] ?? cc
