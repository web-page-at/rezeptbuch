// Rezeptbuch – Mitteilungen (Web Push) an die anderen Geräte im Haushalt (Supabase Edge Function „notify“)
// Den nötigen Schlüssel (VAPID) erzeugt die Funktion beim ersten Aufruf selbst und legt ihn in einer
// geschützten Tabelle ab, auf die nur der Server zugreifen kann.
import { createClient } from "npm:@supabase/supabase-js@2";
import webpush from "npm:web-push@3.6.7";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
const clip = (s: unknown, n: number) => String(s ?? "").slice(0, n);

type Cfg = { public_key: string; private_key: string };
type Sub = { endpoint: string; p256dh: string; auth: string; member_name?: string };

async function push(admin: any, cfg: Cfg, subs: Sub[], msg: Record<string, string>) {
  webpush.setVapidDetails("https://web-page-at.github.io/rezeptbuch/", cfg.public_key, cfg.private_key);
  const payload = JSON.stringify(msg);
  let sent = 0;
  const gone: string[] = [], errors: string[] = [];
  await Promise.all(subs.map(async (s) => {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload, { TTL: 86400, urgency: "high" });
      sent++;
    } catch (e: any) {
      if (e?.statusCode === 404 || e?.statusCode === 410) gone.push(s.endpoint);
      else errors.push(`${e?.statusCode || ""} ${clip(e?.body || e?.message, 120)}`);
    }
  }));
  if (gone.length) await admin.from("push_subs").delete().in("endpoint", gone);
  return { sent, removed: gone.length, errors };
}

// Aufgaben, die heute (österreichische Zeit) fällig und noch offen sind
async function sendDue(admin: any, cfg: Cfg, onlyHousehold: string | null) {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Vienna", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  let q = admin.from("items").select("household_id, id, data").eq("kind", "todo").eq("deleted", false).eq("data->>due", today);
  if (onlyHousehold) q = q.eq("household_id", onlyHousehold);
  const { data: todos, error } = await q;
  if (error) return { error: error.message };
  const open = (todos || []).filter((t: any) => t.data && !t.data.done);
  const subsCache = new Map<string, Sub[]>();
  let sent = 0;
  for (const t of open) {
    if (!subsCache.has(t.household_id)) {
      const { data } = await admin.from("push_subs").select("endpoint, p256dh, auth, member_name").eq("household_id", t.household_id);
      subsCache.set(t.household_id, data || []);
    }
    let subs = subsCache.get(t.household_id)!;
    const who = t.data.assignee ? String(t.data.assignee) : "";
    if (who && subs.some((s) => s.member_name === who)) subs = subs.filter((s) => s.member_name === who);
    const time = t.data.dueTime ? ` – bis ${t.data.dueTime} Uhr` : "";
    const r = await push(admin, cfg, subs, { title: "Heute fällig", body: clip(t.data.text, 200) + time + (who ? ` (für ${who})` : ""), tag: "due-" + t.id, open: "tasks" });
    sent += r.sent;
  }
  return { today, due: open.length, sent };
}

