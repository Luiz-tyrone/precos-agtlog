// Rotas com IA: o Claude escolhe os postos de abastecimento de uma rota.
//
// Quem chama: index.html (aba Rotas), com o login do usuário (verify_jwt = true).
// Só admin e gerente usam (confere pelo RPC meu_perfil).
//
// O navegador manda a rota e os postos que ficam no caminho (km e distância da estrada,
// calculados sobre o caminho salvo na rota). Esta função busca no banco, com o token do
// usuário (o RLS vale), o contexto de preço de cada posto: último preço APROVADO,
// variação nos últimos 30 dias e se há preço novo aguardando aprovação.
// O Claude devolve a lista de postos em JSON. A função confere a resposta
// (postos válidos, obrigatórios incluídos, limite de km) antes de devolver.
//
// Segredo necessário: ANTHROPIC_API_KEY (Supabase → Edge Functions → Secrets).
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import Anthropic from "npm:@anthropic-ai/sdk";
import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const MODELO = "claude-haiku-5-5";
const NOME: Record<string, string> = { s10: "Diesel S-10", s500: "Diesel S-500", arla: "Arla 32" };

const ia = new Anthropic({ apiKey: Deno.env.get("ANTHROPIC_API_KEY") });

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization, x-client-info, apikey, content-type",
  "access-control-allow-methods": "POST, OPTIONS",
};
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { ...CORS, "content-type": "application/json" } });

type Candidato = { posto_id: string; km: number; desvio_km: number; fixo: boolean };

const SISTEMA = `Você planeja o abastecimento de caminhões da AGT-LOG em rotas fixas.
Recebe a rota, os postos parceiros que ficam no caminho (com o km em que ficam e os preços) e uma sugestão calculada por regra.
Escolha em que postos o caminhão deve abastecer, em ordem de km.

Regras obrigatórias:
- O caminhão sai da origem com o tanque cheio.
- Nenhum trecho sem abastecer pode passar de km_max: da origem até o 1º posto, entre dois postos seguidos e do último posto até o destino.
- Postos com "obrigatorio": true sempre entram.
- Use só posto_id da lista de candidatos. Nunca invente postos.
- Só o preço aprovado é preço oficial. Preço aguardando aprovação é só um sinal de mudança.

Como decidir:
- O objetivo é gastar menos: o litro comprado num posto é usado até o próximo abastecimento, então vale abastecer mais longe do posto caro e encher no posto barato.
- Prefira menos paradas quando a diferença de custo for pequena (menos de R$ 0,05 por litro).
- Desconfie de preço aprovado há muito tempo, de preço muito fora da média dos outros (pode ser erro de digitação) e de posto que tem preço novo mais alto aguardando aprovação. Diga isso nos alertas.
- Se o pedido do gestor pedir algo que quebre as regras obrigatórias, siga as regras e explique nos alertas.
- A sugestão por regra já respeita os limites e minimiza o custo pelo preço aprovado. Mude só com motivo claro.

Responda em português do Brasil. Justificativa: no máximo 3 frases curtas, sem markdown. Alertas: frases curtas, só o que o gestor precisa saber.`;

