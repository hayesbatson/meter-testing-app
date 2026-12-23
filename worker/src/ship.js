/* FedEx and UPS: rates, labels, pickups and voids for the Meter Testing App (signed-in MAM users only).
   Keys are Worker secrets (FEDEX_API_KEY, FEDEX_SECRET_KEY, FEDEX_ACCOUNT, UPS_CLIENT_ID, UPS_CLIENT_SECRET, UPS_ACCOUNT), never in the repo.
   FEDEX_ENV / UPS_ENV in wrangler.toml choose the carrier's test system ("sandbox"/"test") or "production".
   Labels made on a test system are samples: they can't be shipped and aren't billed. */

const FROM = { company: "Mid America Meter LLC", attn: "Shipping", street1: "1985 County Road 90", street2: "Ste 200", city: "Maple Plain", state: "MN", zip: "55359", phone: "7634788041" };
const FEDEX_SERVICES = {
  FEDEX_GROUND: "FedEx Ground", GROUND_HOME_DELIVERY: "FedEx Home Delivery", FEDEX_EXPRESS_SAVER: "FedEx Express Saver", FEDEX_2_DAY: "FedEx 2Day",
  FEDEX_2_DAY_AM: "FedEx 2Day A.M.", STANDARD_OVERNIGHT: "FedEx Standard Overnight", PRIORITY_OVERNIGHT: "FedEx Priority Overnight", FIRST_OVERNIGHT: "FedEx First Overnight",
};
const UPS_SERVICES = { "03": "UPS Ground", "12": "UPS 3 Day Select", "02": "UPS 2nd Day Air", "59": "UPS 2nd Day Air A.M.", "13": "UPS Next Day Air Saver", "01": "UPS Next Day Air", "14": "UPS Next Day Air Early" };

const fedexLive = env => String(env.FEDEX_ENV || "sandbox") === "production";
const upsLive = env => String(env.UPS_ENV || "test") === "production";
const fxAcct = env => (fedexLive(env) ? env.FEDEX_ACCOUNT : (env.FEDEX_TEST_ACCOUNT || env.FEDEX_ACCOUNT));
const fedexBase = (env, live) => `https://${(live ?? fedexLive(env)) ? "apis" : "apis-sandbox"}.fedex.com`;
const upsBase = (env, live) => `https://${(live ?? upsLive(env)) ? "onlinetools" : "wwwcie"}.ups.com`;
const s = (v, n = 100) => String(v == null ? "" : v).replace(/[\u0000-\u001F]/g, " ").trim().slice(0, n);
const digits = v => String(v || "").replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "").slice(0, 15);
const money = v => Math.round((Number(v) || 0) * 100) / 100;
const arr = v => (Array.isArray(v) ? v : v ? [v] : []);

