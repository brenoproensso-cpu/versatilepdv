// Integração Nuvemshop → PDV Versatile
// - Recebe os avisos (webhooks) da Nuvemshop: order/paid e order/cancelled
// - Busca o pedido completo na API da Nuvemshop (com o token guardado em NUVEMSHOP_TOKEN)
// - Entrega para o banco (nuvem_processar_pedido / nuvem_pedido_cancelado), que faz todo o resto
// Acesso: ?k=<chave interna> (webhooks e rotina de 10 min) ou login de administrador do PDV.
import { createClient } from "npm:@supabase/supabase-js@2";

const STORE_ID = "5887448";
const NS_BASE = `https://api.nuvemshop.com.br/2025-03/${STORE_ID}`;
const UA = "PDV Versatile (versatilepdv.netlify.app)";
const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SB_SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const SB_ANON = Deno.env.get("SUPABASE_ANON_KEY")!;
const NS_TOKEN = Deno.env.get("NUVEMSHOP_TOKEN") ?? "";

const admin = createClient(SB_URL, SB_SERVICE, { auth: { persistSession: false } });

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });

async function ns(path: string, init: RequestInit = {}, tentativa = 1): Promise<Response> {
  const r = await fetch(NS_BASE + path, {
    ...init,
    headers: {
      "Authentication": `bearer ${NS_TOKEN}`,
      "User-Agent": UA,
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });
  if ((r.status === 429 || r.status >= 500) && tentativa < 4) {
    await new Promise((ok) => setTimeout(ok, 800 * tentativa));
    return ns(path, init, tentativa + 1);
  }
  return r;
}

async function interno(): Promise<Record<string, string | null>> {
  const { data, error } = await admin.from("nuvem_interno").select("chave,valor");
  if (error) throw new Error("config: " + error.message);
  return Object.fromEntries((data ?? []).map((x) => [x.chave, x.valor]));
}

async function buscarPedido(id: string) {
  const r = await ns(`/orders/${encodeURIComponent(id)}`);
  if (!r.ok) throw new Error(`Nuvemshop GET /orders/${id} [${r.status}] ${(await r.text()).slice(0, 200)}`);
  return await r.json();
}

async function listarPedidos(query: string, maxPaginas = 10) {
  const todos: any[] = [];
  for (let page = 1; page <= maxPaginas; page++) {
    const r = await ns(`/orders?${query}&per_page=50&page=${page}`);
    if (r.status === 404) break; // fim das páginas
    if (!r.ok) throw new Error(`Nuvemshop GET /orders [${r.status}] ${(await r.text()).slice(0, 200)}`);
    const lote = await r.json();
    if (!Array.isArray(lote) || lote.length === 0) break;
    todos.push(...lote);
    if (lote.length < 50) break;
  }
  return todos;
}

async function processar(order: any, origem: string) {
  const { data, error } = await admin.rpc("nuvem_processar_pedido", { p_order: order, p_origem: origem });
  if (error) throw new Error("processar #" + order?.number + ": " + error.message);
  return data;
}

async function cancelado(order: any) {
  const { data, error } = await admin.rpc("nuvem_pedido_cancelado", { p_order: order });
  if (error) throw new Error("cancelar #" + order?.number + ": " + error.message);
  return data;
}

async function tratarWebhook(evento: string, id: string) {
  try {
    const order = await buscarPedido(id);
    if (String(order?.store_id ?? STORE_ID) !== STORE_ID) return;
    if (evento === "order/paid") console.log("paid", order.number, JSON.stringify(await processar(order, "webhook")));
    else if (evento === "order/cancelled") console.log("cancelled", order.number, JSON.stringify(await cancelado(order)));
  } catch (e) {
    console.error("webhook", evento, id, (e as Error).message);
  }
}

async function sincronizar() {
  const cfg = await interno();
  if (cfg.ativo !== "true" || !cfg.ativado_em) {
    let carrinhos: any = null;
    try { carrinhos = await sincronizarCarrinhos(); } catch (e) { carrinhos = { erro: (e as Error).message }; }
    return { ok: true, ignorado: "integração desligada", carrinhos };
  }
  const ativado = new Date(cfg.ativado_em);
  const desde = new Date(Math.max(ativado.getTime(), Date.now() - 3 * 86400000)).toISOString();

  const pagos = (await listarPedidos(`payment_status=paid&updated_at_min=${encodeURIComponent(desde)}`))
    .filter((o) => o.paid_at && new Date(o.paid_at) >= ativado);
  const ids = pagos.map((o) => String(o.id));
  const { data: ja } = ids.length
    ? await admin.from("nuvem_pedidos").select("nuvem_order_id,status").in("nuvem_order_id", ids)
    : { data: [] as any[] };
  const finais = new Set((ja ?? []).filter((x) => x.status !== "pendente" && x.status !== "processando").map((x) => x.nuvem_order_id));
  const pendentes = new Set((ja ?? []).filter((x) => x.status === "pendente").map((x) => x.nuvem_order_id));
  const resultados: any[] = [];
  for (const o of pagos) {
    const id = String(o.id);
    if (finais.has(id) || pendentes.has(id)) continue; // pendente só volta pelo botão "Tentar de novo"
    try { resultados.push(await processar(o, "sincronizar")); }
    catch (e) { resultados.push({ numero: o.number, erro: (e as Error).message }); }
  }

  const cancelados = await listarPedidos(`status=cancelled&updated_at_min=${encodeURIComponent(desde)}`, 3);
  for (const o of cancelados) {
    try { const r = await cancelado(o); if (r?.status !== "desconhecido" && r?.status !== "ja_marcado") resultados.push({ numero: o.number, ...r }); }
    catch (e) { resultados.push({ numero: o.number, erro: (e as Error).message }); }
  }
  let carrinhos: any = null;
  try { carrinhos = await sincronizarCarrinhos(); } catch (e) { carrinhos = { erro: (e as Error).message }; }
  return { ok: true, verificados: pagos.length, resultados, carrinhos };
}

// ---------- carrinhos abandonados ----------
async function listarCarrinhos(desdeIso: string) {
  const todos: any[] = [];
  for (let page = 1; page <= 5; page++) {
    const r = await ns(`/checkouts?created_at_min=${encodeURIComponent(desdeIso)}&per_page=50&page=${page}`);
    if (r.status === 404) break;
    if (!r.ok) throw new Error(`Nuvemshop GET /checkouts [${r.status}] ${(await r.text()).slice(0, 200)}`);
    const lote = await r.json();
    if (!Array.isArray(lote) || lote.length === 0) break;
    todos.push(...lote);
    if (lote.length < 50) break;
  }
  return todos;
}

async function sincronizarCarrinhos(forcar = false) {
  const cfg = await interno();
  if (!forcar && cfg.carrinhos_ativo !== "true") return { ok: true, ignorado: "carrinhos desligado" };
  const desde = new Date(Date.now() - 3 * 86400000).toISOString();
  const lista = await listarCarrinhos(desde);
  let novos = 0, avisados = 0;
  for (const c of lista) {
    const { data, error } = await admin.rpc("nuvem_carrinho_registrar", { p_checkout: c });
    if (error) { console.error("carrinho", c?.id, error.message); continue; }
    if (data?.novo) novos++;
    if (data?.avisado) avisados++;
  }
  return { ok: true, lidos: lista.length, novos, avisados };
}

// leitura de teste: não grava nada, devolve um resumo
async function lerCarrinhos() {
  const lista = await listarCarrinhos(new Date(Date.now() - 7 * 86400000).toISOString());
  return {
    ok: true, total: lista.length,
    campos: lista[0] ? Object.keys(lista[0]).sort() : [],
    amostra: lista.slice(0, 5).map((c) => ({
      id: c.id, criado: c.created_at, atualizado: c.updated_at,
      tem_email: !!c.contact_email, tem_fone: !!(c.contact_phone || c.billing_phone || c.shipping_phone),
      total: c.total, itens: (c.products || []).map((p: any) => `${p.quantity}x ${p.name}`),
      tem_link: !!c.abandoned_checkout_url,
    })),
  };
}

async function simular(limite: number) {
  const lista = await listarPedidos(`payment_status=paid`, 1);
  const out: any[] = [];
  for (const o of lista.slice(0, limite)) {
    const { data, error } = await admin.rpc("nuvem_processar_pedido", { p_order: o, p_origem: "simulacao", p_simular: true });
    out.push(error ? { numero: o.number, erro: error.message } : data);
  }
  return { ok: true, pedidos: out };
}

async function ligar(nomeAdmin: string) {
  const cfg = await interno();
  const url = `${SB_URL}/functions/v1/nuvemshop?k=${cfg.webhook_key}`;
  const r = await ns(`/webhooks`);
  if (!r.ok && r.status !== 404) throw new Error(`Nuvemshop GET /webhooks [${r.status}] ${(await r.text()).slice(0, 200)}`);
  const existentes: any[] = r.ok ? await r.json() : [];
  const criados: string[] = [];
  for (const event of ["order/paid", "order/cancelled"]) {
    if (existentes.some((w) => w.event === event && w.url === url)) continue;
    const c = await ns(`/webhooks`, { method: "POST", body: JSON.stringify({ event, url }) });
    if (!c.ok) throw new Error(`Não consegui cadastrar o aviso ${event} na Nuvemshop [${c.status}] ${(await c.text()).slice(0, 200)}`);
    criados.push(event);
  }
  const agora = new Date().toISOString();
  const up = await admin.from("nuvem_interno").upsert([
    { chave: "ativo", valor: "true" },
    { chave: "ativado_em", valor: agora },
  ]);
  if (up.error) throw new Error(up.error.message);
  await admin.from("auditoria").insert({
    usuario_nome: nomeAdmin, acao: "INTEGRACAO_SITE", detalhe: "Integração ligada",
    extra: JSON.stringify({ webhooks_criados: criados }),
    data: agora.slice(0, 10), hora: new Date().toLocaleTimeString("pt-BR", { timeZone: "America/Araguaina" }), timestamp: agora,
  });
  return { ok: true, ativado_em: agora, webhooks_criados: criados };
}

// diagnóstico só de leitura (sem dados pessoais): formato do frete do pedido e do estoque por numeração
async function sondar(orderId: string, productId: string) {
  const PII = /name|phone|email|address|street|number|floor|locality|zipcode|document|identification|contact|customer|billing|recipient|first|last/i;
  const limpar = (o: any, n = 0): any => {
    if (n > 6 || o == null || typeof o !== "object") return o;
    if (Array.isArray(o)) return o.slice(0, 10).map((x) => limpar(x, n + 1));
    return Object.fromEntries(Object.entries(o).filter(([k]) => !PII.test(k) || /^(option|carrier|shipping|method)/i.test(k)).map(([k, v]) => [k, limpar(v, n + 1)]));
  };
  const out: Record<string, unknown> = {};
  const ler = async (nome: string, path: string, init?: RequestInit) => {
    const r = await ns(path, init); const t = await r.text();
    let j: any = t; try { j = JSON.parse(t); } catch { /* texto */ }
    out[nome] = { status: r.status, corpo: limpar(j) };
  };
  if (orderId) {
    await ler("fulfillment_orders", `/orders/${encodeURIComponent(orderId)}/fulfillment-orders`);
    const r = await ns(`/orders/${encodeURIComponent(orderId)}`); const o = await r.json();
    out.pedido_frete = Object.fromEntries(Object.entries(o).filter(([k]) => /ship|pickup|tracking|fulfill/i.test(k) && !/address/i.test(k)));
  }
  if (productId) await ler("variantes", `/products/${encodeURIComponent(productId)}/variants`);
  await ler("estoque_lote_vazio", `/products/stock-price`, { method: "PATCH", body: "[]" });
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
  if (!NS_TOKEN) return json({ erro: "NUVEMSHOP_TOKEN não configurado" }, 500);

  const body = await req.json().catch(() => ({}));
  const k = new URL(req.url).searchParams.get("k");
  let chaveOk = false;
  if (k) {
    const cfg = await interno();
    chaveOk = !!cfg.webhook_key && k === cfg.webhook_key;
    if (!chaveOk) return json({ erro: "não autorizado" }, 401);
  }

  // aviso da Nuvemshop: responde na hora e processa em segundo plano
  if (chaveOk && body?.event && body?.id) {
    if (String(body.store_id) !== STORE_ID) return json({ ok: true, ignorado: "outra loja" });
    // @ts-ignore EdgeRuntime existe no Supabase
    EdgeRuntime.waitUntil(tratarWebhook(String(body.event), String(body.id)));
    return json({ ok: true });
  }

  const nomeAdmin = chaveOk ? null : await adminDoPdv(req);
  if (!chaveOk && !nomeAdmin) return json({ erro: "Somente administradores." }, 401);

  try {
    switch (body?.acao) {
      case "sincronizar": return json(await sincronizar());
      case "simular": return json(await simular(Math.min(Math.max(Number(body.limite) || 15, 1), 50)));
      case "ligar":
        if (!nomeAdmin) return json({ erro: "Somente administradores." }, 401);
        return json(await ligar(nomeAdmin));
      case "carrinhos_ler": return json(await lerCarrinhos());
      case "carrinhos_sincronizar": return json(await sincronizarCarrinhos(true));
      case "sondar": return json(await sondar(String(body.order_id ?? ""), String(body.product_id ?? "")));
      case "testar": {
        const r = await ns(`/store`);
        return json({ ok: r.ok, status: r.status });
      }
      default: return json({ erro: "ação inválida" }, 400);
    }
  } catch (e) {
    console.error(body?.acao, (e as Error).message);
    return json({ erro: (e as Error).message }, 500);
  }
});
