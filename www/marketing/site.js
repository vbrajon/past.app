// Page runtime: the mark, the device demo, carousels. No state: the page is whatever build.js wrote.

// mark: three triangles. Colours come from --m1/--m2/--m3 (body.logo-b, body.logo-c); currentColor otherwise
document.body.insertAdjacentHTML('afterbegin', `<svg width="0" height="0" style="position:absolute">
  <symbol id="g-past" viewBox="0 0 24 24">
    <path fill="var(--m1, currentColor)" d="M12 2.2 7.4 10.6h9.2z"/>
    <path fill="var(--m2, currentColor)" d="M6.8 11.6 2.2 20h9.2z"/>
    <path fill="var(--m3, currentColor)" d="M17.2 11.6 12.6 20h9.2z"/>
  </symbol>
</svg>`)

// device demo: the real app in a phone frame, on the public read-only demo drive (past.app/demo). Chips are URLs into it
// and the page hash (#photos, #share…): the nav's Drive / Photos and a shared link land on the right screen.
// `?scene=` is the app's deck mode (paintScene in app.js); `lock` boots without the code so the visitor meets the lock screen.
const DEMO = { app: "https://past.app/demo", code: "1234-5678-9abc-def0-1234-5678-9abc-def0" }
const JOURNEY = [
  ['unlock', 'Unlock', 'Face ID or Touch ID, no password. The passkey unwraps the master key on your device; the server only ever holds ciphertext. Lose every device? A paper recovery code, shown once.', '/?scene=lock', false],
  ['files', 'Files', 'One tree for every device: folders, previews, the same paths on the web, in the iOS Files app and the Android picker. Trash keeps 30 days; time travel shows any day as it was.', '/files'],
  ['photos', 'Photos', 'The camera roll, backed up every 6 hours while the app is open, month by month. Thumbnails and blur hashes paint the grid before a single photo downloads.', '/photos'],
  ['search', 'Search', '“sunset”, as you type. A vision model runs in your browser on decrypted thumbnails — the server never sees a pixel. Tap a photo for the ones like it. Words inside photos, too.', '/photos?scene=photos&q=sunset'],
  ['share', 'Share', 'Pick a folder, Share. The link carries the key in its fragment, with a password if you want; the host learns which objects a link may read, never what is in them. Revoke any time.', '/?scene=share&path=/Photos'],
]
const DEFAULT = 2 // photos
const demoUrl = (path, unlocked = true) => `${DEMO.app}${path}${unlocked ? `${path.includes('?') ? '&' : '?'}code=${DEMO.code}` : ''}`
const stepOf = hash => JOURNEY.findIndex(([id]) => id === hash.replace(/^#/, ''))
for (const a of document.querySelectorAll('a[data-demo]')) a.href = demoUrl('/files') // “Try now”: the demo drive, new tab
for (const demo of document.querySelectorAll('[data-journey]')) {
  const row = demo.querySelector('.journey'), chips = demo.querySelector('.pages'), cap = demo.querySelector('.caption'), openBtn = demo.querySelector('[data-demo-open]')
  const frames = [...demo.querySelectorAll('[data-role]')].map(img => {
    const f = document.createElement('iframe'); f.title = img.alt; f.loading = 'lazy'; f.allow = 'publickey-credentials-get *; publickey-credentials-create *; camera; microphone'
    img.replaceWith(f); return f
  })
  const show = (i, { hash = false, scroll = false } = {}) => {
    const [id, , text, path, unlocked = true] = JOURNEY[i]
    ;[...chips.children].forEach((c, j) => c.classList.toggle('on', j === i))
    cap.textContent = text
    const u = demoUrl(path, unlocked)
    for (const f of frames) if (f.src !== u) f.src = u
    openBtn.href = unlocked ? u : demoUrl('/files') // the lock screen is for the frame; the new tab opens the drive
    if (hash) history.replaceState(null, '', `#${id}`)
    if (scroll) row.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }
  chips.innerHTML = JOURNEY.map(([, n]) => `<button>${n}</button>`).join('')
  ;[...chips.children].forEach((c, j) => c.onclick = () => show(j, { hash: true }))
  demo.querySelector('.platforms')?.addEventListener('click', e => {
    const a = e.target.closest('[data-os]'); if (!a) return
    for (const o of a.parentElement.children) o.classList.toggle('on', o === a)
    const f = demo.querySelector('.frame')
    f.classList.toggle('android', a.dataset.os === 'android'); f.classList.toggle('ios', a.dataset.os !== 'android')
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
