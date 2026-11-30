import { NextResponse, type NextRequest } from "next/server";
import { podeEscrever, type Papel } from "@/lib/papeis";
import { createClient } from "@/lib/supabase/server";
import { normalizar } from "@/lib/texto";
import { escolherSites, extrairCnpjs, extrairEmails, extrairTelefones, similaridade } from "@/lib/enriquecimento";
import { buscarNaInternet, ErroProvedor, provedoresAtivos } from "@/lib/provedores-busca";

/**
 * Completa dados de um cliente:
 *  1) se já tem CNPJ: cadastro da Receita (BrasilAPI) → razão social, e-mail e telefone (grátis, sem chave);
 *  2) pesquisa na internet por site, e-mails, telefones e CNPJ, em vários serviços em fila (Firecrawl, Tavily, Serper,
 *     Exa, Brave): quando os créditos de um acabam, passa sozinho para o próximo que tiver chave na Vercel.
 * O CNPJ só é devolvido se a Receita Federal confirmar um cadastro parecido (nome + UF/cidade).
 * Tudo volta como SUGESTÃO; quem grava é a tela de enriquecimento. Falhas voltam em `aviso`/`codigo`.
 */
type Corpo = { nome?: string; razao_social?: string; cidade?: string; uf?: string; documento?: string; pular_web?: boolean };
type Receita = { numero: string; razao_social: string | null; nome_fantasia: string | null; municipio: string | null; uf: string | null; situacao: string | null; telefone: string | null; email: string | null };
type Cnpj = Receita & { confianca: number };

async function consultarReceita(numero: string): Promise<Receita | null> {
  for (let tentativa = 0; tentativa < 2; tentativa++) {
    try {
      const r = await fetch(`https://brasilapi.com.br/api/cnpj/v1/${numero}`, { signal: AbortSignal.timeout(15000) });
      if (r.status === 429 || r.status >= 500) { await new Promise((res) => setTimeout(res, 1200)); continue; }
      if (!r.ok) return null;
      const d = (await r.json()) as Record<string, string | null>;
      return {
        numero, razao_social: d.razao_social ?? null, nome_fantasia: d.nome_fantasia || null, municipio: d.municipio ?? null, uf: d.uf ?? null,
        situacao: d.descricao_situacao_cadastral ?? null, telefone: d.ddd_telefone_1 || null, email: d.email || null,
      };
    } catch { /* tenta de novo */ }
  }
  return null;
}

