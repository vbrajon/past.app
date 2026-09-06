// Board: loads variants/, then index, picks, stars, removals, pinned comments, report, export (index.html to clipboard).
// One module for every board; the shell only holds <div class="wrap" id="wrap"> and this script. Its <body> configures:
//   data-board="name"      localStorage key
//   data-picks="a-b c-d"   default picks
//   data-runtime="site.js" production script: imported here, emitted by the export
//   data-live              start in preview
// Stylesheets: ../board/board.css, then the shell's own board.css if it has one. Neither is in the shell, so the export never sees them.
// variants/manifest.json and variants/<group>.html sit next to the shell.
// P preview / board · C then click: comment · R copy report · E export index.html · A archive comments · Esc cancels
const { board: KEY, picks: PICKS = '', runtime } = document.body.dataset
const DEFAULT = { picks: PICKS.split(' ').filter(Boolean), stars: [], hidden: [], notes: [], live: 'live' in document.body.dataset }
const state = { ...DEFAULT, ...JSON.parse(localStorage.getItem(KEY) || 'null') }
document.body.classList.toggle('live', !!state.live); document.body.classList.toggle('folded', !!state.live) // before anything paints: a preview reload never flashes the board
const save = () => localStorage.setItem(KEY, JSON.stringify(state))
const css = href => new Promise(done => { const l = document.createElement('link'); l.rel = 'stylesheet'; l.href = href; l.onload = l.onerror = done; document.head.append(l) })
await css(new URL('board.css', import.meta.url))
const local = await fetch('board.css'); if (local.ok) document.head.append(Object.assign(document.createElement('style'), { textContent: await local.text() }))

// ---- variants → groups
const text = async path => (await fetch(path)).text()
const manifest = await (await fetch('variants/manifest.json')).json()
const [shell, ...html] = await Promise.all([text('index.html'), ...manifest.map(g => text(`variants/${g.id}.html`))])
if (runtime) await import(new URL(runtime, location.href)) // before the blocks land: from here to render() nothing yields, so the first paint is the finished page
const source = {} // group id → variants html, as written: the export builds from text, not from the live DOM
const wrap = document.getElementById('wrap')
manifest.forEach((g, i) => {
  const group = document.createElement('div'); group.className = 'group'; group.id = 'g-' + g.id
  source[g.id] = html[i]
  group.innerHTML = `<div class="gh"><b>${g.title}</b></div>` + source[g.id]
  group.querySelector('.gh').insertAdjacentHTML('beforeend', ` · ${group.querySelectorAll('.v').length} variants${g.global ? ' · global: one pick, applied to the whole page' : ''}`)
  wrap.append(group)
})
// board order: global groups first (manifest order, not draggable), then state.order (dragged in the sidebar), then groups it does not name
const isGlobal = id => manifest.find(g => g.id === id)?.global
const ordered = () => [...new Set([...manifest.filter(g => g.global).map(g => g.id), ...(state.order || []).filter(id => manifest.some(g => g.id === id)), ...manifest.map(g => g.id)])]
let blocks
const reorder = () => {
  for (const id of ordered()) wrap.append(document.getElementById('g-' + id))
  blocks = [...document.querySelectorAll('.v')]
}
reorder()
const label = v => v.querySelector('.tag').textContent
// state.picks is the page order. A new pick lands after the last pick of an earlier-or-same group; drag the Picked list to move it.
const picked = () => state.picks.map(id => document.getElementById(id)).filter(Boolean)
const rank = id => ordered().indexOf(document.getElementById(id).closest('.group').id.slice(2))
const insertPick = id => { const i = state.picks.findLastIndex(p => rank(p) <= rank(id)); state.picks.splice(i + 1, 0, id) }

