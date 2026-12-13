# LootLoja — SaaS para vendedores de jogos 🎮

Cada vendedor cria a conta, ganha a própria loja, cadastra produtos e
códigos, recebe pedidos com entrega automática e assina um plano mensal
(Grátis / Pro R$ 29,90 / Loja R$ 59,90 — preços ainda como hipótese).

> **Situação honesta:** o código está pronto e testado, mas **ainda não está
> cobrando ninguém automaticamente**. Sem a chave do Asaas, o pagamento
> roda em **mock** (simulação) — ou em **Pix manual** (ver abaixo), se a
> `PIX_KEY` estiver configurada. Cobrança automática só depois da conta
> Asaas aprovada e dos testes em sandbox.

## Arquitetura (decisão de 2026-12-12: começar grátis)

| Peça | Onde roda | Custo no começo |
|---|---|---|
| App (API + telas) | **Vercel** serverless (`api/index.js` + `public/`) | Grátis (Hobby) |
| Banco de dados | **Postgres no Supabase** via `DATABASE_URL` | Grátis |
| Pagamento | Pix manual (Nubank) agora; Asaas depois | Pix sem taxa; Asaas por cobrança |
| Plano B | Render/Docker com SQLite em disco (`render.yaml`, `Dockerfile`) | ~US$ 7,25/mês |

O mesmo código roda nos dois jeitos: com `DATABASE_URL` definida usa
Postgres (produção na Vercel, nada gravado em arquivo); sem ela, usa SQLite
local em `data/lootloja.db` (desenvolvimento, testes e plano B no Render).
A camada única é `src/db.js` (API async `get/all/run/transaction`, SQL
portável com placeholders `?`).

## Rodar local (grátis)

Pré-requisito: Node.js 22 ou mais novo.

```bash
cd lootloja-saas
npm install     # só o driver pg; o modo SQLite não precisa dele
npm start       # http://localhost:3000 (SQLite local)
```

## Testes

```bash
npm run check   # sintaxe de todos os arquivos JS
npm test        # suíte completa contra SQLite descartável (61 verificações)
```

A mesma suíte roda contra um Postgres real descartável:

```bash
TEST_DATABASE_URL=postgres://usuario:senha@localhost:5432/lootloja_teste npm test
```

Ela prova: cadastro, login, isolamento entre lojas (usuário B não acessa
dados da loja A), cadastro completo de produto (descrição, categoria, foto
comprimida no navegador de até 400 KB ou URL, estoque de códigos um por
linha, edição, pausar/reativar e excluir), limite de 5 produtos do plano
Grátis, entrega automática
de código (inclusive com pedidos simultâneos no Postgres), checkout mock,
webhook liberando o plano Pro, webhook repetido sem efeito duplicado,
recuperação de senha com e-mail na outbox, loja pública do vendedor
(compra sem cadastro via Pix do vendedor, confirmação entregando o código
uma única vez, token do pedido, isolamento nos pedidos, slug 404) e
`/health`. Backup/restauração
de arquivo é testado no modo SQLite; no Postgres, backup é do provedor.

## Publicar grátis: Vercel + Supabase (passo a passo)

### 1. Pedro cria o banco no Supabase (uma vez, ~5 min)

1. Criar conta/projeto grátis em https://supabase.com, definindo uma senha
   forte para o banco (guardar num lugar seguro — **nunca mandar no chat**).
2. No projeto, abrir **SQL Editor > New query**, colar todo o `schema.sql`
   deste repositório e clicar em **Run** (é idempotente; pode repetir).
   Mesmo se pular esta etapa, o app cria as tabelas sozinho na primeira
   requisição — colar o schema é a confirmação extra.
3. Pegar a connection string em **Connect > Transaction pooler** (porta
   **6543**, usuário `postgres.<ref-do-projeto>`). É essa a certa para
   serverless; a conexão direta (5432) não deve ir para a Vercel.

### 2. Configurar e publicar na Vercel

1. Importar o repositório `pedroff0909-lang/lootloja-saas` na Vercel
   (projeto novo, framework "Other", sem comando de build).
   A página de vendas atual (`lootloja.vercel.app`) é outro projeto;
   decidir se o app entra nela ou num endereço próprio.
