/* QuickBooks Online connection for the Meter Testing App.
   Only signed-in MAM staff can use it: every call carries the user's Microsoft token, which is checked with Microsoft.
   QuickBooks tokens are stored encrypted in the SharePoint list "MTA Config" (item "qbo-connection"). */

/* OAuth endpoints come from Intuit's discovery document (fallbacks used only if it can't be read) */
const FALLBACK = { authorization_endpoint: "https://appcenter.intuit.com/connect/oauth2", token_endpoint: "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer", revocation_endpoint: "https://developer.api.intuit.com/v2/oauth2/tokens/revoke" };
let disco = null;
async function endpoints(env) {
  if (disco && disco.at > Date.now() - 24 * 3600e3) return disco;
  const u = env.QBO_ENV === "production" ? "https://developer.api.intuit.com/.well-known/openid_configuration" : "https://developer.api.intuit.com/.well-known/openid_sandbox_configuration";
  try { const r = await fetch(u, { headers: { Accept: "application/json" } }); if (r.ok) { const j = await r.json(); if (j.token_endpoint) { disco = { ...FALLBACK, ...j, at: Date.now() }; return disco; } } } catch (e) {}
  return disco || { ...FALLBACK, at: 0 };
}
const SCOPE = "com.intuit.quickbooks.accounting";
const MINOR = "75";
const CONN_KEY = "qbo-connection";

const b64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const b64url = buf => b64(buf).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const enc = new TextEncoder();
const apiBase = env => (env.QBO_ENV === "production" ? "https://quickbooks.api.intuit.com" : "https://sandbox-quickbooks.api.intuit.com");

/* ---------- who is calling: a MAM Microsoft 365 user ---------- */
const userCache = new Map();
export async function verifyUser(req, env) {
  const h = req.headers.get("Authorization") || "";
  const tok = h.startsWith("Bearer ") ? h.slice(7) : "";
  if (!tok) return null;
  const hit = userCache.get(tok);
  if (hit && hit.exp > Date.now()) return hit;
  let claims;
  try { claims = JSON.parse(atob(tok.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))); } catch (e) { return null; }
  if (claims.tid !== env.TENANT_ID) return null;
  const r = await fetch("https://graph.microsoft.com/v1.0/me?$select=displayName,mail,userPrincipalName", { headers: { Authorization: "Bearer " + tok } });
  if (!r.ok) return null; // Microsoft rejected the token
  const me = await r.json();
  const u = { name: me.displayName || me.mail || "MAM user", email: String(me.userPrincipalName || me.mail || "").toLowerCase(), exp: Math.min(Date.now() + 10 * 60_000, (claims.exp || 0) * 1000) };
  if (userCache.size > 200) userCache.clear();
  userCache.set(tok, u);
  return u;
}

