/* Read a customer's purchase order for the Meter Testing App (signed-in MAM users only).
   The app sends the PO's text (text PDFs) and/or up to 2 page images (scans, photos); Cloudflare Workers AI (Llama 4 Scout, vision)
   returns the PO number, ship-to, bill-to, shipping instructions and items as JSON. Nothing is stored here. */
const MODEL = "@cf/meta/llama-4-scout-17b-16e-instruct";
const MODELS = new Set([MODEL, "@cf/mistralai/mistral-small-3.1-24b-instruct"]);
const ADDR = { type: "object", properties: { name: { type: "string" }, attn: { type: "string" }, street1: { type: "string" }, street2: { type: "string" }, city: { type: "string" }, state: { type: "string" }, zip: { type: "string" } } };
const SCHEMA = { type: "object", properties: {
  poNumber: { type: "string" }, poDate: { type: "string" }, buyer: { type: "string" }, buyerCompany: { type: "string" },
  vendorName: { type: "string", description: "who the PO is addressed to (the seller)" },
  shipTo: ADDR, billTo: ADDR,
  shipInstructions: { type: "string", description: "any delivery/shipping notes: drop ship, deliver to jobsite, ship via, required date, call before delivery" },
  dropShipWords: { type: "boolean", description: "true if the PO explicitly says drop ship / ship direct / deliver to a jobsite or end customer" },
  items: { type: "array", items: { type: "object", properties: { qty: { type: "number" }, partNumber: { type: "string" }, description: { type: "string" }, unitPrice: { type: "number" } } } },
  total: { type: "number" } }, required: ["poNumber", "shipTo", "items"] };
const SYS = `You read purchase orders that customers send to Mid America Meter LLC (Maple Plain, MN), a water meter seller and testing shop.
Extract the fields exactly as printed. The SHIP TO is where goods must be delivered; the BILL TO / invoice-to is who pays. Mid America Meter is the vendor/seller, never the ship-to or bill-to unless the PO really says so.
Leave a field empty when it isn't on the PO. Don't guess. US state as 2 letters.
Answer only with one JSON object with these keys: poNumber, poDate, buyer, buyerCompany, vendorName, shipTo {name, attn, street1, street2, city, state, zip}, billTo {same keys}, shipInstructions, dropShipWords (true/false: the PO says drop ship, ship direct, or deliver to a jobsite or end customer), items [{qty, partNumber, description, unitPrice}], total, releases [{date (YYYY-MM-DD), qty, partNumber, description}] (only when the PO lists separate delivery/ship/release dates for parts of the order; one entry per date and item; otherwise an empty list).`;

export async function readPo(req, env, json, verifyUser) {
  if (req.method !== "POST") return json({ error: "Not allowed" }, 405);
  const user = await verifyUser(req, env);
  if (!user) return json({ error: "Sign in to the Meter Testing App first." }, 401);
  if (!env.AI) return json({ error: "PO reading isn't set up on the online service yet." }, 501);
  const b = await req.json().catch(() => null);
  if (!b) return json({ error: "Nothing was sent." }, 400);
  const text = String(b.text || "").slice(0, 30000);
  const images = (Array.isArray(b.images) ? b.images : []).filter(x => typeof x === "string" && /^data:image\/(jpeg|png);base64,/.test(x) && x.length < 4_500_000).slice(0, 2);
  if (!text.trim() && !images.length) return json({ error: "The PO had no readable text or picture." }, 400);
  const content = [{ type: "text", text: `Customer in our system: ${String(b.customer || "").slice(0, 120)}\n${text ? "PO text:\n" + text : "The PO is in the picture(s)."}` }];
  images.forEach(u => content.push({ type: "image_url", image_url: { url: u } }));
  const model = MODELS.has(b.model) ? b.model : MODEL;
  const out = await env.AI.run(model, { messages: [{ role: "system", content: SYS }, { role: "user", content }], response_format: { type: "json_object" }, max_tokens: 2000, temperature: 0 });
  let r = out && out.response;
  if (typeof r === "string") { const m = r.match(/\{[\s\S]*\}/); try { r = m ? JSON.parse(m[0]) : null; } catch (e) { r = null; } }
  if (!r || typeof r !== "object") return json({ error: "Couldn't read that PO. Check it by eye." }, 502);
  console.log(JSON.stringify({ ai: "po-read", model, by: user.email, images: images.length, textLen: text.length }));
  return json({ po: r, model });
}
