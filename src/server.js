'use strict';
// LootLoja — servidor HTTP + API + webhook.
//
// Dois jeitos de rodar o MESMO código:
//   Local / Render (Docker): `node src/server.js` abre a porta (listen) e
//     serve também os arquivos de public/.
//   Vercel (serverless): api/index.js importa o `handler` daqui; a Vercel
//     serve public/ pela CDN e só chama a função para /api/*, /health,
//     /webhooks/*, /loja/* e /pedido/*. Nada é gravado no filesystem — o banco é o Postgres da
//     DATABASE_URL (ver src/db.js).
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { getDb, generateStoreCode, normalizeStoreCode } = require('./db');
const { hashPassword, verifyPassword, randomToken, tokenHash, slugify } = require('./auth');
const { queueEmail } = require('./email');
const asaas = require('./asaas');
const pix = require('./pix');
const { posthogConfig } = require('./analytics');
const { suppliersPayload } = require('./suppliers');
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
const DUMMY_PASSWORD_HASH = hashPassword(crypto.randomBytes(16).toString('hex'));
const db = getDb();

const nowIso = () => new Date().toISOString();
const daysFromNowIso = (days) => new Date(Date.now() + days * 24 * 3600 * 1000).toISOString();
const minutesFromNowIso = (minutes) => new Date(Date.now() + minutes * 60 * 1000).toISOString();
// TTL curto do link de recuperação de senha.
const PASSWORD_RESET_TTL_MINUTES = 15;

