// Módulo Envios — importa e atualiza os envios de Envioecom, Melhor Envio, SuperFrete e Nuvem Envio (pedidos do site).
// Só LÊ das plataformas (nunca compra, cancela ou altera etiquetas) e grava nas tabelas envios/envio_eventos.
// Acesso: ?k=<chave interna> (rotina automática) ou login de administrador do PDV.
import { createClient } from "npm:@supabase/supabase-js@2";

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SB_SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const SB_ANON = Deno.env.get("SUPABASE_ANON_KEY")!;
const admin = createClient(SB_URL, SB_SERVICE, { auth: { persistSession: false } });
const UA = `PDV Versatile Envios (${Deno.env.get("FRETE_CONTATO") ?? "contato"})`;
const DIAS_IMPORTAR = 60; // envios criados nos últimos 60 dias

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });

type Status = "etiqueta_gerada" | "postado" | "em_transito" | "saiu_para_entrega" | "tentativa_falha" | "aguardando_retirada" | "entregue" | "devolvido" | "cancelado" | "problema";
const FINAIS: Status[] = ["entregue", "devolvido", "cancelado"];
type Evento = { status_normalizado: Status | null; descricao: string; local: string | null; data_evento: string };
type Envio = Record<string, unknown> & { plataforma: string; id_externo: string; status_atual: Status };