// Aufgaben mit Uhrzeit: 30 Minuten vorher erinnern (läuft alle 5 Minuten, jede Erinnerung nur einmal)
async function sendSoon(admin: any, cfg: Cfg) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Vienna", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .formatToParts(new Date()).map((p) => [p.type, p.value]));
  const today = `${parts.year}-${parts.month}-${parts.day}`, now = Number(parts.hour) * 60 + Number(parts.minute);
  const { data: todos, error } = await admin.from("items").select("household_id, id, data").eq("kind", "todo").eq("deleted", false).eq("data->>due", today);
  if (error) return { error: error.message };
  let sent = 0, due = 0;
  for (const t of todos || []) {
    const d = t.data || {};
    if (d.done || !/^\d\d:\d\d$/.test(d.dueTime || "")) continue;
    const at = Number(d.dueTime.slice(0, 2)) * 60 + Number(d.dueTime.slice(3));
    if (now < at - 30 || now >= at) continue;
    const key = `${t.household_id}|${t.id}|${today} ${d.dueTime}`;
    const { error: dup } = await admin.from("push_sent").insert({ key });
    if (dup) continue; // schon erinnert
    due++;
    let { data: subs } = await admin.from("push_subs").select("endpoint, p256dh, auth, member_name").eq("household_id", t.household_id);
    subs = subs || [];
    const who = d.assignee ? String(d.assignee) : "";
    if (who && subs.some((s: Sub) => s.member_name === who)) subs = subs.filter((s: Sub) => s.member_name === who);
    const left = at - now;
    const r = await push(admin, cfg, subs, { title: `Bis ${d.dueTime} Uhr erledigen`, body: clip(d.text, 200) + ` – noch ${left} Minute${left === 1 ? "" : "n"}` + (who ? ` (für ${who})` : ""), tag: "soon-" + t.id, open: "tasks" });
    sent += r.sent;
  }
  return { today, now: `${parts.hour}:${parts.minute}`, due, sent };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Nur POST." }, 405);

  const url = Deno.env.get("SUPABASE_URL")!;
  let serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  if (!serviceKey) { try { serviceKey = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}").default || ""; } catch { /* leer */ } }
  const admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });

  let body: Record<string, any>;
  try { body = await req.json(); } catch { return json({ error: "Ungültige Anfrage." }, 400); }

  // Täglicher Aufruf durch den Zeitplan der Datenbank (pg_cron): fällige Aufgaben melden
  const cronHeader = req.headers.get("x-cron") || "";
  if (cronHeader) {
    const { data: c } = await admin.from("push_config").select("public_key, private_key, cron_secret").eq("id", 1).maybeSingle();
    if (!c || !c.cron_secret || c.cron_secret !== cronHeader) return json({ error: "Nicht erlaubt." }, 401);
    return json(body.action === "soon" ? await sendSoon(admin, c) : await sendDue(admin, c, null));
  }

  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  const { data: userData, error: authErr } = await admin.auth.getUser(token);
  if (authErr || !userData?.user) return json({ error: "Nicht angemeldet." }, 401);
  const uid = userData.user.id;

  // Schlüsselpaar holen oder beim ersten Mal erzeugen
  let { data: cfg } = await admin.from("push_config").select("public_key, private_key").eq("id", 1).maybeSingle();
  if (!cfg) {
    const k = webpush.generateVAPIDKeys();
    await admin.from("push_config").insert({ id: 1, public_key: k.publicKey, private_key: k.privateKey });
    ({ data: cfg } = await admin.from("push_config").select("public_key, private_key").eq("id", 1).maybeSingle());
  }
  if (!cfg) return json({ error: "Mitteilungen sind nicht eingerichtet (Tabelle push_config fehlt)." }, 500);
  if (body.action === "key") return json({ key: cfg.public_key });

  const hid = clip(body.household_id, 64);
  const { data: mem } = await admin.from("members").select("user_id").eq("household_id", hid).eq("user_id", uid).maybeSingle();
  if (!mem) return json({ error: "Kein Mitglied dieses Haushalts." }, 403);

  if (body.action === "subscribe") {
    const s = body.subscription || {};
    if (typeof s.endpoint !== "string" || !/^https:\/\//.test(s.endpoint) || !s.keys?.p256dh || !s.keys?.auth) return json({ error: "Ungültige Anmeldung." }, 400);
    const { error } = await admin.from("push_subs").upsert({
      endpoint: s.endpoint, household_id: hid, user_id: uid, member_id: clip(body.member_id, 64), member_name: clip(body.member_name, 80),
      p256dh: clip(s.keys.p256dh, 200), auth: clip(s.keys.auth, 100),
    }, { onConflict: "endpoint" });
    if (error) return json({ error: error.message }, 500);
    return json({ ok: true });
  }
  if (body.action === "unsubscribe") {
    await admin.from("push_subs").delete().eq("endpoint", clip(body.endpoint, 1000)).eq("user_id", uid);
    return json({ ok: true });
  }
  if (body.action === "send") {
    let { data: subs } = await admin.from("push_subs").select("endpoint, p256dh, auth, member_name").eq("household_id", hid).neq("user_id", uid);
    // gezielt an eine Person (z. B. zugewiesene Aufgabe)
    if (body.to_name) subs = (subs || []).filter((s) => s.member_name === clip(body.to_name, 80));
    return json(await push(admin, cfg, subs || [], { title: clip(body.title, 80) || "Rezeptbuch", body: clip(body.body, 240), tag: clip(body.tag, 60), open: clip(body.open, 40) }));
  }
  if (body.action === "due") return json(await sendDue(admin, cfg, hid)); // zum Ausprobieren: nur der eigene Haushalt
  return json({ error: "Unbekannte Aktion." }, 400);
});
