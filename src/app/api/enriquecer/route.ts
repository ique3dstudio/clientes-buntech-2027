import { NextResponse, type NextRequest } from "next/server";
import { podeEscrever, type Papel } from "@/lib/papeis";
import { createClient } from "@/lib/supabase/server";
import { normalizar } from "@/lib/texto";
import { escolherSites, extrairCnpjs, extrairEmails, extrairTelefones, similaridade, type ResultadoBusca } from "@/lib/enriquecimento";

/**
 * Completa dados de um cliente:
 *  1) se já tem CNPJ: cadastro da Receita (BrasilAPI) → razão social, e-mail e telefone (não precisa de chave);
 *  2) pesquisa na internet (Firecrawl) por site, e-mails, telefones e CNPJ — se houver FIRECRAWL_API_KEY.
 * O CNPJ só é devolvido se a Receita Federal confirmar um cadastro parecido (nome + UF/cidade).
 * Tudo volta como SUGESTÃO; quem grava é a tela de enriquecimento. Falhas da pesquisa na internet voltam em `aviso`
 * (antes eram engolidas e o lote parecia rodar sem achar nada).
 */
type Corpo = { nome?: string; razao_social?: string; cidade?: string; uf?: string; documento?: string; pular_web?: boolean };
type Receita = { numero: string; razao_social: string | null; nome_fantasia: string | null; municipio: string | null; uf: string | null; situacao: string | null; telefone: string | null; email: string | null };
type Cnpj = Receita & { confianca: number };

class ErroFirecrawl extends Error {
  constructor(mensagem: string, public status: number, public espera: number) { super(mensagem); }
}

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

  const resposta = { sites: [] as { url: string; titulo: string; pontos: number }[], emails: [] as string[], telefones: [] as string[], cnpj: null as Cnpj | null, receita, aviso: null as string | null };

  const chave = process.env.FIRECRAWL_API_KEY;
  if (corpo.pular_web) return NextResponse.json(resposta);
  if (!chave) return NextResponse.json({ ...resposta, aviso: "Chave FIRECRAWL_API_KEY ausente: só o cadastro da Receita foi consultado." });

  const cab = { "Content-Type": "application/json", Authorization: `Bearer ${chave}` };
  const buscar = async (query: string): Promise<ResultadoBusca[]> => {
    const rb = await fetch("https://api.firecrawl.dev/v2/search", {
      method: "POST", headers: cab, body: JSON.stringify({ query, limit: 8, country: "BR" }), signal: AbortSignal.timeout(25000),
    });
    if (!rb.ok) {
      const detalhe = (await rb.text().catch(() => "")).slice(0, 200);
      console.error("[enriquecer] Firecrawl search", rb.status, detalhe);
      const espera = Number(rb.headers.get("retry-after")) || Math.max(0, Number(rb.headers.get("x-ratelimit-reset")) - Math.floor(Date.now() / 1000)) || 0;
      throw new ErroFirecrawl(`Firecrawl respondeu ${rb.status}${rb.status === 402 ? " (sem créditos)" : rb.status === 401 ? " (chave inválida)" : rb.status === 429 ? " (limite de uso)" : ""}`, rb.status, espera);
    }
    const jb = (await rb.json()) as { data?: { web?: ResultadoBusca[] } | ResultadoBusca[] };
    return Array.isArray(jb.data) ? jb.data : (jb.data?.web ?? []);
  };

  try {
    const base = [nome || razao, corpo.cidade, corpo.uf].filter(Boolean).join(" ");
    const lista = await buscar(`${base} sementes`);
    const sites = escolherSites(lista, [nome, razao]);
    resposta.sites = sites;

    const emails = new Set<string>();
    const telefones = new Set<string>();
    if (sites[0]) {
      for (const caminho of ["", "/contato"]) {
        try {
          const rs = await fetch("https://api.firecrawl.dev/v2/scrape", {
            method: "POST", headers: cab, signal: AbortSignal.timeout(25000),
            body: JSON.stringify({ url: sites[0].url + caminho, formats: ["markdown"], onlyMainContent: false }),
          });
          if (!rs.ok) continue;
          const md = ((await rs.json()) as { data?: { markdown?: string } }).data?.markdown ?? "";
          extrairEmails(md).forEach((e) => emails.add(e));
          extrairTelefones(md).forEach((t) => telefones.add(t));
        } catch { /* página opcional */ }
      }
    }
    resposta.emails = [...emails].slice(0, 6);
    resposta.telefones = [...telefones].slice(0, 6);

    // CNPJ: procura em páginas de cadastro e confirma na Receita (só se o cliente ainda não tem)
    if (!documento) {
      const achados = await buscar(`${razao || nome} ${corpo.cidade ?? ""} ${corpo.uf ?? ""} CNPJ`);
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
    if (e instanceof ErroFirecrawl) return NextResponse.json({ ...resposta, aviso: e.message, codigo: e.status, espera: e.espera });
    return NextResponse.json({ ...resposta, aviso: e instanceof Error ? e.message : "A pesquisa na internet falhou." });
  }
}
