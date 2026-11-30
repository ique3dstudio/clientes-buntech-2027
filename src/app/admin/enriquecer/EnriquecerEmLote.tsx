"use client";

import { useRef, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { distanciaKm } from "@/lib/geo/municipios";
import { geocodificar } from "@/lib/geo/consultas";
import { formatarDocumento } from "@/lib/documento";
import { formatarTelefone } from "@/lib/enriquecimento";

type Alvo = {
  id: string; nome: string; razao_social: string | null; documento: string | null; site: string | null; email: string | null;
  telefone: string | null; endereco: string | null; cidade: string | null; uf: string | null; localizacao_precisao: string;
  lat: number | null; lng: number | null; municipio_ibge: string | null; cep: string | null;
};
type Registro = { id: string; texto: string; tom: "ok" | "aviso" | "erro" };
type Modo = "gratis" | "web";

const CONFIANCA_MINIMA_CNPJ = 1.0; // nome parecido (1.0) e/ou nome + UF/cidade
const espera = (ms: number) => new Promise((res) => setTimeout(res, ms));

/** Coordenada de um CEP de rua/logradouro. CEP geral da cidade (sem rua) devolve só o centro da cidade e não vale como posição exata. */
async function posicaoPeloCep(cep: string): Promise<{ lat: number; lng: number } | null> {
  const r = await fetch(`https://brasilapi.com.br/api/cep/v2/${cep}`);
  if (!r.ok) return null;
  const d = (await r.json()) as { street?: string | null; location?: { coordinates?: { latitude?: string; longitude?: string } } };
  if (!d.street) return null;
  const lat = Number(d.location?.coordinates?.latitude), lng = Number(d.location?.coordinates?.longitude);
  return Number.isFinite(lat) && Number.isFinite(lng) && lat && lng ? { lat, lng } : null;
}

export function EnriquecerEmLote() {
  const [fila, setFila] = useState<Alvo[] | null>(null);
  const [rodando, setRodando] = useState(false);
  const [modoAtual, setModoAtual] = useState<Modo | null>(null);
  const [alvos, setAlvos] = useState<Alvo[]>([]);
  const [feitos, setFeitos] = useState(0);
  const [log, setLog] = useState<Registro[]>([]);
  const [total, setTotal] = useState({ cnpj: 0, site: 0, email: 0, telefone: 0, local: 0 });
  const [avisoGeral, setAvisoGeral] = useState<string | null>(null);
  const [aguardando, setAguardando] = useState<number | null>(null);
  const parar = useRef(false);
  const falhasSeguidas = useRef(0);

  async function carregarFila() {
    const supabase = createClient();
    const todos: Alvo[] = [];
    for (let de = 0; ; de += 1000) {
      const { data } = await supabase
        .from("clientes_mapa")
        .select("id, nome, razao_social, documento, cidade, uf, localizacao_precisao, lat, lng")
        .neq("status", "perdido").order("id").range(de, de + 999);
      todos.push(...((data ?? []) as unknown as Alvo[]));
      if (!data || data.length < 1000) break;
    }
    // campos que não estão na view
    const ids = todos.map((t) => t.id);
    const extra = new Map<string, Pick<Alvo, "site" | "email" | "telefone" | "endereco" | "municipio_ibge" | "cep">>();
    for (let i = 0; i < ids.length; i += 200) {
      const { data } = await supabase.from("clientes").select("id, site, email, telefone, endereco, municipio_ibge, cep").in("id", ids.slice(i, i + 200));
      (data ?? []).forEach((d) => extra.set(d.id, d));
    }
    const completos = todos.map((t) => ({ ...t, ...(extra.get(t.id) ?? { site: null, email: null, telefone: null, endereco: null, municipio_ibge: null, cep: null }) }));
    setFila(completos.filter((c) => !c.documento || !c.site || !c.email || !c.telefone || (c.localizacao_precisao === "cidade" && (c.endereco || c.cep))));
  }

  // Quem entra em cada rodada
  const precisaReceita = (c: Alvo) => !!c.documento && (!c.email || !c.telefone || !c.razao_social);
  const precisaPosicao = (c: Alvo) => c.localizacao_precisao === "cidade" && !!c.cidade && c.lat != null && (!!c.cep || !!c.endereco);
  const precisaWeb = (c: Alvo) => !c.site || !c.documento;
  const paraGratis = (lista: Alvo[]) => lista.filter((c) => precisaReceita(c) || precisaPosicao(c));
  const paraWeb = (lista: Alvo[]) => lista.filter(precisaWeb);

  async function rodar(modo: Modo) {
    if (!fila) return;
    const lista = modo === "gratis" ? paraGratis(fila) : paraWeb(fila);
    setAlvos(lista); setModoAtual(modo);
    setRodando(true); parar.current = false; setFeitos(0); setLog([]); setAvisoGeral(null); setAguardando(null);
    falhasSeguidas.current = 0;
    const supabase = createClient();
    const adicionar = (r: Registro) => setLog((l) => [r, ...l].slice(0, 200));

    for (let i = 0; i < lista.length && !parar.current; i++) {
      const c = lista[i];
      const mudancas: Record<string, unknown> = {};
      const fontes: string[] = [];
      try {
        // 1) Receita (quem tem CNPJ) — grátis; ou pesquisa na internet — usa créditos do Firecrawl
        if ((modo === "gratis" && precisaReceita(c)) || (modo === "web" && precisaWeb(c))) {
          let j: Record<string, any> | null = null; // eslint-disable-line @typescript-eslint/no-explicit-any
          for (let tentativa = 0; tentativa < 4 && !parar.current; tentativa++) {
            const r = await fetch("/api/enriquecer", {
              method: "POST", headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ nome: c.nome, razao_social: c.razao_social ?? "", cidade: c.cidade ?? "", uf: c.uf ?? "", documento: c.documento ?? "", pular_web: modo === "gratis" }),
            });
            if (!r.ok) {
              falhasSeguidas.current++;
              adicionar({ id: c.id, texto: `${c.nome}: o servidor respondeu ${r.status}${r.status === 401 ? " (entre de novo no app)" : r.status === 403 ? " (seu perfil não pode editar)" : ""}`, tom: "erro" });
              break;
            }
            const resp = await r.json();
            if (resp.codigo === 429) {
              // limite de uso do Firecrawl: espera e tenta o mesmo cliente de novo
              const seg = Math.min(Math.max(Number(resp.espera) || 20, 10), 90);
              if (tentativa === 0) adicionar({ id: c.id, texto: `Limite de uso do Firecrawl: aguardando ${seg}s e tentando de novo (o lote continua sozinho).`, tom: "aviso" });
              for (let s = seg; s > 0 && !parar.current; s--) { setAguardando(s); await espera(1000); }
              setAguardando(null);
              continue;
            }
            if (resp.codigo === 402 || resp.codigo === 401) {
              setAvisoGeral(`O lote parou: ${resp.aviso}. Resolva na conta do Firecrawl e rode de novo.`);
              parar.current = true; break;
            }
            falhasSeguidas.current = 0; j = resp; break;
          }
          if (falhasSeguidas.current >= 5) { setAvisoGeral("O lote foi pausado: 5 consultas seguidas falharam. Veja os erros abaixo, corrija e rode de novo."); break; }
          if (j) {
            // cadastro da Receita de quem já tem CNPJ: razão social, e-mail e telefone que faltam
            if (c.documento && j.receita) {
              if (!c.razao_social && j.receita.razao_social) { mudancas.razao_social = j.receita.razao_social; fontes.push("razão social (Receita)"); }
              if (!c.email && j.receita.email) { mudancas.email = String(j.receita.email).toLowerCase(); fontes.push("e-mail do cadastro da Receita"); }
              if (!c.telefone && j.receita.telefone) { mudancas.telefone = formatarTelefone(j.receita.telefone); fontes.push("telefone do cadastro da Receita"); }
            }
            if (!c.site && j.sites?.[0]) { mudancas.site = j.sites[0].url; fontes.push(j.provedor ? `site (pesquisa: ${j.provedor})` : "site"); }
            if (!c.email && !mudancas.email && j.emails?.[0]) { mudancas.email = j.emails[0]; fontes.push("e-mail"); }
            if (!c.telefone && !mudancas.telefone && j.telefones?.[0]) { mudancas.telefone = formatarTelefone(j.telefones[0]); fontes.push("telefone"); }
            if (!c.documento && j.cnpj && j.cnpj.confianca >= CONFIANCA_MINIMA_CNPJ) {
              mudancas.documento = j.cnpj.numero; fontes.push(`CNPJ ${formatarDocumento(j.cnpj.numero)} (${j.cnpj.razao_social}, situação ${j.cnpj.situacao})`);
              if (!c.razao_social && j.cnpj.razao_social) mudancas.razao_social = j.cnpj.razao_social;
              if (!c.telefone && !mudancas.telefone && j.cnpj.telefone) mudancas.telefone = formatarTelefone(j.cnpj.telefone);
              if (!c.email && !mudancas.email && j.cnpj.email) mudancas.email = String(j.cnpj.email).toLowerCase();
            }
          }
        }
        // 2) posição exata (grátis; só aceita se cair perto da cidade já registrada): 1º pelo CEP de rua, 2º pelo endereço
        if (modo === "gratis" && precisaPosicao(c)) {
          let bom: { lat: number; lng: number } | null = null;
          let origem = "";
          const cep = (c.cep ?? "").replace(/\D/g, "");
          if (cep.length === 8) {
            try {
              const p = await posicaoPeloCep(cep);
              if (p && distanciaKm(p.lat, p.lng, c.lat!, c.lng!) < 30) { bom = p; origem = "posição pelo CEP"; }
            } catch { /* tenta o endereço */ }
          }
          if (!bom && c.endereco) {
            // tenta o endereço completo e depois só rua + cidade (sem número, bairro ou complemento)
            const rua = c.endereco.split(",")[0].trim();
            for (const consulta of [[c.endereco, c.cidade, c.uf, "Brasil"], [rua, c.cidade, c.uf, "Brasil"]]) {
              try {
                const achados = await geocodificar(consulta.filter(Boolean).join(", "));
                const achado = achados.find((a) => distanciaKm(a.lat, a.lng, c.lat!, c.lng!) < 30);
                if (achado) { bom = achado; origem = "posição pelo endereço"; }
              } catch { /* serviço de endereços indisponível agora */ }
              await espera(1100); // limite do serviço de endereços: 1 consulta por segundo
              if (bom) break;
            }
          }
          if (bom) { mudancas.localizacao = `SRID=4326;POINT(${bom.lng} ${bom.lat})`; mudancas.localizacao_precisao = "exata"; fontes.push(origem); }
        }
        if (Object.keys(mudancas).length) {
          const { error } = await supabase.from("clientes").update(mudancas).eq("id", c.id);
          if (error) throw error;
          await supabase.from("interacoes").insert({ cliente_id: c.id, tipo: "nota", descricao: `Dados completados automaticamente: ${fontes.join("; ")}.`, autor_nome: "Enriquecimento automático" });
          setTotal((t) => ({ cnpj: t.cnpj + (mudancas.documento ? 1 : 0), site: t.site + (mudancas.site ? 1 : 0), email: t.email + (mudancas.email ? 1 : 0), telefone: t.telefone + (mudancas.telefone ? 1 : 0), local: t.local + (mudancas.localizacao ? 1 : 0) }));
          adicionar({ id: c.id, texto: `${c.nome}: ${fontes.join(" · ")}`, tom: "ok" });
        }
      } catch (e) {
        adicionar({ id: c.id, texto: `${c.nome}: ${e instanceof Error ? e.message : (e as { message?: string }).message ?? "falhou"}`, tom: "erro" });
      }
      setFeitos(i + 1);
    }
    setRodando(false);
  }

  const botao = "rounded-full bg-gradient-to-r from-brand-blue to-brand-teal shadow-brand px-5 py-2.5 font-semibold text-white disabled:opacity-40";
  const nGratis = fila ? paraGratis(fila).length : 0;
  const nWeb = fila ? paraWeb(fila).length : 0;

  return (
    <div className="mt-6 space-y-5">
      {!fila && (
        <button onClick={carregarFila} className={botao}>
          Ver quantos clientes têm dados faltando
        </button>
      )}
      {fila && (
        <div className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
          <p className="text-lg font-semibold">{fila.length} clientes com dados faltando</p>
          <p className="mt-1 text-sm text-slate-500">
            Sem CNPJ: {fila.filter((c) => !c.documento).length} · sem site: {fila.filter((c) => !c.site).length} · sem e-mail: {fila.filter((c) => !c.email).length} ·
            sem telefone: {fila.filter((c) => !c.telefone).length} · posição só pela cidade (com endereço ou CEP): {fila.filter(precisaPosicao).length}
          </p>
          <div className="mt-4 flex flex-wrap items-center gap-3">
            {!rodando ? (
              <>
                <button onClick={() => rodar("gratis")} disabled={!nGratis} className={botao}>
                  1) Completar com Receita e CEP ({nGratis})
                </button>
                <button onClick={() => rodar("web")} disabled={!nWeb} className="rounded-full px-5 py-2.5 font-semibold text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50 disabled:opacity-40">
                  2) Pesquisar sites na internet ({nWeb})
                </button>
              </>
            ) : (
              <button onClick={() => (parar.current = true)} className="rounded-lg px-5 py-2.5 font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50">Parar</button>
            )}
            {(rodando || feitos > 0) && <span className="text-sm text-slate-600">{feitos} de {alvos.length}{aguardando ? ` · aguardando limite do Firecrawl (${aguardando}s)` : ""}</span>}
          </div>
          <p className="mt-2 text-xs text-slate-500">
            A rodada 1 é grátis: e-mail, telefone e razão social do cadastro da Receita (quem já tem CNPJ) e a posição exata pelo CEP ou endereço.
            A rodada 2 usa os créditos do Firecrawl e respeita o limite de uso: se o limite for atingido, ela espera e continua sozinha.
          </p>
          {(rodando || feitos > 0) && alvos.length > 0 && (
            <div className="mt-3 h-2 overflow-hidden rounded-full bg-slate-100"><div className="h-full bg-gradient-to-r from-brand-blue to-brand-teal transition-all" style={{ width: `${(feitos / alvos.length) * 100}%` }} /></div>
          )}
          {feitos > 0 && <p className="mt-3 text-sm text-slate-600">Preenchidos{modoAtual === "web" ? " (internet)" : ""}: {total.cnpj} CNPJ · {total.site} sites · {total.email} e-mails · {total.telefone} telefones · {total.local} posições exatas</p>}
          {avisoGeral && <p className="mt-3 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800 ring-1 ring-amber-200">{avisoGeral}</p>}
        </div>
      )}
      {log.length > 0 && (
        <ul className="max-h-96 space-y-1 overflow-auto painel p-4 text-sm">
          {log.map((l, i) => <li key={l.id + i} className={l.tom === "erro" ? "text-red-600" : l.tom === "aviso" ? "text-amber-700" : "text-slate-700"}>{l.tom === "ok" ? "✔ " : l.tom === "aviso" ? "⚠ " : "✖ "}{l.texto}</li>)}
        </ul>
      )}
    </div>
  );
}