/** Texto de uma página: busca direta (grátis); se não der, leitor Jina (grátis); por último o Firecrawl, se houver chave. */
async function lerPagina(url: string): Promise<string> {
  const limpar = (html: string) => {
    const mailto = [...html.matchAll(/mailto:([^"'?\s>]+)/gi)].map((m) => m[1]).join(" ");
    const tel = [...html.matchAll(/tel:([^"'\s>]+)/gi)].map((m) => m[1]).join(" ");
    const texto = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ");
    return `${texto} ${mailto} ${tel}`;
  };
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(12000), redirect: "follow", headers: { "User-Agent": "Mozilla/5.0 (compatible; BuntechBot/1.0)", "Accept-Language": "pt-BR" } });
    if (r.ok) { const t = limpar((await r.text()).slice(0, 600000)); if (t.trim().length > 200) return t; }
  } catch { /* próximo método */ }
  try {
    const r = await fetch(`https://r.jina.ai/${url}`, { signal: AbortSignal.timeout(20000) });
    if (r.ok) { const t = await r.text(); if (t.trim().length > 200) return t; }
  } catch { /* próximo método */ }
  const chave = process.env.FIRECRAWL_API_KEY;
  if (chave) {
    try {
      const rs = await fetch("https://api.firecrawl.dev/v2/scrape", {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${chave}` }, signal: AbortSignal.timeout(25000),
        body: JSON.stringify({ url, formats: ["markdown"], onlyMainContent: false }),
      });
      if (rs.ok) return ((await rs.json()) as { data?: { markdown?: string } }).data?.markdown ?? "";
    } catch { /* página opcional */ }
  }
  return "";
}

export async function POST(req: NextRequest) {
  const supabase = await createClient();
  const { data: auth } = await supabase.auth.getUser();
  if (!auth.user) return NextResponse.json({ erro: "nao_autenticado" }, { status: 401 });
  const { data: perfil } = await supabase.from("perfis").select("papel").eq("id", auth.user.id).single();
  if (!perfil || !podeEscrever(perfil.papel as Papel)) return NextResponse.json({ erro: "sem_permissao" }, { status: 403 });

  const corpo = (await req.json().catch(() => ({}))) as Corpo;
  const nome = (corpo.nome ?? "").trim();
  const razao = (corpo.razao_social ?? "").trim();
  if (!nome && !razao) return NextResponse.json({ erro: "informe_nome" }, { status: 400 });

  const documento = (corpo.documento ?? "").replace(/\D/g, "");
  let receita: Receita | null = null;
  if (documento.length === 14) receita = await consultarReceita(documento);

  const resposta = {
    sites: [] as { url: string; titulo: string; pontos: number }[], emails: [] as string[], telefones: [] as string[],
    cnpj: null as Cnpj | null, receita, aviso: null as string | null, provedor: null as string | null,
  };

  if (corpo.pular_web) return NextResponse.json(resposta);
  if (!provedoresAtivos().length) return NextResponse.json({ ...resposta, aviso: "Nenhuma chave de pesquisa configurada: só o cadastro da Receita foi consultado.", codigo: 501 });

  try {
    const base = [nome || razao, corpo.cidade, corpo.uf].filter(Boolean).join(" ");
    const busca = await buscarNaInternet(`${base} sementes`);
    resposta.provedor = busca.provedor;
    const sites = escolherSites(busca.resultados, [nome, razao]);
    resposta.sites = sites;

    const emails = new Set<string>();
    const telefones = new Set<string>();
    if (sites[0]) {
      for (const caminho of ["", "/contato"]) {
        const texto = await lerPagina(sites[0].url + caminho);
        extrairEmails(texto).forEach((e) => emails.add(e));
        extrairTelefones(texto).forEach((t) => telefones.add(t));
        if (emails.size && telefones.size) break;
      }
    }
    resposta.emails = [...emails].slice(0, 6);
    resposta.telefones = [...telefones].slice(0, 6);

    // CNPJ: procura em páginas de cadastro e confirma na Receita (só se o cliente ainda não tem)
    if (!documento) {
      const achados = (await buscarNaInternet(`${razao || nome} ${corpo.cidade ?? ""} ${corpo.uf ?? ""} CNPJ`)).resultados;
      const candidatos = [...new Set(achados.flatMap((a) => extrairCnpjs(`${a.title ?? ""} ${a.description ?? ""} ${a.url}`)))].slice(0, 4);
      let cnpj: Cnpj | null = null;
      for (const numero of candidatos) {
        const rc = await consultarReceita(numero);
        if (!rc) continue;
        const nomeSim = Math.max(similaridade(nome, rc.razao_social ?? ""), similaridade(nome, rc.nome_fantasia ?? ""), razao ? similaridade(razao, rc.razao_social ?? "") : 0);
        const confianca = nomeSim + (corpo.uf && rc.uf === corpo.uf ? 0.25 : 0) + (corpo.cidade && rc.municipio && normalizar(rc.municipio) === normalizar(corpo.cidade) ? 0.25 : 0);
        if (nomeSim > 0 && (!cnpj || confianca > cnpj.confianca)) cnpj = { ...rc, confianca };
      }
      resposta.cnpj = cnpj;
    }
    return NextResponse.json(resposta);
  } catch (e) {
    // devolve o que já deu certo (ex.: cadastro da Receita) e o motivo da falha da pesquisa
    if (e instanceof ErroProvedor) {
      const codigo = e.tipo === "limite" ? 429 : e.tipo === "falha" ? 502 : e.status === 501 ? 501 : e.status === 401 ? 401 : 402;
      return NextResponse.json({ ...resposta, aviso: e.message, codigo, espera: e.espera });
    }
    return NextResponse.json({ ...resposta, aviso: e instanceof Error ? e.message : "A pesquisa na internet falhou." });
  }
}