async function get(url: string, headers: Record<string, string>, metodo = "GET", body?: unknown, tentativa = 1): Promise<any> {
  const r = await fetch(url, {
    method: metodo,
    headers: { Accept: "application/json", "Content-Type": "application/json", "User-Agent": UA, ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  if ((r.status === 429 || r.status >= 500) && tentativa < 4) {
    await new Promise((ok) => setTimeout(ok, 1000 * tentativa));
    return get(url, headers, metodo, body, tentativa + 1);
  }
  if (r.status === 204 || r.status === 404) return null;
  const txt = await r.text();
  if (!r.ok) throw new Error(`${r.status} ${url.replace(/\?.*/, "")}: ${txt.slice(0, 160)}`);
  try { return JSON.parse(txt); } catch { throw new Error(`resposta não é JSON: ${url.replace(/\?.*/, "")}`); }
}

// datas: "2026-12-01 13:02:29" (horário de Brasília) ou ISO
function dt(v: unknown): string | null {
  if (!v || typeof v !== "string") return null;
  const s = v.trim();
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(s)) return s.replace(" ", "T") + "-03:00";
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d.toISOString();
}
function somaDiasUteis(iso: string | null, dias: number | null): string | null {
  if (!iso || !dias) return null;
  const d = new Date(iso); let n = 0;
  while (n < dias) { d.setUTCDate(d.getUTCDate() + 1); const w = d.getUTCDay(); if (w !== 0 && w !== 6) n++; }
  return d.toISOString().slice(0, 10);
}
const hojeBR = () => new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);
const desde = () => new Date(Date.now() - DIAS_IMPORTAR * 86400e3);

function normalizarTexto(t: string): Status {
  const s = (t || "").toLowerCase();
  if (/saiu para entrega|em rota de entrega|out for delivery/.test(s)) return "saiu_para_entrega";
  if (/devolvid|devolu[cç][aã]o|retornando ao remetente|return/.test(s)) return "devolvido";
  if (/cancelad|cancel/.test(s)) return "cancelado";
  // "não entregue" precisa vir antes de "entregue" (senão "Objeto não entregue" vira entregue)
  if (/tentativa|ausente|n[aã]o entregue|not delivered|undelivered|endere[cç]o (incorreto|insuficiente)|recusad|n[aã]o localizado/.test(s)) return "tentativa_falha";
  if (/aguardando retirada|dispon[ií]vel para retirada|retirar na|ponto de retirada/.test(s)) return "aguardando_retirada";
  if (/entregue|delivered/.test(s)) return "entregue";
  if (/extravi|avaria|roubad|sinistro|problema|bloquead|fiscaliza/.test(s)) return "problema";
  if (/aguardando pagamento|pronto para envio|etiqueta|pendente|aguardando postagem|n[aã]o postado/.test(s)) return "etiqueta_gerada";
  if (/coletad|postad|recebido pela transportadora/.test(s)) return "postado";
  return "em_transito";
}
function limparTransportadora(t: string): string {
  return (t || "").replace(/envioecom/ig, "").replace(/\s+/g, " ").trim();
}
function ondeFicou(evs: Evento[], st: Status): string | null {
  return evs.filter((e) => e.status_normalizado === st).map((e) => e.data_evento).sort().at(-1) ?? null;
}

// ---------------- Envioecom ----------------
async function envioecom(jaConhecidos: Map<string, string | null>) {
  const tk = Deno.env.get("ENVIOECOM_TOKEN"); if (!tk) return { erro: "sem ENVIOECOM_TOKEN" };
  const H = { "X-Partner-Token": tk };
  const B = "https://envioecom.com.br/api/v1/whitelabel";
  const lista: any[] = [];
  for (let page = 1; page <= 10; page++) {
    const r = await get(`${B}/shipments?page=${page}`, H);
    const itens: any[] = r?.results ?? [];
    lista.push(...itens);
    const maisVelho = itens.map((x) => new Date(dt(x?.created_at) ?? 0)).sort((a, b) => +a - +b)[0];
    if (!r?.has_next || (maisVelho && maisVelho < desde())) break;
  }
  const saida: { envio: Envio; eventos: Evento[] | null }[] = [];
  for (const x of lista) {
    const criado = dt(x?.created_at);
    if (!x?.id || (criado && new Date(criado) < desde())) continue;
    const rec = x?.packages?.[0]?.recipient ?? {};
    const status = String(x?.status ?? "");
    let st = normalizarTexto(status);
    const h = x?.health ?? {};
    // histórico só quando mudou desde a última leitura (economiza chamadas)
    let eventos: Evento[] | null = null;
    const id = String(x.id);
    if (jaConhecidos.get(id) !== String(x?.updated_at ?? "")) {
      const d = await get(`${B}/shipments/${id}`, H);
      const hist: any[] = d?.data?.status_history ?? [];
      eventos = hist.map((e) => ({
        status_normalizado: normalizarTexto(String(e?.status ?? e?.description ?? "")),
        descricao: String(e?.description ?? e?.status ?? "").slice(0, 300),
        local: e?.detail_description ? String(e.detail_description).slice(0, 200) : null,
        data_evento: dt(e?.event_created_at ?? e?.created_at) ?? new Date().toISOString(),
      })).filter((e) => e.descricao);
    }
    if (st === "etiqueta_gerada" && h?.is_pre_posting === false && !h?.is_final) st = "em_transito";
    const itens = (x?.packages ?? []).flatMap((p: any) => p?.packing_items ?? []).map((i: any) => i?.name).filter(Boolean);
    const envio: Envio = {
      plataforma: "envioecom", id_externo: id,
      codigo_rastreio: x?.barcode && !String(x.barcode).startsWith("*") ? String(x.barcode) : null,
      transportadora: limparTransportadora(String(x?.delivery_mode ?? "")).replace(/\s+(pac|sedex|mini).*$/i, "") || null,
      servico: limparTransportadora(String(x?.delivery_mode ?? "")) || null,
      status_atual: st, status_plataforma: status || null,
      nome: rec?.name ?? null, telefone: rec?.phone_number ?? null, cidade: rec?.localidade ?? null, uf: rec?.uf ?? null,
      valor_frete: x?.freight_cost != null ? Number(String(x.freight_cost).replace(",", ".")) : null,
      pedido_externo: x?.externalOrderNumber ? String(x.externalOrderNumber) : null,
      origem_venda: /nuvem/i.test(String(x?.integration_name ?? "")) ? "site" : undefined,
      produtos: itens.length ? itens.join(" + ").slice(0, 300) : null,
      prazo_prometido: x?.promised_date ?? h?.promised_date ?? null,
      atrasado: !!h?.is_late, parado_dias: h?.stopped_days ?? null,
      finalizado: FINAIS.includes(st) || (h?.is_final === true && st !== "etiqueta_gerada"),
      data_criacao: criado, atualizado_plataforma: String(x?.updated_at ?? ""),
      ultimo_evento: status || null, ultimo_evento_em: dt(h?.last_update_at) ?? dt(x?.updated_at),
    };
    if (eventos) {
      envio.data_postagem = eventos.filter((e) => e.status_normalizado === "postado" || e.status_normalizado === "em_transito").map((e) => e.data_evento).sort()[0] ?? null;
      envio.data_saiu_entrega = ondeFicou(eventos, "saiu_para_entrega");
      envio.data_entrega = ondeFicou(eventos, "entregue");
      const ult = [...eventos].sort((a, b) => a.data_evento.localeCompare(b.data_evento)).at(-1);
      if (ult) { envio.ultimo_evento = ult.descricao + (ult.local ? ` · ${ult.local}` : ""); envio.ultimo_evento_em = ult.data_evento; }
    }
    saida.push({ envio, eventos });
  }
  return saida;
}

// ---------------- Melhor Envio ----------------
async function melhorEnvio() {
  const tk = Deno.env.get("MELHORENVIO_TOKEN"); if (!tk) return { erro: "sem MELHORENVIO_TOKEN" };
  const H = { Authorization: `Bearer ${tk}` };
  const B = "https://melhorenvio.com.br/api/v2/me";
  const lista: any[] = [];
  for (const status of ["released", "posted", "delivered", "undelivered", "canceled"]) {
    for (let page = 1; page <= 5; page++) {
      const r = await get(`${B}/orders?status=${status}&page=${page}`, H);
      const itens: any[] = Array.isArray(r) ? r : (r?.data ?? []);
      lista.push(...itens);
      const recentes = itens.filter((x) => new Date(dt(x?.created_at) ?? 0) >= desde()).length;
      if (!itens.length || recentes < itens.length || !r?.next_page_url) break;
    }
  }
  const mapa: Record<string, Status> = { pending: "etiqueta_gerada", released: "etiqueta_gerada", posted: "em_transito", delivered: "entregue", undelivered: "problema", canceled: "cancelado", expired: "cancelado" };
  const saida: { envio: Envio; eventos: Evento[] | null }[] = [];
  const vistos = new Set<string>();
  for (const x of lista) {
    const criado = dt(x?.created_at);
    if (!x?.id || vistos.has(x.id) || (criado && new Date(criado) < desde())) continue;
    vistos.add(x.id);
    const st = mapa[String(x?.status)] ?? "em_transito";
    const postado = dt(x?.posted_at), entregue = dt(x?.delivered_at);
    const prazo = Number(x?.delivery_max ?? x?.delivery_min) || null;
    const prometido = somaDiasUteis(postado, prazo);
    const eventos: Evento[] = [];
    if (dt(x?.generated_at)) eventos.push({ status_normalizado: "etiqueta_gerada", descricao: "Etiqueta gerada", local: null, data_evento: dt(x.generated_at)! });
    if (postado) eventos.push({ status_normalizado: "postado", descricao: "Postado", local: null, data_evento: postado });
    if (entregue) eventos.push({ status_normalizado: "entregue", descricao: "Entregue", local: null, data_evento: entregue });
    if (dt(x?.canceled_at)) eventos.push({ status_normalizado: "cancelado", descricao: "Cancelado", local: null, data_evento: dt(x.canceled_at)! });
    const ult = eventos.at(-1);
    const empresa = x?.service?.company?.name ?? null;
    saida.push({
      envio: {
        plataforma: "melhor_envio", id_externo: String(x.id),
        codigo_rastreio: x?.tracking ?? x?.self_tracking ?? x?.melhorenvio_tracking ?? null,
        transportadora: empresa, servico: [empresa, x?.service?.name].filter(Boolean).join(" ") || null,
        status_atual: st, status_plataforma: x?.status ?? null,
        nome: x?.to?.name ?? null, telefone: x?.to?.phone ?? null, cidade: x?.to?.city ?? null, uf: x?.to?.state_abbr ?? null,
        valor_frete: x?.price != null ? Number(x.price) : null,
        produtos: (x?.products ?? []).map((p: any) => p?.name).filter(Boolean).join(" + ").slice(0, 300) || null,
        prazo_prometido: prometido, prazo_dias: prazo,
        atrasado: st !== "entregue" && !FINAIS.includes(st) && !!prometido && hojeBR() > prometido,
        finalizado: FINAIS.includes(st),
        data_criacao: criado, data_postagem: postado, data_entrega: entregue,
        atualizado_plataforma: String(x?.updated_at ?? ""),
        ultimo_evento: ult?.descricao ?? null, ultimo_evento_em: ult?.data_evento ?? null,
      },
      eventos,
    });
  }
  return saida;
}

// ---------------- SuperFrete ----------------
type ConhecidoSF = { upd: string | null; st: string; fin: boolean };
async function superFrete(jaConhecidos: Map<string, ConhecidoSF>, semFone: Set<string>) {
  const tk = Deno.env.get("SUPERFRETE_TOKEN"); if (!tk) return { erro: "sem SUPERFRETE_TOKEN" };
  const H = { Authorization: `Bearer ${tk}` };
  const B = "https://api.superfrete.com/api/v0";
  const lista: any[] = [];
  for (let page = 1; page <= 10; page++) {
    const r = await get(`${B}/me/orders?per_page=50&page=${page}&sort_by=created_at&order=desc`, H);
    const itens: any[] = r?.data ?? [];
    lista.push(...itens);
    const maisVelho = itens.map((x) => new Date(dt(x?.created_at) ?? 0)).sort((a, b) => +a - +b)[0];
    if (!itens.length || page >= (r?.meta?.last_page ?? 1) || (maisVelho && maisVelho < desde())) break;
  }
  const mapa: Record<string, Status> = { pending: "etiqueta_gerada", released: "etiqueta_gerada", posted: "em_transito", delivered: "entregue", canceled: "cancelado", cancelled: "cancelado" };
  const saida: { envio: Envio; eventos: Evento[] | null }[] = [];
  for (const x of lista) {
    const id = String(x?.order_id ?? x?.id ?? "");
    const criado = dt(x?.created_at);
    if (!id || (criado && new Date(criado) < desde())) continue;
    // ATENÇÃO: o status da LISTA da SuperFrete não é confiável (já marcou "delivered" um pacote
    // que tinha acabado de ser postado). O status que vale é o do DETALHE do pedido.
    const stLista = mapa[String(x?.status)] ?? "em_transito";
    const k = jaConhecidos.get(id);
    let info: any = null;
    // busca o detalhe de todo envio ainda não finalizado (é assim que se descobre a entrega de verdade),
    // dos que mudaram e dos que estão sem telefone
    if (stLista !== "etiqueta_gerada" && stLista !== "cancelado" &&
        (!k || !k.fin || k.upd !== String(x?.updated_at ?? "") || (semFone.has(id) && !x?.to?.phone))) {
      info = await get(`${B}/order/info/${id}`, H);
    }
    let st: Status;
    if (stLista === "etiqueta_gerada" || stLista === "cancelado") st = stLista;
    else if (info?.status) st = mapa[String(info.status)] ?? "em_transito";
    else if (k) st = k.st as Status;
    else st = stLista === "entregue" ? "em_transito" : stLista; // sem o detalhe, nunca confia no "entregue" da lista
    const postado = dt(info?.posted_at);
    const prazo = Number(x?.delivery?.max ?? info?.delivery_max) || null;
    const entregueEm = st === "entregue" && info ? (dt(info?.updated_at) ?? dt(x?.updated_at)) : null;
    const eventos: Evento[] | null = info || entregueEm ? [] : null;
    if (eventos) {
      if (postado) eventos.push({ status_normalizado: "postado", descricao: "Postado", local: null, data_evento: postado });
      if (entregueEm) eventos.push({ status_normalizado: "entregue", descricao: "Entregue", local: null, data_evento: entregueEm });
    }
    const prometido = somaDiasUteis(postado, prazo);
    const transp = String(x?.carrier ?? "").replace(/^correios$/i, "Correios").replace(/^jadlog$/i, "Jadlog") || null;
    const envio: Envio = {
      plataforma: "superfrete", id_externo: id, codigo_rastreio: x?.tracking ?? null,
      transportadora: transp, servico: transp,
      status_atual: st, status_plataforma: info?.status ?? x?.status ?? null,
      nome: x?.to?.name ?? info?.to?.name ?? null, telefone: x?.to?.phone ?? info?.to?.phone ?? undefined,
      cidade: x?.to?.city ?? info?.to?.city ?? null, uf: x?.to?.state ?? info?.to?.state_abbr ?? null,
      valor_frete: x?.price?.total != null ? Number(x.price.total) : null,
      produtos: (info?.products ?? []).map((p: any) => p?.name).filter(Boolean).join(" + ").slice(0, 300) || undefined,
      prazo_dias: prazo, finalizado: FINAIS.includes(st),
      data_criacao: criado, atualizado_plataforma: String(x?.updated_at ?? ""),
    };
    if (info && postado) { envio.data_postagem = postado; envio.prazo_prometido = prometido;
      envio.atrasado = !FINAIS.includes(st) && !!prometido && hojeBR() > prometido; }
    if (entregueEm) envio.data_entrega = entregueEm;
    else if (info && st !== "entregue") envio.data_entrega = null; // desfaz entrega marcada errado
    if (eventos?.length) { const u = eventos.at(-1)!; envio.ultimo_evento = u.descricao; envio.ultimo_evento_em = u.data_evento; }
    else if (info && st !== "entregue" && postado) { envio.ultimo_evento = "Postado"; envio.ultimo_evento_em = postado; }
    saida.push({ envio, eventos });
  }
  return saida;
}

// ---------------- Nuvem Envio (pedidos do site) ----------------
// Os envios pelo Nuvem Envio (Correios PAC/SEDEX contratados pela Nuvemshop) vêm do próprio pedido do site:
// GET /orders lista os pedidos pagos; GET /orders/{id}/fulfillment-orders traz código, status e eventos.
const NS_BASE = "https://api.nuvemshop.com.br/2025-03/5887448";
async function nsGet(path: string) {
  const tk = Deno.env.get("NUVEMSHOP_TOKEN") ?? "";
  return get(NS_BASE + path, { Authentication: `bearer ${tk}`, "User-Agent": "PDV Versatile (versatilepdv.netlify.app)" });
}
async function nuvemEnvio() {
  if (!Deno.env.get("NUVEMSHOP_TOKEN")) return { erro: "sem NUVEMSHOP_TOKEN" };
  const { data: exist } = await admin.from("envios").select("id_externo,atualizado_plataforma,finalizado,pedido_externo").eq("plataforma", "nuvem_envio");
  const fin = new Set((exist ?? []).filter((x) => x.finalizado).map((x) => String(x.pedido_externo)));
  const { data: cfgVistos } = await admin.from("envio_config").select("valor").eq("chave", "nuvem_envio_vistos").maybeSingle();
  // pedidos que não são Nuvem Envio (retirada, motoboy, J&T, Jadlog): não consulta de novo enquanto não mudarem
  let vistos: Record<string, string> = {};
  try { vistos = JSON.parse(cfgVistos?.valor ?? "{}"); } catch { vistos = {}; }
  const desdeIso = desde().toISOString();
  const pedidos: any[] = [];
  for (let page = 1; page <= 8; page++) {
    const r = await nsGet(`/orders?payment_status=paid&created_at_min=${encodeURIComponent(desdeIso)}&per_page=50&page=${page}`);
    if (!Array.isArray(r) || !r.length) break;
    pedidos.push(...r);
    if (r.length < 50) break;
  }
  const saida: { envio: Envio; eventos: Evento[] | null }[] = [];
  const novosVistos: Record<string, string> = {};
  let consultas = 0;
  for (const o of pedidos) {
    const num = String(o.number), upd = String(o.updated_at ?? "");
    if (fin.has(num)) continue;
    if (vistos[num] && vistos[num] === upd) { novosVistos[num] = upd; continue; }
    if (consultas >= 30) break; // o resto fica para a próxima leitura (limite de tempo da função: 150 s)
    consultas++;
    const fos = await nsGet(`/orders/${o.id}/fulfillment-orders`);
    let achou = false;
    for (const f of (Array.isArray(fos) ? fos : [])) {
      const sh = f?.shipping ?? {};
      if (sh.type !== "ship" || !String(sh?.option?.code ?? "").startsWith("ne-")) continue;
      achou = true;
      const evs: any[] = Array.isArray(f.tracking_events) ? f.tracking_events : [];
      const eventos: Evento[] = evs.map((e) => ({
        status_normalizado: e.status === "delivered" ? "entregue" : e.status === "dispatched" ? "postado" : normalizarTexto(String(e.description ?? "")),
        descricao: String(e.description ?? e.status ?? "").slice(0, 300),
        local: null,
        data_evento: dt(e.happened_at) ?? dt(e.created_at) ?? new Date().toISOString(),
      })).filter((e) => e.descricao);
      const stF = String(f.status ?? "").toUpperCase();
      const ultimo = [...eventos].sort((a, b) => a.data_evento.localeCompare(b.data_evento)).at(-1);
      let st: Status;
      if (stF === "DELIVERED") st = "entregue";
      else if (stF === "CANCELLED" || stF === "CANCELED") st = "cancelado";
      else if (stF === "DISPATCHED" || eventos.length) st = ultimo?.status_normalizado && ultimo.status_normalizado !== "postado" ? ultimo.status_normalizado : "em_transito";
      else st = "etiqueta_gerada";
      const prev = [...evs].reverse().find((e) => e.estimated_delivery_at)?.estimated_delivery_at ?? sh.max_delivery_date;
      const prazo = prev ? new Date(new Date(prev).getTime() - 3 * 3600e3).toISOString().slice(0, 10) : null;
      const cod = f?.tracking_info?.code ?? null;
      const servico = /sedex/i.test(sh.option.code) ? "Correios SEDEX" : "Correios PAC";
      const entregaEm = ondeFicou(eventos, "entregue") ?? (stF === "DELIVERED" ? dt(f.fulfilled_at) : null);
      saida.push({
        envio: {
          plataforma: "nuvem_envio", id_externo: String(f.id), codigo_rastreio: cod,
          transportadora: "Correios", servico,
          status_atual: st, status_plataforma: stF || null,
          nome: o?.customer?.name ?? o?.shipping_address?.name ?? null,
          telefone: o?.customer?.phone ?? o?.shipping_address?.phone ?? o?.contact_phone ?? null,
          cidade: f?.destination?.city ?? o?.shipping_address?.city ?? null,
          uf: f?.destination?.province?.code ?? null,
          pedido_externo: num, origem_venda: "site",
          produtos: (o.products ?? []).map((p: any) => `${p.name}${p?.variant_values?.[0] ? " nº" + p.variant_values[0] : ""}`).join(" + ").slice(0, 300) || null,
          valor_frete: sh?.consumer_cost?.value != null ? Number(sh.consumer_cost.value) : null,
          prazo_prometido: prazo,
          atrasado: !FINAIS.includes(st) && !!prazo && hojeBR() > prazo,
          finalizado: FINAIS.includes(st),
          data_criacao: dt(o.created_at),
          data_postagem: eventos.filter((e) => e.status_normalizado === "postado").map((e) => e.data_evento).sort()[0] ?? null,
          data_saiu_entrega: ondeFicou(eventos, "saiu_para_entrega"),
          data_entrega: entregaEm,
          atualizado_plataforma: String(f.updated_at ?? ""),
          ultimo_evento: ultimo?.descricao ?? (st === "etiqueta_gerada" ? "Aguardando postagem" : null),
          ultimo_evento_em: ultimo?.data_evento ?? dt(f.updated_at),
        },
        eventos: eventos.length ? eventos : null,
      });
    }
    if (!achou) novosVistos[num] = upd;
  }
  await admin.from("envio_config").upsert({ chave: "nuvem_envio_vistos", valor: JSON.stringify(novosVistos), atualizado_em: new Date().toISOString() }, { onConflict: "chave" });
  return saida;
}

// ---------------- gravação ----------------
// Só grava o que mudou: compara um resumo (hash) do que veio da plataforma com o da última leitura.
// Isso poupa o disco do Supabase (plano grátis tem limite de leitura/escrita).
async function resumo(o: unknown): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(JSON.stringify(o)));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function gravar(itens: { envio: Envio; eventos: Evento[] | null }[]) {
  let novos = 0, atualizados = 0, iguais = 0, eventosNovos = 0;
  if (!itens.length) return { novos, atualizados, iguais, eventosNovos };
  const plat = itens[0].envio.plataforma;
  const { data: exist } = await admin.from("envios").select("id,id_externo,hash_leitura,ajuste_status,ajuste_em").eq("plataforma", plat);
  const mapa = new Map((exist ?? []).map((x) => [x.id_externo as string, x]));
  for (const { envio, eventos } of itens) {
    // não apaga dados que já existem quando a leitura desta vez veio sem eles
    const limpo = Object.fromEntries(Object.entries(envio).filter(([, v]) => v !== undefined));
    const h = await resumo({ limpo, ev: eventos?.map((e) => [e.data_evento, e.descricao]) ?? null });
    const antes = mapa.get(envio.id_externo);
    if (antes && antes.hash_leitura === h) { iguais++; continue; }
    // status ajustado à mão no PDV: vale até a transportadora mandar uma novidade DEPOIS do ajuste
    let ajuste: Record<string, unknown> = {};
    if (antes?.ajuste_status && antes?.ajuste_em) {
      const novidade = eventos?.some((e) => new Date(e.data_evento).getTime() > new Date(String(antes.ajuste_em)).getTime()) ?? false;
      if (novidade) ajuste = { ajuste_status: null, ajuste_em: null, ajuste_por: null };
      else {
        const st = antes.ajuste_status as Status;
        ajuste = { status_atual: st, finalizado: FINAIS.includes(st), atrasado: FINAIS.includes(st) ? false : limpo.atrasado };
        if (st !== "entregue") ajuste.data_entrega = null; else delete limpo.data_entrega;
        delete limpo.ultimo_evento; delete limpo.ultimo_evento_em;
      }
    }
    const { data: salvo, error } = await admin.from("envios")
      .upsert({ ...limpo, ...ajuste, hash_leitura: h, atualizado_em: new Date().toISOString() }, { onConflict: "plataforma,id_externo" })
      .select("id").single();
    if (error) { console.error("envio", envio.plataforma, envio.id_externo, error.message); continue; }
    antes ? atualizados++ : novos++;
    if (eventos?.length) {
      const linhas = eventos.map((e) => ({ ...e, envio_id: salvo.id }));
      const { data: ins, error: e2 } = await admin.from("envio_eventos")
        .upsert(linhas, { onConflict: "envio_id,data_evento,descricao", ignoreDuplicates: true }).select("id");
      if (e2) console.error("eventos", envio.id_externo, e2.message); else eventosNovos += ins?.length ?? 0;
    }
  }
  return { novos, atualizados, iguais, eventosNovos };
}

