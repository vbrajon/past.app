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
  ['unlock', 'Unlock', 'Face ID. No password, nothing to remember. Unlock on the laptop, the phone follows.', '/?scene=lock', false],
  ['files', 'Files', 'One tree. Folders, previews, the same paths everywhere.', '/files'],
  ['photos', 'Photos', 'The camera roll, backed up, month by month.', '/photos'],
  ['search', 'Search', '⌘K, then “boat at sunset”. The model runs on the device.', '/?scene=search'],
  ['share', 'Share', 'Pick a folder, Share. A link, a password if you want. The host never sees the key.', '/?scene=share&path=/Photos'],
]
const DEFAULT = 2 // photos
const demoUrl = (path, unlocked = true) => `${DEMO.app}${path}${unlocked ? `${path.includes('?') ? '&' : '?'}code=${DEMO.code}` : ''}`
const stepOf = hash => JOURNEY.findIndex(([id]) => id === hash.replace(/^#/, ''))
for (const a of document.querySelectorAll('a[data-demo]')) a.href = demoUrl('/files') // “Try now”: the demo drive, new tab
for (const demo of document.querySelectorAll('[data-journey]')) {
  const chips = demo.querySelector('.chips'), cap = demo.querySelector('.caption'), openBtn = demo.querySelector('[data-demo-open]')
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
    if (scroll) demo.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }
  chips.innerHTML = JOURNEY.map(([, n]) => `<button>${n}</button>`).join('')
  ;[...chips.children].forEach((c, j) => c.onclick = () => show(j, { hash: true }))
  demo.querySelector('.platforms')?.addEventListener('click', e => {
    const a = e.target.closest('[data-os]'); if (!a) return
    for (const o of a.parentElement.children) o.classList.toggle('on', o === a)
    const h = demo.querySelector('.handset')
    h.classList.toggle('android', a.dataset.os === 'android'); h.classList.toggle('ios', a.dataset.os !== 'android')
  })
  // Nav links and typed URLs: #files, #photos… select the screen and bring the phone into view.
  for (const a of document.querySelectorAll('a[href^="#"]')) {
    const i = stepOf(a.hash); if (i < 0) continue
    a.onclick = e => { e.preventDefault(); show(i, { hash: true, scroll: true }) }
  }
  addEventListener('hashchange', () => { const i = stepOf(location.hash); if (i >= 0) show(i, { scroll: true }) })
  const start = stepOf(location.hash)
  show(start < 0 ? DEFAULT : start)
  if (start >= 0) addEventListener('load', () => demo.scrollIntoView({ block: 'start' })) // the browser's own hash scroll finds no element
}

for (const b of document.querySelectorAll('[data-scroll]')) b.onclick = () => b.closest('section').querySelector('.carousel').scrollBy({ left: 417 * +b.dataset.scroll, behavior: 'smooth' })

// ?y=1800 scrolls there after load; used to screenshot the page in slices
const y = new URLSearchParams(location.search).get('y')
if (y) addEventListener('load', () => scrollTo(0, +y))
