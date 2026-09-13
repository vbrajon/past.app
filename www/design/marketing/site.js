// Page runtime: the mark, the device demo, carousels. No state: the page is whatever build.js wrote.

// mark: three triangles. Colours come from --m1/--m2/--m3 (body.logo-b, body.logo-c); currentColor otherwise
document.body.insertAdjacentHTML('afterbegin', `<svg width="0" height="0" style="position:absolute">
  <symbol id="g-past" viewBox="0 0 24 24">
    <path fill="var(--m1, currentColor)" d="M12 2.2 7.4 10.6h9.2z"/>
    <path fill="var(--m2, currentColor)" d="M6.8 11.6 2.2 20h9.2z"/>
    <path fill="var(--m3, currentColor)" d="M17.2 11.6 12.6 20h9.2z"/>
  </symbol>
</svg>`)

// hero: the rival is whoever holds the visitor's photos today. Apple devices (iPadOS says Macintosh) → Apple; everything else → Google.
const apple = /Mac|iPhone|iPad/.test(navigator.userAgent)
for (const el of document.querySelectorAll('[data-rival]')) el.textContent = apple ? 'Apple' : 'Google'

// nav: the worker remembers this device's drive in a `handle` cookie (Domain=past.app, not HttpOnly); drive.past.app/ would
// redirect there, so say so and go straight.
const mine = document.cookie.match(/(?:^|;\s*)handle=([a-z0-9-]+)/)?.[1]
if (mine) for (const a of document.querySelectorAll('nav a[href="https://drive.past.app/"]')) { a.href = `https://past.app/${mine}`; a.textContent = `Sign in /${mine}` }

