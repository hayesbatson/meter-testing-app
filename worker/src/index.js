/* MTA Requests: the small service behind the customer meter request form.
   The customer's form (request.html on GitHub Pages) calls it; it reads and saves that one request
   in the SharePoint list "MTA Requests" with an app permission limited to the Meter Testing App site (Sites.Selected).
   Secrets/settings come from Cloudflare: TENANT_ID, CLIENT_ID, CLIENT_SECRET, SITE (host:path), ALLOWED_ORIGIN. */

import { handleQbo, verifyUser } from "./qbo.js";
import { transcribe } from "./voicemail.js";
import { handleShip } from "./ship.js";
import { readPo } from "./poread.js";

const LIST_NAME = "MTA Requests";
const MAX_BODY = 200_000;      // bytes
const MAX_METER_ROWS = 100;
const MAX_QTY = 2000;
const STR = 500, LONG = 4000;  // max string lengths
const MAX_FILE = 10 * 1024 * 1024; // certificate uploads: 10 MB each
const MAX_FILES = 10;              // per request
const FILE_TYPES = { "application/pdf": "pdf", "image/jpeg": "jpg", "image/png": "png", "image/heic": "heic", "image/heif": "heif" };
const INDUSTRIES = ["Municipality / utility", "Industrial / commercial", "Distributor / reseller", "Utility contractor", "Submeter company", "Manufactured home park", "Other"];

let tokenCache = { value: "", exp: 0 };
let ids = { site: "", list: "" };

export default {
  async fetch(req, env) {
    const origin = req.headers.get("Origin") || "";
    const allowed = (env.ALLOWED_ORIGIN || "https://hayesbatson.github.io").split(",").map(s => s.trim());
    const cors = {
      "Access-Control-Allow-Origin": allowed.includes(origin) ? origin : allowed[0],
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization, X-File-Name, X-File-Kind",
      "Access-Control-Max-Age": "86400",
      "Vary": "Origin",
    };
    const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" } });
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

    const url = new URL(req.url);
    if (url.pathname === "/" || url.pathname === "/health") return json({ ok: true, service: "MTA Requests" });
    if (url.pathname === "/diag") return json(await diag(env));
    if (url.pathname === "/ai/transcribe") {
      try { return await transcribe(req, env, json, verifyUser); }
      catch (e) { return json({ error: "Couldn't transcribe the voicemail. Try again in a minute." }, 502); }
    }
    if (url.pathname === "/ai/po") {
      try { return await readPo(req, env, json, verifyUser); }
      catch (e) { console.error(JSON.stringify({ ai: "po-read-failed", message: e.message })); return json({ error: "Couldn't read the PO. Try again in a minute." }, 502); }
    }
    if (url.pathname.startsWith("/ship/")) {
      try { return await handleShip(req, env, url, json, verifyUser); }
      catch (e) { return json({ error: "Couldn't reach the carrier. Try again in a minute." }, 502); }
    }
    if (url.pathname.startsWith("/qbo/")) {
      try { return await handleQbo(req, env, G(env), url, json); }
      catch (e) { return json({ error: "Something went wrong reaching QuickBooks. Try again in a minute." }, 502); }
    }
    const em = url.pathname.match(/^\/e\/(\d{1,9})\.([A-Za-z0-9_-]{20,64})(\/file)?$/);
    if (em) {
      try { return await estimatePage(req, env, json, em); }
      catch (e) { console.error(JSON.stringify({ est: "page-failed", message: e.message })); return json({ error: "Something went wrong. Please try again in a minute, or call Mid America Meter at 763-478-8041." }, 502); }
    }
    const m = url.pathname.match(/^\/r\/(\d{1,9})\.([A-Za-z0-9_-]{20,64})(\/file)?$/);
    if (!m) return json({ error: "Not found" }, 404);
    const [, itemId, token, isFile] = m;

    try {
      const item = await getItem(env, itemId);
      const data = item && safeParse(item.fields && item.fields.Data);
      if (!data || !data.token || !sameToken(data.token, token)) return json({ error: "This link isn't valid. Ask Mid America Meter for a new one." }, 404);
      if (data.status === "cancelled") return json({ error: "This request was cancelled. Contact Mid America Meter if you still need to send meters." }, 410);
      const expired = data.expires && Date.now() > data.expires;

      if (isFile) {
        if (req.method !== "POST") return json({ error: "Not allowed" }, 405);
        if (expired || data.status === "converted" || (data.kind !== "service" && !data.newCustomer)) return json({ error: "Files can't be added to this request." }, 409);
        return await uploadFile(env, req, itemId, json);
      }
      if (req.method === "GET") return json(publicView(data, itemId, expired));

      if (req.method === "POST") {
        if (expired) return json({ error: "This link has expired. Ask Mid America Meter for a new one." }, 410);
        if (data.status === "converted") return json({ error: "Mid America Meter has already received this request, so it can't be changed here. Please call or email them with any changes." }, 409);
        const text = await req.text();
        if (text.length > MAX_BODY) return json({ error: "That's too much information for one request. Split it into two, or contact Mid America Meter." }, 413);
        const sub = cleanSubmission(safeParse(text), data, itemId);
        if (!sub) return json({ error: "Some of the information couldn't be read. Check the form and try again." }, 400);
        if (data.kind !== "setup" && !sub.meters.length) return json({ error: "Add at least one meter." }, 400);
        if (data.kind === "setup") sub.meters = [];
        const now = Date.now();
        const next = { ...data, status: "submitted", submission: sub, submittedAt: now, firstSubmittedAt: data.firstSubmittedAt || now, submitCount: (data.submitCount || 0) + 1 };
        await patchItem(env, itemId, { Data: JSON.stringify(next), Status: "Submitted", Customer: (sub.company || data.customer || "").slice(0, 255) });
        return json({ ok: true, view: publicView(next, itemId, false) });
      }
      return json({ error: "Not allowed" }, 405);
    } catch (e) {
      return json({ error: "Something went wrong saving your request. Please try again in a minute, or contact Mid America Meter." }, 502);
    }
  },
};

