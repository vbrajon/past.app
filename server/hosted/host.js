// Hosted layer for the web app: one palette entry with this account's usage and
// box. Served by worker.ts at /host.js on account hosts only; app.js imports it
// dynamically and a 404 (self-host, or a worker without fleet.ts) registers nothing.
export function host({ apps, drive, render }) {
  let info = null
  let loading = false
  const fmt = (b) => (b >= 1e12 ? `${(b / 1e12).toFixed(2)} TB` : b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.round(b / 1e6)} MB`)
  const load = async () => {
    loading = true
    try { info = await drive.api("/_account"); render() }
    catch { info = null }
    finally { loading = false }
  }
  apps.files.commands = () => {
    if (!drive.token) { info = null; return [] }
    if (!info && !loading) load()
    return info ? [{ name: `Hosted · ${fmt(info.bytes)} on ${info.box}${info.moving ? " · moving" : ""}`, act: "hosted" }] : []
  }
  apps.files.act = (act) => {
    if (act !== "hosted" || !info) return false
    const at = info.at ? new Date(info.at).toLocaleString() : "not yet"
    alert(`${info.handle}\n${fmt(info.bytes)} in ${info.files} objects on ${info.box}\nmeasured ${at}${info.moving ? "\nmoving to another box" : ""}`)
    return true
  }
}