async function conhecidos(plataforma: string) {
  const { data } = await admin.from("envios").select("id_externo,atualizado_plataforma,finalizado").eq("plataforma", plataforma);
  return new Map((data ?? []).map((x) => [x.id_externo as string, x.atualizado_plataforma as string | null]));
}

async function conhecidosSF() {
  const { data } = await admin.from("envios").select("id_externo,atualizado_plataforma,status_atual,finalizado").eq("plataforma", "superfrete");
  return new Map((data ?? []).map((x) => [x.id_externo as string, { upd: x.atualizado_plataforma as string | null, st: x.status_atual as string, fin: !!x.finalizado }]));
}

async function semTelefone(plataforma: string) {
  // só os recentes (até 45 dias) e sem telefone digitado no PDV: não fica buscando para sempre
  const { data } = await admin.from("envios").select("id_externo").eq("plataforma", plataforma).is("telefone", null).is("telefone_manual", null)
    .gte("data_criacao", new Date(Date.now() - 45 * 86400e3).toISOString())
    .in("status_atual", ["em_transito", "postado", "saiu_para_entrega", "entregue", "tentativa_falha", "aguardando_retirada"]);
  return new Set((data ?? []).map((x) => x.id_externo as string));
}

async function sincronizar() {
  const t0 = Date.now();
  const res: Record<string, unknown> = {};
  for (const [nome, fn] of [
    ["envioecom", async () => envioecom(await conhecidos("envioecom"))],
    ["melhor_envio", async () => melhorEnvio()],
    ["superfrete", async () => superFrete(await conhecidosSF(), await semTelefone("superfrete"))],
    ["nuvem_envio", async () => nuvemEnvio()],
  ] as const) {
    try {
      const itens = await fn();
      res[nome] = Array.isArray(itens) ? { lidos: itens.length, ...(await gravar(itens)) } : itens;
    } catch (e) { res[nome] = { erro: (e as Error).message.slice(0, 200) }; console.error(nome, (e as Error).message); }
  }
  const { data: vinc, error: eVinc } = await admin.rpc("envio_vincular_auto");
  if (eVinc) console.error("vincular", eVinc.message);
  const erros = Object.entries(res).filter(([, v]) => (v as any)?.erro).map(([k, v]) => `${k}: ${(v as any).erro}`);
  // registro da última leitura (o PDV mostra um aviso se alguma plataforma falhar ou se a leitura parar)
  await admin.from("envio_config").upsert({ chave: "ultima_leitura", valor: JSON.stringify({ em: new Date().toISOString(), erros }), atualizado_em: new Date().toISOString() }, { onConflict: "chave" });
  return { ok: true, ms: Date.now() - t0, vinculados: vinc ?? 0, ...res };
}

