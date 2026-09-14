// The Takeout bookmarklet: run on the export's page (Manage exports › the export), where the Download buttons are
// `<a href="takeout/download?j=…&i=N&user=…" aria-label="Download part N of M[ again]">`. Each link answers only from
// this browser, after a sign-in redirect the page may not read (observed: accounts.google.com/ServiceLogin, no CORS):
// no URL the CLI could fetch. So the browser downloads them, in part order, from the part asked; `past import --plan`
// on the landed zips then says what the drive still lacks. `past import --bookmarklet` prints this as a javascript: URL.
(() => {
  const parts = [...document.querySelectorAll("a[href]")].filter((a) => /takeout\/download/.test(a.getAttribute("href") ?? ""))
    .map((a) => ({ i: Number(new URL(a.href).searchParams.get("i")), href: a.href, again: /again/i.test(a.getAttribute("aria-label") ?? "") }))
    .sort((a, b) => a.i - b.i)
  if (!parts.length) { alert("Past: no Download buttons on this page. Open your export under Manage exports first."); return }
  const first = parts.find((p) => !p.again)
  const from = prompt(`Past: ${parts.length} parts. Download from part (1-${parts.length}; ${first ? `${first.i + 1} is the first never downloaded` : "all were downloaded once"}), and how many:`, `${(first?.i ?? 0) + 1} 10`)
  if (!from) return
  const [start, count] = from.split(/[\s,]+/).map(Number)
  const batch = parts.filter((p) => p.i + 1 >= start).slice(0, count || 10)
  if (!batch.length) { alert("Past: nothing in that range."); return }
  // One click per part, a second apart: Chrome asks once to allow multiple downloads, then takes them all.
  batch.forEach((p, n) => setTimeout(() => { const a = Object.assign(document.createElement("a"), { href: p.href, download: "" }); document.body.append(a); a.click(); a.remove() }, n * 1000))
  alert(`Past: downloading parts ${batch[0].i + 1} to ${batch[batch.length - 1].i + 1} (allow multiple downloads if asked). When they land:\n\n  past import --plan ~/Downloads/takeout-*.zip\n  past import --no-videos ~/Downloads/takeout-*.zip`)
})()
