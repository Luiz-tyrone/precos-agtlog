# Banco de dados (Supabase)

Projeto: `wuzmcqvlcqisvhwapjgu` (organização **agt**)

## Arquivos

- `schema.sql`: cópia de referência de como o banco está hoje (tabelas, views,
  funções, gatilho e regras de acesso). Não precisa rodar no banco.
- `migrations/`: cada mudança nova no banco vira um arquivo aqui, com data no nome
  (ex.: `20261104120000_ativar_rls.sql`). O mesmo SQL é aplicado no Supabase pelo
  Claude, e o `schema.sql` é atualizado junto.

## Como o site usa o banco

| Tela | Acesso | O que usa |
|------|--------|-----------|
| `posto.html` | sem login, pelo link com token | RPCs `carregar_tela` e `enviar_precos` |
| `index.html` | com login (equipe AGT) | tabelas `postos`, `precos`, `responsaveis`, `cfa_exportacoes`, `rotas`, `municipios`; Edge Function `rotas-ia`; views `ultimo_preco`, `avisos_precos_painel`, `cfa_precos_pendentes`; RPCs `meu_perfil`, `liberar_edicao_*`, `marcar_*_visualizado(s)`, `gerar_exportacao_cfa`; Realtime na tabela `precos` |

## Atualização em tempo real do painel

Migração `20261118122229_realtime_precos`: liga o Supabase Realtime na tabela `precos`.

- Com o painel aberto, quando um posto envia preços, a tela se atualiza sozinha em
  ~2 segundos e mostra o aviso "Novo envio de preços" com o nome dos postos.
- Aprovar ou recusar um envio também atualiza o painel aberto de quem estiver olhando,
  mas sem o aviso.
- Se houver um formulário aberto, a atualização espera ele ser fechado.
- Se a conexão cair (celular em segundo plano, rede), o painel recarrega ao reconectar.
- O Realtime respeita o RLS: só usuário logado recebe os eventos. O link dos postos
  (`anon`) não recebe nada.
- Para conferir: com o painel aberto, a consulta
  `select count(*) from realtime.subscription where entity = 'public.precos'::regclass`
  deve devolver 1 ou mais.

## Rotas (desde 01/12/2026)

Migração `20261201190000_rotas`, aplicada em 01/12/2026 pelo **SQL Editor** do Supabase (o conector
estava instável), por isso ela não aparece em `list_migrations`.

- `municipios`: as 5.571 cidades do IBGE com latitude e longitude (fonte:
  github.com/kelvins/municipios-brasileiros; cópia em `supabase/dados/municipios.csv`).
  Carregada à parte, em lotes de `insert`.
- `postos` ganhou `maps_url`, `latitude`, `longitude` e `local_fonte`:
  - `local_fonte = 'cidade'`: posição do centro da cidade, preenchida pelo gatilho
    `postos_preencher_local` a partir de `cidade` + `uf` (função `localizar_cidade`, que ignora acentos
    e tenta também o texto antes de "/", "-" ou ",").
  - `local_fonte = 'manual'`: posição exata informada no cadastro do posto. O gatilho não mexe.
  - `null`: cidade não reconhecida. O posto não entra nas rotas até corrigir.
- `rotas`: nome, link do Maps, cidades em ordem (`paradas`), combustível, `km_max` entre
  abastecimentos, `desvio_km` (distância máxima da estrada), `dias_preco` (idade máxima do preço
  aprovado), `postos_fixos` (sempre entram) e o caminho pela estrada (`geometria`, um ponto a cada
  ~2 km, calculado no navegador pelo OSRM público, gratuito e sem chave). `fonte_caminho = 'reta'`
  quando o OSRM falhou e foi usada linha reta. Excluir = `ativo = false`.
  Rota sem `geometria` (ex.: criada direto no banco) tem o caminho calculado e salvo sozinho na
  primeira vez que alguém a abre na aba Rotas.
- A escolha dos postos é feita na tela (`rotas.js`): candidatos a até `desvio_km` da estrada, com
  preço aprovado recente, e a combinação que minimiza preço × km sem passar de `km_max`.
  Posto sem preço aprovado fica fora (regra do usuário, 01/12), salvo se for obrigatório da rota.
- Aviso de preço aguardando: a tela lê `precos` com `status = 'aguardando'` (o mais recente de cada
  posto/produto). Se um posto a até `desvio_km` da estrada tem preço aguardando mais barato que o
  posto aprovado mais caro escolhido na rota (e mais barato que o aprovado dele, se tiver), aparece um
  aviso com o botão "Copiar aviso para o gerente".
- **IA:** Edge Function `rotas-ia` (Claude Haiku 5.5, só admin e gerente, com o token do usuário).
  Recebe os candidatos, busca no banco o último preço aprovado, a faixa dos últimos 30 dias e o
  preço aguardando aprovação, e devolve os postos escolhidos com justificativa e alertas. A função
  confere a resposta (postos válidos, obrigatórios, limite de km). Precisa do segredo
  `ANTHROPIC_API_KEY` em Edge Functions → Secrets.
