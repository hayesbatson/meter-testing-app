/* Voicemail transcription for the Sales desk.
   The app (signed in as a MAM Microsoft 365 user) downloads the voicemail's audio from the mailbox and posts it here;
   Cloudflare Workers AI (OpenAI Whisper) turns it into text. Nothing is stored here: the audio and text only pass through.
   Cloudflare lists Whisper with zero data retention. */
const MAX_AUDIO = 8 * 1024 * 1024; // 8 MB: several minutes of phone audio
const MODEL = "@cf/openai/whisper-large-v3-turbo";

function toB64(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export async function transcribe(req, env, json, verifyUser) {
  if (req.method !== "POST") return json({ error: "Not allowed" }, 405);
  const user = await verifyUser(req, env);
  if (!user) return json({ error: "Sign in to the Meter Testing App first." }, 401);
  if (!env.AI) return json({ error: "Transcription isn't set up on the online service yet." }, 501);
  const buf = new Uint8Array(await req.arrayBuffer());
  if (!buf.length) return json({ error: "No audio was sent." }, 400);
  if (buf.length > MAX_AUDIO) return json({ error: "That voicemail is too long to transcribe here." }, 413);
  const out = await env.AI.run(MODEL, { audio: toB64(buf), task: "transcribe", language: "en", vad_filter: true });
  const text = String((out && out.text) || "").replace(/\s+/g, " ").trim();
  return json({ text, model: MODEL });
}
