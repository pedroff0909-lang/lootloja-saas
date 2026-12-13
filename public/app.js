'use strict';
const $ = (s) => document.querySelector(s);
const msg = (t) => { $('#msg').textContent = t; };
async function api(path, options = {}) {
  const res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...options });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Erro inesperado');
  return data;
}
const formData = (form) => Object.fromEntries(new FormData(form).entries());

async function refresh() {
  try {
    const me = await api('/api/me');
    $('#auth').hidden = true; $('#panel').hidden = false;
    $('#hello').textContent = `Olá, ${me.user.name} — ${me.store.name}`;
    $('#planInfo').textContent = `Plano atual: ${me.subscription.planName} (${me.subscription.status})`;
    $('#mode').textContent = me.paymentMode === 'mock' ? '⚠️ Pagamento em modo MOCK: nenhuma cobrança real.' : `Pagamento: Asaas ${me.paymentMode}`;
    const { products } = await api('/api/products');
    $('#products').innerHTML = products.map((p) =>
      `<li>${p.name} — R$ ${(p.price_cents / 100).toFixed(2).replace('.', ',')} · estoque: ${p.stock_available}</li>`).join('') || '<li>Nenhum produto ainda.</li>';
  } catch {
    $('#auth').hidden = false; $('#panel').hidden = true;
    const health = await api('/health').catch(() => null);
    if (health) $('#mode').textContent = health.paymentMode === 'mock' ? '⚠️ Pagamento em modo MOCK: nenhuma cobrança real.' : '';
  }
}
$('#registerForm').addEventListener('submit', async (e) => { e.preventDefault();
  try { await api('/api/auth/register', { method: 'POST', body: JSON.stringify(formData(e.target)) }); msg('Conta criada!'); refresh(); }
  catch (err) { msg(err.message); } });
$('#loginForm').addEventListener('submit', async (e) => { e.preventDefault();
  try { await api('/api/auth/login', { method: 'POST', body: JSON.stringify(formData(e.target)) }); msg('Login feito!'); refresh(); }
  catch (err) { msg(err.message); } });
$('#forgotForm').addEventListener('submit', async (e) => { e.preventDefault();
  const d = await api('/api/auth/forgot-password', { method: 'POST', body: JSON.stringify(formData(e.target)) }); msg(d.message); });
const resetToken = new URLSearchParams(location.search).get('reset');
if (resetToken) $('#resetForm').hidden = false;
$('#resetForm').addEventListener('submit', async (e) => { e.preventDefault();
  try { const d = await api('/api/auth/reset-password', { method: 'POST', body: JSON.stringify({ token: resetToken, ...formData(e.target) }) }); msg(d.message); }
  catch (err) { msg(err.message); } });
$('#productForm').addEventListener('submit', async (e) => { e.preventDefault();
  const d = formData(e.target);
  try { await api('/api/products', { method: 'POST', body: JSON.stringify({ name: d.name, priceCents: Math.round(parseFloat(String(d.price).replace(',', '.')) * 100) }) }); msg('Produto cadastrado!'); e.target.reset(); refresh(); }
  catch (err) { msg(err.message); } });
document.querySelectorAll('[data-plan]').forEach((btn) => btn.addEventListener('click', async () => {
  try { const d = await api('/api/subscription/checkout', { method: 'POST', body: JSON.stringify({ plan: btn.dataset.plan }) }); msg(d.message); refresh(); }
  catch (err) { msg(err.message); } }));
$('#cancelPlan').addEventListener('click', async () => { const d = await api('/api/subscription/cancel', { method: 'POST', body: '{}' }); msg(d.message); refresh(); });
$('#logout').addEventListener('click', async () => { await api('/api/auth/logout', { method: 'POST', body: '{}' }); refresh(); });
refresh();
