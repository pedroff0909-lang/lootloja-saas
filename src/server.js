'use strict';
// LootLoja — servidor HTTP + API + webhook.
//
// Dois jeitos de rodar o MESMO código:
//   Local / Render (Docker): `node src/server.js` abre a porta (listen) e
//     serve também os arquivos de public/.
//   Vercel (serverless): api/index.js importa o `handler` daqui; a Vercel
//     serve public/ pela CDN e só chama a função para /api/*, /health e
//     /webhooks/*. Nada é gravado no filesystem — o banco é o Postgres da
//     DATABASE_URL (ver src/db.js).
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { getDb } = require('./db');
const { hashPassword, verifyPassword, randomToken, tokenHash, slugify } = require('./auth');
const { queueEmail } = require('./email');
const asaas = require('./asaas');
const pix = require('./pix');
const crypto = require('node:crypto');

const PORT = Number(process.env.PORT || 3000);
// Domínio base FIXO para links enviados por e-mail (ex.: recuperação de
// senha). NUNCA montar link com valor vindo do request (header Host,
// X-Forwarded-Host etc.): um atacante forjaria o Host e o link do e-mail
// apontaria para o domínio dele (host header attack). Em produção, defina
// APP_URL com o domínio oficial; os fallbacks abaixo são só variáveis do
// ambiente da Vercel/local, também fora do controle de quem faz o request.
const APP_URL = (process.env.APP_URL
  || (process.env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}` : null)
  || (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : null)
  || `http://localhost:${PORT}`).replace(/\/+$/, '');
const GRACE_DAYS = Number(process.env.PAST_DUE_GRACE_DAYS || 5);
const db = getDb();

const nowIso = () => new Date().toISOString();
const daysFromNowIso = (days) => new Date(Date.now() + days * 24 * 3600 * 1000).toISOString();
const minutesFromNowIso = (minutes) => new Date(Date.now() + minutes * 60 * 1000).toISOString();
// TTL curto do link de recuperação de senha.
const PASSWORD_RESET_TTL_MINUTES = 15;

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
  // Na Vercel o corpo pode já vir lido em req.body; localmente lemos o stream.
  if (req.body !== undefined && req.body !== null && req.body !== '') {
    return typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
  }
  const chunks = []; let size = 0;
  for await (const chunk of req) { size += chunk.length; if (size > 1_500_000) throw new Error('body muito grande'); chunks.push(chunk); }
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
  const secure = process.env.NODE_ENV === 'production' || process.env.VERCEL ? '; Secure' : '';
  return `lootloja_session=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAgeSec}${secure}`;
}
async function currentUser(req) {
  const token = cookies(req).lootloja_session;
  if (!token) return null;
  const row = await db.get(`
    SELECT u.id, u.name, u.email, s.id AS store_id, s.name AS store_name, s.slug AS store_slug, m.role
    FROM sessions se JOIN users u ON u.id = se.user_id
    JOIN memberships m ON m.user_id = u.id
    JOIN stores s ON s.id = m.store_id
    WHERE se.token_hash = ? AND se.expires_at > ?
    ORDER BY s.id LIMIT 1`, tokenHash(token), nowIso());
  return row || null;
}
async function audit(storeId, userId, action, details = {}) {
  await db.run('INSERT INTO audit_log(store_id,user_id,action,details_json) VALUES (?,?,?,?)',
    storeId, userId, action, JSON.stringify(details));
}
function brl(cents) { return (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }); }
async function getSubscription(storeId, runner = db) {
  return runner.get(`SELECT sub.*, p.name AS plan_name, p.price_cents, p.max_products
    FROM subscriptions sub JOIN plans p ON p.code = sub.plan_code WHERE sub.store_id = ?`, storeId);
}
// Rebaixa para Grátis quem passou da tolerância (peça 9). Chamado no login/checkout e pode ir para cron.
async function enforceGrace(storeId) {
  const sub = await getSubscription(storeId);
  if (sub && sub.status === 'past_due' && sub.grace_until && new Date(sub.grace_until) < new Date()) {
    await db.run(`UPDATE subscriptions SET plan_code='gratis', pending_plan_code=NULL, status='active',
      provider_subscription_id=NULL, grace_until=NULL, updated_at=? WHERE store_id=?`, nowIso(), storeId);
    await audit(storeId, null, 'subscription_downgraded_after_grace', {});
    return true;
  }
  return false;
}

// Limite simples de tentativas de login. Em serverless vale por instância
// (não é global) — suficiente para o começo; trocar por algo compartilhado
// se o abuso aparecer.
const loginAttempts = new Map();
function rateLimited(key) {
  const now = Date.now(); const arr = (loginAttempts.get(key) || []).filter((t) => now - t < 10 * 60 * 1000);
  arr.push(now); loginAttempts.set(key, arr);
  return arr.length > 20;
}