2. Em **Project Settings > Environment Variables**, cadastrar pela tela
   segura (nunca pelo chat/código):
   - `DATABASE_URL` = connection string do pooler (passo 1.3)
   - `NODE_ENV` = `production`
   - `APP_URL` = domínio fixo oficial (ex.: `https://lootloja-app.vercel.app`),
     **obrigatória em produção**: é a base dos links enviados por e-mail
     (recuperação de senha). O app nunca usa o header `Host` do request
     para montar link — isso seria brecha de host header attack. Sem ela,
     o fallback é a URL do deploy (só preview/dev).
   - Pix manual (opcional): `PIX_KEY`, `PIX_RECEIVER_NAME`,
     `PIX_RECEIVER_CITY` e `ADMIN_EMAILS` (e-mail de quem aprova).
   - Asaas/e-mail: deixar vazios por enquanto (mock/outbox).
3. Deploy. Conferir `https://SEU-APP.vercel.app/health` — deve responder
   `{"ok":true,"database":"postgres","paymentMode":"mock"|"pix-manual",...}`.
4. Criar a primeira conta pela tela e cadastrar um produto de teste.

### Limites dos planos grátis (conferir antes de divulgar; mudam com o tempo)

- **Supabase Free:** banco de 500 MB, 2 projetos ativos, **sem backup
  automático** e **projeto pausa após ~7 dias de pouca atividade** (dá para
  retomar no painel; uso real diário evita a pausa). Exportar os dados de
  tempos em tempos enquanto estiver no grátis.
- **Vercel Hobby:** limites generosos de tráfego/funções para começar, mas
  os termos são de **uso pessoal/não comercial**. Enquanto é validação sem
  cobrança, ok; **quando começar a cobrar de verdade**, migrar para o
  Vercel Pro (ou outro host) para ficar dentro dos termos.
- Cold start: a primeira requisição após um tempo parado pode demorar
  alguns segundos (função + banco acordando). Normal no grátis.

## Voltar ao Render (plano B pago)

O `render.yaml` e o `Dockerfile` continuam no repositório. No Render:
**New > Blueprint**, escolher este repositório — sobe o servidor contínuo
com disco persistente para o SQLite (~US$ 7/mês + US$ 0,25/mês do disco).
Se preferir manter o Postgres do Supabase, basta definir `DATABASE_URL`
também no Render e o app usa o mesmo banco. Atenção: trocar de banco não
migra os dados sozinho — exportar/importar antes de virar a chave.

## Pix manual (validar os primeiros clientes)

Enquanto a conta Asaas não sai, dá para receber por **Pix manual** na conta
Nubank: o vendedor clica em assinar, vê QR Code + código copia-e-cola (BR
Code com valor e txid únicos), paga e envia o comprovante. Quem estiver em
`ADMIN_EMAILS` vê o menu **Aprovações** no painel, confere valor/txid no app
do banco e aprova — o plano libera por 30 dias. Recusar não libera nada.
Solicitação pendente do mesmo plano é reutilizada (não duplica); pedir outro
plano encerra a pendente anterior. Sem `PIX_KEY`, nada muda (mock). Quando a
chave real do Asaas entrar, o checkout volta a ser automático sozinho.

## Administração de lojas: ativar plano pelo código

Cada loja tem um **código público** no formato `LL-XXXXXX` (sem caracteres
ambíguos como I, L, O, 0 e 1), gerado no cadastro e também para lojas
antigas na primeira abertura após a atualização. O vendedor vê o código na
**Visão geral** e em **Config.**, com botão de copiar, junto do plano atual,
status (Grátis/ativo/vencido), dias restantes e vencimento. O código só
identifica a loja: sozinho, ele não autoriza nada.

Quem estiver em `ADMIN_EMAILS` vê o menu **Admin**, com duas abas:

- **Aprovações Pix** — solicitações de Pix manual pendentes (acima).
- **Lojas e planos** — resumo (total de lojas, grátis, pagantes ativas,
  vencendo em 7 dias), busca por código/e-mail/nome/slug e a lista de lojas
  com dono, plano, status, vencimento/dias restantes, nº de produtos, data
  de criação, último pagamento aprovado e histórico de ativações.