/* ---------- sign-in to each carrier (tokens cached in this Worker instance) ---------- */
const tok = {};
async function fedexToken(env, live) {
  live = live ?? fedexLive(env); const k = "fx" + live;
  if (tok[k] && tok[k].exp > Date.now()) return tok[k].v;
  const r = await fetch(`${fedexBase(env, live)}/oauth/token`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: (live && env.FEDEX_PROD_API_KEY) || env.FEDEX_API_KEY || "", client_secret: (live && env.FEDEX_PROD_SECRET_KEY) || env.FEDEX_SECRET_KEY || "" }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw carrierErr("FedEx", r.status, j);
  tok[k] = { v: j.access_token, exp: Date.now() + ((j.expires_in || 3600) - 120) * 1000 };
  return tok[k].v;
}
async function upsToken(env, live) {
  live = live ?? upsLive(env); const k = "ups" + live;
  if (tok[k] && tok[k].exp > Date.now()) return tok[k].v;
  const r = await fetch(`${upsBase(env, live)}/security/v1/oauth/token`, { method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: "Basic " + btoa((env.UPS_CLIENT_ID || "") + ":" + (env.UPS_CLIENT_SECRET || "")), "x-merchant-id": env.UPS_ACCOUNT || "" },
    body: "grant_type=client_credentials" });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw carrierErr("UPS", r.status, j);
  tok[k] = { v: j.access_token, exp: Date.now() + ((Number(j.expires_in) || 3600) - 120) * 1000 };
  return tok[k].v;
}
function carrierErr(who, status, j) {
  const m = (j && j.errors && j.errors[0] && (j.errors[0].message || j.errors[0].code))
    || (j && j.response && j.response.errors && j.response.errors[0] && j.response.errors[0].message) || "";
  const e = new Error(`${who}: ${m || "error " + status}`); e.status = status >= 400 && status < 500 ? 400 : 502; e.carrier = who; return e;
}
async function fx(env, path, body, method = "POST") {
  const r = await fetch(fedexBase(env) + path, { method, headers: { Authorization: "Bearer " + await fedexToken(env), "Content-Type": "application/json", "X-locale": "en_US" }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { console.error(JSON.stringify({ fedex: path, status: r.status, errors: j.errors, transactionId: j.transactionId })); throw carrierErr("FedEx", r.status, j); }
  return j;
}
async function ups(env, path, body, method = "POST") {
  const r = await fetch(upsBase(env) + path, { method, headers: { Authorization: "Bearer " + await upsToken(env), "Content-Type": "application/json", transId: crypto.randomUUID().slice(0, 32), transactionSrc: "MTA" }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { console.error(JSON.stringify({ ups: path, status: r.status, errors: j.response && j.response.errors })); throw carrierErr("UPS", r.status, j); }
  return j;
}

/* ---------- addresses and packages ---------- */
function cleanTo(t) {
  t = t || {};
  const o = { company: s(t.company, 35), attn: s(t.attn, 35), street1: s(t.street1, 35), street2: s(t.street2, 35), city: s(t.city, 30), state: s(t.state, 2).toUpperCase(), zip: s(t.zip, 10), phone: digits(t.phone), email: s(t.email, 80), residential: !!t.residential };
  if (!o.street1 || !o.city || !/^[A-Z]{2}$/.test(o.state) || !/^\d{5}(-\d{4})?$/.test(o.zip)) { const e = new Error("Enter the full ship-to address: street, city, 2-letter state and ZIP."); e.status = 400; throw e; }
  return o;
}
function cleanPkgs(p) {
  const list = arr(p).slice(0, 20).map(x => ({ weight: Math.max(0.1, Math.round((Number(x && x.weight) || 0) * 10) / 10), length: Math.round(Number(x && x.length) || 0), width: Math.round(Number(x && x.width) || 0), height: Math.round(Number(x && x.height) || 0) }));
  if (!list.length || list.some(x => !(x.weight > 0.1 || x.weight === 0.1))) { const e = new Error("Enter the weight of each box."); e.status = 400; throw e; }
  return list;
}
const fxAddr = a => ({ streetLines: [a.street1, a.street2].filter(Boolean), city: a.city, stateOrProvinceCode: a.state, postalCode: a.zip, countryCode: "US", ...(a.residential ? { residential: true } : {}) });
const fxParty = a => ({ contact: { ...(a.attn || !a.company ? { personName: a.attn || "Receiving" } : {}), ...(a.company ? { companyName: a.company } : {}), phoneNumber: a.phone || FROM.phone }, address: fxAddr(a) });
const fxPkg = (p, ref) => ({ weight: { units: "LB", value: p.weight }, ...(p.length && p.width && p.height ? { dimensions: { length: p.length, width: p.width, height: p.height, units: "IN" } } : {}), ...(ref ? { customerReferences: [{ customerReferenceType: "CUSTOMER_REFERENCE", value: s(ref, 30) }] } : {}) });
const upsAddr = a => ({ AddressLine: [a.street1, a.street2].filter(Boolean), City: a.city, StateProvinceCode: a.state, PostalCode: a.zip, CountryCode: "US", ...(a.residential ? { ResidentialAddressIndicator: "" } : {}) });
const upsParty = (a, extra) => ({ Name: a.company || a.attn || "Receiving", ...(a.attn && a.attn !== a.company ? { AttentionName: a.attn } : {}), ...(a.phone ? { Phone: { Number: a.phone } } : {}), Address: upsAddr(a), ...(extra || {}) });
const upsPkg = (p, ref, forShip) => ({ [forShip ? "Packaging" : "PackagingType"]: { Code: "02" },
  ...(p.length && p.width && p.height ? { Dimensions: { UnitOfMeasurement: { Code: "IN" }, Length: String(p.length), Width: String(p.width), Height: String(p.height) } } : {}),
  PackageWeight: { UnitOfMeasurement: { Code: "LBS" }, Weight: String(p.weight) }, ...(ref && forShip ? { ReferenceNumber: [{ Value: s(ref, 35) }] } : {}) });

/* ---------- rates ---------- */
/* FedEx Ground certified Dec 23, 2026 (case 27902873); Express Dec 8 (case 27826294). FEDEX_GROUND_OK = "1" allows it; "0" hides it again. */
const FX_GROUND = ["FEDEX_GROUND", "GROUND_HOME_DELIVERY"];
const fxGroundOff = env => fedexLive(env) && String(env.FEDEX_GROUND_OK || "") !== "1";
async function fedexRates(env, to, pkgs) {
  const j = await fx(env, "/rate/v1/rates/quotes", { accountNumber: { value: fxAcct(env) }, rateRequestControlParameters: { returnTransitTimes: true },
    requestedShipment: { shipper: { address: fxAddr(FROM) }, recipient: { address: fxAddr(to) }, pickupType: "USE_SCHEDULED_PICKUP", rateRequestType: ["ACCOUNT", "LIST"], requestedPackageLineItems: pkgs.map(p => fxPkg(p)) } });
  return arr(j.output && j.output.rateReplyDetails).filter(d => !(fxGroundOff(env) && FX_GROUND.includes(d.serviceType))).map(d => {
    const det = arr(d.ratedShipmentDetails); const acct = det.find(x => x.rateType === "ACCOUNT") || det[0] || {};
    const c = d.commit || {}; const dd = c.dateDetail || {};
    return { carrier: "FedEx", service: d.serviceType, name: FEDEX_SERVICES[d.serviceType] || d.serviceName || d.serviceType, amount: money(acct.totalNetCharge != null ? acct.totalNetCharge : acct.totalNetFedExCharge), list: money((det.find(x => x.rateType === "LIST") || {}).totalNetCharge), days: c.transitDays && c.transitDays.description || "", arrives: dd.dayFormat || d.operationalDetail && d.operationalDetail.deliveryDate || "" };
  }).filter(r => r.amount > 0).sort((a, c) => a.amount - c.amount).filter((r, i, all) => all.findIndex(x => x.service === r.service) === i);
}
async function upsRates(env, to, pkgs) {
  const j = await ups(env, "/api/rating/v2409/Shoptimeintransit", { RateRequest: { Request: { RequestOption: "Shoptimeintransit" }, Shipment: {
    Shipper: upsParty(FROM, { ShipperNumber: env.UPS_ACCOUNT }), ShipFrom: upsParty(FROM), ShipTo: upsParty(to),
    PaymentDetails: { ShipmentCharge: [{ Type: "01", BillShipper: { AccountNumber: env.UPS_ACCOUNT } }] }, ShipmentRatingOptions: { NegotiatedRatesIndicator: "" },
    DeliveryTimeInformation: { PackageBillType: "03" }, ShipmentTotalWeight: { UnitOfMeasurement: { Code: "LBS" }, Weight: String(Math.max(1, Math.ceil(pkgs.reduce((a, p) => a + p.weight, 0)))) },
    NumOfPieces: String(pkgs.length), Package: pkgs.map(p => upsPkg(p)) } } });
  return arr(j.RateResponse && j.RateResponse.RatedShipment).map(r => {
    const neg = r.NegotiatedRateCharges && r.NegotiatedRateCharges.TotalCharge && r.NegotiatedRateCharges.TotalCharge.MonetaryValue;
    const t = r.TimeInTransit && r.TimeInTransit.ServiceSummary && r.TimeInTransit.ServiceSummary.EstimatedArrival || {};
    const code = r.Service && r.Service.Code;
    return { carrier: "UPS", service: code, name: UPS_SERVICES[code] || "UPS service " + code, amount: money(neg != null ? neg : r.TotalCharges && r.TotalCharges.MonetaryValue), list: money(r.TotalCharges && r.TotalCharges.MonetaryValue),
      days: t.BusinessDaysInTransit ? t.BusinessDaysInTransit + " business day" + (t.BusinessDaysInTransit === "1" ? "" : "s") : (r.GuaranteedDelivery && r.GuaranteedDelivery.BusinessDaysInTransit ? r.GuaranteedDelivery.BusinessDaysInTransit + " business days" : ""),
      arrives: t.Arrival && t.Arrival.Date ? `${t.Arrival.Date.slice(4, 6)}/${t.Arrival.Date.slice(6, 8)}` : "" };
  }).filter(r => r.amount > 0).sort((a, c) => a.amount - c.amount).filter((r, i, all) => all.findIndex(x => x.service === r.service) === i);
}

/* ---------- labels ---------- */
/* bill the label to the receiver's or a third party's carrier account instead of ours:
   b.bill = { type: "receiver" | "third", account, zip, country } */
function billOf(b, to) {
  const x = b && b.bill;
  if (!x || !["receiver", "third"].includes(x.type)) return null;
  const account = s(String(x.account || "").replace(/\s+/g, ""), 20);
  if (!account) throw new Error("Enter their carrier account number to bill their account.");
  const zip = s(x.zip || (x.type === "receiver" ? to.zip : ""), 10);
  if (x.type === "third" && !zip) throw new Error("Enter the ZIP code on the third party's account.");
  return { type: x.type, account, zip, country: s(x.country || "US", 2) };
}
async function fedexLabel(env, b, to, pkgs) {
  const bill = billOf(b, to);
  if (fxGroundOff(env) && FX_GROUND.includes(String(b.service))) throw new Error("FedEx Ground isn't approved for our labels yet. Use UPS Ground or a FedEx Express service.");
  const j = await fx(env, "/ship/v1/shipments", { labelResponseOptions: "LABEL", accountNumber: { value: fxAcct(env) }, requestedShipment: {
    shipper: fxParty(FROM), recipients: [fxParty(to)], shipDatestamp: b.date || new Date().toISOString().slice(0, 10), serviceType: s(b.service, 40), packagingType: "YOUR_PACKAGING",
    pickupType: "USE_SCHEDULED_PICKUP", blockInsightVisibility: false, shippingChargesPayment: bill ? { paymentType: bill.type === "receiver" ? "RECIPIENT" : "THIRD_PARTY", payor: { responsibleParty: { accountNumber: { value: bill.account }, address: { postalCode: bill.zip, countryCode: bill.country } } } } : { paymentType: "SENDER" },
    labelSpecification: { imageType: b.zpl ? "ZPLII" : "PNG", labelStockType: b.zpl ? "STOCK_4X6" : "PAPER_4X6", labelFormatType: "COMMON2D" },
    rateRequestType: ["ACCOUNT"], requestedPackageLineItems: pkgs.map(p => fxPkg(p, b.ref)) } });
  const t = arr(j.output && j.output.transactionShipments)[0] || {};
  const pieces = arr(t.pieceResponses);
  const rate = t.completedShipmentDetail && t.completedShipmentDetail.shipmentRating && arr(t.completedShipmentDetail.shipmentRating.shipmentRateDetails)[0];
  const charge = rate ? (rate.totalNetCharge != null ? rate.totalNetCharge : rate.totalNetFedExCharge) : pieces.reduce((a, p) => a + (Number(p.netRateAmount) || 0), 0);
  return { carrier: "FedEx", service: b.service, tracking: t.masterTrackingNumber || (pieces[0] && pieces[0].trackingNumber) || "", trackings: pieces.map(p => p.trackingNumber),
    charge: bill ? 0 : money(charge), billed: bill ? { type: bill.type, account: bill.account } : null, labels: pieces.flatMap(p => arr(p.packageDocuments).filter(d => d.encodedLabel).map(d => ({ format: b.zpl ? "zpl" : "png", data: d.encodedLabel }))) };
}
async function upsLabel(env, b, to, pkgs) {
  const bill = billOf(b, to);
  const charge = bill ? (bill.type === "receiver" ? { Type: "01", BillReceiver: { AccountNumber: bill.account, Address: { PostalCode: bill.zip } } } : { Type: "01", BillThirdParty: { AccountNumber: bill.account, Address: { PostalCode: bill.zip, CountryCode: bill.country } } }) : { Type: "01", BillShipper: { AccountNumber: env.UPS_ACCOUNT } };
  const j = await ups(env, "/api/shipments/v2409/ship", { ShipmentRequest: { Request: { RequestOption: "nonvalidate" }, Shipment: {
    Description: s(b.ref || "Meters and parts", 35), Shipper: upsParty(FROM, { ShipperNumber: env.UPS_ACCOUNT }), ShipFrom: upsParty(FROM), ShipTo: upsParty(to),
    PaymentInformation: { ShipmentCharge: [charge] }, ...(bill ? {} : { ShipmentRatingOptions: { NegotiatedRatesIndicator: "" } }),
    Service: { Code: s(b.service, 3) }, Package: pkgs.map(p => upsPkg(p, b.ref, true)) },
    LabelSpecification: { LabelImageFormat: { Code: b.zpl ? "ZPL" : "GIF" }, LabelStockSize: { Height: "6", Width: "4" } } } });
  const r = j.ShipmentResponse && j.ShipmentResponse.ShipmentResults || {};
  const neg = r.NegotiatedRateCharges && r.NegotiatedRateCharges.TotalCharge && r.NegotiatedRateCharges.TotalCharge.MonetaryValue;
  const pk = arr(r.PackageResults);
  return { carrier: "UPS", service: b.service, tracking: r.ShipmentIdentificationNumber || (pk[0] && pk[0].TrackingNumber) || "", trackings: pk.map(p => p.TrackingNumber),
    charge: bill ? 0 : money(neg != null ? neg : r.ShipmentCharges && r.ShipmentCharges.TotalCharges && r.ShipmentCharges.TotalCharges.MonetaryValue), billed: bill ? { type: bill.type, account: bill.account } : null,
    labels: pk.map(p => ({ format: b.zpl ? "zpl" : "gif", data: p.ShippingLabel && p.ShippingLabel.GraphicImage })).filter(l => l.data) };
}

/* ---------- pickups (one call books the driver; fees are charged by the carrier) ---------- */
/* fit the requested ready/close times to what FedEx allows at the shop that day (it needs the packages reachable for accessTime, e.g. 6 h) */
const hm = t => { const [h, m] = String(t).split(":").map(Number); return h * 60 + (m || 0); };
const hhmm = n => String(Math.floor(n / 60)).padStart(2, "0") + ":" + String(n % 60).padStart(2, "0");
async function fedexPickupTimes(env, b) {
  let av; try { av = await fedexPickupAvail(env, b); } catch (e) { return { ready: b.ready || "13:00", close: b.close || "16:30" }; }
  const carrier = b.express ? "FDXE" : "FDXG";
  const opt = (av.options || []).find(o => o.carrier === carrier && o.pickupDate === b.date);
  if (!opt || opt.available === false) throw new Error(`FedEx has no ${b.express ? "Express" : "Ground"} pickup at the shop on ${b.date}. Try the next business day.`);
  const nowCT = new Date(Date.now() - 6 * 3600e3), nowMin = nowCT.getUTCHours() * 60 + nowCT.getUTCMinutes();
  const today = nowCT.toISOString().slice(0, 10);
  if (opt.cutOffTime && b.date === today && nowMin > hm(opt.cutOffTime)) throw new Error(`Today's FedEx ${b.express ? "Express" : "Ground"} pickup had to be booked by ${(h => `${h % 12 || 12}:${String(hm(opt.cutOffTime) % 60).padStart(2, "0")} ${h >= 12 ? "pm" : "am"}`)(Math.floor(hm(opt.cutOffTime) / 60))}. Book it for the next business day.`);
  const readyOpts = (opt.readyTimeOptions || []).map(hm), lateOpts = (opt.latestTimeOptions || []).map(hm);
  const want = hm(b.ready || "13:00");
  // earliest ready time FedEx offers (not before now): the labels are already printed, and it gives the earliest "reachable until" time
  const floor = b.date === today ? nowMin : 0;
  let ready = readyOpts.length ? (readyOpts.find(x => x >= floor) ?? readyOpts[readyOpts.length - 1]) : want;
  const access = opt.accessTime ? (opt.accessTime.hours || 0) * 60 + (opt.accessTime.minutes || 0) : 0;
  const needClose = Math.max(hm(b.close || "16:30"), ready + access);
  let close = lateOpts.length ? (lateOpts.find(x => x >= needClose) ?? lateOpts[lateOpts.length - 1]) : needClose;
  return { ready: hhmm(ready), close: hhmm(close), cutOff: opt.cutOffTime ? hhmm(hm(opt.cutOffTime)) : "", changed: hhmm(ready) !== (b.ready || "13:00") || hhmm(close) !== (b.close || "16:30") };
}
async function fedexPickup(env, b) {
  const t = await fedexPickupTimes(env, b); b = { ...b, ready: t.ready, close: t.close };
  const sameDay = b.date === new Date(Date.now() - 6 * 3600e3).toISOString().slice(0, 10);
  const j = await fx(env, "/pickup/v1/pickups", { associatedAccountNumber: { value: fxAcct(env) }, originDetail: {
    pickupLocation: { contact: { personName: FROM.attn, companyName: FROM.company, phoneNumber: FROM.phone }, address: fxAddr(FROM) },
    readyDateTimestamp: `${b.date}T${b.ready || "13:00"}:00`, customerCloseTime: `${b.close || "16:30"}:00`, pickupDateType: sameDay ? "SAME_DAY" : "FUTURE_DAY", packageLocation: "FRONT" },
    carrierCode: b.express ? "FDXE" : "FDXG", totalWeight: { units: "LB", value: Math.max(1, Number(b.weight) || 1) }, packageCount: Math.max(1, Number(b.count) || 1) });
  return { carrier: "FedEx", confirmation: j.output && j.output.pickupConfirmationCode || "", location: j.output && j.output.location || "", ready: t.ready, close: t.close, timesChanged: !!t.changed };
}
/* what FedEx offers at the shop for a carrier and day (no booking) */
async function fedexPickupAvail(env, b) {
  const j = await fx(env, "/pickup/v1/pickups/availabilities", { pickupAddress: fxAddr(FROM), pickupRequestType: ["SAME_DAY", "FUTURE_DAY"],
    carriers: [b.express ? "FDXE" : "FDXG"], countryRelationship: "DOMESTIC", dispatchDate: b.date, customerCloseTime: `${b.close || "16:30"}:00`, packageReadyTime: `${b.ready || "13:00"}:00` });
  return j.output || j;
}
async function upsPickup(env, b) {
  const j = await ups(env, "/api/pickupcreation/v2409/pickup", { PickupCreationRequest: { RatePickupIndicator: "Y", Shipper: { Account: { AccountNumber: env.UPS_ACCOUNT, AccountCountryCode: "US" } },
    PickupDateInfo: { CloseTime: (b.close || "16:30").replace(":", ""), ReadyTime: (b.ready || "13:00").replace(":", ""), PickupDate: String(b.date).replace(/-/g, "") },
    PickupAddress: { CompanyName: FROM.company, ContactName: FROM.attn, AddressLine: [FROM.street1, FROM.street2].filter(Boolean).join(" ").slice(0, 73), City: FROM.city, StateProvince: FROM.state, PostalCode: FROM.zip, CountryCode: "US", ResidentialIndicator: "N", Phone: { Number: FROM.phone } },
    AlternateAddressIndicator: "N", PickupPiece: [{ ServiceCode: "003", Quantity: String(Math.max(1, Number(b.count) || 1)), DestinationCountryCode: "US", ContainerCode: "01" }],
    TotalWeight: { Weight: String(Math.max(1, Math.ceil(Number(b.weight) || 1))), UnitOfMeasurement: "LBS" }, OverweightIndicator: "N", PaymentMethod: "01" } });
  const r = j.PickupCreationResponse || {};
  return { carrier: "UPS", confirmation: r.PRN || "", charge: money(r.RateResult && r.RateResult.GrandTotalOfAllCharge) };
}

/* ---------- void a label made by mistake ---------- */
async function voidLabel(env, carrier, tracking) {
  if (carrier === "FedEx") { await fx(env, "/ship/v1/shipments/cancel", { accountNumber: { value: fxAcct(env) }, trackingNumber: s(tracking, 40), deletionControl: "DELETE_ALL_PACKAGES" }, "PUT"); return { ok: true }; }
  await ups(env, `/api/shipments/v2409/void/cancel/${encodeURIComponent(s(tracking, 40))}`, null, "DELETE"); return { ok: true };
}

export async function handleShip(req, env, url, json, verifyUser) {
  const user = await verifyUser(req, env);
  if (!user) return json({ error: "Sign in to the Meter Testing App first." }, 401);
  const path = url.pathname;
  if (path === "/ship/check") {
    const has = k => !!(env[k] && String(env[k]).trim());
    const out = { fedexEnv: fedexLive(env) ? "production" : "sandbox", upsEnv: upsLive(env) ? "production" : "test", secrets: Object.fromEntries(["FEDEX_API_KEY", "FEDEX_SECRET_KEY", "FEDEX_PROD_API_KEY", "FEDEX_PROD_SECRET_KEY", "FEDEX_ACCOUNT", "FEDEX_TEST_ACCOUNT", "UPS_CLIENT_ID", "UPS_CLIENT_SECRET", "UPS_ACCOUNT"].map(k => [k, has(k)])) };
    for (const [k, f] of [["fedexTest", () => fedexToken(env, false)], ["fedexLive", () => fedexToken(env, true)], ["upsTest", () => upsToken(env, false)], ["upsLive", () => upsToken(env, true)]]) {
      try { await f(); out[k] = { ok: true }; } catch (e) { out[k] = { ok: false, why: e.message }; }
    }
    return json(out);
  }
  if (req.method !== "POST") return json({ error: "Not allowed" }, 405);
  const b0 = await req.json().catch(() => null);
  if (!b0) return json({ error: "Nothing to send." }, 400);
  /* fedexTest: Connor/Hayes can make FedEx TEST-system rates and labels while FedEx is live (for certification samples, e.g. Ground). Ground is allowed there. */
  const approvers = String(env.CUSTOMER_APPROVERS || "connor@midamericameter.com,hayes@midamericameter.com").toLowerCase().split(",").map(x => x.trim());
  const fxTest = b0.fedexTest === true && approvers.includes(String(user.email || "").toLowerCase());
  if (fxTest) env = { ...env, FEDEX_ENV: "sandbox" };
  const b = b0;
  try {
    if (path === "/ship/rates") {
      const to = cleanTo(b.to), pkgs = cleanPkgs(b.packages);
      const want = arr(b.carriers).map(String);
      const tasks = [];
      if (want.includes("FedEx")) tasks.push(fedexRates(env, to, pkgs).then(r => ({ r }), e => ({ err: e.message })));
      if (want.includes("UPS")) tasks.push(upsRates(env, to, pkgs).then(r => ({ r }), e => ({ err: e.message })));
      const res = await Promise.all(tasks);
      return json({ rates: res.flatMap(x => x.r || []).sort((a, c) => a.amount - c.amount), errors: res.filter(x => x.err).map(x => x.err), test: { FedEx: !fedexLive(env), UPS: !upsLive(env) } });
    }
    if (path === "/ship/label") {
      const to = cleanTo(b.to), pkgs = cleanPkgs(b.packages);
      const out = b.carrier === "FedEx" ? await fedexLabel(env, b, to, pkgs) : b.carrier === "UPS" ? await upsLabel(env, b, to, pkgs) : null;
      if (!out) return json({ error: "Pick FedEx or UPS." }, 400);
      console.log(JSON.stringify({ ship: "label", carrier: out.carrier, tracking: out.tracking, charge: out.charge, by: user.email, test: b.carrier === "FedEx" ? !fedexLive(env) : !upsLive(env) }));
      return json({ ...out, test: b.carrier === "FedEx" ? !fedexLive(env) : !upsLive(env) });
    }
    if (path === "/ship/pickupavail") return json(await fedexPickupAvail(env, b));
    if (path === "/ship/pickuptry") { // temporary diagnostics (Dec 23): raw FedEx answer for a pickup body; books if FedEx accepts
      const r = await fetch(fedexBase(env) + "/pickup/v1/pickups", { method: "POST", headers: { Authorization: "Bearer " + await fedexToken(env), "Content-Type": "application/json", "X-locale": "en_US" },
        body: JSON.stringify({ associatedAccountNumber: { value: fxAcct(env) }, ...b.body, originDetail: { pickupLocation: { contact: { personName: FROM.attn, companyName: FROM.company, phoneNumber: FROM.phone }, address: fxAddr(FROM) }, ...(b.body.originDetail || {}) } }) });
      return json({ status: r.status, body: await r.json().catch(() => ({})) });
    }
    if (path === "/ship/pickup") {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(b.date || ""))) return json({ error: "Pick the pickup date." }, 400);
      const out = b.carrier === "FedEx" ? await fedexPickup(env, b) : b.carrier === "UPS" ? await upsPickup(env, b) : null;
      if (!out) return json({ error: "Pick FedEx or UPS." }, 400);
      console.log(JSON.stringify({ ship: "pickup", ...out, date: b.date, by: user.email }));
      return json({ ...out, test: b.carrier === "FedEx" ? !fedexLive(env) : !upsLive(env) });
    }
    if (path === "/ship/void") return json(await voidLabel(env, b.carrier, b.tracking));
  } catch (e) { return json({ error: e.message || "The carrier didn't answer. Try again in a minute." }, e.status || 502); }
  return json({ error: "Not found" }, 404);
}