// ---------- Pix manual (Nubank) ----------
function paymentMode() {
  if (!asaas.isMock()) return asaas.config().env;
  return pix.isConfigured() ? 'pix-manual' : 'mock';
}
function newTxid() {
  // txid do BR Code: até 25 caracteres alfanuméricos, único por solicitação.
  return ('LL' + Date.now().toString(36) + crypto.randomBytes(6).toString('hex')).toUpperCase().slice(0, 25);
}
function pixPayloadFor(request) {
  const c = pix.config();
  const brCode = pix.buildBrCode({
    key: c.key, receiverName: c.receiverName, receiverCity: c.receiverCity,
    amountCents: request.amount_cents, txid: request.txid,
  });
  return { brCode, qrSvg: pix.qrSvg(brCode), pixKey: c.key, receiverName: c.receiverName };
}
function publicRequest(r) {
  return {
    id: r.id, plan: r.plan, amountCents: r.amount_cents, status: r.status,
    txid: r.txid, createdAt: r.created_at, decidedAt: r.decided_at,
  };
}


// ---------- Produtos: validação de imagem/códigos ----------
const MAX_IMAGE_BYTES = 400 * 1024; // imagem já comprimida no navegador
// Só aceita data URL de imagem (jpeg/png/webp) com tamanho e assinatura
// (magic bytes) conferidos — nunca confia só no que o cliente declarou.
function validateImageData(value) {
  if (value === undefined || value === null || value === '') return { imageData: null };
  const str = String(value);
  const m = str.match(/^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/);
  if (!m) return { error: 'Imagem inválida. Envie uma foto JPG, PNG ou WebP.' };
  let buf;
  try { buf = Buffer.from(m[2], 'base64'); } catch { return { error: 'Imagem inválida. Envie uma foto JPG, PNG ou WebP.' }; }
  if (!buf.length) return { error: 'Imagem inválida. Envie uma foto JPG, PNG ou WebP.' };
  if (buf.length > MAX_IMAGE_BYTES) return { error: 'Imagem muito grande (máx. 400 KB depois de comprimida). Tente outra foto.' };
  const kind = m[1];
  const magicOk = kind === 'jpeg'
    ? buf[0] === 0xff && buf[1] === 0xd8
    : kind === 'png'
      ? buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
      : buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP';
  if (!magicOk) return { error: 'Imagem inválida. Envie uma foto JPG, PNG ou WebP.' };
  return { imageData: str };
}
function validateImageUrl(value) {
  if (value === undefined || value === null || String(value).trim() === '') return { imageUrl: null };
  const str = String(value).trim();
  if (str.length > 500) return { error: 'URL da imagem muito longa.' };
  let url;
  try { url = new URL(str); } catch { return { error: 'URL da imagem inválida.' }; }
  if (!['http:', 'https:'].includes(url.protocol)) return { error: 'A URL da imagem precisa começar com http:// ou https://.' };
  return { imageUrl: str };
}
// Códigos de estoque: aceita array ou texto com um código por linha.
function parseCodes(input) {
  const raw = Array.isArray(input) ? input : String(input || '').split(/\r?\n/);
  const seen = new Set(); const codes = [];
  for (const item of raw) {
    const code = String(item).trim();
    if (!code || seen.has(code)) continue;
    seen.add(code); codes.push(code.slice(0, 500));
    if (codes.length >= 500) break;
  }
  return codes;
}
// Valida os campos editáveis do produto. Com partial=true (PATCH), só
// valida/devolve os campos presentes no corpo.
function validateProductFields(b, { partial = false } = {}) {
  const out = {};
  const has = (k) => Object.prototype.hasOwnProperty.call(b, k);
  if (!partial || has('name')) {
    out.name = String(b.name || '').trim().slice(0, 120);
    if (out.name.length < 2) return { error: 'Informe o nome do produto.' };
  }
  if (!partial || has('priceCents')) {
    out.priceCents = Math.round(Number(b.priceCents));
    if (!Number.isFinite(out.priceCents) || out.priceCents < 0) {
      return { error: 'Preço inválido (use centavos, ex.: 1990 = R$ 19,90).' };
    }
  }
  if (!partial || has('description')) out.description = String(b.description || '').trim().slice(0, 2000);
  if (!partial || has('category')) out.category = String(b.category || '').trim().slice(0, 60);
  if (!partial || has('imageData')) {
    const v = validateImageData(b.imageData);
    if (v.error) return v;
    out.imageData = v.imageData;
  }
  if (!partial || has('imageUrl')) {
    const v = validateImageUrl(b.imageUrl);
    if (v.error) return v;
    out.imageUrl = v.imageUrl;
  }
  if (partial && has('active')) out.active = b.active === true || b.active === 1 || b.active === 'true';
  return { fields: out };
}
async function productWithStock(storeId, productId, runner = db) {
  return runner.get(`SELECT pr.*, (SELECT COUNT(*) FROM stock_codes sc WHERE sc.product_id=pr.id AND sc.status='available') AS stock_available
    FROM products pr WHERE pr.id=? AND pr.store_id=?`, productId, storeId);
}