Fluxo para confirmar que uma loja pagou e ativar o plano:

1. A loja paga fora do app (ou recebe cortesia) e informa o código dela.
2. No menu **Admin > Lojas e planos**, digitar o código (aceita com ou sem
   `LL-`, maiúsculas ou minúsculas) — ou tocar em **Ativar / renovar** na
   loja da lista, que preenche o código sozinho.
3. Escolher o plano (**Pro** ou **Loja**), a origem (**pagamento confirmado
   fora do app**, **ativação manual** ou **cortesia**) e os **dias ativos**
   (botões rápidos 7/30/90/365 ou campo livre de 1 a 3650).
4. Confirmar. O plano fica ativo até hoje + dias. Se a loja já estiver
   ativa **no mesmo plano**, os dias somam ao vencimento atual (renovação);
   se trocar de plano ou estiver vencida/grátis, conta a partir de hoje.
5. Para desfazer, **Voltar para o Grátis** na loja da lista (com
   confirmação). Os produtos continuam cadastrados.

Toda ativação/desativação fica registrada em `plan_activations` (quem
ativou, plano anterior/novo, dias, origem, novo vencimento e quando) e no
`audit_log`; aprovações de Pix manual e confirmações do Asaas também entram
no histórico. O dono da loja é avisado por e-mail (outbox). Plano pago
**vencido** não apaga nada: a loja volta a valer os limites do Grátis
(5 produtos ativos) até renovar. Os endpoints são
`GET /api/admin/stores?q=`, `POST /api/admin/stores/activate` e
`POST /api/admin/stores/deactivate` — só para `ADMIN_EMAILS` (403 para os
demais), com validação de plano/dias/origem no servidor e rate limit.

## Loja pública do vendedor

Cada loja tem uma página pública em **`/loja/<slug>`** (link visível no
painel, com copiar/compartilhar no WhatsApp). O vendedor configura a
**chave Pix da loja** em **Conta → Pix da loja** (chave, nome e cidade do recebedor);
sem isso, a página mostra os produtos, mas a compra fica indisponível.

Fluxo da venda: comprador escolhe o produto, informa nome/e-mail (WhatsApp
opcional), sem cadastro → pedido `pending` com QR Code + copia-e-cola Pix
**para a chave do vendedor** (valor sempre do servidor, txid único) → ele
acompanha em `/pedido/<token>` (token aleatório de 32 bytes, guardado como
hash) → vendedor confere o Pix na conta e toca em **Confirmar pagamento e
entregar** no menu **Pedidos**: um código sai do estoque em transação,
aparece na página do pedido e vai por e-mail (outbox). Cancelar não
entrega nada; estoque zerado na confirmação dá erro claro sem entregar.
O código de estoque só é consumido na confirmação, nunca na criação do
pedido. Na Vercel, os rewrites `/loja/*` e `/pedido/*` caem na função
(`vercel.json`); slug/token inexistente responde 404 amigável.

## Conta, carteira, verificação e vitrine (pacote marketplace)

Menu do painel (mobile-first): **Início, Produtos, Pedidos, Chat,
Fornecedores, Carteira, Conta** (+ **Admin** só para `ADMIN_EMAILS`).
Planos ficam acessíveis pelo Início e por Conta → Perfil.

- **Conta → Perfil**: nome da loja, logo/foto (upload comprimido no
  navegador, mesmas validações de imagem do produto, ou URL), descrição
  pública, link público (copiar/WhatsApp) e código da loja. Nome, logo,
  descrição e selo aparecem no topo da loja pública.
- **Conta → Pix da loja**: chave Pix das vendas comuns + opt-in da compra
  protegida com chave Pix de repasse (ver seção própria).
- **Carteira**: total vendido, hoje (dia em America/Sao_Paulo), 7 e 30
  dias, pedidos pendentes e ticket médio — **só pedidos entregues contam**
  como venda. Venda comum cai direto no Pix do vendedor; na compra
  protegida, a carteira mostra retido/liberado/repassado/comissões (ver
  seção própria). Abaixo, **Minhas vendas** lista as concluídas.
