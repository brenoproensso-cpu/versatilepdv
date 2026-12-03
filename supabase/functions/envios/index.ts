// Módulo Envios (em construção) — por enquanto só diagnóstico, somente leitura.
// Acesso: ?k=<chave interna> (a mesma da integração Nuvemshop, guardada em nuvem_interno).
import { createClient } from "npm:@supabase/supabase-js@2";

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SB_SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const admin = createClient(SB_URL, SB_SERVICE, { auth: { persistSession: false } });
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { "Content-Type": "application/json" } });

// variáveis do próprio Supabase/runtime que não interessam aqui
const INTERNAS = /^(SUPABASE_|SB_|DENO_|DB_|PATH$|HOME$|HOSTNAME$|PWD$|LANG$|TZ$|EDGE_|VERIFY_JWT|JWT_|NODE_|OTEL_|AWS_|PORT$|SHLVL$|_$)/;

Deno.serve(async (req) => {
  const k = new URL(req.url).searchParams.get("k");
  const { data } = await admin.from("nuvem_interno").select("valor").eq("chave", "webhook_key").maybeSingle();
  if (!k || !data?.valor || k !== data.valor) return json({ erro: "não autorizado" }, 401);

  const body = await req.json().catch(() => ({}));
  if (body?.acao === "segredos") {
    // só NOMES e tamanho — nunca o conteúdo
    const nomes = Object.entries(Deno.env.toObject())
      .filter(([n]) => !INTERNAS.test(n))
      .map(([n, v]) => ({ nome: n, tamanho: (v ?? "").length }))
      .sort((a, b) => a.nome.localeCompare(b.nome));
    return json({ ok: true, segredos: nomes });
  }
  return json({ erro: "ação inválida" }, 400);
});
