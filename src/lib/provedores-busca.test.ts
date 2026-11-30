import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buscarNaInternet, ErroProvedor, limparBloqueios, provedoresAtivos } from "./provedores-busca";

const resposta = (corpo: unknown, status = 200) => new Response(typeof corpo === "string" ? corpo : JSON.stringify(corpo), { status });

describe("provedores de busca em fila", () => {
  beforeEach(() => { limparBloqueios(); vi.spyOn(console, "error").mockImplementation(() => {}); });
  afterEach(() => vi.restoreAllMocks());

  it("só entram os serviços com chave, na ordem pedida", () => {
    const env = { FIRECRAWL_API_KEY: "a", SERPER_API_KEY: "b", PROVEDORES_BUSCA: "serper,firecrawl,tavily" };
    expect(provedoresAtivos(env).map((p) => p.nome)).toEqual(["serper", "firecrawl"]);
  });

  it("passa para o próximo quando os créditos do primeiro acabam", async () => {
    const env = { FIRECRAWL_API_KEY: "a", TAVILY_API_KEY: "b" };
    const f = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      if (String(url).includes("firecrawl")) return resposta({ error: "Insufficient credits" }, 402);
      return resposta({ results: [{ url: "https://exemplo.com.br", title: "Exemplo", content: "texto" }] });
    });
    const r = await buscarNaInternet("sementes teste", env);
    expect(r.provedor).toBe("Tavily");
    expect(r.resultados[0].url).toBe("https://exemplo.com.br");
    expect(r.avisos[0]).toMatch(/sem créditos/);
    // o serviço sem créditos fica bloqueado: a segunda busca nem tenta o Firecrawl
    f.mockClear();
    await buscarNaInternet("outra busca", env);
    expect(f.mock.calls.every(([u]) => !String(u).includes("firecrawl"))).toBe(true);
  });

  it("limite de uso (429) também passa para o próximo", async () => {
    const env = { FIRECRAWL_API_KEY: "a", SERPER_API_KEY: "b" };
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) =>
      String(url).includes("firecrawl") ? resposta("rate limit", 429) : resposta({ organic: [{ link: "https://x.com.br", title: "X", snippet: "s" }] }));
    const r = await buscarNaInternet("sementes", env);
    expect(r.provedor).toBe("Serper (Google)");
  });

  it("quando todos falham devolve o erro com o tipo certo", async () => {
    const env = { FIRECRAWL_API_KEY: "a", TAVILY_API_KEY: "b" };
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => resposta("quota exceeded", 429));
    await expect(buscarNaInternet("x", env)).rejects.toBeInstanceOf(ErroProvedor);
  });

  it("sem nenhuma chave, avisa", async () => {
    await expect(buscarNaInternet("x", {})).rejects.toThrow(/Nenhuma chave/);
  });
});
