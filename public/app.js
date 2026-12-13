'use strict';
const $ = (s) => document.querySelector(s);
const $$ = (s) => document.querySelectorAll(s);

let toastTimer = null;
const msg = (t, type) => {
  const el = $('#msg');
  el.textContent = t || '';
  el.className = 'toast' + (t ? ' show ' + (type === 'error' ? 'error' : 'success') : '');
  clearTimeout(toastTimer);
  if (t) toastTimer = setTimeout(() => { el.className = 'toast'; }, 5200);
};
const escapeHtml = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));
const brl = (cents) => 'R$ ' + (Number(cents || 0) / 100).toFixed(2).replace('.', ',');

async function api(path, options = {}) {
  const res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...options });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Erro inesperado');
  return data;
}
const formData = (form) => Object.fromEntries(new FormData(form).entries());

/* ----- Abas de autenticação ----- */
function showAuthTab(formId) {
  $$('[data-auth-tab]').forEach((tab) => {
    const active = tab.dataset.authTab === formId;
    tab.setAttribute('aria-selected', String(active));
    tab.tabIndex = active ? 0 : -1;
  });
  ['registerForm', 'loginForm', 'forgotForm'].forEach((id) => { $('#' + id).hidden = id !== formId; });
}
$$('[data-auth-tab]').forEach((tab, i, tabs) => {
  tab.addEventListener('click', () => showAuthTab(tab.dataset.authTab));
  tab.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    const next = tabs[(i + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
    showAuthTab(next.dataset.authTab); next.focus();
  });
});

/* ----- Menu do painel ----- */
function showSection(name) {
  $$('[data-section]').forEach((btn) => {
    if (btn.dataset.section === name) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  });
  $$('[data-panel]').forEach((sec) => { sec.hidden = sec.dataset.panel !== name; });
}
$$('[data-section]').forEach((btn) => btn.addEventListener('click', () => showSection(btn.dataset.section)));
$$('[data-goto]').forEach((btn) => btn.addEventListener('click', () => showSection(btn.dataset.goto)));

function renderProducts(products) {
  $('#statProducts').textContent = products.length;
  $('#products').innerHTML = products.length ? products.map((p) => `
    <li class="product-card">
      <span class="product-thumb" aria-hidden="true">🎁</span>
      <div class="product-info">
        <strong>${escapeHtml(p.name)}</strong>
        <p class="product-stock${Number(p.stock_available) <= 0 ? ' low' : ''}">${
          Number(p.stock_available) > 0 ? `Estoque: ${escapeHtml(p.stock_available)} código(s)` : 'Sem estoque no momento'
        }</p>
      </div>
      <span class="product-price">${brl(p.price_cents)}</span>
    </li>`).join('')
    : `<li class="empty-state"><span class="empty-icon" aria-hidden="true">🕹️</span>
         <strong>Nenhum produto ainda</strong>
         Cadastre seu primeiro produto no formulário acima e comece a vender.</li>`;
}

function markCurrentPlan(planName) {
  const key = String(planName || '').toLowerCase();
  $$('[data-plan-card]').forEach((card) => {
    const tag = card.querySelector('.current-tag');
    if (tag) tag.hidden = card.dataset.planCard !== key;
  });
}

async function refresh() {
  try {
    const me = await api('/api/me');
    $('#auth').hidden = true; $('#panel').hidden = false;
    $('#hello').textContent = `Olá, ${me.user.name} 👋`;
    $('#planInfo').textContent = `Plano ${me.subscription.planName} · ${me.subscription.status} — loja ${me.store.name}`;
    markCurrentPlan(me.subscription.planName);
    $('#mode').textContent = me.paymentMode === 'mock' ? '⚠️ Pagamento em modo teste' : `Pagamento: Asaas ${me.paymentMode}`;
    const { products } = await api('/api/products');
    renderProducts(products);
  } catch {
    $('#auth').hidden = false; $('#panel').hidden = true;
    const health = await api('/health').catch(() => null);
    if (health) $('#mode').textContent = health.paymentMode === 'mock' ? '⚠️ Pagamento em modo teste' : '';
  }
}
$('#registerForm').addEventListener('submit', async (e) => { e.preventDefault();
  try { await api('/api/auth/register', { method: 'POST', body: JSON.stringify(formData(e.target)) }); msg('Conta criada! Sua loja já está no ar 🎉'); refresh(); }
  catch (err) { msg(err.message, 'error'); } });
$('#loginForm').addEventListener('submit', async (e) => { e.preventDefault();
  try { await api('/api/auth/login', { method: 'POST', body: JSON.stringify(formData(e.target)) }); msg('Login feito! Bem-vindo de volta 👋'); refresh(); }
  catch (err) { msg(err.message, 'error'); } });
$('#forgotForm').addEventListener('submit', async (e) => { e.preventDefault();
  try { const d = await api('/api/auth/forgot-password', { method: 'POST', body: JSON.stringify(formData(e.target)) }); msg(d.message); }
  catch (err) { msg(err.message, 'error'); } });
const resetToken = new URLSearchParams(location.search).get('reset');
if (resetToken) {
  $('#resetForm').hidden = false;
  ['registerForm', 'loginForm', 'forgotForm'].forEach((id) => { $('#' + id).hidden = true; });
  $$('[data-auth-tab]').forEach((tab) => { tab.disabled = true; tab.setAttribute('aria-selected', 'false'); });
}
$('#resetForm').addEventListener('submit', async (e) => { e.preventDefault();
  try { const d = await api('/api/auth/reset-password', { method: 'POST', body: JSON.stringify({ token: resetToken, ...formData(e.target) }) }); msg(d.message); $('#resetForm').hidden = true; $$('[data-auth-tab]').forEach((tab) => { tab.disabled = false; }); showAuthTab('loginForm'); }
  catch (err) { msg(err.message, 'error'); } });
$('#productForm').addEventListener('submit', async (e) => { e.preventDefault();
  const d = formData(e.target);
  try { await api('/api/products', { method: 'POST', body: JSON.stringify({ name: d.name, priceCents: Math.round(parseFloat(String(d.price).replace(',', '.')) * 100) }) }); msg('Produto cadastrado! 📦'); e.target.reset(); refresh(); }
  catch (err) { msg(err.message, 'error'); } });
$$('[data-plan]').forEach((btn) => btn.addEventListener('click', async () => {
  try { const d = await api('/api/subscription/checkout', { method: 'POST', body: JSON.stringify({ plan: btn.dataset.plan }) }); msg(d.message); refresh(); }
  catch (err) { msg(err.message, 'error'); } }));
$('#cancelPlan').addEventListener('click', async () => {
  try { const d = await api('/api/subscription/cancel', { method: 'POST', body: '{}' }); msg(d.message); refresh(); }
  catch (err) { msg(err.message, 'error'); } });
$('#logout').addEventListener('click', async () => {
  try { await api('/api/auth/logout', { method: 'POST', body: '{}' }); msg('Você saiu. Até logo! 👋'); showSection('overview'); refresh(); }
  catch (err) { msg(err.message, 'error'); } });
refresh();