/* ---------- online estimate acceptance: accept.html#e=<id>.<token>&api=<host> ----------
   The app puts est.accept = {token, issuedAt, expires} on a product estimate when it emails it (30 days, extendable in the app).
   The customer sees the estimate, can attach their PO, and accepts with their name. We set the estimate Accepted and est.online = {...};
   the app (next time Connor or Hayes has it open) turns it into an order, emails the shop and the customer's confirmation. */
const SALES_FROM = "sales@midamericameter.com";
async function estimatePage(req, env, json, [, itemId, token, isFile]) {
  const item = await getItem(env, itemId);
  const data = item && safeParse(item.fields && item.fields.Data);
  const est = data && data.est; const acc = est && est.accept;
  if (!data || data.kind !== "sale" || !acc || !acc.token || !sameToken(acc.token, token)) return json({ error: "This link isn't valid. Ask Mid America Meter for a new one." }, 404);
  const expired = !!acc.expires && Date.now() > acc.expires;
  if (isFile) {
    if (req.method !== "POST") return json({ error: "Not allowed" }, 405);
    if (expired || est.status !== "Pending") return json({ error: "Files can't be added to this estimate any more." }, 409);
    return await uploadFile(env, req, itemId, json);
  }
  if (req.method === "GET") return json(estView(data, itemId, expired));
  if (req.method !== "POST") return json({ error: "Not allowed" }, 405);
  const text = await req.text(); if (text.length > 20000) return json({ error: "Too much information." }, 413);
  const b = safeParse(text) || {};
  const name = s(b.name, 120), email = s(b.email, 200), title = s(b.title, 120), po = s(b.po, 80), note = s(b.note, LONG);
  if (!name) return json({ error: "Enter your name." }, 400);
  if (!b.agree) return json({ error: "Tick the box to accept the estimate." }, 400);
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json({ error: "Check the email address." }, 400);
  if (expired) return json({ error: "This link has expired. Ask Mid America Meter for a new one." }, 410);
  // re-read so a PO uploaded a moment ago is kept
  const fresh = safeParse(((await getItem(env, itemId)) || {}).fields?.Data) || data;
  const e = fresh.est;
  if (e.status !== "Pending") return json({ error: e.status === "Accepted" ? "This estimate has already been accepted. Thank you!" : "This estimate is no longer open. Please contact Mid America Meter.", view: estView(fresh, itemId, false) }, 409);
  const now = Date.now();
  const files = (fresh.files || []).filter(f => f.at >= (acc.issuedAt || 0) && String(f.path || "").startsWith(`requests/R${itemId}/`)).map(f => ({ name: f.name, path: f.path }));
  const online = { at: now, name, title, email, po, note, files };
  const next = { ...fresh, po: fresh.po || po, est: { ...e, status: "Accepted", statusAt: now, statusBy: `${name} (online)`, online } };
  // the customer's confirmation email (needs the app's Mail.Send permission; otherwise the app sends it)
  const to = [...new Set([email, fresh.email].filter(x => /@/.test(x || "")))];
  if (to.length) {
    try {
      await graph(env, `/users/${encodeURIComponent(SALES_FROM)}/sendMail`, { method: "POST", json: { message: { subject: `Thank you: estimate ${e.num} accepted`, body: { contentType: "Text", content: confirmText(next, name) }, toRecipients: to.map(a => ({ emailAddress: { address: a } })) }, saveToSentItems: true } });
      next.est.online.mailed = now;
    } catch (x) { console.log(JSON.stringify({ est: "confirm-mail-skipped", why: x.message })); }
  }
  await patchItem(env, itemId, { Data: JSON.stringify(next) });
  console.log(JSON.stringify({ est: "accepted-online", id: itemId, num: e.num, by: name }));
  return json({ ok: true, view: estView(next, itemId, false) });
}
function estMoney(v) { return "$" + (Math.round((Number(v) || 0) * 100) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
function estCalc(e) {
  const lines = (e.lines || []).filter(l => l.name || l.itemId).map(l => ({ name: s(l.name, 200), desc: s(l.desc, 500), qty: Number(l.qty) || 0, price: Number(l.price) || 0, amount: Math.round((Number(l.qty) || 0) * (Number(l.price) || 0) * 100) / 100 }));
  const items = lines.reduce((a, l) => a + l.amount, 0);
  const sh = e.ship || {}; const c = Number(sh.charge) || 0;
  const ship = c > 0 ? (/^Echo\b/i.test(String(sh.carrier || "")) ? c : c + (sh.handling === undefined || sh.handling === "" || sh.handling === null ? (e.accept && e.accept.handling != null ? Number(e.accept.handling) || 0 : 5) : Number(sh.handling) || 0)) : 0;
  return { lines, items: Math.round(items * 100) / 100, ship: Math.round(ship * 100) / 100, total: Math.round((items + ship) * 100) / 100 };
}
function estView(d, itemId, expired) {
  const e = d.est || {}; const c = estCalc(e); const o = e.online || null;
  return { num: e.num, customer: d.customer || "", contact: d.contact || "", email: d.email || "", po: d.po || "", date: e.createdAt || null, sentAt: e.sentAt || null,
    lines: c.lines, items: c.items, shipping: c.ship, total: c.total, taxNote: e.tax ? "Sales tax will be added to the invoice." : "Prices do not include sales tax.",
    shipTo: e.shipTo || "", delivery: e.delivery || "ship", message: e.note || "", status: e.status === "Accepted" ? "accepted" : e.status === "Pending" ? (expired ? "expired" : "open") : "closed",
    expires: (e.accept && e.accept.expires) || null, accepted: o ? { at: o.at, name: o.name, po: o.po } : (e.status === "Accepted" ? { at: e.statusAt || null, name: "", po: d.po || "" } : null),
    schedule: Array.isArray(e.schedule) ? e.schedule.map(x => ({ date: x.date, qtys: x.qtys })) : [], shipOn: e.shipOn || "", leadTime: e.leadTime || "", eta: e.eta || "", note: String(e.note || "").slice(0, 2000),
    files: (d.files || []).filter(f => f.at >= ((e.accept && e.accept.issuedAt) || 0)).map(f => ({ name: f.name })) };
}
function confirmText(d, name) {
  const e = d.est; const c = estCalc(e);
  return `Hello ${name},\n\nThank you. We've received your approval of estimate ${e.num}${d.po ? ` (PO ${d.po})` : ""} for ${estMoney(c.total)}.\n\n${c.lines.map(l => `  ${l.qty} x ${l.name}: ${estMoney(l.amount)}`).join("\n")}${c.ship ? `\n  Shipping: ${estMoney(c.ship)}` : ""}\n\nWe'll let you know when it ships. If you have any questions, reply to this email or call us at 763-478-8041.\n\nThank you for your business,\n\nMid America Meter LLC\n1985 County Road 90, Suite 200, Maple Plain, MN 55359\n${SALES_FROM} · 763-478-8041`;
}

/* only what the customer should see: what MAM pre-filled and what they sent */
function publicView(d, itemId, expired) {
  return {
    ref: "SA" + itemId,
    kind: d.kind === "setup" ? "setup" : "service",
    status: d.status === "converted" ? "received" : d.status,
    expired: !!expired,
    expires: d.expires || null,
    submittedAt: d.submittedAt || null,
    prefill: {
      company: d.customer || "", contact: d.contact || "", email: d.email || "", phone: d.phone || "", po: d.po || "",
      billTo: d.billTo || null, shipTo: d.shipTo || null, message: d.messageToCustomer || "",
      newCustomer: !!d.newCustomer,
      meters: Array.isArray(d.prefillMeters) ? d.prefillMeters.slice(0, MAX_METER_ROWS) : [],
    },
    submission: d.submission || null,
  };
}

const s = (v, n = STR) => String(v == null ? "" : v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "").trim().slice(0, n);
function addr(a) {
  if (!a || typeof a !== "object") return null;
  const o = { company: s(a.company), attn: s(a.attn), street1: s(a.street1), street2: s(a.street2), city: s(a.city), state: s(a.state, 20), zip: s(a.zip, 20) };
  return Object.values(o).some(Boolean) ? o : null;
}
/* new-customer account details (only for requests MAM marked as a new customer) */
function cleanNewCust(x, data, itemId) {
  if (!data.newCustomer || !x || typeof x !== "object") return null;
  const em = v => { const t = s(v, 200); return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(t) ? t : ""; };
  const known = new Map((data.files || []).map(f => [f.path, f]));
  const certs = (Array.isArray(x.certs) ? x.certs : []).map(f => known.get(f && f.path)).filter(Boolean).slice(0, MAX_FILES);
  const net30 = !!x.net30;
  const refs = (Array.isArray(x.refs) ? x.refs : []).slice(0, 3).map(r => ({ company: s(r && r.company), contact: s(r && r.contact), phone: s(r && r.phone, 60), email: em(r && r.email) }));
  return {
    apName: s(x.apName), apPhone: s(x.apPhone, 60), apEmail: em(x.apEmail),
    industry: INDUSTRIES.includes(x.industry) ? x.industry : "", industryOther: s(x.industryOther, 200),
    taxExempt: !!x.taxExempt, exemptNo: x.taxExempt ? s(x.exemptNo, 100) : "", certs: x.taxExempt ? certs : [],
    net30,
    refs: net30 ? refs : [],
    bank: net30 ? { name: s(x.bank && x.bank.name), contact: s(x.bank && x.bank.contact), phone: s(x.bank && x.bank.phone, 60) } : null,
    signer: net30 ? { name: s(x.signer && x.signer.name), title: s(x.signer && x.signer.title) } : null,
    authorized: net30 && !!x.authorized,
  };
}
async function uploadFile(env, req, itemId, json) {
  const type = String(req.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
  const ext = FILE_TYPES[type];
  if (!ext) return json({ error: "Upload a PDF or a photo (JPG, PNG or HEIC)." }, 415);
  const len = Number(req.headers.get("Content-Length") || 0);
  if (len > MAX_FILE) return json({ error: "That file is larger than 10 MB." }, 413);
  const body = await req.arrayBuffer();
  if (!body.byteLength) return json({ error: "That file is empty." }, 400);
  if (body.byteLength > MAX_FILE) return json({ error: "That file is larger than 10 MB." }, 413);
  // re-read the request so a second upload never overwrites the first one's record
  const item = await getItem(env, itemId);
  const data = safeParse(item && item.fields && item.fields.Data) || {};
  const files = Array.isArray(data.files) ? data.files : [];
  if (files.length >= MAX_FILES) return json({ error: `You can upload up to ${MAX_FILES} files.` }, 409);
  let raw = "";
  try { raw = decodeURIComponent(req.headers.get("X-File-Name") || ""); } catch (e) {}
  const isPo = String(req.headers.get("X-File-Kind") || "").toLowerCase() === "po";
  const base = raw.replace(/\.[A-Za-z0-9]{1,5}$/, "").replace(/[^A-Za-z0-9 _.-]+/g, "").replace(/\.{2,}/g, ".").replace(/^[\s.]+|[\s.]+$/g, "").slice(0, 60) || (isPo ? "PO" : "certificate");
  const name = `${new Date().toISOString().slice(0, 10)} ${isPo ? "PO " : ""}${base} ${files.length + 1}.${ext}`;
  const path = `requests/R${itemId}/${name}`;
  const { site } = await resolveIds(env);
  const r = await fetch(`https://graph.microsoft.com/v1.0/sites/${site}/drive/root:/MeterTestingApp/${path.split("/").map(encodeURIComponent).join("/")}:/content?@microsoft.graph.conflictBehavior=rename`, {
    method: "PUT", headers: { Authorization: "Bearer " + await appToken(env), "Content-Type": type }, body,
  });
  if (!r.ok) throw new Error("upload " + r.status);
  const j = await r.json();
  const f = { name: j.name || name, path, size: body.byteLength, type, url: j.webUrl || "", at: Date.now() };
  await patchItem(env, itemId, { Data: JSON.stringify({ ...data, files: [...files, f] }) });
  return json({ ok: true, file: { name: f.name, path: f.path, size: f.size } });
}
function cleanSubmission(x, data = {}, itemId = "") {
  if (!x || typeof x !== "object" || !Array.isArray(x.meters)) return null;
  const meters = x.meters.slice(0, MAX_METER_ROWS).map(m => ({
    qty: Math.max(1, Math.min(MAX_QTY, Math.round(Number(m && m.qty) || 1))),
    size: s(m.size, 60), type: s(m.type, 60), brand: s(m.brand, 120), model: s(m.model, 120),
    gpm: s(m.gpm, 40), location: s(m.location, 200), serials: s(m.serials, LONG),
    service: ["test", "clean"].includes(m.service) ? m.service : "test", notes: s(m.notes, LONG),
  })).filter(m => m.size || m.type || m.brand || m.serials || m.notes);
  return {
    company: s(x.company), contact: s(x.contact), phone: s(x.phone, 60), email: s(x.email, 200), po: s(x.po, 100),
    billTo: addr(x.billTo), shipTo: addr(x.shipTo), callFirst: !!x.callFirst, instructions: s(x.instructions, LONG), meters,
    newCust: cleanNewCust(x.newCust, data, itemId),
    poFiles: data.kind === "service" ? (Array.isArray(x.poFiles) ? x.poFiles : []).map(f => (data.files || []).find(k => k.path === (f && f.path))).filter(Boolean).slice(0, MAX_FILES) : [],
    authorizeService: !!x.authorizeService,
  };
}
function safeParse(t) { try { return JSON.parse(t) } catch (e) { return null } }
function sameToken(a, b) { // compare without leaking timing
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i); return r === 0;
}

/* ---- Microsoft Graph with the app's own permission (client credentials) ---- */
async function appToken(env) {
  if (tokenCache.value && Date.now() < tokenCache.exp - 60_000) return tokenCache.value;
  const body = new URLSearchParams({ client_id: env.CLIENT_ID, client_secret: env.CLIENT_SECRET, scope: "https://graph.microsoft.com/.default", grant_type: "client_credentials" });
  const r = await fetch(`https://login.microsoftonline.com/${env.TENANT_ID}/oauth2/v2.0/token`, { method: "POST", body });
  if (!r.ok) throw new Error("token " + r.status);
  const j = await r.json();
  tokenCache = { value: j.access_token, exp: Date.now() + j.expires_in * 1000 };
  return tokenCache.value;
}
async function graph(env, path, opt = {}) {
  const r = await fetch("https://graph.microsoft.com/v1.0" + path, {
    method: opt.method || "GET",
    headers: { Authorization: "Bearer " + await appToken(env), ...(opt.json ? { "Content-Type": "application/json" } : {}) },
    body: opt.json ? JSON.stringify(opt.json) : undefined,
  });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error("graph " + r.status);
  return r.status === 204 ? {} : r.json();
}
const listCache = {};
const G = env => ({
  graph: (path, opt) => graph(env, path, opt),
  siteId: async () => (await resolveIds(env)).site,
  listId: async name => {
    if (listCache[name]) return listCache[name];
    const site = (await resolveIds(env)).site;
    const lists = await graph(env, `/sites/${site}/lists?$select=id,displayName&$top=200`);
    const l = (lists.value || []).find(x => x.displayName === name);
    if (!l) throw new Error("list " + name);
    return (listCache[name] = l.id);
  },
  /* certificates a new customer uploaded on their request (only files the request itself recorded) */
  requestCerts: async id => {
    if (!/^\d{1,9}$/.test(String(id))) return [];
    const item = await getItem(env, String(id));
    const d = safeParse(item && item.fields && item.fields.Data) || {};
    const want = new Set((((d.submission || {}).newCust || {}).certs || []).map(f => f.path));
    return (d.files || []).filter(f => want.has(f.path) && String(f.path).startsWith(`requests/R${id}/`));
  },
  download: async path => {
    const { site } = await resolveIds(env);
    const r = await fetch(`https://graph.microsoft.com/v1.0/sites/${site}/drive/root:/MeterTestingApp/${String(path).split("/").map(encodeURIComponent).join("/")}:/content`, { headers: { Authorization: "Bearer " + await appToken(env) } });
    if (!r.ok) throw new Error("download " + r.status);
    return new Uint8Array(await r.arrayBuffer());
  },
});
async function resolveIds(env) {
  if (ids.site && ids.list) return ids;
  const site = await graph(env, `/sites/${env.SITE}`);
  if (!site) throw new Error("site");
  const lists = await graph(env, `/sites/${site.id}/lists?$select=id,displayName&$top=200`);
  const l = (lists.value || []).find(x => x.displayName === LIST_NAME);
  if (!l) throw new Error("list");
  ids = { site: site.id, list: l.id };
  return ids;
}
async function getItem(env, id) {
  const { site, list } = await resolveIds(env);
  return graph(env, `/sites/${site}/lists/${list}/items/${id}?$expand=fields($select=Data,Status)`);
}
async function patchItem(env, id, fields) {
  const { site, list } = await resolveIds(env);
  return graph(env, `/sites/${site}/lists/${list}/items/${id}/fields`, { method: "PATCH", json: fields });
}

/* step-by-step check of the Microsoft side; shows only which step failed and Microsoft's error code (no secrets) */
async function diag(env) {
  const out = { clientIdSet: !!env.CLIENT_ID, secretSet: !!env.CLIENT_SECRET, site: env.SITE };
  try {
    const body = new URLSearchParams({ client_id: env.CLIENT_ID, client_secret: env.CLIENT_SECRET, scope: "https://graph.microsoft.com/.default", grant_type: "client_credentials" });
    const r = await fetch(`https://login.microsoftonline.com/${env.TENANT_ID}/oauth2/v2.0/token`, { method: "POST", body });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { out.signIn = `failed ${r.status}: ${j.error || ""} ${(j.error_description || "").split("\r\n")[0].slice(0, 200)}`; return out; }
    out.signIn = "ok";
    try { const p = JSON.parse(atob(j.access_token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))); out.roles = p.roles || []; out.appId = p.appid; } catch (e) {}
    const h = { Authorization: "Bearer " + j.access_token };
    const sr = await fetch(`https://graph.microsoft.com/v1.0/sites/${env.SITE}?$select=id,displayName`, { headers: h });
    const sj = await sr.json().catch(() => ({}));
    if (!sr.ok) { out.siteAccess = `failed ${sr.status}: ${sj.error && sj.error.code}`; return out; }
    out.siteAccess = "ok (" + sj.displayName + ")";
    const lr = await fetch(`https://graph.microsoft.com/v1.0/sites/${sj.id}/lists?$select=id,displayName&$top=200`, { headers: h });
    const lj = await lr.json().catch(() => ({}));
    if (!lr.ok) { out.lists = `failed ${lr.status}: ${lj.error && lj.error.code}`; return out; }
    out.requestsList = (lj.value || []).some(x => x.displayName === LIST_NAME) ? "found" : "missing";
  } catch (e) { out.error = String(e && e.message || e).slice(0, 200); }
  return out;
}
