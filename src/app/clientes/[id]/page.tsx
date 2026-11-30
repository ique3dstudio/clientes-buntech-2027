import type { Metadata } from "next";
import { podeEscrever } from "@/lib/papeis";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { getUsuario } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";
import { Cabecalho } from "@/components/Cabecalho";
import { Carregando } from "@/components/Carregando";
import { AguardandoAprovacao } from "@/components/AguardandoAprovacao";
import { COR_FRENTE, COR_STATUS, ROTULO_STATUS, mesesSemComprar } from "@/lib/clientes";
import { brl, dataBr, dataHoraBr, linkWhatsapp, toneladas } from "@/lib/formato";
import { formatarDocumento } from "@/lib/documento";
import { resumoPorAno, resumoPorProduto, type Pedido, type VendaAnual } from "@/lib/vendas";
import { NovaInteracao } from "./NovaInteracao";
import { CheckinVisita } from "./CheckinVisita";
import { FotoVisita } from "./FotoVisita";

export const metadata: Metadata = { title: "Ficha do cliente" };

export default function FichaPage({ params }: PageProps<"/clientes/[id]">) {
  return (
    <Suspense fallback={<Carregando />}>
      <Ficha params={params} />
    </Suspense>
  );
}

const ROTULO_INTERACAO: Record<string, string> = {
  nota: "Anotação", ligacao: "Ligação", whatsapp: "WhatsApp", email: "E-mail", visita: "Visita", reuniao: "Reunião", amostra: "Amostra",
};