// a[data-to="g-leave g-price"] points at the first picked block of those groups; nothing picked → the link goes away
const resolve = () => {
  for (const a of document.querySelectorAll('a[data-to]')) {
    const hit = a.dataset.to.split(' ').map(g => picked().find(v => v.closest('.group').id === g)).find(Boolean)
    a.hidden = !hit
    if (hit) a.href = '#' + hit.id
  }
}
const apply = () => {
  // ids that left variants/ are dropped; globals always on top
  for (const k of ['picks', 'stars', 'hidden']) state[k] = state[k].filter(id => document.getElementById(id))
  state.picks = [...state.picks.filter(id => 'global' in document.getElementById(id).dataset), ...state.picks.filter(id => !('global' in document.getElementById(id).dataset))]
  document.body.classList.toggle('live', !!state.live)
  for (const v of blocks) {
    const on = state.picks.includes(v.id)
    v.classList.toggle('on', on); v.style.order = on ? state.picks.indexOf(v.id) : 1000 + blocks.indexOf(v) // live: picks order, then the rest in document order
    v.classList.toggle('star', state.stars.includes(v.id))
    v.classList.toggle('hidden', state.hidden.includes(v.id))
    if ('global' in v.dataset) document.body.classList.toggle(v.id, on)
  }
  const cta = picked().find(v => v.dataset.cta)?.dataset.cta // global label for every primary button
  if (cta) for (const a of document.querySelectorAll('a[data-cta]')) a.textContent = cta
  resolve(); save()
}

// ---- index
const idx = document.createElement('aside'); idx.className = 'idx'; document.body.prepend(idx)
idx.innerHTML = '<div class="list">' + [...document.querySelectorAll('.group')]
  .map(g => `<div class="g${isGlobal(g.id.slice(2)) ? ' global' : ''}" data-g="${g.id.slice(2)}"><h6>${g.querySelector('.gh b').textContent}</h6>` + [...g.querySelectorAll('.v')].map(v => `<a href="#${v.id}" data-v="${v.id}">${label(v)}</a>`).join('') + '</div>')
  .join('') + '</div><div class="picks"><h6>Picked</h6><pre id="picks">—</pre><button id="live">Preview <kbd>P</kbd></button><button id="comment">Comment <kbd>C</kbd></button><button id="report">Report <kbd>R</kbd></button><button id="export">Export <kbd>E</kbd></button><button id="archive">Archive <kbd>A</kbd></button></div>'
// drag a node among its siblings (`selector` = the siblings); `done` reads the new order from the DOM.
// Listeners sit on the document: re-inserting the dragged node would release a pointer capture.
// No preventDefault on pointerdown: it would swallow the click that navigates to the block. A real move (> 4 px) swallows it instead.
const drag = (e, node, selector, done) => {
  const x0 = e.clientX, y0 = e.clientY
  let moved = false
  const move = e => {
    moved ||= Math.hypot(e.clientX - x0, e.clientY - y0) > 4
    if (!moved) return
    node.classList.add('drag')
    const over = document.elementFromPoint(e.clientX, e.clientY)?.closest(selector)
    if (!over || over === node || over.parentElement !== node.parentElement) return
    const r = over.getBoundingClientRect()
    over[e.clientY < r.top + r.height / 2 ? 'before' : 'after'](node)
  }
  const up = () => {
    document.removeEventListener('pointermove', move); document.removeEventListener('pointerup', up); node.classList.remove('drag')
    if (!moved) return
    node.addEventListener('click', e => e.preventDefault(), { once: true, capture: true })
    setTimeout(done) // after the click, which still targets this node
  }
  document.addEventListener('pointermove', move); document.addEventListener('pointerup', up)
}
idx.addEventListener('dragstart', e => e.preventDefault()) // anchors are natively draggable; that would cancel the pointer stream
// headings reorder groups (board layout, where a new pick lands); the Picked list reorders the page itself
for (const h of idx.querySelectorAll('.g:not(.global) > h6')) h.onpointerdown = e => drag(e, h.parentElement, '.idx .g:not(.global)', () => { state.order = [...idx.querySelectorAll('.g')].map(x => x.dataset.g); reorder(); render() })
// a button flashes a word, then gets its label back
const flash = (id, word) => { const b = document.getElementById(id), was = b.innerHTML; b.textContent = word; setTimeout(() => b.innerHTML = was, 1200) }

// ---- element ↔ selector, scoped to a block
const pathTo = el => {
  const v = el.closest('.v'); const p = []
  for (let e = el; e !== v; e = e.parentElement) p.unshift([...e.parentElement.children].indexOf(e) + 1)
  return { v: v.id, path: p }
}
const elOf = n => n.path.reduce((e, i) => e && e.children[i - 1], document.getElementById(n.v))
const excerpt = el => (el.dataset.label || el.innerText).trim().replace(/\s+/g, ' ').slice(0, 50) // data-label names a block that has no words (a framed screen)