- **Conta → Verificação**: o vendedor solicita o selo ✓ (sem coletar
  documento); o admin aprova/recusa em **Admin → Verificações**, com
  registro em `store_verifications` (RLS) + auditoria. Loja verificada
  mostra o selo na loja pública e no painel.
- **Conta → Segurança**: e-mail da conta, plano/status e troca de senha
  logado (senha atual + nova; invalida as outras sessões e links de reset,
  mantém a atual, avisa por e-mail).
- **Conta → Suporte**: contato por `SUPPORT_WHATSAPP` (DDI+DDD, só
  números) e/ou `SUPPORT_EMAIL` nas env vars, com FAQ curta. Sem
  configuração, mostra só a FAQ e avisa que o contato não foi configurado.

Loja pública do comprador (sem cadastro):

- **Favoritos** ♡ nos produtos, salvos no navegador (`localStorage`, por
  loja) com filtro "Favoritos (n)".
- **Destaques** ⭐: o vendedor marca no cadastro/edição do produto.
  Limite por plano efetivo: **Grátis 1, Pro 5, Loja ilimitado** (plano
  vencido vale o limite do Grátis para marcar novos; destaques já
  marcados continuam visíveis). Seção "Destaques" no topo da vitrine.
- **Oferta do dia** 🔥: preço promocional menor que o normal, com
  validade de até 30 dias. A vitrine mostra preço antigo riscado e
  contagem regressiva; **o servidor cobra o preço promocional só enquanto
  válido** e volta ao normal sozinho após vencer.
- **Ordenação**: destaques (padrão), mais recentes, mais buscados, menor
  e maior preço (`?sort=featured|recent|views|price_asc|price_desc`).
- **Mais buscados**: contador de visualizações por produto quando o card
  aparece na tela; o mesmo IP só conta 1 vez por produto por hora
  (anti-inflação, chave como hash, sem dado pessoal). Eventos PostHog
  novos, sem PII: `favorite_added`, `favorite_removed`, `product_viewed`
  (só quando a visualização contou).


## Fornecedores (plano Loja) e chat com o comprador

**🏭 Fornecedores — benefício exclusivo do plano Loja (R$ 59,90/mês).**
Lista de fornecedores de gift cards organizada por região — Brasil (23),
EUA/globais (37), Europa (23) e China/Ásia (3), 86 no total — extraída
dos fatos (nome + site comercial) do PDF enviado pelo Pedro em
2026-12-13, material de 2020. Os 23 **destaques ⭐** são os melhores
avaliados no material e/ou distribuidores/atacado, onde a revenda
costuma sair mais barata; nenhum preço constava na fonte, então nenhum
preço é prometido. A lista vive **só no servidor**
([src/suppliers.js](src/suppliers.js)) e `GET /api/suppliers` barra
Grátis, Pro e Loja vencido com 403 + convite de upgrade, sem vazar
nenhum fornecedor. Na tela há busca, filtro "só destaques" e aviso
honesto: lista de referência antiga, conferir reputação/região/moeda
antes de comprar, LootLoja não garante fornecedor de terceiros, nunca
pagar adiantado sem verificar. Links de afiliado/rastreamento do PDF
foram limpos para o endereço direto. ⚠️ O PDF trazia aviso de copyright
do autor: só fatos foram extraídos (nome/site), nenhum texto copiado —
vale o Pedro confirmar que pode usar a lista comercialmente ou, melhor,
ir substituindo pelos fornecedores que ele mesmo testar.

**💬 Chat vendedor ↔ comprador** (todos os planos):

- Comprador **sem cadastro** abre conversa na loja pública (nome +
  mensagem, honeypot + rate limit) e recebe o link `/chat/<token>` para
  voltar; o token também fica salvo no navegador dele. Quem comprou
  conversa direto na **página do pedido** (uma conversa por pedido,
  reutilizada). Só o hash do token fica no banco.
- Vendedor responde no menu **Chat**, com **badge de não lidas**,
  conversas ordenadas pela última mensagem e polling leve (15s) dos
  dois lados — sem websocket pago.
