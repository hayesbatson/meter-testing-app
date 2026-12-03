/* FedEx and UPS connections for shipping labels, rates and pickups (keys are Worker secrets, never in the repo).
   /ship/check: signs in to each carrier (test and live) and reports which works; no account details are returned. */
async function fedexToken(env, live) {
  const r = await fetch(`https://${live ? "apis" : "apis-sandbox"}.fedex.com/oauth/token`, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: env.FEDEX_API_KEY || "", client_secret: env.FEDEX_SECRET_KEY || "" }),
  });
  const j = await r.json().catch(() => ({}));
  return { ok: r.ok && !!j.access_token, status: r.status, why: r.ok ? "" : ((j.errors && j.errors[0] && j.errors[0].message) || "") };
}
async function upsToken(env, live) {
  const r = await fetch(`https://${live ? "onlinetools" : "wwwcie"}.ups.com/security/v1/oauth/token`, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: "Basic " + btoa((env.UPS_CLIENT_ID || "") + ":" + (env.UPS_CLIENT_SECRET || "")), "x-merchant-id": env.UPS_ACCOUNT || "" },
    body: "grant_type=client_credentials",
  });
  const j = await r.json().catch(() => ({}));
  return { ok: r.ok && !!j.access_token, status: r.status, why: r.ok ? "" : ((j.response && j.response.errors && j.response.errors[0] && j.response.errors[0].message) || "") };
}
export async function handleShip(req, env, url, json, verifyUser) {
  const user = await verifyUser(req, env);
  if (!user) return json({ error: "Sign in to the Meter Testing App first." }, 401);
  if (url.pathname === "/ship/check") {
    const has = k => !!(env[k] && String(env[k]).trim());
    const out = { secrets: Object.fromEntries(["FEDEX_API_KEY", "FEDEX_SECRET_KEY", "FEDEX_ACCOUNT", "UPS_CLIENT_ID", "UPS_CLIENT_SECRET", "UPS_ACCOUNT"].map(k => [k, has(k)])) };
    out.fedexTest = await fedexToken(env, false).catch(e => ({ ok: false, why: e.message }));
    out.fedexLive = await fedexToken(env, true).catch(e => ({ ok: false, why: e.message }));
    out.upsTest = await upsToken(env, false).catch(e => ({ ok: false, why: e.message }));
    out.upsLive = await upsToken(env, true).catch(e => ({ ok: false, why: e.message }));
    return json(out);
  }
  return json({ error: "Not found" }, 404);
}
