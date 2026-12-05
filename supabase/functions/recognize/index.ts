// Rezeptbuch – Rezeptfotos mit KI lesen (Supabase Edge Function „recognize“)
// Der Google-Schlüssel liegt nur hier als Geheimnis (GEMINI_API_KEY), nie in der App.
// Nur angemeldete Geräte der App dürfen die Funktion nutzen, mit Tageslimit.
import { createClient } from "npm:@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

const PROMPT = `Du liest Fotos von Rezeptseiten: Kochbücher, Ausdrucke, handgeschriebene Zettel. Die Fotos sind der Reihe nach nummeriert (Seite 0, Seite 1, …).
Seiten können gedreht sein (90° oder 180°), zwei Spalten haben (links Zutaten, rechts Zubereitung) und mehrere Rezepte enthalten.

Aufgabe: Gib JEDES Rezept einzeln zurück, auch wenn zwei oder mehr Rezepte auf einer Seite stehen. Geht ein Rezept über mehrere Fotos, fasse es zu einem Rezept zusammen.

Strenge Regeln:
- Übernimm nur, was auf der Seite steht. Erfinde nichts: keine Mengen, Zeiten, Temperaturen oder Zutaten. (Einzige Ausnahme: ergänzte Schritte, siehe unten.)
- title: normale Schreibweise, nicht in Großbuchstaben (z. B. „LEBKUCHEN“ → „Lebkuchen“).
- Zutaten genau so, wie sie dastehen, eine Zeile pro Zutat, mit Menge und Einheit vorne (z. B. „350 g Weizenmehl (Type 480 Universal)“, „½ P. Vanillezucker“, „ca. 200 g Nussfülle (siehe S. 108)“).
- Zubereitungshinweise bei einer Zutat nach einem Komma hinter den Namen, nicht in den Namen: „1 Zitrone, ausgepresst“, „100 g Butter, zerlassen“, „Nüsse, gerieben“.
- Steht eine Zutat in zwei Zeilen umbrochen, füge sie zu einer Zeile zusammen.
- Zwischenüberschriften der Zutaten (z. B. TEIG, FÜLLE, GLASUR, RÜHRTEIG) als eigene Gruppe mit diesem Namen, sonst Gruppe mit leerem Namen.
- Österreichische Einheiten beibehalten: dag/dkg (Dekagramm), dl, EL, TL, P./Pkg. (Packung), Msp., Stamperl. In handschriftlichen österreichischen Rezepten steht „d“ oder „dk“ nach einer Zahl meist für dag: schreibe dann „dag“ und nenne es unter uncertain.
- Unleserliche Ziffern oder Wörter: ersetze genau die unleserlichen Zeichen durch „?“ (z. B. „1?5 g Butter“) und nenne die Stelle unter uncertain. Nicht raten.
- Zubereitung: ein Eintrag pro Schritt bzw. Aufzählungspunkt, in der Reihenfolge der Seite, als ganzer Satz ohne Aufzählungszeichen. Alle Zahlen, Zeiten, Temperaturen und Querverweise („siehe S. 109“) exakt. Lass keinen Arbeitsschritt weg.
- Kurze Stichworte als ganzen Satz schreiben, Zahlen unverändert: „175° / 13 min. ca.“ → „Bei 175 °C ca. 13 Minuten backen.“; „Backrohr vorheizen 180°C Heißluft“ → „Das Backrohr auf 180 °C Heißluft vorheizen.“
- Schritte genau und vollständig: Fasst ein Schritt Zutaten zusammen („alles“, „alle Zutaten“, „die restlichen/übrigen Zutaten“, „die Gewürze“, „die Zutaten für die Fülle“, „die Hälfte der Milch“), nenne genau diese Zutaten mit Menge in Klammern direkt dahinter, aus der Zutatenliste desselben Rezepts, z. B. „Alle Zutaten (250 g Mehl, 2 Eier, 125 g Butter, 1 P. Backpulver) zu einem glatten Teig verkneten.“ bzw. „Die Hälfte der Milch (125 ml) einrühren.“ Zutaten anderer Gruppen (z. B. GLASUR, FÜLLE) gehören nicht zu „alles“ für den Teig. Bei „restlichen“ nur die, die in früheren Schritten noch nicht verwendet wurden.
- Ergänzte Schritte: Fehlt die Zubereitung ganz oder teilweise (z. B. auf einem kurzen Zettel steht nur „175° / 13 min.“, oder eine Zutatengruppe wie GLASUR kommt in keinem Schritt vor), ergänze kurze, naheliegende Schritte nur mit den Zutaten des Rezepts – ohne neue Mengen, Zeiten oder Temperaturen –, z. B. „Alle Zutaten (28 dag Mehl, 7 dag Zucker, …) zu einem Teig verkneten.“ oder „Für die Glasur den Saft von 1 Zitrone mit Staubzucker glatt rühren.“ Nenne jeden ergänzten Schritt unter uncertain als „Schritt ergänzt: …“.
- yield: Mengenangabe wörtlich, z. B. „Zutaten für 1 Stollen“, „für ca. 50 Stück“, „ca. 60 Stück“. servings: die Zahl daraus (bei „ca. 70–75“ die erste Zahl, bei „2 Keksdosen“ 2), sonst null.
- notes: keine Wiederholung von title oder yield. Zusatzangaben am Rand oder im Kasten (Knetzeit, Teigruhe, Gehzeit, Backzeit, Haltbarkeit) mit allen Zahlen exakt; handschriftliche Notizen (z. B. „2fach“, „3fache Menge“, Häkchen, eingekreiste Zahlen) mit dem Zusatz „(handschriftlich)“.
- page: Nummer des Fotos, auf dem das Rezept (beginnt).
- uncertain: kurze deutsche Hinweise, was unsicher gelesen wurde. Leer, wenn alles sicher ist.
- Ist auf einem Foto kein Rezept, gib dafür nichts zurück.`;