- Não lidas dos dois lados por marcador de leitura; abrir a conversa
  marca como lida. Mensagens de texto até 1000 caracteres, sem upload;
  links http/https clicáveis com `rel="noopener noreferrer nofollow"`.
- Aviso anti-golpe fixo nos dois lados: nunca pagar fora do Pix oficial
  da loja, nunca passar senha/código. E-mail/WhatsApp do comprador não
  são expostos no chat.
- Moderação mínima: vendedor **bloqueia/desbloqueia** a conversa;
  comprador **denuncia** com motivo e o admin vê/resolve em
  **Admin → Denúncias** (`chat_reports`, com RLS).
- Isolamento por loja em todos os endpoints do vendedor (testado);
  tabelas `chat_conversations`/`chat_messages`/`chat_reports` com
  migração idempotente SQLite + Postgres e RLS. Mensagens com máscara
  `ph-mask` no PostHog, token de chat removido dos eventos e
  `chat_started` sem conteúdo nem PII.

## Compra protegida (escrow manual — piloto)

Para o vendedor não "passar a perna" no comprador: loja que ativa a
**compra protegida** (opt-in em **Conta → Pix da loja**, com chave Pix de
repasse cadastrada) vende com o valor **retido pela plataforma**. Loja sem
opt-in continua exatamente como antes: Pix direto ao vendedor, sem comissão.

**Comissão:** `PLATFORM_FEE_PERCENT` (padrão **10%**, aceita decimal com
ponto ou vírgula, teto de segurança 50%). É mostrada ao vendedor antes de
ativar (com exemplo em R$) e no resumo de cada venda. O comprador paga o
preço do produto; a comissão sai do repasse: venda de R$ 100,00 → vendedor
recebe R$ 90,00, plataforma retém R$ 10,00. Percentual, comissão e líquido
são calculados **no servidor** e congelados no pedido na criação.

**Fluxo e estados** (`orders.payment_mode='protected'` +
`protected_status`, separados do fluxo direto):

1. `awaiting_platform_confirmation` — comprador paga Pix para a conta da
   **plataforma** (reusa `PIX_KEY`/`PIX_RECEIVER_NAME`/`PIX_RECEIVER_CITY`,
   as mesmas do Pix manual de assinatura). Código **não** é entregue ainda
   e o vendedor não consegue confirmar/cancelar esse pedido.
2. Admin confere valor/txid no banco e confirma em
   **Admin → Repasses / Protegida** → código sai do estoque em transação e
   aparece para o comprador (`delivered_awaiting_confirmation`), com
   `release_at` = entrega + **48h**.
3. Comprador toca em **"Recebi e funcionou"** na página do pedido →
   `release_ready` na hora. Sem confirmação e sem disputa, a liberação é
   **automática após 48h** (verificação preguiçosa nas leituras: página do
   pedido, pedidos/carteira do vendedor e fila do admin — sem cron).
4. **Disputa** (`disputed`): comprador abre com motivo (e chave Pix de
   reembolso opcional) antes da liberação; o repasse **congela**. Admin
   decide **liberar repasse** (`release_ready`) ou **reembolsar**
   (`refunded`). O chat da loja continua disponível para conversar.
5. `release_ready` entra na **fila de repasse** com o líquido e a chave Pix
   de repasse da loja (snapshot do pedido) para copiar. Admin faz o Pix
   manualmente e marca **repasse feito** (`paid_out`, com data/valor no
   registro). Prazo prometido na tela: **repasse em até 2 dias úteis após
   a liberação**. Antes da confirmação, admin também pode recusar/cancelar
   (`canceled`) ou reembolsar (ex.: estoque zerado depois do pagamento).

**Telas:** vitrine mostra o selo 🛡️ e avisa que o pagamento vai para o
LootLoja retido; página do pedido mostra estado, prazo de liberação,
botões de confirmar/disputar; **Carteira** do vendedor mostra a receber
(retido), liberado para repasse, já repassado e comissões pagas;
**Pedidos/Minhas vendas** mostram líquido e comissão por venda. Admin vê
totais (retido, a repassar, comissões retidas/a reter, disputas) e as
filas de confirmação, disputas, repasses, aguardando comprador e
concluídos recentes.

