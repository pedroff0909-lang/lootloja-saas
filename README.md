# LootLoja — base de produção do SaaS 🎮

SaaS para vendedores de jogos: cada vendedor cria a conta, ganha a própria loja,
cadastra produtos e códigos, recebe pedidos com entrega automática e assina
um plano mensal (Grátis / Pro R$ 29,90 / Loja R$ 59,90 — preços ainda como hipótese).

> **Situação honesta:** o código está pronto e testado localmente, mas **ainda não
> está cobrando ninguém**. Sem a chave do Asaas, o pagamento roda em **mock**
> (simulação local). Cobrança real só depois da conta aprovada e dos testes em sandbox.

## Como rodar (local, grátis)

Pré-requisito: Node.js 22 ou mais novo. Não precisa instalar dependências.

```bash
cd lootloja-saas
npm start
# abra http://localhost:3000
```

## Como testar

```bash
npm run check   # sintaxe de todos os arquivos JS
npm test        # sobe o servidor e exercita tudo de ponta a ponta
```

O teste prova: cadastro, login, isolamento entre lojas (usuário B não acessa
dados da loja A), limite de 5 produtos do plano Grátis, entrega automática de
código, checkout mock, webhook liberando o plano Pro, webhook repetido sem
efeito duplicado, recuperação de senha com e-mail na outbox, `/health` e
backup + restauração conferidos.

Backup e restauração manuais:

```bash
npm run backup                          # gera backups/lootloja-<data>.db
npm run restore -- backups/arquivo.db   # restaura (pare o servidor antes)
```

## As 13 peças — onde cada uma está

| # | Peça | Estado |
|---|---|---|
| 1 | Servidor 24h | Código pronto: `src/server.js` + `Dockerfile` com healthcheck. Falta contratar/ativar a hospedagem. |
| 2 | Domínio | Documentado abaixo. Falta escolher/comprar. |
| 3 | Banco de dados | SQLite local (`data/lootloja.db`) + `schema.sql` Postgres/Supabase multi-tenant para produção. |
| 4 | Login | Pronto: cadastro, login, logout, recuperação de senha com token de 1h, senha com hash scrypt, cookie httpOnly. |
| 5 | Permissões/isolamento | Pronto e testado: toda consulta é filtrada pela loja do usuário logado; RLS no `schema.sql`. |
| 6 | API | Pronta: REST para auth, loja, produtos, códigos, clientes, pedidos e assinatura, com validação. |
| 7 | Gateway (Asaas) | Cliente pronto (`src/asaas.js`), mock sem chave. Falta a conta aprovada + chave em sandbox, depois produção. |
| 8 | Webhook | Pronto e testado: token de verificação, idempotência, libera/rebaixa plano. Falta cadastrar a URL no Asaas. |
| 9 | Assinatura mensal | Pronta: planos, limites, status ativa/pendente/atrasada, tolerância de 5 dias e rebaixamento, cancelamento. |
| 10 | E-mail transacional | Fila/outbox + templates pt-BR prontos. Sem provedor, ficam na outbox; com `RESEND_API_KEY` + `EMAIL_FROM`, envia de verdade. |
| 11 | Cofre de segredos | `.env.example` só com placeholders, `.gitignore` protegendo `.env`/banco/backups, segredos só por variável de ambiente. |
| 12 | Monitoramento | `/health` + logs estruturados em JSON. Falta ligar um vigia externo (abaixo). |
| 13 | Backup | Scripts de backup/restauração testados. Falta agendar a rotina noturna na hospedagem. |

## Ligar de verdade — o que só o Pedro pode fazer

1. **Conta no Asaas aprovada**, em nome de recebedor elegível (maior de idade ou
   empresa). Sem isso, nenhuma cobrança real acontece. A chave de API entra
   **só pela tela segura/cofre da hospedagem — nunca pelo chat**.
2. **Hospedagem 24h** (ex.: Fly.io, Render, Railway ou VPS): publicar o
   `Dockerfile`, com volume persistente para `/app/data` e as variáveis do
   `.env.example` no cofre de segredos da plataforma.
3. **Domínio** (opcional no começo, recomendado para confiança): comprar algo
   como `lootloja.com.br` e apontar o DNS para a hospedagem (registro `A`/`CNAME`
   conforme a plataforma pedir). A hospedagem emite o HTTPS (cadeado) — confira
   se o certificado está ativo antes de divulgar o link.
4. **Webhook no Asaas**: cadastrar `https://SEU-DOMINIO/webhooks/asaas` no painel
   e colocar o mesmo token em `ASAAS_WEBHOOK_TOKEN`.
5. **Provedor de e-mail** (ex.: Resend): criar conta, verificar o domínio e
   preencher `RESEND_API_KEY` + `EMAIL_FROM`.
6. **Monitoramento**: criar um monitor gratuito (ex.: UptimeRobot) apontando
   para `https://SEU-DOMINIO/health`, com alerta no seu celular/e-mail.
7. **Backup noturno**: agendar `npm run backup` todo dia (cron da hospedagem ou
   do servidor), guardar cópia fora do servidor e testar a restauração de tempos
   em tempos. Exemplo de cron: `0 3 * * * cd /app && node scripts/backup.js`

Ordem segura para o dinheiro: **sandbox do Asaas → testar assinatura e webhook →
primeira cobrança real pequena com você mesmo → só então divulgar.**

Isso não exige abrir CNPJ/empresa agora; formalização é uma decisão separada,
para tomar com calma se o negócio crescer. E nada aqui promete renda: os preços
dos planos são hipótese até vendedores reais pagarem.

## Estrutura

```
src/server.js    servidor HTTP, API, webhook, regras de plano
src/db.js        banco SQLite local + tabelas + planos
src/auth.js      senha (scrypt), tokens, slug
src/asaas.js     cliente Asaas (mock sem chave; sandbox/produção por env)
src/email.js     templates + outbox (+ envio via Resend se configurado)
public/          tela mínima (cadastro, login, produtos, planos)
scripts/         backup.js e restore.js
tests/test.js    teste de ponta a ponta (npm test)
schema.sql       Postgres/Supabase de produção com RLS
Dockerfile       imagem para hospedagem 24h
.env.example     variáveis (só placeholders — nenhum segredo real)
```
