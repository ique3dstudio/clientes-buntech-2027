import type { ResultadoBusca } from "@/lib/enriquecimento";

/**
 * Pesquisa na internet com vários serviços em sequência: quando os créditos de um acabam (ou o limite de uso
 * estoura), passa sozinho para o próximo que tiver chave configurada na Vercel.
 *
 * Variáveis de ambiente (qualquer uma que existir entra na fila):
 *   FIRECRAWL_API_KEY, TAVILY_API_KEY, SERPER_API_KEY, EXA_API_KEY, BRAVE_API_KEY
 * Ordem opcional: PROVEDORES_BUSCA="firecrawl,tavily,serper,exa,brave"
 */
export type NomeProvedor = "firecrawl" | "tavily" | "serper" | "exa" | "brave";

type Provedor = {
  nome: NomeProvedor;
  rotulo: string;
  chave: string | undefined;
  buscar: (query: string, chave: string) => Promise<ResultadoBusca[]>;
};

/** Erro de um serviço, já classificado para decidir se vale tentar o próximo. */
export class ErroProvedor extends Error {
  constructor(
    mensagem: string,
    public provedor: NomeProvedor,
    public status: number,
    /** "creditos" e "chave" bloqueiam por horas; "limite" por alguns segundos; "falha" não bloqueia. */
    public tipo: "creditos" | "chave" | "limite" | "falha",
    public espera = 0,
  ) { super(mensagem); }
}

function classificar(nome: NomeProvedor, status: number, corpo: string, espera: number): ErroProvedor {
  const t = corpo.toLowerCase();
  const semCredito = status === 402 || status === 432 || status === 433 || /credit|quota|insufficient|billing|limit exceeded|plan limit/.test(t);
  if (status === 401 || status === 403 && !semCredito) return new ErroProvedor(`${nome} respondeu ${status} (chave inválida)`, nome, status, "chave");
  if (semCredito) return new ErroProvedor(`${nome} respondeu ${status} (sem créditos)`, nome, status, "creditos");
  if (status === 429) return new ErroProvedor(`${nome} respondeu 429 (limite de uso)`, nome, status, "limite", espera);
  return new ErroProvedor(`${nome} respondeu ${status}`, nome, status, "falha");
}

async function chamar(nome: NomeProvedor, url: string, init: RequestInit): Promise<unknown> {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(25000) });
  if (!r.ok) {
    const corpo = (await r.text().catch(() => "")).slice(0, 300);
    const espera = Number(r.headers.get("retry-after")) || Math.max(0, Number(r.headers.get("x-ratelimit-reset")) - Math.floor(Date.now() / 1000)) || 0;
    console.error(`[busca] ${nome}`, r.status, corpo);
    throw classificar(nome, r.status, corpo, espera);
  }
  return r.json();
}

const json = (_chave: string, extra: Record<string, string> = {}) => ({ "Content-Type": "application/json", ...extra });

const TODOS: Record<NomeProvedor, Omit<Provedor, "chave">> = {
  firecrawl: {
    nome: "firecrawl", rotulo: "Firecrawl",
    buscar: async (query, chave) => {
      const d = (await chamar("firecrawl", "https://api.firecrawl.dev/v2/search", {
        method: "POST", headers: json(chave, { Authorization: `Bearer ${chave}` }), body: JSON.stringify({ query, limit: 8, country: "BR" }),
      })) as { data?: { web?: ResultadoBusca[] } | ResultadoBusca[] };
      return Array.isArray(d.data) ? d.data : (d.data?.web ?? []);
    },
  },
  tavily: {
    nome: "tavily", rotulo: "Tavily",
    buscar: async (query, chave) => {
      const d = (await chamar("tavily", "https://api.tavily.com/search", {
        method: "POST", headers: json(chave, { Authorization: `Bearer ${chave}` }), body: JSON.stringify({ query, max_results: 8, search_depth: "basic", country: "brazil" }),
      })) as { results?: { url: string; title?: string; content?: string }[] };
      return (d.results ?? []).map((x) => ({ url: x.url, title: x.title, description: x.content }));
    },
  },
  serper: {
    nome: "serper", rotulo: "Serper (Google)",
    buscar: async (query, chave) => {
      const d = (await chamar("serper", "https://google.serper.dev/search", {
        method: "POST", headers: json(chave, { "X-API-KEY": chave }), body: JSON.stringify({ q: query, gl: "br", hl: "pt-br", num: 8 }),
      })) as { organic?: { link: string; title?: string; snippet?: string }[] };
      return (d.organic ?? []).map((x) => ({ url: x.link, title: x.title, description: x.snippet }));
    },
  },
  exa: {
    nome: "exa", rotulo: "Exa",
    buscar: async (query, chave) => {
      const d = (await chamar("exa", "https://api.exa.ai/search", {
        method: "POST", headers: json(chave, { "x-api-key": chave }), body: JSON.stringify({ query, numResults: 8, type: "auto", contents: { text: { maxCharacters: 400 } } }),
      })) as { results?: { url: string; title?: string; text?: string }[] };
      return (d.results ?? []).map((x) => ({ url: x.url, title: x.title, description: x.text }));
    },
  },
  brave: {
    nome: "brave", rotulo: "Brave Search",
    buscar: async (query, chave) => {
      const d = (await chamar("brave", `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&country=BR&count=8`, {
        headers: { Accept: "application/json", "X-Subscription-Token": chave },
      })) as { web?: { results?: { url: string; title?: string; description?: string }[] } };
      return (d.web?.results ?? []).map((x) => ({ url: x.url, title: x.title, description: x.description }));
    },
  },
};