**Segurança:** só `ADMIN_EMAILS` confirma pagamento, marca repasse/reembolso
e decide disputa (403 testado); comprador só age no próprio pedido pelo
token; código só entrega após confirmação da plataforma; confirmar,
repassar, reembolsar e decidir são **idempotentes** (repetir não entrega
outro código nem duplica valor); toda transição vai para o `audit_log`.
Colunas novas em `stores`/`orders` (tabelas já com RLS no Postgres),
migrações idempotentes SQLite + Postgres, máscaras PostHog nas chaves Pix
e eventos sem PII (`protected_order_created`, `dispute_opened`).

**Piloto manual — o que o Pedro faz:**

1. Manter `PIX_KEY`/`PIX_RECEIVER_*` (conta da plataforma) e
   `ADMIN_EMAILS` configurados na Vercel; opcionalmente ajustar
   `PLATFORM_FEE_PERCENT` (sem ela, 10%).
2. Começar **pequeno**: 1–3 lojas de confiança, valores baixos, e conferir
   cada Pix no app do banco (valor + txid) antes de confirmar.
3. Todo dia olhar **Admin → Repasses / Protegida**: confirmar pagamentos,
   decidir disputas e fazer os repasses liberados em até 2 dias úteis,
   marcando cada um como feito só depois do Pix sair.
4. Não misturar o dinheiro retido com o seu: o que está na fila é dos
   vendedores/compradores até liberar. Guardar comprovantes dos repasses
   e reembolsos.
5. Avisar as lojas do piloto que é manual: confirmação e repasse dependem
   da conferência humana, não são instantâneos.

**Preparação para Asaas split (quando a conta sair):** o desenho já mapeia
1:1 — a cobrança do comprador vira uma cobrança Asaas com **split** para a
subconta/carteira do vendedor (líquido) e para a plataforma (comissão),
com a liberação do split segurada até a confirmação do comprador/48h
(escrow do Asaas) em vez do Pix manual + marcação no painel. Os estados
`awaiting_platform_confirmation → delivered_awaiting_confirmation →
release_ready/disputed → paid_out/refunded` continuam os mesmos; mudam só
quem move o dinheiro (webhook do Asaas confirma o pagamento no lugar do
clique do admin, e o repasse/reembolso vira chamada de API registrada nos
mesmos campos `payout_at`/`refunded_at`). Nada disso está ligado agora:
sem conta Asaas aprovada e teste em sandbox, o piloto é 100% manual.


## Monitoramento com PostHog (analytics, erros e sessão)

O PostHog já está instalado no código, **desligado até ter chave**. Sem
`POSTHOG_KEY`, nenhum script externo é carregado e o app funciona
exatamente como antes.

Para ligar (uma vez, ~5 min):

1. Criar conta/projeto grátis em https://posthog.com, escolhendo a região
   **US** ou **EU** (não dá para trocar depois sem criar outro projeto).
2. Nas configurações do projeto, copiar a **Project API Key** (começa com
   `phc_`). Ela é pública por design — vai para o navegador e não dá
   acesso de leitura. **Nunca** usar uma Personal API Key (`phx_...`) aqui.
3. Na Vercel, em **Project Settings > Environment Variables**, cadastrar
   `POSTHOG_KEY` = a chave `phc_...` e `POSTHOG_HOST` =
   `https://us.i.posthog.com` (ou `https://eu.i.posthog.com` se o projeto
   for EU). Depois fazer **redeploy** para as variáveis valerem.
4. Abrir o app, navegar um pouco e conferir os eventos chegando no
   PostHog (Activity/Events). No painel do PostHog, vale ativar
   **Session Replay** e **Error Tracking** nas configurações do projeto e
   colocar um **limite de cobrança** (billing limit) para nunca passar do
   plano grátis sem querer.

O que é medido (funil, sem dado pessoal): `landing_viewed`,
`signup_started`, `signup_completed`, `login_completed`,
`product_created`, `store_link_copied`, `store_viewed`,
`checkout_started`, `order_created`, `plan_checkout_started` e
`payment_request_created` — só com IDs internos, slug público da loja,
plano e valores. Usuário logado é identificado só como `user_<id>` +
`store_id` (sem e-mail/nome) e o `reset` acontece no logout. Erros do
navegador são capturados automaticamente (`capture_exceptions`).

