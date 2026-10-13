// Signup and the household. Stripe Checkout pays; `/welcome` turns the paid session into an
// account (handle chosen here, where Hetzner says whether it is free) and hands over the claim
// link by redirecting to it. The payer invites from the drive: `/join/<payer>?invite=` is the
// same page for the same `create`. Stripe is the registry: `subscription.metadata.handle`
// finds the account again on a reload, the webhook and the monthly meter. No table.
import { err, esc, fail, statusOf } from "../server/authz"
import { CLAIM_MS, GRACE_MS, handleOf, same, type Env, type Household } from "./account"
import { createAccount, hetzner, rand, removeAccount, type Created, type Hetzner } from "./fleet"
import html from "./signup.html" with { type: "text" }

export type SignupEnv = Env & { HETZNER_TOKEN?: string; STRIPE_KEY?: string; STRIPE_WEBHOOK_SECRET?: string }
type Price = { id: string; recurring: { interval: string; usage_type: string } | null }
type Sub = { id: string; status: string; customer: string; ended_at: number | null; metadata: Record<string, string>; items: { data: { price: Price }[] } }
type Session = { id: string; status: string; subscription: Sub | null }
type Event = { type: string; data: { object: Sub } } // the webhook body, signed by Stripe
const LIVE = ["trialing", "active", "past_due"]
const METER = "storage_tb_months" // one event a month per household: whole terabytes beyond the first
const TB = 2 ** 40

