-- Aplicada em 01/12/2026 pelo SQL Editor do Supabase (o conector estava instável),
-- por isso NÃO aparece em list_migrations. Cidades carregadas em 2 lotes pelo editor.
-- =====================================================================
-- Função "Rotas": localização dos postos, lista de municípios e rotas fixas
-- =====================================================================
-- 1. municipios: lista oficial (IBGE) com a posição de cada cidade.
--    Os dados vêm de supabase/dados/municipios.csv e entram à parte
--    (insert em lotes), porque são 5.571 linhas.
-- 2. postos ganha maps_url, latitude, longitude e local_fonte.
--    Um gatilho preenche latitude/longitude pela cidade + UF do posto,
--    a não ser que a equipe tenha informado a posição exata (local_fonte = 'manual').
-- 3. rotas: rotas cadastradas pelos gestores, com o caminho pela estrada já calculado.
-- =====================================================================

-- Texto sem acento e em minúsculas, para comparar nomes de cidade.
create or replace function public.sem_acento(t text)
returns text language sql immutable parallel safe
set search_path = ''
as $$
  select lower(translate(coalesce(t, ''),
    'ÁÀÂÃÄáàâãäÉÈÊËéèêëÍÌÎÏíìîïÓÒÔÕÖóòôõöÚÙÛÜúùûüÇçÑñ',
    'AAAAAaaaaaEEEEeeeeIIIIiiiiOOOOOoooooUUUUuuuuCcNn'))
$$;

-- 1. Municípios ----------------------------------------------------------
create table if not exists public.municipios (
  codigo_ibge integer primary key,
  nome        text not null,
  uf          text not null,
  latitude    double precision not null,
  longitude   double precision not null,
  nome_busca  text generated always as (public.sem_acento(nome)) stored
);
create index if not exists municipios_busca_idx on public.municipios (nome_busca, uf);
alter table public.municipios enable row level security;
drop policy if exists "equipe le municipios" on public.municipios;
create policy "equipe le municipios" on public.municipios
  as permissive for select to authenticated using (true);

-- 2. Localização dos postos ------------------------------------------------
alter table public.postos
  add column if not exists maps_url    text,
  add column if not exists latitude    double precision,
  add column if not exists longitude   double precision,
  add column if not exists local_fonte text
    check (local_fonte is null or local_fonte = any (array['cidade','manual']));

-- Acha a cidade do posto na lista de municípios. Tenta o texto inteiro e,
-- se não achar, a primeira parte antes de "/", "-" ou "," (ex.: "Paracatu/ Joao Pinheiro").
create or replace function public.localizar_cidade(p_cidade text, p_uf text)
returns public.municipios language sql stable
set search_path = ''
as $$
  select m.*
  from public.municipios m,
       lateral (values
         (1, public.sem_acento(trim(p_cidade))),
         (2, public.sem_acento(trim(split_part(p_cidade, '/', 1)))),
         (3, public.sem_acento(trim(split_part(p_cidade, '-', 1)))),
         (4, public.sem_acento(trim(split_part(p_cidade, ',', 1))))
       ) as t(ordem, busca)
  where m.nome_busca = t.busca and m.uf = upper(trim(p_uf))
  order by t.ordem
  limit 1
$$;

create or replace function public.postos_preencher_local()
returns trigger language plpgsql
set search_path = ''
as $$
declare m public.municipios;
begin
  if new.local_fonte = 'manual' and new.latitude is not null and new.longitude is not null then
    return new;
  end if;
  m := public.localizar_cidade(new.cidade, new.uf);
  if m.codigo_ibge is null then
    new.latitude := null; new.longitude := null; new.local_fonte := null;
  else
    new.latitude := m.latitude; new.longitude := m.longitude; new.local_fonte := 'cidade';
  end if;
  return new;
end
$$;

drop trigger if exists postos_preencher_local on public.postos;
create trigger postos_preencher_local
  before insert or update of cidade, uf, latitude, longitude, local_fonte on public.postos
  for each row execute function public.postos_preencher_local();

-- 3. Rotas -----------------------------------------------------------------
create table if not exists public.rotas (
  id             uuid primary key default gen_random_uuid(),
  nome           text not null,
  maps_url       text,
  -- cidades em ordem: [{"nome":"Piracanjuba","uf":"GO","lat":-17.3,"lng":-49.0}, ...]
  paradas        jsonb not null default '[]'::jsonb,
  produto        text not null default 's10' check (produto = any (array['s10','s500','arla'])),
  km_max         integer not null default 500 check (km_max between 50 and 3000),
  desvio_km      integer not null default 20 check (desvio_km between 1 and 200),
  dias_preco     integer not null default 30 check (dias_preco between 1 and 365),
  postos_fixos   uuid[] not null default '{}',
  -- caminho pela estrada: [[lat,lng], ...] com um ponto a cada ~2 km
  geometria      jsonb,
  distancia_km   numeric,
  fonte_caminho  text,               -- 'osrm' (estrada) ou 'reta' (linha reta, sem internet)
  observacao     text,
  ativo          boolean not null default true,
  criado_por     uuid default auth.uid(),
  criado_em      timestamptz not null default now(),
  atualizado_em  timestamptz not null default now()
);
alter table public.rotas enable row level security;
drop policy if exists "equipe acessa tudo" on public.rotas;
create policy "equipe acessa tudo" on public.rotas
  as permissive for all to authenticated using (true) with check (true);

create or replace function public.rotas_atualizado_em()
returns trigger language plpgsql set search_path = '' as $$
begin new.atualizado_em := now(); return new; end $$;
drop trigger if exists rotas_atualizado_em on public.rotas;
create trigger rotas_atualizado_em before update on public.rotas
  for each row execute function public.rotas_atualizado_em();

-- Depois de carregar os municípios (supabase/dados/municipios.csv), preencher a posição
-- dos postos que já existem (só mexe nos campos novos):
--   update public.postos set local_fonte = null where local_fonte is distinct from 'manual';