async function Ficha({ params }: { params: PageProps<"/clientes/[id]">["params"] }) {
  const { id } = await params;
  const usuario = await getUsuario();
  if (usuario.papel === "pendente") return <AguardandoAprovacao nome={usuario.nome} />;
  const supabase = await createClient();

  const { data: c } = await supabase
    .from("clientes")
    .select("*, funil_etapas(nome, cor), motivos_perda(nome), vendedores(nome), territorios(nome, cor)")
    .eq("id", id)
    .maybeSingle();
  if (!c) notFound();

  const [mapa, ct, un, pd, vd, it] = await Promise.all([
    supabase.from("clientes_mapa").select("lat, lng, frentes, ultima_compra").eq("id", id).single(),
    supabase.from("contatos").select("id, nome, cargo, telefone, email, principal").eq("cliente_id", id).order("principal", { ascending: false }),
    supabase.from("cliente_unidades").select("id, codigo_totvs, loja, razao_social, documento, cidade, uf, principal").eq("cliente_id", id).order("principal", { ascending: false }),
    supabase.from("pedidos").select("id, data, produto_nome, quantidade, unidade, valor_total, tipo").eq("cliente_id", id).order("data", { ascending: false }),
    supabase.from("vendas_anuais").select("ano, periodo, produto_nome, quantidade, faturamento").eq("cliente_id", id),
    supabase.from("interacoes").select("id, tipo, data, descricao, autor_nome, foto_path").eq("cliente_id", id).order("data", { ascending: false }).limit(50),
  ]);
  const { data: tarefasAbertas } = await supabase.from("tarefas").select("id, titulo, vencimento").eq("cliente_id", id).is("concluida_em", null).order("vencimento");

  const pedidos = (pd.data ?? []) as Pedido[];
  const vendas = (vd.data ?? []) as VendaAnual[];
  const anos = resumoPorAno(vendas, pedidos);
  const produtos = resumoPorProduto(vendas);
  const total = anos.reduce((s, a) => s + a.faturamento, 0);
  const totalT = anos.reduce((s, a) => s + a.toneladas, 0);
  const maxFat = Math.max(1, ...anos.map((a) => a.faturamento));
  const ultima = mapa.data?.ultima_compra ?? null;
  const meses = mesesSemComprar(ultima);
  const frentes: string[] = mapa.data?.frentes ?? [];
  const podeEditar = podeEscrever(usuario.papel);
  const etapa = c.funil_etapas as { nome: string; cor: string } | null;
  const terr = c.territorios as { nome: string; cor: string } | null;
  const iniciaisCliente = String(c.nome).split(/\s+/).filter(Boolean).slice(0, 2).map((p) => p[0].toUpperCase()).join("") || "?";

  return (
    <>
      <Cabecalho usuario={usuario} />
      <main className="mx-auto w-full max-w-6xl flex-1 space-y-6 px-4 py-8 sm:px-6">
        {/* Cabeçalho */}
        <header className="painel entrar p-6 sm:p-7">
          <span aria-hidden className="absolute inset-x-0 top-0 h-1 bg-gradient-to-r from-brand-blue to-brand-teal" />
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="flex min-w-0 items-start gap-4">
              <span aria-hidden className="icone-marca grid size-14 shrink-0 place-items-center rounded-2xl font-[family-name:var(--font-display)] text-xl font-bold">{iniciaisCliente}</span>
              <div className="min-w-0">
                <Link href="/mapa" className="text-sm text-brand-blue hover:underline">← Voltar ao mapa</Link>
                <h1 className="mt-1 text-3xl leading-tight">{c.nome}</h1>
                {c.razao_social && <p className="text-sm text-slate-500">{c.razao_social}</p>}
                <p className="mt-1 text-sm text-slate-600">{[c.cidade, c.uf].filter(Boolean).join(" / ") || "Local não informado"}</p>
              </div>
            </div>
            <div className="flex flex-wrap items-start gap-2">
              {podeEditar && <CheckinVisita clienteId={id} autor={usuario.nome} lat={mapa.data?.lat ?? null} lng={mapa.data?.lng ?? null} />}
              {mapa.data?.lat != null && (
                <Link href={`/mapa?c=${id}`} className="rounded-full px-4 py-2 text-sm font-medium text-brand-blue ring-1 ring-brand-blue/40 hover:bg-sky-50">Ver no mapa</Link>
              )}
              {podeEditar && (
                <Link href={`/clientes/${id}/editar`} className="rounded-full bg-gradient-to-r from-brand-blue to-brand-teal px-5 py-2 text-sm font-semibold text-white shadow-brand">Editar</Link>
              )}
            </div>
          </div>
          <div className="mt-4 flex flex-wrap gap-2 text-xs">
            <span className="rounded-full px-2.5 py-1 font-medium text-white" style={{ background: COR_STATUS[c.status as keyof typeof COR_STATUS] }}>{ROTULO_STATUS[c.status as keyof typeof ROTULO_STATUS]}</span>
            {etapa && <span className="rounded-full px-2.5 py-1 font-medium text-white" style={{ background: etapa.cor }}>{etapa.nome}</span>}
            {frentes.map((f) => (
              <span key={f} className="rounded-full px-2.5 py-1 font-medium text-white" style={{ background: f === "pastagens" ? COR_FRENTE.pastagens : COR_FRENTE["grandes-culturas"] }}>
                {f === "pastagens" ? "Pastagens" : "Grandes Culturas"}
              </span>
            ))}
            {c.porte && <span className="rounded-full bg-slate-100 px-2.5 py-1">{c.porte}</span>}
            {terr && <span className="rounded-full px-2.5 py-1 ring-1" style={{ color: terr.cor, borderColor: terr.cor }}>Território {terr.nome}</span>}
            {c.vendedores && <span className="rounded-full bg-slate-100 px-2.5 py-1">Vendedor: {(c.vendedores as { nome: string }).nome}</span>}
          </div>
          {c.status === "perdido" && c.motivos_perda && (
            <p className="mt-3 rounded-lg bg-slate-100 px-3 py-2 text-sm text-slate-700">Motivo da perda: <strong>{(c.motivos_perda as { nome: string }).nome}</strong></p>
          )}
          {c.alerta_financeiro && <p className="mt-3 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800 ring-1 ring-amber-200">⚠ {c.alerta_financeiro}</p>}
        </header>

        {/* Indicadores */}
        <section className="grid grid-cols-2 gap-3 lg:grid-cols-5">
          <Indicador n={1} destaque t="Faturamento total" v={brl(total)} />
          <Indicador n={2} t="Volume total" v={toneladas(totalT)} />
          <Indicador n={3} t="Última compra" v={dataBr(ultima)} sub={meses != null ? `${meses} ${meses === 1 ? "mês" : "meses"} atrás` : undefined} alerta={meses != null && meses >= 6} />
          <Indicador n={4} t="Ritmo" v={c.ritmo_ton_mes != null ? `${c.ritmo_ton_mes} t/mês` : "—"} />
          <Indicador n={5} t="Potencial" v={c.potencial_ton_ano != null ? `${c.potencial_ton_ano} t/ano` : "—"} />
        </section>

        <div className="grid gap-6 lg:grid-cols-3">
          <div className="space-y-6 lg:col-span-2">
            {/* Vendas por ano */}
            <Cartao titulo="Vendas por ano">
              {anos.length === 0 ? <Vazio texto="Sem vendas registradas." /> : (
                <>
                  <div className="flex items-end gap-4" role="img" aria-label="Faturamento por ano">
                    {anos.map((a, n) => (
                      <div key={a.ano} className="flex flex-1 flex-col items-center gap-1">
                        <span className="text-xs text-slate-500">{brl(a.faturamento)}</span>
                        <div className="barra-sobe w-full rounded-t-xl bg-gradient-to-t from-brand-blue to-brand-teal" style={{ height: `${Math.max(4, (a.faturamento / maxFat) * 140)}px`, "--i": n } as React.CSSProperties} />
                        <span className="text-sm font-medium">{a.ano}</span>
                        <span className="text-xs text-slate-400">{toneladas(a.toneladas)}</span>
                      </div>
                    ))}
                  </div>
                  <p className="mt-3 text-xs text-slate-400">2026 = histórico de janeiro a julho + pedidos feitos depois.</p>
                </>
              )}
            </Cartao>

            {produtos.linhas.length > 0 && (
              <Cartao titulo="Produtos comprados (histórico)">
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead className="text-left text-xs text-slate-500">
                      <tr><th className="pb-2 pr-3">Produto</th>{produtos.anos.map((a) => <th key={a} className="pb-2 pr-3 text-right">{a}</th>)}<th className="pb-2 text-right">Total</th></tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {produtos.linhas.map((l) => (
                        <tr key={l.produto}>
                          <td className="py-1.5 pr-3">{l.produto}</td>
                          {produtos.anos.map((a) => <td key={a} className="py-1.5 pr-3 text-right text-slate-600">{l.porAno[a] ? toneladas(l.porAno[a].qtd) : "—"}</td>)}
                          <td className="py-1.5 text-right font-medium">{brl(l.valor)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </Cartao>
            )}

            <Cartao titulo={`Pedidos (${pedidos.length})`}>
              {pedidos.length === 0 ? <Vazio texto="Nenhum pedido registrado." /> : (
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead className="text-left text-xs text-slate-500"><tr><th className="pb-2 pr-3">Data</th><th className="pb-2 pr-3">Produto</th><th className="pb-2 pr-3 text-right">Qtd</th><th className="pb-2 text-right">Valor</th></tr></thead>
                    <tbody className="divide-y divide-slate-100">
                      {pedidos.map((p, i) => (
                        <tr key={p.id ?? i}>
                          <td className="py-1.5 pr-3 whitespace-nowrap">{dataBr(p.data)}</td>
                          <td className="py-1.5 pr-3">{p.produto_nome}</td>
                          <td className="py-1.5 pr-3 text-right whitespace-nowrap">{p.quantidade} {p.unidade}</td>
                          <td className="py-1.5 text-right whitespace-nowrap">{brl(p.valor_total)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Cartao>

            <Cartao titulo="Histórico de contatos">
              {podeEditar && <div className="mb-4"><NovaInteracao clienteId={id} autor={usuario.nome} /></div>}
              {(it.data ?? []).length === 0 ? <Vazio texto="Nenhum contato registrado ainda." /> : (
                <ol className="space-y-4 border-l-2 border-brand-blue/20 pl-5">
                  {(it.data ?? []).map((i) => (
                    <li key={i.id} className="relative before:absolute before:-left-[1.72rem] before:top-1 before:size-2.5 before:rounded-full before:bg-brand-blue before:ring-4 before:ring-brand-blue/15">
                      <p className="text-xs text-slate-500"><strong className="text-slate-700">{ROTULO_INTERACAO[i.tipo] ?? i.tipo}</strong> · {dataHoraBr(i.data)}{i.autor_nome ? ` · ${i.autor_nome}` : ""}</p>
                      <p className="whitespace-pre-line text-sm">{i.descricao}</p>
                      {i.foto_path && <FotoVisita caminho={i.foto_path} />}
                    </li>
                  ))}
                </ol>
              )}
            </Cartao>
          </div>

          <div className="space-y-6">
            {(tarefasAbertas ?? []).length > 0 && (
              <Cartao titulo="Tarefas em aberto">
                <ul className="space-y-1.5 text-sm">
                  {(tarefasAbertas ?? []).map((t) => <li key={t.id}>{t.titulo}{t.vencimento && <span className="text-slate-500"> · {dataBr(t.vencimento)}</span>}</li>)}
                </ul>
                <Link href="/tarefas" className="mt-2 inline-block text-xs text-brand-blue hover:underline">Ver todas</Link>
              </Cartao>
            )}

            <Cartao titulo="Contatos">
              {(ct.data ?? []).length === 0 ? <Vazio texto="Nenhum contato cadastrado." /> : (
                <ul className="space-y-3 text-sm">
                  {(ct.data ?? []).map((p) => {
                    const zap = p.telefone ? linkWhatsapp(p.telefone) : null;
                    return (
                      <li key={p.id}>
                        <p className="font-medium">{p.nome ?? "—"}{p.cargo && <span className="font-normal text-slate-500"> · {p.cargo}</span>}</p>
                        {p.telefone && (
                          <p>
                            <a className="text-brand-blue hover:underline" href={`tel:${p.telefone.replace(/\D/g, "")}`}>{p.telefone}</a>
                            {zap && <a className="ml-2 rounded-full bg-teal-50 px-2.5 py-0.5 text-xs font-medium text-teal-800 hover:bg-teal-100" href={zap} target="_blank" rel="noreferrer">WhatsApp</a>}
                          </p>
                        )}
                        {p.email && <p><a className="text-brand-blue hover:underline" href={`mailto:${p.email}`}>{p.email}</a></p>}
                      </li>
                    );
                  })}
                </ul>
              )}
            </Cartao>

            <Cartao titulo="Dados do cliente">
              <dl className="space-y-2 text-sm">
                <Linha t="CNPJ/CPF" v={c.documento ? formatarDocumento(c.documento) : null} />
                <Linha t="Site" v={c.site} link={c.site ? (c.site.startsWith("http") ? c.site : `https://${c.site}`) : undefined} />
                <Linha t="E-mail" v={c.email} link={c.email ? `mailto:${c.email}` : undefined} />
                <Linha t="Telefone" v={c.telefone} />
                <Linha t="Endereço da unidade" v={c.endereco} />
                <Linha t="CEP" v={c.cep} />
                <Linha t="Trata sementes?" v={c.trata_sementes === "sim" ? "Sim" : c.trata_sementes === "nao" ? `Não — não atende a premissa${c.motivo_nao_atende ? `: ${c.motivo_nao_atende}` : ""}` : null} />
                <Linha t="Equipamento" v={c.equipamento} />
                <Linha t="Condição de pagamento" v={c.condicao_pagamento} />
                <Linha t="Origem" v={c.origem} />
                <Linha t="Cadastrado em" v={dataBr(c.cadastrado_em)} />
                {!c.trata_sementes && <p className="rounded-lg bg-sky-50 px-3 py-2 text-xs text-sky-800 ring-1 ring-sky-200">Pergunte no primeiro contato: a empresa trata sementes? Registre a resposta em Editar.</p>}
                {c.localizacao_precisao === "cidade" && <p className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800 ring-1 ring-amber-200">Local aproximado (centro da cidade). Edite para marcar a unidade de produção.</p>}
              </dl>
            </Cartao>

            {(un.data ?? []).length > 0 && (
              <Cartao titulo="Cadastros no TOTVS">
                <ul className="space-y-3 text-sm">
                  {(un.data ?? []).map((u) => (
                    <li key={u.id}>
                      <p className="font-medium">{u.razao_social ?? "—"}{u.principal && <span className="ml-2 rounded bg-teal-50 px-1.5 py-0.5 text-xs font-normal text-teal-800">principal</span>}</p>
                      <p className="text-slate-500">{[u.codigo_totvs && `Cód. ${u.codigo_totvs}`, u.loja && `Loja ${u.loja}`, u.documento && formatarDocumento(u.documento)].filter(Boolean).join(" · ")}</p>
                    </li>
                  ))}
                </ul>
              </Cartao>
            )}

            {c.observacoes && (
              <Cartao titulo="Observações"><p className="whitespace-pre-line text-sm text-slate-700">{c.observacoes}</p></Cartao>
            )}
          </div>
        </div>
      </main>
    </>
  );
}

function Indicador({ t, v, sub, alerta, destaque, n }: { t: string; v: string; sub?: string; alerta?: boolean; destaque?: boolean; n: number }) {
  return (
    <div
      style={{ "--i": n } as React.CSSProperties}
      className={`entrar relative overflow-hidden rounded-2xl p-4 ${destaque ? "bg-gradient-to-br from-[#08121f] to-[#0a3556] text-white shadow-lg" : "painel"}`}
    >
      {destaque && <span aria-hidden className="pointer-events-none absolute -right-8 -top-10 size-28 rounded-full bg-brand-blue/50 blur-2xl" />}
      <p className={`relative text-xs ${destaque ? "text-white/70" : "text-slate-500"}`}>{t}</p>
      <p className="relative mt-1 font-[family-name:var(--font-display)] text-2xl font-bold leading-tight">{v}</p>
      {sub && <p className={`relative text-xs ${alerta ? "font-medium text-amber-600" : destaque ? "text-white/60" : "text-slate-400"}`}>{sub}</p>}
    </div>
  );
}

function Cartao({ titulo, children }: { titulo: string; children: React.ReactNode }) {
  return (
    <section className="painel entrar min-w-0 p-5">
      <h2 className="mb-3 flex items-center gap-2 text-lg">
        <span aria-hidden className="h-5 w-1 rounded-full bg-gradient-to-b from-brand-blue to-brand-teal" />
        {titulo}
      </h2>
      {children}
    </section>
  );
}

const Vazio = ({ texto }: { texto: string }) => <p className="text-sm text-slate-400">{texto}</p>;

function Linha({ t, v, link }: { t: string; v: string | null | undefined; link?: string }) {
  if (!v) return null;
  return (
    <div>
      <dt className="text-xs text-slate-400">{t}</dt>
      <dd className="break-words">{link ? <a href={link} className="text-brand-blue hover:underline" target="_blank" rel="noreferrer">{v}</a> : v}</dd>
    </div>
  );
}
