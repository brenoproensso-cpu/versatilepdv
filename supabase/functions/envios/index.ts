// Módulo Envios (em construção) — por enquanto só diagnóstico, SOMENTE LEITURA.
// Não compra, não cancela e não grava nada. Dados pessoais são ocultados na resposta.
// Acesso: ?k=<chave interna> (a mesma da integração Nuvemshop, guardada em nuvem_interno).
import { createClient } from "npm:@supabase/supabase-js@2";

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SB_SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const admin = createClient(SB_URL, SB_SERVICE, { auth: { persistSession: false } });
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { "Content-Type": "application/json" } });
const UA = `PDV Versatile Envios (${Deno.env.get("FRETE_CONTATO") ?? "contato"})`;

const INTERNAS = /^(SUPABASE_|SB_|DENO_|DB_|PATH$|HOME$|HOSTNAME$|PWD$|LANG$|TZ$|EDGE_|VERIFY_JWT|JWT_|NODE_|OTEL_|AWS_|PORT$|SHLVL$|_$)/;
const PESSOAL = /name|nome|phone|fone|tel|whats|email|mail|document|cpf|cnpj|address|endere|street|rua|bairro|district|complement|number|numero|city|cidade|ie$|state_register|note|obs|cep|postal|zip|lat|lng|ip/i;
const SEMPRE_OCULTO = /recipient|logradouro|localidade|sender|customer|cliente|destinat|remetente|external|nome_|_name$|^name$/i;
const SEGURO = /status|state|track|rastre|event|evento|descri|date|data|_at$|created|updated|posted|delivered|paid|generated|carrier|company|transport|service|servico|protocol|id$|^id|tag|price|valor|delivery|prazo|occurr|ocorr|message|msg|situa|step|type|tipo|location|local|unit|unidade|label|etiqueta/i;

function limpar(v: unknown, chave = "", prof = 0): unknown {
  if (prof > 6) return "…";
  if (Array.isArray(v)) return v.slice(0, 3).map((x) => limpar(x, chave, prof + 1)).concat(v.length > 3 ? [`(+${v.length - 3})`] : []);
  if (v && typeof v === "object") {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) o[k] = SEMPRE_OCULTO.test(k) && x && typeof x === "object" ? "<oculto>" : limpar(x, k, prof + 1);
    return o;
  }
  if (typeof v === "string") {
    if (SEMPRE_OCULTO.test(chave)) return "<oculto>";
    if (PESSOAL.test(chave) && !SEGURO.test(chave)) return "<oculto>";
    return v.length > 140 ? v.slice(0, 140) + "…" : v;
  }
  if (typeof v === "number" && PESSOAL.test(chave) && !SEGURO.test(chave)) return "<oculto>";
  return v;
}