// ---- pins: click opens, drag moves onto whatever ends up under the pointer
const place = () => {
  for (const v of blocks) v.querySelectorAll('.pin').forEach(p => p.remove())
  for (const n of state.notes) {
    const el = elOf(n); if (!el) continue
    const v = document.getElementById(n.v), r = el.getBoundingClientRect(), b = v.getBoundingClientRect()
    const pin = document.createElement('button')
    pin.className = 'pin' + (n.done ? ' done' : ''); pin.textContent = 'V'; pin.title = n.text
    pin.style.left = r.left - b.left + r.width * n.x + 'px'
    pin.style.top = r.top - b.top + r.height * n.y + 'px'
    let moved = false
    pin.onpointerdown = e => {
      const p = pin.getBoundingClientRect(), left = parseFloat(pin.style.left), top = parseFloat(pin.style.top)
      const x0 = e.clientX, y0 = e.clientY, gx = x0 - (p.left + p.width / 2), gy = y0 - (p.top + p.height / 2) // grab offset from the pin's centre
      moved = false
      pin.setPointerCapture(e.pointerId)
      pin.onpointermove = e => {
        moved ||= Math.hypot(e.clientX - x0, e.clientY - y0) > 4
        if (moved) { pin.classList.add('drag'); pin.style.left = left + e.clientX - x0 + 'px'; pin.style.top = top + e.clientY - y0 + 'px' }
      }
      pin.onpointerup = e => {
        pin.onpointermove = pin.onpointerup = null
        if (!moved) return
        const x = e.clientX - gx, y = e.clientY - gy, el = targetAt(x, y)
        if (el) { const r = el.getBoundingClientRect(); Object.assign(n, pathTo(el), { x: (x - r.left) / r.width, y: (y - r.top) / r.height }) }
        render()
      }
    }
    pin.onclick = e => { e.stopPropagation(); if (!moved) open(n, pin) } // the document's click handler ran first and closed any popup
    v.append(pin)
  }
}
let popup
const close = () => { popup?.remove(); popup = null }
const dismiss = () => { close(); if (state.notes.some(n => !n.text)) { state.notes = state.notes.filter(n => n.text); render() } }
const open = (n, at) => {
  close()
  popup = document.createElement('div'); popup.className = 'pop'
  popup.innerHTML = `<small>${label(document.getElementById(n.v))} › ${elOf(n).tagName.toLowerCase()} “${excerpt(elOf(n))}”</small><textarea placeholder="comment…"></textarea><div><button data-del title="Delete ⌘⌫">⌫</button><span><button data-arch>${n.done ? 'Reopen' : 'Archive'}</button><button data-ok>Done</button></span></div>`
  const ta = popup.querySelector('textarea'); ta.value = n.text
  const remove = () => { state.notes.splice(state.notes.indexOf(n), 1); close(); render() }
  popup.querySelector('[data-ok]').onclick = () => { n.text = ta.value.trim(); if (!n.text) return remove(); close(); render() }
  popup.querySelector('[data-arch]').onclick = () => { n.text = ta.value.trim() || n.text; n.done = !n.done; close(); render() }
  popup.querySelector('[data-del]').onclick = remove
  popup.onkeydown = e => { if ((e.metaKey || e.ctrlKey) && e.key === 'Backspace') { e.preventDefault(); remove() } }
  popup.onclick = e => e.stopPropagation()
  at.after(popup); popup.style.top = `calc(${at.style.top} + 20px)`
  popup.style.left = Math.max(0, Math.min(parseFloat(at.style.left), at.parentElement.clientWidth - popup.offsetWidth)) + 'px' // stays inside the block: no page-wide overflow
  ta.focus()
}

// ---- comment mode: C toggles, click places, Esc cancels. The target is whatever is under the pointer.
let commenting = false, hovered, mouse = { x: 0, y: 0 }
const targetAt = (x, y) => { const el = document.elementFromPoint(x, y); return el?.closest('.v') && !el.matches('.v, .tags, .tags *, .pin, .pop, .pop *') ? el : null }
const highlight = () => { hovered?.classList.remove('hovered'); hovered = commenting ? targetAt(mouse.x, mouse.y) : null; hovered?.classList.add('hovered') }
const mode = on => { commenting = on; document.body.classList.toggle('commenting', on); document.getElementById('comment').classList.toggle('on', on); highlight() }
document.addEventListener('mousemove', e => { mouse = { x: e.clientX, y: e.clientY }; if (commenting) highlight() }, { passive: true })
document.addEventListener('click', e => {
  if (!commenting) { if (!e.target.closest('.pop')) dismiss(); return }
  const el = targetAt(e.clientX, e.clientY); if (!el) return
  e.preventDefault(); e.stopPropagation()
  const r = el.getBoundingClientRect()
  const n = { ...pathTo(el), x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height, text: '' }
  state.notes.push(n); mode(false); render()
  open(n, [...document.getElementById(n.v).querySelectorAll('.pin')].at(-1))
}, true)

