alter table public.clientes add column if not exists motivo_nao_atende text;

create or replace view public.clientes_mapa with (security_invoker = true) as
 SELECT id, nome, razao_social, documento, cidade, uf, status, etapa_id, vendedor_id, territorio_id,
    alerta_financeiro, porte, localizacao_precisao,
    st_y(localizacao::geometry) AS lat,
    st_x(localizacao::geometry) AS lng,
    COALESCE(( SELECT array_agg(f.slug ORDER BY f.ordem) FROM cliente_frentes cf JOIN frentes f ON f.id = cf.frente_id WHERE cf.cliente_id = c.id), '{}'::text[]) AS frentes,
    ( SELECT max(p.data) FROM pedidos p WHERE p.cliente_id = c.id) AS ultima_compra,
    updated_at,
    trata_sementes
   FROM clientes c;