function log(level, msg, extra = {}) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), level, msg, ...extra }));
}
// Headers de segurança em TODA resposta (API e páginas). A CSP libera só o
// próprio site, o CDN oficial do PostHog e imagens https/data: dos produtos.
const SECURITY_HEADERS = {
  'Content-Security-Policy': [
    "default-src 'self'", "base-uri 'self'", "frame-ancestors 'none'",
    "form-action 'self'", "object-src 'none'",
    "script-src 'self' https://us-assets.i.posthog.com https://eu-assets.i.posthog.com",
    "style-src 'self'", "img-src 'self' data: https:", "font-src 'self' data:",
    "connect-src 'self' https://us.i.posthog.com https://eu.i.posthog.com https://us-assets.i.posthog.com https://eu-assets.i.posthog.com",
    "worker-src 'self' blob:", "manifest-src 'self'",
  ].join('; '),
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'Cross-Origin-Opener-Policy': 'same-origin',
};
function sendJson(res, status, obj, headers = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...SECURITY_HEADERS, ...headers,
  });
  res.end(body);
}
function fail(res, status, error) { sendJson(res, status, { ok: false, error }); }
async function readBody(req) {
  // Na Vercel o corpo pode já vir lido em req.body; localmente lemos o stream.
  if (req.body !== undefined && req.body !== null && req.body !== '') {
    const parsed = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('corpo inválido');
    }
    return parsed;
  }
  const chunks = []; let size = 0;
  for await (const chunk of req) { size += chunk.length; if (size > 1_500_000) throw new Error('body muito grande'); chunks.push(chunk); }
  if (!chunks.length) return {};
  const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('corpo inválido');
  }
  return parsed;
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
    SELECT u.id, u.name, u.email, s.id AS store_id, s.name AS store_name, s.slug AS store_slug,
      s.code AS store_code, s.description AS store_description,
      s.logo_data AS store_logo_data, s.logo_url AS store_logo_url,
      s.verification_status AS store_verification_status,
      s.protected_enabled AS store_protected_enabled, m.role
    FROM sessions se JOIN users u ON u.id = se.user_id
    JOIN memberships m ON m.user_id = u.id
    JOIN stores s ON s.id = m.store_id
    WHERE se.token_hash = ? AND se.expires_at > ? AND u.deleted_at IS NULL AND s.deleted_at IS NULL
    ORDER BY s.id LIMIT 1`, tokenHash(token), nowIso());
  return row || null;
}
async function audit(storeId, userId, action, details = {}, runner = db) {
  await runner.run('INSERT INTO audit_log(store_id,user_id,action,details_json) VALUES (?,?,?,?)',
    storeId, userId, action, JSON.stringify(details));
}
function brl(cents) { return (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }); }
// Estado exibível/efetivo da assinatura. Plano pago vencido NÃO apaga nada:
// só volta a valer o limite do Grátis até renovar. A tolerância (grace)
// mantém o plano pago ativo enquanto durar.
function subscriptionState(sub, now = new Date()) {
  if (!sub) {
    return { displayStatus: 'gratis', effectivePlanCode: 'gratis', effectivePlanName: 'Grátis',
      maxProducts: 5, daysRemaining: null, isExpired: false, periodEnd: null };
  }
  const storedPlan = sub.plan_code || 'gratis';
  const storedName = sub.plan_name || storedPlan;
  const end = sub.current_period_end ? new Date(sub.current_period_end) : null;
  const grace = sub.grace_until ? new Date(sub.grace_until) : null;
  const validEnd = end && !Number.isNaN(end.getTime()) ? end : null;
  const validGrace = grace && !Number.isNaN(grace.getTime()) ? grace : null;
  if (storedPlan === 'gratis') {
    return { displayStatus: 'gratis', effectivePlanCode: 'gratis', effectivePlanName: 'Grátis',
      maxProducts: sub.free_max_products ?? sub.max_products ?? 5,
      daysRemaining: null, isExpired: false, periodEnd: null };
  }
  const activeUntil = [validEnd, validGrace]
    .filter((d) => d && d.getTime() > now.getTime())
    .sort((a, b) => b - a)[0] || null;
  if (activeUntil && sub.status !== 'canceled') {
    return { displayStatus: 'ativo', effectivePlanCode: storedPlan, effectivePlanName: storedName,
      maxProducts: sub.max_products ?? null,
      daysRemaining: Math.max(1, Math.ceil((activeUntil - now) / 86400000)),
      isExpired: false, periodEnd: validEnd ? validEnd.toISOString() : activeUntil.toISOString() };
  }
  return { displayStatus: 'vencido', effectivePlanCode: 'gratis', effectivePlanName: 'Grátis',
    maxProducts: sub.free_max_products ?? 5, daysRemaining: 0, isExpired: true,
    periodEnd: validEnd ? validEnd.toISOString() : null };
}
async function getSubscription(storeId, runner = db) {
  const sub = await runner.get(`SELECT sub.*, p.name AS plan_name, p.price_cents, p.max_products,
      (SELECT max_products FROM plans WHERE code='gratis') AS free_max_products
    FROM subscriptions sub JOIN plans p ON p.code = sub.plan_code WHERE sub.store_id = ?`, storeId);
  if (!sub) return sub;
  const state = subscriptionState(sub);
  return { ...sub,
    stored_plan_code: sub.plan_code, stored_plan_name: sub.plan_name,
    effective_plan_code: state.effectivePlanCode, effective_plan_name: state.effectivePlanName,
    display_status: state.displayStatus, days_remaining: state.daysRemaining,
    is_expired: state.isExpired,
    // max_products/plan_name passam a ser os EFETIVOS: é o que os limites usam.
    max_products: state.maxProducts, plan_name: state.effectivePlanName };
}
// Visão enxuta da assinatura para o painel do vendedor.
function publicSubscription(sub) {
  if (!sub) return { plan: 'gratis', planName: 'Grátis', contractedPlan: 'gratis',
    contractedPlanName: 'Grátis', status: 'active', displayStatus: 'gratis',
    daysRemaining: null, currentPeriodEnd: null, maxProducts: 5 };
  return {
    plan: sub.effective_plan_code, planName: sub.effective_plan_name,
    contractedPlan: sub.stored_plan_code, contractedPlanName: sub.stored_plan_name,
    status: sub.status, displayStatus: sub.display_status,
    daysRemaining: sub.days_remaining, isExpired: sub.is_expired,
    priceCents: sub.price_cents, maxProducts: sub.max_products,
    currentPeriodEnd: sub.current_period_end, graceUntil: sub.grace_until,
  };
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

function clientIp(req) {
  return String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()
    || (req.socket && req.socket.remoteAddress) || 'sem-ip';
}
// Rate limit compartilhado no banco (vale entre instâncias serverless, ao
// contrário do Map em memória). A chave vai como hash: IP/e-mail não ficam
// gravados em texto puro na tabela de controle.
async function dbRateLimited(bucket, limit, windowMinutes = 10) {
  const bucketHash = tokenHash(bucket);
  const since = new Date(Date.now() - windowMinutes * 60 * 1000).toISOString();
  await db.run('INSERT INTO rate_limit_events(bucket_hash,created_at) VALUES (?,?)',
    bucketHash, nowIso());
  const row = await db.get(
    'SELECT COUNT(*) AS c FROM rate_limit_events WHERE bucket_hash=? AND created_at>?',
    bucketHash, since);
  // Limpeza ocasional para a tabela não crescer sem fim.
  if (Math.random() < 0.02) {
    await db.run('DELETE FROM rate_limit_events WHERE created_at<?',
      new Date(Date.now() - 24 * 3600 * 1000).toISOString()).catch(() => {});
  }
  return Number(row.c) > limit;
}
// Honeypot: campo invisível que humano não preenche e robô costuma preencher.
function honeypotTripped(b) {
  return Boolean(String((b && b.website) || '').trim());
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

// ---------- Loja pública do vendedor ----------
function storePixConfigured(store) {
  return Boolean(store && store.pix_key && store.pix_receiver_name && store.pix_receiver_city);
}
// ---------- Compra protegida (escrow manual, piloto) ----------
// Loja opt-in: comprador paga Pix para a PLATAFORMA (PIX_KEY/PIX_RECEIVER_*),
// o admin confirma o recebimento, o código é entregue e o valor fica retido
// até o comprador confirmar "recebi e funcionou" ou passarem 48h da entrega
// sem disputa. Aí entra na fila de repasse: vendedor recebe total - comissão.
// Loja sem opt-in continua exatamente como antes (Pix direto ao vendedor).
const PROTECTED_RELEASE_HOURS = 48;
const PROTECTED_PAYOUT_BUSINESS_DAYS = 2;
function platformFeePercent() {
  const raw = String(process.env.PLATFORM_FEE_PERCENT ?? '').trim().replace(',', '.');
  const value = raw === '' ? 10 : Number(raw);
  if (!Number.isFinite(value) || value < 0 || value > 50) return 10;
  return Math.round(value * 100) / 100;
}
function protectedFee(totalCents) {
  const percent = platformFeePercent();
  const feeCents = Math.round(Number(totalCents) * percent / 100);
  return { percent, feeCents, sellerNetCents: Number(totalCents) - feeCents };
}
function payoutPixConfigured(store) {
  return Boolean(store && store.payout_pix_key
    && store.payout_pix_receiver_name && store.payout_pix_receiver_city);
}
function protectedEnabled(store) { return isTruthyDb(store && store.protected_enabled); }
function protectedAvailable(store) {
  return protectedEnabled(store) && payoutPixConfigured(store) && pix.isConfigured();
}
function purchaseAvailable(store) {
  return protectedAvailable(store) || (!protectedEnabled(store) && storePixConfigured(store));
}
const PROTECTED_STATUS_LABELS = {
  awaiting_platform_confirmation: 'Aguardando confirmação da plataforma',
  delivered_awaiting_confirmation: 'Entregue — aguardando confirmação do comprador',
  disputed: 'Em disputa — repasse congelado',
  release_ready: 'Liberado para repasse',
  paid_out: 'Repassado ao vendedor',
  refunded: 'Reembolsado ao comprador',
  canceled: 'Cancelado pela plataforma',
};
function isProtectedOrder(order) { return order && order.payment_mode === 'protected'; }
// Liberação preguiçosa: sem cron, toda leitura relevante promove quem passou
// das 48h sem disputa para a fila de repasse. Idempotente pela condição de
// status no UPDATE; cada transição entra na auditoria.
async function releaseDueProtectedOrders({ storeId = null, orderId = null } = {}) {
  const now = nowIso();
  let sql = `SELECT id, store_id FROM orders
    WHERE payment_mode='protected'
      AND protected_status='delivered_awaiting_confirmation'
      AND release_at IS NOT NULL AND release_at<=?`;
  const params = [now];
  if (storeId) { sql += ' AND store_id=?'; params.push(storeId); }
  if (orderId) { sql += ' AND id=?'; params.push(orderId); }
  sql += ' ORDER BY id LIMIT 200';
  const due = await db.all(sql, ...params);
  let released = 0;
  for (const row of due) {
    const upd = await db.run(`UPDATE orders
      SET protected_status='release_ready', released_at=?, updated_at=?
      WHERE id=? AND payment_mode='protected'
        AND protected_status='delivered_awaiting_confirmation'`, now, now, row.id);
    if (Number(upd.changes)) {
      released++;
      await audit(row.store_id, null, 'protected_order_auto_released',
        { orderId: row.id, afterHours: PROTECTED_RELEASE_HOURS });
    }
  }
  return released;
}
const isTruthyDb = (v) => v === true || v === 1 || v === '1' || v === 'true';
// Destaques por plano EFETIVO (vencido vale o limite do Grátis).
const FEATURED_LIMITS = { gratis: 1, pro: 5, loja: null };
function featuredLimit(planCode) {
  return Object.prototype.hasOwnProperty.call(FEATURED_LIMITS, planCode)
    ? FEATURED_LIMITS[planCode] : 1;
}
// Oferta do dia: só vale com preço menor que o normal e validade no futuro.
// Quem decide o preço cobrado é sempre o servidor, neste cálculo.
function promoState(pr, now = new Date()) {
  const promo = pr.promo_price_cents === null || pr.promo_price_cents === undefined
    ? null : Number(pr.promo_price_cents);
  const ends = pr.promo_ends_at ? new Date(pr.promo_ends_at) : null;
  const active = promo !== null && Number.isFinite(promo) && promo >= 0
    && promo < Number(pr.price_cents)
    && ends && !Number.isNaN(ends.getTime()) && ends.getTime() > now.getTime();
  return { active, promoPriceCents: promo,
    promoEndsAt: ends && !Number.isNaN(ends.getTime()) ? ends.toISOString() : null,
    effectivePriceCents: active ? promo : Number(pr.price_cents) };
}
function publicStore(store) {
  // Nada privado: sem e-mail do dono, sem chave Pix (ela só aparece no
  // pedido criado, para quem vai pagar).
  return { name: store.name, slug: store.slug, description: store.description || '',
    logoData: store.logo_data || null, logoUrl: store.logo_url || null,
    verified: store.verification_status === 'verified',
    pixConfigured: purchaseAvailable(store),
    directPixConfigured: storePixConfigured(store),
    protectedPurchase: protectedAvailable(store),
    protectedEnabled: protectedEnabled(store) };
}
function publicProduct(pr) {
  const promo = promoState(pr);
  return {
    id: pr.id, name: pr.name, description: pr.description, category: pr.category,
    imageData: pr.image_data, imageUrl: pr.image_url,
    priceCents: promo.effectivePriceCents, originalPriceCents: Number(pr.price_cents),
    promoPriceCents: promo.active ? promo.promoPriceCents : null,
    promoEndsAt: promo.active ? promo.promoEndsAt : null, isPromo: promo.active,
    featured: isTruthyDb(pr.featured), viewsCount: Number(pr.views_count) || 0,
    createdAt: pr.created_at,
    stockAvailable: Number(pr.stock_available) || 0,
  };
}
function sellerProduct(pr) {
  // Resposta enxuta para o painel: só o que a tela usa, sem store_id interno.
  const promo = promoState(pr);
  return {
    id: pr.id, name: pr.name, description: pr.description, category: pr.category,
    image_data: pr.image_data, image_url: pr.image_url, price_cents: pr.price_cents,
    effective_price_cents: promo.effectivePriceCents, is_promo: promo.active,
    promo_price_cents: pr.promo_price_cents ?? null,
    promo_ends_at: promo.promoEndsAt,
    featured: isTruthyDb(pr.featured), views_count: Number(pr.views_count) || 0,
    active: pr.active, created_at: pr.created_at,
    stock_available: Number(pr.stock_available) || 0,
  };
}
// Suporte configurável por env; sem configuração, fallback honesto (null).
function supportConfig() {
  const whatsappDigits = String(process.env.SUPPORT_WHATSAPP || '').replace(/\D/g, '');
  const email = String(process.env.SUPPORT_EMAIL || '').trim().toLowerCase();
  return {
    whatsapp: whatsappDigits.length >= 10 && whatsappDigits.length <= 15 ? whatsappDigits : null,
    email: /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) ? email : null,
  };
}
const LEGAL_VERSION = '2026-12-13';
function legalConfig() {
  const support = supportConfig();
  const contact = String(process.env.PRIVACY_CONTACT_EMAIL || '').trim().toLowerCase();
  return {
    version: LEGAL_VERSION,
    operatorName: String(process.env.LEGAL_OPERATOR_NAME || '').trim().slice(0, 160) || null,
    operatorId: String(process.env.LEGAL_OPERATOR_ID || '').trim().slice(0, 80) || null,
    contactEmail: EMAIL_RE.test(contact) ? contact : (support.email || 'lootloja.oficial@gmail.com'),
  };
}
// Datas do SQLite podem vir 'YYYY-MM-DD HH:MM:SS' (UTC); do Postgres, Date.
function parseDbDate(value) {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  const text = String(value);
  const date = new Date(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(text)
    ? `${text.replace(' ', 'T')}Z` : text);
  return Number.isNaN(date.getTime()) ? null : date;
}
// Início do dia de hoje em America/Sao_Paulo, como instante UTC.
function startOfTodaySaoPaulo(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo',
    year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const get = (t) => Number(parts.find((x) => x.type === t).value);
  // Brasil sem horário de verão desde 2019: UTC-3 o ano todo.
  return new Date(Date.UTC(get('year'), get('month') - 1, get('day'), 3, 0, 0));
}
function orderPixPayload(store, order) {
  if (!order.pix_payload) return {};
  if (isProtectedOrder(order)) {
    const c = pix.config();
    return { brCode: order.pix_payload, qrSvg: pix.qrSvg(order.pix_payload),
      pixKey: c.key, receiverName: c.receiverName, receiver: 'platform' };
  }
  return {
    brCode: order.pix_payload,
    qrSvg: pix.qrSvg(order.pix_payload),
    pixKey: store.pix_key,
    receiverName: store.pix_receiver_name,
    receiver: 'store',
  };
}
function publicOrder(order, store, product, { withPix = false } = {}) {
  return {
    id: order.id, status: order.status, totalCents: order.total_cents,
    txid: order.txid, createdAt: order.created_at,
    deliveredAt: order.delivered_at, canceledAt: order.canceled_at,
    store: { name: store.name, slug: store.slug },
    product: { id: product.id, name: product.name },
    // O código só sai para quem tem o token do pedido E depois da entrega.
    deliveredCode: order.status === 'delivered' && order.delivered_code ? order.delivered_code : null,
    paymentMode: order.payment_mode || 'direct',
    protected: isProtectedOrder(order) ? {
      status: order.protected_status,
      statusLabel: PROTECTED_STATUS_LABELS[order.protected_status] || order.protected_status,
      releaseAt: order.release_at, releasedAt: order.released_at,
      buyerConfirmedAt: order.buyer_confirmed_at,
      disputeOpenedAt: order.dispute_opened_at,
      disputeDecision: order.dispute_decision,
      canConfirm: order.protected_status === 'delivered_awaiting_confirmation',
      canDispute: order.protected_status === 'delivered_awaiting_confirmation',
      releaseHours: PROTECTED_RELEASE_HOURS,
      payoutBusinessDays: PROTECTED_PAYOUT_BUSINESS_DAYS,
      note: 'Compra protegida (piloto manual): o LootLoja retém o valor até você confirmar que recebeu e funcionou, ou até 48h após a entrega sem disputa.',
    } : null,
    ...(withPix && order.status === 'pending' ? orderPixPayload(store, order) : {}),
  };
}
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;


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
    if (!Number.isFinite(out.priceCents) || out.priceCents < 0 || out.priceCents > 10_000_000) {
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
  if (!partial || has('featured')) {
    out.featured = b.featured === true || b.featured === 1 || b.featured === 'true';
  }
  // Oferta do dia: promoPriceCents null/'' limpa a oferta; com preço, exige
  // validade futura (até 30 dias). Promo < preço normal é conferido no
  // handler, que conhece o preço final (criação ou edição).
  if (!partial || has('promoPriceCents') || has('promoEndsAt')) {
    if (b.promoPriceCents === null || b.promoPriceCents === undefined || b.promoPriceCents === '') {
      out.promoPriceCents = null;
      out.promoEndsAt = null;
    } else {
      out.promoPriceCents = Math.round(Number(b.promoPriceCents));
      if (!Number.isFinite(out.promoPriceCents) || out.promoPriceCents < 0
        || out.promoPriceCents > 10_000_000) {
        return { error: 'Preço promocional inválido.' };
      }
      const ends = new Date(String(b.promoEndsAt || ''));
      if (Number.isNaN(ends.getTime())) {
        return { error: 'Informe até quando a oferta vale (data e hora).' };
      }
      if (ends.getTime() <= Date.now()) {
        return { error: 'A validade da oferta precisa ser no futuro.' };
      }
      if (ends.getTime() > Date.now() + 30 * 86400000) {
        return { error: 'A oferta do dia pode valer no máximo 30 dias.' };
      }
      out.promoEndsAt = ends.toISOString();
    }
  }
  return { fields: out };
}
async function productWithStock(storeId, productId, runner = db) {
  return runner.get(`SELECT pr.*, (SELECT COUNT(*) FROM stock_codes sc WHERE sc.product_id=pr.id AND sc.status='available') AS stock_available
    FROM products pr WHERE pr.id=? AND pr.store_id=?`, productId, storeId);
}
// Erro (string) se marcar mais um destaque passar do limite do plano efetivo.
async function featuredLimitError(storeId, sub, excludeProductId = null) {
  const limit = featuredLimit(sub.effective_plan_code);
  if (limit === null) return null;
  const row = await db.get(
    'SELECT COUNT(*) AS c FROM products WHERE store_id=? AND featured=TRUE AND id<>?',
    storeId, excludeProductId || 0);
  if (Number(row.c) >= limit) {
    return `Limite de destaques do plano ${sub.plan_name}: ${limit} produto(s). `
      + 'Desmarque outro destaque ou faça upgrade.';
  }
  return null;
}

// ---------- Administração de lojas (dono da plataforma) ----------
// O Pedro localiza a loja pelo código (LL-XXXXXX), confirma o pagamento que
// recebeu fora do app (ou dá cortesia) e ativa o plano pelos dias escolhidos.
const ACTIVATION_ORIGINS = {
  manual: 'Ativação manual',
  cortesia: 'Cortesia',
  pagamento_externo: 'Pagamento confirmado fora do app',
  pix_manual: 'Pix manual aprovado',
  asaas: 'Pagamento confirmado (Asaas)',
  desativacao: 'Voltou para o Grátis',
};
const ADMIN_STORE_SELECT = `SELECT s.id, s.code, s.name, s.slug, s.created_at, s.verification_status,
    u.name AS owner_name, u.email AS owner_email,
    sub.plan_code, sub.status, sub.current_period_end, sub.grace_until,
    p.name AS plan_name, p.price_cents, p.max_products,
    (SELECT max_products FROM plans WHERE code='gratis') AS free_max_products,
    (SELECT COUNT(*) FROM products pr WHERE pr.store_id=s.id) AS product_count,
    (SELECT COUNT(*) FROM products pr WHERE pr.store_id=s.id AND pr.active=TRUE) AS active_product_count
  FROM stores s
  JOIN users u ON u.id = s.owner_user_id
  LEFT JOIN subscriptions sub ON sub.store_id = s.id
  LEFT JOIN plans p ON p.code = sub.plan_code`;
function formatAdminStore(row, { lastPayment = null, activations = [] } = {}) {
  const state = subscriptionState(row.plan_code ? row : null);
  return {
    id: row.id, code: row.code, name: row.name, slug: row.slug,
    ownerName: row.owner_name, ownerEmail: row.owner_email,
    plan: row.plan_code || 'gratis', planName: row.plan_name || 'Grátis',
    effectivePlan: state.effectivePlanCode, effectivePlanName: state.effectivePlanName,
    status: state.displayStatus, subscriptionStatus: row.status || 'active',
    currentPeriodEnd: state.periodEnd, daysRemaining: state.daysRemaining,
    verificationStatus: row.verification_status || 'none',
    verified: row.verification_status === 'verified',
    productCount: Number(row.product_count) || 0,
    activeProductCount: Number(row.active_product_count) || 0,
    createdAt: row.created_at, lastPayment, activations,
  };
}
async function adminStoreExtras(storeIds) {
  // Último pagamento aprovado (Pix manual ou Asaas) e histórico de ativações.
  const lastPaymentByStore = new Map();
  const activationsByStore = new Map();
  if (!storeIds.length) return { lastPaymentByStore, activationsByStore };
  const inList = storeIds.map(() => '?').join(',');
  const pixApproved = await db.all(`SELECT pr.store_id, pr.plan, pr.amount_cents, pr.decided_at,
      pl.name AS plan_name FROM payment_requests pr JOIN plans pl ON pl.code=pr.plan
    WHERE pr.status='approved' AND pr.store_id IN (${inList})
    ORDER BY pr.decided_at DESC, pr.id DESC`, ...storeIds);
  for (const r of pixApproved) {
    if (!lastPaymentByStore.has(r.store_id)) {
      lastPaymentByStore.set(r.store_id, { plan: r.plan, planName: r.plan_name,
        amountCents: r.amount_cents, paidAt: r.decided_at, source: 'pix_manual' });
    }
  }
  const confirmed = await db.all(`SELECT pay.store_id, pay.plan_code, pay.amount_cents,
      COALESCE(pay.paid_at, pay.created_at) AS paid_at, pl.name AS plan_name
    FROM payments pay LEFT JOIN plans pl ON pl.code=pay.plan_code
    WHERE pay.status='confirmed' AND pay.store_id IN (${inList})
    ORDER BY paid_at DESC, pay.id DESC`, ...storeIds);
  for (const r of confirmed) {
    const current = lastPaymentByStore.get(r.store_id);
    if (!current || new Date(r.paid_at) > new Date(current.paidAt)) {
      lastPaymentByStore.set(r.store_id, { plan: r.plan_code, planName: r.plan_name,
        amountCents: r.amount_cents, paidAt: r.paid_at, source: 'asaas' });
    }
  }
  const activations = await db.all(`SELECT pa.store_id, pa.plan_code, pa.previous_plan_code,
      pa.days, pa.origin, pa.activated_by_email, pa.new_period_end, pa.created_at,
      pl.name AS plan_name
    FROM plan_activations pa LEFT JOIN plans pl ON pl.code=pa.plan_code
    WHERE pa.store_id IN (${inList}) ORDER BY pa.id DESC`, ...storeIds);
  for (const r of activations) {
    const list = activationsByStore.get(r.store_id) || [];
    if (list.length < 5) {
      list.push({ plan: r.plan_code, planName: r.plan_name || r.plan_code,
        previousPlan: r.previous_plan_code, days: Number(r.days) || 0,
        origin: r.origin, originLabel: ACTIVATION_ORIGINS[r.origin] || r.origin,
        activatedBy: r.activated_by_email, newPeriodEnd: r.new_period_end,
        createdAt: r.created_at });
      activationsByStore.set(r.store_id, list);
    }
  }
  return { lastPaymentByStore, activationsByStore };
}
async function fetchAdminStore(storeId) {
  const row = await db.get(`${ADMIN_STORE_SELECT} WHERE s.id=?`, storeId);
  if (!row) return null;
  const { lastPaymentByStore, activationsByStore } = await adminStoreExtras([row.id]);
  return formatAdminStore(row, { lastPayment: lastPaymentByStore.get(row.id) || null,
    activations: activationsByStore.get(row.id) || [] });
}
// Registra a ativação no histórico + auditoria, dentro da mesma transação.
async function recordActivation(tx, { storeId, planCode, previousPlanCode, days, origin,
  activatedByUserId = null, activatedByEmail = null, newPeriodEnd = null }) {
  await tx.run(`INSERT INTO plan_activations
    (store_id,plan_code,previous_plan_code,days,origin,activated_by_user_id,activated_by_email,new_period_end,created_at)
    VALUES (?,?,?,?,?,?,?,?,?)`,
    storeId, planCode, previousPlanCode, days, origin,
    activatedByUserId, activatedByEmail, newPeriodEnd, nowIso());
}
function likePattern(term) {
  return `%${String(term).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

function storeSettingsPayload(store) {
  return {
    id: store.id, name: store.name, slug: store.slug, code: store.code,
    publicPath: `/loja/${store.slug}`, publicUrl: `${APP_URL}/loja/${store.slug}`,
    pixKey: store.pix_key || '', pixReceiverName: store.pix_receiver_name || '',
    pixReceiverCity: store.pix_receiver_city || '', pixConfigured: storePixConfigured(store),
    description: store.description || '', logoData: store.logo_data || null,
    logoUrl: store.logo_url || null,
    verificationStatus: store.verification_status || 'none',
    verified: store.verification_status === 'verified',
    protectedEnabled: protectedEnabled(store),
    payoutPixKey: store.payout_pix_key || '',
    payoutPixReceiverName: store.payout_pix_receiver_name || '',
    payoutPixReceiverCity: store.payout_pix_receiver_city || '',
    payoutPixConfigured: payoutPixConfigured(store),
    protectedAvailable: protectedAvailable(store),
    platformPixConfigured: pix.isConfigured(),
    platformFeePercent: platformFeePercent(),
    protectedReleaseHours: PROTECTED_RELEASE_HOURS,
    protectedPayoutBusinessDays: PROTECTED_PAYOUT_BUSINESS_DAYS,
  };
}

// ---------- Chat vendedor <-> comprador ----------
// Comprador sem cadastro: identidade é o nome informado + token seguro da
// conversa (só o hash fica no banco). Quem comprou também conversa pela
// página do pedido, com o token do pedido. Vendedor só vê a própria loja.
const CHAT_MAX_BODY = 1000;
function validateChatBody(value) {
  const body = String(value || '').trim();
  if (!body) return { error: 'Escreva uma mensagem.' };
  if (body.length > CHAT_MAX_BODY) {
    return { error: `Mensagem muito longa (máx. ${CHAT_MAX_BODY} caracteres).` };
  }
  return { body };
}
async function chatMessages(conversationId, runner = db) {
  const rows = await runner.all(
    'SELECT id, sender, body, created_at FROM chat_messages WHERE conversation_id=? ORDER BY id ASC LIMIT 500',
    conversationId);
  return rows.map((m) => ({ id: m.id, sender: m.sender, body: m.body, createdAt: m.created_at }));
}
async function chatUnread(conversation, viewer) {
  // Não lidas = mensagens do OUTRO lado depois do marcador de leitura.
  const other = viewer === 'buyer' ? 'seller' : 'buyer';
  const marker = viewer === 'buyer'
    ? Number(conversation.buyer_last_read_message_id) || 0
    : Number(conversation.seller_last_read_message_id) || 0;
  const row = await db.get(
    'SELECT COUNT(*) AS c FROM chat_messages WHERE conversation_id=? AND sender=? AND id>?',
    conversation.id, other, marker);
  return Number(row.c) || 0;
}
async function publicConversation(conversation, viewer) {
  const store = await db.get('SELECT name, slug, verification_status FROM stores WHERE id=?',
    conversation.store_id);
  return {
    id: conversation.id,
    store: { name: store.name, slug: store.slug, verified: store.verification_status === 'verified' },
    buyerName: conversation.buyer_name,
    status: conversation.status,
    orderId: conversation.order_id || null,
    unread: await chatUnread(conversation, viewer),
    messages: await chatMessages(conversation.id),
    createdAt: conversation.created_at,
    lastMessageAt: conversation.last_message_at,
    safety: 'Nunca pague fora do Pix oficial da loja e nunca passe senha ou código '
      + 'para ninguém no chat. A loja nunca pede seu código de volta.',
  };
}
async function markChatRead(conversation, viewer) {
  const column = viewer === 'buyer' ? 'buyer_last_read_message_id' : 'seller_last_read_message_id';
  const last = await db.get(
    'SELECT COALESCE(MAX(id),0) AS max_id FROM chat_messages WHERE conversation_id=?',
    conversation.id);
  await db.run(`UPDATE chat_conversations SET ${column}=? WHERE id=?`,
    Number(last.max_id) || 0, conversation.id);
  conversation[column] = Number(last.max_id) || 0;
}
async function appendChatMessage(conversation, sender, body) {
  return db.transaction(async (tx) => {
    const info = await tx.run(
      'INSERT INTO chat_messages(conversation_id,sender,body,created_at) VALUES (?,?,?,?) RETURNING id',
      conversation.id, sender, body, nowIso());
    const messageId = Number(info.lastInsertRowid);
    // Quem enviou já leu até a própria mensagem.
    const readColumn = sender === 'buyer'
      ? 'buyer_last_read_message_id' : 'seller_last_read_message_id';
    await tx.run(`UPDATE chat_conversations
      SET last_message_id=?, last_message_at=?, updated_at=?, ${readColumn}=? WHERE id=?`,
      messageId, nowIso(), nowIso(), messageId, conversation.id);
    return messageId;
  });
}
async function createConversation(storeId, buyerName, firstBody, orderId = null) {
  const token = randomToken();
  const conversationId = await db.transaction(async (tx) => {
    const info = await tx.run(`INSERT INTO chat_conversations
      (store_id,order_id,buyer_name,access_token_hash,created_at,updated_at)
      VALUES (?,?,?,?,?,?) RETURNING id`,
      storeId, orderId, buyerName, tokenHash(token), nowIso(), nowIso());
    return Number(info.lastInsertRowid);
  });
  const conversation = await db.get('SELECT * FROM chat_conversations WHERE id=?', conversationId);
  if (firstBody) await appendChatMessage(conversation, 'buyer', firstBody);
  return { conversation: await db.get('SELECT * FROM chat_conversations WHERE id=?', conversationId), token };
}

async function handleApi(req, res, url) {
  const method = req.method;
  const p = url.pathname;

  // CSRF: mutação com Origin de outro site é recusada (o cookie SameSite=Lax
  // já barra o envio cross-site; isto é a segunda camada). Corpo de mutação
  // precisa ser JSON, o que formulário HTML simples não consegue forjar.
  if (['POST', 'PATCH', 'PUT', 'DELETE'].includes(method)) {
    const origin = String(req.headers.origin || '');
    if (origin) {
      let originHost = '';
      try { originHost = new URL(origin).host; } catch { return fail(res, 403, 'Origem inválida.'); }
      const allowed = new Set([new URL(APP_URL).host, `localhost:${PORT}`, `127.0.0.1:${PORT}`]);
      if (!allowed.has(originHost)) return fail(res, 403, 'Origem não permitida.');
    }
    const contentType = String(req.headers['content-type'] || '');
    if (contentType && !contentType.includes('application/json')) {
      return fail(res, 415, 'Envie os dados em JSON.');
    }
  }

  if (p === '/health' && method === 'GET') {
    try {
      await db.get('SELECT 1 AS ok');
      return sendJson(res, 200, { ok: true, service: 'lootloja', database: db.kind, paymentMode: paymentMode(), time: new Date().toISOString() });
    } catch (e) { return sendJson(res, 503, { ok: false, error: 'banco indisponível' }); }
  }
  if (p === '/api/plans' && method === 'GET') {
    return sendJson(res, 200, { ok: true, plans: await db.all('SELECT code, name, price_cents, max_products, description FROM plans ORDER BY price_cents') });
  }
  if (p === '/api/public-config' && method === 'GET') {
    // Só configuração pública do navegador (chave pública do PostHog).
    // Sem POSTHOG_KEY, analytics é null e nenhum script externo é injetado.
    return sendJson(res, 200, { ok: true, analytics: posthogConfig(), legal: legalConfig() },
      { 'Cache-Control': 'no-store' });
  }

  // ---------- Auth ----------
  if (p === '/api/auth/register' && method === 'POST') {
    const b = await readBody(req);
    if (honeypotTripped(b)) return fail(res, 400, 'Não foi possível concluir o cadastro. Tente novamente.');
    const name = String(b.name || '').trim().slice(0, 120);
    const email = String(b.email || '').trim().toLowerCase().slice(0, 254);
    const password = String(b.password || '');
    const storeName = (String(b.storeName || '').trim() || `Loja de ${name}`).slice(0, 120);
    if (await dbRateLimited(`register-ip:${clientIp(req)}`, 20, 60)
      || await dbRateLimited(`register-email:${email}`, 5, 60)) {
      return fail(res, 429, 'Muitas tentativas. Aguarde alguns minutos.');
    }
    if (name.length < 2) return fail(res, 400, 'Informe seu nome.');
    if (!EMAIL_RE.test(email)) return fail(res, 400, 'E-mail inválido.');
    if (password.length < 8 || password.length > 128) return fail(res, 400, 'A senha precisa ter de 8 a 128 caracteres.');
    if (b.acceptedTerms !== true && b.acceptedTerms !== 'true' && b.acceptedTerms !== 'on') {
      return fail(res, 400, 'Para criar a conta, aceite os Termos de Uso e a Política de Privacidade.');
    }
    if (await db.get('SELECT id FROM users WHERE email=?', email)) return fail(res, 409, 'Já existe uma conta com esse e-mail.');
    let slug = slugify(storeName); let n = 1;
    while (await db.get('SELECT id FROM stores WHERE slug=? AND deleted_at IS NULL', slug)) slug = `${slugify(storeName)}-${++n}`;
    let storeCode = generateStoreCode();
    while (await db.get('SELECT id FROM stores WHERE code=?', storeCode)) storeCode = generateStoreCode();
    const passwordHash = hashPassword(password);
    let result;
    try {
      result = await db.transaction(async (tx) => {
        const user = await tx.run('INSERT INTO users(name,email,password_hash,terms_version,terms_accepted_at) VALUES (?,?,?,?,?) RETURNING id', name, email, passwordHash, LEGAL_VERSION, nowIso());
        const userId = Number(user.lastInsertRowid);
        const store = await tx.run('INSERT INTO stores(owner_user_id,name,slug,code) VALUES (?,?,?,?) RETURNING id', userId, storeName, slug, storeCode);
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
    await audit(storeId, userId, 'register', { termsVersion: LEGAL_VERSION });
    const token = randomToken();
    await db.run('INSERT INTO sessions(user_id,token_hash,expires_at) VALUES (?,?,?)', userId, tokenHash(token), daysFromNowIso(30));
    return sendJson(res, 201, { ok: true, user: { id: userId, name, email },
      store: { id: storeId, name: storeName, slug, code: storeCode } },
      { 'Set-Cookie': sessionCookie(token, 30 * 24 * 3600) });
  }
  if (p === '/api/auth/login' && method === 'POST') {
    const b = await readBody(req);
    const email = String(b.email || '').trim().toLowerCase().slice(0, 254);
    const password = String(b.password || '').slice(0, 128);
    const ip = clientIp(req);
    if (await dbRateLimited(`login:${ip}:${email}`, 20, 10)
      || await dbRateLimited(`login-ip:${ip}`, 60, 10)) {
      return fail(res, 429, 'Muitas tentativas. Aguarde alguns minutos.');
    }
    const user = await db.get('SELECT * FROM users WHERE email=? AND deleted_at IS NULL', email);
    // Hash fictício quando o e-mail não existe: o tempo de resposta fica
    // parecido e não entrega se a conta existe.
    const stored = user ? user.password_hash : DUMMY_PASSWORD_HASH;
    if (!verifyPassword(password, stored) || !user) return fail(res, 401, 'E-mail ou senha incorretos.');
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
    if (honeypotTripped(b)) return fail(res, 400, 'Não foi possível concluir. Tente novamente.');
    const email = String(b.email || '').trim().toLowerCase().slice(0, 254);
    const limited = await dbRateLimited(`forgot-ip:${clientIp(req)}`, 20, 60)
      || await dbRateLimited(`forgot-email:${email}`, 5, 60);
    const user = limited ? null : await db.get('SELECT * FROM users WHERE email=?', email);
    // Resposta sempre igual, para não revelar se o e-mail existe nem se limitou.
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
    const token = String(b.token || '').slice(0, 200); const password = String(b.password || '');
    if (await dbRateLimited(`reset-ip:${clientIp(req)}`, 20, 10)) {
      return fail(res, 429, 'Muitas tentativas. Aguarde alguns minutos.');
    }
    if (password.length < 8 || password.length > 128) return fail(res, 400, 'A senha precisa ter de 8 a 128 caracteres.');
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

  // ---------- Loja pública (sem login) ----------
  const publicStoreMatch = p.match(/^\/api\/public\/stores\/([a-z0-9-]+)$/);
  if (publicStoreMatch && method === 'GET') {
    const store = await db.get('SELECT * FROM stores WHERE slug=? AND deleted_at IS NULL', publicStoreMatch[1]);
    if (!store) return fail(res, 404, 'Loja não encontrada.');
    const products = await db.all(`SELECT pr.*,
        (SELECT COUNT(*) FROM stock_codes sc WHERE sc.product_id=pr.id AND sc.status='available') AS stock_available
      FROM products pr WHERE pr.store_id=? AND pr.active=TRUE ORDER BY pr.id DESC`, store.id);
    const list = products.map(publicProduct);
    // Ordenações da vitrine (lista branca; padrão: destaques primeiro).
    const sort = String(url.searchParams.get('sort') || 'featured');
    const byIdDesc = (a, b) => b.id - a.id;
    if (sort === 'recent') list.sort(byIdDesc);
    else if (sort === 'views') list.sort((a, b) => b.viewsCount - a.viewsCount || byIdDesc(a, b));
    else if (sort === 'price_asc') list.sort((a, b) => a.priceCents - b.priceCents || byIdDesc(a, b));
    else if (sort === 'price_desc') list.sort((a, b) => b.priceCents - a.priceCents || byIdDesc(a, b));
    else list.sort((a, b) => Number(b.featured) - Number(a.featured) || byIdDesc(a, b));
    return sendJson(res, 200, { ok: true, store: publicStore(store), products: list });
  }
  // Visualização de produto ("mais buscados"): contador agregado, sem dado
  // pessoal. Anti-inflação: o mesmo IP só conta 1 vez por produto por hora
  // (chave do rate limit vai como hash no banco).
  const publicViewMatch = p.match(/^\/api\/public\/stores\/([a-z0-9-]+)\/products\/(\d+)\/view$/);
  if (publicViewMatch && method === 'POST') {
    const store = await db.get('SELECT id, slug FROM stores WHERE slug=?', publicViewMatch[1]);
    if (!store) return fail(res, 404, 'Loja não encontrada.');
    const product = await db.get(
      'SELECT id, views_count FROM products WHERE id=? AND store_id=? AND active=TRUE',
      Number(publicViewMatch[2]), store.id);
    if (!product) return fail(res, 404, 'Produto não encontrado nesta loja.');
    const limited = await dbRateLimited(
      `product-view:${clientIp(req)}:${product.id}`, 1, 60);
    if (!limited) {
      await db.run('UPDATE products SET views_count=views_count+1 WHERE id=? AND store_id=?',
        product.id, store.id);
    }
    const updated = await db.get('SELECT views_count FROM products WHERE id=?', product.id);
    return sendJson(res, 200, { ok: true, counted: !limited,
      viewsCount: Number(updated.views_count) || 0 });
  }
  const publicOrderCreateMatch = p.match(/^\/api\/public\/stores\/([a-z0-9-]+)\/orders$/);
  if (publicOrderCreateMatch && method === 'POST') {
    const store = await db.get('SELECT * FROM stores WHERE slug=? AND deleted_at IS NULL', publicOrderCreateMatch[1]);
    if (!store) return fail(res, 404, 'Loja não encontrada.');
    const protectedOrder = protectedEnabled(store);
    if (protectedOrder && !protectedAvailable(store)) {
      return fail(res, 409, 'A compra protegida desta loja ainda não está pronta para receber. Volte mais tarde.');
    }
    if (!protectedOrder && !storePixConfigured(store)) {
      return fail(res, 409, 'Esta loja ainda não configurou o Pix para receber. Volte mais tarde.');
    }
    const b = await readBody(req);
    if (honeypotTripped(b)) return fail(res, 400, 'Não foi possível concluir o pedido. Tente novamente.');
    const buyerName = String(b.name || '').trim().slice(0, 120);
    const buyerEmail = String(b.email || '').trim().toLowerCase().slice(0, 254);
    const buyerWhatsapp = String(b.whatsapp || '').trim().slice(0, 30) || null;
    if (buyerName.length < 2) return fail(res, 400, 'Informe seu nome.');
    if (!EMAIL_RE.test(buyerEmail)) return fail(res, 400, 'E-mail inválido.');
    if (buyerWhatsapp && !/^\+?[\d\s()-]{8,20}$/.test(buyerWhatsapp)) {
      return fail(res, 400, 'WhatsApp inválido. Use DDD + número.');
    }
    // Anti-abuso: poucos pedidos por IP/e-mail em 10 minutos (no banco,
    // vale entre instâncias serverless).
    if (await dbRateLimited(`order:${clientIp(req)}:${store.slug}`, 10)
      || await dbRateLimited(`order-email:${buyerEmail}:${store.slug}`, 10)) {
      return fail(res, 429, 'Muitos pedidos em pouco tempo. Aguarde alguns minutos.');
    }
    const product = await db.get(
      'SELECT * FROM products WHERE id=? AND store_id=? AND active=TRUE', Number(b.productId), store.id);
    if (!product) return fail(res, 404, 'Produto não encontrado nesta loja.');
    const stock = Number((await db.get(
      "SELECT COUNT(*) AS c FROM stock_codes WHERE product_id=? AND store_id=? AND status='available'",
      product.id, store.id)).c);
    if (stock <= 0) return fail(res, 409, 'Produto esgotado no momento.');
    // Valor SEMPRE do servidor: preço normal ou promocional válido agora.
    // O código de estoque NÃO é consumido agora: só na confirmação do Pix.
    const amountCents = promoState(product).effectivePriceCents;
    const accessToken = randomToken(); // 32 bytes; no banco vai só o hash
    const txid = newTxid();
    // Protegido: Pix vai para a plataforma e comissão/líquido são calculados
    // e congelados no servidor. Direto: Pix vai para a loja, como sempre.
    const fee = protectedOrder ? protectedFee(amountCents)
      : { percent: null, feeCents: null, sellerNetCents: null };
    const platformPix = pix.config();
    const brCode = pix.buildBrCode(protectedOrder ? {
      key: platformPix.key, receiverName: platformPix.receiverName,
      receiverCity: platformPix.receiverCity, amountCents, txid,
    } : {
      key: store.pix_key, receiverName: store.pix_receiver_name,
      receiverCity: store.pix_receiver_city, amountCents, txid,
    });
    const orderId = await db.transaction(async (tx) => {
      await tx.run(`INSERT INTO customers(store_id,name,email,whatsapp) VALUES (?,?,?,?)
        ON CONFLICT(store_id,email) DO UPDATE SET name=excluded.name, whatsapp=excluded.whatsapp`,
        store.id, buyerName, buyerEmail, buyerWhatsapp);
      const customer = await tx.get('SELECT id FROM customers WHERE store_id=? AND email=?', store.id, buyerEmail);
      const info = await tx.run(`INSERT INTO orders
        (store_id,product_id,customer_id,status,total_cents,access_token_hash,txid,pix_payload,updated_at,
         payment_mode,protected_status,platform_fee_percent,platform_fee_cents,seller_net_cents,
         payout_pix_key,payout_pix_receiver_name,payout_pix_receiver_city)
        VALUES (?,?,?,'pending',?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id`,
        store.id, product.id, customer.id, amountCents,
        tokenHash(accessToken), txid, brCode, nowIso(),
        protectedOrder ? 'protected' : 'direct',
        protectedOrder ? 'awaiting_platform_confirmation' : null,
        fee.percent, fee.feeCents, fee.sellerNetCents,
        protectedOrder ? store.payout_pix_key : null,
        protectedOrder ? store.payout_pix_receiver_name : null,
        protectedOrder ? store.payout_pix_receiver_city : null);
      return Number(info.lastInsertRowid);
    });
    const order = await db.get('SELECT * FROM orders WHERE id=? AND store_id=?', orderId, store.id);
    const trackingUrl = `${APP_URL}/pedido/${accessToken}`;
    try {
      await queueEmail(db, { storeId: store.id, to: buyerEmail,
        template: protectedOrder ? 'protected_order_created_buyer' : 'order_created_buyer',
        data: { name: buyerName, storeName: store.name, productName: product.name,
          amount: brl(amountCents), trackingUrl } });
      const owner = await db.get('SELECT u.email FROM stores s JOIN users u ON u.id=s.owner_user_id WHERE s.id=?', store.id);
      if (owner) await queueEmail(db, { storeId: store.id, to: owner.email,
        template: protectedOrder ? 'protected_order_created_seller' : 'order_created_seller',
        data: { storeName: store.name, productName: product.name, buyerName, buyerEmail,
          amount: brl(amountCents), txid,
          fee: brl(fee.feeCents || 0), net: brl(fee.sellerNetCents || 0),
          feePercent: fee.percent } });
    } catch (err) { log('error', 'order_created_email_failed', { error: String(err.message || err) }); }
    await audit(store.id, null,
      protectedOrder ? 'protected_order_created' : 'public_order_created',
      { orderId, productId: product.id, txid, paymentMode: protectedOrder ? 'protected' : 'direct',
        totalCents: amountCents, feeCents: fee.feeCents, sellerNetCents: fee.sellerNetCents });
    return sendJson(res, 201, { ok: true,
      message: protectedOrder
        ? 'Pedido protegido criado! Pague o Pix para o LootLoja: o valor fica retido, o código é entregue após a confirmação da plataforma e o vendedor só recebe depois da sua confirmação (ou 48h sem disputa).'
        : 'Pedido criado! Pague via Pix e aguarde a loja confirmar — o código aparece na página do pedido.',
      order: publicOrder(order, store, product, { withPix: true }),
      accessToken, trackingUrl });
  }
  const publicOrderMatch = p.match(/^\/api\/public\/orders\/([A-Za-z0-9_-]+)$/);
  if (publicOrderMatch && method === 'GET') {
    let order = await db.get('SELECT * FROM orders WHERE access_token_hash=?', tokenHash(publicOrderMatch[1]));
    if (!order) return fail(res, 404, 'Pedido não encontrado. Confira o link.');
    if (isProtectedOrder(order)) {
      await releaseDueProtectedOrders({ orderId: order.id });
      order = await db.get('SELECT * FROM orders WHERE id=?', order.id);
    }
    const store = await db.get('SELECT * FROM stores WHERE id=?', order.store_id);
    const product = await db.get('SELECT * FROM products WHERE id=?', order.product_id);
    return sendJson(res, 200, { ok: true, order: publicOrder(order, store, product, { withPix: true }) });
  }
  // Comprador confirma recebimento ou abre disputa (só com o token do pedido).
  const buyerProtectedMatch = p.match(/^\/api\/public\/orders\/([A-Za-z0-9_-]+)\/(confirm-receipt|dispute)$/);
  if (buyerProtectedMatch && method === 'POST') {
    let order = await db.get('SELECT * FROM orders WHERE access_token_hash=?',
      tokenHash(buyerProtectedMatch[1]));
    if (!order) return fail(res, 404, 'Pedido não encontrado. Confira o link.');
    if (!isProtectedOrder(order)) {
      return fail(res, 409, 'Este pedido não é de compra protegida.');
    }
    if (await dbRateLimited(`protected-buyer:${order.id}`, 20, 10)) {
      return fail(res, 429, 'Muitas ações em pouco tempo. Aguarde alguns minutos.');
    }
    await releaseDueProtectedOrders({ orderId: order.id });
    order = await db.get('SELECT * FROM orders WHERE id=?', order.id);
    const action = buyerProtectedMatch[2];
    const store = await db.get('SELECT * FROM stores WHERE id=?', order.store_id);
    const product = await db.get('SELECT * FROM products WHERE id=?', order.product_id);
    if (action === 'confirm-receipt') {
      if (['release_ready', 'paid_out'].includes(order.protected_status)) {
        return sendJson(res, 200, { ok: true, duplicate: true,
          message: 'Recebimento já confirmado. O repasse ao vendedor já está liberado.',
          order: publicOrder(order, store, product, { withPix: true }) });
      }
      if (order.protected_status !== 'delivered_awaiting_confirmation') {
        return fail(res, 409, 'Ainda não dá para confirmar: o código precisa ser entregue primeiro (e sem disputa aberta).');
      }
      const now = nowIso();
      const upd = await db.run(`UPDATE orders SET protected_status='release_ready',
          buyer_confirmed_at=?, released_at=?, updated_at=?
        WHERE id=? AND payment_mode='protected'
          AND protected_status='delivered_awaiting_confirmation'`, now, now, now, order.id);
      if (Number(upd.changes) === 0) return fail(res, 409, 'Este pedido mudou de estado. Atualize a página.');
      await audit(order.store_id, null, 'protected_buyer_confirmed', { orderId: order.id });
      const fresh = await db.get('SELECT * FROM orders WHERE id=?', order.id);
      return sendJson(res, 200, { ok: true, duplicate: false,
        message: 'Recebimento confirmado! O valor foi liberado para repasse ao vendedor. ✅',
        order: publicOrder(fresh, store, product, { withPix: true }) });
    }
    // dispute
    const b = await readBody(req);
    if (honeypotTripped(b)) return fail(res, 400, 'Não foi possível abrir a disputa. Tente novamente.');
    if (order.protected_status === 'disputed') {
      return sendJson(res, 200, { ok: true, duplicate: true,
        message: 'Disputa já aberta. O repasse está congelado até a análise da plataforma.',
        order: publicOrder(order, store, product, { withPix: true }) });
    }
    if (order.protected_status !== 'delivered_awaiting_confirmation') {
      return fail(res, 409, 'A disputa só pode ser aberta após a entrega e antes da liberação do repasse.');
    }
    const reason = String(b.reason || '').trim().slice(0, 1000);
    if (reason.length < 10) {
      return fail(res, 400, 'Conte o problema com pelo menos 10 caracteres para abrir a disputa.');
    }
    let refundPixKey = null;
    if (String(b.refundPixKey || '').trim()) {
      const v = pix.validatePixKey(b.refundPixKey);
      if (v.error) return fail(res, 400, `Chave Pix para reembolso inválida. ${v.error}`);
      refundPixKey = v.key;
    }
    const now = nowIso();
    const upd = await db.run(`UPDATE orders SET protected_status='disputed',
        dispute_reason=?, dispute_refund_pix_key=?, dispute_opened_at=?, updated_at=?
      WHERE id=? AND payment_mode='protected'
        AND protected_status='delivered_awaiting_confirmation'`,
      reason, refundPixKey, now, now, order.id);
    if (Number(upd.changes) === 0) return fail(res, 409, 'Este pedido mudou de estado. Atualize a página.');
    await audit(order.store_id, null, 'protected_dispute_opened', { orderId: order.id });
    const fresh = await db.get('SELECT * FROM orders WHERE id=?', order.id);
    return sendJson(res, 201, { ok: true, duplicate: false,
      message: 'Disputa aberta. O repasse ao vendedor foi congelado e a plataforma vai analisar.',
      order: publicOrder(fresh, store, product, { withPix: true }) });
  }



  // ---------- Chat do comprador (sem cadastro) ----------
  // Abrir conversa a partir da loja pública: nome + primeira mensagem.
  // Devolve o token da conversa (link /chat/<token> para voltar depois).
  const publicChatOpenMatch = p.match(/^\/api\/public\/stores\/([a-z0-9-]+)\/chat$/);
  if (publicChatOpenMatch && method === 'POST') {
    const store = await db.get('SELECT id, name, slug FROM stores WHERE slug=?', publicChatOpenMatch[1]);
    if (!store) return fail(res, 404, 'Loja não encontrada.');
    const b = await readBody(req);
    if (honeypotTripped(b)) return fail(res, 400, 'Não foi possível abrir a conversa. Tente novamente.');
    const buyerName = String(b.name || '').trim().slice(0, 80);
    if (buyerName.length < 2) return fail(res, 400, 'Informe seu nome para conversar com a loja.');
    const validated = validateChatBody(b.message);
    if (validated.error) return fail(res, 400, validated.error);
    if (await dbRateLimited(`chat-open:${clientIp(req)}:${store.slug}`, 10, 60)) {
      return fail(res, 429, 'Muitas conversas abertas em pouco tempo. Aguarde alguns minutos.');
    }
    const { conversation, token } = await createConversation(store.id, buyerName, validated.body);
    await audit(store.id, null, 'chat_started', { conversationId: conversation.id });
    return sendJson(res, 201, { ok: true,
      message: 'Conversa aberta! Guarde o link para voltar e ver a resposta da loja.',
      conversation: await publicConversation(conversation, 'buyer'),
      accessToken: token, chatUrl: `${APP_URL}/chat/${token}` });
  }
  // Conversa pelo token do comprador (link guardado).
  const publicChatMatch = p.match(/^\/api\/public\/chat\/([A-Za-z0-9_-]+)$/);
  if (publicChatMatch && method === 'GET') {
    const conversation = await db.get(
      'SELECT * FROM chat_conversations WHERE access_token_hash=?', tokenHash(publicChatMatch[1]));
    if (!conversation) return fail(res, 404, 'Conversa não encontrada. Confira o link.');
    const view = await publicConversation(conversation, 'buyer');
    await markChatRead(conversation, 'buyer');
    return sendJson(res, 200, { ok: true, conversation: view });
  }
  const publicChatSendMatch = p.match(/^\/api\/public\/chat\/([A-Za-z0-9_-]+)\/messages$/);
  if (publicChatSendMatch && method === 'POST') {
    const conversation = await db.get(
      'SELECT * FROM chat_conversations WHERE access_token_hash=?', tokenHash(publicChatSendMatch[1]));
    if (!conversation) return fail(res, 404, 'Conversa não encontrada. Confira o link.');
    if (conversation.status === 'blocked') {
      return fail(res, 403, 'Esta conversa foi encerrada pela loja.');
    }
    const b = await readBody(req);
    const validated = validateChatBody(b.message);
    if (validated.error) return fail(res, 400, validated.error);
    if (await dbRateLimited(`chat-buyer:${conversation.id}`, 20, 10)
      || await dbRateLimited(`chat-buyer-ip:${clientIp(req)}`, 60, 10)) {
      return fail(res, 429, 'Muitas mensagens em pouco tempo. Aguarde alguns minutos.');
    }
    await appendChatMessage(conversation, 'buyer', validated.body);
    const fresh = await db.get('SELECT * FROM chat_conversations WHERE id=?', conversation.id);
    return sendJson(res, 201, { ok: true, conversation: await publicConversation(fresh, 'buyer') });
  }
  const publicChatReportMatch = p.match(/^\/api\/public\/chat\/([A-Za-z0-9_-]+)\/report$/);
  if (publicChatReportMatch && method === 'POST') {
    const conversation = await db.get(
      'SELECT * FROM chat_conversations WHERE access_token_hash=?', tokenHash(publicChatReportMatch[1]));
    if (!conversation) return fail(res, 404, 'Conversa não encontrada. Confira o link.');
    const b = await readBody(req);
    if (await dbRateLimited(`chat-report:${conversation.id}`, 3, 60)) {
      return fail(res, 429, 'Você já denunciou esta conversa. A equipe vai analisar.');
    }
    const reason = String(b.reason || '').trim().slice(0, 500);
    await db.run(`INSERT INTO chat_reports(conversation_id,store_id,reason,created_at)
      VALUES (?,?,?,?)`, conversation.id, conversation.store_id, reason, nowIso());
    await audit(conversation.store_id, null, 'chat_reported', { conversationId: conversation.id });
    return sendJson(res, 201, { ok: true,
      message: 'Denúncia registrada. A equipe do LootLoja vai analisar a conversa.' });
  }
  // Conversa a partir da página do pedido (token do pedido). Uma conversa
  // por pedido; abrir de novo devolve a mesma, sem duplicar.
  const orderChatMatch = p.match(/^\/api\/public\/orders\/([A-Za-z0-9_-]+)\/chat$/);
  if (orderChatMatch && (method === 'GET' || method === 'POST')) {
    const order = await db.get('SELECT * FROM orders WHERE access_token_hash=?', tokenHash(orderChatMatch[1]));
    if (!order) return fail(res, 404, 'Pedido não encontrado. Confira o link.');
    let conversation = await db.get(
      'SELECT * FROM chat_conversations WHERE order_id=?', order.id);
    if (method === 'GET') {
      if (!conversation) return sendJson(res, 200, { ok: true, conversation: null });
      const view = await publicConversation(conversation, 'buyer');
      await markChatRead(conversation, 'buyer');
      return sendJson(res, 200, { ok: true, conversation: view });
    }
    const b = await readBody(req);
    if (honeypotTripped(b)) return fail(res, 400, 'Não foi possível abrir a conversa. Tente novamente.');
    const validated = validateChatBody(b.message);
    if (validated.error) return fail(res, 400, validated.error);
    if (!conversation) {
      if (await dbRateLimited(`chat-open-order:${clientIp(req)}`, 10, 60)) {
        return fail(res, 429, 'Muitas conversas abertas em pouco tempo. Aguarde alguns minutos.');
      }
      const customer = order.customer_id
        ? await db.get('SELECT name FROM customers WHERE id=?', order.customer_id) : null;
      const created = await createConversation(
        order.store_id, (customer && customer.name) || 'Comprador', null, order.id);
      conversation = created.conversation;
      await audit(order.store_id, null, 'chat_started',
        { conversationId: conversation.id, orderId: order.id });
    }
    if (conversation.status === 'blocked') {
      return fail(res, 403, 'Esta conversa foi encerrada pela loja.');
    }
    if (await dbRateLimited(`chat-buyer:${conversation.id}`, 20, 10)
      || await dbRateLimited(`chat-buyer-ip:${clientIp(req)}`, 60, 10)) {
      return fail(res, 429, 'Muitas mensagens em pouco tempo. Aguarde alguns minutos.');
    }
    await appendChatMessage(conversation, 'buyer', validated.body);
    const fresh = await db.get('SELECT * FROM chat_conversations WHERE id=?', conversation.id);
    return sendJson(res, 201, { ok: true, conversation: await publicConversation(fresh, 'buyer') });
  }

  // ---------- Webhook Asaas (sem login; protegido por token quando configurado) ----------
  if (p === '/webhooks/asaas' && method === 'POST') {
    const expected = process.env.ASAAS_WEBHOOK_TOKEN || '';
    // Em produção (ou com Asaas real) o token é obrigatório: sem ele, um
    // webhook forjado poderia liberar plano. Só o mock local dispensa.
    const tokenRequired = Boolean(expected) || !asaas.isMock()
      || process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL);
    const provided = String(req.headers['asaas-access-token'] || '');
    const tokenOk = expected && provided.length === expected.length
      && crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(expected));
    if (tokenRequired && !tokenOk) return fail(res, 401, 'token de webhook inválido');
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
        const activated = await tx.get('SELECT plan_code FROM subscriptions WHERE store_id=?', payRow.store_id);
        await recordActivation(tx, { storeId: payRow.store_id,
          planCode: activated.plan_code, previousPlanCode: null, days: 30,
          origin: 'asaas', newPeriodEnd: daysFromNowIso(30) });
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
      store: { id: user.store_id, name: user.store_name, slug: user.store_slug,
        code: user.store_code, publicPath: `/loja/${user.store_slug}`,
        description: user.store_description || '',
        logoData: user.store_logo_data || null, logoUrl: user.store_logo_url || null,
        verificationStatus: user.store_verification_status || 'none',
        verified: user.store_verification_status === 'verified',
        protectedEnabled: isTruthyDb(user.store_protected_enabled),
        platformFeePercent: platformFeePercent() },
      subscription: publicSubscription(sub),
      featuredLimit: featuredLimit(sub.effective_plan_code),
      suppliersAccess: sub.effective_plan_code === 'loja',
      unreadMessages: Number((await db.get(`SELECT COUNT(*) AS c FROM chat_messages m
        JOIN chat_conversations c ON c.id=m.conversation_id
        WHERE c.store_id=? AND m.sender='buyer' AND m.id > c.seller_last_read_message_id`,
        user.store_id)).c) || 0,
      paymentMode: paymentMode(), isAdmin: pix.isAdmin(user.email) });
  }
  if (p === '/api/store' && method === 'PATCH') {
    const b = await readBody(req); const name = String(b.name || '').trim().slice(0, 120);
    if (name.length < 2) return fail(res, 400, 'Nome da loja muito curto.');
    await db.run('UPDATE stores SET name=? WHERE id=?', name, user.store_id);
    return sendJson(res, 200, { ok: true, store: { id: user.store_id, name } });
  }
  // Configurações da loja pública: Pix do vendedor (recebe direto dele).
  if (p === '/api/store/settings' && method === 'GET') {
    const store = await db.get('SELECT * FROM stores WHERE id=?', user.store_id);
    return sendJson(res, 200, { ok: true, store: storeSettingsPayload(store) });
  }
  if (p === '/api/store/settings' && method === 'PATCH') {
    const b = await readBody(req);
    const has = (k) => Object.prototype.hasOwnProperty.call(b, k);
    const store = await db.get('SELECT * FROM stores WHERE id=?', user.store_id);
    const name = has('name') ? String(b.name || '').trim().slice(0, 120) : store.name;
    if (name.length < 2) return fail(res, 400, 'Nome da loja muito curto.');
    let pixKey = store.pix_key; let receiverName = store.pix_receiver_name; let receiverCity = store.pix_receiver_city;
    if (has('pixKey')) {
      const v = pix.validatePixKey(b.pixKey);
      if (v.error) return fail(res, 400, v.error);
      pixKey = v.key;
    }
    if (has('pixReceiverName')) receiverName = String(b.pixReceiverName || '').trim().slice(0, 120) || null;
    if (has('pixReceiverCity')) receiverCity = String(b.pixReceiverCity || '').trim().slice(0, 80) || null;
    if (pixKey && (!receiverName || receiverName.length < 2)) {
      return fail(res, 400, 'Informe o nome do recebedor do Pix (como aparece no banco).');
    }
    if (pixKey && (!receiverCity || receiverCity.length < 2)) {
      return fail(res, 400, 'Informe a cidade do recebedor do Pix.');
    }
    if (!pixKey) { receiverName = receiverName || null; receiverCity = receiverCity || null; }
    // Compra protegida: opt-in + Pix de repasse (onde a plataforma devolve
    // o líquido). Ativar exige repasse completo; a comissão é mostrada antes.
    let protectedOn = protectedEnabled(store);
    let payoutKey = store.payout_pix_key;
    let payoutName = store.payout_pix_receiver_name;
    let payoutCity = store.payout_pix_receiver_city;
    if (has('payoutPixKey')) {
      const v = pix.validatePixKey(b.payoutPixKey);
      if (v.error) return fail(res, 400, v.error);
      payoutKey = v.key;
    }
    if (has('payoutPixReceiverName')) payoutName = String(b.payoutPixReceiverName || '').trim().slice(0, 120) || null;
    if (has('payoutPixReceiverCity')) payoutCity = String(b.payoutPixReceiverCity || '').trim().slice(0, 80) || null;
    if (has('protectedEnabled')) {
      protectedOn = b.protectedEnabled === true || b.protectedEnabled === 1
        || b.protectedEnabled === 'true' || b.protectedEnabled === 'on';
    }
    if (payoutKey && (!payoutName || payoutName.length < 2)) {
      return fail(res, 400, 'Informe o nome do recebedor do Pix de repasse (como aparece no banco).');
    }
    if (payoutKey && (!payoutCity || payoutCity.length < 2)) {
      return fail(res, 400, 'Informe a cidade do recebedor do Pix de repasse.');
    }
    if (protectedOn && !(payoutKey && payoutName && payoutCity)) {
      return fail(res, 400, 'Para ativar a compra protegida, cadastre a chave Pix de repasse completa (chave, nome e cidade).');
    }
    await db.run(`UPDATE stores SET name=?, pix_key=?, pix_receiver_name=?, pix_receiver_city=?,
        protected_enabled=?, payout_pix_key=?, payout_pix_receiver_name=?, payout_pix_receiver_city=?
      WHERE id=?`,
      name, pixKey, receiverName, receiverCity,
      protectedOn ? true : false, payoutKey, payoutName, payoutCity, user.store_id);
    const updated = await db.get('SELECT * FROM stores WHERE id=?', user.store_id);
    await audit(user.store_id, user.id, 'store_settings_updated',
      { pixConfigured: storePixConfigured(updated), protectedEnabled: protectedEnabled(updated),
        payoutPixConfigured: payoutPixConfigured(updated) });
    const feePct = platformFeePercent();
    return sendJson(res, 200, { ok: true,
      message: protectedEnabled(updated)
        ? (protectedAvailable(updated)
          ? `Compra protegida ativada! 🛡️ O comprador paga para o LootLoja, você recebe o líquido após a liberação, com comissão de ${feePct}% por venda protegida.`
          : 'Compra protegida salva, mas ainda falta a plataforma configurar o Pix dela para as vendas protegidas abrirem.')
        : (storePixConfigured(updated)
          ? 'Pix da loja salvo! Sua loja pública já pode receber pedidos. 🎉'
          : 'Configurações salvas. Sem chave Pix, a loja pública mostra os produtos, mas a compra fica indisponível.'),
      store: storeSettingsPayload(updated) });
  }

  // Meu perfil: nome, logo/foto, descrição pública e selo de verificação.
  // Aparece na loja pública; logo usa a mesma validação de imagem do produto.
  if (p === '/api/store/profile' && method === 'PATCH') {
    const b = await readBody(req);
    const has = (k) => Object.prototype.hasOwnProperty.call(b, k);
    const store = await db.get('SELECT * FROM stores WHERE id=?', user.store_id);
    const name = has('name') ? String(b.name || '').trim().slice(0, 120) : store.name;
    if (name.length < 2) return fail(res, 400, 'Nome da loja muito curto.');
    const description = has('description')
      ? String(b.description || '').trim().slice(0, 500) : (store.description || '');
    let logoData = store.logo_data; let logoUrl = store.logo_url;
    if (has('logoData')) {
      const v = validateImageData(b.logoData);
      if (v.error) return fail(res, 400, v.error.replace('Imagem', 'Logo'));
      logoData = v.imageData;
    }
    if (has('logoUrl')) {
      const v = validateImageUrl(b.logoUrl);
      if (v.error) return fail(res, 400, v.error);
      logoUrl = v.imageUrl;
    }
    await db.run('UPDATE stores SET name=?, description=?, logo_data=?, logo_url=? WHERE id=?',
      name, description, logoData, logoUrl, user.store_id);
    const updated = await db.get('SELECT * FROM stores WHERE id=?', user.store_id);
    await audit(user.store_id, user.id, 'store_profile_updated', { hasLogo: Boolean(logoData || logoUrl) });
    return sendJson(res, 200, { ok: true, message: 'Perfil da loja salvo! Ele já aparece na sua loja pública. ✨',
      store: { id: updated.id, name: updated.name, slug: updated.slug, code: updated.code,
        publicPath: `/loja/${updated.slug}`, publicUrl: `${APP_URL}/loja/${updated.slug}`,
        description: updated.description || '', logoData: updated.logo_data || null,
        logoUrl: updated.logo_url || null,
        verificationStatus: updated.verification_status || 'none',
        verified: updated.verification_status === 'verified' } });
  }

  // Verificar conta: só solicitação + decisão do admin (sem documento).
  if (p === '/api/store/verification' && method === 'GET') {
    const store = await db.get(
      'SELECT verification_status FROM stores WHERE id=?', user.store_id);
    const latest = await db.get(
      'SELECT id, status, requested_at, decided_at FROM store_verifications WHERE store_id=? ORDER BY id DESC LIMIT 1',
      user.store_id);
    return sendJson(res, 200, { ok: true,
      verificationStatus: store.verification_status || 'none',
      verified: store.verification_status === 'verified',
      latestRequest: latest ? { id: latest.id, status: latest.status,
        requestedAt: latest.requested_at, decidedAt: latest.decided_at } : null });
  }
  if (p === '/api/store/verification/request' && method === 'POST') {
    if (await dbRateLimited(`verification-request:${user.store_id}`, 5, 60)) {
      return fail(res, 429, 'Muitas solicitações. Aguarde um pouco.');
    }
    const store = await db.get(
      'SELECT verification_status FROM stores WHERE id=?', user.store_id);
    if (store.verification_status === 'verified') {
      return fail(res, 409, 'Sua loja já é verificada ✓');
    }
    if (store.verification_status === 'pending') {
      return fail(res, 409, 'Você já tem uma solicitação de verificação aguardando análise.');
    }
    const requestId = await db.transaction(async (tx) => {
      const info = await tx.run(
        "INSERT INTO store_verifications(store_id,status,requested_at) VALUES (?,'pending',?) RETURNING id",
        user.store_id, nowIso());
      await tx.run("UPDATE stores SET verification_status='pending' WHERE id=?", user.store_id);
      return Number(info.lastInsertRowid);
    });
    await audit(user.store_id, user.id, 'store_verification_requested', { requestId });
    return sendJson(res, 201, { ok: true, verificationStatus: 'pending',
      message: 'Solicitação enviada! A equipe analisa e, se aprovar, sua loja ganha o selo ✓ de verificada.' });
  }

  // Minha carteira: vendas diretas caem no Pix do vendedor; na compra
  // protegida o valor fica retido na plataforma até liberar/repassar.
  if (p === '/api/wallet' && method === 'GET') {
    await releaseDueProtectedOrders({ storeId: user.store_id });
    const delivered = await db.all(`SELECT total_cents, delivered_at, paid_at, created_at
      FROM orders WHERE store_id=? AND status='delivered'`, user.store_id);
    const now = new Date();
    const startToday = startOfTodaySaoPaulo(now).getTime();
    const sumSince = (sinceMs) => delivered.reduce((acc, o) => {
      const when = parseDbDate(o.delivered_at || o.paid_at || o.created_at);
      return when && when.getTime() >= sinceMs ? acc + Number(o.total_cents) : acc;
    }, 0);
    const totalCents = delivered.reduce((acc, o) => acc + Number(o.total_cents), 0);
    const pending = await db.get(`SELECT COUNT(*) AS c, COALESCE(SUM(total_cents),0) AS total
      FROM orders WHERE store_id=? AND status IN ('pending','paid')
        AND COALESCE(payment_mode,'direct')='direct'`, user.store_id);
    const protectedRows = await db.all(`SELECT protected_status,
        COUNT(*) AS c, COALESCE(SUM(total_cents),0) AS gross,
        COALESCE(SUM(seller_net_cents),0) AS net,
        COALESCE(SUM(platform_fee_cents),0) AS fees
      FROM orders WHERE store_id=? AND payment_mode='protected'
      GROUP BY protected_status`, user.store_id);
    const prot = {};
    for (const r of protectedRows) prot[r.protected_status] = {
      count: Number(r.c) || 0, grossCents: Number(r.gross) || 0,
      netCents: Number(r.net) || 0, feeCents: Number(r.fees) || 0 };
    const protSum = (statuses, field) => statuses.reduce(
      (acc, st) => acc + ((prot[st] && prot[st][field]) || 0), 0);
    const heldStatuses = ['awaiting_platform_confirmation',
      'delivered_awaiting_confirmation', 'disputed'];
    return sendJson(res, 200, { ok: true, wallet: {
      totalSoldCents: totalCents, salesCount: delivered.length,
      todayCents: sumSince(startToday),
      last7DaysCents: sumSince(now.getTime() - 7 * 86400000),
      last30DaysCents: sumSince(now.getTime() - 30 * 86400000),
      pendingCount: Number(pending.c) || 0, pendingCents: Number(pending.total) || 0,
      averageTicketCents: delivered.length ? Math.round(totalCents / delivered.length) : 0,
      protected: {
        enabled: isTruthyDb(user.store_protected_enabled),
        feePercent: platformFeePercent(),
        awaitingCount: protSum(heldStatuses, 'count'),
        awaitingNetCents: protSum(heldStatuses, 'netCents'),
        awaitingGrossCents: protSum(heldStatuses, 'grossCents'),
        disputedCount: protSum(['disputed'], 'count'),
        releaseReadyCount: protSum(['release_ready'], 'count'),
        releaseReadyNetCents: protSum(['release_ready'], 'netCents'),
        paidOutCount: protSum(['paid_out'], 'count'),
        paidOutNetCents: protSum(['paid_out'], 'netCents'),
        feesPaidCents: protSum(['paid_out'], 'feeCents'),
        feesPendingCents: protSum(['release_ready'], 'feeCents'),
        refundedCount: protSum(['refunded'], 'count'),
      },
      note: 'Vendas comuns caem direto na sua chave Pix. Na compra protegida, o LootLoja retém o valor até a liberação e repassa o líquido (total menos comissão) para sua chave Pix de repasse.',
    } });
  }
  // Minhas vendas: só concluídas (entregues), mais recentes primeiro.
  if (p === '/api/sales' && method === 'GET') {
    await releaseDueProtectedOrders({ storeId: user.store_id });
    const rows = await db.all(`SELECT o.id, o.total_cents, o.delivered_at, o.paid_at, o.created_at,
        o.payment_mode, o.protected_status, o.platform_fee_percent,
        o.platform_fee_cents, o.seller_net_cents, o.release_at, o.payout_at,
        pr.name AS product_name, c.name AS customer_name, c.email AS customer_email
      FROM orders o JOIN products pr ON pr.id=o.product_id
      LEFT JOIN customers c ON c.id=o.customer_id
      WHERE o.store_id=? AND o.status='delivered'
      ORDER BY COALESCE(o.delivered_at, o.created_at) DESC, o.id DESC LIMIT 100`, user.store_id);
    return sendJson(res, 200, { ok: true, sales: rows.map((o) => ({
      id: o.id, productName: o.product_name, customerName: o.customer_name,
      customerEmail: o.customer_email, totalCents: o.total_cents,
      paymentMode: o.payment_mode || 'direct',
      protectedStatus: o.protected_status || null,
      protectedStatusLabel: o.protected_status
        ? (PROTECTED_STATUS_LABELS[o.protected_status] || o.protected_status) : null,
      feePercent: o.platform_fee_percent, feeCents: o.platform_fee_cents,
      sellerNetCents: o.seller_net_cents, releaseAt: o.release_at, payoutAt: o.payout_at,
      soldAt: o.delivered_at || o.paid_at || o.created_at })) });
  }

  // Segurança: trocar senha logado invalida as OUTRAS sessões.
  if (p === '/api/auth/change-password' && method === 'POST') {
    const b = await readBody(req);
    if (await dbRateLimited(`change-password:${user.id}`, 10, 10)) {
      return fail(res, 429, 'Muitas tentativas. Aguarde alguns minutos.');
    }
    const currentPassword = String(b.currentPassword || '').slice(0, 128);
    const newPassword = String(b.newPassword || '');
    if (newPassword.length < 8 || newPassword.length > 128) {
      return fail(res, 400, 'A nova senha precisa ter de 8 a 128 caracteres.');
    }
    const account = await db.get('SELECT password_hash FROM users WHERE id=?', user.id);
    if (!account || !verifyPassword(currentPassword, account.password_hash)) {
      return fail(res, 401, 'Senha atual incorreta.');
    }
    const currentTokenHash = tokenHash(cookies(req).lootloja_session || '');
    await db.transaction(async (tx) => {
      await tx.run('UPDATE users SET password_hash=? WHERE id=?',
        hashPassword(newPassword), user.id);
      await tx.run('DELETE FROM sessions WHERE user_id=? AND token_hash<>?',
        user.id, currentTokenHash);
      await tx.run('UPDATE password_resets SET used_at=? WHERE user_id=? AND used_at IS NULL',
        nowIso(), user.id);
    });
    await audit(user.store_id, user.id, 'password_changed_logged_in', {});
    try {
      const changedAt = new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
      await queueEmail(db, { storeId: user.store_id, to: user.email,
        template: 'password_changed', data: { name: user.name, changedAt } });
    } catch (err) { log('error', 'password_changed_email_failed', { error: String(err.message || err) }); }
    return sendJson(res, 200, { ok: true,
      message: 'Senha trocada! As outras sessões foram desconectadas. 🔒' });
  }


  // Exclusão LGPD pelo vendedor: anonimiza pessoa/loja e preserva só o
  // mínimo financeiro/auditoria. Compra protegida pendente bloqueia para
  // não sumir com dinheiro de comprador/vendedor no meio do caminho.
  if (p === '/api/auth/delete-account' && method === 'POST') {
    const b = await readBody(req);
    if (await dbRateLimited(`delete-account:${user.id}:${clientIp(req)}`, 10, 60)) {
      return fail(res, 429, 'Muitas tentativas. Aguarde alguns minutos.');
    }
    if (String(b.confirmation || '').trim().toUpperCase() !== 'EXCLUIR') {
      return fail(res, 400, 'Digite EXCLUIR para confirmar a exclusão.');
    }
    const account = await db.get('SELECT email,password_hash FROM users WHERE id=? AND deleted_at IS NULL', user.id);
    if (!account || !verifyPassword(String(b.password || '').slice(0, 128), account.password_hash)) {
      return fail(res, 401, 'Senha incorreta.');
    }
    const pendingProtected = await db.get(`SELECT COUNT(*) AS c FROM orders
      WHERE store_id=? AND payment_mode='protected'
        AND protected_status IN ('awaiting_platform_confirmation','delivered_awaiting_confirmation','disputed','release_ready')`, user.store_id);
    if (Number(pendingProtected.c) > 0) {
      return fail(res, 409, 'Há compra protegida aguardando confirmação, disputa ou repasse. Resolva antes de excluir ou fale com o suporte.');
    }
    const now = nowIso();
    const deletedEmail = `deleted-${user.id}-${crypto.randomBytes(6).toString('hex')}@invalid.local`;
    const deletedSlug = `loja-encerrada-${user.store_id}-${crypto.randomBytes(4).toString('hex')}`;
    await db.transaction(async (tx) => {
      await tx.run(`UPDATE orders SET status='canceled', canceled_at=?, updated_at=?,
        pix_payload=NULL, dispute_refund_pix_key=NULL
        WHERE store_id=? AND status='pending'`, now, now, user.store_id);
      await tx.run(`UPDATE orders SET pix_payload=NULL, payout_pix_key=NULL,
        payout_pix_receiver_name=NULL, payout_pix_receiver_city=NULL,
        dispute_refund_pix_key=NULL WHERE store_id=?`, user.store_id);
      await tx.run('DELETE FROM stock_codes WHERE store_id=? AND status=?', user.store_id, 'available');
      await tx.run(`UPDATE products SET name='Produto removido', description='', category='',
        image_data=NULL, image_url=NULL, active=FALSE WHERE store_id=?`, user.store_id);
      const customers = await tx.all('SELECT id FROM customers WHERE store_id=?', user.store_id);
      for (const c of customers) {
        await tx.run("UPDATE customers SET name='Cliente anonimizado', email=?, whatsapp=NULL WHERE id=?",
          `anon-${c.id}@invalid.local`, c.id);
      }
      await tx.run("UPDATE chat_conversations SET buyer_name='Comprador anonimizado', status='blocked' WHERE store_id=?", user.store_id);
      await tx.run(`DELETE FROM chat_messages WHERE conversation_id IN
        (SELECT id FROM chat_conversations WHERE store_id=?)`, user.store_id);
      await tx.run("UPDATE chat_reports SET reason='[removido na exclusão da conta]' WHERE store_id=?", user.store_id);
      await tx.run('DELETE FROM email_outbox WHERE store_id=? OR to_email=?', user.store_id, account.email);
      await tx.run(`UPDATE stores SET name='Loja encerrada', slug=?, code=NULL, pix_key=NULL,
        pix_receiver_name=NULL, pix_receiver_city=NULL, logo_data=NULL, logo_url=NULL,
        description='', verification_status='none', protected_enabled=FALSE,
        payout_pix_key=NULL, payout_pix_receiver_name=NULL, payout_pix_receiver_city=NULL,
        deleted_at=? WHERE id=?`, deletedSlug, now, user.store_id);
      await tx.run(`UPDATE subscriptions SET plan_code='gratis', pending_plan_code=NULL,
        status='canceled', provider=NULL, provider_customer_id=NULL,
        provider_subscription_id=NULL, canceled_at=?, updated_at=? WHERE store_id=?`, now, now, user.store_id);
      await tx.run('DELETE FROM sessions WHERE user_id=?', user.id);
      await tx.run('DELETE FROM password_resets WHERE user_id=?', user.id);
      await tx.run('DELETE FROM memberships WHERE user_id=?', user.id);
      await tx.run(`UPDATE plan_activations SET activated_by_email=NULL
        WHERE activated_by_user_id=?`, user.id);
      await tx.run(`UPDATE users SET name='Usuário excluído', email=?, password_hash=?,
        deleted_at=? WHERE id=?`, deletedEmail, hashPassword(crypto.randomBytes(24).toString('hex')), now, user.id);
      await tx.run('INSERT INTO audit_log(store_id,user_id,action,details_json) VALUES (?,?,?,?)',
        user.store_id, null, 'account_deleted_anonymized', JSON.stringify({ legalVersion: LEGAL_VERSION }));
    });
    return sendJson(res, 200, { ok: true,
      message: 'Conta e loja excluídas. Dados pessoais foram apagados ou anonimizados.' },
      { 'Set-Cookie': sessionCookie('', 0) });
  }

  // Suporte: contato configurável por env + FAQ curta.
  if (p === '/api/support' && method === 'GET') {
    const support = supportConfig();
    return sendJson(res, 200, { ok: true, support: {
      ...support,
      whatsappUrl: support.whatsapp
        ? `https://wa.me/${support.whatsapp}?text=${encodeURIComponent(`Olá! Preciso de ajuda com minha loja no LootLoja (código ${user.store_code || ''}).`)}`
        : null,
      configured: Boolean(support.whatsapp || support.email),
      faq: [
        { q: 'Como recebo o dinheiro das vendas?',
          a: 'Na venda comum, direto na sua chave Pix. Na compra protegida (opt-in em Conta > Pix da loja), o comprador paga para o LootLoja, o valor fica retido até a confirmação do comprador ou 48h sem disputa, e você recebe o líquido já descontada a comissão da plataforma.' },
        { q: 'O que é a compra protegida?',
          a: `Piloto manual: a plataforma confirma o Pix, entrega o código e retém o valor. Sem disputa, libera em até ${PROTECTED_RELEASE_HOURS}h da entrega (ou antes, se o comprador confirmar) e o repasse é feito em até ${PROTECTED_PAYOUT_BUSINESS_DAYS} dias úteis após a liberação. Comissão atual: ${platformFeePercent()}% só nas vendas protegidas.` },
        { q: 'Como ativo ou renovo meu plano?',
          a: 'Em Planos, pague via Pix e envie o comprovante informando o código da sua loja. A liberação é manual após a conferência.' },
        { q: 'O comprador pagou. E agora?',
          a: 'Confira se o Pix caiu, abra Pedidos e toque em "Confirmar pagamento e entregar": um código do estoque é entregue na hora.' },
        { q: 'Como ganho o selo de loja verificada?',
          a: 'Em Conta > Verificação, solicite a análise. Se aprovada, o selo ✓ aparece na sua loja pública.' },
      ],
    } });
  }


  // ---------- Fornecedores (exclusivo do plano Loja ativo) ----------
  // A lista vive só no servidor (src/suppliers.js). Grátis, Pro e Loja
  // vencido recebem 403 com convite de upgrade — sem nenhum fornecedor.
  if (p === '/api/suppliers' && method === 'GET') {
    const sub = await getSubscription(user.store_id);
    if (sub.effective_plan_code !== 'loja') {
      return sendJson(res, 403, { ok: false, upgrade: true, requiredPlan: 'loja',
        currentPlan: sub.effective_plan_code,
        error: 'A lista de fornecedores é exclusiva do plano Loja (R$ 59,90/mês). '
          + 'Faça upgrade para desbloquear os fornecedores de gift cards do Brasil, EUA, Europa e Ásia.' });
    }
    return sendJson(res, 200, { ok: true, suppliers: suppliersPayload() });
  }

  // ---------- Mensagens do vendedor (chat com compradores) ----------
  if (p === '/api/messages' && method === 'GET') {
    const rows = await db.all(`SELECT c.*, pr.name AS order_product_name,
        (SELECT body FROM chat_messages m WHERE m.conversation_id=c.id ORDER BY m.id DESC LIMIT 1) AS last_body,
        (SELECT sender FROM chat_messages m WHERE m.conversation_id=c.id ORDER BY m.id DESC LIMIT 1) AS last_sender,
        (SELECT COUNT(*) FROM chat_messages m WHERE m.conversation_id=c.id
          AND m.sender='buyer' AND m.id > c.seller_last_read_message_id) AS unread
      FROM chat_conversations c
      LEFT JOIN orders o ON o.id=c.order_id
      LEFT JOIN products pr ON pr.id=o.product_id
      WHERE c.store_id=?
      ORDER BY COALESCE(c.last_message_at, c.created_at) DESC, c.id DESC LIMIT 100`, user.store_id);
    const conversations = rows.map((c) => ({
      id: c.id, buyerName: c.buyer_name, status: c.status, orderId: c.order_id || null,
      orderProductName: c.order_product_name || null,
      lastMessage: c.last_body || '', lastSender: c.last_sender || null,
      lastMessageAt: c.last_message_at, createdAt: c.created_at,
      unread: Number(c.unread) || 0,
    }));
    return sendJson(res, 200, { ok: true, conversations,
      unreadTotal: conversations.reduce((acc, c) => acc + c.unread, 0) });
  }
  const sellerChatMatch = p.match(/^\/api\/messages\/(\d+)$/);
  if (sellerChatMatch && method === 'GET') {
    const conversation = await db.get(
      'SELECT * FROM chat_conversations WHERE id=? AND store_id=?',
      Number(sellerChatMatch[1]), user.store_id);
    if (!conversation) return fail(res, 404, 'Conversa não encontrada na sua loja.');
    const view = await publicConversation(conversation, 'seller');
    await markChatRead(conversation, 'seller');
    return sendJson(res, 200, { ok: true, conversation: view });
  }
  const sellerChatSendMatch = p.match(/^\/api\/messages\/(\d+)\/messages$/);
  if (sellerChatSendMatch && method === 'POST') {
    const conversation = await db.get(
      'SELECT * FROM chat_conversations WHERE id=? AND store_id=?',
      Number(sellerChatSendMatch[1]), user.store_id);
    if (!conversation) return fail(res, 404, 'Conversa não encontrada na sua loja.');
    if (conversation.status === 'blocked') {
      return fail(res, 403, 'Conversa bloqueada. Desbloqueie para responder.');
    }
    const b = await readBody(req);
    const validated = validateChatBody(b.message);
    if (validated.error) return fail(res, 400, validated.error);
    if (await dbRateLimited(`chat-seller:${user.store_id}`, 120, 10)) {
      return fail(res, 429, 'Muitas mensagens em pouco tempo. Aguarde alguns minutos.');
    }
    await appendChatMessage(conversation, 'seller', validated.body);
    const fresh = await db.get('SELECT * FROM chat_conversations WHERE id=?', conversation.id);
    return sendJson(res, 201, { ok: true, conversation: await publicConversation(fresh, 'seller') });
  }
  const sellerChatBlockMatch = p.match(/^\/api\/messages\/(\d+)\/(block|unblock)$/);
  if (sellerChatBlockMatch && method === 'POST') {
    const conversation = await db.get(
      'SELECT * FROM chat_conversations WHERE id=? AND store_id=?',
      Number(sellerChatBlockMatch[1]), user.store_id);
    if (!conversation) return fail(res, 404, 'Conversa não encontrada na sua loja.');
    const block = sellerChatBlockMatch[2] === 'block';
    await db.run('UPDATE chat_conversations SET status=?, updated_at=? WHERE id=? AND store_id=?',
      block ? 'blocked' : 'open', nowIso(), conversation.id, user.store_id);
    await audit(user.store_id, user.id, block ? 'chat_blocked' : 'chat_unblocked',
      { conversationId: conversation.id });
    return sendJson(res, 200, { ok: true,
      message: block ? 'Conversa bloqueada. O comprador não consegue mais enviar mensagens.'
        : 'Conversa desbloqueada.' });
  }
  // Denúncias de chat para o admin da plataforma.
  if (p === '/api/admin/chat-reports' && method === 'GET') {
    if (!pix.isAdmin(user.email)) return fail(res, 403, 'Apenas administradores podem ver as denúncias.');
    const rows = await db.all(`SELECT r.id, r.reason, r.status, r.created_at, r.resolved_at,
        r.resolved_by_email, r.conversation_id, s.name AS store_name, s.slug AS store_slug,
        s.code AS store_code, c.buyer_name, c.status AS conversation_status,
        (SELECT COUNT(*) FROM chat_messages m WHERE m.conversation_id=c.id) AS message_count
      FROM chat_reports r
      JOIN stores s ON s.id=r.store_id
      JOIN chat_conversations c ON c.id=r.conversation_id
      ORDER BY CASE WHEN r.status='pending' THEN 0 ELSE 1 END, r.id DESC LIMIT 100`);
    return sendJson(res, 200, { ok: true, reports: rows.map((r) => ({
      id: r.id, reason: r.reason, status: r.status, createdAt: r.created_at,
      resolvedAt: r.resolved_at, resolvedBy: r.resolved_by_email,
      conversationId: r.conversation_id, storeName: r.store_name, storeSlug: r.store_slug,
      storeCode: r.store_code, buyerName: r.buyer_name,
      conversationStatus: r.conversation_status,
      messageCount: Number(r.message_count) || 0 })) });
  }
  const chatReportResolve = p.match(/^\/api\/admin\/chat-reports\/(\d+)\/resolve$/);
  if (chatReportResolve && method === 'POST') {
    if (!pix.isAdmin(user.email)) return fail(res, 403, 'Apenas administradores podem resolver denúncias.');
    const upd = await db.run(`UPDATE chat_reports
      SET status='resolved', resolved_at=?, resolved_by_email=?
      WHERE id=? AND status='pending'`,
      nowIso(), user.email, Number(chatReportResolve[1]));
    if (Number(upd.changes) === 0) return fail(res, 409, 'Denúncia não encontrada ou já resolvida.');
    await audit(null, user.id, 'chat_report_resolved', { reportId: Number(chatReportResolve[1]) });
    return sendJson(res, 200, { ok: true, message: 'Denúncia marcada como resolvida.' });
  }

  // Produtos — SEMPRE filtrados por store_id do usuário logado (isolamento).
  if (p === '/api/products' && method === 'GET') {
    const products = await db.all(`SELECT pr.*, (SELECT COUNT(*) FROM stock_codes sc WHERE sc.product_id=pr.id AND sc.status='available') AS stock_available
      FROM products pr WHERE pr.store_id=? ORDER BY pr.active DESC, pr.id DESC`, user.store_id);
    return sendJson(res, 200, { ok: true, products: products.map(sellerProduct) });
  }
  if (p === '/api/products' && method === 'POST') {
    const b = await readBody(req);
    const { fields, error } = validateProductFields(b);
    if (error) return fail(res, 400, error);
    const codes = parseCodes(b.codes);
    if (fields.promoPriceCents !== null && fields.promoPriceCents >= fields.priceCents) {
      return fail(res, 400, 'O preço promocional precisa ser menor que o preço normal.');
    }
    const sub = await getSubscription(user.store_id);
    const count = (await db.get('SELECT COUNT(*) AS c FROM products WHERE store_id=? AND active=TRUE', user.store_id)).c;
    if (sub.max_products !== null && count >= sub.max_products) {
      return fail(res, 403, `Limite do plano ${sub.plan_name}: até ${sub.max_products} produtos. Faça upgrade para cadastrar mais.`);
    }
    if (fields.featured) {
      const featuredError = await featuredLimitError(user.store_id, sub);
      if (featuredError) return fail(res, 403, featuredError);
    }
    const productId = await db.transaction(async (tx) => {
      const info = await tx.run(
        `INSERT INTO products(store_id,name,description,category,image_data,image_url,price_cents,
          featured,promo_price_cents,promo_ends_at) VALUES (?,?,?,?,?,?,?,?,?,?) RETURNING id`,
        user.store_id, fields.name, fields.description, fields.category, fields.imageData,
        fields.imageUrl, fields.priceCents, fields.featured ? true : false,
        fields.promoPriceCents, fields.promoEndsAt);
      const id = Number(info.lastInsertRowid);
      for (const code of codes) {
        await tx.run('INSERT INTO stock_codes(store_id,product_id,code) VALUES (?,?,?)', user.store_id, id, code);
      }
      return id;
    });
    return sendJson(res, 201, { ok: true, product: sellerProduct(await productWithStock(user.store_id, productId)) });
  }
  const productMatch = p.match(/^\/api\/products\/(\d+)$/);
  if (productMatch && method === 'GET') {
    const product = await productWithStock(user.store_id, Number(productMatch[1]));
    if (!product) return fail(res, 404, 'Produto não encontrado na sua loja.');
    return sendJson(res, 200, { ok: true, product: sellerProduct(product) });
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
    // Promo precisa continuar menor que o preço final (editado ou atual).
    const finalPrice = Object.prototype.hasOwnProperty.call(fields, 'priceCents')
      ? fields.priceCents : Number(existing.price_cents);
    const finalPromo = Object.prototype.hasOwnProperty.call(fields, 'promoPriceCents')
      ? fields.promoPriceCents : existing.promo_price_cents;
    if (finalPromo !== null && finalPromo !== undefined && Number(finalPromo) >= finalPrice) {
      return fail(res, 400, 'O preço promocional precisa ser menor que o preço normal. Ajuste ou remova a oferta.');
    }
    if (fields.featured === true && !isTruthyDb(existing.featured)) {
      const sub = await getSubscription(user.store_id);
      const featuredError = await featuredLimitError(user.store_id, sub, productId);
      if (featuredError) return fail(res, 403, featuredError);
    }
    const columns = { name: 'name', description: 'description', category: 'category',
      imageData: 'image_data', imageUrl: 'image_url', priceCents: 'price_cents', active: 'active',
      featured: 'featured', promoPriceCents: 'promo_price_cents', promoEndsAt: 'promo_ends_at' };
    const sets = []; const params = [];
    for (const [key, column] of Object.entries(columns)) {
      if (Object.prototype.hasOwnProperty.call(fields, key)) {
        sets.push(`${column}=?`);
        params.push(key === 'active' || key === 'featured' ? (fields[key] ? true : false) : fields[key]);
      }
    }
    if (sets.length) {
      await db.run(`UPDATE products SET ${sets.join(', ')} WHERE id=? AND store_id=?`,
        ...params, productId, user.store_id);
    }
    return sendJson(res, 200, { ok: true, product: sellerProduct(await productWithStock(user.store_id, productId)) });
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
    return sendJson(res, 200, { ok: true, customers: await db.all('SELECT id, name, email, whatsapp, created_at FROM customers WHERE store_id=? ORDER BY id DESC', user.store_id) });
  }
  if (p === '/api/customers' && method === 'POST') {
    const b = await readBody(req);
    const name = String(b.name || '').trim().slice(0, 120);
    const email = String(b.email || '').trim().toLowerCase().slice(0, 254);
    if (name.length < 2 || !EMAIL_RE.test(email)) return fail(res, 400, 'Nome ou e-mail do cliente inválido.');
    const info = await db.run('INSERT INTO customers(store_id,name,email) VALUES (?,?,?) ON CONFLICT(store_id,email) DO NOTHING RETURNING id',
      user.store_id, name, email);
    const customer = await db.get('SELECT id, name, email, whatsapp, created_at FROM customers WHERE store_id=? AND email=?', user.store_id, email);
    return sendJson(res, Number(info.changes) ? 201 : 200, { ok: true, customer });
  }
  if (p === '/api/orders' && method === 'GET') {
    await releaseDueProtectedOrders({ storeId: user.store_id });
    const rows = await db.all(`SELECT o.id, o.store_id, o.product_id, o.customer_id, o.status,
        o.total_cents, o.delivered_code, o.txid, o.paid_at, o.delivered_at, o.canceled_at, o.created_at,
        o.payment_mode, o.protected_status, o.platform_fee_percent, o.platform_fee_cents,
        o.seller_net_cents, o.release_at, o.released_at, o.payout_at, o.buyer_confirmed_at,
        o.dispute_opened_at,
        pr.name AS product_name, c.name AS customer_name, c.email AS customer_email, c.whatsapp AS customer_whatsapp
      FROM orders o
      JOIN products pr ON pr.id=o.product_id
      LEFT JOIN customers c ON c.id=o.customer_id
      WHERE o.store_id=? ORDER BY o.id DESC LIMIT 100`, user.store_id);
    return sendJson(res, 200, { ok: true, orders: rows.map((o) => ({
      ...o,
      protected_status_label: o.protected_status
        ? (PROTECTED_STATUS_LABELS[o.protected_status] || o.protected_status) : null,
    })) });
  }
  // Confirmar pagamento Pix e entregar: consome 1 código em transação.
  const orderActionMatch = p.match(/^\/api\/orders\/(\d+)\/(confirm|cancel)$/);
  if (orderActionMatch && method === 'POST') {
    const orderId = Number(orderActionMatch[1]);
    const action = orderActionMatch[2];
    const existing = await db.get('SELECT * FROM orders WHERE id=? AND store_id=?', orderId, user.store_id);
    if (!existing) return fail(res, 404, 'Pedido não encontrado na sua loja.');
    if (isProtectedOrder(existing)) {
      return fail(res, 409, 'Pedido de compra protegida: quem confirma o pagamento e libera o repasse é a plataforma, não a loja.');
    }
    if (existing.status === 'delivered') return fail(res, 409, 'Este pedido já foi entregue.');
    if (existing.status === 'canceled') return fail(res, 409, 'Este pedido já foi cancelado.');
    if (action === 'cancel') {
      const upd = await db.run(`UPDATE orders SET status='canceled', canceled_at=?, updated_at=?
        WHERE id=? AND store_id=? AND status IN ('pending','paid')`, nowIso(), nowIso(), orderId, user.store_id);
      if (Number(upd.changes) === 0) return fail(res, 409, 'Este pedido não pode mais ser cancelado.');
      const customer = existing.customer_id
        ? await db.get('SELECT * FROM customers WHERE id=?', existing.customer_id) : null;
      const product = await db.get('SELECT * FROM products WHERE id=?', existing.product_id);
      const store = await db.get('SELECT * FROM stores WHERE id=?', user.store_id);
      if (customer) {
        try { await queueEmail(db, { storeId: user.store_id, to: customer.email, template: 'order_canceled',
          data: { name: customer.name, storeName: store.name, productName: product.name } }); }
        catch (err) { log('error', 'order_canceled_email_failed', { error: String(err.message || err) }); }
      }
      await audit(user.store_id, user.id, 'order_canceled', { orderId });
      return sendJson(res, 200, { ok: true, message: 'Pedido cancelado. Nenhum código foi entregue.' });
    }
    // confirm
    let delivered;
    try {
      delivered = await db.transaction(async (tx) => {
        const order = await tx.get('SELECT * FROM orders WHERE id=? AND store_id=?', orderId, user.store_id);
        if (!order || order.status === 'delivered' || order.status === 'canceled') {
          const err = new Error('pedido-nao-pendente'); err.code = 'ORDER_NOT_PENDING'; throw err;
        }
        const lock = db.kind === 'postgres' ? ' FOR UPDATE' : '';
        const code = await tx.get(
          `SELECT * FROM stock_codes WHERE product_id=? AND store_id=? AND status='available' ORDER BY id LIMIT 1${lock}`,
          order.product_id, user.store_id);
        if (!code) {
          const err = new Error('sem-estoque'); err.code = 'OUT_OF_STOCK'; throw err;
        }
        const upd = await tx.run(`UPDATE orders SET status='delivered', delivered_code=?,
            paid_at=?, delivered_at=?, updated_at=?
          WHERE id=? AND store_id=? AND status IN ('pending','paid')`,
          code.code, nowIso(), nowIso(), nowIso(), orderId, user.store_id);
        if (Number(upd.changes) === 0) {
          const err = new Error('pedido-nao-pendente'); err.code = 'ORDER_NOT_PENDING'; throw err;
        }
        await tx.run("UPDATE stock_codes SET status='delivered', delivered_order_id=? WHERE id=? AND status='available'",
          orderId, code.id);
        return { order, code: code.code };
      });
    } catch (err) {
      if (err.code === 'OUT_OF_STOCK') {
        return fail(res, 409, 'Estoque zerado: adicione códigos a este produto antes de confirmar. Nada foi entregue.');
      }
      if (err.code === 'ORDER_NOT_PENDING') return fail(res, 409, 'Este pedido não está mais pendente.');
      throw err;
    }
    const customer = delivered.order.customer_id
      ? await db.get('SELECT * FROM customers WHERE id=?', delivered.order.customer_id) : null;
    const product = await db.get('SELECT * FROM products WHERE id=?', delivered.order.product_id);
    const store = await db.get('SELECT * FROM stores WHERE id=?', user.store_id);
    if (customer) {
      try { await queueEmail(db, { storeId: user.store_id, to: customer.email, template: 'order_delivered',
        data: { name: customer.name, storeName: store.name, productName: product.name,
          code: delivered.code, trackingUrl: `${APP_URL}/loja/${store.slug}` } }); }
      catch (err) { log('error', 'order_delivered_email_failed', { error: String(err.message || err) }); }
    }
    await audit(user.store_id, user.id, 'order_confirmed_delivered', { orderId, txid: delivered.order.txid });
    const order = await db.get(`SELECT o.id, o.status, o.total_cents, o.delivered_code, o.txid,
        o.delivered_at, o.created_at, pr.name AS product_name
      FROM orders o JOIN products pr ON pr.id=o.product_id WHERE o.id=? AND o.store_id=?`,
      orderId, user.store_id);
    return sendJson(res, 200, { ok: true,
      message: 'Pagamento confirmado e código entregue ao comprador! ⚡', order });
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
        const email = String(b.customerEmail).trim().toLowerCase().slice(0, 254);
        await tx.run('INSERT INTO customers(store_id,name,email) VALUES (?,?,?) ON CONFLICT(store_id,email) DO NOTHING',
          user.store_id, String(b.customerName || email).slice(0, 120), email);
        customerId = (await tx.get('SELECT id FROM customers WHERE store_id=? AND email=?', user.store_id, email)).id;
      }
      const lock = db.kind === 'postgres' ? ' FOR UPDATE' : '';
      const code = await tx.get(
        `SELECT * FROM stock_codes WHERE product_id=? AND store_id=? AND status='available' ORDER BY id LIMIT 1${lock}`,
        product.id, user.store_id);
      const info = await tx.run(
        `INSERT INTO orders(store_id,product_id,customer_id,status,total_cents,delivered_code,
          paid_at,delivered_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?) RETURNING id`,
        user.store_id, product.id, customerId, code ? 'delivered' : 'paid',
        promoState(product).effectivePriceCents, code ? code.code : null,
        nowIso(), code ? nowIso() : null, nowIso());
      const orderId = Number(info.lastInsertRowid);
      if (code) await tx.run("UPDATE stock_codes SET status='delivered', delivered_order_id=? WHERE id=?", orderId, code.id);
      return tx.get(`SELECT id, product_id, customer_id, status, total_cents,
        delivered_code, created_at FROM orders WHERE id=? AND store_id=?`, orderId, user.store_id);
    });
    return sendJson(res, 201, { ok: true, order });
  }

  // Assinatura / checkout
  if (p === '/api/subscription' && method === 'GET') {
    const sub = await getSubscription(user.store_id);
    const payments = await db.all(`SELECT id, plan_code, amount_cents, status,
      invoice_url, due_date, paid_at, created_at FROM payments
      WHERE store_id=? ORDER BY id DESC LIMIT 20`, user.store_id);
    return sendJson(res, 200, { ok: true,
      subscription: publicSubscription(sub),
      store: { id: user.store_id, name: user.store_name, slug: user.store_slug, code: user.store_code },
      payments, paymentMode: paymentMode(), isAdmin: pix.isAdmin(user.email) });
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
        const before = await tx.get('SELECT plan_code FROM subscriptions WHERE store_id=?', request.store_id);
        await tx.run(`UPDATE subscriptions SET plan_code=?, pending_plan_code=NULL, status='active',
          provider='pix-manual', grace_until=NULL, current_period_end=?, updated_at=?
          WHERE store_id=?`, request.plan, daysFromNowIso(30), nowIso(), request.store_id);
        await recordActivation(tx, { storeId: request.store_id, planCode: request.plan,
          previousPlanCode: before ? before.plan_code : null, days: 30, origin: 'pix_manual',
          activatedByUserId: user.id, activatedByEmail: user.email,
          newPeriodEnd: daysFromNowIso(30) });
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

  // Verificação de lojas: admin aprova/recusa a solicitação do vendedor.
  if (p === '/api/admin/verifications' && method === 'GET') {
    if (!pix.isAdmin(user.email)) return fail(res, 403, 'Apenas administradores podem ver as verificações.');
    const rows = await db.all(`SELECT v.id, v.status, v.requested_at, v.decided_at,
        v.decided_by_email, s.name AS store_name, s.slug, s.code AS store_code,
        s.verification_status, u.email AS owner_email,
        (SELECT COUNT(*) FROM products pr WHERE pr.store_id=s.id) AS product_count
      FROM store_verifications v
      JOIN stores s ON s.id=v.store_id
      JOIN users u ON u.id=s.owner_user_id
      ORDER BY CASE WHEN v.status='pending' THEN 0 ELSE 1 END, v.id DESC LIMIT 100`);
    return sendJson(res, 200, { ok: true, verifications: rows.map((r) => ({
      id: r.id, status: r.status, requestedAt: r.requested_at,
      decidedAt: r.decided_at, decidedBy: r.decided_by_email,
      storeName: r.store_name, storeSlug: r.slug, storeCode: r.store_code,
      verificationStatus: r.verification_status, ownerEmail: r.owner_email,
      productCount: Number(r.product_count) || 0 })) });
  }
  const verificationDecide = p.match(/^\/api\/admin\/verifications\/(\d+)\/(approve|reject)$/);
  if (verificationDecide && method === 'POST') {
    if (!pix.isAdmin(user.email)) return fail(res, 403, 'Apenas administradores podem decidir verificações.');
    const requestId = Number(verificationDecide[1]);
    const approve = verificationDecide[2] === 'approve';
    const request = await db.get('SELECT * FROM store_verifications WHERE id=?', requestId);
    if (!request) return fail(res, 404, 'Solicitação de verificação não encontrada.');
    if (request.status !== 'pending') return fail(res, 409, 'Esta solicitação já foi decidida.');
    await db.transaction(async (tx) => {
      const upd = await tx.run(
        "UPDATE store_verifications SET status=?, decided_at=?, decided_by_email=? WHERE id=? AND status='pending'",
        approve ? 'approved' : 'rejected', nowIso(), user.email, requestId);
      if (Number(upd.changes) === 0) throw new Error('solicitação já decidida');
      await tx.run('UPDATE stores SET verification_status=? WHERE id=?',
        approve ? 'verified' : 'rejected', request.store_id);
    });
    await audit(request.store_id, user.id,
      approve ? 'store_verification_approved' : 'store_verification_rejected',
      { requestId, decidedBy: user.email });
    return sendJson(res, 200, { ok: true,
      message: approve ? 'Loja verificada! O selo ✓ já aparece na loja pública.'
        : 'Solicitação recusada. O vendedor pode solicitar de novo depois.' });
  }

  // Administração de lojas: listar/buscar, ativar plano pelo código e
  // voltar para o Grátis. Só ADMIN_EMAILS; código sozinho não autoriza nada.
  if (p === '/api/admin/stores' && method === 'GET') {
    if (!pix.isAdmin(user.email)) return fail(res, 403, 'Apenas administradores podem ver as lojas.');
    if (await dbRateLimited(`admin-stores:${user.id}`, 120, 10)) {
      return fail(res, 429, 'Muitas consultas. Aguarde alguns minutos.');
    }
    const q = String(url.searchParams.get('q') || '').trim().slice(0, 120);
    const allRows = await db.all(`${ADMIN_STORE_SELECT} ORDER BY s.id DESC LIMIT 500`);
    const summary = { total: allRows.length, free: 0, payingActive: 0, expiringIn7Days: 0, expired: 0 };
    for (const row of allRows) {
      const state = subscriptionState(row.plan_code ? row : null);
      if (state.displayStatus === 'gratis') summary.free++;
      else if (state.displayStatus === 'ativo') {
        summary.payingActive++;
        if (state.daysRemaining !== null && state.daysRemaining <= 7) summary.expiringIn7Days++;
      } else summary.expired++;
    }
    let rows = allRows;
    if (q) {
      const code = normalizeStoreCode(q);
      const pattern = likePattern(q.toLowerCase());
      rows = await db.all(`${ADMIN_STORE_SELECT}
        WHERE LOWER(s.name) LIKE ? ESCAPE '\\' OR LOWER(s.slug) LIKE ? ESCAPE '\\'
          OR LOWER(u.email) LIKE ? ESCAPE '\\' OR LOWER(u.name) LIKE ? ESCAPE '\\'
          OR s.code = ? OR LOWER(s.code) LIKE ? ESCAPE '\\'
        ORDER BY s.id DESC LIMIT 200`,
        pattern, pattern, pattern, pattern, code || '__sem-codigo__', pattern);
    }
    const { lastPaymentByStore, activationsByStore } =
      await adminStoreExtras(rows.map((r) => r.id));
    return sendJson(res, 200, { ok: true, summary,
      stores: rows.map((row) => formatAdminStore(row, {
        lastPayment: lastPaymentByStore.get(row.id) || null,
        activations: activationsByStore.get(row.id) || [],
      })) });
  }
  if ((p === '/api/admin/stores/activate' || p === '/api/admin/stores/deactivate') && method === 'POST') {
    if (!pix.isAdmin(user.email)) return fail(res, 403, 'Apenas administradores podem ativar planos.');
    if (await dbRateLimited(`admin-activate:${user.id}`, 60, 10)) {
      return fail(res, 429, 'Muitas ativações em pouco tempo. Aguarde alguns minutos.');
    }
    const b = await readBody(req);
    const activate = p.endsWith('/activate');
    // Localiza por código (o fluxo do Pedro) ou pelo id vindo da lista.
    const code = b.code !== undefined && String(b.code).trim() !== ''
      ? normalizeStoreCode(b.code) : null;
    if (b.code !== undefined && String(b.code).trim() !== '' && !code) {
      return fail(res, 400, 'Código da loja inválido. Confira o formato LL-XXXXXX.');
    }
    const storeIdInput = Number(b.storeId);
    if (!code && (!Number.isInteger(storeIdInput) || storeIdInput <= 0)) {
      return fail(res, 400, 'Informe o código da loja (ex.: LL-7K9QX2).');
    }
    let plan = null; let days = 0; let origin = 'desativacao';
    if (activate) {
      plan = await db.get('SELECT * FROM plans WHERE code=?', String(b.plan || ''));
      if (!plan || plan.code === 'gratis') {
        return fail(res, 400, 'Escolha o plano Pro ou Loja para ativar.');
      }
      days = Number(b.days);
      if (!Number.isInteger(days) || days < 1 || days > 3650) {
        return fail(res, 400, 'Dias ativos inválidos: informe um número inteiro de 1 a 3650.');
      }
      origin = String(b.origin || 'manual');
      if (!['manual', 'cortesia', 'pagamento_externo'].includes(origin)) {
        return fail(res, 400, 'Origem inválida: use manual, cortesia ou pagamento confirmado fora do app.');
      }
    }
    let outcome;
    try {
      outcome = await db.transaction(async (tx) => {
        const store = code
          ? await tx.get('SELECT * FROM stores WHERE code=?', code)
          : await tx.get('SELECT * FROM stores WHERE id=?', storeIdInput);
        if (!store) { const err = new Error('loja-nao-encontrada'); err.code = 'STORE_NOT_FOUND'; throw err; }
        if (code && Number.isInteger(storeIdInput) && storeIdInput > 0 && store.id !== storeIdInput) {
          const err = new Error('codigo-nao-confere'); err.code = 'CODE_MISMATCH'; throw err;
        }
        if (db.kind === 'postgres') {
          await tx.get('SELECT id FROM subscriptions WHERE store_id=? FOR UPDATE', store.id);
        }
        let sub = await getSubscription(store.id, tx);
        if (!sub) {
          await tx.run("INSERT INTO subscriptions(store_id,plan_code,status) VALUES (?,'gratis','active')",
            store.id);
          sub = await getSubscription(store.id, tx);
        }
        const previousPlan = sub.stored_plan_code;
        if (!activate) {
          if (previousPlan === 'gratis') {
            const err = new Error('ja-gratis'); err.code = 'ALREADY_FREE'; throw err;
          }
          await tx.run(`UPDATE subscriptions SET plan_code='gratis', pending_plan_code=NULL,
            status='active', provider='manual-admin', grace_until=NULL,
            current_period_end=NULL, canceled_at=?, updated_at=? WHERE store_id=?`,
            nowIso(), nowIso(), store.id);
          await recordActivation(tx, { storeId: store.id, planCode: 'gratis',
            previousPlanCode: previousPlan, days: 0, origin: 'desativacao',
            activatedByUserId: user.id, activatedByEmail: user.email, newPeriodEnd: null });
          await audit(store.id, user.id, 'admin_plan_deactivated',
            { code: store.code, previousPlan }, tx);
          return { store, previousPlan, newPeriodEnd: null };
        }
        // Mesmo plano ainda ativo: soma os dias ao vencimento atual.
        // Troca de plano ou plano vencido/grátis: conta a partir de hoje.
        const now = new Date();
        const currentEnd = sub.current_period_end ? new Date(sub.current_period_end) : null;
        const samePlanActive = previousPlan === plan.code && sub.display_status === 'ativo'
          && currentEnd && currentEnd.getTime() > now.getTime();
        const base = samePlanActive ? currentEnd : now;
        const newPeriodEnd = new Date(base.getTime() + days * 86400000).toISOString();
        await tx.run(`UPDATE subscriptions SET plan_code=?, pending_plan_code=NULL,
          status='active', provider='manual-admin', grace_until=NULL, canceled_at=NULL,
          current_period_end=?, updated_at=? WHERE store_id=?`,
          plan.code, newPeriodEnd, nowIso(), store.id);
        await recordActivation(tx, { storeId: store.id, planCode: plan.code,
          previousPlanCode: previousPlan, days, origin,
          activatedByUserId: user.id, activatedByEmail: user.email, newPeriodEnd });
        await audit(store.id, user.id, 'admin_plan_activated',
          { code: store.code, plan: plan.code, days, origin, previousPlan, newPeriodEnd }, tx);
        return { store, previousPlan, newPeriodEnd, renewed: samePlanActive };
      });
    } catch (err) {
      if (err.code === 'STORE_NOT_FOUND') return fail(res, 404, 'Loja não encontrada. Confira o código.');
      if (err.code === 'CODE_MISMATCH') return fail(res, 400, 'O código não confere com a loja selecionada.');
      if (err.code === 'ALREADY_FREE') return fail(res, 409, 'Esta loja já está no plano Grátis.');
      throw err;
    }
    const updated = await fetchAdminStore(outcome.store.id);
    // Avisa o dono da loja (outbox; falha de e-mail não desfaz a ativação).
    try {
      const owner = await db.get('SELECT u.name, u.email FROM stores s JOIN users u ON u.id=s.owner_user_id WHERE s.id=?',
        outcome.store.id);
      if (owner && activate) {
        await queueEmail(db, { storeId: outcome.store.id, to: owner.email, template: 'plan_activated',
          data: { storeName: outcome.store.name, planName: plan.name, days,
            periodEnd: new Date(outcome.newPeriodEnd).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' }) } });
      } else if (owner) {
        await queueEmail(db, { storeId: outcome.store.id, to: owner.email, template: 'plan_deactivated',
          data: { storeName: outcome.store.name, storeCode: outcome.store.code } });
      }
    } catch (err) { log('error', 'admin_activation_email_failed', { error: String(err.message || err) }); }
    return sendJson(res, 200, { ok: true,
      message: activate
        ? `Plano ${plan.name} ${outcome.renewed ? 'renovado' : 'ativado'} para ${outcome.store.name} (${outcome.store.code}) por ${days} dia(s), até ${new Date(outcome.newPeriodEnd).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' })}.`
        : `${outcome.store.name} (${outcome.store.code}) voltou para o plano Grátis.`,
      store: updated });
  }


  // ---------- Admin: compra protegida (filas de confirmação/repasse/disputa) ----------
  // Só ADMIN_EMAILS confirma pagamento, marca repasse/reembolso e decide
  // disputa. Valores sempre do servidor (congelados na criação do pedido).
  const formatProtectedAdminOrder = (o) => ({
    id: o.id, storeId: o.store_id, storeName: o.store_name, storeSlug: o.store_slug,
    storeCode: o.store_code, productName: o.product_name,
    buyerName: o.customer_name, buyerEmail: o.customer_email,
    buyerWhatsapp: o.customer_whatsapp,
    status: o.status, protectedStatus: o.protected_status,
    protectedStatusLabel: PROTECTED_STATUS_LABELS[o.protected_status] || o.protected_status,
    totalCents: o.total_cents, feePercent: o.platform_fee_percent,
    feeCents: o.platform_fee_cents, sellerNetCents: o.seller_net_cents,
    txid: o.txid, createdAt: o.created_at, deliveredAt: o.delivered_at,
    releaseAt: o.release_at, releasedAt: o.released_at, payoutAt: o.payout_at,
    buyerConfirmedAt: o.buyer_confirmed_at,
    payoutPixKey: o.payout_pix_key, payoutPixReceiverName: o.payout_pix_receiver_name,
    payoutPixReceiverCity: o.payout_pix_receiver_city,
    disputeReason: o.dispute_reason, disputeRefundPixKey: o.dispute_refund_pix_key,
    disputeOpenedAt: o.dispute_opened_at, disputeDecision: o.dispute_decision,
  });
  const PROTECTED_ADMIN_SELECT = `SELECT o.*, s.name AS store_name, s.slug AS store_slug,
      s.code AS store_code, pr.name AS product_name,
      c.name AS customer_name, c.email AS customer_email, c.whatsapp AS customer_whatsapp
    FROM orders o
    JOIN stores s ON s.id=o.store_id
    JOIN products pr ON pr.id=o.product_id
    LEFT JOIN customers c ON c.id=o.customer_id
    WHERE o.payment_mode='protected'`;
  if (p === '/api/admin/protected-orders' && method === 'GET') {
    if (!pix.isAdmin(user.email)) return fail(res, 403, 'Apenas administradores podem ver a compra protegida.');
    if (await dbRateLimited(`admin-protected:${user.id}`, 120, 10)) {
      return fail(res, 429, 'Muitas consultas. Aguarde alguns minutos.');
    }
    await releaseDueProtectedOrders();
    const rows = await db.all(`${PROTECTED_ADMIN_SELECT} ORDER BY o.id DESC LIMIT 300`);
    const byStatus = (status) => rows.filter((o) => o.protected_status === status)
      .map(formatProtectedAdminOrder);
    const sum = (statuses, field) => rows
      .filter((o) => statuses.includes(o.protected_status))
      .reduce((acc, o) => acc + (Number(o[field]) || 0), 0);
    const held = ['awaiting_platform_confirmation', 'delivered_awaiting_confirmation', 'disputed'];
    return sendJson(res, 200, { ok: true,
      feePercent: platformFeePercent(),
      releaseHours: PROTECTED_RELEASE_HOURS,
      payoutBusinessDays: PROTECTED_PAYOUT_BUSINESS_DAYS,
      totals: {
        heldGrossCents: sum(held, 'total_cents'),
        heldNetCents: sum(held, 'seller_net_cents'),
        heldCount: rows.filter((o) => held.includes(o.protected_status)).length,
        toPayoutNetCents: sum(['release_ready'], 'seller_net_cents'),
        toPayoutCount: rows.filter((o) => o.protected_status === 'release_ready').length,
        feesToCollectCents: sum(['release_ready'], 'platform_fee_cents'),
        feesCollectedCents: sum(['paid_out'], 'platform_fee_cents'),
        paidOutNetCents: sum(['paid_out'], 'seller_net_cents'),
        refundedGrossCents: sum(['refunded'], 'total_cents'),
        disputedCount: rows.filter((o) => o.protected_status === 'disputed').length,
      },
      queues: {
        awaitingConfirmation: byStatus('awaiting_platform_confirmation'),
        awaitingBuyer: byStatus('delivered_awaiting_confirmation'),
        disputes: byStatus('disputed'),
        releaseReady: byStatus('release_ready'),
        recentCompleted: rows
          .filter((o) => ['paid_out', 'refunded', 'canceled'].includes(o.protected_status))
          .slice(0, 30).map(formatProtectedAdminOrder),
      } });
  }
  const protectedAdminMatch = p.match(
    /^\/api\/admin\/protected-orders\/(\d+)\/(confirm-payment|reject-payment|mark-payout|refund|resolve-dispute)$/);
  if (protectedAdminMatch && method === 'POST') {
    if (!pix.isAdmin(user.email)) return fail(res, 403, 'Apenas administradores podem operar a compra protegida.');
    if (await dbRateLimited(`admin-protected-action:${user.id}`, 120, 10)) {
      return fail(res, 429, 'Muitas ações em pouco tempo. Aguarde alguns minutos.');
    }
    const orderId = Number(protectedAdminMatch[1]);
    const action = protectedAdminMatch[2];
    await releaseDueProtectedOrders({ orderId });
    const existing = await db.get(
      "SELECT * FROM orders WHERE id=? AND payment_mode='protected'", orderId);
    if (!existing) return fail(res, 404, 'Pedido protegido não encontrado.');
    const now = nowIso();
    const freshOrder = async () => {
      const row = await db.get(`${PROTECTED_ADMIN_SELECT} AND o.id=?`, orderId);
      return row ? formatProtectedAdminOrder(row) : null;
    };
    const notify = async (template, data) => {
      try {
        const customer = existing.customer_id
          ? await db.get('SELECT * FROM customers WHERE id=?', existing.customer_id) : null;
        const store = await db.get('SELECT * FROM stores WHERE id=?', existing.store_id);
        const product = await db.get('SELECT * FROM products WHERE id=?', existing.product_id);
        const owner = await db.get(
          'SELECT u.email FROM stores s JOIN users u ON u.id=s.owner_user_id WHERE s.id=?',
          existing.store_id);
        const base = { storeName: store.name, productName: product.name,
          amount: brl(existing.total_cents), net: brl(existing.seller_net_cents || 0),
          fee: brl(existing.platform_fee_cents || 0), ...data };
        if (customer) await queueEmail(db, { storeId: existing.store_id, to: customer.email,
          template: `${template}_buyer`, data: { name: customer.name, ...base } });
        if (owner) await queueEmail(db, { storeId: existing.store_id, to: owner.email,
          template: `${template}_seller`, data: base });
      } catch (err) { log('error', 'protected_email_failed', { error: String(err.message || err) }); }
    };

    if (action === 'confirm-payment') {
      if (['delivered_awaiting_confirmation', 'disputed', 'release_ready', 'paid_out']
        .includes(existing.protected_status)) {
        return sendJson(res, 200, { ok: true, duplicate: true,
          message: 'Pagamento já confirmado antes. Nenhum código novo foi entregue.',
          order: await freshOrder() });
      }
      if (existing.protected_status !== 'awaiting_platform_confirmation') {
        return fail(res, 409, 'Este pedido não está aguardando confirmação da plataforma.');
      }
      let deliveredCode;
      try {
        deliveredCode = await db.transaction(async (tx) => {
          const order = await tx.get(
            "SELECT * FROM orders WHERE id=? AND payment_mode='protected'", orderId);
          if (!order || order.protected_status !== 'awaiting_platform_confirmation') {
            const err = new Error('nao-aguardando'); err.code = 'NOT_AWAITING'; throw err;
          }
          const lock = db.kind === 'postgres' ? ' FOR UPDATE' : '';
          const code = await tx.get(
            `SELECT * FROM stock_codes WHERE product_id=? AND store_id=? AND status='available' ORDER BY id LIMIT 1${lock}`,
            order.product_id, order.store_id);
          if (!code) { const err = new Error('sem-estoque'); err.code = 'OUT_OF_STOCK'; throw err; }
          const releaseAt = new Date(Date.now() + PROTECTED_RELEASE_HOURS * 3600000).toISOString();
          const upd = await tx.run(`UPDATE orders SET status='delivered', delivered_code=?,
              paid_at=?, delivered_at=?, platform_confirmed_at=?, platform_confirmed_by=?,
              protected_status='delivered_awaiting_confirmation', release_at=?, updated_at=?
            WHERE id=? AND payment_mode='protected'
              AND protected_status='awaiting_platform_confirmation'`,
            code.code, now, now, now, user.email, releaseAt, now, orderId);
          if (Number(upd.changes) === 0) {
            const err = new Error('nao-aguardando'); err.code = 'NOT_AWAITING'; throw err;
          }
          await tx.run("UPDATE stock_codes SET status='delivered', delivered_order_id=? WHERE id=? AND status='available'",
            orderId, code.id);
          await audit(order.store_id, user.id, 'protected_payment_confirmed_delivered',
            { orderId, txid: order.txid, releaseAt }, tx);
          return code.code;
        });
      } catch (err) {
        if (err.code === 'OUT_OF_STOCK') {
          return fail(res, 409, 'Estoque zerado: o código não foi entregue e o pedido continua aguardando. Peça estoque à loja ou reembolse o comprador.');
        }
        if (err.code === 'NOT_AWAITING') return fail(res, 409, 'Este pedido não está mais aguardando confirmação.');
        throw err;
      }
      void deliveredCode;
      await notify('protected_delivered', {});
      return sendJson(res, 200, { ok: true, duplicate: false,
        message: `Pagamento confirmado e código entregue! Valor retido por até ${PROTECTED_RELEASE_HOURS}h ou até o comprador confirmar.`,
        order: await freshOrder() });
    }
    if (action === 'reject-payment') {
      if (existing.protected_status === 'canceled') {
        return sendJson(res, 200, { ok: true, duplicate: true,
          message: 'Pedido já estava cancelado.', order: await freshOrder() });
      }
      if (existing.protected_status !== 'awaiting_platform_confirmation') {
        return fail(res, 409, 'Só dá para recusar/cancelar antes da confirmação do pagamento.');
      }
      const upd = await db.run(`UPDATE orders SET status='canceled', canceled_at=?,
          protected_status='canceled', updated_at=?
        WHERE id=? AND payment_mode='protected'
          AND protected_status='awaiting_platform_confirmation'`, now, now, orderId);
      if (Number(upd.changes) === 0) return fail(res, 409, 'Este pedido mudou de estado. Atualize a página.');
      await audit(existing.store_id, user.id, 'protected_payment_rejected_canceled',
        { orderId, txid: existing.txid });
      await notify('protected_canceled', {});
      return sendJson(res, 200, { ok: true, duplicate: false,
        message: 'Pedido protegido cancelado. Nenhum código foi entregue.',
        order: await freshOrder() });
    }
    if (action === 'mark-payout') {
      if (existing.protected_status === 'paid_out') {
        return sendJson(res, 200, { ok: true, duplicate: true,
          message: 'Repasse já marcado antes. Nada foi duplicado.', order: await freshOrder() });
      }
      if (existing.protected_status !== 'release_ready') {
        return fail(res, 409, 'Este pedido ainda não está liberado para repasse.');
      }
      const upd = await db.run(`UPDATE orders SET protected_status='paid_out',
          payout_at=?, payout_by=?, updated_at=?
        WHERE id=? AND payment_mode='protected' AND protected_status='release_ready'`,
        now, user.email, now, orderId);
      if (Number(upd.changes) === 0) return fail(res, 409, 'Este pedido mudou de estado. Atualize a página.');
      await audit(existing.store_id, user.id, 'protected_payout_marked',
        { orderId, sellerNetCents: existing.seller_net_cents, feeCents: existing.platform_fee_cents });
      await notify('protected_paid_out', {});
      return sendJson(res, 200, { ok: true, duplicate: false,
        message: `Repasse de ${brl(existing.seller_net_cents || 0)} marcado como feito. Comissão retida: ${brl(existing.platform_fee_cents || 0)}.`,
        order: await freshOrder() });
    }
    if (action === 'refund' || action === 'resolve-dispute') {
      const b = await readBody(req);
      const decision = action === 'refund' ? 'refund' : String(b.decision || '');
      if (!['refund', 'release'].includes(decision)) {
        return fail(res, 400, 'Decisão inválida: use refund (reembolsar comprador) ou release (liberar repasse).');
      }
      if (action === 'resolve-dispute' && existing.protected_status !== 'disputed') {
        if (existing.dispute_decision === decision
          && ['release_ready', 'paid_out', 'refunded'].includes(existing.protected_status)) {
          return sendJson(res, 200, { ok: true, duplicate: true,
            message: 'Disputa já decidida antes. Nada foi duplicado.', order: await freshOrder() });
        }
        return fail(res, 409, 'Este pedido não está em disputa.');
      }
      if (action === 'refund' && existing.protected_status === 'refunded') {
        return sendJson(res, 200, { ok: true, duplicate: true,
          message: 'Reembolso já marcado antes. Nada foi duplicado.', order: await freshOrder() });
      }
      if (action === 'refund'
        && !['awaiting_platform_confirmation', 'delivered_awaiting_confirmation', 'disputed']
          .includes(existing.protected_status)) {
        return fail(res, 409, 'Este pedido não pode mais ser reembolsado por aqui (já liberado/repassado/cancelado).');
      }
      if (decision === 'release') {
        const upd = await db.run(`UPDATE orders SET protected_status='release_ready',
            released_at=?, dispute_decided_at=?, dispute_decided_by=?,
            dispute_decision='release', updated_at=?
          WHERE id=? AND payment_mode='protected' AND protected_status='disputed'`,
          now, now, user.email, now, orderId);
        if (Number(upd.changes) === 0) return fail(res, 409, 'Este pedido mudou de estado. Atualize a página.');
        await audit(existing.store_id, user.id, 'protected_dispute_resolved_release', { orderId });
        await notify('protected_dispute_release', {});
        return sendJson(res, 200, { ok: true, duplicate: false,
          message: 'Disputa decidida a favor da loja: valor liberado para repasse.',
          order: await freshOrder() });
      }
      const fromStatuses = action === 'resolve-dispute'
        ? "protected_status='disputed'"
        : "protected_status IN ('awaiting_platform_confirmation','delivered_awaiting_confirmation','disputed')";
      const upd = await db.run(`UPDATE orders SET status='refunded',
          protected_status='refunded', refunded_at=?, refunded_by=?,
          dispute_decided_at=CASE WHEN dispute_opened_at IS NULL THEN dispute_decided_at ELSE ? END,
          dispute_decided_by=CASE WHEN dispute_opened_at IS NULL THEN dispute_decided_by ELSE ? END,
          dispute_decision=CASE WHEN dispute_opened_at IS NULL THEN dispute_decision ELSE 'refund' END,
          updated_at=?
        WHERE id=? AND payment_mode='protected' AND ${fromStatuses}`,
        now, user.email, now, user.email, now, orderId);
      if (Number(upd.changes) === 0) return fail(res, 409, 'Este pedido mudou de estado. Atualize a página.');
      await audit(existing.store_id, user.id,
        action === 'resolve-dispute' ? 'protected_dispute_resolved_refund' : 'protected_refunded',
        { orderId, totalCents: existing.total_cents });
      await notify('protected_refunded', {});
      return sendJson(res, 200, { ok: true, duplicate: false,
        message: `Reembolso de ${brl(existing.total_cents)} marcado. Confira se o Pix de volta ao comprador foi feito.`,
        order: await freshOrder() });
    }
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
  if (p === '/api/dev/outbox' && method === 'GET' && !process.env.VERCEL
      && ['development', 'test'].includes(process.env.NODE_ENV || 'development')) {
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
    // Loja pública e página do pedido: servidas pela função (na Vercel,
    // rewrites mandam /loja/* e /pedido/* para cá). Slug/token inexistente
    // responde 404 de verdade, com página amigável.
    if (['/privacidade', '/termos', '/reembolso'].includes(url.pathname.replace(/\/$/, ''))) {
      const full = path.join(__dirname, '..', 'public', 'legal.html');
      res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store', ...SECURITY_HEADERS });
      return res.end(fs.readFileSync(full));
    }
    const storePageMatch = url.pathname.match(/^\/loja\/([a-z0-9-]+)\/?$/);
    const orderPageMatch = url.pathname.match(/^\/pedido\/([A-Za-z0-9_-]+)\/?$/);
    const chatPageMatch = url.pathname.match(/^\/chat\/([A-Za-z0-9_-]+)\/?$/);
    if (storePageMatch || orderPageMatch || chatPageMatch) {
      let found = false;
      if (storePageMatch) {
        found = Boolean(await db.get('SELECT id FROM stores WHERE slug=? AND deleted_at IS NULL', storePageMatch[1]));
      } else if (orderPageMatch) {
        found = Boolean(await db.get('SELECT id FROM orders WHERE access_token_hash=?',
          tokenHash(orderPageMatch[1])));
      } else {
        found = Boolean(await db.get('SELECT id FROM chat_conversations WHERE access_token_hash=?',
          tokenHash(chatPageMatch[1])));
      }
      const page = storePageMatch ? 'store.html' : orderPageMatch ? 'order.html' : 'chat.html';
      const full = path.join(__dirname, '..', 'public', found ? page : 'not-found.html');
      res.writeHead(found ? 200 : 404, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store', ...SECURITY_HEADERS });
      return res.end(fs.readFileSync(full));
    }
    // Estáticos: na Vercel quem serve é a CDN (public/); este caminho é o
    // do servidor local/Render.
    const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    if (!['index.html', 'legal.html', 'styles.css', 'consent.js', 'analytics.js', 'legal.js', 'app.js', 'store.js', 'order.js', 'chat.js', 'chat-ui.js'].includes(file)) { res.writeHead(404, SECURITY_HEADERS); return res.end('Não encontrado'); }
    const full = path.join(__dirname, '..', 'public', file);
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)], ...SECURITY_HEADERS });
    return res.end(fs.readFileSync(full));
  } catch (err) {
    // Nunca logar token de pedido/reset que possa estar no caminho.
    log('error', 'request_failed', {
      path: url.pathname.replace(/^\/(pedido|chat)\/[^/]+/, '/$1/[token]'),
      error: String(err.message || err).slice(0, 300),
    });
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
