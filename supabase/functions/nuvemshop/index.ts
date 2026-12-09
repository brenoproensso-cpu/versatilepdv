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

// Como a cliente vai receber, pela opção de frete escolhida no site:
// retirada na loja (pickup) | ENTREGA MOTOBOY (frete personalizado) | transportadora (Nuvem Envio, J&T, Jadlog...)
async function entregaDoPedido(orderId: string): Promise<string | undefined> {
  try {
    const r = await ns(`/orders/${encodeURIComponent(orderId)}/fulfillment-orders`);
    if (!r.ok) return undefined;
    const fos = await r.json();
    const sh = Array.isArray(fos) ? fos[0]?.shipping : null;
    if (!sh) return undefined;
    if (sh.type === "pickup") return "retirada";
    if (sh?.carrier?.code === "custom") return "entrega_palmas";
    return "envio";
  } catch { return undefined; }
}

async function processar(order: any, origem: string) {
  if (order?.id && !order.pdv_entrega) {
    const ent = await entregaDoPedido(String(order.id));
    if (ent) order = { ...order, pdv_entrega: ent };
  }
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
  let estoque: any = null;
  try { estoque = await estoqueSincronizar(false); } catch (e) { estoque = { erro: (e as Error).message }; }
  return { ok: true, verificados: pagos.length, resultados, carrinhos, estoque: estoque?.processados ?? estoque };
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

// ---------- estoque PDV -> site ----------
// O PDV manda: envia o número ABSOLUTO de cada numeração. Nunca mexe em preço, nome, descrição ou foto.
// Numeração com pedido do site ainda NÃO pago fica como está (a Nuvemshop já separou o par; só o pagamento mexe).
function tamChave(v: unknown): string {
  const t = String(v ?? "").trim().replace(",", ".");
  const n = Number(t);
  return isNaN(n) || t === "" ? t.toLowerCase() : String(n);
}
async function reservadosNaoPagos(): Promise<Set<string>> {
  const s = new Set<string>();
  for (const ps of ["pending", "authorized"]) {
    const lista = await listarPedidos(`status=open&payment_status=${ps}`, 3);
    for (const o of lista) for (const p of (o.products ?? [])) if (p?.variant_id) s.add(String(p.variant_id));
  }
  return s;
}
async function variantesDoSite(nuvemId: string): Promise<any[] | null> {
  const r = await ns(`/products/${encodeURIComponent(nuvemId)}/variants?per_page=200`);
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`Nuvemshop GET variantes ${nuvemId} [${r.status}] ${(await r.text()).slice(0, 160)}`);
  return await r.json();
}
type Mudanca = { variant_id: string; tam: string; de: number; para: number; location_id: string | null };
function planejar(grade: any[], variantes: any[], reservados: Set<string>) {
  const pdv = new Map<string, number>();
  for (const g of (Array.isArray(grade) ? grade : [])) pdv.set(tamChave(g?.n), Math.max(0, Number(g?.q) || 0));
  const mudar: Mudanca[] = [], pulados: { tam: string; motivo: string }[] = [];
  const doSite = new Set<string>();
  for (const v of variantes) {
    const vals = Array.isArray(v?.values) ? v.values : [];
    const tam = String(vals[0]?.pt ?? vals[0]?.es ?? Object.values(vals[0] ?? {})[0] ?? "");
    const k = tamChave(tam); doSite.add(k);
    if (v?.stock_management === false || v?.stock === null || v?.stock === undefined) { pulados.push({ tam, motivo: "estoque ilimitado no site" }); continue; }
    if (reservados.has(String(v.id))) { pulados.push({ tam, motivo: "pedido do site ainda não pago" }); continue; }
    const para = pdv.get(k) ?? 0;
    const de = Number(v.stock) || 0;
    if (de !== para) mudar.push({ variant_id: String(v.id), tam, de, para, location_id: v?.inventory_levels?.[0]?.location_id ?? null });
  }
  const sem_variante = [...pdv.entries()].filter(([k, q]) => q > 0 && !doSite.has(k)).map(([k, q]) => `${k} (${q})`);
  return { mudar, pulados, sem_variante };
}
async function enviarEstoque(nuvemId: string, mudar: Mudanca[]) {
  // 1ª forma: atualização em lote (até 50 numerações)
  const lote = [{ id: Number(nuvemId), variants: mudar.map((m) => ({ id: Number(m.variant_id),
    inventory_levels: [{ ...(m.location_id ? { location_id: m.location_id } : {}), stock: m.para }] })) }];
  const r = await ns(`/products/stock-price`, { method: "PATCH", body: JSON.stringify(lote) });
  if (r.ok) return "lote";
  const msgLote = `${r.status} ${(await r.text()).slice(0, 160)}`;
  if (r.status === 401 || r.status === 403) throw new Error(`Sem permissão para gravar estoque no site (${msgLote})`);
  // 2ª forma: uma numeração por vez
  for (const m of mudar) {
    const u = await ns(`/products/${encodeURIComponent(nuvemId)}/variants/${encodeURIComponent(m.variant_id)}`, { method: "PUT", body: JSON.stringify({ stock: m.para }) });
    if (!u.ok) throw new Error(`lote: ${msgLote} | variante ${m.tam}: ${u.status} ${(await u.text()).slice(0, 160)}`);
  }
  return "variante";
}
// simular=true: só calcula e devolve as diferenças (não grava nada em lugar nenhum)
async function estoqueSincronizar(simular: boolean, opts: { offset?: number; limite?: number; produtoId?: string } = {}) {
  const cfg = await interno();
  // produtoId: envio manual de UM produto (teste/botão "enviar agora"), vale mesmo com a sincronização desligada
  if (!simular && !opts.produtoId && cfg.estoque_sync_ativo !== "true") return { ok: true, ignorado: "sincronização de estoque desligada" };
  const limite = Math.min(Math.max(opts.limite ?? 20, 1), 40);
  let ids: string[];
  if (opts.produtoId) {
    ids = [opts.produtoId];
  } else if (simular) {
    const { data } = await admin.from("catalogo_nuvem").select("produto_id").not("produto_id", "is", null).order("nome_nuvem")
      .range(opts.offset ?? 0, (opts.offset ?? 0) + limite - 1);
    ids = (data ?? []).map((x) => x.produto_id as string);
  } else {
    const { data } = await admin.from("nuvem_estoque_fila").select("produto_id,status,tentativas")
      .or("status.eq.pendente,and(status.eq.erro,tentativas.lt.5)").order("pedido_em").limit(limite);
    ids = (data ?? []).map((x) => x.produto_id as string);
  }
  if (!ids.length) return { ok: true, processados: 0, resultados: [] };
  const [{ data: links }, { data: prods }, { data: exc }] = await Promise.all([
    admin.from("catalogo_nuvem").select("nuvem_id,nome_nuvem,produto_id,cor_site").in("produto_id", ids),
    admin.from("produtos").select("id,nome,grade").in("id", ids),
    admin.from("nuvem_estoque_excecoes").select("nuvem_id"),
  ]);
  const excecoes = new Set((exc ?? []).map((x) => String(x.nuvem_id)));
  const reservados = await reservadosNaoPagos();
  const resultados: any[] = [];
  const agora = new Date().toISOString();
  let primeiro = true;
  for (const pid of ids) {
    // pausa curta entre produtos: o site recusa (429) muitas consultas seguidas
    if (!primeiro) await new Promise((ok) => setTimeout(ok, 350));
    primeiro = false;
    const prod = (prods ?? []).find((p) => p.id === pid);
    const link = (links ?? []).find((l) => l.produto_id === pid);
    const base = { produto_id: pid, nome: prod?.nome ?? "?", nome_site: link?.nome_nuvem ?? null };
    const fila = async (st: string, extra: Record<string, unknown> = {}) => {
      if (simular) return;
      await admin.from("nuvem_estoque_fila").update({ status: st, ...extra }).eq("produto_id", pid);
    };
    try {
      if (!link || !prod) { resultados.push({ ...base, status: "sem_vinculo" }); await fila("sem_vinculo"); continue; }
      if (excecoes.has(String(link.nuvem_id))) { resultados.push({ ...base, status: "ignorado", motivo: "exceção" }); await fila("ignorado", { detalhe: { motivo: "exceção" } }); continue; }
      let variantes = await variantesDoSite(String(link.nuvem_id));
      if (!variantes) { resultados.push({ ...base, status: "erro", erro: "produto não existe mais no site" }); await fila("erro", { erro: "produto não existe mais no site", tentativas: 5 }); continue; }
      // produto do site com mais de uma opção (ex.: tamanho E cor): o PDV não sabe qual cor é qual,
      // então nunca altera sozinho — fica "precisa de atenção" até o administrador decidir
      const opcoes = Math.max(0, ...variantes.map((v: any) => Array.isArray(v?.values) ? v.values.length : 0));
      const valTxt = (x: any) => String(x?.pt ?? x?.es ?? Object.values(x ?? {})[0] ?? "").trim().toLowerCase();
      // cor definida para esta ligação: sincroniza só as numerações dessa cor; as outras cores não são tocadas
      if (opcoes === 2 && link.cor_site) {
        const cor = String(link.cor_site).trim().toLowerCase();
        const daCor = variantes.filter((v: any) => Array.isArray(v?.values) && v.values.slice(1).some((x: any) => valTxt(x) === cor));
        if (!daCor.length) {
          resultados.push({ ...base, status: "atencao", motivo: `cor "${link.cor_site}" não encontrada no produto do site` });
          await fila("ignorado", { erro: null, detalhe: { motivo: `cor "${link.cor_site}" não encontrada no produto do site` } });
          continue;
        }
        variantes = daCor;
      } else if (opcoes > 1) {
        resultados.push({ ...base, status: "atencao", motivo: "produto do site tem tamanho e cor (ou outra opção): não sincroniza sozinho" });
        await fila("ignorado", { erro: null, detalhe: { motivo: "produto do site tem mais de uma opção (ex.: tamanho e cor): não sincroniza sozinho" } });
        continue;
      }
      const plano = planejar(prod.grade, variantes, reservados);
      if (!plano.mudar.length) {
        resultados.push({ ...base, status: "igual", ...plano });
        await fila("igual", { enviado_em: agora, erro: null, detalhe: { pulados: plano.pulados, sem_variante: plano.sem_variante } });
        continue;
      }
      if (simular) { resultados.push({ ...base, status: "mudaria", ...plano }); continue; }
      // guarda o "antes" de cada numeração alterada (backup) e envia
      await admin.from("nuvem_estoque_backup").insert(plano.mudar.map((m) => ({ nuvem_id: String(link.nuvem_id), variant_id: m.variant_id, tamanho: m.tam, estoque: m.de, dados: { para: m.para } })));
      const forma = await enviarEstoque(String(link.nuvem_id), plano.mudar);
      resultados.push({ ...base, status: "enviado", forma, ...plano });
      await fila("enviado", { enviado_em: agora, erro: null, detalhe: { mudou: plano.mudar.map((m) => ({ tam: m.tam, de: m.de, para: m.para })), pulados: plano.pulados, sem_variante: plano.sem_variante } });
      const txt = plano.mudar.map((m) => `nº${m.tam}: ${m.de}→${m.para}`).join(", ");
      await admin.from("auditoria").insert({
        usuario_nome: "Sincronização automática", acao: "ESTOQUE_SITE", detalhe: `${prod.nome} → site: ${txt}`.slice(0, 500),
        extra: JSON.stringify({ nuvem_id: link.nuvem_id, mudou: plano.mudar }), data: agora.slice(0, 10),
        hora: new Date().toLocaleTimeString("pt-BR", { timeZone: "America/Araguaina" }), timestamp: agora,
      });
    } catch (e) {
      const msg = (e as Error).message.slice(0, 300);
      resultados.push({ ...base, status: "erro", erro: msg });
      if (!simular) {
        const { data: f } = await admin.from("nuvem_estoque_fila").select("tentativas").eq("produto_id", pid).maybeSingle();
        await fila("erro", { erro: msg, tentativas: (f?.tentativas ?? 0) + 1 });
      }
    }
  }
  return { ok: true, processados: ids.length, resultados };
}