const CHAVES: Record<NomeProvedor, string> = {
  firecrawl: "FIRECRAWL_API_KEY", tavily: "TAVILY_API_KEY", serper: "SERPER_API_KEY", exa: "EXA_API_KEY", brave: "BRAVE_API_KEY",
};
const ORDEM_PADRAO: NomeProvedor[] = ["firecrawl", "tavily", "serper", "exa", "brave"];

/** Quem está bloqueado e até quando (por instância do servidor). */
const bloqueios = new Map<NomeProvedor, number>();
export function limparBloqueios() { bloqueios.clear(); }

export function provedoresAtivos(env: Record<string, string | undefined> = process.env): Provedor[] {
  const pedida = (env.PROVEDORES_BUSCA ?? "").split(",").map((s) => s.trim().toLowerCase()).filter((s): s is NomeProvedor => s in TODOS);
  const ordem = pedida.length ? pedida : ORDEM_PADRAO;
  return ordem.map((n) => ({ ...TODOS[n], chave: env[CHAVES[n]] })).filter((p) => !!p.chave);
}

export type ResultadoComProvedor = { resultados: ResultadoBusca[]; provedor: string; avisos: string[] };

/**
 * Busca no primeiro serviço disponível. Créditos esgotados ou chave inválida bloqueiam o serviço por 6 horas;
 * limite de uso, por alguns segundos. Se todos falharem, lança o último erro (com `espera` para o caso de limite).
 */
export async function buscarNaInternet(query: string, env: Record<string, string | undefined> = process.env): Promise<ResultadoComProvedor> {
  const fila = provedoresAtivos(env);
  if (!fila.length) throw new ErroProvedor("Nenhuma chave de pesquisa configurada (FIRECRAWL_API_KEY, TAVILY_API_KEY, SERPER_API_KEY, EXA_API_KEY ou BRAVE_API_KEY).", "firecrawl", 501, "chave");
  const avisos: string[] = [];
  let ultimo: ErroProvedor | null = null;
  const agora = Date.now();
  for (const p of fila) {
    if ((bloqueios.get(p.nome) ?? 0) > agora) continue;
    try {
      const resultados = await p.buscar(query, p.chave!);
      return { resultados, provedor: p.rotulo, avisos };
    } catch (e) {
      const erro = e instanceof ErroProvedor ? e : new ErroProvedor(`${p.rotulo} falhou`, p.nome, 0, "falha");
      ultimo = erro;
      avisos.push(erro.message);
      if (erro.tipo === "creditos" || erro.tipo === "chave") bloqueios.set(p.nome, Date.now() + 6 * 3600_000);
      else if (erro.tipo === "limite") bloqueios.set(p.nome, Date.now() + Math.min(Math.max(erro.espera, 15), 90) * 1000);
      // passa para o próximo serviço da fila
    }
  }
  if (ultimo) throw ultimo;
  // todos bloqueados: avisa quanto falta para o primeiro liberar
  const proximo = Math.min(...fila.map((p) => bloqueios.get(p.nome) ?? 0));
  const seg = Math.max(0, Math.ceil((proximo - Date.now()) / 1000));
  const tipo = seg > 600 ? "creditos" : "limite";
  throw new ErroProvedor(tipo === "creditos" ? "Todos os serviços de pesquisa estão sem créditos ou com a chave recusada." : "Todos os serviços de pesquisa estão no limite de uso agora.", fila[0].nome, tipo === "creditos" ? 402 : 429, tipo, seg);
}