// diagnóstico: o que a SuperFrete responde para um pedido (só status e datas, sem dados do cliente)
async function conferirSF(id: string) {
  const tk = Deno.env.get("SUPERFRETE_TOKEN"); if (!tk) return { erro: "sem SUPERFRETE_TOKEN" };
  const H = { Authorization: `Bearer ${tk}` };
  const B = "https://api.superfrete.com/api/v0";
  const PII = /name|nome|phone|fone|document|cpf|cnpj|email|address|endereco|street|logradouro|complement|district|bairro|postal|cep|number|from|to$|^to|recipient|sender|destinat|remet|city|state/i;
  const limpar = (o: any, n = 0): any => {
    if (n > 4 || o == null || typeof o !== "object") return o;
    if (Array.isArray(o)) return o.slice(0, 30).map((x) => limpar(x, n + 1));
    return Object.fromEntries(Object.entries(o).filter(([k]) => !PII.test(k)).map(([k, v]) => [k, limpar(v, n + 1)]));
  };
  const out: Record<string, unknown> = {};
  for (const [nome, url, metodo, corpo] of [
    ["info", `${B}/order/info/${id}`, "GET", undefined],
    ["tracking", `${B}/tracking`, "POST", { orders: [id] }],
    ["tag_tracking", `${B}/tag/tracking/${id}`, "GET", undefined],
  ] as const) {
    try { out[nome] = limpar(await get(url, H, metodo, corpo)); } catch (e) { out[nome] = { erro: (e as Error).message.slice(0, 200) }; }
  }
  return out;
}

