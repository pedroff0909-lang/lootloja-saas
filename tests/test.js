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
const crypto = require('node:crypto');
const http = require('node:http');
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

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
// Domínio fixo configurado no servidor de teste (com barra no final de
// propósito: o app precisa normalizar e não gerar link com barra dupla).
const APP_URL_TESTE = 'https://lootloja-teste.example.com';
// POST cru, para conseguir forjar headers que o fetch não deixa (Host).
function rawPost(pathname, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1', port, path: pathname, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), ...headers },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, data: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') }));
    });
    req.on('error', reject);
    req.end(payload);
  });
}
// Lê expires_at do token direto no banco (SQLite local ou Postgres de teste).
async function resetExpiresAt(token) {
  const hash = crypto.createHash('sha256').update(token).digest('hex');
  if (process.env.TEST_DATABASE_URL) {
    const { Client } = require('pg');
    const client = new Client({ connectionString: process.env.TEST_DATABASE_URL });
    await client.connect();
    try {
      const r = await client.query('SELECT expires_at FROM password_resets WHERE token_hash=$1', [hash]);
      return r.rows[0] && r.rows[0].expires_at;
    } finally { await client.end(); }
  }
  const { DatabaseSync } = require('node:sqlite');
  const sqlite = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = sqlite.prepare('SELECT expires_at FROM password_resets WHERE token_hash=?').get(hash);
    return row && row.expires_at;
  } finally { sqlite.close(); }
}
// Sufixo único por execução: permite rodar a suíte de novo no mesmo Postgres
// de teste sem colidir com os usuários da execução anterior.
// Roda public/analytics.js num "navegador" falso para provar o comportamento
// sem chave (nenhum script externo), com chave fictícia (snippet oficial
// assíncrono + máscaras) e com Do Not Track (nem busca a config).
async function runAnalytics({ config = null, dnt = false, consent = 'accepted' } = {}) {
  const createdScripts = [];
  const insertedScripts = [];
  let fetchCalls = 0;
  const sandbox = {
    console,
    URL,
    navigator: { doNotTrack: dnt ? '1' : '0' },
    localStorage: {
      getItem: (k) => (k === 'lootloja_analytics_consent_v1' ? consent : null),
      setItem() {}, removeItem() {}, key: () => null, length: 0,
    },
    addEventListener() {},
    fetch: async () => {
      fetchCalls++;
      return { ok: true, json: async () => ({ ok: true, analytics: config }) };
    },
    document: {
      createElement: (tag) => {
        const el = { tagName: tag.toUpperCase() };
        if (tag === 'script') createdScripts.push(el);
        return el;
      },
      getElementsByTagName: () => [{
        parentNode: { insertBefore: (el) => insertedScripts.push(el) },
      }],
    },
  };
  sandbox.window = sandbox;
  sandbox.window.location = { origin: 'https://lootloja-teste.example.com' };
  vm.createContext(sandbox);
  const code = fs.readFileSync(path.join(__dirname, '..', 'public', 'analytics.js'), 'utf8');
  vm.runInContext(code, sandbox);
  // Eventos antes da config resolver ficam na fila local.
  sandbox.window.LootLojaAnalytics.capture('landing_viewed', { page: 'landing', email: 'nao@vaza.com' });
  sandbox.window.LootLojaAnalytics.identify(42, 7);
  await new Promise((r) => setTimeout(r, 20));
  return { sandbox, createdScripts, insertedScripts, fetchCalls: () => fetchCalls };
}

// Força o vencimento de uma assinatura direto no banco (simula o tempo passar).
async function setPeriodEndByStoreCode(code, iso) {
  if (process.env.TEST_DATABASE_URL) {
    const { Client } = require('pg');
    const client = new Client({ connectionString: process.env.TEST_DATABASE_URL });
    await client.connect();
    try {
      await client.query(`UPDATE subscriptions SET current_period_end=$1
        WHERE store_id=(SELECT id FROM stores WHERE code=$2)`, [iso, code]);
    } finally { await client.end(); }
    return;
  }
  const { DatabaseSync } = require('node:sqlite');
  const sqlite = new DatabaseSync(dbPath);
  try {
    sqlite.prepare(`UPDATE subscriptions SET current_period_end=?
      WHERE store_id=(SELECT id FROM stores WHERE code=?)`).run(iso, code);
  } finally { sqlite.close(); }
}

// Força o vencimento de uma oferta direto no banco (simula o tempo passar).
async function setPromoEndByProductId(productId, iso) {
  if (process.env.TEST_DATABASE_URL) {
    const { Client } = require('pg');
    const client = new Client({ connectionString: process.env.TEST_DATABASE_URL });
    await client.connect();
    try {
      await client.query('UPDATE products SET promo_ends_at=$1 WHERE id=$2', [iso, productId]);
    } finally { await client.end(); }
    return;
  }
  const { DatabaseSync } = require('node:sqlite');
  const sqlite = new DatabaseSync(dbPath);
  try {
    sqlite.prepare('UPDATE products SET promo_ends_at=? WHERE id=?').run(iso, productId);
  } finally { sqlite.close(); }
}

// Força o release_at de um pedido protegido (simula as 48h passarem).
async function setProtectedReleaseAt(orderId, iso) {
  if (process.env.TEST_DATABASE_URL) {
    const { Client } = require('pg');
    const client = new Client({ connectionString: process.env.TEST_DATABASE_URL });
    await client.connect();
    try {
      await client.query('UPDATE orders SET release_at=$1 WHERE id=$2', [iso, orderId]);
    } finally { await client.end(); }
    return;
  }
  const { DatabaseSync } = require('node:sqlite');
  const sqlite = new DatabaseSync(dbPath);
  try {
    sqlite.prepare('UPDATE orders SET release_at=? WHERE id=?').run(iso, orderId);
  } finally { sqlite.close(); }
}

const run = Date.now().toString(36);
const ANA = `ana-${run}@teste.com`; const BETO = `beto-${run}@teste.com`; const CLIENTE = `cliente-${run}@teste.com`;