Privacidade (LGPD): autocapture e pageview automáticos ficam
**desligados** (só eventos manuais); na gravação de sessão, **todos os
inputs são mascarados** (`maskAllInputs`), textos sensíveis usam
`.ph-mask`/`data-ph-mask` e áreas com chave Pix, QR Code e código
entregue usam `.ph-no-capture` (fora da gravação). A rede da gravação não
captura URL/headers/corpo, **Do Not Track é respeitado** e um
`before_send` remove token de pedido (`/pedido/<token>`), token de reset,
query/hash e e-mails de qualquer evento antes do envio. Senha, chave Pix
e código de estoque nunca são enviados em evento nenhum. Ainda assim,
como há gravação de sessão, o certo é avisar os usuários nos Termos/
Política de Privacidade quando o PostHog for ligado de verdade.

## Ligar o dinheiro de verdade (depois)

1. **Conta no Asaas aprovada**, em nome de recebedor elegível (maior de
   idade ou empresa). A chave entra **só pela tela segura da Vercel —
   nunca pelo chat**. Ordem segura: sandbox → testar assinatura/webhook →
   primeira cobrança real pequena → divulgar.
2. **Webhook no Asaas:** cadastrar `https://SEU-APP/webhooks/asaas` e o
   mesmo token em `ASAAS_WEBHOOK_TOKEN`.
3. **E-mail transacional** (ex.: Resend): `RESEND_API_KEY` + `EMAIL_FROM`
   com domínio verificado. Sem isso, e-mails ficam na outbox do banco.
4. **Domínio próprio** (opcional no começo) apontando para a Vercel.
5. **Monitoramento:** PostHog (ver seção própria acima) para funil/erros/
   sessão e um monitor gratuito (ex.: UptimeRobot) em `/health` para uptime.
   Também ajuda a manter o Supabase acordado, mas não substitui uso real.

Isso não exige abrir CNPJ/empresa agora; formalização é uma decisão
separada. E nada aqui promete renda: os preços dos planos são hipótese até
vendedores reais pagarem.

## Segurança (auditoria dos 20 itens, 2026-12-12)

- **Segredos só no servidor**: `DATABASE_URL`, `ASAAS_API_KEY`,
  `ASAAS_WEBHOOK_TOKEN`, `RESEND_API_KEY`, `PIX_KEY` e `ADMIN_EMAILS` vivem
  em variáveis de ambiente; o front só recebe a chave pública do PostHog
  (`phc_...`, pública por design) via `/api/public-config`. `.env*` fora do
  Git (só `.env.example` com placeholders). Nenhuma chave anon/public do
  Supabase é usada: o banco só é acessado pelo servidor.
- **RLS** ligado em todas as tabelas do Postgres, sem policies públicas; o
  isolamento entre lojas é o filtro `store_id` em toda consulta do servidor.
- **Senhas** com scrypt + salt aleatório; tokens de sessão/reset/pedido
  guardados só como hash SHA-256. Cookie de sessão `HttpOnly`, `SameSite=Lax`,
  `Secure` em produção, 30 dias. Toda autorização é conferida no servidor.
- **Rate limit no banco** (`rate_limit_events`, chave como hash) para login,
  cadastro, recuperação de senha e pedidos públicos — vale entre instâncias
  serverless. **Honeypot** invisível nos formulários públicos de cadastro,
  recuperação e compra.
- **Queries parametrizadas** em tudo; validação de tipo/tamanho/formato no
  servidor; endpoints só aceitam campos permitidos (sem mass assignment);
  respostas de API enxutas, sem hash de senha/token; erros sem stack trace e
  logs sem senha/token/chave Pix/código.
- **Upload de imagem** só data URL jpeg/png/webp até 400 KB com magic bytes
  conferidos. **Security headers** (CSP compatível com PostHog, nosniff,
  frame-ancestors, Referrer-Policy, Permissions-Policy, HSTS) no servidor e
  no `vercel.json`. HTTPS é forçado pela Vercel.
- **Webhook do Asaas** exige `ASAAS_WEBHOOK_TOKEN` em produção/com Asaas
  real; só o mock local dispensa.