// ---- report · export
const list = ids => ids.map(id => `- ${label(document.getElementById(id))}`).join('\n') || '—'
const report = () => {
  const line = n => `- ${label(document.getElementById(n.v))} › ${elOf(n)?.tagName.toLowerCase()} “${elOf(n) ? excerpt(elOf(n)) : '?'}”: ${n.text}`
  const todo = state.notes.filter(n => !n.done).map(line) // archived stay on the page, not in the report
  return `## Picked, page order\n${list(state.picks)}\n\n## Interesting, not on the homepage\n${list(blocks.map(v => v.id).filter(id => state.stars.includes(id)))}\n\n## Removed\n${list(blocks.map(v => v.id).filter(id => state.hidden.includes(id)))}\n\n## Comments\n${todo.join('\n') || '—'}\n`
}
const copyReport = async () => {
  await navigator.clipboard.writeText(report())
  flash('report', 'Copied')
}
// ---- export: index.html for the picks, copied to the clipboard. Page order is the sidebar order.
// Global groups (logo) become a body class, not a block. The block's root carries the variant id: link target, CSS hook.
// a[data-to="g-leave g-price"] → first picked block of those groups; nothing picked → no link.
const build = () => {
  const block = /^<div class="v" id="([a-z]+-[a-z])"([^>]*)>([\s\S]*?)\n<\/div>$/gm
  const all = ordered().flatMap(id => [...source[id].matchAll(block)].map(([, v, attrs, inner]) => ({ id: v, group: 'g-' + id, global: attrs.includes('data-global'), cta: attrs.match(/data-cta="([^"]*)"/)?.[1], inner })))
  const chosen = state.picks.map(id => all.find(b => b.id === id)).filter(Boolean)
  const target = spec => chosen.find(b => !b.global && spec.split(' ').includes(b.group))?.id
  const render = b => b.inner.replace(/^<span class="tag">[^<]*<\/span>/, '').replace(/^\s*<p class="note">[\s\S]*?<\/p>\n/, '').replace(/^  /gm, '').trim()
    .replace(/^<([a-z]+)(?![^>]*\sid=)/, `<$1 id="${b.id}"`)
    .replace(/<a([^>]*?) data-to="([^"]+)"([^>]*)>([\s\S]*?)<\/a>/g, (m, pre, spec, post, t) => { const id = target(spec); return id ? `<a${pre} href="#${id}"${post}>${t}</a>` : '' })
  const cta = chosen.find(b => b.cta)?.cta // global label for every primary button
  const label = html => cta ? html.replace(/(<a[^>]*\sdata-cta[^>]*>)[^<]*(<\/a>)/g, `$1${cta}$2`) : html
  const bodyClass = chosen.filter(b => b.global).map(b => b.id).join(' ')
  const script = runtime ? `\n  <script type="module" src="${runtime}"></script>` : ''
  const body = `<body id="top"${bodyClass ? ` class="${bodyClass}"` : ''}>\n  <div class="wrap">\n${chosen.filter(b => !b.global).map(b => '    ' + label(render(b)).replace(/\n/g, '\n    ')).join('\n\n')}\n  </div>${script}\n</body>`
  return shell.replace(/<body[\s\S]*<\/body>/, body)
}
const exportPage = async () => {
  await navigator.clipboard.writeText(build())
  flash('export', 'Copied index.html')
}

// ---- render
const render = () => {
  apply()
  document.getElementById('live').innerHTML = (state.live ? 'Board' : 'Preview') + ' <kbd>P</kbd>'
  for (const a of idx.querySelectorAll('a[data-v]')) {
    a.classList.toggle('on', state.picks.includes(a.dataset.v))
    a.classList.toggle('star', state.stars.includes(a.dataset.v))
    a.classList.toggle('hidden', state.hidden.includes(a.dataset.v))
    a.dataset.n = state.notes.filter(n => n.v === a.dataset.v && !n.done).length
  }
  document.getElementById('picks').innerHTML = picked().map(v => `<a href="#${v.id}" data-p="${v.id}"${'global' in v.dataset ? ' class="global"' : ''}>${label(v)}</a>`).join('') || '—'
  for (const a of idx.querySelectorAll('#picks a:not(.global)')) a.onpointerdown = e => drag(e, a, '#picks a:not(.global)', () => { state.picks = [...idx.querySelectorAll('#picks a')].map(a => a.dataset.p); render() })
  place(); spy()
  document.dispatchEvent(new Event('board:render'))
}
// ---- sidebar: folded in live, open on the board; the edge button overrides until the next switch
let folded = false
const fold = on => { folded = on; document.body.classList.toggle('folded', on); document.getElementById('fold').textContent = on ? '›' : '‹'; place() }
document.body.insertAdjacentHTML('beforeend', '<button id="fold" title="sidebar">‹</button>')
document.getElementById('fold').onclick = () => fold(!folded)
// P keeps the current section: the block the spy marks, or the next one still shown on the other side
const toggleLive = () => {
  const cur = idx.querySelector('a[data-v].cur')?.dataset.v
  state.live = !state.live; fold(state.live); render()
  const from = blocks.findIndex(v => v.id === cur)
  const to = from < 0 ? null : blocks.slice(from).find(v => getComputedStyle(v).display !== 'none')
  if (to) to.scrollIntoView(); else scrollTo(0, 0)
}
document.getElementById('live').onclick = toggleLive
document.getElementById('report').onclick = copyReport
document.getElementById('export').onclick = exportPage
const archive = () => { for (const n of state.notes) n.done = true; render() }
document.getElementById('comment').onclick = () => mode(!commenting)
document.getElementById('archive').onclick = archive
const keys = { p: toggleLive, c: () => mode(!commenting), r: copyReport, e: exportPage, a: archive }
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') return mode(false), dismiss()
  if (e.target.matches('textarea, input') || e.metaKey || e.ctrlKey || e.altKey) return
  keys[e.key.toLowerCase()]?.()
})

