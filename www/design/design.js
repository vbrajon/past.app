const html = document.documentElement
const bar = document.querySelector(".atm-bar")
bar?.addEventListener("click", (e) => {
  const b = e.target.closest("[data-atm]")
  if (!b) return
  const v = b.dataset.atm
  if (v) html.dataset.atm = v
  else delete html.dataset.atm
  for (const x of bar.querySelectorAll("[data-atm]")) x.classList.toggle("on", x === b)
})

document.addEventListener("click", (e) => {
  const act = e.target.closest("[data-act]")?.dataset.act
  const root = e.target.closest("[data-lock]")
  if (!act || !root) return
  if (act === "unlock") root.dataset.lock = "code"
  if (act === "back-lock") root.dataset.lock = "unlock"
})

const pal = document.getElementById("pal")
const q = pal?.querySelector(".q")
q?.addEventListener("input", () => {
  const v = q.value.trim().toLowerCase()
  const hits = [...pal.querySelectorAll("[data-hit]")]
  for (const h of hits) h.hidden = !!(v && !h.textContent.toLowerCase().includes(v))
  for (const g of pal.querySelectorAll("[data-grp]")) {
    let n = g.nextElementSibling
    let any = false
    while (n && !n.matches("[data-grp]")) {
      if (n.matches("[data-hit]") && !n.hidden) any = true
      n = n.nextElementSibling
    }
    g.hidden = !any
  }
  const first = hits.find((h) => !h.hidden)
  for (const h of hits) h.classList.toggle("on", h === first)
})