type Stripe = {
  session(id: string): Promise<Session>
  households(status: "live" | "canceled"): Promise<Sub[]>
  adopt(sub: Sub, handle: string): Promise<void>
  portal(customer: string, back: string): Promise<string>
  meter(customer: string, tb: number, month: string): Promise<unknown>
}
// The Stripe API, form-encoded like Stripe wants. Secrets never leave the worker.
function stripe(key: string): Stripe {
  async function api<T>(method: string, path: string, form?: Record<string, string>): Promise<T> {
    const r = await fetch(`https://api.stripe.com/v1${path}`, {
      method,
      headers: { authorization: `Basic ${btoa(`${key}:`)}`, ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
      body: form ? new URLSearchParams(form) : undefined,
    })
    if (!r.ok) throw err(502, `stripe ${method} ${path}: ${r.status} ${await r.text()}`)
    return r.json() as Promise<T>
  }
  return {
    session: (id: string) => api<Session>("GET", `/checkout/sessions/${encodeURIComponent(id)}?expand[]=subscription`),
    // Every subscription that pays (or paid) for an account; the Stripe account also bills other products.
    async households(status: "live" | "canceled"): Promise<Sub[]> {
      const out: Sub[] = []
      for (let after = ""; ;) {
        const page = await api<{ data: Sub[]; has_more: boolean }>("GET", `/subscriptions?status=${status === "live" ? "all" : "canceled"}&limit=100${after && `&starting_after=${after}`}`)
        out.push(...page.data.filter((s) => s.metadata.handle && (status === "canceled" || LIVE.includes(s.status))))
        if (!page.has_more) return out
        after = page.data.at(-1)!.id
      }
    },
    // The account this subscription pays for, and the metered line (`storage-tb-<interval>`) its overage bills on.
    async adopt(sub: Sub, handle: string): Promise<void> {
      await api("POST", `/subscriptions/${sub.id}`, { "metadata[handle]": handle })
      const interval = sub.items.data.find((i) => i.price.recurring?.usage_type === "licensed")?.price.recurring?.interval ?? "month"
      const price = (await api<{ data: Price[] }>("GET", `/prices?lookup_keys[]=storage-tb-${interval}&active=true`)).data[0]
      if (!price) throw err(502, `stripe: no price storage-tb-${interval}`)
      if (!sub.items.data.some((i) => i.price.id === price.id)) await api("POST", "/subscription_items", { subscription: sub.id, price: price.id })
    },
    portal: async (customer: string, back: string) => (await api<{ url: string }>("POST", "/billing_portal/sessions", { customer, return_url: back })).url,
    // Idempotent per household and month: Stripe drops a repeated identifier.
    meter: (customer: string, tb: number, month: string) => api("POST", "/billing/meter_events", { event_name: METER, identifier: `${customer}-${month}`, "payload[stripe_customer_id]": customer, "payload[value]": String(tb) }),
  }
}

// `Stripe-Signature: t=<unix>,v1=<hmac>`; the MAC covers `<t>.<body>`, five minutes of skew.
async function signed(req: Request, body: string, secret: string): Promise<boolean> {
  const sig = req.headers.get("stripe-signature") ?? ""
  const t = sig.match(/(?:^|,)t=(\d+)/)?.[1]
  if (!t || Math.abs(Date.now() / 1000 - Number(t)) > 300) return false
  const key = await crypto.subtle.importKey("raw", Buffer.from(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  const mac = Buffer.from(await crypto.subtle.sign("HMAC", key, Buffer.from(`${t}.${body}`))).toString("hex")
  return [...sig.matchAll(/(?:^|,)v1=([0-9a-f]+)/g)].some((m) => same(m[1]!, mac))
}

function page(status: number, title: string, body: string): Response {
  return new Response(html.replaceAll("{{title}}", esc(title)).replace("{{body}}", body), { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } })
}
// The one form: pick a handle. `hidden` carries the proof of entry (session or invite) along; `typed` stays in the
// field after a refusal, the reason under it.
function form(hidden: Record<string, string>, lead: string, typed = "", error = "", status = 200): Response {
  const inputs = Object.entries(hidden).map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join("")
  return page(status, "Choose your address", `<form method="post">${inputs}
    <p>${esc(lead)}</p>
    <label class="addr"><span>past.app/</span><input name="handle" value="${esc(typed)}" placeholder="you" maxlength="32" autocapitalize="none" autocomplete="off" autocorrect="off" spellcheck="false" enterkeyhint="go" required autofocus></label>
    <div class="err" role="alert">${esc(error)}</div>
    <button class="go">Create my drive</button></form>`)
}
// An account already exists for this proof: back into it while unclaimed, else it is someone's drive. The fragment the
// invitation carried (`#give=`: files given with it, apps/transfer.js) never reaches this server: a redirect keeps it,
// and on this page the link takes it along — a give one goes there at once, its take resumes in the drive.
async function again(env: Env, handle: string): Promise<Response> {
  const token = rand(24)
  if (await env.AUTHZ.get(env.AUTHZ.idFromName(handle)).reclaim(token)) return Response.redirect(`https://${env.APEX}/${handle}/?claim=${token}`, 303)
  return page(200, "Already set up", `<p>This drive has its passkey. Unlock it on the device that created it, or use its recovery code.</p><a class="go" id="open" href="https://${env.APEX}/${esc(handle)}/">Open past.app/${esc(handle)}</a>
    <script>{ const a = document.getElementById("open"); a.href += location.hash; if (location.hash.startsWith("#give=")) location.replace(a.href) }</script>`)
}
// Handle from the form, or the form again saying why not; then the account (`pick`: a box, or an account whose box
// to share), or the form again with what went wrong — the address still typed.
async function create(env: Env, hz: Hetzner, hidden: Record<string, string>, lead: string, wanted: string, done: (handle: string) => Promise<void>, pick?: number | string): Promise<Response> {
  const typed = wanted.trim().toLowerCase()
  const handle = handleOf(`/${typed}`)
  if (!handle) return form(hidden, lead, typed, typed ? `past.app/${typed} cannot be an address: lowercase letters, digits and dashes, 32 at most.` : "Pick an address.", 400)
  let created: Created
  try { created = await createAccount(env, hz, handle, pick) }
  catch (e) {
    if (statusOf(e) === 409) return form(hidden, lead, handle, `past.app/${handle} is taken. Another?`, 409)
    console.error(`create ${handle}: ${e instanceof Error ? e.message : e}`) // journalctl -u past: what the box said
    return form(hidden, lead, handle, `past.app/${handle} could not be made just now. Try again in a minute.`, statusOf(e))
  }
  await done(handle)
  return Response.redirect(created.url, 303)
}

// `/welcome?session_id=`: the paid Checkout session is the ticket. Its subscription remembers the handle.
async function welcome(env: SignupEnv, hz: Hetzner, st: Stripe, req: Request, url: URL): Promise<Response> {
  const body = req.method === "POST" ? new URLSearchParams(await req.text()) : url.searchParams
  const id = body.get("session_id") ?? ""
  if (!/^cs_\w+$/.test(id)) return page(400, "No session", `<p>This page follows a Stripe checkout.</p><a class="go" href="/">Back to the site</a>`)
  const s = await st.session(id)
  const sub = s.subscription
  if (s.status !== "complete" || !sub || !LIVE.includes(sub.status)) return page(402, "Payment not complete", `<p>Stripe has not confirmed this checkout.</p><a class="go" href="/">Back to the site</a>`)
  if (sub.metadata.handle) return again(env, sub.metadata.handle)
  const lead = "Your drive lives at this address. You pick it once."
  if (req.method !== "POST") return form({ session_id: id }, lead)
  return create(env, hz, { session_id: id }, lead, body.get("handle") ?? "", async (handle) => {
    await env.AUTHZ.get(env.AUTHZ.idFromName(handle)).setPlan({ sub: sub.id, customer: sub.customer })
    await st.adopt(sub, handle)
  })
}

// `/join/<payer>?invite=`: the payer's link is the ticket. The payer's account remembers who took it. The member
// lives on the payer's box: a household hands files around (take.ts), and only a move within one box is free.
async function join(env: SignupEnv, hz: Hetzner, req: Request, url: URL): Promise<Response> {
  const payer = handleOf(`/${url.pathname.split("/")[2] ?? ""}`)
  const body = req.method === "POST" ? new URLSearchParams(await req.text()) : url.searchParams
  const token = body.get("invite") ?? ""
  const host = payer ? env.AUTHZ.get(env.AUTHZ.idFromName(payer)) : null
  const inv = host && /^[\w-]{32}$/.test(token) ? (await host.household()).invites[token] : undefined
  if (!inv || !payer) return page(401, "Not an invitation", `<p>This link is not one of ours, or it was withdrawn. Ask for another.</p>`)
  if (inv.handle) return again(env, inv.handle)
  if (Date.now() - inv.at > CLAIM_MS) return page(410, "Invitation expired", `<p>Links last seven days. Ask ${esc(payer)} for another.</p>`)
  const lead = `${payer} invited you to Past. Your drive lives at this address. You pick it once.`
  if (req.method !== "POST") return form({ invite: token }, lead)
  return create(env, hz, { invite: token }, lead, body.get("handle") ?? "", async (handle) => {
    await host!.joined(token, handle)
    await env.AUTHZ.get(env.AUTHZ.idFromName(handle)).adopt(payer)
  }, payer)
}

// The payer and everyone on the plan go together; the members first, so no drive outlives its payer.
async function dissolve(env: Env, hz: Hetzner, payer: string, forget: (handle: string) => void): Promise<void> {
  const hh = await env.AUTHZ.get(env.AUTHZ.idFromName(payer)).household()
  for (const m of [...hh.members, payer]) await removeAccount(env, hz, m, forget).catch((e) => { if (statusOf(e) !== 404) throw e })
}

// `POST /stripe`: the subscription ended (trial without a card, cancellation, dunning gave up) → the household
// turns read-only at once; `reap` drops it GRACE_MS later.
async function webhook(env: SignupEnv, req: Request): Promise<Response> {
  const body = await req.text()
  if (!env.STRIPE_WEBHOOK_SECRET || !(await signed(req, body, env.STRIPE_WEBHOOK_SECRET))) throw err(401, "bad signature")
  const ev: Event = JSON.parse(body)
  const handle = handleOf(`/${ev.data.object.metadata?.handle ?? ""}`)
  if (ev.type === "customer.subscription.deleted" && handle) {
    const at = (ev.data.object.ended_at ?? Date.now() / 1000) * 1000
    const payer = env.AUTHZ.get(env.AUTHZ.idFromName(handle))
    for (const h of [handle, ...(await payer.household()).members]) await env.AUTHZ.get(env.AUTHZ.idFromName(h)).end(at)
  }
  return Response.json({ received: true })
}

// What the members sheet paints. A member sees who pays; a payer (or an operator-made account) sees the household.
// `fresh`: every drive walked now, not the day's cached figure — the user asked to measure. `clean`: the owner's
// Clean up, on their own drive only (account.ts `usage`). Only one's own drive comes with its `parts` (the page sizes
// its own objects with them); another's is a figure. Each member comes with the invitations it took and how far it
// took what this account gave it (account.ts `Take`): the page finds the give link by its invitation and sends it again.
async function members(env: SignupEnv, hh: Household, handle: string, fresh: boolean, clean: boolean): Promise<Response> {
  const mine = env.AUTHZ.get(env.AUTHZ.idFromName(handle))
  if (hh.payer) return Response.json({ payer: hh.payer, usage: await mine.usage(fresh, clean).catch(() => null) }) // a member sees who pays and their own drive, nobody else's
  const people = await Promise.all([handle, ...hh.members].map(async (h) => {
    const a = env.AUTHZ.get(env.AUTHZ.idFromName(h))
    const u = await a.usage(fresh, clean && h === handle).catch(() => null)
    const t = h === handle ? null : await a.takeStatus()
    const take = t?.from === handle ? { sid: t.sid, total: t.total, moved: t.moved, missing: t.missing, taken: t.taken ?? null, error: t.error ?? null } : null
    const invites = Object.entries(hh.invites).filter(([, i]) => i.handle === h).map(([token]) => token)
    return { handle: h, usage: u && h !== handle ? { ...u, parts: undefined } : u, claimed: (await a.claim()) === null, invites, take }
  }))
  const invites = Object.entries(hh.invites).filter(([, i]) => !i.handle && Date.now() - i.at <= CLAIM_MS).map(([token, i]) => ({ url: `https://${env.APEX}/join/${handle}?invite=${token}`, at: i.at }))
  return Response.json({ plan: !!hh.plan, ended: hh.ended, members: people, invites })
}

// Owner routes under `/<handle>/…`: a live session of that account, checked by its DO.
async function household(env: SignupEnv, hz: Hetzner, st: Stripe | null, req: Request, handle: string, rest: string, forget: (handle: string) => void): Promise<Response> {
  const authz = env.AUTHZ.get(env.AUTHZ.idFromName(handle))
  if (!(await authz.owner(req.headers.get("authorization") ?? ""))) throw err(401, "session required")
  const hh = await authz.household()
  const [, route, arg] = rest.split("/")
  if (req.method === "GET" && route === "members" && !arg) { const q = new URL(req.url).searchParams; return members(env, hh, handle, q.get("fresh") === "1", q.get("clean") === "1") }
  if (hh.payer) throw err(403, `${hh.payer} pays for this account`)
  if (req.method === "POST" && route === "invite") {
    const token = rand(24)
    if (!(await authz.invite(token))) throw err(409, "the plan is full")
    return Response.json({ url: `https://${env.APEX}/join/${handle}?invite=${token}`, at: Date.now() })
  }
  if (req.method === "DELETE" && route === "members" && arg) {
    if (!hh.members.includes(arg)) throw err(404, "not a member")
    // A sub-account already gone (a remove that stopped half way) still leaves the household.
    await removeAccount(env, hz, arg, forget).catch((e) => { if (statusOf(e) !== 404) throw e })
    await authz.drop(arg)
    return Response.json({ handle: arg })
  }
  if (req.method === "POST" && route === "billing") {
    if (!hh.plan || !st) throw err(404, "no subscription")
    return Response.json({ url: await st.portal(hh.plan.customer, `https://${env.APEX}/${handle}/`) })
  }
  throw err(404, "no such route")
}

// Apex: `/welcome`, `/join/<payer>`, `/stripe`. Under a handle: `/members`, `/invite`, `/billing`.
export async function signup(req: Request, env: Env, url: URL, forget: (handle: string) => void, handle?: string, rest?: string): Promise<Response> {
  const se = env as SignupEnv // vars and secrets: main.ts VARS and /etc/past/env
  if (!se.HETZNER_TOKEN) return Response.json({ error: "HETZNER_TOKEN not set" }, { status: 503 })
  const hz = hetzner(se.HETZNER_TOKEN)
  const st = se.STRIPE_KEY ? stripe(se.STRIPE_KEY) : null
  try {
    if (handle && rest) return await household(se, hz, st, req, handle, rest, forget)
    const [, top] = url.pathname.split("/")
    if (top === "join") return await join(se, hz, req, url)
    if (top === "stripe" && req.method === "POST") return await webhook(se, req)
    if (!st) throw err(503, "STRIPE_KEY not set")
    if (top === "welcome") return await welcome(se, hz, st, req, url)
    throw err(404, "no such route")
  } catch (e) { return fail(e) }
}

// Monthly: whole terabytes beyond the first, payer and members together, one meter event per household.
export async function meter(env: Env): Promise<void> {
  const se = env as SignupEnv
  if (!se.STRIPE_KEY) return
  const st = stripe(se.STRIPE_KEY)
  const month = new Date().toISOString().slice(0, 7)
  for (const sub of await st.households("live")) {
    const payer = env.AUTHZ.get(env.AUTHZ.idFromName(sub.metadata.handle!))
    const hh = await payer.household()
    let bytes = 0
    for (const h of [sub.metadata.handle!, ...hh.members]) bytes += (await env.AUTHZ.get(env.AUTHZ.idFromName(h)).usage().catch(() => null))?.bytes ?? 0
    const tb = Math.max(0, Math.ceil(bytes / TB) - 1)
    if (tb) await st.meter(sub.customer, tb, month)
  }
}

// Daily: households whose subscription ended GRACE_MS ago are dropped — members first, then the payer.
export async function reap(env: Env): Promise<void> {
  const se = env as SignupEnv
  if (!se.STRIPE_KEY || !se.HETZNER_TOKEN) return
  const st = stripe(se.STRIPE_KEY)
  const hz = hetzner(se.HETZNER_TOKEN)
  for (const sub of await st.households("canceled")) {
    const handle = sub.metadata.handle!
    if (!sub.ended_at || Date.now() - sub.ended_at * 1000 < GRACE_MS) continue
    if (!(await env.AUTHZ.get(env.AUTHZ.idFromName(handle)).route(handle))) continue // gone already
    await dissolve(env, hz, handle, () => {})
  }
}
