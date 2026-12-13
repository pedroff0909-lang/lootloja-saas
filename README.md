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
npm test        # suíte completa contra SQLite descartável (41 verificações)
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

## Loja pública do vendedor

Cada loja tem uma página pública em **`/loja/<slug>`** (link visível no
painel, com copiar/compartilhar no WhatsApp). O vendedor configura a
**chave Pix da loja** em **Config.** (chave, nome e cidade do recebedor);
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
5. **Monitoramento:** monitor gratuito (ex.: UptimeRobot) em `/health`.
   Também ajuda a manter o Supabase acordado, mas não substitui uso real.

Isso não exige abrir CNPJ/empresa agora; formalização é uma decisão
separada. E nada aqui promete renda: os preços dos planos são hipótese até
vendedores reais pagarem.

## Estrutura

```
api/index.js     entrypoint serverless da Vercel (exporta o handler)
vercel.json      rewrites /api/*, /health, /webhooks/*, /loja/*, /pedido/* -> função
src/server.js    handler HTTP, API, webhook, regras de plano (listen só local)
src/db.js        banco: Postgres (DATABASE_URL) ou SQLite local, mesma API
src/auth.js      senha (scrypt), tokens, slug
src/asaas.js     cliente Asaas (mock sem chave; sandbox/produção por env)
src/pix.js       Pix manual: BR Code copia-e-cola, QR SVG, admins
src/email.js     templates + outbox (+ envio via Resend se configurado)
public/          telas (painel, loja pública /loja, pedido /pedido) — CDN na Vercel
schema.sql       schema Postgres idempotente p/ colar no SQL Editor
scripts/         backup/restauração do SQLite local (plano B/dev)
tests/test.js    suíte de ponta a ponta (SQLite ou TEST_DATABASE_URL)
Dockerfile       imagem do plano B (Render/VPS)
render.yaml      blueprint do plano B no Render
.env.example     variáveis (só placeholders — nenhum segredo real)
```
