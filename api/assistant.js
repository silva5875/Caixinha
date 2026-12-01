import { cors, authorize } from "./_pluggy.js";

// POST /api/assistant  body: { mode, ... }
//  mode "summary": { data }            -> { text }
//  mode "ask":     { question, data }  -> { text }
//  mode "categorize": { items:[{i,desc}], categories:[{id,name}] } -> { results:[{i,categoryId}] }
// A GEMINI_API_KEY fica só no servidor.

const PRIMARY = process.env.GEMINI_MODEL || "gemini-flash-lite-latest";
const CASCADE = [
  "gemini-flash-lite-latest",
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
  "gemini-flash-latest",
  "gemini-3.5-flash",
  "gemini-3.6-flash",
];
const MODELS = [...new Set([PRIMARY, ...CASCADE])].filter((m) => !/2\.5|2\.0|1\.5/.test(m));

// Groq (grátis, rápido) para tarefas de TEXTO (resumo, perguntas, categorização).
// A leitura de fatura/extrato continua no Gemini (visão/PDF). Groq é primário; Gemini é reserva.
const GROQ_KEY = process.env.GROQ_API_KEY;
const GROQ_MODELS = ["llama-3.3-70b-versatile", "llama-3.1-8b-instant"];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function callGemini(model, prompt, key, schema) {
  const gen = { temperature: 0.4 };
  if (schema) { gen.responseMimeType = "application/json"; gen.responseSchema = schema; }
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(key)}`;
  const r = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: gen }),
  });
  const data = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, data };
}

async function runCascade(prompt, key, schema) {
  const start = Date.now();
  let lastErr = "";
  for (let pass = 0; pass < 2; pass++) {
    for (const model of MODELS) {
      if (Date.now() - start > 50000) break;
      let g;
      try { g = await callGemini(model, prompt, key, schema); }
      catch (e) { lastErr = String(e.message || e); continue; }
      if (g.ok) {
        const text = g.data?.candidates?.[0]?.content?.parts?.map((p) => p.text).filter(Boolean).join("") || "";
        return { text };
      }
      lastErr = g.data?.error?.message || "HTTP " + g.status;
      if (g.status === 401 || g.status === 403) return { error: "Credencial do Gemini inválida." };
    }
    await sleep(800 * (pass + 1));
  }
  return { error: /quota|resource_exhausted|429/i.test(lastErr) ? "Limite de uso da IA atingido. Tente mais tarde." : "A IA está ocupada. Tente novamente em instantes." };
}

async function callGroq(model, prompt, json) {
  const body = { model, messages: [{ role: "user", content: prompt }], temperature: 0.4 };
  if (json) body.response_format = { type: "json_object" };
  const r = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + GROQ_KEY },
    body: JSON.stringify(body),
  });
  const data = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, text: (data?.choices?.[0]?.message?.content) || "", err: data?.error?.message || ("HTTP " + r.status) };
}
async function runGroq(prompt, json) {
  if (!GROQ_KEY) return null;
  for (const model of GROQ_MODELS) {
    let g;
    try { g = await callGroq(model, prompt, json); } catch (e) { continue; }
    if (g.ok && g.text) return { text: g.text };
    if (g.status === 401 || g.status === 403) return null; // credencial ruim -> cai pro Gemini
    // 429/quota/erro: tenta o próximo modelo; se acabarem, retorna null (fallback Gemini)
  }
  return null;
}
// Roteador de TEXTO: tenta Groq (grátis, rápido); se falhar, usa o Gemini.
async function runText(prompt, key, schema) {
  const g = await runGroq(prompt, !!schema);
  if (g && g.text) return { text: g.text, via: "groq" };
  const r = await runCascade(prompt, key, schema);
  if (r && r.text != null) return { text: r.text, via: "gemini" };
  return r; // { error }
}

export default async function handler(req, res) {
  cors(req, res);
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") return res.status(405).json({ error: "use POST" });
  if (!(await authorize(req))) return res.status(401).json({ error: "unauthorized" });
  const key = process.env.GEMINI_API_KEY;
  if (!key && !GROQ_KEY) return res.status(500).json({ error: "Nenhuma IA configurada (GEMINI_API_KEY ou GROQ_API_KEY)" });

  const mode = req.body?.mode;
  try {
    if (mode === "summary") {
      const prompt = `Você é um consultor financeiro pessoal. Com base nestes dados do mês (em JSON), escreva um resumo curto e amigável em português do Brasil, com 3 a 5 frases: destaque os maiores gastos, diga se a pessoa gastou mais ou menos que o mês anterior, comente a taxa de poupança e dê UMA dica prática de economia. Não invente números além dos fornecidos; fale em reais.\n\nDADOS:\n${JSON.stringify(req.body.data || {})}`;
      const r = await runText(prompt, key);
      return r.error ? res.status(503).json({ error: r.error }) : res.status(200).json({ text: r.text.trim() });
    }
    if (mode === "ask") {
      const prompt = `Você é um assistente financeiro pessoal. Responda à PERGUNTA do usuário usando SOMENTE os DADOS fornecidos (em JSON, valores em reais). Seja direto, curto e em português do Brasil. Faça as contas necessárias a partir dos lançamentos. Se os dados não permitirem responder, diga isso claramente. Não invente informações.\n\nPERGUNTA: ${String(req.body.question || "").slice(0, 500)}\n\nDADOS:\n${JSON.stringify(req.body.data || {})}`;
      const r = await runText(prompt, key);
      return r.error ? res.status(503).json({ error: r.error }) : res.status(200).json({ text: r.text.trim() });
    }
    if (mode === "categorize") {
      const items = (req.body.items || []).slice(0, 200);
      const cats = (req.body.categories || []).slice(0, 60);
      const schema = {
        type: "object",
        properties: {
          results: {
            type: "array",
            items: { type: "object", properties: { i: { type: "integer" }, categoryId: { type: "string" } }, required: ["i", "categoryId"] },
          },
        },
        required: ["results"],
      };
      const prompt = `Classifique cada LANÇAMENTO na melhor CATEGORIA da lista, pela descrição. Responda em JSON com results: lista de {i, categoryId}. Use só categoryId que exista na lista. Se não tiver certeza, use a categoria "Outros" se existir.\n\nCATEGORIAS: ${JSON.stringify(cats)}\n\nLANÇAMENTOS: ${JSON.stringify(items)}`;
      const r = await runText(prompt, key, schema);
      if (r.error) return res.status(503).json({ error: r.error });
      let parsed; try { parsed = JSON.parse(r.text); } catch { const m = r.text.match(/\{[\s\S]*\}/); parsed = m ? JSON.parse(m[0]) : { results: [] }; }
      return res.status(200).json({ results: Array.isArray(parsed.results) ? parsed.results : [] });
    }
    return res.status(400).json({ error: "mode inválido" });
  } catch (e) {
    return res.status(500).json({ error: String(e.message || e) });
  }
}