async function handleApi(req, res, url) {
  const method = req.method;
  const p = url.pathname;

  if (p === '/health' && method === 'GET') {
    try {
      await db.get('SELECT 1 AS ok');
      return sendJson(res, 200, { ok: true, service: 'lootloja', database: db.kind, paymentMode: paymentMode(), time: new Date().toISOString() });
    } catch (e) { return sendJson(res, 503, { ok: false, error: 'banco indisponível' }); }
  }
  if (p === '/api/plans' && method === 'GET') {
    return sendJson(res, 200, { ok: true, plans: await db.all('SELECT * FROM plans ORDER BY price_cents') });
  }

  // ---------- Auth ----------
  if (p === '/api/auth/register' && method === 'POST') {
    const b = await readBody(req);
    const name = String(b.name || '').trim(); const email = String(b.email || '').trim().toLowerCase();
    const password = String(b.password || ''); const storeName = String(b.storeName || '').trim() || `Loja de ${name}`;
    if (name.length < 2) return fail(res, 400, 'Informe seu nome.');
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return fail(res, 400, 'E-mail inválido.');
    if (password.length < 8) return fail(res, 400, 'A senha precisa de pelo menos 8 caracteres.');
    if (await db.get('SELECT id FROM users WHERE email=?', email)) return fail(res, 409, 'Já existe uma conta com esse e-mail.');
    let slug = slugify(storeName); let n = 1;
    while (await db.get('SELECT id FROM stores WHERE slug=?', slug)) slug = `${slugify(storeName)}-${++n}`;
    const passwordHash = hashPassword(password);
    let result;
    try {
      result = await db.transaction(async (tx) => {
        const user = await tx.run('INSERT INTO users(name,email,password_hash) VALUES (?,?,?) RETURNING id', name, email, passwordHash);
        const userId = Number(user.lastInsertRowid);
        const store = await tx.run('INSERT INTO stores(owner_user_id,name,slug) VALUES (?,?,?) RETURNING id', userId, storeName, slug);
        const storeId = Number(store.lastInsertRowid);
        await tx.run("INSERT INTO memberships(store_id,user_id,role) VALUES (?,?,'owner')", storeId, userId);
        await tx.run("INSERT INTO subscriptions(store_id,plan_code,status) VALUES (?,'gratis','active')", storeId);
        return { userId, storeId };
      });
    } catch (err) {
      // Corrida entre dois cadastros com o mesmo e-mail/slug: o UNIQUE barra.
      if (/unique|duplicate/i.test(String(err.message || err))) return fail(res, 409, 'Já existe uma conta com esse e-mail.');
      throw err;
    }
    const { userId, storeId } = result;
    await queueEmail(db, { storeId, to: email, template: 'welcome', data: { name, storeName } });
    await audit(storeId, userId, 'register', { email });
    const token = randomToken();
    await db.run('INSERT INTO sessions(user_id,token_hash,expires_at) VALUES (?,?,?)', userId, tokenHash(token), daysFromNowIso(30));
    return sendJson(res, 201, { ok: true, user: { id: userId, name, email }, store: { id: storeId, name: storeName, slug } },
      { 'Set-Cookie': sessionCookie(token, 30 * 24 * 3600) });
  }
  if (p === '/api/auth/login' && method === 'POST') {
    const b = await readBody(req);
    const email = String(b.email || '').trim().toLowerCase(); const password = String(b.password || '');
    const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()
      || (req.socket && req.socket.remoteAddress) || 'sem-ip';
    if (rateLimited(`${ip}:${email}`)) return fail(res, 429, 'Muitas tentativas. Aguarde alguns minutos.');
    const user = await db.get('SELECT * FROM users WHERE email=?', email);
    if (!user || !verifyPassword(password, user.password_hash)) return fail(res, 401, 'E-mail ou senha incorretos.');
    const token = randomToken();
    await db.run('INSERT INTO sessions(user_id,token_hash,expires_at) VALUES (?,?,?)', user.id, tokenHash(token), daysFromNowIso(30));
    return sendJson(res, 200, { ok: true, user: { id: user.id, name: user.name, email: user.email } },
      { 'Set-Cookie': sessionCookie(token, 30 * 24 * 3600) });
  }
  if (p === '/api/auth/logout' && method === 'POST') {
    const token = cookies(req).lootloja_session;
    if (token) await db.run('DELETE FROM sessions WHERE token_hash=?', tokenHash(token));
    return sendJson(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie('', 0) });
  }
  if (p === '/api/auth/forgot-password' && method === 'POST') {
    const b = await readBody(req);
    const email = String(b.email || '').trim().toLowerCase();
    const user = await db.get('SELECT * FROM users WHERE email=?', email);
    // Resposta sempre igual, para não revelar se o e-mail existe.
    if (user) {
      const token = randomToken(); // 32 bytes aleatórios (crypto.randomBytes)
      await db.transaction(async (tx) => {
        // Novo pedido invalida qualquer link anterior ainda válido.
        await tx.run('UPDATE password_resets SET used_at=? WHERE user_id=? AND used_at IS NULL', nowIso(), user.id);
        await tx.run('INSERT INTO password_resets(user_id,token_hash,expires_at) VALUES (?,?,?)',
          user.id, tokenHash(token), minutesFromNowIso(PASSWORD_RESET_TTL_MINUTES));
      });
      // Link montado só com o domínio fixo (APP_URL), nunca com o Host do request.
      await queueEmail(db, { to: email, template: 'password_reset', data: { name: user.name, resetUrl: `${APP_URL}/?reset=${token}` } });
    }
    return sendJson(res, 200, { ok: true, message: 'Se o e-mail existir, enviamos o link de recuperação.' });
  }
  if (p === '/api/auth/reset-password' && method === 'POST') {
    const b = await readBody(req);
    const token = String(b.token || ''); const password = String(b.password || '');
    if (password.length < 8) return fail(res, 400, 'A senha precisa de pelo menos 8 caracteres.');
    const row = await db.get('SELECT * FROM password_resets WHERE token_hash=? AND used_at IS NULL AND expires_at > ?', tokenHash(token), nowIso());
    if (!row) return fail(res, 400, 'Link inválido ou expirado. Peça um novo.');
    const passwordHash = hashPassword(password);
    await db.transaction(async (tx) => {
      await tx.run('UPDATE users SET password_hash=? WHERE id=?', passwordHash, row.user_id);
      // Uso único: o token morre aqui e não funciona uma segunda vez.
      await tx.run('UPDATE password_resets SET used_at=? WHERE id=?', nowIso(), row.id);
      await tx.run('DELETE FROM sessions WHERE user_id=?', row.user_id);
    });
    // Aviso ao dono da conta: se não foi ele, ele descobre na hora.
    // Sem token nem senha no e-mail. Falha no aviso não desfaz a troca.
    try {
      const owner = await db.get('SELECT name, email FROM users WHERE id=?', row.user_id);
      if (owner) {
        const changedAt = new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
        await queueEmail(db, { to: owner.email, template: 'password_changed', data: { name: owner.name, changedAt } });
      }
    } catch (err) {
      log('error', 'password_changed_email_failed', { error: String(err.message || err) });
    }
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
    const inserted = await db.run(
      'INSERT INTO webhook_events(provider,event_id,event_type,payload_json) VALUES (?,?,?,?) ON CONFLICT(provider,event_id) DO NOTHING RETURNING id',
      'asaas', eventId, eventType, JSON.stringify(b));
    if (Number(inserted.changes) === 0) {
      // Idempotência: evento repetido não libera plano duas vezes.
      return sendJson(res, 200, { ok: true, duplicate: true });
    }
    const payRow = payment.id
      ? await db.get('SELECT * FROM payments WHERE provider_payment_id=?', String(payment.id)) : null;
    // Em mock, o checkout já grava provider_payment_id; em produção, casa pelo id do Asaas.
    if (payRow && ['PAYMENT_CONFIRMED', 'PAYMENT_RECEIVED'].includes(eventType)) {
      await db.transaction(async (tx) => {
        await tx.run("UPDATE payments SET status='confirmed', paid_at=?, updated_at=? WHERE id=?", nowIso(), nowIso(), payRow.id);
        await tx.run(`UPDATE subscriptions SET plan_code=COALESCE(pending_plan_code, plan_code), pending_plan_code=NULL,
          status='active', grace_until=NULL, current_period_end=?, updated_at=?
          WHERE store_id=?`, daysFromNowIso(30), nowIso(), payRow.store_id);
      });
      const sub = await getSubscription(payRow.store_id);
      const owner = await db.get('SELECT u.email FROM stores s JOIN users u ON u.id=s.owner_user_id WHERE s.id=?', payRow.store_id);
      if (owner) await queueEmail(db, { storeId: payRow.store_id, to: owner.email, template: 'payment_confirmed',
        data: { planName: sub.plan_name, amount: brl(payRow.amount_cents) } });
      await audit(payRow.store_id, null, 'payment_confirmed_webhook', { eventId });
    } else if (payRow && eventType === 'PAYMENT_OVERDUE') {
      await db.transaction(async (tx) => {
        await tx.run("UPDATE payments SET status='overdue', updated_at=? WHERE id=?", nowIso(), payRow.id);
        await tx.run(`UPDATE subscriptions SET status='past_due', grace_until=?, updated_at=? WHERE store_id=?`,
          daysFromNowIso(GRACE_DAYS), nowIso(), payRow.store_id);
      });
      const sub = await getSubscription(payRow.store_id);
      const owner = await db.get('SELECT u.email FROM stores s JOIN users u ON u.id=s.owner_user_id WHERE s.id=?', payRow.store_id);
      if (owner) await queueEmail(db, { storeId: payRow.store_id, to: owner.email, template: 'payment_overdue',
        data: { planName: sub.plan_name, invoiceUrl: payRow.invoice_url } });
      await audit(payRow.store_id, null, 'payment_overdue_webhook', { eventId });
    }
    return sendJson(res, 200, { ok: true, duplicate: false });
  }

  // ---------- Daqui para baixo exige login ----------
  const user = await currentUser(req);
  if (!user) return fail(res, 401, 'Faça login para continuar.');
  await enforceGrace(user.store_id);

  if (p === '/api/me' && method === 'GET') {
    const sub = await getSubscription(user.store_id);
    return sendJson(res, 200, { ok: true, user: { id: user.id, name: user.name, email: user.email },
      store: { id: user.store_id, name: user.store_name, slug: user.store_slug },
      subscription: { plan: sub.plan_code, planName: sub.plan_name, status: sub.status, maxProducts: sub.max_products, currentPeriodEnd: sub.current_period_end },
      paymentMode: paymentMode(), isAdmin: pix.isAdmin(user.email) });
  }
  if (p === '/api/store' && method === 'PATCH') {
    const b = await readBody(req); const name = String(b.name || '').trim();
    if (name.length < 2) return fail(res, 400, 'Nome da loja muito curto.');
    await db.run('UPDATE stores SET name=? WHERE id=?', name, user.store_id);
    return sendJson(res, 200, { ok: true, store: { id: user.store_id, name } });
  }

  // Produtos — SEMPRE filtrados por store_id do usuário logado (isolamento).
  if (p === '/api/products' && method === 'GET') {
    const products = await db.all(`SELECT pr.*, (SELECT COUNT(*) FROM stock_codes sc WHERE sc.product_id=pr.id AND sc.status='available') AS stock_available
      FROM products pr WHERE pr.store_id=? ORDER BY pr.active DESC, pr.id DESC`, user.store_id);
    return sendJson(res, 200, { ok: true, products });
  }
  if (p === '/api/products' && method === 'POST') {
    const b = await readBody(req);
    const { fields, error } = validateProductFields(b);
    if (error) return fail(res, 400, error);
    const codes = parseCodes(b.codes);
    const sub = await getSubscription(user.store_id);
    const count = (await db.get('SELECT COUNT(*) AS c FROM products WHERE store_id=? AND active=TRUE', user.store_id)).c;
    if (sub.max_products !== null && count >= sub.max_products) {
      return fail(res, 403, `Limite do plano ${sub.plan_name}: até ${sub.max_products} produtos. Faça upgrade para cadastrar mais.`);
    }
    const productId = await db.transaction(async (tx) => {
      const info = await tx.run(
        'INSERT INTO products(store_id,name,description,category,image_data,image_url,price_cents) VALUES (?,?,?,?,?,?,?) RETURNING id',
        user.store_id, fields.name, fields.description, fields.category, fields.imageData, fields.imageUrl, fields.priceCents);
      const id = Number(info.lastInsertRowid);
      for (const code of codes) {
        await tx.run('INSERT INTO stock_codes(store_id,product_id,code) VALUES (?,?,?)', user.store_id, id, code);
      }
      return id;
    });
    return sendJson(res, 201, { ok: true, product: await productWithStock(user.store_id, productId) });
  }
  const productMatch = p.match(/^\/api\/products\/(\d+)$/);
  if (productMatch && method === 'GET') {
    const product = await productWithStock(user.store_id, Number(productMatch[1]));
    if (!product) return fail(res, 404, 'Produto não encontrado na sua loja.');
    return sendJson(res, 200, { ok: true, product });
  }
  if (productMatch && method === 'PATCH') {
    const productId = Number(productMatch[1]);
    const existing = await db.get('SELECT * FROM products WHERE id=? AND store_id=?', productId, user.store_id);
    if (!existing) return fail(res, 404, 'Produto não encontrado na sua loja.');
    const b = await readBody(req);
    const { fields, error } = validateProductFields(b, { partial: true });
    if (error) return fail(res, 400, error);
    // Reativar respeita o limite de produtos ativos do plano.
    const wasActive = existing.active === true || existing.active === 1;
    if (fields.active === true && !wasActive) {
      const sub = await getSubscription(user.store_id);
      const count = (await db.get('SELECT COUNT(*) AS c FROM products WHERE store_id=? AND active=TRUE', user.store_id)).c;
      if (sub.max_products !== null && count >= sub.max_products) {
        return fail(res, 403, `Limite do plano ${sub.plan_name}: até ${sub.max_products} produtos ativos. Pause outro produto ou faça upgrade.`);
      }
    }
    const columns = { name: 'name', description: 'description', category: 'category',
      imageData: 'image_data', imageUrl: 'image_url', priceCents: 'price_cents', active: 'active' };
    const sets = []; const params = [];
    for (const [key, column] of Object.entries(columns)) {
      if (Object.prototype.hasOwnProperty.call(fields, key)) {
        sets.push(`${column}=?`);
        params.push(key === 'active' ? (fields.active ? true : false) : fields[key]);
      }
    }
    if (sets.length) {
      await db.run(`UPDATE products SET ${sets.join(', ')} WHERE id=? AND store_id=?`,
        ...params, productId, user.store_id);
    }
    return sendJson(res, 200, { ok: true, product: await productWithStock(user.store_id, productId) });
  }
  if (productMatch && method === 'DELETE') {
    const productId = Number(productMatch[1]);
    const existing = await db.get('SELECT * FROM products WHERE id=? AND store_id=?', productId, user.store_id);
    if (!existing) return fail(res, 404, 'Produto não encontrado na sua loja.');
    const orders = (await db.get('SELECT COUNT(*) AS c FROM orders WHERE product_id=? AND store_id=?',
      productId, user.store_id)).c;
    if (orders > 0) {
      // Com histórico de pedidos, excluir de verdade quebraria o registro:
      // pausa o produto e avisa.
      await db.run('UPDATE products SET active=FALSE WHERE id=? AND store_id=?', productId, user.store_id);
      return sendJson(res, 200, { ok: true, paused: true,
        message: 'Este produto já teve pedidos, então foi pausado em vez de excluído (para manter o histórico).' });
    }
    await db.transaction(async (tx) => {
      await tx.run('DELETE FROM stock_codes WHERE product_id=? AND store_id=?', productId, user.store_id);
      await tx.run('DELETE FROM products WHERE id=? AND store_id=?', productId, user.store_id);
    });
    return sendJson(res, 200, { ok: true, deleted: true, message: 'Produto excluído.' });
  }
  const codesMatch = p.match(/^\/api\/products\/(\d+)\/codes$/);
  if (codesMatch && method === 'POST') {
    const product = await db.get('SELECT * FROM products WHERE id=? AND store_id=?', Number(codesMatch[1]), user.store_id);
    if (!product) return fail(res, 404, 'Produto não encontrado na sua loja.');
    const b = await readBody(req);
    const codes = parseCodes(b.codes);
    if (!codes.length) return fail(res, 400, 'Cole ao menos um código de estoque (um por linha).');
    await db.transaction(async (tx) => {
      for (const code of codes) {
        await tx.run('INSERT INTO stock_codes(store_id,product_id,code) VALUES (?,?,?)', user.store_id, product.id, code);
      }
    });
    const updated = await productWithStock(user.store_id, product.id);
    return sendJson(res, 201, { ok: true, added: codes.length, stockAvailable: Number(updated.stock_available) });
  }

  if (p === '/api/customers' && method === 'GET') {
    return sendJson(res, 200, { ok: true, customers: await db.all('SELECT * FROM customers WHERE store_id=? ORDER BY id DESC', user.store_id) });
  }
  if (p === '/api/customers' && method === 'POST') {
    const b = await readBody(req);
    const name = String(b.name || '').trim(); const email = String(b.email || '').trim().toLowerCase();
    if (name.length < 2 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return fail(res, 400, 'Nome ou e-mail do cliente inválido.');
    const info = await db.run('INSERT INTO customers(store_id,name,email) VALUES (?,?,?) ON CONFLICT(store_id,email) DO NOTHING RETURNING id',
      user.store_id, name, email);
    const customer = await db.get('SELECT * FROM customers WHERE store_id=? AND email=?', user.store_id, email);
    return sendJson(res, Number(info.changes) ? 201 : 200, { ok: true, customer });
  }
  if (p === '/api/orders' && method === 'GET') {
    return sendJson(res, 200, { ok: true, orders: await db.all(`SELECT o.*, pr.name AS product_name FROM orders o
      JOIN products pr ON pr.id=o.product_id WHERE o.store_id=? ORDER BY o.id DESC`, user.store_id) });
  }
  if (p === '/api/orders' && method === 'POST') {
    const b = await readBody(req);
    const product = await db.get('SELECT * FROM products WHERE id=? AND store_id=? AND active=TRUE', Number(b.productId), user.store_id);
    if (!product) return fail(res, 404, 'Produto não encontrado na sua loja.');
    // Transação: dois pedidos ao mesmo tempo não podem entregar o mesmo
    // código (no Postgres o FOR UPDATE trava a linha do código escolhido).
    const order = await db.transaction(async (tx) => {
      let customerId = null;
      if (b.customerEmail) {
        const email = String(b.customerEmail).trim().toLowerCase();
        await tx.run('INSERT INTO customers(store_id,name,email) VALUES (?,?,?) ON CONFLICT(store_id,email) DO NOTHING',
          user.store_id, String(b.customerName || email), email);
        customerId = (await tx.get('SELECT id FROM customers WHERE store_id=? AND email=?', user.store_id, email)).id;
      }
      const lock = db.kind === 'postgres' ? ' FOR UPDATE' : '';
      const code = await tx.get(
        `SELECT * FROM stock_codes WHERE product_id=? AND store_id=? AND status='available' ORDER BY id LIMIT 1${lock}`,
        product.id, user.store_id);
      const info = await tx.run(
        'INSERT INTO orders(store_id,product_id,customer_id,status,total_cents,delivered_code) VALUES (?,?,?,?,?,?) RETURNING id',
        user.store_id, product.id, customerId, code ? 'delivered' : 'paid', product.price_cents, code ? code.code : null);
      const orderId = Number(info.lastInsertRowid);
      if (code) await tx.run("UPDATE stock_codes SET status='delivered', delivered_order_id=? WHERE id=?", orderId, code.id);
      return tx.get('SELECT * FROM orders WHERE id=? AND store_id=?', orderId, user.store_id);
    });
    return sendJson(res, 201, { ok: true, order });
  }

  // Assinatura / checkout
  if (p === '/api/subscription' && method === 'GET') {
    const sub = await getSubscription(user.store_id);
    const payments = await db.all('SELECT * FROM payments WHERE store_id=? ORDER BY id DESC LIMIT 20', user.store_id);
    return sendJson(res, 200, { ok: true, subscription: sub, payments, paymentMode: paymentMode(), isAdmin: pix.isAdmin(user.email) });
  }
  if (p === '/api/subscription/checkout' && method === 'POST') {
    const b = await readBody(req);
    const plan = await db.get('SELECT * FROM plans WHERE code=?', String(b.plan || ''));
    if (!plan || plan.code === 'gratis') return fail(res, 400, 'Escolha o plano Pro ou Loja para assinar.');
    // Pix manual tem prioridade enquanto o Asaas estiver em mock; com a
    // conta Asaas real conectada, o checkout volta a ser automático.
    if (pix.isConfigured() && asaas.isMock()) {
      // Reutiliza a solicitação pendente do mesmo plano (não duplica) e
      // encerra pendente de outro plano, para não confundir a conferência.
      const existing = await db.get(
        "SELECT * FROM payment_requests WHERE store_id=? AND plan=? AND status='pending' ORDER BY id DESC LIMIT 1",
        user.store_id, plan.code);
      if (existing) {
        return sendJson(res, 200, { ok: true, mode: 'pix-manual', reused: true,
          message: 'Você já tem uma solicitação Pix pendente para este plano. Pague com o código abaixo e envie o comprovante.',
          request: publicRequest(existing), ...pixPayloadFor(existing) });
      }
      await db.run(`UPDATE payment_requests SET status='rejected', decided_at=?, decided_by='sistema:nova-solicitacao'
        WHERE store_id=? AND status='pending'`, nowIso(), user.store_id);
      const txid = newTxid();
      const info = await db.run(
        'INSERT INTO payment_requests(store_id,plan,amount_cents,status,txid) VALUES (?,?,?,?,?) RETURNING id',
        user.store_id, plan.code, plan.price_cents, 'pending', txid);
      const request = await db.get('SELECT * FROM payment_requests WHERE id=?', Number(info.lastInsertRowid));
      await audit(user.store_id, user.id, 'pix_request_created', { plan: plan.code, txid });
      return sendJson(res, 201, { ok: true, mode: 'pix-manual', reused: false,
        message: 'Pague via Pix e envie o comprovante. A liberação é manual, após a conferência do pagamento.',
        request: publicRequest(request), ...pixPayloadFor(request) });
    }
    const sub = await getSubscription(user.store_id);
    const store = await db.get('SELECT * FROM stores WHERE id=?', user.store_id);
    let result;
    try {
      result = await asaas.createSubscription({ store, owner: user, plan, existingCustomerId: sub.provider_customer_id });
    } catch (err) {
      log('error', 'asaas_checkout_failed', { error: String(err.message || err) });
      return fail(res, 502, 'Não foi possível criar a cobrança no gateway agora. Tente novamente.');
    }
    const paymentInfo = await db.run(`INSERT INTO payments(store_id,subscription_id,provider,provider_payment_id,plan_code,amount_cents,status,invoice_url,pix_payload,due_date)
      VALUES (?,?,?,?,?,?,?,?,?,?) RETURNING id`,
      user.store_id, sub.id, result.provider, result.paymentId, plan.code, plan.price_cents, 'pending',
      result.invoiceUrl, result.pixPayload, nowIso().slice(0, 10));
    await db.run(`UPDATE subscriptions SET pending_plan_code=?, status='pending', provider=?, provider_customer_id=?,
      provider_subscription_id=?, updated_at=? WHERE store_id=?`,
      plan.code, result.provider, result.customerId, result.subscriptionId, nowIso(), user.store_id);
    await queueEmail(db, { storeId: user.store_id, to: user.email, template: 'charge_created',
      data: { planName: plan.name, amount: brl(plan.price_cents), invoiceUrl: result.invoiceUrl } });
    await audit(user.store_id, user.id, 'checkout_created', { plan: plan.code, provider: result.provider });
    return sendJson(res, 201, { ok: true, mode: result.provider,
      message: result.provider === 'mock'
        ? 'Checkout MOCK criado (nenhuma cobrança real). Simule o webhook para liberar o plano.'
        : 'Cobrança criada no Asaas. O plano libera quando o webhook confirmar o pagamento.',
      payment: { id: Number(paymentInfo.lastInsertRowid), providerPaymentId: result.paymentId, amountCents: plan.price_cents, invoiceUrl: result.invoiceUrl, pixPayload: result.pixPayload } });
  }

  // Solicitações Pix do próprio vendedor (isolamento por store_id).
  if (p === '/api/payment-requests' && method === 'GET') {
    const rows = await db.all(
      'SELECT * FROM payment_requests WHERE store_id=? ORDER BY id DESC LIMIT 20', user.store_id);
    return sendJson(res, 200, { ok: true, requests: rows.map((r) => ({
      ...publicRequest(r),
      ...(r.status === 'pending' && pix.isConfigured() ? pixPayloadFor(r) : {}),
    })) });
  }

  // Aprovação manual — só e-mails em ADMIN_EMAILS (o Pedro).
  if (p === '/api/admin/payment-requests' && method === 'GET') {
    if (!pix.isAdmin(user.email)) return fail(res, 403, 'Apenas administradores podem ver as solicitações.');
    const rows = await db.all(`SELECT pr.*, s.name AS store_name, u.email AS owner_email, pl.name AS plan_name
      FROM payment_requests pr
      JOIN stores s ON s.id = pr.store_id
      JOIN users u ON u.id = s.owner_user_id
      JOIN plans pl ON pl.code = pr.plan
      WHERE pr.status='pending' ORDER BY pr.id ASC LIMIT 100`);
    return sendJson(res, 200, { ok: true, requests: rows.map((r) => ({
      ...publicRequest(r), storeId: r.store_id, storeName: r.store_name,
      ownerEmail: r.owner_email, planName: r.plan_name,
    })) });
  }
  const decideMatch = p.match(/^\/api\/admin\/payment-requests\/(\d+)\/(approve|reject)$/);
  if (decideMatch && method === 'POST') {
    if (!pix.isAdmin(user.email)) return fail(res, 403, 'Apenas administradores podem aprovar pagamentos.');
    const requestId = Number(decideMatch[1]);
    const approve = decideMatch[2] === 'approve';
    const request = await db.get('SELECT * FROM payment_requests WHERE id=?', requestId);
    if (!request) return fail(res, 404, 'Solicitação não encontrada.');
    if (request.status !== 'pending') return fail(res, 409, 'Esta solicitação já foi decidida.');
    await db.transaction(async (tx) => {
      const upd = await tx.run(
        "UPDATE payment_requests SET status=?, decided_at=?, decided_by=? WHERE id=? AND status='pending'",
        approve ? 'approved' : 'rejected', nowIso(), user.email, requestId);
      if (Number(upd.changes) === 0) throw new Error('solicitação já decidida');
      if (approve) {
        // Mesma ativação do webhook: plano ativo por 30 dias.
        await tx.run(`UPDATE subscriptions SET plan_code=?, pending_plan_code=NULL, status='active',
          provider='pix-manual', grace_until=NULL, current_period_end=?, updated_at=?
          WHERE store_id=?`, request.plan, daysFromNowIso(30), nowIso(), request.store_id);
      }
    });
    const owner = await db.get('SELECT u.email FROM stores s JOIN users u ON u.id=s.owner_user_id WHERE s.id=?', request.store_id);
    if (approve && owner) {
      const plan = await db.get('SELECT * FROM plans WHERE code=?', request.plan);
      await queueEmail(db, { storeId: request.store_id, to: owner.email, template: 'payment_confirmed',
        data: { planName: plan.name, amount: brl(request.amount_cents) } });
    }
    await audit(request.store_id, user.id, approve ? 'pix_request_approved' : 'pix_request_rejected',
      { requestId, txid: request.txid, decidedBy: user.email });
    return sendJson(res, 200, { ok: true,
      message: approve ? 'Pagamento aprovado. Plano liberado por 30 dias.' : 'Solicitação recusada.' });
  }

  if (p === '/api/subscription/cancel' && method === 'POST') {
    const sub = await getSubscription(user.store_id);
    try { await asaas.cancelSubscription(sub.provider_subscription_id); } catch { /* cancelamento local continua */ }
    await db.run(`UPDATE subscriptions SET plan_code='gratis', pending_plan_code=NULL, status='active',
      provider_subscription_id=NULL, canceled_at=?, updated_at=? WHERE store_id=?`, nowIso(), nowIso(), user.store_id);
    await audit(user.store_id, user.id, 'subscription_canceled', {});
    return sendJson(res, 200, { ok: true, message: 'Assinatura cancelada. Sua loja voltou para o plano Grátis.' });
  }

  // Inspeção da outbox só fora de produção (para testar e-mails localmente).
  if (p === '/api/dev/outbox' && method === 'GET' && process.env.NODE_ENV !== 'production') {
    return sendJson(res, 200, { ok: true, emails: await db.all('SELECT * FROM email_outbox ORDER BY id DESC LIMIT 50') });
  }

  return fail(res, 404, 'Rota não encontrada.');
}

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript' };
async function handler(req, res) {
  // Base fixa só para parsear pathname/query da rota. Nada do request
  // (Host, X-Forwarded-Host) entra aqui nem em link nenhum.
  const url = new URL(req.url, 'http://lootloja.local');
  try {
    if (url.pathname.startsWith('/api/') || url.pathname === '/health' || url.pathname.startsWith('/webhooks/')) {
      return await handleApi(req, res, url);
    }
    // Estáticos: na Vercel quem serve é a CDN (public/); este caminho é o
    // do servidor local/Render.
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
}

const server = http.createServer(handler);
if (require.main === module) {
  server.listen(PORT, () => log('info', 'lootloja_started', {
    port: PORT, database: db.kind, paymentMode: paymentMode(),
  }));
}
module.exports = { handler, server, db };