// atualiza a lista de produtos do site (nome e endereço); só desfaz a ligação de produto que saiu do site
async function catalogoAtualizar() {
  const todos: any[] = [];
  let completo = false;
  for (let page = 1; page <= 10; page++) {
    const r = await ns(`/products?per_page=200&page=${page}&fields=id,name,handle`);
    if (r.status === 404) { completo = true; break; }
    if (!r.ok) throw new Error(`Nuvemshop GET /products [${r.status}] ${(await r.text()).slice(0, 160)}`);
    const lote = await r.json();
    if (!Array.isArray(lote) || !lote.length) { completo = true; break; }
    todos.push(...lote);
    if (lote.length < 200) { completo = true; break; }
  }
  const { data: ja } = await admin.from("catalogo_nuvem").select("nuvem_id,nome_nuvem,slug,produto_id");
  const mapa = new Map((ja ?? []).map((x) => [String(x.nuvem_id), x]));
  const linhas = todos.map((p) => ({ nuvem_id: String(p.id), nome_nuvem: p?.name?.pt ?? Object.values(p?.name ?? {})[0] ?? "", slug: p?.handle?.pt ?? Object.values(p?.handle ?? {})[0] ?? null }))
    .filter((l) => { const a = mapa.get(l.nuvem_id); return !a || a.nome_nuvem !== l.nome_nuvem || a.slug !== l.slug; });
  if (linhas.length) {
    const { error } = await admin.from("catalogo_nuvem").upsert(linhas.map((l) => ({ ...l, atualizado: new Date().toISOString() })), { onConflict: "nuvem_id" });
    if (error) throw new Error(error.message);
  }
  // produtos que saíram do site: tira da lista (a ligação fica anotada na auditoria) e o produto do PDV volta para "sem ligação"
  let removidos: any[] = [];
  if (completo && todos.length > 0) {
    const noSite = new Set(todos.map((p) => String(p.id)));
    removidos = (ja ?? []).filter((x) => !noSite.has(String(x.nuvem_id)));
    if (removidos.length) {
      const agora = new Date().toISOString();
      await admin.from("auditoria").insert({
        usuario_nome: "Atualização da lista do site", acao: "VINCULO_SITE",
        detalhe: `Saíram do site (${removidos.length}): ${removidos.map((x) => x.nome_nuvem).join(", ")}`.slice(0, 500),
        extra: JSON.stringify(removidos), data: agora.slice(0, 10),
        hora: new Date().toLocaleTimeString("pt-BR", { timeZone: "America/Araguaina" }), timestamp: agora,
      });
      const { error } = await admin.from("catalogo_nuvem").delete().in("nuvem_id", removidos.map((x) => String(x.nuvem_id)));
      if (error) throw new Error(error.message);
    }
  }
  return { ok: true, no_site: todos.length, novos_ou_alterados: linhas.length, removidos: removidos.map((x) => x.nome_nuvem) };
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
      case "estoque_simular": return json(await estoqueSincronizar(true, { offset: Number(body.offset) || 0, limite: Number(body.limite) || 20 }));
      case "estoque_sincronizar": return json(await estoqueSincronizar(false, { limite: Number(body.limite) || 20, produtoId: body.produto_id ? String(body.produto_id) : undefined }));
      case "catalogo_atualizar": return json(await catalogoAtualizar());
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