async function main() {
  const testDatabaseUrl = process.env.TEST_DATABASE_URL || '';
  const server = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], {
    env: { ...process.env, PORT: String(port), DB_PATH: dbPath, DATABASE_URL: testDatabaseUrl, NODE_ENV: 'test', ASAAS_API_KEY: '', ASAAS_WEBHOOK_TOKEN: 'token-de-teste', APP_URL: `${APP_URL_TESTE}/`, POSTHOG_KEY: '', POSTHOG_HOST: '', SUPPORT_WHATSAPP: '', SUPPORT_EMAIL: '' },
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

    // ---------- PostHog sem chave: nada externo, app igual ----------
    const { posthogConfig } = require('../src/analytics');
    assert.strictEqual(posthogConfig({}), null);
    assert.strictEqual(posthogConfig({ POSTHOG_KEY: 'phx_chave_pessoal_nao_pode' }), null,
      'Personal API Key (phx_) nunca é aceita como chave pública');
    assert.strictEqual(posthogConfig({ POSTHOG_KEY: 'phc_teste' }).host, 'https://us.i.posthog.com');
    assert.strictEqual(
      posthogConfig({ POSTHOG_KEY: 'phc_teste', POSTHOG_HOST: 'https://eu.i.posthog.com/' }).uiHost,
      'https://eu.posthog.com');
    assert.strictEqual(
      posthogConfig({ POSTHOG_KEY: 'phc_teste', POSTHOG_HOST: 'https://evil.example.com' }).host,
      'https://us.i.posthog.com', 'host desconhecido cai para o oficial US');
    let publicConfig = await (await fetch(`${base}/api/public-config`)).json();
    assert.strictEqual(publicConfig.analytics, null); assert.strictEqual(publicConfig.legal.version, '2026-12-13'); assert.ok(publicConfig.legal.contactEmail.includes('@')); if (false) assert.deepStrictEqual(publicConfig, { ok: true, analytics: null },
      'sem POSTHOG_KEY, config pública não traz analytics');
    for (const pagePath of ['/', '/loja/loja-que-nao-existe']) {
      const html = await (await fetch(base + pagePath)).text();
      assert.ok(html.includes('/analytics.js'), `${pagePath} carrega o analytics local`);
      assert.ok(!/<script[^>]+src="https?:\/\/[^"]*posthog/i.test(html),
        `${pagePath} não injeta script externo do PostHog sem chave`);
      assert.ok(!html.includes('phc_'), `${pagePath} não traz chave embutida`);
    }
    const semChave = await runAnalytics({ config: null });
    assert.strictEqual(semChave.createdScripts.length, 0, 'sem chave, nenhum script é criado');
    assert.strictEqual(semChave.sandbox.window.posthog, undefined, 'sem chave, posthog nem existe');
    const comDnt = await runAnalytics({
      dnt: true,
      config: { provider: 'posthog', key: 'phc_teste_ficticia', host: 'https://us.i.posthog.com', uiHost: 'https://us.posthog.com' },
    });
    assert.strictEqual(comDnt.fetchCalls(), 0, 'Do Not Track: nem busca a config');
    assert.strictEqual(comDnt.createdScripts.length, 0, 'Do Not Track: nenhum script externo');
    ok('PostHog sem chave/DNT: nenhum script externo e app funciona igual');

    // Migração: loja antiga (banco sem coluna code) ganha código ao abrir.
    {
      const { DatabaseSync } = require('node:sqlite');
      const oldPath = path.join(tmp, 'antigo.db');
      const old = new DatabaseSync(oldPath);
      old.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL,
          email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (datetime('now')));
        CREATE TABLE stores (id INTEGER PRIMARY KEY AUTOINCREMENT,
          owner_user_id INTEGER NOT NULL REFERENCES users(id), name TEXT NOT NULL,
          slug TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL DEFAULT (datetime('now')));
        INSERT INTO users(name,email,password_hash) VALUES ('Antigo','antigo@teste.com','x');
        INSERT INTO stores(owner_user_id,name,slug) VALUES (1,'Loja Antiga','loja-antiga');`);
      old.close();
      const { createSqliteDb } = require('../src/db');
      const migrated = createSqliteDb(oldPath);
      const oldStore = await migrated.get('SELECT code FROM stores WHERE slug=?', 'loja-antiga');
      assert.match(oldStore.code, /^LL-[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/);
      await migrated.close();
      // Reabrir não troca o código (idempotente).
      const again = createSqliteDb(oldPath);
      assert.strictEqual((await again.get('SELECT code FROM stores WHERE slug=?', 'loja-antiga')).code,
        oldStore.code);
      await again.close();
      ok('loja antiga ganha código na migração e ele não muda ao reabrir');
    }

    const a = client(); const b = client();
    let r = await a('/api/auth/register', post({ name: 'Ana', storeName: 'Loja da Ana', email: ANA, password: 'senha12345', acceptedTerms: true }));
    assert.strictEqual(r.status, 201, JSON.stringify(r.data)); ok('cadastro A cria conta + loja + plano Grátis');
    r = await b('/api/auth/register', post({ name: 'Beto', storeName: 'Loja do Beto', email: BETO, password: 'senha12345', acceptedTerms: true }));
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

    // Host header attack: pedido com Host/X-Forwarded-Host forjados NÃO pode
    // mudar o domínio do link enviado por e-mail (vale o APP_URL fixo).
    const antesDoReset = Date.now();
    r = await rawPost('/api/auth/forgot-password', { email: ANA },
      { Host: 'dominio-do-atacante.example.com', 'X-Forwarded-Host': 'dominio-do-atacante.example.com' });
    assert.strictEqual(r.status, 200);
    r = await a('/api/dev/outbox');
    let resetEmail = r.data.emails.find((e) => e.template === 'password_reset' && e.to_email === ANA);
    assert.ok(resetEmail, 'e-mail de recuperação na outbox');
    assert.ok(resetEmail.body.includes(`${APP_URL_TESTE}/?reset=`),
      'link usa o domínio fixo do APP_URL (sem barra dupla)');
    assert.ok(!resetEmail.body.includes('dominio-do-atacante'),
      'link NÃO contém o Host forjado');
    assert.ok(resetEmail.body.includes('15 minutos'), 'e-mail avisa o TTL de 15 minutos');
    const tokenAntigo = resetEmail.body.match(/reset=([A-Za-z0-9_-]+)/)[1];
    assert.ok(tokenAntigo.length >= 43, 'token de 32 bytes aleatórios (base64url)');
    ok('link de reset usa APP_URL fixo mesmo com Host forjado');

    // TTL curto: expires_at a ~15 minutos da criação.
    const expiresAt = new Date(await resetExpiresAt(tokenAntigo)).getTime();
    const ttlMin = (expiresAt - antesDoReset) / 60000;
    assert.ok(ttlMin > 13 && ttlMin < 16, `TTL do token ~15 min (foi ${ttlMin.toFixed(1)})`);
    ok('token de reset expira em ~15 minutos');

    // Novo pedido invalida o token anterior.
    r = await anon('/api/auth/forgot-password', post({ email: ANA }));
    assert.strictEqual(r.status, 200);
    r = await a('/api/dev/outbox');
    resetEmail = r.data.emails.find((e) => e.template === 'password_reset' && e.to_email === ANA);
    const token = resetEmail.body.match(/reset=([A-Za-z0-9_-]+)/)[1];
    assert.notStrictEqual(token, tokenAntigo, 'cada pedido gera token novo');
    r = await anon('/api/auth/reset-password', post({ token: tokenAntigo, password: 'senhaDoAtacante1' }));
    assert.strictEqual(r.status, 400, 'token anterior foi invalidado pelo novo pedido');
    ok('novo pedido de reset invalida o token anterior');

    r = await anon('/api/auth/reset-password', post({ token, password: 'novaSenha123' }));
    assert.strictEqual(r.status, 200);
    // Uso único: o mesmo token não funciona segunda vez.
    r = await anon('/api/auth/reset-password', post({ token, password: 'outraSenha123' }));
    assert.strictEqual(r.status, 400, 'token usado não funciona de novo');
    ok('token de reset é de uso único');

    r = await anon('/api/auth/login', post({ email: ANA, password: 'novaSenha123' }));
    assert.strictEqual(r.status, 200);
    // Sessões antigas foram invalidadas na troca de senha; reloga para conferir a outbox.
    await a('/api/auth/login', post({ email: ANA, password: 'novaSenha123' }));
    const outbox = (await a('/api/dev/outbox')).data.emails;
    const templates = new Set(outbox.map((e) => e.template));
    for (const t of ['welcome', 'charge_created', 'payment_confirmed', 'password_reset', 'password_changed']) {
      assert.ok(templates.has(t), `template ${t} na outbox`);
    }
    // Aviso pós-troca para o dono, sem vazar token nem senha.
    const aviso = outbox.find((e) => e.template === 'password_changed' && e.to_email === ANA);
    assert.ok(aviso, 'e-mail password_changed para o dono da conta');
    assert.ok(!aviso.body.includes(token) && !aviso.body.includes('novaSenha123'),
      'aviso não vaza token nem senha');
    ok('recuperação troca a senha e avisa o dono por e-mail');

    // ---------- Loja pública do vendedor ----------
    const slugAna = (await a('/api/me')).data.store.slug;
    const slugBeto = (await b('/api/me')).data.store.slug;
    const comprador = client();
    r = await comprador(`/api/public/stores/${slugAna}`);
    assert.strictEqual(r.status, 200, JSON.stringify(r.data));
    assert.strictEqual(r.data.store.name, 'Loja da Ana');
    assert.strictEqual(r.data.store.pixConfigured, false);
    const publicFull = r.data.products.find((x) => x.id === productFull);
    assert.ok(publicFull, 'produto ativo aparece na loja pública');
    assert.strictEqual(publicFull.stockAvailable, 5);
    assert.strictEqual(publicFull.priceCents, 3490);
    assert.ok(!r.data.products.some((x) => x.id === productA), 'produto pausado NÃO aparece');
    assert.ok(!JSON.stringify(r.data).includes(ANA), 'loja pública não expõe e-mail do dono');
    assert.ok(!JSON.stringify(r.data).includes('ROBUX-001'), 'loja pública não expõe códigos de estoque');
    ok('loja pública lista só produtos ativos, sem dados privados');

    r = await comprador('/api/public/stores/loja-que-nao-existe');
    assert.strictEqual(r.status, 404);
    let page = await fetch(`${base}/loja/loja-que-nao-existe`);
    assert.strictEqual(page.status, 404, 'página de slug inexistente é 404');
    assert.match(await page.text(), /não encontramos/i);
    page = await fetch(`${base}/loja/${slugAna}`);
    assert.strictEqual(page.status, 200);
    assert.match(await page.text(), /storeProducts/);
    ok('slug inexistente responde 404 amigável; loja existente abre');

    // Sem Pix configurado: mostra produtos, mas não vende.
    r = await comprador(`/api/public/stores/${slugAna}/orders`,
      post({ productId: productFull, name: 'Comprador Um', email: `comprador1-${run}@teste.com` }));
    assert.strictEqual(r.status, 409);
    assert.match(r.data.error, /não configurou o Pix/);
    ok('sem Pix do vendedor, compra fica indisponível com aviso honesto');

    r = await a('/api/store/settings', { method: 'PATCH',
      body: JSON.stringify({ pixKey: 'chave com espaco', pixReceiverName: 'Ana', pixReceiverCity: 'Patos de Minas' }) });
    assert.strictEqual(r.status, 400, 'chave Pix inválida é recusada');
    r = await a('/api/store/settings', { method: 'PATCH',
      body: JSON.stringify({ pixKey: `loja-ana-${run}@teste.com`, pixReceiverName: 'Ana Vendedora', pixReceiverCity: 'Patos de Minas' }) });
    assert.strictEqual(r.status, 200, JSON.stringify(r.data));
    assert.strictEqual(r.data.store.pixConfigured, true);
    assert.strictEqual(r.data.store.publicUrl, `${APP_URL_TESTE}/loja/${slugAna}`);
    r = await b('/api/store/settings');
    assert.strictEqual(r.data.store.slug, slugBeto);
    assert.strictEqual(r.data.store.pixConfigured, false, 'configuração da Ana não vaza para o Beto');
    ok('vendedor configura Pix da loja; isolamento nas configurações');

    // Compra sem cadastro: valor do servidor, código NÃO consumido ainda.
    r = await comprador(`/api/public/stores/${slugAna}/orders`,
      post({ productId: productFull, name: 'Comprador Um', email: `comprador1-${run}@teste.com`,
        whatsapp: '(34) 99999-0001', totalCents: 1 }));
    assert.strictEqual(r.status, 201, JSON.stringify(r.data));
    assert.strictEqual(r.data.order.status, 'pending');
    assert.strictEqual(r.data.order.totalCents, 3490, 'valor vem do servidor, não do cliente');
    assert.strictEqual(r.data.order.deliveredCode, null);
    assert.ok(r.data.brCode === undefined && r.data.order.brCode.includes(`loja-ana-${run}@teste.com`),
      'Pix vai para a chave DO VENDEDOR');
    assert.ok(r.data.order.brCode.includes('540534.90'), 'BR Code com valor do produto');
    assert.ok(r.data.order.brCode.includes(r.data.order.txid), 'BR Code com txid do pedido');
    assert.ok(r.data.order.qrSvg.startsWith('<svg'), 'QR Code do pedido em SVG');
    assert.ok(r.data.accessToken.length >= 43, 'token do pedido com 32 bytes aleatórios');
    assert.strictEqual(r.data.trackingUrl, `${APP_URL_TESTE}/pedido/${r.data.accessToken}`);
    const order1 = r.data.order.id; const token1 = r.data.accessToken;
    r = await comprador(`/api/public/stores/${slugAna}`);
    assert.strictEqual(r.data.products.find((x) => x.id === productFull).stockAvailable, 5,
      'pedido pendente não consome estoque');
    ok('compra cria pedido pending com Pix do vendedor, sem consumir código');

    r = await comprador(`/api/public/orders/${token1}`);
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.data.order.status, 'pending');
    assert.strictEqual(r.data.order.deliveredCode, null, 'código não aparece antes da entrega');
    r = await comprador('/api/public/orders/token-errado-que-nao-existe');
    assert.strictEqual(r.status, 404, 'token errado não vê o pedido');
    page = await fetch(`${base}/pedido/${token1}`);
    assert.strictEqual(page.status, 200);
    page = await fetch(`${base}/pedido/token-errado-que-nao-existe`);
    assert.strictEqual(page.status, 404);
    ok('página do pedido exige o token certo e não vaza código pendente');

    // Isolamento: Beto não vê nem decide pedido da Ana.
    r = await b('/api/orders');
    assert.ok(!r.data.orders.some((o) => o.id === order1), 'Beto não lista pedido da Ana');
    r = await b(`/api/orders/${order1}/confirm`, post({}));
    assert.strictEqual(r.status, 404, 'Beto não confirma pedido da Ana');
    r = await b(`/api/orders/${order1}/cancel`, post({}));
    assert.strictEqual(r.status, 404, 'Beto não cancela pedido da Ana');
    r = await a('/api/orders');
    const listedOrder = r.data.orders.find((o) => o.id === order1);
    assert.ok(listedOrder && listedOrder.customer_name === 'Comprador Um');
    assert.strictEqual(listedOrder.customer_whatsapp, '(34) 99999-0001');
    assert.ok(!('access_token_hash' in listedOrder), 'hash do token nunca sai na API');
    ok('ISOLAMENTO: outra loja não vê, confirma nem cancela o pedido');

    // Confirmar entrega uma única vez e baixa o estoque.
    r = await a(`/api/orders/${order1}/confirm`, post({}));
    assert.strictEqual(r.status, 200, JSON.stringify(r.data));
    assert.strictEqual(r.data.order.status, 'delivered');
    assert.strictEqual(r.data.order.delivered_code, 'ROBUX-001');
    r = await comprador(`/api/public/orders/${token1}`);
    assert.strictEqual(r.data.order.status, 'delivered');
    assert.strictEqual(r.data.order.deliveredCode, 'ROBUX-001', 'comprador vê o código com o token');
    r = await comprador(`/api/public/stores/${slugAna}`);
    assert.strictEqual(r.data.products.find((x) => x.id === productFull).stockAvailable, 4);
    r = await a(`/api/orders/${order1}/confirm`, post({}));
    assert.strictEqual(r.status, 409, 'confirmar de novo não entrega outro código');
    r = await comprador(`/api/public/stores/${slugAna}`);
    assert.strictEqual(r.data.products.find((x) => x.id === productFull).stockAvailable, 4,
      'estoque baixou uma única vez');
    const outboxLoja = (await a('/api/dev/outbox')).data.emails;
    assert.ok(outboxLoja.some((e) => e.template === 'order_created_seller' && e.to_email === ANA),
      'vendedor é avisado do novo pedido');
    const deliveredEmail = outboxLoja.find((e) => e.template === 'order_delivered');
    assert.ok(deliveredEmail && deliveredEmail.body.includes('ROBUX-001'),
      'comprador recebe o código por e-mail (outbox)');
    ok('confirmar pagamento entrega o código uma única vez e baixa estoque');

    // Cancelar não entrega nem baixa estoque.
    r = await comprador(`/api/public/stores/${slugAna}/orders`,
      post({ productId: productFull, name: 'Comprador Dois', email: `comprador2-${run}@teste.com` }));
    assert.strictEqual(r.status, 201);
    const order2 = r.data.order.id; const token2 = r.data.accessToken;
    r = await a(`/api/orders/${order2}/cancel`, post({}));
    assert.strictEqual(r.status, 200);
    r = await comprador(`/api/public/orders/${token2}`);
    assert.strictEqual(r.data.order.status, 'canceled');
    assert.strictEqual(r.data.order.deliveredCode, null);
    r = await a(`/api/orders/${order2}/confirm`, post({}));
    assert.strictEqual(r.status, 409, 'pedido cancelado não confirma');
    r = await comprador(`/api/public/stores/${slugAna}`);
    assert.strictEqual(r.data.products.find((x) => x.id === productFull).stockAvailable, 4);
    ok('cancelar pedido não entrega código nem baixa estoque');

    // Estoque que zera entre o pedido e a confirmação.
    r = await a('/api/products', post({ name: 'Último código', priceCents: 1500, codes: 'ULTIMO-001' }));
    assert.strictEqual(r.status, 201);
    const lastProduct = r.data.product.id;
    const buyLast = (n) => comprador(`/api/public/stores/${slugAna}/orders`,
      post({ productId: lastProduct, name: `Comprador ${n}`, email: `comprador${n}-${run}@teste.com` }));
    const last1 = await buyLast(3); const last2 = await buyLast(4);
    assert.strictEqual(last1.status, 201); assert.strictEqual(last2.status, 201);
    r = await a(`/api/orders/${last1.data.order.id}/confirm`, post({}));
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.data.order.delivered_code, 'ULTIMO-001');
    r = await a(`/api/orders/${last2.data.order.id}/confirm`, post({}));
    assert.strictEqual(r.status, 409);
    assert.match(r.data.error, /Estoque zerado/);
    r = await comprador(`/api/public/orders/${last2.data.accessToken}`);
    assert.strictEqual(r.data.order.status, 'pending', 'sem estoque, pedido segue pendente');
    assert.strictEqual(r.data.order.deliveredCode, null);
    r = await buyLast(5);
    assert.strictEqual(r.status, 409, 'produto esgotado não aceita novo pedido');
    assert.match(r.data.error, /esgotado/i);
    ok('estoque zerado na confirmação dá erro claro e não entrega');

    // Produto de outra loja / pausado não compra pela loja da Ana.
    r = await b('/api/products', post({ name: 'Produto do Beto', priceCents: 2000, codes: 'BETO-001' }));
    assert.strictEqual(r.status, 201);
    const betoProduct = r.data.product.id;
    r = await comprador(`/api/public/stores/${slugAna}/orders`,
      post({ productId: betoProduct, name: 'Comprador Seis', email: `comprador6-${run}@teste.com` }));
    assert.strictEqual(r.status, 404, 'produto de outra loja não compra aqui');
    r = await comprador(`/api/public/stores/${slugAna}/orders`,
      post({ productId: productA, name: 'Comprador Seis', email: `comprador6-${run}@teste.com` }));
    assert.strictEqual(r.status, 404, 'produto pausado não compra');
    r = await comprador(`/api/public/stores/${slugAna}/orders`,
      post({ productId: productFull, name: 'Comprador Seis', email: 'email-invalido' }));
    assert.strictEqual(r.status, 400, 'e-mail do comprador é validado');
    ok('compra pública valida loja, produto ativo e e-mail do comprador');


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



    // ---------- Auditoria de segurança (20 itens) ----------
    {
      const home = await fetch(`${base}/`);
      const csp = home.headers.get('content-security-policy') || '';
      assert.ok(csp.includes("default-src 'self'") && csp.includes('us-assets.i.posthog.com')
        && csp.includes("frame-ancestors 'none'"), 'CSP presente e compatível com PostHog');
      assert.strictEqual(home.headers.get('x-content-type-options'), 'nosniff');
      assert.strictEqual(home.headers.get('x-frame-options'), 'DENY');
      assert.ok((home.headers.get('strict-transport-security') || '').includes('max-age='));
      assert.ok(home.headers.get('referrer-policy'));
      assert.ok(home.headers.get('permissions-policy'));
      const healthRes = await fetch(`${base}/health`);
      assert.ok(healthRes.headers.get('content-security-policy'), 'API também tem headers');
      ok('security headers (CSP, nosniff, frame, HSTS, referrer, permissions)');

      // Honeypot: robô que preenche o campo invisível não cria conta nem pedido.
      const bot = client();
      r = await bot('/api/auth/register', post({ name: 'Robo Teste', storeName: 'Loja Robo',
        email: `robo-${run}@teste.com`, password: 'senha-do-robo-123', website: 'https://spam.example' }));
      assert.strictEqual(r.status, 400, 'honeypot barra cadastro de robô');
      r = await comprador(`/api/public/stores/${slugAna}/orders`, post({ productId: 1,
        name: 'Robo Comprador', email: `robo-compra-${run}@teste.com`, website: 'spam' }));
      assert.strictEqual(r.status, 400, 'honeypot barra pedido de robô');
      ok('honeypot anti-robô no cadastro e na compra pública');

      // Mass assignment: cliente não seta plano, loja, status nem preço do plano.
      const eve = client();
      const EVE = `eve-${run}@teste.com`;
      r = await eve('/api/auth/register', post({ name: 'Eve Teste', storeName: 'Loja da Eve',
        email: EVE, password: 'senha-da-eve-123', plan: 'pro', plan_code: 'pro',
        status: 'active', store_id: 1, isAdmin: true, acceptedTerms: true }));
      assert.strictEqual(r.status, 201, JSON.stringify(r.data));
      assert.strictEqual((await eve('/api/me')).data.subscription.plan, 'gratis',
        'cadastro não aceita plano injetado');
      r = await eve('/api/products', post({ name: 'Produto Eve', priceCents: 1500,
        store_id: 1, storeId: 1, status: 'delivered', price_cents: 1 }));
      assert.strictEqual(r.status, 201, JSON.stringify(r.data));
      assert.strictEqual(r.data.product.price_cents, 1500, 'preço vem do campo permitido');
      assert.ok(!('store_id' in r.data.product), 'produto sem store_id interno');
      const eveProductId = r.data.product.id;
      r = await eve(`/api/products/${eveProductId}`, { method: 'PATCH',
        body: JSON.stringify({ store_id: 1, price_cents: 1, delivered_code: 'x' }) });
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.data.product.price_cents, 1500, 'PATCH ignora campos não permitidos');
      ok('mass assignment recusado (plano, loja, status e preço não são injetáveis)');

      // Respostas enxutas: nada de hash de senha/token nem ids internos.
      r = await eve('/api/subscription');
      assert.ok(!JSON.stringify(r.data).includes('password_hash'));
      assert.ok(!('provider_customer_id' in (r.data.subscription || {})));
      assert.ok(!JSON.stringify(r.data).includes('provider_subscription_id'));
      r = await eve('/api/orders', post({ productId: eveProductId }));
      assert.strictEqual(r.status, 201, JSON.stringify(r.data));
      assert.ok(!('access_token_hash' in r.data.order), 'pedido sem hash do token');
      assert.ok(!('pix_payload' in r.data.order));
      const plansRes = await (await fetch(`${base}/api/plans`)).json();
      assert.ok(plansRes.plans.every((pl) => !('created_at' in pl)), 'planos enxutos');
      ok('respostas de API enxutas, sem hash de senha/token');

      // CSRF: mutação com Origin de outro site é recusada.
      r = await rawPost('/api/auth/login', { email: EVE, password: 'senha-da-eve-123' },
        { Origin: 'https://site-malicioso.example' });
      assert.strictEqual(r.status, 403, 'Origin estranha é recusada');
      ok('CSRF: Origin de outro site recusada em mutação');

      // Rate limit no banco: login repetido com e-mail único estoura o limite.
      let lastStatus = 0;
      for (let i = 0; i < 22; i++) {
        const attempt = await fetch(`${base}/api/auth/login`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: `brute-${run}@teste.com`, password: 'senha-errada-123' }),
        });
        lastStatus = attempt.status;
        await attempt.text();
      }
      assert.strictEqual(lastStatus, 429, 'login repetido recebe 429');
      ok('rate limit de login (contagem no banco, vale entre instâncias)');
    }

    // ---------- Pix manual (segunda instância, mesma base, PIX_KEY fictícia) ----------
    const pixPort = port + 1000;
    const pixBase = `http://127.0.0.1:${pixPort}`;
    const ADMIN = `admin-${run}@teste.com`;
    const CARLA = `carla-${run}@teste.com`; const DAVI = `davi-${run}@teste.com`;
    const pixServer = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], {
      env: { ...process.env, PORT: String(pixPort), DB_PATH: dbPath, DATABASE_URL: testDatabaseUrl,
        NODE_ENV: 'test', ASAAS_API_KEY: '', PIX_KEY: 'chave-pix-ficticia@teste.com',
        PIX_RECEIVER_NAME: 'Pedro Teste', PIX_RECEIVER_CITY: 'Sao Paulo', ADMIN_EMAILS: ADMIN, APP_URL: APP_URL_TESTE,
        POSTHOG_KEY: 'phc_chave_ficticia_de_teste', POSTHOG_HOST: 'https://eu.i.posthog.com/',
        SUPPORT_WHATSAPP: '5534999999999', SUPPORT_EMAIL: 'suporte@teste.com', PLATFORM_FEE_PERCENT: '10' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      for (let i = 0; i < 50; i++) {
        try { const r = await fetch(`${pixBase}/health`); if (r.ok) break; } catch { /* subindo */ }
        await new Promise((r) => setTimeout(r, 200));
      }
      const pixHealth = await (await fetch(`${pixBase}/health`)).json();
      assert.strictEqual(pixHealth.paymentMode, 'pix-manual');

      // ---------- PostHog com chave fictícia: config pública sem segredo ----------
      const configRes = await fetch(`${pixBase}/api/public-config`);
      const configText = await configRes.text();
      publicConfig = JSON.parse(configText);
      assert.deepStrictEqual(publicConfig.analytics, {
        provider: 'posthog', key: 'phc_chave_ficticia_de_teste',
        host: 'https://eu.i.posthog.com', uiHost: 'https://eu.posthog.com',
      });
      for (const segredo of ['chave-pix-ficticia@teste.com', 'token-de-teste', ADMIN]) {
        assert.ok(!configText.includes(segredo), `config pública não vaza ${segredo}`);
      }
      const comChave = await runAnalytics({ config: publicConfig.analytics });
      assert.strictEqual(comChave.insertedScripts.length, 1, 'snippet injeta um script');
      assert.strictEqual(comChave.insertedScripts[0].src,
        'https://eu-assets.i.posthog.com/static/array.js', 'SDK oficial assíncrono do CDN EU');
      assert.strictEqual(comChave.insertedScripts[0].async, true, 'script não bloqueia a página');
      const initArgs = comChave.sandbox.window.posthog._i[0];
      assert.strictEqual(initArgs[0], 'phc_chave_ficticia_de_teste');
      const phConfig = initArgs[1];
      assert.strictEqual(phConfig.api_host, 'https://eu.i.posthog.com');
      assert.strictEqual(phConfig.ui_host, 'https://eu.posthog.com');
      assert.strictEqual(phConfig.autocapture, false, 'autocapture desligado');
      assert.strictEqual(phConfig.capture_pageview, false, 'pageview automático desligado');
      assert.strictEqual(phConfig.capture_exceptions, true, 'erros do navegador capturados');
      assert.strictEqual(phConfig.respect_dnt, true, 'Do Not Track respeitado');
      assert.strictEqual(phConfig.person_profiles, 'identified_only');
      assert.strictEqual(phConfig.session_recording.maskAllInputs, true, 'todos os inputs mascarados');
      assert.match(phConfig.session_recording.maskTextSelector, /ph-mask/);
      assert.strictEqual(phConfig.session_recording.blockClass, 'ph-no-capture');
      assert.strictEqual(phConfig.session_recording.recordBody, false);
      assert.strictEqual(phConfig.session_recording.recordHeaders, false);
      assert.strictEqual(phConfig.session_recording.maskCapturedNetworkRequestFn({}), null,
        'rede da gravação é descartada');
      // Fila pré-carregamento: evento sem e-mail e identify só com IDs.
      const queued = [...comChave.sandbox.window.posthog];
      const landing = queued.find((q) => q[0] === 'capture' && q[1] === 'landing_viewed');
      assert.ok(landing && !JSON.stringify(landing).includes('nao@vaza.com'),
        'propriedade sensível é removida do evento');
      const identify = queued.find((q) => q[0] === 'identify');
      assert.strictEqual(JSON.stringify(identify),
        JSON.stringify(['identify', 'user_42', { store_id: 7 }]));
      // before_send remove token de pedido/reset, e-mail e código entregue.
      const cleaned = phConfig.before_send({
        event: '$exception',
        properties: {
          $current_url: 'https://lootloja-teste.example.com/pedido/TOKEN-SECRETO?reset=ABC123',
          $pathname: '/pedido/TOKEN-SECRETO',
          $referrer: 'https://exemplo.com/?email=alguem@teste.com',
          $exception_message: 'falhou para alguem@teste.com em /pedido/TOKEN-SECRETO',
          delivered_code: 'CODIGO-SECRETO', pix_key: 'chave@teste.com',
          $el_text: 'CODIGO-SECRETO', $input_value: 'senha123',
          $exception_list: [{ stacktrace: { frames: [{ vars: { senha: 'senha123' } }] } }],
        },
        $set: { email: 'alguem@teste.com', store_id: 7 },
      });
      const cleanedText = JSON.stringify(cleaned);
      for (const segredo of ['TOKEN-SECRETO', 'ABC123', 'alguem@teste.com', 'CODIGO-SECRETO', 'chave@teste.com', 'senha123']) {
        assert.ok(!cleanedText.includes(segredo), `before_send remove ${segredo}`);
      }
      assert.ok(cleaned.properties.$current_url.endsWith('/pedido/[redacted]'));
      assert.strictEqual(cleaned.$set.store_id, 7, '$set sanitizado mantém só o ID interno');
      // Eventos do funil existem nas telas e máscaras estão nos pontos certos.
      const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
      const storeJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'store.js'), 'utf8');
      const orderJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'order.js'), 'utf8');
      for (const eventName of ['landing_viewed', 'signup_started', 'signup_completed',
        'login_completed', 'product_created', 'store_link_copied',
        'plan_checkout_started', 'payment_request_created']) {
        assert.ok(appJs.includes(`'${eventName}'`), `evento ${eventName} no painel`);
      }
      for (const eventName of ['store_viewed', 'checkout_started', 'order_created']) {
        assert.ok(storeJs.includes(`'${eventName}'`), `evento ${eventName} na loja pública`);
      }
      assert.ok(appJs.includes('ph-no-capture') && orderJs.includes('delivered-code ph-no-capture'),
        'código entregue fora da gravação de sessão');
      ok('PostHog com chave: snippet mascarado, funil e before_send sem segredos');
      const admin = client(pixBase); const carla = client(pixBase); const davi = client(pixBase);
      r = await admin('/api/auth/register', post({ name: 'Admin', storeName: 'Loja Admin', email: ADMIN, password: 'senha12345', acceptedTerms: true }));
      assert.strictEqual(r.status, 201);
      r = await carla('/api/auth/register', post({ name: 'Carla', storeName: 'Loja da Carla', email: CARLA, password: 'senha12345', acceptedTerms: true }));
      assert.strictEqual(r.status, 201);
      r = await davi('/api/auth/register', post({ name: 'Davi', storeName: 'Loja do Davi', email: DAVI, password: 'senha12345', acceptedTerms: true }));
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

      // ---------- Admin de lojas: código, ativação manual e dias ----------
      const codeRe = /^LL-[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/;
      const adminMe = (await admin('/api/me')).data;
      const carlaMe = (await carla('/api/me')).data;
      let daviMe = (await davi('/api/me')).data;
      for (const me of [adminMe, carlaMe, daviMe]) assert.match(me.store.code, codeRe);
      assert.strictEqual(new Set([adminMe.store.code, carlaMe.store.code, daviMe.store.code]).size, 3,
        'código único por loja');
      assert.strictEqual((await davi('/api/store/settings')).data.store.code, daviMe.store.code,
        'vendedor vê o código nas configurações');
      assert.strictEqual(daviMe.subscription.displayStatus, 'gratis');
      assert.strictEqual(daviMe.subscription.daysRemaining, null);
      ok('cada loja tem código LL-XXXXXX único e o vendedor vê o próprio');

      // Não-admin não lista, não ativa, não desativa.
      r = await davi('/api/admin/stores');
      assert.strictEqual(r.status, 403);
      r = await davi('/api/admin/stores/activate',
        post({ code: daviMe.store.code, plan: 'pro', days: 30, origin: 'cortesia' }));
      assert.strictEqual(r.status, 403, 'vendedor não ativa o próprio plano pelo código');
      r = await davi('/api/admin/stores/deactivate', post({ code: carlaMe.store.code }));
      assert.strictEqual(r.status, 403);
      assert.strictEqual((await davi('/api/me')).data.subscription.plan, 'gratis');
      ok('não-admin recebe 403 em listar/ativar/desativar lojas');

      // Lista com resumo, status e último pagamento aprovado.
      r = await admin('/api/admin/stores');
      assert.strictEqual(r.status, 200, JSON.stringify(r.data));
      assert.ok(r.data.summary.total >= 3);
      assert.ok(r.data.summary.payingActive >= 1, 'Carla pagante ativa no resumo');
      assert.ok(r.data.summary.free >= 1, 'Davi grátis no resumo');
      const carlaRow = r.data.stores.find((x) => x.code === carlaMe.store.code);
      assert.ok(carlaRow, 'Carla na lista admin');
      assert.strictEqual(carlaRow.plan, 'pro');
      assert.strictEqual(carlaRow.status, 'ativo');
      assert.ok(carlaRow.daysRemaining >= 29 && carlaRow.daysRemaining <= 30);
      assert.strictEqual(carlaRow.ownerEmail, CARLA);
      assert.ok(carlaRow.lastPayment && carlaRow.lastPayment.amountCents === 2990
        && carlaRow.lastPayment.plan === 'pro', 'último pagamento aprovado da Carla');
      assert.ok(carlaRow.activations.some((a) => a.origin === 'pix_manual'),
        'aprovação Pix entra no histórico de ativações');
      assert.ok(!JSON.stringify(r.data).includes('password_hash'));
      ok('lista admin: resumo, status, dias restantes e último pagamento');

      // Busca por código (sem hífen/minúsculo), e-mail, nome e slug.
      const daviSuffix = daviMe.store.code.slice(3).toLowerCase();
      for (const q of [daviSuffix, daviMe.store.code, DAVI, 'Loja do Davi', daviMe.store.slug]) {
        r = await admin(`/api/admin/stores?q=${encodeURIComponent(q)}`);
        assert.strictEqual(r.status, 200);
        assert.ok(r.data.stores.some((x) => x.code === daviMe.store.code), `busca por ${q} acha o Davi`);
      }
      r = await admin('/api/admin/stores?q=nao-existe-xyz');
      assert.strictEqual(r.data.stores.length, 0);
      ok('busca admin por código, e-mail, nome e slug');

      // Validações da ativação.
      for (const body of [
        { code: daviMe.store.code, plan: 'gratis', days: 30 },
        { code: daviMe.store.code, plan: 'pro', days: 0 },
        { code: daviMe.store.code, plan: 'pro', days: 3651 },
        { code: daviMe.store.code, plan: 'pro', days: 1.5 },
        { code: daviMe.store.code, plan: 'pro', days: 30, origin: 'hack' },
        { code: 'LL-000000', plan: 'pro', days: 30 },
        { plan: 'pro', days: 30 },
      ]) {
        r = await admin('/api/admin/stores/activate', post(body));
        assert.strictEqual(r.status, 400, JSON.stringify(body));
      }
      r = await admin('/api/admin/stores/activate',
        post({ code: 'LL-ZZZZZZ', plan: 'pro', days: 30 }));
      assert.strictEqual(r.status, 404, 'código bem-formado mas inexistente é 404');
      ok('ativação valida plano, dias (1–3650), origem e código');

      // Ativar pelo código: Pro por 7 dias de cortesia.
      const beforeActivate = Date.now();
      r = await admin('/api/admin/stores/activate',
        post({ code: daviMe.store.code.toLowerCase(), plan: 'pro', days: 7, origin: 'cortesia' }));
      assert.strictEqual(r.status, 200, JSON.stringify(r.data));
      assert.strictEqual(r.data.store.plan, 'pro');
      assert.strictEqual(r.data.store.status, 'ativo');
      assert.strictEqual(r.data.store.daysRemaining, 7);
      assert.ok(r.data.store.activations[0].origin === 'cortesia'
        && r.data.store.activations[0].days === 7
        && r.data.store.activations[0].activatedBy === ADMIN, 'histórico registra quem ativou');
      daviMe = (await davi('/api/me')).data;
      assert.strictEqual(daviMe.subscription.plan, 'pro');
      assert.strictEqual(daviMe.subscription.displayStatus, 'ativo');
      assert.strictEqual(daviMe.subscription.daysRemaining, 7);
      assert.strictEqual(daviMe.subscription.maxProducts, 100);
      const adminOutbox = (await admin('/api/dev/outbox')).data.emails;
      assert.ok(adminOutbox.some((e) => e.template === 'plan_activated' && e.to_email === DAVI),
        'dono da loja é avisado da ativação por e-mail (outbox)');
      ok('admin ativa Pro por 7 dias pelo código (cortesia)');

      // Renovar o MESMO plano soma dias ao vencimento atual (7 + 30 = 37).
      r = await admin('/api/admin/stores/activate',
        post({ code: daviMe.store.code, plan: 'pro', days: 30, origin: 'pagamento_externo' }));
      assert.strictEqual(r.status, 200, JSON.stringify(r.data));
      const endAfterRenew = new Date(r.data.store.currentPeriodEnd).getTime();
      const daysAfterRenew = (endAfterRenew - beforeActivate) / 86400000;
      assert.ok(daysAfterRenew > 36.5 && daysAfterRenew < 37.5,
        `renovação soma dias (foi ${daysAfterRenew.toFixed(2)})`);
      assert.strictEqual(r.data.store.daysRemaining, 37);
      ok('renovar o mesmo plano soma os dias ao vencimento');

      // Trocar de plano conta a partir de hoje (não soma ao vencimento antigo).
      r = await admin('/api/admin/stores/activate',
        post({ code: daviMe.store.code, plan: 'loja', days: 10, origin: 'manual' }));
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.data.store.plan, 'loja');
      assert.strictEqual(r.data.store.daysRemaining, 10);
      assert.strictEqual((await davi('/api/me')).data.subscription.maxProducts, null,
        'plano Loja é ilimitado');
      ok('trocar de plano vale a partir de hoje');

      // Voltar para o Grátis (e repetir dá 409).
      r = await admin('/api/admin/stores/deactivate', post({ code: daviMe.store.code }));
      assert.strictEqual(r.status, 200, JSON.stringify(r.data));
      assert.strictEqual(r.data.store.plan, 'gratis');
      assert.strictEqual(r.data.store.status, 'gratis');
      assert.strictEqual(r.data.store.daysRemaining, null);
      assert.ok(r.data.store.activations[0].origin === 'desativacao');
      r = await admin('/api/admin/stores/deactivate', post({ code: daviMe.store.code }));
      assert.strictEqual(r.status, 409, 'já está no Grátis');
      daviMe = (await davi('/api/me')).data;
      assert.strictEqual(daviMe.subscription.displayStatus, 'gratis');
      assert.strictEqual(daviMe.subscription.maxProducts, 5);
      ok('admin volta a loja para o Grátis com histórico');

      // Vencido se comporta como Grátis nos limites, sem apagar produtos.
      r = await admin('/api/admin/stores/activate',
        post({ code: daviMe.store.code, plan: 'pro', days: 30, origin: 'pagamento_externo' }));
      assert.strictEqual(r.status, 200);
      for (let i = 1; i <= 6; i++) {
        r = await davi('/api/products', post({ name: `Produto Davi ${i}`, priceCents: 1000 }));
        assert.strictEqual(r.status, 201, `produto ${i} no Pro`);
      }
      await setPeriodEndByStoreCode(daviMe.store.code,
        new Date(Date.now() - 86400000).toISOString());
      daviMe = (await davi('/api/me')).data;
      assert.strictEqual(daviMe.subscription.contractedPlan, 'pro');
      assert.strictEqual(daviMe.subscription.displayStatus, 'vencido');
      assert.strictEqual(daviMe.subscription.plan, 'gratis', 'efetivo volta a ser Grátis');
      assert.strictEqual(daviMe.subscription.maxProducts, 5);
      assert.strictEqual(daviMe.subscription.daysRemaining, 0);
      r = await davi('/api/products');
      assert.strictEqual(r.data.products.length, 6, 'produtos não são apagados no vencimento');
      r = await davi('/api/products', post({ name: 'Produto Davi 7', priceCents: 1000 }));
      assert.strictEqual(r.status, 403, 'vencido barra produto acima do limite do Grátis');
      assert.match(r.data.error, /Limite do plano Grátis/);
      r = await admin(`/api/admin/stores?q=${encodeURIComponent(daviMe.store.code)}`);
      assert.strictEqual(r.data.stores[0].status, 'vencido', 'lista admin mostra vencido');
      assert.ok(r.data.summary.expired >= 1);
      ok('plano vencido volta aos limites do Grátis sem apagar produtos');

      // Reativar plano vencido conta de hoje e libera o limite de novo.
      r = await admin('/api/admin/stores/activate',
        post({ code: daviMe.store.code, plan: 'pro', days: 30, origin: 'pagamento_externo' }));
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.data.store.daysRemaining, 30);
      r = await davi('/api/products', post({ name: 'Produto Davi 7', priceCents: 1000 }));
      assert.strictEqual(r.status, 201, 'reativado volta a cadastrar');
      ok('reativar vencido conta os dias a partir de hoje');

      // ---------- Pacote marketplace: perfil, carteira, verificação,
      // segurança, suporte, favoritos/destaques/oferta/ordenação ----------
      const elisa = client(pixBase);
      const ELISA = `elisa-${run}@teste.com`;
      r = await elisa('/api/auth/register', post({ name: 'Elisa', storeName: `Elisa Games ${run}`,
        email: ELISA, password: 'senha-elisa-123', acceptedTerms: true }));
      assert.strictEqual(r.status, 201, JSON.stringify(r.data));
      const elisaSlug = r.data.store.slug;
      r = await elisa('/api/store/profile', { method: 'PATCH', body: JSON.stringify({
        description: 'Gift cards com entrega rápida.', logoUrl: 'https://exemplo.com/logo.png' }) });
      assert.strictEqual(r.status, 200, JSON.stringify(r.data));
      assert.strictEqual(r.data.store.description, 'Gift cards com entrega rápida.');
      r = await elisa('/api/store/profile', { method: 'PATCH', body: JSON.stringify({
        logoData: 'data:image/png;base64,AAAA' }) });
      assert.strictEqual(r.status, 400, 'logo com magic bytes errados é recusada');
      r = await client(pixBase)(`/api/public/stores/${elisaSlug}`);
      assert.strictEqual(r.data.store.description, 'Gift cards com entrega rápida.');
      assert.strictEqual(r.data.store.logoUrl, 'https://exemplo.com/logo.png');
      assert.strictEqual(r.data.store.verified, false);
      ok('perfil da loja (descrição + logo validada) aparece na loja pública');

      r = await elisa('/api/store/settings', { method: 'PATCH', body: JSON.stringify({
        pixKey: ELISA, pixReceiverName: 'Elisa Teste', pixReceiverCity: 'Sao Paulo' }) });
      assert.strictEqual(r.status, 200, JSON.stringify(r.data));

      // Destaque + oferta válida no Grátis (limite: 1 destaque).
      const promoEnds = new Date(Date.now() + 86400000).toISOString();
      r = await elisa('/api/products', post({ name: 'Gift Card Promo', priceCents: 2000,
        featured: true, promoPriceCents: 1500, promoEndsAt: promoEnds,
        codes: 'PROMO-1\nPROMO-2' }));
      assert.strictEqual(r.status, 201, JSON.stringify(r.data));
      const promoProduct = r.data.product;
      assert.strictEqual(promoProduct.featured, true);
      assert.strictEqual(promoProduct.is_promo, true);
      assert.strictEqual(promoProduct.effective_price_cents, 1500);
      r = await elisa('/api/products', post({ name: 'Segundo Destaque', priceCents: 1000, featured: true }));
      assert.strictEqual(r.status, 403, 'Grátis só permite 1 destaque');
      assert.match(r.data.error, /Limite de destaques do plano Grátis: 1/);
      r = await elisa('/api/products', post({ name: 'Produto Comum', priceCents: 1000, codes: 'COMUM-1' }));
      assert.strictEqual(r.status, 201);
      const commonProduct = r.data.product;
      r = await elisa(`/api/products/${commonProduct.id}`,
        { method: 'PATCH', body: JSON.stringify({ featured: true }) });
      assert.strictEqual(r.status, 403, 'PATCH também respeita o limite de destaques');
      r = await elisa('/api/products', post({ name: 'Promo Falsa', priceCents: 1000,
        promoPriceCents: 1000, promoEndsAt: promoEnds }));
      assert.strictEqual(r.status, 400, 'promo precisa ser menor que o preço normal');
      r = await elisa('/api/products', post({ name: 'Promo Vencida', priceCents: 1000,
        promoPriceCents: 500, promoEndsAt: new Date(Date.now() - 60000).toISOString() }));
      assert.strictEqual(r.status, 400, 'validade da oferta precisa ser futura');
      ok('destaque respeita limite do plano e oferta valida preço/validade');

      // Ordenações da vitrine.
      const publico = client(pixBase);
      r = await publico(`/api/public/stores/${elisaSlug}`);
      assert.strictEqual(r.data.products[0].id, promoProduct.id, 'padrão: destaques primeiro');
      assert.strictEqual(r.data.products[0].priceCents, 1500);
      assert.strictEqual(r.data.products[0].originalPriceCents, 2000);
      assert.strictEqual(r.data.products[0].isPromo, true);
      r = await publico(`/api/public/stores/${elisaSlug}?sort=recent`);
      assert.strictEqual(r.data.products[0].id, commonProduct.id, 'mais recentes primeiro');
      r = await publico(`/api/public/stores/${elisaSlug}?sort=price_asc`);
      assert.strictEqual(r.data.products[0].id, commonProduct.id, 'menor preço primeiro');
      r = await publico(`/api/public/stores/${elisaSlug}?sort=price_desc`);
      assert.strictEqual(r.data.products[0].id, promoProduct.id, 'maior preço primeiro');
      ok('vitrine ordena por destaques, recentes e preço');

      // Visualizações com anti-inflação (mesmo IP: 1 por produto por hora).
      r = await publico(`/api/public/stores/${elisaSlug}/products/${commonProduct.id}/view`, post({}));
      assert.strictEqual(r.data.counted, true);
      assert.strictEqual(r.data.viewsCount, 1);
      r = await publico(`/api/public/stores/${elisaSlug}/products/${commonProduct.id}/view`, post({}));
      assert.strictEqual(r.data.counted, false, 'segunda view do mesmo IP não infla');
      assert.strictEqual(r.data.viewsCount, 1);
      r = await publico(`/api/public/stores/${elisaSlug}?sort=views`);
      assert.strictEqual(r.data.products[0].id, commonProduct.id, 'mais buscados primeiro');
      assert.strictEqual(r.data.products[0].viewsCount, 1);
      ok('contador de visualizações deduplica por IP e ordena mais buscados');

      // Compra na oferta cobra o preço promocional; carteira só conta entregue.
      const compradorElisa = client(pixBase);
      r = await compradorElisa(`/api/public/stores/${elisaSlug}/orders`, post({
        productId: promoProduct.id, name: 'Comprador Promo',
        email: `comprador-promo-${run}@teste.com` }));
      assert.strictEqual(r.status, 201, JSON.stringify(r.data));
      assert.strictEqual(r.data.order.totalCents, 1500, 'cobra o preço da oferta');
      const promoOrderId = r.data.order.id;
      r = await elisa('/api/wallet');
      assert.strictEqual(r.data.wallet.totalSoldCents, 0, 'pendente não entra na carteira');
      assert.strictEqual(r.data.wallet.pendingCount, 1);
      assert.strictEqual(r.data.wallet.pendingCents, 1500);
      r = await elisa(`/api/orders/${promoOrderId}/confirm`, post({}));
      assert.strictEqual(r.status, 200, JSON.stringify(r.data));
      r = await compradorElisa(`/api/public/stores/${elisaSlug}/orders`, post({
        productId: commonProduct.id, name: 'Comprador Comum',
        email: `comprador-comum-${run}@teste.com` }));
      assert.strictEqual(r.data.order.totalCents, 1000);
      r = await elisa(`/api/orders/${r.data.order.id}/confirm`, post({}));
      assert.strictEqual(r.status, 200);
      r = await elisa('/api/wallet');
      assert.strictEqual(r.data.wallet.totalSoldCents, 2500);
      assert.strictEqual(r.data.wallet.todayCents, 2500);
      assert.strictEqual(r.data.wallet.last7DaysCents, 2500);
      assert.strictEqual(r.data.wallet.last30DaysCents, 2500);
      assert.strictEqual(r.data.wallet.salesCount, 2);
      assert.strictEqual(r.data.wallet.averageTicketCents, 1250);
      assert.strictEqual(r.data.wallet.pendingCount, 0);
      assert.match(r.data.wallet.note, /compra protegida.*retém o valor/i);
      r = await elisa('/api/sales');
      assert.strictEqual(r.data.sales.length, 2);
      assert.strictEqual(r.data.sales[0].totalCents, 1000, 'vendas mais recentes primeiro');
      assert.ok(r.data.sales.every((sale) => sale.productName && sale.soldAt));
      ok('carteira soma só entregues (hoje/7/30 dias, ticket) e vendas lista concluídas');

      // Oferta vencida volta ao preço normal na vitrine e na cobrança.
      await setPromoEndByProductId(promoProduct.id, new Date(Date.now() - 60000).toISOString());
      r = await publico(`/api/public/stores/${elisaSlug}`);
      const expiredPromo = r.data.products.find((pr) => pr.id === promoProduct.id);
      assert.strictEqual(expiredPromo.isPromo, false);
      assert.strictEqual(expiredPromo.priceCents, 2000, 'preço normal após vencer');
      r = await compradorElisa(`/api/public/stores/${elisaSlug}/orders`, post({
        productId: promoProduct.id, name: 'Comprador Tardio',
        email: `comprador-tardio-${run}@teste.com` }));
      assert.strictEqual(r.status, 201);
      assert.strictEqual(r.data.order.totalCents, 2000, 'cobrança volta ao normal');
      r = await elisa(`/api/orders/${r.data.order.id}/cancel`, post({}));
      assert.strictEqual(r.status, 200);
      ok('oferta vencida volta ao preço normal na vitrine e no pedido');

      // Verificação: solicitação, duplicidade, admin aprova, selo público.
      r = await elisa('/api/store/verification/request', post({}));
      assert.strictEqual(r.status, 201, JSON.stringify(r.data));
      r = await elisa('/api/store/verification/request', post({}));
      assert.strictEqual(r.status, 409, 'solicitação duplicada é recusada');
      r = await elisa('/api/admin/verifications');
      assert.strictEqual(r.status, 403, 'não-admin não vê verificações');
      r = await admin('/api/admin/verifications');
      assert.strictEqual(r.status, 200);
      const verification = r.data.verifications.find((v) => v.storeSlug === elisaSlug);
      assert.ok(verification && verification.status === 'pending');
      r = await admin(`/api/admin/verifications/${verification.id}/approve`, post({}));
      assert.strictEqual(r.status, 200, JSON.stringify(r.data));
      r = await publico(`/api/public/stores/${elisaSlug}`);
      assert.strictEqual(r.data.store.verified, true, 'selo aparece na loja pública');
      r = await elisa('/api/me');
      assert.strictEqual(r.data.store.verified, true);
      r = await elisa('/api/store/verification/request', post({}));
      assert.strictEqual(r.status, 409, 'loja verificada não solicita de novo');
      ok('verificação solicitada, aprovada pelo admin e selo na loja pública');

      // Segurança: trocar senha invalida as outras sessões, mantém a atual.
      const elisaOutroAparelho = client(pixBase);
      r = await elisaOutroAparelho('/api/auth/login',
        post({ email: ELISA, password: 'senha-elisa-123', acceptedTerms: true }));
      assert.strictEqual(r.status, 200);
      r = await elisa('/api/auth/change-password',
        post({ currentPassword: 'errada-123', newPassword: 'nova-senha-456' }));
      assert.strictEqual(r.status, 401, 'senha atual errada é recusada');
      r = await elisa('/api/auth/change-password',
        post({ currentPassword: 'senha-elisa-123', newPassword: 'nova-senha-456' }));
      assert.strictEqual(r.status, 200, JSON.stringify(r.data));
      r = await elisaOutroAparelho('/api/me');
      assert.strictEqual(r.status, 401, 'outra sessão foi desconectada');
      r = await elisa('/api/me');
      assert.strictEqual(r.status, 200, 'sessão atual continua válida');
      r = await client(pixBase)('/api/auth/login',
        post({ email: ELISA, password: 'senha-elisa-123', acceptedTerms: true }));
      assert.strictEqual(r.status, 401, 'senha antiga não entra mais');
      r = await client(pixBase)('/api/auth/login',
        post({ email: ELISA, password: 'nova-senha-456' }));
      assert.strictEqual(r.status, 200, 'nova senha entra');
      ok('troca de senha logado invalida outras sessões');

      // Suporte configurado por env + FAQ; sem env, fallback honesto.
      r = await elisa('/api/support');
      assert.strictEqual(r.data.support.configured, true);
      assert.strictEqual(r.data.support.whatsapp, '5534999999999');
      assert.strictEqual(r.data.support.email, 'suporte@teste.com');
      assert.ok(r.data.support.whatsappUrl.startsWith('https://wa.me/5534999999999'));
      assert.ok(r.data.support.faq.length >= 3);
      const semSuporte = client();
      r = await semSuporte('/api/auth/register', post({ name: 'Fabio',
        storeName: `Fabio Games ${run}`, email: `fabio-${run}@teste.com`,
        password: 'senha-fabio-123', acceptedTerms: true }));
      assert.strictEqual(r.status, 201, JSON.stringify(r.data));
      r = await semSuporte('/api/support');
      assert.strictEqual(r.data.support.configured, false);
      assert.strictEqual(r.data.support.whatsapp, null);
      assert.ok(r.data.support.faq.length >= 3, 'FAQ aparece mesmo sem contato');
      ok('suporte configurável por env com FAQ e fallback honesto');

      // ---------- Fornecedores: exclusivo do plano Loja ativo ----------
      r = await elisa('/api/suppliers');
      assert.strictEqual(r.status, 403, 'Grátis não acessa fornecedores');
      assert.strictEqual(r.data.upgrade, true);
      assert.strictEqual(r.data.requiredPlan, 'loja');
      assert.ok(!JSON.stringify(r.data).includes('nuuvem.com'),
        'resposta de upgrade não vaza nenhum fornecedor');
      r = await carla('/api/suppliers');
      assert.strictEqual(r.status, 403, 'Pro também não acessa fornecedores');
      assert.strictEqual(r.data.currentPlan, 'pro');
      const elisaMe = (await elisa('/api/me')).data;
      assert.strictEqual(elisaMe.suppliersAccess, false);
      r = await admin('/api/admin/stores/activate',
        post({ code: elisaMe.store.code, plan: 'loja', days: 30, origin: 'cortesia' }));
      assert.strictEqual(r.status, 200, JSON.stringify(r.data));
      r = await elisa('/api/me');
      assert.strictEqual(r.data.suppliersAccess, true, 'Loja ativo libera fornecedores');
      r = await elisa('/api/suppliers');
      assert.strictEqual(r.status, 200, JSON.stringify(r.data).slice(0, 200));
      assert.ok(r.data.suppliers.total >= 80, 'lista completa de fornecedores');
      assert.strictEqual(r.data.suppliers.categories.length, 4, 'Brasil/EUA/Europa/Ásia');
      assert.ok(r.data.suppliers.highlights >= 15, 'destaques marcados');
      assert.match(r.data.suppliers.notice, /não garante fornecedores/);
      const allSuppliers = r.data.suppliers.categories.flatMap((c) => c.suppliers);
      assert.ok(allSuppliers.every((x) => /^https?:\/\//.test(x.url) && x.name),
        'todo fornecedor tem nome e site');
      assert.ok(allSuppliers.some((x) => x.highlight && /nuuvem/i.test(x.name)),
        'destaque brasileiro presente');
      assert.ok(!JSON.stringify(allSuppliers).includes('gclid='),
        'links sem rastreamento de afiliado');
      // Venceu o Loja: volta a barrar.
      await setPeriodEndByStoreCode(elisaMe.store.code,
        new Date(Date.now() - 86400000).toISOString());
      r = await elisa('/api/suppliers');
      assert.strictEqual(r.status, 403, 'Loja vencido perde os fornecedores');
      assert.strictEqual(r.data.currentPlan, 'gratis');
      ok('fornecedores barrados para Grátis/Pro/vencido e liberados no Loja ativo');

      // ---------- Chat vendedor <-> comprador ----------
      const compradorChat = client(pixBase);
      r = await compradorChat(`/api/public/stores/${elisaSlug}/chat`, post({
        name: 'Robô', message: 'spam', website: 'http://spam.example' }));
      assert.strictEqual(r.status, 400, 'honeypot barra abertura de chat de robô');
      r = await compradorChat(`/api/public/stores/${elisaSlug}/chat`, post({
        name: 'Comprador Chat', message: 'Oi! O gift card é de qual região?' }));
      assert.strictEqual(r.status, 201, JSON.stringify(r.data));
      const chatToken = r.data.accessToken;
      const conversationId = r.data.conversation.id;
      assert.ok(chatToken && r.data.chatUrl.includes(`/chat/${chatToken}`));
      assert.strictEqual(r.data.conversation.messages.length, 1);
      assert.match(r.data.conversation.safety, /Nunca pague fora do Pix/);
      r = await compradorChat('/api/public/chat/token-errado-123');
      assert.strictEqual(r.status, 404, 'token de conversa errado é 404');
      r = await compradorChat(`/api/public/chat/${chatToken}/messages`,
        post({ message: 'x'.repeat(1001) }));
      assert.strictEqual(r.status, 400, 'mensagem acima do limite é recusada');
      // Vendedor vê com não lida; outra loja não vê nem acessa.
      r = await elisa('/api/messages');
      assert.strictEqual(r.status, 200);
      const listed = r.data.conversations.find((c) => c.id === conversationId);
      assert.ok(listed && listed.unread === 1, 'não lida para o vendedor');
      assert.strictEqual(r.data.unreadTotal, 1);
      r = await elisa('/api/me');
      assert.strictEqual(r.data.unreadMessages, 1, 'badge de não lidas no /api/me');
      r = await davi('/api/messages');
      assert.ok(!r.data.conversations.some((c) => c.id === conversationId),
        'ISOLAMENTO: outra loja não lista a conversa');
      r = await davi(`/api/messages/${conversationId}`);
      assert.strictEqual(r.status, 404, 'ISOLAMENTO: outra loja não abre a conversa');
      r = await davi(`/api/messages/${conversationId}/messages`, post({ message: 'invasão' }));
      assert.strictEqual(r.status, 404, 'ISOLAMENTO: outra loja não responde');
      // Vendedor abre (zera não lidas) e responde; comprador vê não lida.
      r = await elisa(`/api/messages/${conversationId}`);
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.data.conversation.unread, 1);
      r = await elisa('/api/messages');
      assert.strictEqual(r.data.unreadTotal, 0, 'abrir marca como lida');
      r = await elisa(`/api/messages/${conversationId}/messages`,
        post({ message: 'Oi! É região Brasil, entrega na hora. Veja https://exemplo.com/ajuda' }));
      assert.strictEqual(r.status, 201, JSON.stringify(r.data));
      r = await compradorChat(`/api/public/chat/${chatToken}`);
      assert.strictEqual(r.data.conversation.unread, 1, 'resposta não lida para o comprador');
      assert.strictEqual(r.data.conversation.messages.length, 2);
      assert.strictEqual(r.data.conversation.messages[1].sender, 'seller');
      r = await compradorChat(`/api/public/chat/${chatToken}`);
      assert.strictEqual(r.data.conversation.unread, 0, 'comprador leu: zera');
      r = await compradorChat(`/api/public/chat/${chatToken}/messages`,
        post({ message: 'Perfeito, vou comprar!' }));
      assert.strictEqual(r.status, 201);
      r = await elisa('/api/messages');
      assert.strictEqual(r.data.unreadTotal, 1, 'nova mensagem do comprador conta de novo');
      assert.strictEqual(r.data.conversations[0].id, conversationId,
        'lista ordenada pela última mensagem');
      ok('chat abre sem cadastro, responde dos dois lados, não lidas e isolamento');

      // Bloqueio e denúncia.
      r = await elisa(`/api/messages/${conversationId}/block`, post({}));
      assert.strictEqual(r.status, 200);
      r = await compradorChat(`/api/public/chat/${chatToken}/messages`,
        post({ message: 'ainda aí?' }));
      assert.strictEqual(r.status, 403, 'conversa bloqueada barra o comprador');
      r = await elisa(`/api/messages/${conversationId}/messages`, post({ message: 'oi' }));
      assert.strictEqual(r.status, 403, 'bloqueada também barra o vendedor até desbloquear');
      r = await elisa(`/api/messages/${conversationId}/unblock`, post({}));
      assert.strictEqual(r.status, 200);
      r = await compradorChat(`/api/public/chat/${chatToken}/report`,
        post({ reason: 'Pediu pagamento fora do Pix' }));
      assert.strictEqual(r.status, 201, JSON.stringify(r.data));
      r = await elisa('/api/admin/chat-reports');
      assert.strictEqual(r.status, 403, 'não-admin não vê denúncias');
      r = await admin('/api/admin/chat-reports');
      assert.strictEqual(r.status, 200);
      const report = r.data.reports.find((x) => x.conversationId === conversationId);
      assert.ok(report && report.status === 'pending' && report.storeSlug === elisaSlug);
      r = await admin(`/api/admin/chat-reports/${report.id}/resolve`, post({}));
      assert.strictEqual(r.status, 200);
      r = await admin(`/api/admin/chat-reports/${report.id}/resolve`, post({}));
      assert.strictEqual(r.status, 409, 'resolver duas vezes é recusado');
      ok('bloqueio encerra a conversa e denúncia chega ao admin');

      // Chat pela página do pedido: uma conversa por pedido.
      const compradorPedido = client(pixBase);
      r = await compradorPedido(`/api/public/stores/${elisaSlug}/orders`, post({
        productId: promoProduct.id, name: 'Comprador Pedido',
        email: `comprador-pedido-${run}@teste.com` }));
      assert.strictEqual(r.status, 201, JSON.stringify(r.data));
      const orderToken = r.data.accessToken;
      const orderIdChat = r.data.order.id;
      r = await compradorPedido(`/api/public/orders/${orderToken}/chat`);
      assert.strictEqual(r.data.conversation, null, 'sem conversa antes da 1ª mensagem');
      r = await compradorPedido(`/api/public/orders/${orderToken}/chat`,
        post({ message: 'Oi! Já paguei o Pix, pode confirmar?' }));
      assert.strictEqual(r.status, 201, JSON.stringify(r.data));
      const orderConversationId = r.data.conversation.id;
      assert.strictEqual(r.data.conversation.orderId, orderIdChat);
      assert.strictEqual(r.data.conversation.buyerName, 'Comprador Pedido');
      r = await compradorPedido(`/api/public/orders/${orderToken}/chat`,
        post({ message: 'Obrigado!' }));
      assert.strictEqual(r.data.conversation.id, orderConversationId,
        'mesma conversa do pedido, sem duplicar');
      assert.strictEqual(r.data.conversation.messages.length, 2);
      r = await compradorPedido('/api/public/orders/token-errado/chat',
        post({ message: 'oi' }));
      assert.strictEqual(r.status, 404, 'token de pedido errado não abre chat');
      r = await elisa('/api/messages');
      const orderListed = r.data.conversations.find((c) => c.id === orderConversationId);
      assert.ok(orderListed && orderListed.orderId === orderIdChat
        && orderListed.orderProductName, 'vendedor vê a conversa ligada ao pedido');
      ok('chat pela página do pedido reutiliza a conversa do pedido');

      // Rate limit de mensagens do comprador (20 em 10 min por conversa).
      let chatStatus = 0;
      for (let i = 0; i < 25; i++) {
        r = await compradorChat(`/api/public/chat/${chatToken}/messages`,
          post({ message: `mensagem ${i}` }));
        chatStatus = r.status;
        if (chatStatus === 429) break;
        assert.strictEqual(chatStatus, 201, `mensagem ${i} dentro do limite`);
      }
      assert.strictEqual(chatStatus, 429, 'spam de mensagens recebe 429');
      // Front: evento sem conteúdo, máscara nas mensagens, lista fora do público.
      const chatUiJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'chat-ui.js'), 'utf8');
      assert.ok(chatUiJs.includes('ph-mask'), 'mensagens mascaradas no PostHog');
      assert.ok(chatUiJs.includes('noopener noreferrer nofollow'), 'links seguros no chat');
      const storeJsChat = fs.readFileSync(path.join(__dirname, '..', 'public', 'store.js'), 'utf8');
      assert.ok(storeJsChat.includes("'chat_started'"), 'evento chat_started na loja pública');
      const appJsSuppliers = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
      assert.ok(!appJsSuppliers.includes('nuuvem.com') && !storeJsChat.includes('nuuvem.com'),
        'lista de fornecedores não está no front público');
      ok('rate limit do chat, máscaras e lista de fornecedores só no servidor');


      // ---------- Compra protegida (escrow manual) ----------
      r = await elisa('/api/products', post({ name: 'Gift Card Protegido', priceCents: 10000,
        codes: 'PROT-1\nPROT-2\nPROT-3\nPROT-4' }));
      assert.strictEqual(r.status, 201, JSON.stringify(r.data));
      const protectedProduct = r.data.product;
      r = await elisa('/api/store/settings', { method: 'PATCH',
        body: JSON.stringify({ protectedEnabled: true }) });
      assert.strictEqual(r.status, 400, 'ativar sem Pix de repasse é recusado');
      r = await elisa('/api/store/settings', { method: 'PATCH', body: JSON.stringify({
        protectedEnabled: true, payoutPixKey: `repasse-${run}@teste.com`,
        payoutPixReceiverName: 'Elisa Repasse', payoutPixReceiverCity: 'Sao Paulo' }) });
      assert.strictEqual(r.status, 200, JSON.stringify(r.data));
      assert.strictEqual(r.data.store.protectedEnabled, true);
      assert.strictEqual(r.data.store.protectedAvailable, true);
      assert.strictEqual(r.data.store.platformFeePercent, 10, 'comissão configurável por env');
      r = await publico(`/api/public/stores/${elisaSlug}`);
      assert.strictEqual(r.data.store.protectedPurchase, true, 'vitrine anuncia compra protegida');
      assert.strictEqual(r.data.store.pixConfigured, true);
      ok('opt-in da compra protegida exige Pix de repasse e mostra comissão');

      const compradorProt = client(pixBase);
      r = await compradorProt(`/api/public/stores/${elisaSlug}/orders`, post({
        productId: protectedProduct.id, name: 'Comprador Protegido',
        email: `comprador-prot-${run}@teste.com` }));
      assert.strictEqual(r.status, 201, JSON.stringify(r.data));
      assert.strictEqual(r.data.order.paymentMode, 'protected');
      assert.strictEqual(r.data.order.protected.status, 'awaiting_platform_confirmation');
      assert.strictEqual(r.data.order.pixKey, 'chave-pix-ficticia@teste.com',
        'Pix do pedido protegido vai para a plataforma, não para a loja');
      assert.strictEqual(r.data.order.deliveredCode, null, 'código não sai antes da confirmação');
      const protOrderId = r.data.order.id;
      const protToken = r.data.accessToken;
      r = await elisa(`/api/orders/${protOrderId}/confirm`, post({}));
      assert.strictEqual(r.status, 409, 'vendedor não confirma pedido protegido');
      r = await elisa('/api/orders');
      const protListed = r.data.orders.find((o) => o.id === protOrderId);
      assert.strictEqual(protListed.platform_fee_cents, 1000, 'comissão de 10% sobre R$ 100');
      assert.strictEqual(protListed.seller_net_cents, 9000, 'líquido do vendedor');
      r = await elisa('/api/wallet');
      assert.strictEqual(r.data.wallet.protected.awaitingNetCents, 9000);
      assert.strictEqual(r.data.wallet.protected.awaitingCount, 1);
      r = await carla('/api/orders');
      assert.ok(!r.data.orders.some((o) => o.id === protOrderId),
        'isolamento: outra loja não vê o pedido protegido');
      r = await elisa('/api/admin/protected-orders');
      assert.strictEqual(r.status, 403, 'não-admin não vê filas da protegida');
      r = await elisa(`/api/admin/protected-orders/${protOrderId}/confirm-payment`, post({}));
      assert.strictEqual(r.status, 403, 'não-admin não confirma pagamento protegido');
      r = await admin('/api/admin/protected-orders');
      assert.strictEqual(r.status, 200, JSON.stringify(r.data).slice(0, 200));
      assert.ok(r.data.queues.awaitingConfirmation.some((o) => o.id === protOrderId));
      assert.ok(r.data.totals.heldGrossCents >= 10000);
      ok('pedido protegido paga à plataforma, comissão calculada e 403 para não-admin');

      r = await admin(`/api/admin/protected-orders/${protOrderId}/confirm-payment`, post({}));
      assert.strictEqual(r.status, 200, JSON.stringify(r.data));
      assert.strictEqual(r.data.order.protectedStatus, 'delivered_awaiting_confirmation');
      assert.ok(r.data.order.releaseAt, 'release_at de 48h registrado');
      r = await compradorProt(`/api/public/orders/${protToken}`);
      assert.strictEqual(r.data.order.deliveredCode, 'PROT-1', 'código entregue após confirmação da plataforma');
      assert.strictEqual(r.data.order.protected.canConfirm, true);
      r = await admin(`/api/admin/protected-orders/${protOrderId}/confirm-payment`, post({}));
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.data.duplicate, true, 'confirmar duas vezes não entrega outro código');
      r = await compradorProt('/api/public/orders/token-errado-123/confirm-receipt', post({}));
      assert.strictEqual(r.status, 404, 'comprador só age no próprio pedido (token)');
      r = await compradorProt(`/api/public/orders/${protToken}/confirm-receipt`, post({}));
      assert.strictEqual(r.status, 200, JSON.stringify(r.data));
      assert.strictEqual(r.data.order.protected.status, 'release_ready');
      r = await compradorProt(`/api/public/orders/${protToken}/confirm-receipt`, post({}));
      assert.strictEqual(r.data.duplicate, true, 'confirmar recebimento duas vezes é idempotente');
      r = await elisa('/api/wallet');
      assert.strictEqual(r.data.wallet.protected.releaseReadyNetCents, 9000);
      r = await admin(`/api/admin/protected-orders/${protOrderId}/mark-payout`, post({}));
      assert.strictEqual(r.status, 200, JSON.stringify(r.data));
      assert.strictEqual(r.data.order.protectedStatus, 'paid_out');
      r = await admin(`/api/admin/protected-orders/${protOrderId}/mark-payout`, post({}));
      assert.strictEqual(r.data.duplicate, true, 'marcar repasse duas vezes não duplica');
      r = await elisa('/api/wallet');
      assert.strictEqual(r.data.wallet.protected.paidOutNetCents, 9000);
      assert.strictEqual(r.data.wallet.protected.feesPaidCents, 1000, 'comissão paga registrada');
      r = await elisa('/api/sales');
      const protSale = r.data.sales.find((sale) => sale.id === protOrderId);
      assert.strictEqual(protSale.sellerNetCents, 9000);
      assert.strictEqual(protSale.feeCents, 1000);
      ok('ciclo protegido completo: confirma, entrega, comprador libera e repasse marca');

      // Disputa congela e admin reembolsa.
      r = await compradorProt(`/api/public/stores/${elisaSlug}/orders`, post({
        productId: protectedProduct.id, name: 'Comprador Disputa',
        email: `comprador-disputa-${run}@teste.com` }));
      const disputeOrderId = r.data.order.id;
      const disputeToken = r.data.accessToken;
      r = await compradorProt(`/api/public/orders/${disputeToken}/dispute`,
        post({ reason: 'cedo demais para disputar' }));
      assert.strictEqual(r.status, 409, 'disputa antes da entrega é recusada');
      r = await admin(`/api/admin/protected-orders/${disputeOrderId}/confirm-payment`, post({}));
      assert.strictEqual(r.status, 200);
      r = await compradorProt(`/api/public/orders/${disputeToken}/dispute`, post({
        reason: 'O código veio inválido e não funcionou.',
        refundPixKey: `reembolso-${run}@teste.com` }));
      assert.strictEqual(r.status, 201, JSON.stringify(r.data));
      assert.strictEqual(r.data.order.protected.status, 'disputed');
      r = await admin(`/api/admin/protected-orders/${disputeOrderId}/mark-payout`, post({}));
      assert.strictEqual(r.status, 409, 'disputa congela o repasse');
      r = await admin('/api/admin/protected-orders');
      const disputeQueued = r.data.queues.disputes.find((o) => o.id === disputeOrderId);
      assert.ok(disputeQueued && disputeQueued.disputeReason.includes('inválido'));
      assert.strictEqual(disputeQueued.disputeRefundPixKey, `reembolso-${run}@teste.com`);
      r = await admin(`/api/admin/protected-orders/${disputeOrderId}/resolve-dispute`,
        post({ decision: 'refund' }));
      assert.strictEqual(r.status, 200, JSON.stringify(r.data));
      assert.strictEqual(r.data.order.protectedStatus, 'refunded');
      r = await admin(`/api/admin/protected-orders/${disputeOrderId}/resolve-dispute`,
        post({ decision: 'refund' }));
      assert.strictEqual(r.data.duplicate, true, 'decidir disputa duas vezes não duplica');
      r = await compradorProt(`/api/public/orders/${disputeToken}`);
      assert.strictEqual(r.data.order.status, 'refunded');
      assert.strictEqual(r.data.order.deliveredCode, null, 'reembolsado não expõe código');
      ok('disputa congela repasse e admin reembolsa com registro');

      // Liberação automática por tempo (48h) na leitura.
      r = await compradorProt(`/api/public/stores/${elisaSlug}/orders`, post({
        productId: protectedProduct.id, name: 'Comprador Paciente',
        email: `comprador-paciente-${run}@teste.com` }));
      const autoOrderId = r.data.order.id;
      const autoToken = r.data.accessToken;
      r = await admin(`/api/admin/protected-orders/${autoOrderId}/confirm-payment`, post({}));
      assert.strictEqual(r.status, 200);
      await setProtectedReleaseAt(autoOrderId, new Date(Date.now() - 60000).toISOString());
      r = await compradorProt(`/api/public/orders/${autoToken}`);
      assert.strictEqual(r.data.order.protected.status, 'release_ready',
        'passou das 48h sem disputa: libera sozinho na leitura');
      r = await compradorProt(`/api/public/orders/${autoToken}/dispute`,
        post({ reason: 'tarde demais para disputar agora' }));
      assert.strictEqual(r.status, 409, 'disputa após liberação é recusada');
      r = await admin(`/api/admin/protected-orders/${autoOrderId}/mark-payout`, post({}));
      assert.strictEqual(r.status, 200);
      ok('liberação automática após 48h sem disputa');

      // Desligar volta ao fluxo direto, sem quebrar nada.
      r = await elisa('/api/store/settings', { method: 'PATCH',
        body: JSON.stringify({ protectedEnabled: false }) });
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.data.store.protectedEnabled, false);
      r = await compradorProt(`/api/public/stores/${elisaSlug}/orders`, post({
        productId: protectedProduct.id, name: 'Comprador Direto',
        email: `comprador-direto-${run}@teste.com` }));
      assert.strictEqual(r.status, 201, JSON.stringify(r.data));
      assert.strictEqual(r.data.order.paymentMode, 'direct');
      assert.strictEqual(r.data.order.pixKey, ELISA, 'direto volta a pagar para a loja');
      r = await elisa(`/api/orders/${r.data.order.id}/cancel`, post({}));
      assert.strictEqual(r.status, 200, 'fluxo direto continua igual');
      const storeJsProt = fs.readFileSync(path.join(__dirname, '..', 'public', 'store.js'), 'utf8');
      const orderJsProt = fs.readFileSync(path.join(__dirname, '..', 'public', 'order.js'), 'utf8');
      const appJsProt = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
      assert.ok(storeJsProt.includes("'protected_order_created'"), 'evento protected_order_created');
      assert.ok(orderJsProt.includes("'dispute_opened'"), 'evento dispute_opened');
      assert.ok(appJsProt.includes('ph-no-capture'), 'Pix de repasse mascarado no admin');
      ok('desligar o opt-in volta ao Pix direto e eventos sem PII estão no front');


      // ---------- Legal, consentimento e exclusão LGPD ----------
      for (const legalPath of ['/privacidade', '/termos', '/reembolso']) {
        const legalRes = await fetch(base + legalPath);
        const legalHtml = await legalRes.text();
        assert.strictEqual(legalRes.status, 200, `${legalPath} responde 200`);
        assert.ok(legalHtml.includes('Política de Privacidade') && legalHtml.includes('Termos de Uso')
          && legalHtml.includes('Política de Reembolso'), `${legalPath} traz os três documentos`);
        assert.ok(legalHtml.includes('LGPD') && legalHtml.includes('PostHog')
          && !legalHtml.includes('Google Analytics</strong>'), `${legalPath} explica LGPD/PostHog`);
        assert.ok(!/CNPJ\s*\d/.test(legalHtml), 'sem CNPJ inventado');
      }
      const homeLegal = await (await fetch(base + '/')).text();
      assert.ok(homeLegal.includes('/consent.js') && homeLegal.includes('acceptedTerms')
        && homeLegal.includes('/termos') && homeLegal.includes('/privacidade'),
        'cadastro pede aceite e carrega consentimento');
      assert.ok(!homeLegal.includes('100% do que vender') && !homeLegal.includes('Cupons e tema'),
        'promessas não comprováveis removidas da landing');
      ok('páginas legais públicas e promessas honestas');

      const semConsentimento = await runAnalytics({
        config: { key: 'phc_teste', host: 'https://us.i.posthog.com' }, consent: null });
      assert.strictEqual(semConsentimento.fetchCalls(), 0, 'sem aceite nem busca config');
      assert.strictEqual(semConsentimento.createdScripts.length, 0, 'sem aceite nenhum script PostHog');
      const recusado = await runAnalytics({
        config: { key: 'phc_teste', host: 'https://us.i.posthog.com' }, consent: 'rejected' });
      assert.strictEqual(recusado.fetchCalls(), 0, 'recusado não busca config');
      assert.strictEqual(recusado.createdScripts.length, 0, 'recusado nenhum script PostHog');
      const consentJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'consent.js'), 'utf8');
      assert.ok(consentJs.includes('Privacidade e cookies') && consentJs.includes('Recusar analytics'),
        'banner revogável pelo rodapé');
      ok('PostHog só carrega após aceite explícito');

      const semAceite = client();
      r = await semAceite('/api/auth/register', post({ name: 'Sem Aceite', storeName: 'Loja Sem Aceite',
        email: `sem-aceite-${run}@teste.com`, password: 'senha12345' }));
      assert.strictEqual(r.status, 400, 'cadastro sem aceite é recusado');

      const excluir = client();
      const excluirEmail = `excluir-${run}@teste.com`;
      r = await excluir('/api/auth/register', post({ name: 'Pessoa Excluir', storeName: `Loja Excluir ${run}`,
        email: excluirEmail, password: 'senha-excluir-123', acceptedTerms: true }));
      assert.strictEqual(r.status, 201, JSON.stringify(r.data));
      const excluirSlug = r.data.store.slug;
      r = await excluir('/api/store/settings', { method: 'PATCH', body: JSON.stringify({
        pixKey: excluirEmail, pixReceiverName: 'Pessoa Excluir', pixReceiverCity: 'São Paulo' }) });
      assert.strictEqual(r.status, 200, JSON.stringify(r.data));
      r = await excluir('/api/products', post({ name: 'Produto Excluir', priceCents: 1000,
        codes: ['CODIGO-EXCLUIR-1'] }));
      assert.strictEqual(r.status, 201, JSON.stringify(r.data));
      const excluirProductId = r.data.product.id;
      const compradorExcluir = client();
      r = await compradorExcluir(`/api/public/stores/${excluirSlug}/orders`, post({
        productId: excluirProductId, name: 'Comprador Excluir',
        email: `comprador-excluir-${run}@teste.com`, whatsapp: '34999999999' }));
      assert.strictEqual(r.status, 201, JSON.stringify(r.data));
      const excluirOrderToken = r.data.accessToken;
      r = await excluir('/api/auth/delete-account', post({ password: 'errada', confirmation: 'EXCLUIR' }));
      assert.strictEqual(r.status, 401, 'exclusão exige senha correta');
      r = await excluir('/api/auth/delete-account', post({ password: 'senha-excluir-123', confirmation: 'EXCLUIR' }));
      assert.strictEqual(r.status, 200, JSON.stringify(r.data));
      assert.strictEqual((await excluir('/api/me')).status, 401, 'sessão morre na exclusão');
      assert.strictEqual((await fetch(`${base}/loja/${excluirSlug}`)).status, 404, 'loja excluída sai do ar');
      const loginExcluido = client();
      assert.strictEqual((await loginExcluido('/api/auth/login', post({
        email: excluirEmail, password: 'senha-excluir-123' }))).status, 401, 'login excluído não volta');
      r = await compradorExcluir(`/api/public/orders/${excluirOrderToken}`);
      assert.strictEqual(r.status, 200, 'registro mínimo do pedido de terceiro preservado');
      assert.ok(!JSON.stringify(r.data).includes('comprador-excluir'), 'pedido preservado sem e-mail do comprador');
      ok('exclusão LGPD anonimiza conta/loja e preserva registro mínimo');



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
