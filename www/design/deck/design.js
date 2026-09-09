// Design runtime: frames fit their slide, arrows walk the deck, T cycles the palette, D the device.
// Every frame is the app on the demo drive; palette and design reach it by postMessage (app.js: dress()).
// The frames unlock only on the demo drive (design/tools/demo.ts, /health answers). Elsewhere, every ?code= frame stays on the lock screen: go there if it runs, else say so. Off the render path.
fetch('/health').then(r => r.ok, () => false).then(async ok => {
  if (ok) return
  const demo = 'http://127.0.0.1:8091'
  if (await fetch(demo + '/health', { mode: 'no-cors' }).then(() => true, () => false)) location.replace(demo + location.pathname + location.search)
  else document.body.insertAdjacentHTML('afterbegin', `<p class="nodemo">Every frame stays locked on this server. Run <code>bun design/tools/demo.ts</code>, then open <a href="${demo}/design/">${demo}/design/</a></p>`)
})
// device art (design.css) decoded before the board paints: a frame never shows bare, then gets its bar
await Promise.all(['iphone_15_pro/status-light.png', 'iphone_15_pro/status-dark.png', 'ipad_pro_13/status-light.png', 'ipad_pro_13/status-dark.png', 'pixel_8/status-light.png', 'pixel_8/status-dark.png', 'pixel_8/back.webp', 'pixel_8/mask.png']
  .map(f => { const i = new Image(); i.src = new URL('devices/' + f, import.meta.url); return i.decode().catch(() => {}) }))
const scheme = () => document.body.classList.contains('palette-b') ? 'dark' : 'light'
const sync = () => {
  for (const j of document.querySelectorAll('.journey'))
    for (const f of j.querySelectorAll('iframe')) f.contentWindow?.postMessage({ deck: { scheme: scheme(), design: j.dataset.design } }, location.origin)
}
document.addEventListener('load', e => { if (e.target.tagName === 'IFRAME') e.target.contentWindow.postMessage({ deck: { scheme: scheme(), design: e.target.closest('.journey').dataset.design } }, location.origin) }, true)

const fit = () => { // outer sizes, bezel included (design.css): iPhone 15 Pro, Pixel 8, iPad Pro 13"
  const phone = document.body.classList.contains('device-b') ? [453, 959] : [429, 888]
  const [w, h] = document.body.classList.contains('device-c') ? [1468, 1124] : phone
  for (const j of document.querySelectorAll('.journey')) {
    const r = j.getBoundingClientRect()
    j.style.setProperty('--k', Math.min((r.width - 48) / w, (r.height - 48) / h, 1))
  }
}
addEventListener('resize', fit)

// global picks: a body class per group. On the board the pick is recorded; on the plain page it just toggles.
const cycle = ids => {
  const i = ids.findIndex(id => document.body.classList.contains(id)), next = ids[(i + 1) % ids.length]
  if (window.board) window.board.pick(next)
  else { document.body.classList.remove(...ids); document.body.classList.add(next) }
  fit(); sync()
}

// deck: the journey nearest the viewport centre is current; ← → step it, ↑ ↓ move to the next journey at the same step
const journeys = () => [...document.querySelectorAll('.journey')].filter(j => j.getBoundingClientRect().height)
const current = () => journeys().reduce((best, j) => { const d = Math.abs(j.getBoundingClientRect().top + j.clientHeight / 2 - innerHeight / 2); return !best || d < best.d ? { j, d } : best }, null)?.j
const key = k => {
  const lower = k.toLowerCase()
  if (lower === 't') return cycle(['palette-a', 'palette-b'])
  if (lower === 'd') return cycle(['device-a', 'device-b', 'device-c'])
  const j = current(); if (!j) return
  if (k === 'ArrowRight' || k === 'ArrowLeft') j.scrollLeft += (k === 'ArrowRight' ? 1 : -1) * j.clientWidth
  if (k === 'ArrowDown' || k === 'ArrowUp') {
    const all = journeys(), to = all[all.indexOf(j) + (k === 'ArrowDown' ? 1 : -1)]; if (!to) return
    to.scrollLeft = Math.round(j.scrollLeft / j.clientWidth) * to.clientWidth; to.scrollIntoView({ block: 'start' })
  }
}
addEventListener('keydown', e => {
  if (e.target.matches('textarea, input') || e.metaKey || e.ctrlKey || e.altKey || !/^(Arrow(Left|Right|Up|Down)|[tdTD])$/.test(e.key)) return
  e.preventDefault(); key(e.key)
})
addEventListener('message', e => { if (e.origin === location.origin && e.data?.deckKey) key(e.data.deckKey) }) // from a focused frame
fit(); sync()
document.addEventListener('board:render', () => { fit(); sync() })
