// The Takeout bookmarklet: run on takeout.google.com, where the user is signed in. Every "Download" on the page is
// followed once here, with the session, the body dropped after the headers: the final, signed archive URL goes to
// `past import` listening on 127.0.0.1:18092, which then reads the zips by Range with no session at all.
// The archive host may refuse a cross-origin read of that redirect (no CORS): fetch rejects before any URL is seen.
// Then the browser downloads the zips itself, right here, one after the other, and `past import ~/Downloads/*.zip`
// takes it from there. Either way the user clicks once. `past import --bookmarklet` prints this as a javascript: URL.
(async () => {
  const links = [...new Set([...document.querySelectorAll('a[href*="/takeout/download"]')].map((a) => a.href))]
  if (!links.length) { alert("Past: no Download links on this page. Open your export under Manage exports first."); return }
  const out = [], confirm = [], opaque = []
  for (const href of links) {
    try {
      const r = await fetch(href) // same-origin: the session rides to takeout.google.com, nothing to the archive host, whose CORS may then be a plain `*`
      await r.body?.cancel()
      if (/accounts\.google\.com/.test(r.url)) confirm.push(href)
      else if (!r.ok) opaque.push(href)
      else out.push({ url: r.url }) // the archive's name is not readable from here (no exposed headers): past import asks the link itself
    } catch { opaque.push(href) } // a redirect this page may not read (no CORS on the archive host), or no network
  }
  if (confirm.length) { alert(`Past: Google wants you to confirm (${confirm.length} of ${links.length}). Click one Download by hand, then run this again.`); return }
  if (out.length) {
    try {
      const r = await fetch("http://127.0.0.1:18092/", { method: "POST", mode: "cors", body: JSON.stringify(out) })
      if (!r.ok) throw new Error(String(r.status))
      alert(`Past: ${out.length} archive${out.length === 1 ? "" : "s"} handed to past import.`)
      return
    } catch { alert("Past: run `past import` in a terminal, then click this again.") }
  }
  if (!opaque.length) return
  alert(`Past: ${opaque.length} archive${opaque.length === 1 ? "" : "s"} downloading in this browser (allow multiple downloads if it asks). When they land: past import ~/Downloads/takeout-*.zip`)
  for (const href of opaque) { const a = Object.assign(document.createElement("a"), { href, download: "" }); document.body.append(a); a.click(); a.remove() }
})()