async function adminDoPdv(req: Request): Promise<string | null> {
  const auth = req.headers.get("Authorization") ?? "";
  if (!auth.startsWith("Bearer ")) return null;
  const user = createClient(SB_URL, SB_ANON, { global: { headers: { Authorization: auth } }, auth: { persistSession: false } });
  const { data: ok } = await user.rpc("fn_eh_admin");
  if (ok !== true) return null;
  const { data: nome } = await user.rpc("fn_meu_nome");
  return (nome as string) || "Administrador";
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ erro: "método" }, 405);
  const k = new URL(req.url).searchParams.get("k");
  let ok = false;
  if (k) {
    const { data } = await admin.from("nuvem_interno").select("valor").eq("chave", "webhook_key").maybeSingle();
    ok = !!data?.valor && k === data.valor;
    if (!ok) return json({ erro: "não autorizado" }, 401);
  } else {
    ok = !!(await adminDoPdv(req));
    if (!ok) return json({ erro: "Somente administradores." }, 401);
  }
  const body = await req.json().catch(() => ({}));
  try {
    if (body?.acao === "sincronizar") return json(await sincronizar());
    if (body?.acao === "conferir_sf" && body?.id) return json(await conferirSF(String(body.id)));
    return json({ erro: "ação inválida" }, 400);
  } catch (e) {
    console.error(body?.acao, (e as Error).message);
    return json({ erro: (e as Error).message }, 500);
  }
});
