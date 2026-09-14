// The Takeout bookmarklet: run on takeout.google.com, where the user is signed in. Every "Download" on the page is
// followed once here (the browser carries the session, the body is dropped after the redirect) and the final,
// signed archive URLs go to `past import` listening on 127.0.0.1:18092. `past import --bookmarklet` prints this
// as a javascript: URL to keep as a bookmark.
(async () => {
  const links = [...new Set([...document.querySelectorAll('a[href*="/takeout/download"]')].map((a) => a.href))]
  if (!links.length) { alert("Past: no Download links on this page. Open your export under Manage exports first."); return }
  const out = [], ask = []
  for (const href of links) {
    try {
      const r = await fetch(href, { credentials: "include" })
      await r.body?.cancel()
      if (/accounts\.google\.com/.test(r.url)) ask.push(href)
      else out.push({ url: r.url, name: r.headers.get("content-disposition")?.match(/filename="?([^";]+)/)?.[1] ?? "" })
    } catch (e) { ask.push(href) }
  }
  if (ask.length) { alert(`Past: Google wants you to confirm (${ask.length} of ${links.length}). Click one Download by hand, then run this again.`); if (!out.length) return }
  try {
    const r = await fetch("http://127.0.0.1:18092/", { method: "POST", mode: "cors", body: JSON.stringify(out) })
    alert(r.ok ? `Past: ${out.length} archive${out.length === 1 ? "" : "s"} handed to past import.` : `Past: past import answered ${r.status}.`)
  } catch (e) { alert("Past: run `past import` in a terminal first, then click this again.") }
})()
