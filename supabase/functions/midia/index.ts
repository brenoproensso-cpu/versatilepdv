// Expedição — autoriza o envio de fotos e vídeos para o Google Drive da loja.
// Os arquivos NÃO passam por aqui: vão do celular para o programa do Google (Apps Script) que grava no Drive.
// Aqui só: 1) gera uma autorização de 15 min para quem está logado no PDV;
//          2) o programa do Google confere a autorização (sem senha guardada lá);
//          3) registra no banco qual arquivo é de qual venda.
import { createClient } from "npm:@supabase/supabase-js@2";

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SB_SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const SB_ANON = Deno.env.get("SUPABASE_ANON_KEY")!;
const admin = createClient(SB_URL, SB_SERVICE, { auth: { persistSession: false } });
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });
const MESES = ["01 - Janeiro", "02 - Fevereiro", "03 - Março", "04 - Abril", "05 - Maio", "06 - Junho", "07 - Julho", "08 - Agosto", "09 - Setembro", "10 - Outubro", "11 - Novembro", "12 - Dezembro"];
const limpaNome = (t: string) => String(t || "").replace(/[\\/:*?"<>|#%]/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);

async function usuarioDoPdv(req: Request): Promise<string | null> {
  const auth = req.headers.get("Authorization") ?? "";
  if (!auth.startsWith("Bearer ")) return null;
  const u = createClient(SB_URL, SB_ANON, { global: { headers: { Authorization: auth } }, auth: { persistSession: false } });
  const { data: ok } = await u.rpc("fn_pode_expedicao");
  if (ok !== true) return null;
  const { data: nome } = await u.rpc("fn_meu_nome");
  return (nome as string) || "PDV";
}

async function pastaDaVenda(vendaId: string) {
  const { data: v } = await admin.from("vendas").select("id,data,cliente_nome,itens,entrega").eq("id", vendaId).maybeSingle();
  if (!v) return null;
  const { data: env } = await admin.from("envios").select("codigo_rastreio").eq("venda_id", vendaId).not("codigo_rastreio", "is", null).limit(1);
  const d = new Date(new Date(v.data).getTime() - 3 * 3600e3); // horário de Palmas
  const dd = String(d.getUTCDate()).padStart(2, "0"), mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const cod = env?.[0]?.codigo_rastreio;
  const nome = [`${dd}-${mm}`, v.id, limpaNome(v.cliente_nome || "Sem cliente"), cod].filter(Boolean).join(" · ");
  const itens = (Array.isArray(v.itens) ? v.itens : []).map((i: any) => `${i.qtd > 1 ? i.qtd + "x " : ""}${i.nome}${i.tam ? " nº" + i.tam : ""}`).join(" + ");
  return {
    caminho: ["Versatile PDV – Envios", String(d.getUTCFullYear()), MESES[d.getUTCMonth()], nome],
    info: `Venda ${v.id} · ${v.cliente_nome || "Sem cliente"}\n${itens}\n${v.entrega === "entrega_palmas" ? "Entrega em Palmas" : "Envio por transportadora"}${cod ? "\nRastreio: " + cod : ""}`,
  };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ erro: "método" }, 405);
  const body = await req.json().catch(() => ({}));
  try {
    // ---- chamado pelo programa do Google: confere a autorização ----
    if (body?.acao === "validar") {
      const t = String(body.ticket ?? "");
      if (!/^[a-f0-9]{48}$/.test(t)) return json({ ok: false, erro: "autorização inválida" }, 401);
      const { data: tk } = await admin.from("midia_tickets").select("*").eq("ticket", t).maybeSingle();
      if (!tk || new Date(tk.expira_em) < new Date()) return json({ ok: false, erro: "autorização vencida" }, 401);
      const p = await pastaDaVenda(tk.venda_id);
      if (!p) return json({ ok: false, erro: "venda não encontrada" }, 404);
      return json({ ok: true, venda_id: tk.venda_id, caminho: p.caminho, info: p.info + `\nRegistrado por ${tk.usuario_nome ?? "PDV"}` });
    }

    // ---- daqui para baixo: só quem está logado no PDV ----
    const quem = await usuarioDoPdv(req);
    if (!quem) return json({ erro: "Sem permissão para a Expedição (ou faça login no PDV)." }, 401);

    if (body?.acao === "ticket") {
      const vendaId = String(body.venda_id ?? "");
      const p = await pastaDaVenda(vendaId);
      if (!p) return json({ erro: "Venda não encontrada." }, 404);
      const { data: cfg } = await admin.from("envio_config").select("valor").eq("chave", "drive_script_url").maybeSingle();
      if (!cfg?.valor) return json({ erro: "O Google Drive ainda não foi conectado. Peça ao administrador (Envios → Mensagens → Google Drive)." }, 400);
      await admin.from("midia_tickets").delete().lt("expira_em", new Date().toISOString());
      const bytes = crypto.getRandomValues(new Uint8Array(24));
      const ticket = Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
      const { error } = await admin.from("midia_tickets").insert({ ticket, venda_id: vendaId, pasta: p.caminho.join("/"), usuario_nome: quem, expira_em: new Date(Date.now() + 15 * 60e3).toISOString() });
      if (error) throw new Error(error.message);
      return json({ ok: true, ticket, script_url: cfg.valor, pasta: p.caminho.join(" / ") });
    }

    if (body?.acao === "registrar") {
      const { data: tk } = await admin.from("midia_tickets").select("venda_id").eq("ticket", String(body.ticket ?? "")).maybeSingle();
      if (!tk) return json({ erro: "Autorização vencida. Tente de novo." }, 401);
      const fid = String(body.drive_file_id ?? "");
      if (!/^[A-Za-z0-9_-]{10,}$/.test(fid)) return json({ erro: "arquivo inválido" }, 400);
      const mime = String(body.mime ?? "").slice(0, 80);
      const { error } = await admin.from("expedicao_midias").upsert({
        venda_id: tk.venda_id, drive_file_id: fid, drive_pasta_id: body.pasta_id ? String(body.pasta_id).slice(0, 80) : null,
        nome: String(body.nome ?? "").slice(0, 120), mime, tamanho: Number(body.tamanho) || null,
        tipo: mime.startsWith("video") ? "video" : "foto", criado_por: quem,
      }, { onConflict: "drive_file_id" });
      if (error) throw new Error(error.message);
      if (body.pasta_id) {
        const { data: v } = await admin.from("vendas").select("entrega").eq("id", tk.venda_id).maybeSingle();
        await admin.from("expedicoes").upsert({
          venda_id: tk.venda_id, tipo: v?.entrega === "entrega_palmas" ? "entrega_palmas" : "envio",
          drive_pasta_id: String(body.pasta_id).slice(0, 80), drive_pasta_link: `https://drive.google.com/drive/folders/${String(body.pasta_id).slice(0, 80)}`,
          criado_por: quem,
        }, { onConflict: "venda_id", ignoreDuplicates: false });
      }
      return json({ ok: true });
    }
    return json({ erro: "ação inválida" }, 400);
  } catch (e) {
    console.error(body?.acao, (e as Error).message);
    return json({ erro: (e as Error).message }, 500);
  }
});