async function chamar(nome: string, url: string, headers: Record<string, string>, metodo = "GET", body?: unknown) {
  const t0 = Date.now();
  try {
    const r = await fetch(url, {
      method: metodo,
      headers: { Accept: "application/json", "Content-Type": "application/json", "User-Agent": UA, ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    const txt = await r.text();
    let dado: unknown = txt.slice(0, 300);
    try { dado = JSON.parse(txt); } catch { /* texto */ }
    return { nome, url: url.replace(/\?.*$/, (q) => q), status: r.status, ms: Date.now() - t0, dado };
  } catch (e) {
    return { nome, url, status: 0, ms: Date.now() - t0, dado: String((e as Error).message) };
  }
}

function lista(d: any): any[] {
  if (Array.isArray(d)) return d;
  for (const k of ["data", "orders", "items", "results", "shipments", "labels", "etiquetas"]) if (Array.isArray(d?.[k])) return d[k];
  if (Array.isArray(d?.data?.data)) return d.data.data;
  return [];
}

async function testeMelhorEnvio() {
  const tk = Deno.env.get("MELHORENVIO_TOKEN"); if (!tk) return { erro: "sem token" };
  const H = { Authorization: `Bearer ${tk}` };
  const B = "https://melhorenvio.com.br/api/v2/me";
  const out: any[] = [];
  const l1 = await chamar("listar etiquetas postadas", `${B}/orders?status=posted&page=1`, H); out.push(l1);
  const l2 = await chamar("listar etiquetas entregues", `${B}/orders?status=delivered&page=1`, H); out.push(l2);
  const ids = [...lista(l1.dado), ...lista(l2.dado)].map((x: any) => x?.id).filter(Boolean).slice(0, 3);
  if (ids.length) {
    out.push(await chamar("detalhe de 1 etiqueta", `${B}/orders/${ids[0]}`, H));
    out.push(await chamar("rastreio (tracking)", `${B}/shipment/tracking`, H, "POST", { orders: ids }));
  }
  return out.map((x) => ({ ...x, qtd_itens: lista(x.dado).length || undefined, dado: limpar(x.dado) }));
}

async function testeSuperFrete() {
  const tk = Deno.env.get("SUPERFRETE_TOKEN"); if (!tk) return { erro: "sem token" };
  const H = { Authorization: `Bearer ${tk}` };
  const B = "https://api.superfrete.com/api/v0";
  const out: any[] = [];
  const tentativas = [`${B}/me/orders?status=posted&per_page=20`, `${B}/me/orders?status=delivered&per_page=20`, `${B}/me/orders?per_page=20`];
  let achou: any = null;
  for (const u of tentativas) {
    const r = await chamar("listar etiquetas", u, H); out.push(r);
    if (r.status === 200 && lista(r.dado).length && !achou) achou = r;
  }
  const itens = achou ? lista(achou.dado) : [];
  const id = itens.map((x: any) => x?.id ?? x?.order_id).find(Boolean);
  if (id) out.push(await chamar("detalhe de 1 etiqueta", `${B}/order/info/${id}`, H));
  return out.map((x) => ({ ...x, qtd_itens: lista(x.dado).length || undefined, dado: limpar(x.dado) }));
}

async function testeEnvioEcom() {
  const tk = Deno.env.get("ENVIOECOM_TOKEN"); if (!tk) return { erro: "sem token" };
  const H = { "X-Partner-Token": tk };
  const B = "https://envioecom.com.br/api/v1/whitelabel";
  const out: any[] = [];
  const todos: any[] = [];
  for (let page = 1; page <= 3; page++) {
    const r = await chamar("listar envios", `${B}/shipments?page=${page}`, H);
    if (page === 1) out.push(r);
    const l = lista(r.dado); todos.push(...l);
    if (!(r.dado as any)?.has_next) break;
  }
  const resumo: Record<string, number> = {};
  for (const e of todos) {
    const k = `${e?.status ?? "?"} | ${e?.health?.tone ?? "?"} | atrasado=${e?.health?.is_late} | final=${e?.health?.is_final} | ${e?.delivery_mode ?? "?"}`;
    resumo[k] = (resumo[k] ?? 0) + 1;
  }
  const exemplo = todos.find((e) => e?.barcode && !String(e.barcode).startsWith("*") && e?.health?.is_pre_posting === false) ?? todos[0];
  if (exemplo?.id) {
    for (const u of [`${B}/shipments/${exemplo.id}`, `${B}/shipments/${exemplo.id}/tracking`, `${B}/shipments/${exemplo.id}/events`, `${B}/tracking/${exemplo.barcode}`]) {
      out.push(await chamar("detalhe/historico", u, H));
    }
  }
  return { total_envios: todos.length, resumo_status: resumo,
    chamadas: out.map((x) => ({ ...x, qtd_itens: lista(x.dado).length || undefined, dado: x.nome === "listar envios" ? "(resumido acima)" : limpar(x.dado) })) };
}

Deno.serve(async (req) => {
  const k = new URL(req.url).searchParams.get("k");
  const { data } = await admin.from("nuvem_interno").select("valor").eq("chave", "webhook_key").maybeSingle();
  if (!k || !data?.valor || k !== data.valor) return json({ erro: "não autorizado" }, 401);

  const body = await req.json().catch(() => ({}));
  if (body?.acao === "segredos") {
    const nomes = Object.entries(Deno.env.toObject())
      .filter(([n]) => !INTERNAS.test(n))
      .map(([n, v]) => ({ nome: n, tamanho: (v ?? "").length }))
      .sort((a, b) => a.nome.localeCompare(b.nome));
    return json({ ok: true, segredos: nomes });
  }
  if (body?.acao === "teste") {
    const p = String(body.plataforma ?? "");
    const r = p === "melhorenvio" ? await testeMelhorEnvio() : p === "superfrete" ? await testeSuperFrete() : p === "envioecom" ? await testeEnvioEcom() : { erro: "plataforma?" };
    return json({ ok: true, plataforma: p, resultado: r });
  }
  return json({ erro: "ação inválida" }, 400);
});
