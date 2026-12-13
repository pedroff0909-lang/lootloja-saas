'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { openDb, transaction } = require('./db');
const { hashPassword, verifyPassword, randomToken, tokenHash, slugify } = require('./auth');
const { queueEmail } = require('./email');
const asaas = require('./asaas');

const PORT = Number(process.env.PORT || 3000);
const APP_URL = process.env.APP_URL || `http://localhost:${PORT}`;
const GRACE_DAYS = Number(process.env.PAST_DUE_GRACE_DAYS || 5);
const db = openDb();

function log(level, msg, extra = {}) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), level, msg, ...extra }));
}
function sendJson(res, status, obj, headers = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
  res.end(body);
}
function fail(res, status, error) { sendJson(res, status, { ok: false, error }); }
async function readBody(req) {
  const chunks = []; let size = 0;
  for await (const chunk of req) { size += chunk.length; if (size > 1_000_000) throw new Error('body muito grande'); chunks.push(chunk); }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
function cookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('='); if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function sessionCookie(token, maxAgeSec) {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  return `lootloja_session=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAgeSec}${secure}`;
}
function currentUser(req) {
  const token = cookies(req).lootloja_session;
  if (!token) return null;
  const row = db.prepare(`
    SELECT u.id, u.name, u.email, s.id AS store_id, s.name AS store_name, s.slug AS store_slug, m.role
    FROM sessions se JOIN users u ON u.id = se.user_id
    JOIN memberships m ON m.user_id = u.id
    JOIN stores s ON s.id = m.store_id
    WHERE se.token_hash = ? AND se.expires_at > datetime('now')
    ORDER BY s.id LIMIT 1`).get(tokenHash(token));
  return row || null;
}
function audit(storeId, userId, action, details = {}) {
  db.prepare('INSERT INTO audit_log(store_id,user_id,action,details_json) VALUES (?,?,?,?)')
    .run(storeId, userId, action, JSON.stringify(details));
}
function brl(cents) { return (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }); }
function getSubscription(storeId) {
  return db.prepare(`SELECT sub.*, p.name AS plan_name, p.price_cents, p.max_products
    FROM subscriptions sub JOIN plans p ON p.code = sub.plan_code WHERE sub.store_id = ?`).get(storeId);
}
// Rebaixa para Grátis quem passou da tolerância (peça 9). Chamado no login/checkout e pode ir para cron.
function enforceGrace(storeId) {
  const sub = getSubscription(storeId);
  if (sub && sub.status === 'past_due' && sub.grace_until && new Date(sub.grace_until) < new Date()) {
    db.prepare(`UPDATE subscriptions SET plan_code='gratis', pending_plan_code=NULL, status='active',
      provider_subscription_id=NULL, grace_until=NULL, updated_at=datetime('now') WHERE store_id=?`).run(storeId);
    audit(storeId, null, 'subscription_downgraded_after_grace', {});
    return true;
  }
  return false;
}

const loginAttempts = new Map();
function rateLimited(key) {
  const now = Date.now(); const arr = (loginAttempts.get(key) || []).filter((t) => now - t < 10 * 60 * 1000);
  arr.push(now); loginAttempts.set(key, arr);
  return arr.length > 20;
}