/* ---------- encryption and signed state ---------- */
async function aesKey(env) {
  const raw = await crypto.subtle.digest("SHA-256", enc.encode("mta-qbo-tokens|" + env.QBO_CLIENT_SECRET + "|" + env.CLIENT_SECRET));
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}
async function seal(env, obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aesKey(env), enc.encode(JSON.stringify(obj)));
  return b64(iv) + "." + b64(ct);
}
async function unseal(env, s) {
  const [iv, ct] = String(s || "").split(".");
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(iv) }, await aesKey(env), unb64(ct));
  return JSON.parse(new TextDecoder().decode(pt));
}
async function hmac(env, msg) {
  const k = await crypto.subtle.importKey("raw", enc.encode("mta-qbo-state|" + env.QBO_CLIENT_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(await crypto.subtle.sign("HMAC", k, enc.encode(msg)));
}

/* ---------- connection record in SharePoint (MTA Config) ---------- */
let connItemId = "";
async function readConn(env, g) {
  const lid = await g.listId("MTA Config");
  const res = await g.graph(`/sites/${await g.siteId()}/lists/${lid}/items?$expand=fields($select=Title,Data)&$top=200`);
  const it = (res.value || []).find(x => x.fields && x.fields.Title === CONN_KEY);
  if (!it) { connItemId = ""; return null; }
  connItemId = it.id;
  let d; try { d = JSON.parse(it.fields.Data); } catch (e) { return null; }
  if (!d || !d.sealed) return null;
  try { return { ...d, tokens: await unseal(env, d.sealed) }; } catch (e) { return null; } // keys changed: treat as not connected
}
async function writeConn(env, g, conn) {
  const lid = await g.listId("MTA Config");
  const { tokens, ...pub } = conn;
  const data = { key: CONN_KEY, ...pub, sealed: await seal(env, tokens) };
  const fields = { Title: CONN_KEY, Data: JSON.stringify(data) };
  if (!connItemId) await readConn(env, g).catch(() => {});
  if (connItemId) await g.graph(`/sites/${await g.siteId()}/lists/${lid}/items/${connItemId}/fields`, { method: "PATCH", json: fields });
  else { const r = await g.graph(`/sites/${await g.siteId()}/lists/${lid}/items`, { method: "POST", json: { fields } }); connItemId = r.id; }
}
async function deleteConn(env, g) {
  if (!connItemId) await readConn(env, g).catch(() => {});
  if (connItemId) { const lid = await g.listId("MTA Config"); await g.graph(`/sites/${await g.siteId()}/lists/${lid}/items/${connItemId}`, { method: "DELETE" }); connItemId = ""; }
}

/* ---------- Intuit tokens ---------- */
async function tokenCall(env, params) {
  const r = await fetch((await endpoints(env)).token_endpoint, {
    method: "POST",
    headers: { Authorization: "Basic " + btoa(env.QBO_CLIENT_ID + ":" + env.QBO_CLIENT_SECRET), "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams(params),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) console.error(JSON.stringify({ qbo: "token", status: r.status, error: j.error, intuit_tid: r.headers.get("intuit_tid") }));
  if (!r.ok) { const e = new Error(j.error_description || j.error || "QuickBooks sign-in failed (" + r.status + ")"); e.code = j.error; throw e; }
  return { access: j.access_token, accessExp: Date.now() + (j.expires_in || 3600) * 1000, refresh: j.refresh_token, refreshExp: Date.now() + (j.x_refresh_token_expires_in || 8640000) * 1000 };
}
let memConn = null; // this worker instance's copy, so one call doesn't re-read SharePoint every time
async function getConn(env, g, fresh, forceRefresh) {
  if (!memConn || fresh) memConn = await readConn(env, g);
  const c = memConn;
  if (!c) return null;
  if (forceRefresh || Date.now() > c.tokens.accessExp - 120_000) {
    const latest = await readConn(env, g); // another instance may have refreshed already (refresh tokens rotate)
    if (latest && !forceRefresh && latest.tokens.accessExp - 120_000 > Date.now()) { memConn = latest; return latest; }
    try {
      const t = await tokenCall(env, { grant_type: "refresh_token", refresh_token: (latest || c).tokens.refresh });
      memConn = { ...(latest || c), tokens: t, refreshedAt: Date.now() };
      await writeConn(env, g, memConn);
    } catch (e) {
      if (e.code === "invalid_grant") { memConn = { ...(latest || c), broken: true }; const err = new Error("QuickBooks needs to be reconnected. Go to Limits & lists → QuickBooks and click Reconnect."); err.status = 401; throw err; }
      throw e;
    }
  }
  return memConn;
}

/* ---------- QuickBooks API ---------- */
async function qb(env, g, path, opt = {}, retried) {
  const c = await getConn(env, g, false, !!retried);
  if (!c) { const e = new Error("QuickBooks isn't connected yet."); e.status = 409; throw e; }
  const sep = path.includes("?") ? "&" : "?";
  const r = await fetch(`${apiBase(env)}/v3/company/${c.realmId}${path}${sep}minorversion=${MINOR}`, {
    method: opt.method || "GET",
    headers: { Authorization: "Bearer " + c.tokens.access, Accept: "application/json", ...(opt.json ? { "Content-Type": "application/json" } : opt.ctype ? { "Content-Type": opt.ctype } : {}) },
    body: opt.json ? JSON.stringify(opt.json) : undefined,
  });
  if (r.status === 401 && !retried) return qb(env, g, path, opt, true); // access token rejected early: refresh once and retry
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const f = j.Fault && j.Fault.Error && j.Fault.Error[0];
    const tid = r.headers.get("intuit_tid") || "";
    console.error(JSON.stringify({ qbo: "api", path: path.split("?")[0], status: r.status, code: f && f.code, message: f && (f.Detail || f.Message), intuit_tid: tid }));
    const e = new Error((f ? (f.Detail || f.Message) : "QuickBooks error " + r.status) + (tid ? ` (Intuit ref ${tid})` : ""));
    e.status = r.status === 401 ? 401 : 502; e.qbCode = f && f.code; throw e;
  }
  return j;
}
const qstr = s => String(s).replace(/\\/g, "\\\\").replace(/'/g, "\\'");
async function queryAll(env, g, base) {
  const out = []; let start = 1;
  for (let page = 0; page < 30; page++) {
    const j = await qb(env, g, "/query?query=" + encodeURIComponent(`${base} STARTPOSITION ${start} MAXRESULTS 1000`));
    const qr = j.QueryResponse || {}; const key = Object.keys(qr).find(k => Array.isArray(qr[k]));
    const rows = key ? qr[key] : [];
    out.push(...rows);
    if (rows.length < 1000) break;
    start += 1000;
  }
  return out;
}
const addrText = a => a ? [a.Line1, a.Line2, a.Line3, [a.City, [a.CountrySubDivisionCode, a.PostalCode].filter(Boolean).join(" ")].filter(Boolean).join(", ")].filter(Boolean).join("\n") : "";
const addrParts = a => a && (a.Line1 || a.City || a.PostalCode) ? { street1: a.Line1 || "", street2: [a.Line2, a.Line3].filter(Boolean).join(", "), city: a.City || "", state: String(a.CountrySubDivisionCode || "").toUpperCase(), zip: a.PostalCode || "" } : null;
function mapCustomer(c) {
  const emails = String((c.PrimaryEmailAddr && c.PrimaryEmailAddr.Address) || "").split(/[,;\s]+/).filter(x => /@/.test(x));
  const ship = addrText(c.ShipAddr), bill = addrText(c.BillAddr);
  return {
    id: c.Id, name: c.FullyQualifiedName || c.DisplayName, contact: [c.GivenName, c.FamilyName].filter(Boolean).join(" "),
    phone: (c.PrimaryPhone && c.PrimaryPhone.FreeFormNumber) || "", emails, bill, ship: ship || bill, shipParts: addrParts(c.ShipAddr) || addrParts(c.BillAddr),
  };
}
function summarizeEstimate(e) {
  return {
    id: e.Id, docNumber: e.DocNumber || "", syncToken: e.SyncToken, total: e.TotalAmt, status: e.TxnStatus || "", txnDate: e.TxnDate || "",
    created: e.MetaData && e.MetaData.CreateTime, emailStatus: e.EmailStatus || "", sentAt: (e.DeliveryInfo && e.DeliveryInfo.DeliveryTime) || "", email: (e.BillEmail && e.BillEmail.Address) || "",
    updated: e.MetaData && e.MetaData.LastUpdatedTime, customer: e.CustomerRef && e.CustomerRef.name,
    memo: e.PrivateNote || "", custom: Object.fromEntries((e.CustomField || []).filter(f => f.Name).map(f => [f.Name, f.StringValue || ""])),
    lines: (e.Line || []).filter(l => l.DetailType === "SalesItemLineDetail").map(l => ({ item: l.SalesItemLineDetail.ItemRef && l.SalesItemLineDetail.ItemRef.name, itemId: l.SalesItemLineDetail.ItemRef && l.SalesItemLineDetail.ItemRef.value, qty: l.SalesItemLineDetail.Qty, price: l.SalesItemLineDetail.UnitPrice, desc: l.Description || "", amount: l.Amount })),
  };
}
async function findCustomer(env, g, name) {
  for (const field of ["FullyQualifiedName", "DisplayName"]) {
    const j = await qb(env, g, "/query?query=" + encodeURIComponent(`select Id, FullyQualifiedName from Customer where ${field} = '${qstr(name)}'`));
    const c = j.QueryResponse && j.QueryResponse.Customer && j.QueryResponse.Customer[0];
    if (c) return c;
  }
  return null;
}

/* ---------- routes under /qbo ---------- */
export async function handleQbo(req, env, g, url, json) {
  const path = url.pathname.replace(/^\/qbo/, "");
  if (!env.QBO_CLIENT_ID || !env.QBO_CLIENT_SECRET) return json({ error: "QuickBooks keys aren't set up on the service yet." }, 503);

  // Intuit sends the browser back here after the person approves the connection
  if (path === "/callback" && req.method === "GET") {
    const back = (frag) => Response.redirect(env.APP_URL + "#qbo" + (frag ? "-" + frag : ""), 302);
    const code = url.searchParams.get("code"), realmId = url.searchParams.get("realmId"), state = url.searchParams.get("state") || "";
    if (url.searchParams.get("error")) return back("cancelled");
    const [exp, nonce, who, sig] = state.split(".");
    if (!code || !realmId || !sig || sig !== await hmac(env, `${exp}.${nonce}.${who}`) || Date.now() > Number(exp)) return back("expired");
    try {
      const tokens = await tokenCall(env, { grant_type: "authorization_code", code, redirect_uri: env.QBO_REDIRECT });
      memConn = { realmId, env: env.QBO_ENV || "sandbox", connectedAt: Date.now(), connectedBy: decodeURIComponent(who), tokens };
      try {
        const ci = await qb(env, g, `/companyinfo/${realmId}`);
        memConn.company = (ci.CompanyInfo && (ci.CompanyInfo.CompanyName || ci.CompanyInfo.LegalName)) || "";
      } catch (e) {}
      await writeConn(env, g, memConn);
      return back("connected");
    } catch (e) { return back("failed"); }
  }

  const user = await verifyUser(req, env);
  if (!user) return json({ error: "Sign in to the Meter Testing App first." }, 401);

  try {
    if (path === "/start" && req.method === "POST") {
      const exp = String(Date.now() + 15 * 60_000), nonce = b64url(crypto.getRandomValues(new Uint8Array(12))), who = encodeURIComponent(user.name).replace(/\./g, "%2E");
      const state = `${exp}.${nonce}.${who}.${await hmac(env, `${exp}.${nonce}.${who}`)}`;
      const q = new URLSearchParams({ client_id: env.QBO_CLIENT_ID, response_type: "code", scope: SCOPE, redirect_uri: env.QBO_REDIRECT, state });
      return json({ url: `${(await endpoints(env)).authorization_endpoint}?${q}` });
    }
    if (path === "/status" && req.method === "GET") {
      const c = await readConn(env, g); memConn = c;
      if (!c) return json({ connected: false, env: env.QBO_ENV || "sandbox" });
      const out = { connected: true, env: c.env, company: c.company || "", realmId: c.realmId, connectedAt: c.connectedAt, connectedBy: c.connectedBy, refreshExp: c.tokens.refreshExp };
      if (c.env !== (env.QBO_ENV || "sandbox")) { out.connected = false; out.wrongEnv = true; }
      else { try { await getConn(env, g); } catch (e) { out.connected = false; out.needsReconnect = true; } }
      return json(out);
    }
    if (path === "/disconnect" && req.method === "POST") {
      const c = await readConn(env, g);
      if (c) {
        await fetch((await endpoints(env)).revocation_endpoint, { method: "POST", headers: { Authorization: "Basic " + btoa(env.QBO_CLIENT_ID + ":" + env.QBO_CLIENT_SECRET), "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify({ token: c.tokens.refresh }) }).catch(() => {});
        await deleteConn(env, g);
      }
      memConn = null;
      return json({ ok: true });
    }
    if (path === "/items" && req.method === "GET") {
      const rows = await queryAll(env, g, "select * from Item where Active = true");
      return json({ items: rows.filter(i => i.Type !== "Category").map(i => ({ id: i.Id, name: i.FullyQualifiedName || i.Name, type: i.Type, price: i.UnitPrice || 0, desc: i.Description || "", cost: i.PurchaseCost || 0, vendorId: (i.PrefVendorRef && i.PrefVendorRef.value) || "", purchaseDesc: i.PurchaseDesc || "", ...(i.Type === "Inventory" ? { onHand: Number(i.QtyOnHand) || 0 } : {}) })) });
    }
    /* current stock for a few items: /stock?ids=12,15 -> {stock:{"12":{type,onHand}}} */
    if (path === "/stock" && req.method === "GET") {
      const ids = String(url.searchParams.get("ids") || "").split(",").map(x => x.trim()).filter(x => /^\d{1,12}$/.test(x)).slice(0, 100);
      if (!ids.length) return json({ stock: {} });
      const rows = await queryAll(env, g, `select * from Item where Id in (${ids.map(x => `'${x}'`).join(",")})`);
      const stock = {}; rows.forEach(i => { stock[i.Id] = { type: i.Type, onHand: i.Type === "Inventory" ? Number(i.QtyOnHand) || 0 : null }; });
      return json({ stock });
    }
    if (path === "/customers" && req.method === "GET") {
      const rows = await queryAll(env, g, "select * from Customer where Active = true");
      return json({ customers: rows.map(mapCustomer) });
    }
    if (path === "/vendors" && req.method === "GET") {
      const rows = await queryAll(env, g, "select * from Vendor where Active = true");
      return json({ vendors: rows.map(v => ({ id: v.Id, name: v.DisplayName || v.CompanyName || "", email: (v.PrimaryEmailAddr && v.PrimaryEmailAddr.Address) || "" })).sort((a, b) => a.name.localeCompare(b.name)) });
    }
    if (path === "/po" && req.method === "POST") return json(...await createPO(env, g, user, await req.json().catch(() => null)));
    let pom = path.match(/^\/po\/(\d+)(\/send|\/pdf)?$/);
    if (pom) {
      if (!isApprover(env, user)) return json({ error: "Only Connor or Hayes can order from vendors." }, 403);
      if (pom[2] === "/pdf") return json(await qbPdf(env, g, "purchaseorder", pom[1]));
      if (pom[2] === "/send" && req.method === "POST") {
        const b = await req.json().catch(() => ({}));
        const to = cut(b.email, 200);
        if (!/^[^@\s,;]+@[^@\s,;]+\.[^@\s,;]+$/.test(to)) return json({ error: "Enter the vendor's email address." }, 400);
        const j = await qb(env, g, `/purchaseorder/${pom[1]}/send?sendTo=${encodeURIComponent(to)}`, { method: "POST", ctype: "application/octet-stream" });
        const P = j.PurchaseOrder || {};
        console.log(JSON.stringify({ qbo: "po-sent", id: pom[1], to, by: user.email }));
        return json({ ok: true, emailStatus: P.EmailStatus || "EmailSent", sentAt: (P.DeliveryInfo && P.DeliveryInfo.DeliveryTime) || "" });
      }
      const j = await qb(env, g, `/purchaseorder/${pom[1]}`);
      const P = j.PurchaseOrder || {};
      return json({ id: P.Id, docNumber: P.DocNumber || "", status: P.POStatus || "", total: P.TotalAmt, emailStatus: P.EmailStatus || "" });
    }
    if (path === "/customer" && req.method === "POST") return json(...await createCustomer(env, g, user, await req.json().catch(() => null)));
    if (path === "/customer/attach" && req.method === "POST") return json(...await attachToExisting(env, g, user, await req.json().catch(() => null)));
    if (path === "/estimates" && req.method === "GET") {
      const ids = String(url.searchParams.get("ids") || "").split(",").filter(x => /^\d{1,12}$/.test(x)).slice(0, 200);
      const name = String(url.searchParams.get("customer") || "");
      let rows = [];
      if (ids.length) rows = await queryAll(env, g, `select * from Estimate where Id in (${ids.map(i => `'${i}'`).join(",")})`);
      else if (name) { const c = await findCustomer(env, g, name); if (c) rows = await queryAll(env, g, `select * from Estimate where CustomerRef = '${qstr(c.Id)}'`); }
      else if (url.searchParams.get("open")) { const since = new Date(Date.now() - 365 * 864e5).toISOString().slice(0, 10);
        rows = (await queryAll(env, g, `select * from Estimate where TxnDate >= '${since}'`)).filter(e => /^(Pending|Accepted)$/i.test(e.TxnStatus || "")); }
      return json({ estimates: rows.map(summarizeEstimate) });
    }
    /* Pipeline tab (Connor/Hayes): estimates, or invoices + sales receipts − credit memos, by transaction date; read only, no lines */
    if (path === "/history" && req.method === "GET") {
      if (!isApprover(env, user)) return json({ error: "Only Connor or Hayes can see sales history." }, 403);
      const type = url.searchParams.get("type"), from = String(url.searchParams.get("from") || ""), to = String(url.searchParams.get("to") || "");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) return json({ error: "Dates are missing." }, 400);
      const get = t => queryAll(env, g, `select * from ${t} where TxnDate >= '${from}' and TxnDate <= '${to}'`);
      const base = x => ({ id: x.Id, num: x.DocNumber || "", customer: (x.CustomerRef && x.CustomerRef.name) || "", date: x.TxnDate || "" });
      if (type === "estimate") return json({ rows: (await get("Estimate")).map(e => ({ ...base(e), total: e.TotalAmt || 0, status: e.TxnStatus || "", created: e.MetaData && e.MetaData.CreateTime, updated: e.MetaData && e.MetaData.LastUpdatedTime })) });
      if (type === "sales") {
        const amt = x => (x.TotalAmt || 0) - ((x.TxnTaxDetail && x.TxnTaxDetail.TotalTax) || 0); const out = [];
        for (const [t, k, sign] of [["Invoice", "inv", 1], ["SalesReceipt", "rcpt", 1], ["CreditMemo", "credit", -1]]) out.push(...(await get(t)).map(x => ({ ...base(x), kind: k, amount: Math.round(sign * amt(x) * 100) / 100 })));
        return json({ rows: out });
      }
      return json({ error: "Unknown type." }, 400);
    }
    /* accounts receivable: open invoices, for the weekly sales and operations meeting */
    if (path === "/ar" && req.method === "GET") {
      const rows = await queryAll(env, g, "select * from Invoice where Balance > '0'");
      return json({ invoices: rows.map(i => ({ id: i.Id, docNumber: i.DocNumber || "", customer: i.CustomerRef && i.CustomerRef.name, txnDate: i.TxnDate || "", dueDate: i.DueDate || "", total: i.TotalAmt, balance: i.Balance,
        email: (i.BillEmail && i.BillEmail.Address) || "", emailStatus: i.EmailStatus || "", sentAt: (i.DeliveryInfo && i.DeliveryInfo.DeliveryTime) || "",
        po: ((i.CustomField || []).find(f => /po/i.test(f.Name || "")) || {}).StringValue || "" })) });
    }
    let ip = path.match(/^\/invoice\/(\d+)\/pdf$/);
    if (ip && req.method === "GET") return json(await qbPdf(env, g, "invoice", ip[1]));
    if (path === "/estimates/lastnum" && req.method === "GET") return json({ last: await lastDocNumber(env, g, "Estimate") });
    if (path === "/invoice" && req.method === "POST") return json(...await createInvoice(env, g, user, await req.json().catch(() => null)));
    let ia = path.match(/^\/invoice\/(\d+)\/attach$/);
    if (ia && req.method === "POST") {
      if (!isApprover(env, user)) return json({ error: "Only Connor or Hayes can create invoices." }, 403);
      const b = await req.json().catch(() => null);
      if (!b || !QB_TYPES.has(b.type) || typeof b.data !== "string" || b.data.length > 14_000_000) return json({ error: "Attach a PDF or a JPG/PNG picture up to 10 MB." }, 400);
      await qbUpload(env, g, "Invoice", ia[1], { name: cut(b.name || "PO", 100), type: b.type, bytes: unb64(b.data) });
      return json({ ok: true });
    }
    let am = path.match(/^\/estimate\/(\d+)\/attach$/);
    if (am && req.method === "POST") {
      const b = await req.json().catch(() => null);
      if (!b || !QB_TYPES.has(b.type) || typeof b.data !== "string" || b.data.length > 14_000_000) return json({ error: "Attach a PDF or a JPG/PNG picture up to 10 MB." }, 400);
      await qbUpload(env, g, "Estimate", am[1], { name: cut(b.name || "PO", 100), type: b.type, bytes: unb64(b.data) });
      return json({ ok: true });
    }
    let sm = path.match(/^\/estimate\/(\d+)\/status$/);
    if (sm && req.method === "POST") {
      const b = await req.json().catch(() => null);
      const st = b && ["Pending", "Accepted", "Closed", "Rejected"].find(x => x === b.status);
      if (!st) return json({ error: "Unknown status." }, 400);
      const cur = (await qb(env, g, `/estimate/${sm[1]}`)).Estimate;
      const j = await qb(env, g, "/estimate", { method: "POST", json: { Id: cur.Id, SyncToken: cur.SyncToken, sparse: true, TxnStatus: st } });
      return json(summarizeEstimate(j.Estimate));
    }
    let pm = path.match(/^\/estimate\/(\d+)\/pdf$/);
    if (pm && req.method === "GET") return json(await estimatePdf(env, g, pm[1]));
    let m = path.match(/^\/estimate\/(\d+)$/);
    if (m && req.method === "GET") return json(summarizeEstimate((await qb(env, g, `/estimate/${m[1]}`)).Estimate));
    if (path === "/estimate" && req.method === "POST") {
      const b = await req.json().catch(() => null);
      if (!b || !Array.isArray(b.lines) || !b.lines.length || b.lines.length > 400) return json({ error: "Nothing to send." }, 400);
      const cust = await findCustomer(env, g, String(b.customer || ""));
      if (!cust) return json({ error: `“${b.customer}” isn't a customer in QuickBooks. Pick the job's client from the QuickBooks list, or add the customer in QuickBooks first.` }, 400);
      const ids = [...new Set(b.lines.map(l => String(l.itemId)).filter(x => /^\d+$/.test(x)))];
      if (ids.length !== new Set(b.lines.map(l => String(l.itemId))).size) return json({ error: "Some lines aren't linked to a QuickBooks item." }, 400);
      const items = await queryAll(env, g, `select Id, Name, UnitPrice from Item where Id in (${ids.map(i => `'${i}'`).join(",")})`);
      const price = new Map(items.map(i => [i.Id, Number(i.UnitPrice) || 0]));
      const Line = b.lines.map(l => {
        const qty = Math.max(0, Number(l.qty) || 1);
        const own = b.priced && l.price !== "" && l.price != null && Number.isFinite(Number(l.price)) ? Math.max(0, Math.round(Number(l.price) * 10000) / 10000) : null; // product estimates: price set in the app
        const p = own != null ? own : (price.get(String(l.itemId)) || 0);
        return { DetailType: "SalesItemLineDetail", Amount: Math.round(qty * p * 100) / 100, Description: String(l.desc || "").slice(0, 4000), SalesItemLineDetail: { ItemRef: { value: String(l.itemId) }, Qty: qty, UnitPrice: p, TaxCodeRef: { value: "NON" } } };
      });
      const note = String(b.memo || "").slice(0, 4000);
      const poSet = b.po ? await poFields(env, g, String(b.po)) : {};
      if (b.id) {
        const cur = (await qb(env, g, `/estimate/${encodeURIComponent(b.id)}`)).Estimate;
        if (b.syncToken != null && String(cur.SyncToken) !== String(b.syncToken) && !b.force) return json({ changed: true, current: summarizeEstimate(cur) }, 409);
        const j = await qb(env, g, "/estimate", { method: "POST", json: { Id: cur.Id, SyncToken: cur.SyncToken, sparse: true, CustomerRef: { value: cust.Id }, Line, PrivateNote: note, ...poSet } });
        return json(summarizeEstimate(j.Estimate));
      }
      // MAM numbers estimates itself: use the highest numeric estimate number so far + 1
      const recent = await qb(env, g, "/query?query=" + encodeURIComponent("select DocNumber from Estimate orderby MetaData.CreateTime desc STARTPOSITION 1 MAXRESULTS 1000"));
      const nums = ((recent.QueryResponse || {}).Estimate || []).map(e => String(e.DocNumber || "").trim()).filter(d => /^\d{1,12}$/.test(d)).map(Number);
      const est = { CustomerRef: { value: cust.Id }, Line, PrivateNote: note, ...poSet };
      if (nums.length) est.DocNumber = String(Math.max(...nums) + 1);
      const j = await qb(env, g, "/estimate", { method: "POST", json: est });
      return json(summarizeEstimate(j.Estimate));
    }
    return json({ error: "Not found" }, 404);
  } catch (e) {
    return json({ error: e.message || "QuickBooks error" }, e.status || 502);
  }
}

/* highest numeric DocNumber used so far for a transaction type (MAM numbers its own estimates and invoices) */
async function lastDocNumber(env, g, type) {
  const r = await qb(env, g, "/query?query=" + encodeURIComponent(`select DocNumber from ${type} orderby MetaData.CreateTime desc STARTPOSITION 1 MAXRESULTS 1000`));
  const nums = ((r.QueryResponse || {})[type] || []).map(e => String(e.DocNumber || "").trim()).filter(d => /^\d{1,12}$/.test(d)).map(Number);
  return nums.length ? Math.max(...nums) : 0;
}

/* ---------- invoices made from an estimate kept in the app (Connor or Hayes only) ----------
   Lines are non-taxable unless tax is true; shipping is one line on the item named "Shipping" (or b.shipping.itemName).
   If the estimate also exists in QuickBooks (made before v1.26), the invoice is linked to it so QuickBooks closes it. */
async function createInvoice(env, g, user, b) {
  if (!isApprover(env, user)) return [{ error: "Only Connor or Hayes can create invoices." }, 403];
  if (!b || !Array.isArray(b.lines) || !b.lines.length || b.lines.length > 400) return [{ error: "The estimate has no lines." }, 400];
  const cust = await findCustomer(env, g, String(b.customer || ""));
  if (!cust) return [{ error: `“${b.customer}” isn't a customer in QuickBooks.` }, 400];
  const ids = [...new Set(b.lines.map(l => String(l.itemId)))];
  if (ids.some(x => !/^\d+$/.test(x))) return [{ error: "Some lines aren't linked to a QuickBooks item." }, 400];
  const tax = { value: b.tax ? "TAX" : "NON" };
  const money = v => Math.max(0, Math.round((Number(v) || 0) * 10000) / 10000);
  const Line = b.lines.map(l => {
    const qty = Math.max(0, Number(l.qty) || 1), p = money(l.price);
    return { DetailType: "SalesItemLineDetail", Amount: Math.round(qty * p * 100) / 100, Description: cut(l.desc, 4000), SalesItemLineDetail: { ItemRef: { value: String(l.itemId) }, Qty: qty, UnitPrice: p, TaxCodeRef: tax } };
  });
  if (b.shipping && Number(b.shipping.amount) > 0) {
    const name = cut(b.shipping.itemName || "Shipping", 100);
    const r = await qb(env, g, "/query?query=" + encodeURIComponent(`select Id, Name from Item where Name = '${qstr(name)}'`));
    let it = ((r.QueryResponse || {}).Item || [])[0];
    if (!it) { // fall back to the item whose name starts with "Shipping" (MAM's is "Shipping and Handling")
      const r2 = await qb(env, g, "/query?query=" + encodeURIComponent(`select Id, Name from Item where Name LIKE 'Shipping%' and Active = true`));
      const l = (r2.QueryResponse || {}).Item || [];
      it = l.find(x => /^shipping and handling$/i.test(x.Name)) || l.find(x => /^shipping$/i.test(x.Name)) || l[0];
    }
    if (!it) return [{ error: `QuickBooks has no item named “${name}” for the shipping line. Check the name in Settings → Sales desk.` }, 400];
    const amt = Math.round(money(b.shipping.amount) * 100) / 100;
    Line.push({ DetailType: "SalesItemLineDetail", Amount: amt, Description: cut(b.shipping.desc || "Shipping", 4000), SalesItemLineDetail: { ItemRef: { value: it.Id }, Qty: 1, UnitPrice: amt, TaxCodeRef: { value: "NON" } } });
  }
  const inv = { CustomerRef: { value: cust.Id }, Line, PrivateNote: cut(b.memo, 4000), ...(b.po ? await poFields(env, g, String(b.po)) : {}) };
  const shipLines = String(b.shipTo || "").split(/\r?\n/).map(x => cut(x, 500)).filter(Boolean).slice(0, 5);
  if (shipLines.length) { inv.ShipAddr = {}; shipLines.forEach((x, i) => { inv.ShipAddr["Line" + (i + 1)] = x; }); }
  if (b.estimateId && /^\d+$/.test(String(b.estimateId))) inv.LinkedTxn = [{ TxnId: String(b.estimateId), TxnType: "Estimate" }];
  const last = await lastDocNumber(env, g, "Invoice");
  if (last) inv.DocNumber = String(last + 1);
  const j = await qb(env, g, "/invoice", { method: "POST", json: inv });
  const I = j.Invoice;
  console.log(JSON.stringify({ qbo: "invoice-created", id: I.Id, doc: I.DocNumber, by: user.email }));
  return [{ id: I.Id, docNumber: I.DocNumber || "", total: I.TotalAmt, tax: (I.TxnTaxDetail && I.TxnTaxDetail.TotalTax) || 0, balance: I.Balance }, 200];
}

/* ---------- vendor purchase orders (Connor or Hayes only) ----------
   b = {vendorId, email, lines:[{itemId, qty, cost, desc}], customer (name; Customer/Project on each line, not billable), shipTo (text lines; empty = ship to MAM), memo (to the vendor), note (private)} */
let apAcct = null;
async function createPO(env, g, user, b) {
  if (!isApprover(env, user)) return [{ error: "Only Connor or Hayes can order from vendors." }, 403];
  if (!b || !/^\d+$/.test(String(b.vendorId || ""))) return [{ error: "Pick the vendor." }, 400];
  if (!Array.isArray(b.lines) || !b.lines.length || b.lines.length > 200) return [{ error: "Pick at least one line to order." }, 400];
  if (b.lines.some(l => !/^\d+$/.test(String(l.itemId || "")))) return [{ error: "Some lines aren't linked to a QuickBooks item." }, 400];
  if (!apAcct) {
    const r = await qb(env, g, "/query?query=" + encodeURIComponent("select Id, Name from Account where AccountType = 'Accounts Payable' and Active = true"));
    const a = ((r.QueryResponse || {}).Account || [])[0];
    if (!a) return [{ error: "QuickBooks has no Accounts Payable account." }, 400];
    apAcct = a.Id;
  }
  const cust = b.customer ? await findCustomer(env, g, String(b.customer)) : null;
  const money = v => Math.max(0, Math.round((Number(v) || 0) * 10000) / 10000);
  const Line = b.lines.map(l => { const qty = Math.max(0, Number(l.qty) || 1), c = money(l.cost);
    return { DetailType: "ItemBasedExpenseLineDetail", Amount: Math.round(qty * c * 100) / 100, Description: cut(l.desc, 4000) || undefined,
      ItemBasedExpenseLineDetail: { ItemRef: { value: String(l.itemId) }, Qty: qty, UnitPrice: c, ...(cust ? { CustomerRef: { value: cust.Id }, BillableStatus: "NotBillable" } : {}) } }; });
  const po = { VendorRef: { value: String(b.vendorId) }, APAccountRef: { value: apAcct }, Line, POStatus: "Open", Memo: cut(b.memo, 4000) || undefined, PrivateNote: cut(b.note, 4000) || undefined };
  const email = cut(b.email, 200); if (/@/.test(email)) po.POEmail = { Address: email };
  const shipLines = String(b.shipTo || "").split(/\r?\n/).map(x => cut(x, 500)).filter(Boolean).slice(0, 5);
  if (shipLines.length) { po.ShipAddr = {}; shipLines.forEach((x, i) => { po.ShipAddr["Line" + (i + 1)] = x; }); }
  const last = await lastDocNumber(env, g, "PurchaseOrder");
  if (last) po.DocNumber = String(last + 1);
  const j = await qb(env, g, "/purchaseorder", { method: "POST", json: po });
  const P = j.PurchaseOrder;
  console.log(JSON.stringify({ qbo: "po-created", id: P.Id, doc: P.DocNumber, vendor: b.vendorId, by: user.email }));
  return [{ id: P.Id, docNumber: P.DocNumber || "", total: P.TotalAmt }, 200];
}
async function qbPdf(env, g, entity, id, retried) {
  const c = await getConn(env, g, false, !!retried);
  if (!c) { const e = new Error("QuickBooks isn't connected yet."); e.status = 409; throw e; }
  const r = await fetch(`${apiBase(env)}/v3/company/${c.realmId}/${entity}/${id}/pdf?minorversion=${MINOR}`, { headers: { Authorization: "Bearer " + c.tokens.access, Accept: "application/pdf" } });
  if (r.status === 401 && !retried) return qbPdf(env, g, entity, id, true);
  if (!r.ok) { const e = new Error("QuickBooks couldn't make the PDF (" + r.status + ")"); e.status = 502; throw e; }
  return { pdf: b64big(new Uint8Array(await r.arrayBuffer())) };
}

/* ---------- add an approved new customer (from a customer request) ---------- */
const APPROVERS_DEFAULT = "connor@midamericameter.com,hayes@midamericameter.com";
const cut = (v, n) => String(v == null ? "" : v).replace(/[\u0000-\u001F]/g, " ").trim().slice(0, n);
const qbAddr = a => a && (a.street1 || a.city) ? { Line1: cut(a.street1, 500), Line2: cut(a.street2, 500) || undefined, City: cut(a.city, 255), CountrySubDivisionCode: cut(a.state, 255), PostalCode: cut(a.zip, 30), Country: "USA" } : undefined;
async function createCustomer(env, g, user, b) {
  if (!isApprover(env, user)) return [{ error: "Only Connor or Hayes can approve new customers." }, 403];
  if (!b || typeof b !== "object") return [{ error: "Nothing to add." }, 400];
  const name = cut(b.name, 100).replace(/:/g, " ").replace(/\s+/g, " ");
  if (!name) return [{ error: "Enter the customer's name." }, 400];
  if (await findCustomer(env, g, name)) return [{ error: `“${name}” is already a customer in QuickBooks. Choose it as an existing customer instead.`, exists: true }, 409];
  const parts = cut(b.contact, 200).split(/\s+/).filter(Boolean);
  const c = {
    DisplayName: name, CompanyName: cut(b.company || name, 100),
    GivenName: parts.length > 1 ? cut(parts.slice(0, -1).join(" "), 100) : cut(parts[0], 100) || undefined,
    FamilyName: parts.length > 1 ? cut(parts[parts.length - 1], 100) : undefined,
    PrimaryEmailAddr: /@/.test(b.email || "") ? { Address: cut(b.email, 100) } : undefined, // may hold several addresses, comma-separated
    PrimaryPhone: b.phone ? { FreeFormNumber: cut(b.phone, 30) } : undefined,
    BillAddr: qbAddr(b.bill), ShipAddr: qbAddr(b.ship),
    ResaleNum: b.resaleNum ? cut(b.resaleNum, 16) : undefined,
    Notes: cut(b.notes, 2000) || undefined,
  };
  let termNote = "";
  if (b.terms === "net30") {
    const t = await qb(env, g, "/query?query=" + encodeURIComponent("select Id, Name from Term where Active = true"));
    const term = ((t.QueryResponse || {}).Term || []).find(x => /^net\s*30$/i.test(String(x.Name || "").trim()));
    if (term) c.SalesTermRef = { value: term.Id }; else termNote = "QuickBooks has no “Net 30” term, so terms were left as they are.";
  }
  if (b.customerType) { // e.g. "Distributors"
    try { const t = await qb(env, g, "/query?query=" + encodeURIComponent(`select Id, Name from CustomerType where Name = '${qstr(cut(b.customerType, 100))}'`)); const ct = ((t.QueryResponse || {}).CustomerType || [])[0]; if (ct) c.CustomerTypeRef = { value: ct.Id }; } catch (e) {}
  }
  const copied = [];
  if (b.copyFromId) { // a new branch: copy the parent company's billing setup
    try {
      const p = (await qb(env, g, `/customer/${encodeURIComponent(String(b.copyFromId).replace(/\D/g, ""))}`)).Customer;
      if (p) {
        if (p.SalesTermRef && !c.SalesTermRef) { c.SalesTermRef = p.SalesTermRef; copied.push("terms"); }
        if (p.CustomerTypeRef && !c.CustomerTypeRef) { c.CustomerTypeRef = p.CustomerTypeRef; copied.push("customer type"); }
        if (p.Taxable === false) { c.Taxable = false; if (p.TaxExemptionReasonId) c.TaxExemptionReasonId = p.TaxExemptionReasonId; copied.push("tax exempt"); }
        if (p.ResaleNum && !c.ResaleNum) { c.ResaleNum = p.ResaleNum; copied.push("resale #"); }
        if (p.PaymentMethodRef) c.PaymentMethodRef = p.PaymentMethodRef;
        if (p.PreferredDeliveryMethod) c.PreferredDeliveryMethod = p.PreferredDeliveryMethod;
        if (!b.company && p.CompanyName) c.CompanyName = p.CompanyName;
      }
    } catch (e) { termNote = "Couldn't read the parent company, so its terms and tax setup weren't copied: check them in QuickBooks."; }
  }
  let j;
  try { j = await qb(env, g, "/customer", { method: "POST", json: c }); }
  catch (e) { // QuickBooks can refuse a copied tax setting; add the branch without it rather than not at all
    if (!copied.length || !("Taxable" in c)) throw e;
    delete c.Taxable; delete c.TaxExemptionReasonId; copied.splice(copied.indexOf("tax exempt"), 1);
    j = await qb(env, g, "/customer", { method: "POST", json: c });
    termNote = (termNote ? termNote + " " : "") + "QuickBooks wouldn't take the copied tax exemption: set the branch tax exempt in QuickBooks.";
  }
  console.log(JSON.stringify({ qbo: "customer-created", id: j.Customer.Id, by: user.email, branchOf: b.copyFromId || undefined }));
  const att = await attachDocs(env, g, j.Customer.Id, b);
  return [{ ok: true, customer: mapCustomer(j.Customer), termNote, copied, ...att }, 200];
}
const isApprover = (env, user) => String(env.CUSTOMER_APPROVERS || APPROVERS_DEFAULT).toLowerCase().split(",").map(x => x.trim()).includes(user.email);
async function attachToExisting(env, g, user, b) {
  if (!isApprover(env, user)) return [{ error: "Only Connor or Hayes can approve new customers." }, 403];
  const cust = b && await findCustomer(env, g, cut(b.name, 100));
  if (!cust) return [{ error: `“${b && b.name}” isn't a customer in QuickBooks.` }, 404];
  return [{ ok: true, ...await attachDocs(env, g, cust.Id, b) }, 200];
}

/* ---------- attachments on the customer record (QuickBooks "Attachments") ---------- */
const QB_TYPES = new Set(["application/pdf", "image/jpeg", "image/png"]); // QuickBooks doesn't accept HEIC
async function attachDocs(env, g, customerId, b) {
  const attached = [], skipped = [];
  const files = [];
  if (b.formPdf && typeof b.formPdf === "string" && b.formPdf.length < 8_000_000) {
    try { files.push({ name: cut(b.formName || "New customer form.pdf", 100), type: "application/pdf", bytes: unb64(b.formPdf) }); } catch (e) { skipped.push({ name: "New customer form", why: "couldn't be read" }); }
  }
  let certs = [];
  if (b.requestId) { try { certs = await g.requestCerts(b.requestId); } catch (e) { skipped.push({ name: "Certificates", why: "couldn't be read from SharePoint" }); } }
  for (const f of certs) {
    if (!QB_TYPES.has(f.type)) { skipped.push({ name: f.name, why: "QuickBooks doesn't accept this file type; it's in SharePoint with the request" }); continue; }
    try { files.push({ name: f.name, type: f.type, bytes: await g.download(f.path) }); } catch (e) { skipped.push({ name: f.name, why: "couldn't be read from SharePoint" }); }
  }
  for (const f of files) {
    try { await qbUpload(env, g, "Customer", customerId, f); attached.push(f.name); }
    catch (e) { skipped.push({ name: f.name, why: e.message || "QuickBooks didn't accept it" }); }
  }
  return { attached, skipped };
}
async function qbUpload(env, g, entityType, entityId, f, retried) {
  const c = await getConn(env, g, false, !!retried);
  if (!c) throw new Error("QuickBooks isn't connected.");
  const boundary = "mta" + b64url(crypto.getRandomValues(new Uint8Array(12)));
  const meta = JSON.stringify({ AttachableRef: [{ EntityRef: { type: entityType, value: String(entityId) } }], FileName: f.name, ContentType: f.type });
  const safe = f.name.replace(/"/g, "");
  const head = enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="file_metadata_01"\r\nContent-Type: application/json\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Disposition: form-data; name="file_content_01"; filename="${safe}"\r\nContent-Type: ${f.type}\r\n\r\n`);
  const tail = enc.encode(`\r\n--${boundary}--\r\n`);
  const body = new Uint8Array(head.length + f.bytes.length + tail.length);
  body.set(head, 0); body.set(f.bytes, head.length); body.set(tail, head.length + f.bytes.length);
  const r = await fetch(`${apiBase(env)}/v3/company/${c.realmId}/upload?minorversion=${MINOR}`, {
    method: "POST", headers: { Authorization: "Bearer " + c.tokens.access, Accept: "application/json", "Content-Type": `multipart/form-data; boundary=${boundary}` }, body,
  });
  if (r.status === 401 && !retried) return qbUpload(env, g, entityType, entityId, f, true);
  const j = await r.json().catch(() => ({}));
  const fault = j.Fault || (j.AttachableResponse && j.AttachableResponse[0] && j.AttachableResponse[0].Fault);
  if (!r.ok || fault) {
    const e0 = fault && fault.Error && fault.Error[0];
    console.error(JSON.stringify({ qbo: "upload", status: r.status, message: e0 && (e0.Detail || e0.Message), intuit_tid: r.headers.get("intuit_tid") || "" }));
    throw new Error(e0 ? (e0.Detail || e0.Message) : "QuickBooks error " + r.status);
  }
  return j;
}

/* the estimate as QuickBooks prints it, for attaching to a follow-up email */
function b64big(bytes) { let s = ""; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000)); return btoa(s); }
async function estimatePdf(env, g, id, retried) {
  const c = await getConn(env, g, false, !!retried);
  if (!c) { const e = new Error("QuickBooks isn't connected yet."); e.status = 409; throw e; }
  const r = await fetch(`${apiBase(env)}/v3/company/${c.realmId}/estimate/${id}/pdf?minorversion=${MINOR}`, { headers: { Authorization: "Bearer " + c.tokens.access, Accept: "application/pdf" } });
  if (r.status === 401 && !retried) return estimatePdf(env, g, id, true);
  if (!r.ok) { const e = new Error("QuickBooks couldn't make the estimate PDF (" + r.status + ")"); e.status = 502; throw e; }
  return { pdf: b64big(new Uint8Array(await r.arrayBuffer())) };
}

/* QuickBooks sales-form custom fields (Account and Settings › Sales › Custom fields): find the one named like "PO Number" */
let poDef = { at: 0, def: null };
async function poFields(env, g, po) {
  const val = cut(po, 31);
  if (Date.now() - poDef.at > 3600e3) {
    poDef = { at: Date.now(), def: null };
    try {
      const p = (await qb(env, g, "/preferences")).Preferences || {};
      const groups = ((p.SalesFormsPrefs || {}).CustomField) || [];
      const all = groups.flatMap(x => x.CustomField || []);
      for (const i of [1, 2, 3]) {
        const name = (all.find(x => x.Name === `SalesFormsPrefs.SalesCustomName${i}`) || {}).StringValue || "";
        const on = (all.find(x => x.Name === `SalesFormsPrefs.UseSalesCustom${i}`) || {}).BooleanValue;
        if (on && /^\s*p\.?\s*o\.?\s*(number|no\.?|#)?\s*$/i.test(name)) { poDef.def = { id: String(i), name }; break; }
      }
    } catch (e) {}
  }
  if (poDef.def) return { CustomField: [{ DefinitionId: poDef.def.id, Name: poDef.def.name, Type: "StringType", StringValue: val }] };
  return { CustomerMemo: { value: "PO # " + cut(po, 100) } };
}