// ---- tag row: pick · star · remove. One state at a time; remove hides the block, its tag restores it.
const drop = (list, id) => { const i = list.indexOf(id); if (i >= 0) list.splice(i, 1); return i >= 0 }
const clear = id => { drop(state.picks, id); drop(state.stars, id); drop(state.hidden, id) }
for (const t of document.querySelectorAll('.v > .tag')) {
  const v = t.parentElement, id = v.id, row = document.createElement('div'), s = document.createElement('button'), x = document.createElement('button')
  row.className = 'tags'; s.className = 'star'; x.className = 'rm'
  t.onclick = () => {
    if (state.hidden.includes(id)) return
    const was = state.picks.includes(id); clear(id)
    if (!was) { if ('global' in v.dataset) for (const o of v.closest('.group').querySelectorAll('.v')) drop(state.picks, o.id); insertPick(id) }
    render()
  }
  s.onclick = () => { const was = state.stars.includes(id); clear(id); if (!was) state.stars.push(id); render() }
  x.onclick = () => { const was = state.hidden.includes(id); clear(id); if (!was) state.hidden.push(id); render() } // remove ↔ restore
  t.replaceWith(row); row.append(t, s, x)
}

// ---- scroll-spy
const spy = () => {
  const shown = blocks.filter(v => getComputedStyle(v).display !== 'none').sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)
  const atEnd = scrollY + innerHeight >= document.documentElement.scrollHeight - 2
  const cur = atEnd ? shown.at(-1) : shown.findLast(v => v.getBoundingClientRect().top <= innerHeight / 3)
  for (const a of idx.querySelectorAll('a[data-v]')) a.classList.toggle('cur', !!cur && a.dataset.v === cur.id)
  for (const a of idx.querySelectorAll('#picks a')) a.classList.toggle('cur', !!cur && a.getAttribute('href') === '#' + cur.id)
}
addEventListener('scroll', spy, { passive: true })
addEventListener('resize', place)
// pick(id): from a runtime (e.g. T / D keys in design.js); global groups are exclusive
const pick = id => { const v = document.getElementById(id); if (!v) return; clear(id); if ('global' in v.dataset) for (const o of v.closest('.group').querySelectorAll('.v')) drop(state.picks, o.id); insertPick(id); render() }
for (const a of idx.querySelectorAll('.g.global a[data-v]')) a.onclick = e => { e.preventDefault(); pick(a.dataset.v) } // a global's row picks it: its block is hidden in preview
window.board = { state, save, render, pick }
fold(!!state.live)
render()
document.querySelector(location.hash || null)?.scrollIntoView() // blocks arrive after the browser's own anchor jump
