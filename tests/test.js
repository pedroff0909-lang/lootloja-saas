'use strict';
// Teste de ponta a ponta local: sobe o servidor numa porta temporária com banco descartável
// e exercita cadastro, login, isolamento A/B, limite do Grátis, checkout mock,
// webhook (2x, idempotente), recuperação de senha, /health, backup e restauração.
//
// Padrão: SQLite descartável. Para rodar a MESMA suíte contra um Postgres
// real (ex.: um banco de teste local ou um projeto Supabase descartável):
//   TEST_DATABASE_URL=postgres://usuario:senha@localhost:5432/lootloja_teste npm test
// Nesse modo o teste de backup/restauração de arquivo é pulado (backup de
// Postgres é pelo provedor/pg_dump). ATENÇÃO: use um banco descartável —
// a suíte cria usuários/lojas de teste nele.
const assert = require('node:assert');
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lootloja-test-'));
const dbPath = path.join(tmp, 'test.db');
const port = 3400 + Math.floor(Math.random() * 500);
const base = `http://127.0.0.1:${port}`;
let passed = 0;
function ok(name) { passed++; console.log(`  ✓ ${name}`); }

function client(baseUrl = base) {
  let cookie = '';
  return async (pathname, options = {}) => {
    const res = await fetch(baseUrl + pathname, {
      ...options,
      headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...(options.headers || {}) },
    });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0];
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
  };
}
const post = (body) => ({ method: 'POST', body: JSON.stringify(body) });
// Sufixo único por execução: permite rodar a suíte de novo no mesmo Postgres
// de teste sem colidir com os usuários da execução anterior.
const run = Date.now().toString(36);
const ANA = `ana-${run}@teste.com`; const BETO = `beto-${run}@teste.com`; const CLIENTE = `cliente-${run}@teste.com`;