- **Google Maps:** Edge Function `google-maps` (só admin e gerente; segredo `GOOGLE_MAPS_API_KEY`, da conta
  pessoal do Luiz por enquanto, restrita a Places API (New) e Routes API).
  - `buscar_posto`: Text Search (Pro, 5.000 grátis/mês). A tela "📍 Localizar postos no Google" (aba Rotas)
    mostra o resultado, marca sozinho o que é posto a até 40 km da cidade do cadastro, e o gestor salva.
    Salvar grava só `maps_url`, `latitude`, `longitude` e `local_fonte = 'manual'` do posto.
  - `caminho`: Compute Routes (Essentials, 10.000 grátis/mês). O caminho da rota tenta o Google primeiro
    (`fonte_caminho = 'google'`), depois o OSRM, depois a linha reta.

Situação em 01/12/2026, depois de aplicar: 5.571 cidades; 86 de 113 postos com posição. Os 27 sem
posição têm a cidade escrita de um jeito que não bate com o IBGE (ex.: "Jaboatão Dos Guarapes",
"Região de Minas", "São Luis" sem UF).

Rota de teste criada direto no banco em 01/12/2026 (id `8b628496-ff58-4190-bc95-572c4ee4fde3`), a partir
do exemplo do usuário: Piracanjuba → Bela Vista de Goiás → Uruaçu → Floriano → Teresina → Picos, S-10,
`km_max` 1200 (autonomia indicada na análise das rotas dos gestores), Posto Agt Log (Uruaçu) como obrigatório.

## Aprovação de preços (perfil Gerente)

Migração `20261105120000_aprovacao_precos_gerente`.

- Todo preço enviado pelo posto entra como **aguardando**.
- Só o perfil **gerente** aprova ou recusa (tela "Aprovações" do painel).
  Admin e Logística só acompanham. O banco bloqueia qualquer outro caminho.
- Só preço **aprovado** vale: último preço, histórico, exportação CFA e aviso de aumento
  (o aviso é gerado na aprovação, comparando com o último preço aprovado).
- Recusado: o posto fica bloqueado até a equipe liberar um novo envio.
- O posto vê na tela dele se o envio está aguardando, aprovado ou recusado (com o motivo).
- Situações em `precos.status`: `aguardando`, `aprovado`, `recusado`, `substituido`
  (posto enviou de novo, após liberação, antes da decisão).

Para dar o perfil a alguém: criar o usuário em Authentication → Users e inserir em
`usuarios_permissoes` com `perfil = 'gerente'`.

## Pontos de atenção (verificado em 2026-11-04)

1. ~~RLS desligado em 4 tabelas~~ **Corrigido em 2026-11-04** (migração
   `20261104172722_ativar_rls_tabelas_expostas`). Testado antes e depois: tela do
   posto, painel, avisos, exportação CFA e gatilho de aumento funcionando.
2. A view `cfa_precos_pendentes` roda com permissão do dono (sem `security_invoker`).
3. As RPCs do painel podem ser chamadas por qualquer usuário logado. Isso só é seguro
   se o cadastro público de usuários estiver desligado no Supabase
   (Authentication → Sign In / Providers → "Allow new users to sign up").
4. A proteção contra senhas vazadas está desligada (Authentication → Passwords).

## Histórico de operações nos dados

### 2026-11-04: limpeza dos dados fictícios (início da operação real)

Apagados todos os dados de teste:

| Tabela | Registros apagados |
|--------|-------------------|
| `precos` (28/07 a 04/11/2026) | 2.399 |
| `avisos_precos` | 1.226 |
| `cfa_exportacoes` | 5 |
| `cfa_exportacao_itens` | 101 |

Postos (104), responsáveis (47), links e usuários não foram alterados.

Cópia de segurança no esquema `backup` (não acessível pelo site nem pela chave
pública): `backup.precos_20261104`, `backup.avisos_precos_20261104`,
`backup.cfa_exportacoes_20261104`, `backup.cfa_exportacao_itens_20261104`.
Quando não forem mais necessárias: `drop schema backup cascade;`

### 2026-11-18: limpeza dos testes antes de começar com dados reais

Apagados com `truncate ... restart identity` numa transação só:

| Tabela | Registros apagados |
|--------|-------------------|
| `precos` (18/11/2026, 09:03 a 09:27, 4 postos de teste, todos aprovados) | 12 |
| `avisos_precos` | 0 |
| `cfa_exportacoes` | 0 |
| `cfa_exportacao_itens` | 0 |

Postos (104), responsáveis (47), links e usuários (3) não foram alterados.
Desta vez não foi feita cópia no esquema `backup`. Eram só esses 12 testes.