async function handleApi(req, res, url) {
  const method = req.method;
  const p = url.pathname;

  if (p === '/health' && method === 'GET') {
    try { db.prepare('SELECT 1 AS ok').get(); return sendJson(res, 200, { ok: true, service: 'lootloja', paymentMode: asaas.isMock() ? 'mock' : asaas.config().env, time: new Date().toISOString() }); }
    catch (e) { return sendJson(res, 503, { ok: false, error: 'banco indisponível' }); }
  }
  if (p === '/api/plans' && method === 'GET') {
    return sendJson(res, 200, { ok: true, plans: db.prepare('SELECT * FROM plans ORDER BY price_cents').all() });
  }

  // ---------- Auth ----------
  if (p === '/api/auth/register' && method === 'POST') {
    const b = await readBody(req);
    const name = String(b.name || '').trim(); const email = String(b.email || '').trim().toLowerCase();
    const password = String(b.password || ''); const storeName = String(b.storeName || '').trim() || `Loja de ${name}`;
    if (name.length < 2) return fail(res, 400, 'Informe seu nome.');
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return fail(res, 400, 'E-mail inválido.');
    if (password.length < 8) return fail(res, 400, 'A senha precisa de pelo menos 8 caracteres.');
    if (db.prepare('SELECT id FROM users WHERE email=?').get(email)) return fail(res, 409, 'Já existe uma conta com esse e-mail.');
    let slug = slugify(storeName); let n = 1;
    while (db.prepare('SELECT id FROM stores WHERE slug=?').get(slug)) slug = `${slugify(storeName)}-${++n}`;
    const result = transaction(db, () => {
      const user = db.prepare('INSERT INTO users(name,email,password_hash) VALUES (?,?,?)').run(name, email, hashPassword(password));
      const userId = Number(user.lastInsertRowid);
      const store = db.prepare('INSERT INTO stores(owner_user_id,name,slug) VALUES (?,?,?)').run(userId, storeName, slug);
      const storeId = Number(store.lastInsertRowid);
      db.prepare("INSERT INTO memberships(store_id,user_id,role) VALUES (?,?,'owner')").run(storeId, userId);
      db.prepare("INSERT INTO subscriptions(store_id,plan_code,status) VALUES (?,'gratis','active')").run(storeId);
      return { userId, storeId };
    });
    const { userId, storeId } = result;
    await queueEmail(db, { storeId, to: email, template: 'welcome', data: { name, storeName } });
    audit(storeId, userId, 'register', { email });
    const token = randomToken();
    db.prepare("INSERT INTO sessions(user_id,token_hash,expires_at) VALUES (?,?,datetime('now','+30 days'))").run(userId, tokenHash(token));
    return sendJson(res, 201, { ok: true, user: { id: userId, name, email }, store: { id: storeId, name: storeName, slug } },
      { 'Set-Cookie': sessionCookie(token, 30 * 24 * 3600) });
  }
  if (p === '/api/auth/login' && method === 'POST') {
    const b = await readBody(req);
    const email = String(b.email || '').trim().toLowerCase(); const password = String(b.password || '');
    if (rateLimited(`${req.socket.remoteAddress}:${email}`)) return fail(res, 429, 'Muitas tentativas. Aguarde alguns minutos.');
    const user = db.prepare('SELECT * FROM users WHERE email=?').get(email);
    if (!user || !verifyPassword(password, user.password_hash)) return fail(res, 401, 'E-mail ou senha incorretos.');
    const token = randomToken();
    db.prepare("INSERT INTO sessions(user_id,token_hash,expires_at) VALUES (?,?,datetime('now','+30 days'))").run(user.id, tokenHash(token));
    return sendJson(res, 200, { ok: true, user: { id: user.id, name: user.name, email: user.email } },
      { 'Set-Cookie': sessionCookie(token, 30 * 24 * 3600) });
  }
  if (p === '/api/auth/logout' && method === 'POST') {
    const token = cookies(req).lootloja_session;
    if (token) db.prepare('DELETE FROM sessions WHERE token_hash=?').run(tokenHash(token));
    return sendJson(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie('', 0) });
  }
  if (p === '/api/auth/forgot-password' && method === 'POST') {
    const b = await readBody(req);
    const email = String(b.email || '').trim().toLowerCase();
    const user = db.prepare('SELECT * FROM users WHERE email=?').get(email);
    // Resposta sempre igual, para não revelar se o e-mail existe.
    if (user) {
      const token = randomToken();
      db.prepare("INSERT INTO password_resets(user_id,token_hash,expires_at) VALUES (?,?,datetime('now','+1 hour'))").run(user.id, tokenHash(token));
      await queueEmail(db, { to: email, template: 'password_reset', data: { name: user.name, resetUrl: `${APP_URL}/?reset=${token}` } });
    }
    return sendJson(res, 200, { ok: true, message: 'Se o e-mail existir, enviamos o link de recuperação.' });
  }
  if (p === '/api/auth/reset-password' && method === 'POST') {
    const b = await readBody(req);
    const token = String(b.token || ''); const password = String(b.password || '');
    if (password.length < 8) return fail(res, 400, 'A senha precisa de pelo menos 8 caracteres.');
    const row = db.prepare("SELECT * FROM password_resets WHERE token_hash=? AND used_at IS NULL AND expires_at > datetime('now')").get(tokenHash(token));
    if (!row) return fail(res, 400, 'Link inválido ou expirado. Peça um novo.');
    transaction(db, () => {
      db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(hashPassword(password), row.user_id);
      db.prepare("UPDATE password_resets SET used_at=datetime('now') WHERE id=?").run(row.id);
      db.prepare('DELETE FROM sessions WHERE user_id=?').run(row.user_id);
    });
    return sendJson(res, 200, { ok: true, message: 'Senha alterada. Faça login novamente.' });
  }

  // ---------- Webhook Asaas (sem login; protegido por token quando configurado) ----------
  if (p === '/webhooks/asaas' && method === 'POST') {
    const expected = process.env.ASAAS_WEBHOOK_TOKEN || '';
    if (expected && req.headers['asaas-access-token'] !== expected) return fail(res, 401, 'token de webhook inválido');
    const b = await readBody(req);
    const eventType = String(b.event || 'UNKNOWN');
    const payment = b.payment || {};
    const eventId = String(b.id || `${eventType}:${payment.id || 'sem-pagamento'}`);
    const inserted = db.prepare('INSERT OR IGNORE INTO webhook_events(provider,event_id,event_type,payload_json) VALUES (?,?,?,?)')
      .run('asaas', eventId, eventType, JSON.stringify(b));
    if (Number(inserted.changes) === 0) {
      // Idempotência: evento repetido não libera plano duas vezes.
      return sendJson(res, 200, { ok: true, duplicate: true });
    }
    const payRow = payment.id
      ? db.prepare('SELECT * FROM payments WHERE provider_payment_id=?').get(String(payment.id)) : null;
    // Em mock, o checkout já grava provider_payment_id; em produção, casa pelo id do Asaas.
    if (payRow && ['PAYMENT_CONFIRMED', 'PAYMENT_RECEIVED'].includes(eventType)) {
      transaction(db, () => {
        db.prepare("UPDATE payments SET status='confirmed', paid_at=datetime('now'), updated_at=datetime('now') WHERE id=?").run(payRow.id);
        db.prepare(`UPDATE subscriptions SET plan_code=COALESCE(pending_plan_code, plan_code), pending_plan_code=NULL,
          status='active', grace_until=NULL, current_period_end=datetime('now','+30 days'), updated_at=datetime('now')
          WHERE store_id=?`).run(payRow.store_id);
      });
      const sub = getSubscription(payRow.store_id);
      const owner = db.prepare('SELECT u.email FROM stores s JOIN users u ON u.id=s.owner_user_id WHERE s.id=?').get(payRow.store_id);
      if (owner) await queueEmail(db, { storeId: payRow.store_id, to: owner.email, template: 'payment_confirmed',
        data: { planName: sub.plan_name, amount: brl(payRow.amount_cents) } });
      audit(payRow.store_id, null, 'payment_confirmed_webhook', { eventId });
    } else if (payRow && eventType === 'PAYMENT_OVERDUE') {
      transaction(db, () => {
        db.prepare("UPDATE payments SET status='overdue', updated_at=datetime('now') WHERE id=?").run(payRow.id);
        db.prepare(`UPDATE subscriptions SET status='past_due', grace_until=datetime('now', ?), updated_at=datetime('now') WHERE store_id=?`)
          .run(`+${GRACE_DAYS} days`, payRow.store_id);
      });
      const sub = getSubscription(payRow.store_id);
      const owner = db.prepare('SELECT u.email FROM stores s JOIN users u ON u.id=s.owner_user_id WHERE s.id=?').get(payRow.store_id);
      if (owner) await queueEmail(db, { storeId: payRow.store_id, to: owner.email, template: 'payment_overdue',
        data: { planName: sub.plan_name, invoiceUrl: payRow.invoice_url } });
      audit(payRow.store_id, null, 'payment_overdue_webhook', { eventId });
    }
    return sendJson(res, 200, { ok: true, duplicate: false });
  }

  // ---------- Daqui para baixo exige login ----------
  const user = currentUser(req);
  if (!user) return fail(res, 401, 'Faça login para continuar.');
  enforceGrace(user.store_id);

  if (p === '/api/me' && method === 'GET') {
    const sub = getSubscription(user.store_id);
    return sendJson(res, 200, { ok: true, user: { id: user.id, name: user.name, email: user.email },
      store: { id: user.store_id, name: user.store_name, slug: user.store_slug },
      subscription: { plan: sub.plan_code, planName: sub.plan_name, status: sub.status, maxProducts: sub.max_products, currentPeriodEnd: sub.current_period_end },
      paymentMode: asaas.isMock() ? 'mock' : asaas.config().env });
  }
  if (p === '/api/store' && method === 'PATCH') {
    const b = await readBody(req); const name = String(b.name || '').trim();
    if (name.length < 2) return fail(res, 400, 'Nome da loja muito curto.');
    db.prepare('UPDATE stores SET name=? WHERE id=?').run(name, user.store_id);
    return sendJson(res, 200, { ok: true, store: { id: user.store_id, name } });
  }

  // Produtos — SEMPRE filtrados por store_id do usuário logado (isolamento).
  if (p === '/api/products' && method === 'GET') {
    const products = db.prepare(`SELECT pr.*, (SELECT COUNT(*) FROM stock_codes sc WHERE sc.product_id=pr.id AND sc.status='available') AS stock_available
      FROM products pr WHERE pr.store_id=? ORDER BY pr.id DESC`).all(user.store_id);
    return sendJson(res, 200, { ok: true, products });
  }
  if (p === '/api/products' && method === 'POST') {
    const b = await readBody(req);
    const name = String(b.name || '').trim();
    const priceCents = Math.round(Number(b.priceCents));
    if (name.length < 2) return fail(res, 400, 'Informe o nome do produto.');
    if (!Number.isFinite(priceCents) || priceCents < 0) return fail(res, 400, 'Preço inválido (use centavos, ex.: 1990 = R$ 19,90).');
    const sub = getSubscription(user.store_id);
    const count = db.prepare('SELECT COUNT(*) AS c FROM products WHERE store_id=? AND active=1').get(user.store_id).c;
    if (sub.max_products !== null && count >= sub.max_products) {
      return fail(res, 403, `Limite do plano ${sub.plan_name}: até ${sub.max_products} produtos. Faça upgrade para cadastrar mais.`);
    }
    const info = db.prepare('INSERT INTO products(store_id,name,description,price_cents) VALUES (?,?,?,?)')
      .run(user.store_id, name, String(b.description || ''), priceCents);
    return sendJson(res, 201, { ok: true, product: db.prepare('SELECT * FROM products WHERE id=? AND store_id=?').get(Number(info.lastInsertRowid), user.store_id) });
  }
  const productMatch = p.match(/^\/api\/products\/(\d+)$/);
  if (productMatch && method === 'GET') {
    const product = db.prepare('SELECT * FROM products WHERE id=? AND store_id=?').get(Number(productMatch[1]), user.store_id);
    if (!product) return fail(res, 404, 'Produto não encontrado na sua loja.');
    return sendJson(res, 200, { ok: true, product });
  }
  if (productMatch && method === 'DELETE') {
    const info = db.prepare('UPDATE products SET active=0 WHERE id=? AND store_id=?').run(Number(productMatch[1]), user.store_id);
    if (Number(info.changes) === 0) return fail(res, 404, 'Produto não encontrado na sua loja.');
    return sendJson(res, 200, { ok: true });
  }
  const codesMatch = p.match(/^\/api\/products\/(\d+)\/codes$/);
  if (codesMatch && method === 'POST') {
    const product = db.prepare('SELECT * FROM products WHERE id=? AND store_id=?').get(Number(codesMatch[1]), user.store_id);
    if (!product) return fail(res, 404, 'Produto não encontrado na sua loja.');
    const b = await readBody(req);
    const codes = (Array.isArray(b.codes) ? b.codes : []).map((c) => String(c).trim()).filter(Boolean).slice(0, 500);
    if (!codes.length) return fail(res, 400, 'Envie ao menos um código em "codes".');
    const insert = db.prepare('INSERT INTO stock_codes(store_id,product_id,code) VALUES (?,?,?)');
    transaction(db, () => { for (const code of codes) insert.run(user.store_id, product.id, code); });
    return sendJson(res, 201, { ok: true, added: codes.length });
  }

  if (p === '/api/customers' && method === 'GET') {
    return sendJson(res, 200, { ok: true, customers: db.prepare('SELECT * FROM customers WHERE store_id=? ORDER BY id DESC').all(user.store_id) });
  }
  if (p === '/api/customers' && method === 'POST') {
    const b = await readBody(req);
    const name = String(b.name || '').trim(); const email = String(b.email || '').trim().toLowerCase();
    if (name.length < 2 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return fail(res, 400, 'Nome ou e-mail do cliente inválido.');
    const info = db.prepare('INSERT OR IGNORE INTO customers(store_id,name,email) VALUES (?,?,?)').run(user.store_id, name, email);
    const customer = db.prepare('SELECT * FROM customers WHERE store_id=? AND email=?').get(user.store_id, email);
    return sendJson(res, Number(info.changes) ? 201 : 200, { ok: true, customer });
  }
  if (p === '/api/orders' && method === 'GET') {
    return sendJson(res, 200, { ok: true, orders: db.prepare(`SELECT o.*, pr.name AS product_name FROM orders o
      JOIN products pr ON pr.id=o.product_id WHERE o.store_id=? ORDER BY o.id DESC`).all(user.store_id) });
  }
  if (p === '/api/orders' && method === 'POST') {
    const b = await readBody(req);
    const product = db.prepare('SELECT * FROM products WHERE id=? AND store_id=? AND active=1').get(Number(b.productId), user.store_id);
    if (!product) return fail(res, 404, 'Produto não encontrado na sua loja.');
    let customerId = null;
    if (b.customerEmail) {
      const email = String(b.customerEmail).trim().toLowerCase();
      db.prepare('INSERT OR IGNORE INTO customers(store_id,name,email) VALUES (?,?,?)').run(user.store_id, String(b.customerName || email), email);
      customerId = db.prepare('SELECT id FROM customers WHERE store_id=? AND email=?').get(user.store_id, email).id;
    }
    const code = db.prepare("SELECT * FROM stock_codes WHERE product_id=? AND store_id=? AND status='available' ORDER BY id LIMIT 1").get(product.id, user.store_id);
    const info = db.prepare('INSERT INTO orders(store_id,product_id,customer_id,status,total_cents,delivered_code) VALUES (?,?,?,?,?,?)')
      .run(user.store_id, product.id, customerId, code ? 'delivered' : 'paid', product.price_cents, code ? code.code : null);
    const orderId = Number(info.lastInsertRowid);
    if (code) db.prepare("UPDATE stock_codes SET status='delivered', delivered_order_id=? WHERE id=?").run(orderId, code.id);
    return sendJson(res, 201, { ok: true, order: db.prepare('SELECT * FROM orders WHERE id=? AND store_id=?').get(orderId, user.store_id) });
  }

  // Assinatura / checkout
  if (p === '/api/subscription' && method === 'GET') {
    const sub = getSubscription(user.store_id);
    const payments = db.prepare('SELECT * FROM payments WHERE store_id=? ORDER BY id DESC LIMIT 20').all(user.store_id);
    return sendJson(res, 200, { ok: true, subscription: sub, payments, paymentMode: asaas.isMock() ? 'mock' : asaas.config().env });
  }
  if (p === '/api/subscription/checkout' && method === 'POST') {
    const b = await readBody(req);
    const plan = db.prepare('SELECT * FROM plans WHERE code=?').get(String(b.plan || ''));
    if (!plan || plan.code === 'gratis') return fail(res, 400, 'Escolha o plano Pro ou Loja para assinar.');
    const sub = getSubscription(user.store_id);
    const store = db.prepare('SELECT * FROM stores WHERE id=?').get(user.store_id);
    let result;
    try {
      result = await asaas.createSubscription({ store, owner: user, plan, existingCustomerId: sub.provider_customer_id });
    } catch (err) {
      log('error', 'asaas_checkout_failed', { error: String(err.message || err) });
      return fail(res, 502, 'Não foi possível criar a cobrança no gateway agora. Tente novamente.');
    }
    const paymentInfo = db.prepare(`INSERT INTO payments(store_id,subscription_id,provider,provider_payment_id,plan_code,amount_cents,status,invoice_url,pix_payload,due_date)
      VALUES (?,?,?,?,?,?,?,?,?,date('now'))`)
      .run(user.store_id, sub.id, result.provider, result.paymentId, plan.code, plan.price_cents, 'pending', result.invoiceUrl, result.pixPayload);
    db.prepare(`UPDATE subscriptions SET pending_plan_code=?, status='pending', provider=?, provider_customer_id=?,
      provider_subscription_id=?, updated_at=datetime('now') WHERE store_id=?`)
      .run(plan.code, result.provider, result.customerId, result.subscriptionId, user.store_id);
    await queueEmail(db, { storeId: user.store_id, to: user.email, template: 'charge_created',
      data: { planName: plan.name, amount: brl(plan.price_cents), invoiceUrl: result.invoiceUrl } });
    audit(user.store_id, user.id, 'checkout_created', { plan: plan.code, provider: result.provider });
    return sendJson(res, 201, { ok: true, mode: result.provider,
      message: result.provider === 'mock'
        ? 'Checkout MOCK criado (nenhuma cobrança real). Simule o webhook para liberar o plano.'
        : 'Cobrança criada no Asaas. O plano libera quando o webhook confirmar o pagamento.',
      payment: { id: Number(paymentInfo.lastInsertRowid), providerPaymentId: result.paymentId, amountCents: plan.price_cents, invoiceUrl: result.invoiceUrl, pixPayload: result.pixPayload } });
  }
  if (p === '/api/subscription/cancel' && method === 'POST') {
    const sub = getSubscription(user.store_id);
    try { await asaas.cancelSubscription(sub.provider_subscription_id); } catch { /* cancelamento local continua */ }
    db.prepare(`UPDATE subscriptions SET plan_code='gratis', pending_plan_code=NULL, status='active',
      provider_subscription_id=NULL, canceled_at=datetime('now'), updated_at=datetime('now') WHERE store_id=?`).run(user.store_id);
    audit(user.store_id, user.id, 'subscription_canceled', {});
    return sendJson(res, 200, { ok: true, message: 'Assinatura cancelada. Sua loja voltou para o plano Grátis.' });
  }

  // Inspeção da outbox só fora de produção (para testar e-mails localmente).
  if (p === '/api/dev/outbox' && method === 'GET' && process.env.NODE_ENV !== 'production') {
    return sendJson(res, 200, { ok: true, emails: db.prepare('SELECT * FROM email_outbox ORDER BY id DESC LIMIT 50').all() });
  }

  return fail(res, 404, 'Rota não encontrada.');
}

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript' };
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    if (url.pathname.startsWith('/api/') || url.pathname === '/health' || url.pathname.startsWith('/webhooks/')) {
      return await handleApi(req, res, url);
    }
    const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    if (!['index.html', 'styles.css', 'app.js'].includes(file)) { res.writeHead(404); return res.end('Não encontrado'); }
    const full = path.join(__dirname, '..', 'public', file);
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] });
    return res.end(fs.readFileSync(full));
  } catch (err) {
    log('error', 'request_failed', { path: url.pathname, error: String(err.message || err) });
    if (!res.headersSent) return fail(res, 500, 'Erro interno. Tente novamente.');
    return res.end();
  }
});

if (require.main === module) {
  server.listen(PORT, () => log('info', 'lootloja_started', { port: PORT, paymentMode: asaas.isMock() ? 'mock' : asaas.config().env }));
}
module.exports = { server, db };