const SCHEMA = {
  type: "object",
  properties: {
    paradas: { type: "array", items: { type: "string" }, description: "posto_id dos postos escolhidos, em ordem de km" },
    justificativa: { type: "string" },
    alertas: { type: "array", items: { type: "string" } },
  },
  required: ["paradas", "justificativa", "alertas"],
  additionalProperties: false,
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ erro: "use POST" }, 405);
  if (!Deno.env.get("ANTHROPIC_API_KEY")) return json({ erro: "A chave ANTHROPIC_API_KEY não está salva no Supabase." }, 503);

  const auth = req.headers.get("authorization") ?? "";
  const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
    global: { headers: { authorization: auth } },
    auth: { persistSession: false },
  });
  const { data: perfil, error: ePerfil } = await db.rpc("meu_perfil");
  if (ePerfil) return json({ erro: "não autorizado" }, 401);
  if (!["admin", "gerente"].includes(String(perfil ?? "").toLowerCase())) return json({ erro: "Só admin e gerente usam a IA das rotas." }, 403);

  let corpo: { rota_id?: string; candidatos?: Candidato[]; sugestao?: string[]; pedido?: string };
  try { corpo = await req.json(); } catch { return json({ erro: "JSON inválido" }, 400); }
  const { rota_id, candidatos = [], sugestao = [], pedido = "" } = corpo;
  if (!rota_id || !Array.isArray(candidatos)) return json({ erro: "faltam rota_id e candidatos" }, 400);
  if (candidatos.length > 300) return json({ erro: "candidatos demais" }, 400);

  const { data: rota, error: eRota } = await db.from("rotas").select("*").eq("id", rota_id).single();
  if (eRota || !rota) return json({ erro: "rota não encontrada" }, 404);
  if (!candidatos.length) return json({ paradas: [], justificativa: "Nenhum posto com preço no caminho.", alertas: [], modelo: MODELO });

  const ids = [...new Set(candidatos.map((c) => String(c.posto_id)))];
  const desde = new Date(Date.now() - 30 * 864e5).toISOString();
  const [postos, ultimos, hist, pend] = await Promise.all([
    db.from("postos").select("id,nome,cidade,uf,prazo").in("id", ids),
    db.from("ultimo_preco").select("posto_id,valor,enviado_em").eq("produto", rota.produto).in("posto_id", ids),
    db.from("precos").select("posto_id,valor").eq("produto", rota.produto).eq("status", "aprovado").gte("enviado_em", desde).in("posto_id", ids),
    db.from("precos").select("posto_id,valor,enviado_em").eq("produto", rota.produto).eq("status", "aguardando").in("posto_id", ids),
  ]);
  const erro = postos.error || ultimos.error || hist.error || pend.error;
  if (erro) return json({ erro: "erro ao ler o banco: " + erro.message }, 500);

  const porId = new Map((postos.data ?? []).map((p) => [p.id, p]));
  const ult = new Map((ultimos.data ?? []).map((u) => [u.posto_id, u]));
  const faixa = new Map<string, number[]>();
  (hist.data ?? []).forEach((h) => { const a = faixa.get(h.posto_id) ?? []; a.push(Number(h.valor)); faixa.set(h.posto_id, a); });
  const aguard = new Map((pend.data ?? []).map((p) => [p.posto_id, p]));
  const data = (t?: string) => t ? new Date(t).toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" }) : null;

  const lista = candidatos
    .filter((c) => porId.has(c.posto_id))
    .sort((a, b) => a.km - b.km)
    .map((c) => {
      const p = porId.get(c.posto_id)!, u = ult.get(c.posto_id), f = faixa.get(c.posto_id) ?? [], ag = aguard.get(c.posto_id);
      return {
        posto_id: c.posto_id, nome: p.nome, cidade: `${p.cidade ?? ""}${p.uf ? " - " + p.uf : ""}`,
        km: Math.round(c.km), km_fora_da_estrada: Math.round(c.desvio_km), obrigatorio: !!c.fixo,
        preco_aprovado: u ? Number(u.valor) : null, aprovado_em: data(u?.enviado_em),
        menor_30d: f.length ? Math.min(...f) : null, maior_30d: f.length ? Math.max(...f) : null,
        preco_aguardando_aprovacao: ag ? Number(ag.valor) : null, prazo_pagamento: p.prazo ?? null,
      };
    });
  const validos = new Set(lista.map((c) => c.posto_id));
  const kmDe = new Map(lista.map((c) => [c.posto_id, c.km]));

  const entrada = {
    hoje: new Date().toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" }),
    rota: {
      nome: rota.nome, cidades: (rota.paradas ?? []).map((p: { nome: string; uf: string }) => `${p.nome} - ${p.uf}`),
      distancia_km: Number(rota.distancia_km), km_max: rota.km_max, combustivel: NOME[rota.produto] ?? rota.produto,
    },
    candidatos: lista,
    sugestao_por_regra: sugestao.filter((id) => validos.has(id)),
    pedido_do_gestor: String(pedido).slice(0, 500) || null,
  };

  try {
    const r = await ia.messages.create({
      model: MODELO,
      max_tokens: 4000,
      system: [{ type: "text", text: SISTEMA, cache_control: { type: "ephemeral" } }],
      output_config: { effort: "medium", format: { type: "json_schema", schema: SCHEMA } },
      messages: [{ role: "user", content: JSON.stringify(entrada) }],
    });
    if (r.stop_reason === "refusal") return json({ erro: "A IA não respondeu a este pedido." }, 422);
    if (r.stop_reason === "max_tokens") return json({ erro: "A resposta da IA veio cortada. Tente de novo." }, 502);
    const texto = r.content.filter((b) => b.type === "text").map((b) => b.text).join("");
    const resp = JSON.parse(texto) as { paradas: string[]; justificativa: string; alertas: string[] };

    // Confere a resposta antes de devolver
    const alertas = [...(resp.alertas ?? [])];
    let paradas = [...new Set((resp.paradas ?? []).filter((id) => validos.has(id)))];
    if (paradas.length !== (resp.paradas ?? []).length) alertas.push("A IA citou um posto fora da lista; ele foi ignorado.");
    lista.filter((c) => c.obrigatorio && !paradas.includes(c.posto_id)).forEach((c) => {
      paradas.push(c.posto_id); alertas.push(`${c.nome} é obrigatório e foi incluído.`);
    });
    paradas = paradas.sort((a, b) => kmDe.get(a)! - kmDe.get(b)!);
    const marcos = [0, ...paradas.map((id) => kmDe.get(id)!), Number(rota.distancia_km) || 0];
    const maior = Math.max(...marcos.slice(1).map((k, i) => k - marcos[i]));
    if (maior > rota.km_max) alertas.push(`Há um trecho de ${Math.round(maior)} km sem abastecer (limite ${rota.km_max} km).`);

    return json({
      paradas, justificativa: resp.justificativa ?? "", alertas, modelo: MODELO,
      uso: { entrada: r.usage.input_tokens, saida: r.usage.output_tokens, cache_leitura: r.usage.cache_read_input_tokens ?? 0 },
    });
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError) return json({ erro: "A chave da Anthropic foi recusada. Confira o segredo ANTHROPIC_API_KEY." }, 502);
    if (err instanceof Anthropic.RateLimitError) return json({ erro: "Limite da Anthropic atingido. Tente em alguns minutos." }, 429);
    if (err instanceof Anthropic.APIError) return json({ erro: "Erro na IA: " + err.message }, 502);
    return json({ erro: "Erro: " + String((err as Error).message ?? err) }, 500);
  }
});