const SCHEMA = {
  type: "OBJECT",
  properties: {
    recipes: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          title: { type: "STRING" },
          page: { type: "INTEGER" },
          yield: { type: "STRING" },
          servings: { type: "INTEGER", nullable: true },
          groups: {
            type: "ARRAY",
            items: {
              type: "OBJECT",
              properties: { name: { type: "STRING" }, ingredients: { type: "ARRAY", items: { type: "STRING" } } },
              required: ["name", "ingredients"],
            },
          },
          steps: { type: "ARRAY", items: { type: "STRING" } },
          notes: { type: "ARRAY", items: { type: "STRING" } },
          uncertain: { type: "ARRAY", items: { type: "STRING" } },
        },
        required: ["title", "page", "groups", "steps"],
      },
    },
  },
  required: ["recipes"],
};

// Zweite KI (Groq, kostenlos): springt ein, wenn Google ablehnt oder ausgelastet ist
const JSON_SHAPE = `Antworte ausschließlich mit JSON in genau dieser Form:
{"recipes":[{"title":"","page":0,"yield":"","servings":null,"groups":[{"name":"","ingredients":[""]}],"steps":[""],"notes":[""],"uncertain":[""]}]}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function groqModels(key: string): Promise<string[]> {
  const pref = Deno.env.get("GROQ_MODEL") || "";
  let ids: string[] = [];
  try {
    const r = await fetch("https://api.groq.com/openai/v1/models", { headers: { Authorization: "Bearer " + key } });
    const j = await r.json();
    ids = (j.data || []).filter((m: { active?: boolean }) => m.active !== false).map((m: { id: string }) => String(m.id));
  } catch { /* Liste nicht abrufbar */ }
  const ver = (n: string) => parseFloat((n.match(/qwen(\d+(?:\.\d+)?)/) || ["", "0"])[1]) || 0;
  const vision = ids.filter((n) => /qwen\d(\.\d+)?-\d+b|vl|vision|llama-4|scout|maverick/i.test(n) && !/guard|whisper|tts|coder/i.test(n))
    .sort((a, b) => ver(b) - ver(a));
  return [...new Set([pref, ...vision, ...(ids.length ? [] : ["qwen/qwen3.8-27b"])].filter(Boolean))].slice(0, 3);
}

async function askGroq(key: string, images: string[], deadline: number) {
  const models = await groqModels(key);
  const recipes: unknown[] = [];
  const tried: string[] = [];
  let used = "";
  for (let i = 0; i < images.length; i++) {
    let done = false;
    for (const model of models) {
      for (let attempt = 0; attempt < 3 && !done; attempt++) {
        const left = deadline - Date.now();
        if (left < 8_000) return { recipes, used, tried, timeout: true };
        const body: Record<string, unknown> = {
          model, temperature: 0, max_tokens: 4096, response_format: { type: "json_object" },
          messages: [{ role: "user", content: [
            { type: "text", text: `${PROMPT}\n\nDies ist Seite ${i}.\n${JSON_SHAPE}` },
            { type: "image_url", image_url: { url: images[i] } },
          ] }],
        };
        if (attempt === 0) body.reasoning_format = "hidden";
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), Math.min(left - 3_000, 45_000));
        let r: Response, j: any;
        try {
          r = await fetch("https://api.groq.com/openai/v1/chat/completions", {
            method: "POST", signal: ac.signal,
            headers: { "Content-Type": "application/json", Authorization: "Bearer " + key },
            body: JSON.stringify(body),
          });
          j = await r.json().catch(() => ({}));
        } catch { clearTimeout(timer); tried.push(`groq ${model}: Zeitüberschreitung`); break; }
        clearTimeout(timer);
        if (r.status === 429) {
          // Minutenlimit: kurz warten und noch einmal
          const wait = Math.min(Math.max(parseFloat(r.headers.get("retry-after") || "10") * 1000, 2_000), 25_000);
          tried.push(`groq ${model}: 429`);
          if (deadline - Date.now() - wait < 15_000) break;
          await sleep(wait); continue;
        }
        if (r.status === 400 && attempt === 0) { tried.push(`groq ${model}: 400 ${(j?.error?.message || "").slice(0, 80)}`); continue; }
        if (!r.ok) { tried.push(`groq ${model}: ${r.status} ${(j?.error?.message || "").slice(0, 80)}`); break; }
        const text = String(j?.choices?.[0]?.message?.content || "").replace(/<think>[\s\S]*?<\/think>/g, "")
          .replace(/^\s*```(?:json)?/i, "").replace(/```\s*$/, "").trim();
        try {
          const out = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
          for (const rec of Array.isArray(out.recipes) ? out.recipes : []) if (rec && typeof rec === "object") recipes.push({ ...rec, page: i });
          used = model; done = true;
        } catch { tried.push(`groq ${model}: kein gültiges JSON`); }
      }
      if (done) break;
    }
  }
  return { recipes, used, tried, timeout: false };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Nur POST." }, 405);

  const geminiKey = Deno.env.get("GEMINI_API_KEY") || Deno.env.get("gemini_key") || Deno.env.get("GEMINI_KEY");
  const groqKey = Deno.env.get("GROQ_API_KEY") || Deno.env.get("groq_key") || Deno.env.get("GROQ_KEY") || "";
  if (!geminiKey && !groqKey) return json({ error: "Die KI ist noch nicht eingerichtet (GEMINI_API_KEY fehlt)." }, 503);

  const url = Deno.env.get("SUPABASE_URL")!;
  let serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  if (!serviceKey) { try { serviceKey = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}").default || ""; } catch { /* leer */ } }
  const admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });

  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  const { data: userData, error: authErr } = await admin.auth.getUser(token);
  if (authErr || !userData?.user) return json({ error: "Nicht angemeldet." }, 401);

  let body: { images?: unknown[]; probe?: boolean };
  try { body = await req.json(); } catch { return json({ error: "Ungültige Anfrage." }, 400); }

  // Welche Modelle gibt es gerade? (Google benennt sie mit der Zeit um.)
  let available: string[] = [];
  try {
    const lr = await fetch("https://generativelanguage.googleapis.com/v1beta/models?pageSize=200", { headers: { "x-goog-api-key": geminiKey } });
    const lj = await lr.json();
    available = (lj.models || [])
      .filter((m: { supportedGenerationMethods?: string[] }) => (m.supportedGenerationMethods || []).includes("generateContent"))
      .map((m: { name: string }) => String(m.name).replace(/^models\//, ""));
  } catch { /* Liste nicht abrufbar: bevorzugte Namen versuchen */ }
  const version = (n: string) => (parseFloat((n.match(/(\d+(?:\.\d+)?)/) || ["", "0"])[1]) || 0) - (/lite/.test(n) ? 0.05 : 0) - (/preview|exp/.test(n) ? 0.01 : 0);
  // Nur aktuelle Flash-Modelle (schnell, kostenlos); ältere 2.x-Modelle sind für neue Konten gesperrt
  const flash = available
    .filter((n) => /^gemini-\d/.test(n) && /flash/.test(n) && !/(tts|image|audio|live|embedding|native|omni)/.test(n) && version(n) >= 3)
    .sort((a, b) => version(b) - version(a));
  // abwechselnd schnelles und großes Modell: das schnelle antwortet meist in wenigen Sekunden (auch bei Handschrift),
  // ausgelastete Modelle melden sich sofort, langsame kosten Zeit
  const full = flash.filter((n) => !/lite/.test(n)).slice(0, 4), lite = flash.filter((n) => /lite/.test(n)).slice(0, 3);
  const mixed: string[] = [];
  for (let i = 0; i < Math.max(full.length, lite.length); i++) { if (lite[i]) mixed.push(lite[i]); if (full[i]) mixed.push(full[i]); }
  const fallback = ["gemini-flash-latest", "gemini-flash-lite-latest"];
  const models = [...new Set([Deno.env.get("GEMINI_MODEL") || "", ...mixed, ...(available.length ? [] : fallback)].filter(Boolean))].slice(0, 7);
  if (body.probe) return json({ models, available: flash.slice(0, 15), groq: groqKey ? await groqModels(groqKey) : null });

  const images = (body.images || []).filter((s): s is string => typeof s === "string" && s.startsWith("data:image/")).slice(0, 6);
  if (!images.length) return json({ error: "Keine Fotos erhalten." }, 400);
  if (images.some((s) => s.length > 6_000_000)) return json({ error: "Ein Foto ist zu groß." }, 413);

  const { data: allowed, error: limErr } = await admin.rpc("ai_take", { uid: userData.user.id, n: images.length });
  if (limErr) return json({ error: "Tageslimit konnte nicht geprüft werden." }, 500);
  if (allowed === false) return json({ error: "Das Tageslimit für die KI ist erreicht. Morgen geht es wieder." }, 429);

  const parts: unknown[] = [{ text: PROMPT }];
  images.forEach((d, i) => {
    parts.push({ text: `Seite ${i}:` });
    parts.push({ inline_data: { mime_type: d.slice(5, d.indexOf(";")) || "image/jpeg", data: d.slice(d.indexOf(",") + 1) } });
  });

  // Supabase beendet eine Funktion nach 150 s – jeder Versuch bekommt eine eigene Frist
  const started = Date.now();
  const tried: string[] = [];
  let lastError = "Kein passendes KI-Modell gefunden.";
  let recitation = false;
  for (const model of (geminiKey ? models : [])) {
    // mit zweiter KI genug Zeit für sie übrig lassen
    const left = 140_000 - (groqKey ? 55_000 : 0) - (Date.now() - started);
    if (left < 12_000) { lastError = "Die KI hat zu lange gebraucht. Bitte noch einmal versuchen."; break; }
    const generationConfig: Record<string, unknown> = { temperature: 0, responseMimeType: "application/json", responseSchema: SCHEMA };
    // Abschreiben braucht kein langes Nachdenken – kurz denken ist viel schneller
    generationConfig.thinkingConfig = { thinkingLevel: "low" };
    generationConfig.maxOutputTokens = 32768;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), Math.min(left - 4_000, 30_000));
    let r: Response;
    try {
      r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: "POST", signal: ac.signal,
        headers: { "Content-Type": "application/json", "x-goog-api-key": geminiKey },
        body: JSON.stringify({ contents: [{ role: "user", parts }], generationConfig }),
      });
    } catch {
      clearTimeout(timer);
      tried.push(`${model}: Zeitüberschreitung`);
      lastError = "Die KI hat zu lange gebraucht. Bitte noch einmal versuchen.";
      continue;
    }
    clearTimeout(timer);
    const j = await r.json().catch(() => ({}));
    if (!r.ok) tried.push(`${model}: ${r.status} ${(j?.error?.message || "").slice(0, 80)}`);
    if (r.status === 404 || r.status === 400) { lastError = `Modell ${model} nicht nutzbar.`; continue; }
    if (r.status === 429 || r.status >= 500) { lastError = "Die kostenlose KI ist gerade ausgelastet. Bitte in einer Minute noch einmal."; continue; }
    if (!r.ok) return json({ error: "KI-Fehler: " + (j?.error?.message || r.status), details: tried }, 502);
    const cand = j?.candidates?.[0];
    const text = (cand?.content?.parts || []).filter((p: { thought?: boolean }) => !p.thought).map((p: { text?: string }) => p.text || "").join("")
      .replace(/^\s*```(?:json)?/i, "").replace(/```\s*$/, "");
    try {
      const out = JSON.parse(text);
      return json({ model, secs: Math.round((Date.now() - started) / 1000), recipes: Array.isArray(out.recipes) ? out.recipes : [] });
    } catch {
      // Google gibt urheberrechtlich geschützte Texte (z. B. gedruckte Kochbücher) nicht wörtlich wieder – das respektieren wir
      if (cand?.finishReason === "RECITATION") {
        if (groqKey) { recitation = true; tried.push(`${model}: RECITATION`); break; }
        return json({ code: "recitation", error: "Die Google-KI schreibt gedruckte Buchseiten aus Urheberrechtsgründen nicht ab." }, 422);
      }
      tried.push(`${model}: Antwort unvollständig (${cand?.finishReason || "?"}, ${text.length} Zeichen)`);
      lastError = "Die KI-Antwort war unvollständig. Bitte noch einmal versuchen.";
      continue;
    }
  }
  if (groqKey) {
    const g = await askGroq(groqKey, images, started + 140_000);
    tried.push(...g.tried);
    if (g.recipes.length) return json({ model: "groq:" + g.used, secs: Math.round((Date.now() - started) / 1000), recipes: g.recipes, details: tried });
    if (g.used) return json({ model: "groq:" + g.used, recipes: [], details: tried });
    if (recitation) return json({ code: "recitation", error: "Die KI konnte die gedruckte Seite gerade nicht lesen.", details: tried }, 422);
    lastError = g.timeout ? "Die KI hat zu lange gebraucht. Bitte noch einmal versuchen." : "Die kostenlose KI ist gerade ausgelastet. Bitte in einer Minute noch einmal.";
  }
  return json({ error: lastError, details: tried, available: flash.slice(0, 10) }, 503);
});