async function main() {
  const testDatabaseUrl = process.env.TEST_DATABASE_URL || '';
  const server = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], {
    env: { ...process.env, PORT: String(port), DB_PATH: dbPath, DATABASE_URL: testDatabaseUrl, NODE_ENV: 'test', ASAAS_API_KEY: '', ASAAS_WEBHOOK_TOKEN: 'token-de-teste' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  server.stdout.on('data', (d) => { serverLog += d; });
  server.stderr.on('data', (d) => { serverLog += d; });
  try {
    for (let i = 0; i < 50; i++) {
      try { const r = await fetch(`${base}/health`); if (r.ok) break; } catch { /* subindo */ }
      await new Promise((r) => setTimeout(r, 200));
    }
    const health = await (await fetch(`${base}/health`)).json();
    assert.strictEqual(health.ok, true); assert.strictEqual(health.paymentMode, 'mock');
    assert.strictEqual(health.database, testDatabaseUrl ? 'postgres' : 'sqlite');
    ok(`/health OK em modo mock (sem cobrança real), banco=${health.database}`);

    const a = client(); const b = client();
    let r = await a('/api/auth/register', post({ name: 'Ana', storeName: 'Loja da Ana', email: ANA, password: 'senha12345' }));
    assert.strictEqual(r.status, 201, JSON.stringify(r.data)); ok('cadastro A cria conta + loja + plano Grátis');
    r = await b('/api/auth/register', post({ name: 'Beto', storeName: 'Loja do Beto', email: BETO, password: 'senha12345' }));
    assert.strictEqual(r.status, 201); ok('cadastro B cria conta + loja');

    r = await a('/api/products', post({ name: 'Conta King Legacy', priceCents: 4990 }));
    assert.strictEqual(r.status, 201);
    const productA = r.data.product.id;
    r = await a(`/api/products/${productA}/codes`, post({ codes: ['CODIGO-SECRETO-1'] }));
    assert.strictEqual(r.data.added, 1); ok('A cadastra produto e código de estoque');

    r = await b(`/api/products/${productA}`);
    assert.strictEqual(r.status, 404, 'B não pode ver produto de A');
    r = await b('/api/products');
    assert.strictEqual(r.data.products.length, 0);
    r = await b('/api/orders', post({ productId: productA }));
    assert.strictEqual(r.status, 404);
    ok('ISOLAMENTO: usuário B não acessa produto/pedido da loja A');

    // Cadastro completo: descrição, categoria, imagem e estoque em linhas.
    const tinyJpeg = 'data:image/jpeg;base64,' + Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]).toString('base64');
    r = await a('/api/products', post({
      name: 'Robux 800', priceCents: 3990, category: 'Roblox',
      description: '800 Robux entregues por código, na hora.',
      imageData: tinyJpeg,
      codes: 'ROBUX-001\nROBUX-002\n\nROBUX-003\nROBUX-001',
    }));
    assert.strictEqual(r.status, 201, JSON.stringify(r.data));
    const productFull = r.data.product.id;
    assert.strictEqual(r.data.product.category, 'Roblox');
    assert.strictEqual(r.data.product.description, '800 Robux entregues por código, na hora.');
    assert.strictEqual(r.data.product.image_data, tinyJpeg);
    assert.strictEqual(Number(r.data.product.stock_available), 3, 'códigos por linha, sem duplicar');
    ok('produto completo: descrição, categoria, imagem e estoque por linhas');

    r = await a('/api/products', post({ name: 'Foto falsa', priceCents: 100, imageData: 'data:image/jpeg;base64,SGVsbG8=' }));
    assert.strictEqual(r.status, 400, 'assinatura da imagem é conferida');
    r = await a('/api/products', post({ name: 'Foto executável', priceCents: 100, imageData: 'data:text/html;base64,PHNjcmlwdD4=' }));
    assert.strictEqual(r.status, 400, 'só jpeg/png/webp');
    const bigJpeg = 'data:image/jpeg;base64,' + Buffer.concat(
      [Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(401 * 1024)]).toString('base64');
    r = await a('/api/products', post({ name: 'Foto gigante', priceCents: 100, imageData: bigJpeg }));
    assert.strictEqual(r.status, 400, 'imagem acima de 400 KB é recusada');
    assert.match(r.data.error, /400 KB/);
    r = await a('/api/products', post({ name: 'URL ruim', priceCents: 100, imageUrl: 'javascript:alert(1)' }));
    assert.strictEqual(r.status, 400, 'URL de imagem só http/https');
    ok('imagem inválida, grande ou URL perigosa são recusadas');

    // Edição + mais estoque depois.
    r = await a(`/api/products/${productFull}`, { method: 'PATCH', body: JSON.stringify({
      name: 'Robux 800 — promoção', priceCents: 3490, category: 'Roblox',
      description: 'Descrição nova.', imageUrl: 'https://exemplo.com/robux.jpg', imageData: null }) });
    assert.strictEqual(r.status, 200, JSON.stringify(r.data));
    assert.strictEqual(r.data.product.name, 'Robux 800 — promoção');
    assert.strictEqual(r.data.product.price_cents, 3490);
    assert.strictEqual(r.data.product.image_data, null);
    assert.strictEqual(r.data.product.image_url, 'https://exemplo.com/robux.jpg');
    r = await a(`/api/products/${productFull}/codes`, post({ codes: 'ROBUX-004\nROBUX-005' }));
    assert.strictEqual(r.status, 201); assert.strictEqual(r.data.added, 2);
    assert.strictEqual(r.data.stockAvailable, 5);
    r = await a('/api/products');
    const listed = r.data.products.find((x) => x.id === productFull);
    assert.strictEqual(Number(listed.stock_available), 5);
    assert.strictEqual(listed.category, 'Roblox');
    ok('editar produto e adicionar mais códigos atualiza o estoque');

    // Pausar/reativar e isolamento na edição/estoque/exclusão.
    r = await b(`/api/products/${productFull}`, { method: 'PATCH', body: JSON.stringify({ name: 'Hackeado' }) });
    assert.strictEqual(r.status, 404, 'B não edita produto de A');
    r = await b(`/api/products/${productFull}/codes`, post({ codes: ['CODIGO-DO-BETO'] }));
    assert.strictEqual(r.status, 404, 'B não coloca estoque no produto de A');
    r = await b(`/api/products/${productFull}`, { method: 'DELETE' });
    assert.strictEqual(r.status, 404, 'B não exclui produto de A');
    r = await a(`/api/products/${productFull}`, { method: 'PATCH', body: JSON.stringify({ active: false }) });
    assert.strictEqual(r.status, 200);
    assert.ok(r.data.product.active === false || r.data.product.active === 0);
    r = await a(`/api/products/${productFull}`, { method: 'PATCH', body: JSON.stringify({ active: true }) });
    assert.strictEqual(r.status, 200);
    assert.ok(r.data.product.active === true || r.data.product.active === 1);
    ok('ISOLAMENTO na edição/estoque/exclusão + pausar e reativar');

    for (let i = 3; i <= 5; i++) {
      r = await a('/api/products', post({ name: `Produto ${i}`, priceCents: 1000 }));
      assert.strictEqual(r.status, 201);
    }
    r = await a('/api/products', post({ name: 'Produto 6', priceCents: 1000 }));
    assert.strictEqual(r.status, 403); assert.match(r.data.error, /Limite do plano/);
    ok('limite do plano Grátis barra o 6º produto');

    r = await a('/api/orders', post({ productId: productA, customerName: 'Cliente', customerEmail: CLIENTE }));
    assert.strictEqual(r.status, 201); assert.strictEqual(r.data.order.delivered_code, 'CODIGO-SECRETO-1');
    ok('pedido entrega código do estoque automaticamente');

    r = await a('/api/subscription/checkout', post({ plan: 'pro' }));
    assert.strictEqual(r.status, 201); assert.strictEqual(r.data.mode, 'mock');
    const providerPaymentId = r.data.payment.providerPaymentId;
    ok('checkout mock cria cobrança pendente sem cobrar de verdade');

    const webhook = { id: `evt_teste_${run}`, event: 'PAYMENT_CONFIRMED', payment: { id: providerPaymentId, value: 29.90 } };
    let w = await fetch(`${base}/webhooks/asaas`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'asaas-access-token': 'token-de-teste' }, body: JSON.stringify(webhook) });
    assert.strictEqual(w.status, 200); assert.strictEqual((await w.json()).duplicate, false);
    r = await a('/api/me');
    assert.strictEqual(r.data.subscription.plan, 'pro'); assert.strictEqual(r.data.subscription.status, 'active');
    ok('webhook de pagamento confirmado libera o plano Pro');

    w = await fetch(`${base}/webhooks/asaas`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'asaas-access-token': 'token-de-teste' }, body: JSON.stringify(webhook) });
    assert.strictEqual((await w.json()).duplicate, true);
    r = await a('/api/subscription');
    assert.strictEqual(r.data.payments.filter((p) => p.status === 'confirmed').length, 1);
    ok('webhook repetido é idempotente (não libera/registra duas vezes)');

    w = await fetch(`${base}/webhooks/asaas`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'asaas-access-token': 'errado' }, body: JSON.stringify(webhook) });
    assert.strictEqual(w.status, 401); ok('webhook com token errado é recusado');

    r = await a('/api/products', post({ name: 'Produto 6', priceCents: 1000 }));
    assert.strictEqual(r.status, 201); ok('após upgrade Pro, limite maior libera novo produto');

    r = await a('/api/products', post({ name: 'Produto temporário', priceCents: 500 }));
    const tempProduct = r.data.product.id;
    r = await a(`/api/products/${tempProduct}`, { method: 'DELETE' });
    assert.strictEqual(r.status, 200); assert.strictEqual(r.data.deleted, true);
    r = await a(`/api/products/${tempProduct}`);
    assert.strictEqual(r.status, 404, 'produto excluído some');
    r = await a(`/api/products/${productA}`, { method: 'DELETE' });
    assert.strictEqual(r.status, 200); assert.strictEqual(r.data.paused, true,
      'produto com pedido é pausado, não excluído');
    ok('excluir produto sem pedidos apaga; com pedidos, pausa mantendo histórico');

    const anon = client();
    r = await anon('/api/auth/login', post({ email: ANA, password: 'errada123' }));
    assert.strictEqual(r.status, 401);
    r = await anon('/api/auth/login', post({ email: ANA, password: 'senha12345' }));
    assert.strictEqual(r.status, 200); ok('login recusa senha errada e aceita a certa');

    r = await anon('/api/auth/forgot-password', post({ email: ANA }));
    assert.strictEqual(r.status, 200);
    r = await a('/api/dev/outbox');
    const resetEmail = r.data.emails.find((e) => e.template === 'password_reset');
    assert.ok(resetEmail, 'e-mail de recuperação na outbox');
    const token = resetEmail.body.match(/reset=([A-Za-z0-9_-]+)/)[1];
    r = await anon('/api/auth/reset-password', post({ token, password: 'novaSenha123' }));
    assert.strictEqual(r.status, 200);
    r = await anon('/api/auth/login', post({ email: ANA, password: 'novaSenha123' }));
    assert.strictEqual(r.status, 200);
    // Sessões antigas foram invalidadas na troca de senha; reloga para conferir a outbox.
    await a('/api/auth/login', post({ email: ANA, password: 'novaSenha123' }));
    const templates = new Set((await a('/api/dev/outbox')).data.emails.map((e) => e.template));
    for (const t of ['welcome', 'charge_created', 'payment_confirmed', 'password_reset']) {
      assert.ok(templates.has(t), `template ${t} na outbox`);
    }
    ok('recuperação de senha gera e-mail na outbox e troca a senha');

    // Backup -> restauração em cópia -> conferir dados (só SQLite; no
    // Postgres o backup é do provedor — Supabase/pg_dump).
    if (testDatabaseUrl) {
      console.log('  – backup/restauração de arquivo pulado no modo Postgres');
    } else {
    const backupPath = path.join(tmp, 'backup.db');
    const restoredPath = path.join(tmp, 'restaurado.db');
    const env = { ...process.env, DB_PATH: dbPath };
    const backupOut = JSON.parse(execFileSync(process.execPath,
      [path.join(__dirname, '..', 'scripts', 'backup.js'), backupPath], { env, encoding: 'utf8' }));
    assert.strictEqual(backupOut.ok, true); assert.ok(backupOut.users >= 2);
    const restoreOut = JSON.parse(execFileSync(process.execPath,
      [path.join(__dirname, '..', 'scripts', 'restore.js'), backupPath, restoredPath], { env, encoding: 'utf8' }));
    assert.strictEqual(restoreOut.ok, true);
    assert.strictEqual(restoreOut.counts.users, 2);
    assert.strictEqual(restoreOut.counts.stores, 2);
    assert.ok(restoreOut.counts.products >= 6);
    ok('backup gerado e restaurado em cópia com dados conferidos');
    }


    // ---------- Pix manual (segunda instância, mesma base, PIX_KEY fictícia) ----------
    const pixPort = port + 1000;
    const pixBase = `http://127.0.0.1:${pixPort}`;
    const ADMIN = `admin-${run}@teste.com`;
    const CARLA = `carla-${run}@teste.com`; const DAVI = `davi-${run}@teste.com`;
    const pixServer = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], {
      env: { ...process.env, PORT: String(pixPort), DB_PATH: dbPath, DATABASE_URL: testDatabaseUrl,
        NODE_ENV: 'test', ASAAS_API_KEY: '', PIX_KEY: 'chave-pix-ficticia@teste.com',
        PIX_RECEIVER_NAME: 'Pedro Teste', PIX_RECEIVER_CITY: 'Sao Paulo', ADMIN_EMAILS: ADMIN },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      for (let i = 0; i < 50; i++) {
        try { const r = await fetch(`${pixBase}/health`); if (r.ok) break; } catch { /* subindo */ }
        await new Promise((r) => setTimeout(r, 200));
      }
      const pixHealth = await (await fetch(`${pixBase}/health`)).json();
      assert.strictEqual(pixHealth.paymentMode, 'pix-manual');
      const admin = client(pixBase); const carla = client(pixBase); const davi = client(pixBase);
      r = await admin('/api/auth/register', post({ name: 'Admin', storeName: 'Loja Admin', email: ADMIN, password: 'senha12345' }));
      assert.strictEqual(r.status, 201);
      r = await carla('/api/auth/register', post({ name: 'Carla', storeName: 'Loja da Carla', email: CARLA, password: 'senha12345' }));
      assert.strictEqual(r.status, 201);
      r = await davi('/api/auth/register', post({ name: 'Davi', storeName: 'Loja do Davi', email: DAVI, password: 'senha12345' }));
      assert.strictEqual(r.status, 201);
      assert.strictEqual((await admin('/api/me')).data.isAdmin, true);
      assert.strictEqual((await carla('/api/me')).data.isAdmin, false);

      // Valor vem da tabela de planos, nunca do cliente (amountCents: 1 ignorado).
      r = await carla('/api/subscription/checkout', post({ plan: 'pro', amountCents: 1 }));
      assert.strictEqual(r.status, 201, JSON.stringify(r.data));
      assert.strictEqual(r.data.mode, 'pix-manual');
      assert.strictEqual(r.data.request.amountCents, 2990);
      assert.strictEqual(r.data.request.status, 'pending');
      assert.ok(r.data.brCode.includes('540529.90'), 'BR Code com valor do plano');
      assert.ok(r.data.brCode.includes(r.data.request.txid), 'BR Code com txid');
      assert.ok(r.data.brCode.includes('chave-pix-ficticia@teste.com'), 'BR Code com a chave');
      const { crc16 } = require('../src/pix');
      assert.strictEqual(r.data.brCode.slice(-4), crc16(r.data.brCode.slice(0, -4)), 'CRC16 válido');
      assert.ok(r.data.qrSvg.startsWith('<svg'), 'QR Code em SVG');
      const carlaRequestId = r.data.request.id; const carlaTxid = r.data.request.txid;
      ok('Pix manual cria solicitação com BR Code (valor + txid + CRC) e QR SVG');

      r = await carla('/api/subscription/checkout', post({ plan: 'pro' }));
      assert.strictEqual(r.status, 200); assert.strictEqual(r.data.reused, true);
      assert.strictEqual(r.data.request.id, carlaRequestId);
      assert.strictEqual(r.data.request.txid, carlaTxid);
      ok('checkout repetido reutiliza a solicitação pendente (não duplica)');

      r = await carla('/api/payment-requests');
      assert.strictEqual(r.data.requests.length, 1);
      r = await davi('/api/payment-requests');
      assert.strictEqual(r.data.requests.length, 0, 'Davi não vê solicitação da Carla');
      ok('ISOLAMENTO: vendedor só vê as próprias solicitações Pix');

      r = await carla('/api/admin/payment-requests');
      assert.strictEqual(r.status, 403);
      r = await carla(`/api/admin/payment-requests/${carlaRequestId}/approve`, post({}));
      assert.strictEqual(r.status, 403, 'vendedor não aprova o próprio pagamento');
      assert.strictEqual((await carla('/api/me')).data.subscription.plan, 'gratis');
      ok('não-admin recebe 403 na lista e na aprovação');

      r = await admin('/api/admin/payment-requests');
      assert.strictEqual(r.status, 200);
      const pending = r.data.requests.find((x) => x.id === carlaRequestId);
      assert.ok(pending && pending.storeName === 'Loja da Carla' && pending.amountCents === 2990);
      r = await admin(`/api/admin/payment-requests/${carlaRequestId}/approve`, post({}));
      assert.strictEqual(r.status, 200, JSON.stringify(r.data));
      r = await carla('/api/me');
      assert.strictEqual(r.data.subscription.plan, 'pro');
      assert.strictEqual(r.data.subscription.status, 'active');
      assert.ok(new Date(r.data.subscription.currentPeriodEnd) > new Date(Date.now() + 29 * 24 * 3600 * 1000));
      r = await admin(`/api/admin/payment-requests/${carlaRequestId}/approve`, post({}));
      assert.strictEqual(r.status, 409, 'decisão repetida é recusada');
      ok('admin aprova e o plano Pro libera por 30 dias');

      r = await davi('/api/subscription/checkout', post({ plan: 'loja' }));
      assert.strictEqual(r.status, 201); assert.strictEqual(r.data.request.amountCents, 5990);
      const daviRequestId = r.data.request.id;
      r = await admin(`/api/admin/payment-requests/${daviRequestId}/reject`, post({}));
      assert.strictEqual(r.status, 200);
      assert.strictEqual((await davi('/api/me')).data.subscription.plan, 'gratis');
      r = await davi('/api/payment-requests');
      assert.strictEqual(r.data.requests[0].status, 'rejected');
      ok('admin recusa e o plano NÃO libera');
    } finally {
      pixServer.kill('SIGTERM');
    }

    console.log(`\nTODOS OS TESTES PASSARAM (${passed} verificações)`);
  } catch (err) {
    console.error('\nFALHOU:', err.message);
    console.error('--- log do servidor ---\n', serverLog.slice(-2000));
    process.exitCode = 1;
  } finally {
    server.kill('SIGTERM');
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
main();