// device demo: the real app in a phone frame, on the public read-only demo drive (past.app/demo). Chips are URLs into it
// and the page hash (#photos, #share…): the nav's Drive / Photos and a shared link land on the right screen.
// `?scene=` is the app's deck mode (paintScene in app.js); `lock` boots without the code so the visitor meets the lock screen.
// A step without a path (App) shows the three Android Files screenshots in the markup instead of the live frame.
const DEMO = { app: "https://past.app/demo", code: "0123-4567-89ab-cdef-0123-4567-89ab-cdef" }
const JOURNEY = [
  ['app', 'App', 'Past on your home screen, like any app.\nYour drive in the Files app: open a folder, long-press for the actions.\nNothing new to learn.', null],
  ['unlock', 'Unlock', 'Face ID or Touch ID. No password.\nNothing to remember, nothing to leak.\nLost every device? A paper code gets you back in.', '/?scene=lock', false],
  ['files', 'Files', 'One drive, every device.\niOS Files app, Android picker, or web explorer.\nTrash keeps 30 days. Go back to any day.', '/files'],
  ['photos', 'Photos', 'Your camera roll, backed up every 6 hours.\nMonth by month.\nScrolls fast, even with ten years of photos.', '/photos'],
  ['search', 'Search', '“sunset”, as you type.\nSearch runs on your phone. Nothing leaves it.\nTap a photo for the ones like it. Words inside photos, too.', '/photos?scene=photos&q=sunset'],
  ['share', 'Share', 'Pick a folder. Share.\nA link, a password if you want.\nRevoke any time.', '/?scene=share&path=/Photos'],
]
const DEFAULT = 3 // photos
// The frame forces `scheme=dark` (app.js: dress()): the app follows the page and its dark status bar, not the visitor's OS. New tabs follow the OS.
const demoUrl = (path, unlocked = true, framed = false) => {
  const q = [framed && 'scheme=dark', unlocked && `code=${DEMO.code}`].filter(Boolean).join('&')
  return `${DEMO.app}${path}${q ? (path.includes('?') ? '&' : '?') + q : ''}`
}
const stepOf = hash => JOURNEY.findIndex(([id]) => id === hash.replace(/^#/, ''))
for (const a of document.querySelectorAll('a[data-demo]')) a.href = demoUrl('/files') // “Try now”: the demo drive, new tab
for (const demo of document.querySelectorAll('[data-journey]')) {
  const row = demo.querySelector('.journey'), chips = demo.querySelector('.pages'), cap = demo.querySelector('.caption'), openBtn = demo.querySelector('[data-demo-open]'), stage = demo.querySelector('.phone-stage')
  const frames = [...demo.querySelectorAll('[data-role]')].map(img => {
    const f = document.createElement('iframe'); f.title = img.alt; f.loading = 'lazy'; f.allow = 'publickey-credentials-get *; publickey-credentials-create *; camera; microphone'
    img.replaceWith(f); return f
  })
  const show = (i, { hash = false, scroll = false } = {}) => {
    const [id, , text, path, unlocked = true] = JOURNEY[i]
    ;[...chips.children].forEach((c, j) => c.classList.toggle('on', j === i))
    cap.textContent = text
    stage.classList.toggle('trio', !path)
    if (path) { const u = demoUrl(path, unlocked, true); for (const f of frames) if (f.src !== u) f.src = u }
    openBtn.href = path && unlocked ? demoUrl(path) : demoUrl('/files') // the lock screen and the stills are for the frame; the new tab opens the drive
    if (hash) history.replaceState(null, '', `#${id}`)
    if (scroll) row.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }
  chips.innerHTML = JOURNEY.map(([, n]) => `<button>${n}</button>`).join('')
  ;[...chips.children].forEach((c, j) => c.onclick = () => show(j, { hash: true }))
  demo.querySelector('.platforms')?.addEventListener('click', e => {
    const a = e.target.closest('[data-os]'); if (!a) return
    for (const o of a.parentElement.children) o.classList.toggle('on', o === a)
    const f = demo.querySelector('.frame'), android = a.dataset.os === 'android'
    f.classList.toggle('android', android); f.classList.toggle('ios', !android); stage.classList.toggle('android', android)
  })
  // Nav links and typed URLs: #files, #photos… select the screen and bring the phone into view.
  for (const a of document.querySelectorAll('a[href^="#"]')) {
    const i = stepOf(a.hash); if (i < 0) continue
    a.onclick = e => { e.preventDefault(); show(i, { hash: true, scroll: true }) }
  }
  addEventListener('hashchange', () => { const i = stepOf(location.hash); if (i >= 0) show(i, { scroll: true }) })
  const start = stepOf(location.hash)
  show(start < 0 ? DEFAULT : start)
  if (start >= 0) addEventListener('load', () => row.scrollIntoView({ block: 'start' })) // the browser's own hash scroll finds no element
}

for (const b of document.querySelectorAll('[data-scroll]')) b.onclick = () => b.closest('section').querySelector('.carousel').scrollBy({ left: 417 * +b.dataset.scroll, behavior: 'smooth' })

// Install: one line per OS (past.app/cli.sh, past.app/cli.ps1). The click copies it and says where to paste;
// a refused clipboard shows the line instead, selectable.
const windows = /Windows/.test(navigator.userAgent)
const CLI = windows ? 'irm past.app/cli.ps1 | iex' : 'curl -fsSL past.app/cli.sh | sh'
const SHELL = windows ? 'PowerShell' : 'Terminal'
for (const b of document.querySelectorAll('[data-install]')) {
  const badge = b.closest('.col').querySelector('.copied')
  let timer
  b.onclick = async () => {
    let ok = true
    try { await navigator.clipboard.writeText(CLI) } catch { ok = false }
    badge.innerHTML = ok ? `Copied, paste in ${SHELL}` : `Paste in ${SHELL}: <code>${CLI}</code>`
    badge.hidden = false
    clearTimeout(timer); timer = setTimeout(() => { badge.hidden = true }, ok ? 3000 : 15000)
  }
}

// Prices are written in dollars; a clock set to a euro-zone city reads euros, same numbers (4 = 4; Apple and Google list
// 9.99 both sides). London, Zurich, Warsaw… keep dollars. Every `$N` in text is a price: the terminals write `$ ` + a word.
const EURO = /^Europe\/(Paris|Berlin|Madrid|Rome|Amsterdam|Brussels|Lisbon|Vienna|Dublin|Helsinki|Athens|Luxembourg|Ljubljana|Bratislava|Tallinn|Riga|Vilnius|Malta|Zagreb|Monaco|Andorra|San_Marino|Vatican)$|^Asia\/Nicosia$|^Atlantic\/(Canary|Madeira|Azores)$/
if (EURO.test(Intl.DateTimeFormat().resolvedOptions().timeZone)) {
  const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
  for (let n; (n = walk.nextNode());) if (/\$\d/.test(n.nodeValue)) n.nodeValue = n.nodeValue.replace(/\$(\d+(?:\.\d+)?)/g, '$1€')
}

// ?y=1800 scrolls there after load; used to screenshot the page in slices
const y = new URLSearchParams(location.search).get('y')
if (y) addEventListener('load', () => scrollTo(0, +y))
