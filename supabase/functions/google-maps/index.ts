// Google Maps para a aba Rotas (só admin e gerente, com o login do usuário; verify_jwt = true).
//
// Ações (POST JSON):
//   { acao: "buscar_posto", nome, cidade, uf, lat?, lng? }
//       Places API (New) · Text Search. Devolve até 3 lugares com nome, endereço,
//       posição e link do Maps. Não grava nada: quem confirma é o gestor, na tela.
//   { acao: "caminho", paradas: [{lat,lng}, ...] }
//       Routes API · computeRoutes (carro, sem trânsito). Devolve a distância e o
//       caminho como [[lat,lng], ...]. A tela usa o OSRM se esta ação falhar.
//
// Segredo necessário: GOOGLE_MAPS_API_KEY (Supabase → Edge Functions → Secrets).
// A chave deve estar restrita a "Places API (New)" e "Routes API" no Google Cloud.
// Custo (tabela de 11/11/2026): Text Search Pro 5.000 grátis/mês; Compute Routes Essentials
// 10.000 grátis/mês. Cada chamada aqui conta 1.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization, x-client-info, apikey, content-type",
  "access-control-allow-methods": "POST, OPTIONS",
};
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { ...CORS, "content-type": "application/json" } });

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const noBrasil = (lat: number | null, lng: number | null) =>
  lat != null && lng != null && lat >= -34 && lat <= 6 && lng >= -75 && lng <= -28;

// polyline do Google (precisão 1e5) → [[lat,lng], ...]
function decodificar(s: string): number[][] {
  const out: number[][] = [];
  let i = 0, lat = 0, lng = 0;
  while (i < s.length) {
    for (const k of [0, 1]) {
      let shift = 0, r = 0, b: number;
      do { b = s.charCodeAt(i++) - 63; r |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
      const d = r & 1 ? ~(r >> 1) : r >> 1;
      if (k === 0) lat += d; else lng += d;
    }
    out.push([lat / 1e5, lng / 1e5]);
  }
  return out;
}

async function google(url: string, mascara: string, corpo: unknown, chave: string) {
  const r = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", "X-Goog-Api-Key": chave, "X-Goog-FieldMask": mascara },
    body: JSON.stringify(corpo),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const m = j?.error?.message ?? `HTTP ${r.status}`;
    if (r.status === 403) throw new Error("O Google recusou a chave (" + m + "). Confira se a API está ativada e se a chave permite ela.");
    if (r.status === 429) throw new Error("Limite do Google atingido. Tente mais tarde.");
    throw new Error("Erro do Google: " + m);
  }
  return j;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ erro: "use POST" }, 405);
  const chave = Deno.env.get("GOOGLE_MAPS_API_KEY");
  if (!chave) return json({ erro: "A chave GOOGLE_MAPS_API_KEY não está salva no Supabase.", sem_chave: true }, 503);

  const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
    global: { headers: { authorization: req.headers.get("authorization") ?? "" } },
    auth: { persistSession: false },
  });
  const { data: perfil, error: ePerfil } = await db.rpc("meu_perfil");
  if (ePerfil) return json({ erro: "não autorizado" }, 401);
  if (!["admin", "gerente"].includes(String(perfil ?? "").toLowerCase())) return json({ erro: "Só admin e gerente usam o Google Maps." }, 403);

  let c: Record<string, unknown>;
  try { c = await req.json(); } catch { return json({ erro: "JSON inválido" }, 400); }

  try {
    if (c.acao === "buscar_posto") {
      const nome = String(c.nome ?? "").trim().slice(0, 120), cidade = String(c.cidade ?? "").trim().slice(0, 80), uf = String(c.uf ?? "").trim().slice(0, 2);
      if (!nome) return json({ erro: "falta o nome do posto" }, 400);
      const lat = num(c.lat), lng = num(c.lng);
      const corpo: Record<string, unknown> = {
        textQuery: [nome, cidade, uf].filter(Boolean).join(" "),
        languageCode: "pt-BR", regionCode: "BR", pageSize: 3,
      };
      if (noBrasil(lat, lng)) corpo.locationBias = { circle: { center: { latitude: lat, longitude: lng }, radius: 50000 } };
      const j = await google("https://places.googleapis.com/v1/places:searchText",
        "places.id,places.displayName,places.formattedAddress,places.location,places.googleMapsUri,places.types", corpo, chave);
      const lugares = (j.places ?? []).map((p: any) => ({
        nome: p.displayName?.text ?? "", endereco: p.formattedAddress ?? "",
        lat: p.location?.latitude ?? null, lng: p.location?.longitude ?? null,
        maps_url: p.googleMapsUri ?? null, posto: (p.types ?? []).includes("gas_station"),
      })).filter((p: any) => noBrasil(p.lat, p.lng));
      return json({ lugares });
    }

    if (c.acao === "caminho") {
      const ps = (Array.isArray(c.paradas) ? c.paradas : []).map((p: any) => ({ lat: num(p?.lat), lng: num(p?.lng) }));
      if (ps.length < 2 || ps.length > 27 || ps.some((p) => !noBrasil(p.lat, p.lng))) return json({ erro: "paradas inválidas (2 a 27 cidades no Brasil)" }, 400);
      const w = (p: { lat: number | null; lng: number | null }) => ({ location: { latLng: { latitude: p.lat, longitude: p.lng } } });
      const j = await google("https://routes.googleapis.com/directions/v2:computeRoutes",
        "routes.distanceMeters,routes.polyline.encodedPolyline", {
          origin: w(ps[0]), destination: w(ps[ps.length - 1]), intermediates: ps.slice(1, -1).map(w),
          travelMode: "DRIVE", routingPreference: "TRAFFIC_UNAWARE", polylineQuality: "HIGH_QUALITY", languageCode: "pt-BR", units: "METRIC",
        }, chave);
      const r = j.routes?.[0];
      if (!r?.polyline?.encodedPolyline) return json({ erro: "O Google não achou caminho entre essas cidades." }, 404);
      return json({ distancia_m: r.distanceMeters ?? null, coords: decodificar(r.polyline.encodedPolyline) });
    }

    return json({ erro: "ação desconhecida" }, 400);
  } catch (e) {
    return json({ erro: String((e as Error).message ?? e) }, 502);
  }
});