- **Códigos de estoque em repouso**: ficam em texto no banco porque precisam
  ser entregues ao comprador exatamente como foram cadastrados. Proteções
  atuais: acesso só pelo servidor, RLS sem policy pública, máscara no
  PostHog e nunca aparecem em log/resposta pública antes da entrega.
  Evolução futura: criptografia em envelope com chave fora do banco.
- **Dependências**: só `pg` e `qrcode-generator`, do registro oficial npm,
  versões travadas no `package-lock.json` com integrity hash.


## Estrutura

```
api/index.js     entrypoint serverless da Vercel (exporta o handler)
vercel.json      rewrites /api/*, /health, /webhooks/*, /loja/*, /pedido/*, /chat/* -> função
src/server.js    handler HTTP, API, webhook, regras de plano (listen só local)
src/db.js        banco: Postgres (DATABASE_URL) ou SQLite local, mesma API
src/auth.js      senha (scrypt), tokens, slug
src/asaas.js     cliente Asaas (mock sem chave; sandbox/produção por env)
src/pix.js       Pix manual: BR Code copia-e-cola, QR SVG, admins
src/email.js     templates + outbox (+ envio via Resend se configurado)
src/analytics.js configuração pública do PostHog (POSTHOG_KEY/HOST)
src/suppliers.js lista de fornecedores (só servidor; plano Loja)
public/          telas (painel, loja /loja, pedido /pedido, chat /chat) — CDN na Vercel
public/analytics.js  carrega o PostHog (só com chave) com máscaras de privacidade
schema.sql       schema Postgres idempotente p/ colar no SQL Editor
scripts/         backup/restauração do SQLite local (plano B/dev)
tests/test.js    suíte de ponta a ponta (SQLite ou TEST_DATABASE_URL)
Dockerfile       imagem do plano B (Render/VPS)
render.yaml      blueprint do plano B no Render
.env.example     variáveis (só placeholders — nenhum segredo real)
```

## Legal, privacidade e acessibilidade (checklist pré-lançamento)

- Páginas públicas `/privacidade`, `/termos` e `/reembolso`, linkadas no
  rodapé de app, loja, pedido, chat e 404, e no aceite do cadastro/checkout.
  Textos descrevem a operação atual: Pix manual, compra protegida manual com
  comissão de 10%, disputa/reembolso, responsabilidades do vendedor e direitos
  de imagem/marca. Sem CNPJ inventado: `LEGAL_OPERATOR_NAME` e
  `LEGAL_OPERATOR_ID` só devem ser preenchidos após formalização confirmada;
  `PRIVACY_CONTACT_EMAIL` define o canal LGPD (fallback: suporte/e-mail oficial).
- Consentimento: PostHog (equivalente ao Google Analytics neste projeto) só
  busca configuração e carrega após aceite explícito no banner. Recusar não
  bloqueia o site; a escolha pode ser mudada em “Privacidade e cookies” no
  rodapé, e revogar desliga captura/gravação e limpa chaves locais do PostHog.
  Cookie de sessão é essencial e explicado separadamente.
- Formulários com finalidade curta, coleta mínima e aceite de Termos/Privacidade
  no cadastro registrado com versão (`2026-12-13`) e data em `users`.
- Exclusão LGPD em Conta → Segurança, com senha + confirmação digitada:
  loja sai do ar, pessoa/loja/clientes/chat são anonimizados ou apagados e só
  registros financeiros/auditoria mínimos permanecem. Compra protegida pendente
  bloqueia a exclusão até resolver repasse/disputa. Comprador solicita pelo
  canal de contato das páginas legais.
- Acessibilidade: `lang="pt-BR"`, skip link, alt em imagens/QR, labels e
  aria-labels, foco visível, abas navegáveis por setas/Home/End, contraste
  reforçado nos textos secundários, botões com nomes claros e alvos de toque
  de pelo menos 44px nos controles principais.
- Promessas/depoimentos: landing e planos só anunciam recursos existentes;
  não há depoimento publicado sem ser real e autorizado. Vendedor deve usar
  apenas imagens/marcas que tem direito de publicar.
