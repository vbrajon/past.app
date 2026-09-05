// Page runtime: the mark, the device demo, carousels. No state: the page is whatever build.js wrote.

// mark: three triangles. Colours come from --m1/--m2/--m3 (body.logo-b, body.logo-c); currentColor otherwise
document.body.insertAdjacentHTML('afterbegin', `<svg width="0" height="0" style="position:absolute">
  <symbol id="g-past" viewBox="0 0 24 24">
    <path fill="var(--m1, currentColor)" d="M12 2.2 7.4 10.6h9.2z"/>
    <path fill="var(--m2, currentColor)" d="M6.8 11.6 2.2 20h9.2z"/>
    <path fill="var(--m3, currentColor)" d="M17.2 11.6 12.6 20h9.2z"/>
  </symbol>
</svg>`)

// device demo: the real app in two frames, laptop and phone, same origin. Chips are URLs into it.
// DEMO.code, a recovery code of a disposable demo drive, boots the frames unlocked (/files?code=…); without it the
// visitor unlocks or creates a drive right there. Anyone with the code can write to that drive: reset it on a schedule.
const DEMO = { app: 'https://drive.past.app', code: '' }
const JOURNEY = [
  ['Unlock', 'Face ID. No password, nothing to remember. Unlock on the laptop, the phone follows.', '/'],
  ['Files', 'One tree. Folders, previews, the same paths everywhere.', '/files'],
  ['Photos', 'The camera roll, backed up, month by month.', '/photos'],
  ['Search', '⌘K, then “boat at sunset”. The model runs on the device.', '/photos'],
  ['Share', 'Pick a folder, Share. A link, a password if you want. The host never sees the key.', '/files'],
]
const demoUrl = path => DEMO.app + path + (DEMO.code && path !== '/' ? `?code=${DEMO.code}` : '')
for (const a of document.querySelectorAll('a[data-demo]')) a.href = demoUrl('/files') // “Try now”: the demo drive, new tab
for (const demo of document.querySelectorAll('[data-journey]')) {
  const chips = demo.querySelector('.journey'), cap = demo.querySelector('.caption'), openBtn = demo.querySelector('[data-demo-open]')
  const frames = [...demo.querySelectorAll('[data-role]')].map(img => {
    const f = document.createElement('iframe'); f.title = img.alt; f.loading = 'lazy'; f.allow = 'publickey-credentials-get *; publickey-credentials-create *; camera; microphone'
    img.replaceWith(f); return f
  })
  const show = i => {
    const [, text, path] = JOURNEY[i]
    ;[...chips.children].forEach((c, j) => c.classList.toggle('on', j === i))
    cap.textContent = text
    const u = demoUrl(path)
    for (const f of frames) if (f.src !== u) f.src = u
    openBtn.href = u
  }
  chips.innerHTML = JOURNEY.map(([n]) => `<button>${n}</button>`).join('')
  ;[...chips.children].forEach((c, j) => c.onclick = () => show(j))
  demo.querySelector('[data-os]')?.parentElement.addEventListener('click', e => {
    const a = e.target.closest('[data-os]'); if (!a) return
    for (const o of a.parentElement.children) o.classList.toggle('on', o === a)
    const h = demo.querySelector('.handset')
    h.classList.toggle('android', a.dataset.os === 'android'); h.classList.toggle('ios', a.dataset.os !== 'android')
  })
  show(0)
}

for (const b of document.querySelectorAll('[data-scroll]')) b.onclick = () => b.closest('section').querySelector('.carousel').scrollBy({ left: 417 * +b.dataset.scroll, behavior: 'smooth' })

// ?y=1800 scrolls there after load; used to screenshot the page in slices
const y = new URLSearchParams(location.search).get('y')
if (y) addEventListener('load', () => scrollTo(0, +y))
