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
// Analytics (PostHog): sem chave configurada, vira no-op. Só IDs internos e
// números — nunca nome, e-mail, senha, chave Pix ou código de estoque.
const analytics = window.LootLojaAnalytics || { capture() {}, identify() {}, reset() {} };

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
  if (name === 'orders') loadOrders();
  if (name === 'messages') loadConversations();
  if (name === 'suppliers') loadSuppliers();
  if (name === 'wallet') loadWallet();
  if (name === 'settings') { loadSettings(); loadVerification(); loadSupport(); }
  if (name === 'admin') { loadAdminRequests(); loadAdminStores(); loadAdminVerifications(); loadAdminChatReports(); loadAdminProtected(); }
}
$$('[data-section]').forEach((btn) => btn.addEventListener('click', () => showSection(btn.dataset.section)));
$$('[data-goto]').forEach((btn) => btn.addEventListener('click', () => showSection(btn.dataset.goto)));

/* ----- Produtos: cadastro completo (foto, descrição, estoque) ----- */
let productsCache = [];
let editingProductId = null;
let currentImageData = null; // data URL comprimida, pronta para enviar
let imageRemoved = false;

// Só renderiza imagem que passa na mesma validação do servidor.
const safeImageSrc = (p) => {
  if (p.image_data && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(p.image_data)) return p.image_data;
  if (p.image_url && /^https?:\/\/[^\s"'<>]+$/.test(p.image_url)) return p.image_url;
  return null;
};
const isActive = (p) => p.active === true || p.active === 1;

function renderProducts(products) {
  productsCache = products;
  $('#statProducts').textContent = products.length;
  $('#products').innerHTML = products.length ? products.map((p) => {
    const src = safeImageSrc(p);
    const stock = Number(p.stock_available) || 0;
    return `
    <li class="product-card${isActive(p) ? '' : ' paused'}">
      ${src
        ? `<img class="product-photo ph-no-capture" src="${escapeHtml(src)}" alt="Foto de ${escapeHtml(p.name)}" loading="lazy">`
        : '<span class="product-photo placeholder" aria-hidden="true">🎁</span>'}
      <div class="product-info">
        <div class="product-head">
          <strong>${escapeHtml(p.name)}</strong>
          <span class="product-price">${p.is_promo
            ? `<s class="old-price">${brl(p.price_cents)}</s> ${brl(p.effective_price_cents)}`
            : brl(p.price_cents)}</span>
        </div>
        <div class="product-tags">
          ${p.category ? `<span class="chip">${escapeHtml(p.category)}</span>` : ''}
          ${p.featured ? '<span class="chip featured-chip">⭐ Destaque</span>' : ''}
          ${p.is_promo ? `<span class="chip promo-chip">🔥 Oferta até ${escapeHtml(fmtDateTime(p.promo_ends_at))}</span>` : ''}
          ${Number(p.views_count) ? `<span class="chip">👁 ${escapeHtml(p.views_count)} visualizações</span>` : ''}
          ${isActive(p) ? '' : '<span class="chip paused-chip">⏸ Pausado</span>'}
        </div>
        ${p.description ? `<p class="product-desc">${escapeHtml(p.description)}</p>` : ''}
        <p class="product-stock${stock <= 0 ? ' low' : ''}">${
          stock > 0 ? `⚡ Estoque: ${stock} código(s) para entrega automática` : '⚠️ Sem estoque — adicione códigos para vender'
        }</p>
        <div class="product-actions">
          <button type="button" class="btn-ghost" data-edit="${escapeHtml(p.id)}">✏️ Editar</button>
          <button type="button" class="btn-ghost" data-stock="${escapeHtml(p.id)}">＋ Estoque</button>
          <button type="button" class="btn-ghost" data-toggle="${escapeHtml(p.id)}">${isActive(p) ? '⏸ Pausar' : '▶️ Reativar'}</button>
          <button type="button" class="btn-ghost danger" data-delete="${escapeHtml(p.id)}">🗑 Excluir</button>
        </div>
        <div class="stock-panel" id="stock-panel-${escapeHtml(p.id)}" hidden>
          <label>Adicionar códigos (um por linha = 1 unidade)
            <textarea rows="4" placeholder="CODIGO-1111&#10;CODIGO-2222"></textarea>
          </label>
          <button type="button" class="btn-primary" data-save-stock="${escapeHtml(p.id)}">Adicionar ao estoque</button>
        </div>
      </div>
    </li>`;
  }).join('')
    : `<li class="empty-state"><span class="empty-icon" aria-hidden="true">🕹️</span>
         <strong>Nenhum produto ainda</strong>
         Cadastre seu primeiro produto no formulário acima, com foto e códigos de estoque, e comece a vender.</li>`;

  $('#products').querySelectorAll('[data-edit]').forEach((btn) =>
    btn.addEventListener('click', () => startEdit(btn.dataset.edit)));
  $('#products').querySelectorAll('[data-stock]').forEach((btn) =>
    btn.addEventListener('click', () => {
      const panel = $('#stock-panel-' + btn.dataset.stock);
      panel.hidden = !panel.hidden;
      if (!panel.hidden) panel.querySelector('textarea').focus();
    }));
  $('#products').querySelectorAll('[data-save-stock]').forEach((btn) =>
    btn.addEventListener('click', async () => {
      const panel = $('#stock-panel-' + btn.dataset.saveStock);
      const codes = panel.querySelector('textarea').value;
      if (!codes.trim()) { msg('Cole ao menos um código, um por linha.', 'error'); return; }
      try {
        const d = await api(`/api/products/${btn.dataset.saveStock}/codes`,
          { method: 'POST', body: JSON.stringify({ codes }) });
        msg(`${d.added} código(s) adicionado(s)! Estoque agora: ${d.stockAvailable} ⚡`);
        refresh();
      } catch (err) { msg(err.message, 'error'); }
    }));
  $('#products').querySelectorAll('[data-toggle]').forEach((btn) =>
    btn.addEventListener('click', async () => {
      const product = productsCache.find((x) => String(x.id) === btn.dataset.toggle);
      if (!product) return;
      try {
        await api(`/api/products/${product.id}`, { method: 'PATCH',
          body: JSON.stringify({ active: !isActive(product) }) });
        msg(isActive(product) ? 'Produto pausado ⏸' : 'Produto reativado ▶️');
        refresh();
      } catch (err) { msg(err.message, 'error'); }
    }));
  $('#products').querySelectorAll('[data-delete]').forEach((btn) =>
    btn.addEventListener('click', async () => {
      const product = productsCache.find((x) => String(x.id) === btn.dataset.delete);
      if (!product) return;
      if (!confirm(`Excluir "${product.name}"? Essa ação não tem volta.`)) return;
      try {
        const d = await api(`/api/products/${product.id}`, { method: 'DELETE' });
        msg(d.message || 'Produto excluído.');
        if (String(editingProductId) === String(product.id)) resetProductForm();
        refresh();
      } catch (err) { msg(err.message, 'error'); }
    }));
}

/* Foto: comprime no navegador (máx. 800px) antes de enviar em base64. */
async function compressImage(file) {
  const bitmap = await createImageBitmap(file).catch(() => null);
  let source = bitmap;
  if (!source) {
    source = await new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = reject;
      img.src = URL.createObjectURL(file);
    });
  }
  const w0 = source.width; const h0 = source.height;
  for (const maxSide of [800, 640, 480]) {
    const scale = Math.min(1, maxSide / Math.max(w0, h0));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(w0 * scale));
    canvas.height = Math.max(1, Math.round(h0 * scale));
    canvas.getContext('2d').drawImage(source, 0, 0, canvas.width, canvas.height);
    for (const quality of [0.85, 0.7, 0.55]) {
      let dataUrl = canvas.toDataURL('image/webp', quality);
      if (!dataUrl.startsWith('data:image/webp')) dataUrl = canvas.toDataURL('image/jpeg', quality);
      // base64 infla ~33%; alvo: arquivo final abaixo de ~380 KB.
      if (dataUrl.length < 510_000) return dataUrl;
    }
  }
  throw new Error('Não consegui comprimir essa foto. Tente outra imagem.');
}
function showImagePreview(src) {
  const wrap = $('#imagePreview');
  if (src) { $('#imagePreviewImg').src = src; wrap.hidden = false; }
  else { $('#imagePreviewImg').removeAttribute('src'); wrap.hidden = true; }
}
$('#imageInput').addEventListener('change', async (e) => {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  try {
    currentImageData = await compressImage(file);
    imageRemoved = false;
    $('#productForm').elements.imageUrl.value = '';
    showImagePreview(currentImageData);
    msg('Foto pronta! 📷');
  } catch (err) { msg(err.message || 'Não consegui ler essa foto.', 'error'); }
  e.target.value = '';
});
$('#removeImage').addEventListener('click', () => {
  currentImageData = null; imageRemoved = true;
  $('#productForm').elements.imageUrl.value = '';
  showImagePreview(null);
});
$('#productForm').elements.imageUrl.addEventListener('change', (e) => {
  const url = e.target.value.trim();
  if (/^https?:\/\/[^\s"'<>]+$/.test(url)) {
    currentImageData = null; imageRemoved = false;
    showImagePreview(url);
  }
});
$('#categorySelect').addEventListener('change', (e) => {
  $('#customCategoryWrap').hidden = e.target.value !== '__outra';
});
$('#codesInput').addEventListener('input', (e) => {
  const n = e.target.value.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).length;
  $('#codesCount').textContent = n ? `Você colou ${n} código(s) = ${n} unidade(s) em estoque.` : '';
});

function resetProductForm() {
  editingProductId = null; currentImageData = null; imageRemoved = false;
  const form = $('#productForm');
  form.reset();
  $('#customCategoryWrap').hidden = true;
  $('#codesCount').textContent = '';
  showImagePreview(null);
  $('#productFormTitle').textContent = 'Novo produto';
  $('#productSubmit').textContent = 'Cadastrar produto';
  $('#cancelEdit').hidden = true;
}
function startEdit(id) {
  const p = productsCache.find((x) => String(x.id) === String(id));
  if (!p) return;
  resetProductForm();
  editingProductId = p.id;
  const form = $('#productForm');
  form.elements.name.value = p.name || '';
  form.elements.price.value = (Number(p.price_cents) / 100).toFixed(2).replace('.', ',');
  form.elements.description.value = p.description || '';
  form.elements.featured.checked = Boolean(p.featured);
  form.elements.promoPrice.value = p.promo_price_cents !== null && p.promo_price_cents !== undefined
    ? (Number(p.promo_price_cents) / 100).toFixed(2).replace('.', ',') : '';
  form.elements.promoEndsAt.value = p.promo_ends_at
    ? new Date(new Date(p.promo_ends_at).getTime()
        - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16) : '';
  const select = $('#categorySelect');
  const known = [...select.options].some((o) => o.value === p.category);
  if (p.category && known) select.value = p.category;
  else if (p.category) {
    select.value = '__outra';
    $('#customCategoryWrap').hidden = false;
    form.elements.customCategory.value = p.category;
  }
  currentImageData = p.image_data || null;
  form.elements.imageUrl.value = p.image_url || '';
  showImagePreview(safeImageSrc(p));
  $('#productFormTitle').textContent = `Editar: ${p.name}`;
  $('#productSubmit').textContent = 'Salvar alterações';
  $('#cancelEdit').hidden = false;
  form.scrollIntoView({ behavior: 'smooth', block: 'start' });
  form.elements.name.focus();
}
$('#cancelEdit').addEventListener('click', resetProductForm);

function markCurrentPlan(planName) {
  const key = String(planName || '').toLowerCase();
  $$('[data-plan-card]').forEach((card) => {
    const tag = card.querySelector('.current-tag');
    if (tag) tag.hidden = card.dataset.planCard !== key;
  });
}


/* ----- Pix manual ----- */
const statusLabel = { pending: '⏳ Aguardando conferência', approved: '✅ Aprovado', rejected: '❌ Recusado' };
function showPixBox(d) {
  const box = $('#pixBox');
  if (!d || d.mode !== 'pix-manual') { box.hidden = true; box.innerHTML = ''; return; }
  box.hidden = false;
  box.innerHTML = `
    <h3>Pague via Pix — ${brl(d.request.amountCents)}</h3>
    <p class="section-sub">Escaneie o QR Code ou copie o código abaixo. Depois envie o comprovante para a gente conferir — a liberação do plano é <strong>manual</strong>, após a conferência do pagamento.</p>
    <div class="pix-qr">${d.qrSvg || ''}</div>
    <label>Chave Pix
      <input readonly value="${escapeHtml(d.pixKey)}">
    </label>
    <label>Código Pix copia-e-cola
      <textarea readonly rows="3">${escapeHtml(d.brCode)}</textarea>
    </label>
    <button type="button" class="btn-primary" id="copyPix">Copiar código Pix</button>
    <p class="form-hint ph-mask">Recebedor: ${escapeHtml(d.receiverName)} · Identificação (txid): ${escapeHtml(d.request.txid)} · Status: ${escapeHtml(statusLabel[d.request.status] || d.request.status)}</p>`;
  $('#copyPix').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(d.brCode); msg('Código Pix copiado! Cole no app do seu banco 📋'); }
    catch { msg('Não consegui copiar automaticamente. Selecione o código e copie manualmente.', 'error'); }
  });
  box.scrollIntoView({ behavior: 'smooth', block: 'center' });
}
function renderMyRequests(requests) {
  const el = $('#myRequests');
  if (!requests.length) { el.innerHTML = ''; return; }
  el.innerHTML = '<h3>Suas solicitações de pagamento</h3>' + requests.map((r) => `
    <article class="request-card">
      <strong>Plano ${escapeHtml(r.plan)} — ${brl(r.amountCents)}</strong>
      <span>${escapeHtml(statusLabel[r.status] || r.status)}</span>
      <small class="ph-mask">txid ${escapeHtml(r.txid)} · ${escapeHtml(new Date(r.createdAt).toLocaleString('pt-BR'))}</small>
      ${r.status === 'pending' && r.brCode ? `<button type="button" class="btn-ghost" data-show-pix="${escapeHtml(r.id)}">Ver QR Code / código Pix</button>` : ''}
    </article>`).join('');
  el.querySelectorAll('[data-show-pix]').forEach((btn) => btn.addEventListener('click', () => {
    const r = requests.find((x) => String(x.id) === btn.dataset.showPix);
    if (r) showPixBox({ mode: 'pix-manual', request: r, brCode: r.brCode, qrSvg: r.qrSvg, pixKey: r.pixKey, receiverName: r.receiverName });
  }));
}
async function loadMyRequests() {
  try { renderMyRequests((await api('/api/payment-requests')).requests); } catch { /* painel segue sem a lista */ }
}
async function loadAdminRequests() {
  const el = $('#adminRequests');
  try {
    const { requests } = await api('/api/admin/payment-requests');
    el.innerHTML = requests.length ? requests.map((r) => `
      <article class="request-card">
        <strong>${escapeHtml(r.storeName)} — Plano ${escapeHtml(r.planName)} · ${brl(r.amountCents)}</strong>
        <span class="ph-mask">${escapeHtml(r.ownerEmail)}</span>
        <small class="ph-mask">txid ${escapeHtml(r.txid)} · ${escapeHtml(new Date(r.createdAt).toLocaleString('pt-BR'))}</small>
        <div class="row">
          <button type="button" class="btn-primary" data-decide="approve" data-id="${escapeHtml(r.id)}">Aprovar e liberar plano</button>
          <button type="button" class="btn-ghost danger" data-decide="reject" data-id="${escapeHtml(r.id)}">Recusar</button>
        </div>
      </article>`).join('')
      : '<p class="section-sub">Nenhuma solicitação pendente. 🎉</p>';
    el.querySelectorAll('[data-decide]').forEach((btn) => btn.addEventListener('click', async () => {
      try {
        const d = await api(`/api/admin/payment-requests/${btn.dataset.id}/${btn.dataset.decide}`, { method: 'POST', body: '{}' });
        msg(d.message); loadAdminRequests(); refresh();
      } catch (err) { msg(err.message, 'error'); }
    }));
  } catch (err) { el.innerHTML = `<p class="section-sub">${escapeHtml(err.message)}</p>`; }
}

/* ----- Administração: lojas, códigos e ativação de plano ----- */
let currentStoreCode = '';
function renderStoreCode(code) {
  if (!code) return;
  currentStoreCode = code;
  for (const id of ['#storeCodeOverview', '#storeCodeSettings', '#storeCodeProfile']) {
    const el = $(id); if (el) el.textContent = code;
  }
}
$$('[data-copy-store-code]').forEach((btn) => btn.addEventListener('click', async () => {
  if (!currentStoreCode) { msg('Código da loja ainda carregando. Tente de novo.', 'error'); return; }
  try { await navigator.clipboard.writeText(currentStoreCode); msg(`Código ${currentStoreCode} copiado! 📋`); }
  catch { msg(`Seu código é ${currentStoreCode}. Copie manualmente.`, 'error'); }
}));
const fmtDate = (iso) => iso
  ? new Date(iso).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' }) : '—';
const fmtDateTime = (iso) => iso
  ? new Date(iso).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }) : '—';
// Texto do plano para o vendedor: atual, status, dias restantes/vencimento.
function planStatusText(sub) {
  if (!sub || sub.displayStatus === 'gratis') {
    return 'Plano Grátis · sem vencimento · até 5 produtos';
  }
  if (sub.displayStatus === 'vencido') {
    return `Plano ${sub.contractedPlanName} vencido${sub.currentPeriodEnd ? ` em ${fmtDate(sub.currentPeriodEnd)}` : ''} · valem os limites do Grátis até renovar`;
  }
  const dias = sub.daysRemaining === 1 ? '1 dia restante' : `${sub.daysRemaining} dias restantes`;
  return `Plano ${sub.contractedPlanName} ativo · ${dias} · vence em ${fmtDate(sub.currentPeriodEnd)}`;
}
function renderPlanStatus(sub) {
  const text = planStatusText(sub);
  $('#planInfo').textContent = text;
  $('#planDetails').textContent = sub && sub.displayStatus === 'vencido'
    ? 'Seus produtos continuam cadastrados. Renove para voltar ao limite do plano pago.'
    : 'Informe o código da sua loja ao suporte para ativar ou renovar.';
  const banner = $('#planStatusPlans');
  banner.textContent = text;
  banner.classList.toggle('expired', Boolean(sub && sub.displayStatus === 'vencido'));
  markCurrentPlan(sub ? sub.plan : 'gratis');
}

function showAdminTab(name) {
  $$('[data-admin-tab]').forEach((tab) => {
    const active = tab.dataset.adminTab === name;
    tab.setAttribute('aria-selected', String(active));
    tab.tabIndex = active ? 0 : -1;
  });
  $$('[data-admin-panel]').forEach((panel) => { panel.hidden = panel.dataset.adminPanel !== name; });
  if (name === 'stores') loadAdminStores();
  if (name === 'approvals') loadAdminRequests();
  if (name === 'verifications') loadAdminVerifications();
  if (name === 'reports') loadAdminChatReports();
  if (name === 'protected') loadAdminProtected();
}
$$('[data-admin-tab]').forEach((tab, i, tabs) => {
  tab.addEventListener('click', () => showAdminTab(tab.dataset.adminTab));
  tab.addEventListener('keydown', (e) => {
    if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(e.key)) return;
    e.preventDefault();
    const next = e.key === 'Home' ? tabs[0] : e.key === 'End' ? tabs[tabs.length - 1]
      : tabs[(i + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
    showAdminTab(next.dataset.adminTab); next.focus();
  });
});

let adminStoresCache = [];
let adminSearchQuery = '';
const adminStatusLabel = { gratis: '🆓 Grátis', ativo: '✅ Ativo', vencido: '⏰ Vencido' };
function renderAdminSummary(summary) {
  if (!summary) { $('#adminSummary').innerHTML = ''; return; }
  $('#adminSummary').innerHTML = [
    ['🏪', summary.total, 'lojas no total'],
    ['🆓', summary.free, 'no plano Grátis'],
    ['👑', summary.payingActive, 'pagantes ativas'],
    ['⏰', summary.expiringIn7Days, 'vencendo em 7 dias'],
  ].map(([icon, value, label]) => `
    <article class="stat-card"><p><strong>${escapeHtml(value)}</strong>${icon} ${escapeHtml(label)}</p></article>`).join('');
}
function renderAdminStores(stores) {
  adminStoresCache = stores;
  const el = $('#adminStores');
  el.innerHTML = stores.length ? stores.map((st) => `
    <article class="request-card admin-store-card">
      <div class="admin-store-head">
        <strong>${escapeHtml(st.name)}${st.verified ? ' ✓' : ''}</strong>
        <span class="status-chip ${escapeHtml(st.status)}">${escapeHtml(adminStatusLabel[st.status] || st.status)}</span>
      </div>
      <div class="admin-store-meta">
        <span>Código: <code>${escapeHtml(st.code || '—')}</code> · /loja/${escapeHtml(st.slug)}</span>
        <span class="ph-mask">Dono: ${escapeHtml(st.ownerName)} (${escapeHtml(st.ownerEmail)})</span>
        <span>Plano: <strong>${escapeHtml(st.planName)}</strong>${
          st.status === 'ativo' ? ` · ${escapeHtml(st.daysRemaining)} dia(s) restantes · vence em ${escapeHtml(fmtDate(st.currentPeriodEnd))}`
          : st.status === 'vencido' ? ` · venceu em ${escapeHtml(fmtDate(st.currentPeriodEnd))} · limites do Grátis`
          : ' · sem vencimento'}</span>
        <span>${escapeHtml(st.productCount)} produto(s) (${escapeHtml(st.activeProductCount)} ativo(s)) · loja criada em ${escapeHtml(fmtDate(st.createdAt))}</span>
        ${st.lastPayment ? `<span>Último pagamento aprovado: ${escapeHtml(st.lastPayment.planName || st.lastPayment.plan)} · ${brl(st.lastPayment.amountCents)} · ${escapeHtml(fmtDateTime(st.lastPayment.paidAt))}</span>` : '<span>Nenhum pagamento aprovado ainda.</span>'}
      </div>
      ${st.activations && st.activations.length ? `
      <details>
        <summary>Histórico de ativações</summary>
        ${st.activations.map((a) => `<div>• ${escapeHtml(fmtDateTime(a.createdAt))} — ${escapeHtml(a.planName)}${a.days ? ` por ${escapeHtml(a.days)} dia(s)` : ''} · ${escapeHtml(a.originLabel)}${a.activatedBy ? ` · por <span class="ph-mask">${escapeHtml(a.activatedBy)}</span>` : ''}${a.newPeriodEnd ? ` · até ${escapeHtml(fmtDate(a.newPeriodEnd))}` : ''}</div>`).join('')}
      </details>` : ''}
      <div class="row">
        <button type="button" class="btn-primary" data-admin-activate-store="${escapeHtml(st.id)}">Ativar / renovar</button>
        ${st.plan !== 'gratis' ? `<button type="button" class="btn-ghost danger" data-admin-deactivate-store="${escapeHtml(st.id)}">Voltar para o Grátis</button>` : ''}
      </div>
    </article>`).join('')
    : '<p class="section-sub">Nenhuma loja encontrada com essa busca.</p>';
  el.querySelectorAll('[data-admin-activate-store]').forEach((btn) =>
    btn.addEventListener('click', () => {
      const st = adminStoresCache.find((x) => String(x.id) === btn.dataset.adminActivateStore);
      if (!st) return;
      $('#adminStoreCode').value = st.code || '';
      if (st.plan === 'pro' || st.plan === 'loja') $('#adminPlan').value = st.plan;
      $('#adminActivateForm').scrollIntoView({ behavior: 'smooth', block: 'start' });
      $('#adminDays').focus();
      msg(`Loja ${st.name} (${st.code}) selecionada. Escolha plano e dias e confirme.`);
    }));
  el.querySelectorAll('[data-admin-deactivate-store]').forEach((btn) =>
    btn.addEventListener('click', async () => {
      const st = adminStoresCache.find((x) => String(x.id) === btn.dataset.adminDeactivateStore);
      if (!st) return;
      if (!confirm(`Voltar ${st.name} (${st.code}) para o plano Grátis agora? Os produtos continuam cadastrados.`)) return;
      try {
        const d = await api('/api/admin/stores/deactivate',
          { method: 'POST', body: JSON.stringify({ code: st.code, storeId: st.id }) });
        msg(d.message); loadAdminStores(); refresh();
      } catch (err) { msg(err.message, 'error'); }
    }));
}
async function loadAdminStores() {
  const el = $('#adminStores');
  if (!el) return;
  try {
    const query = adminSearchQuery ? `?q=${encodeURIComponent(adminSearchQuery)}` : '';
    const d = await api(`/api/admin/stores${query}`);
    renderAdminSummary(d.summary);
    renderAdminStores(d.stores);
  } catch (err) { el.innerHTML = `<p class="section-sub">${escapeHtml(err.message)}</p>`; }
}
function markDaysPreset() {
  const days = $('#adminDays').value;
  $$('[data-days-preset]').forEach((btn) =>
    btn.setAttribute('aria-pressed', String(btn.dataset.daysPreset === days)));
}
$$('[data-days-preset]').forEach((btn) => btn.addEventListener('click', () => {
  $('#adminDays').value = btn.dataset.daysPreset;
  markDaysPreset();
}));
$('#adminDays').addEventListener('input', markDaysPreset);
markDaysPreset();
$('#adminActivateForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const d = formData(e.target);
  const code = String(d.code || '').trim().toUpperCase();
  const planName = d.plan === 'loja' ? 'Loja' : 'Pro';
  const originLabel = $('#adminOrigin').selectedOptions[0].textContent;
  if (!confirm(`Ativar o plano ${planName} por ${d.days} dia(s) para a loja ${code}?\nOrigem: ${originLabel}.`)) return;
  try {
    const result = await api('/api/admin/stores/activate', { method: 'POST',
      body: JSON.stringify({ code, plan: d.plan, days: Number(d.days), origin: d.origin }) });
    msg(result.message);
    adminSearchQuery = '';
    $('#adminSearchInput').value = '';
    loadAdminStores(); refresh();
  } catch (err) { msg(err.message, 'error'); }
});
$('#adminSearchForm').addEventListener('submit', (e) => {
  e.preventDefault();
  adminSearchQuery = $('#adminSearchInput').value.trim();
  loadAdminStores();
});
$('#adminSearchClear').addEventListener('click', () => {
  adminSearchQuery = '';
  $('#adminSearchInput').value = '';
  loadAdminStores();
});

/* ----- Loja pública: link, pedidos e configurações Pix ----- */
let storeSettings = null;
function renderStoreLink() {
  if (!storeSettings) return;
  const url = storeSettings.publicUrl || (location.origin + storeSettings.publicPath);
  const whats = 'https://wa.me/?text=' + encodeURIComponent(
    `Confira minha loja de games! Produtos com entrega após confirmação do Pix: ${url}`);
  for (const [input, copyBtn, whatsLink, source] of [
    ['#storeLink', '#copyStoreLink', '#whatsStoreLink', 'overview'],
    ['#storeLinkSettings', '#copyStoreLinkSettings', '#whatsStoreLinkSettings', 'settings'],
  ]) {
    const el = $(input); if (el) el.value = url;
    const w = $(whatsLink); if (w) w.href = whats;
    const btn = $(copyBtn);
    if (btn && !btn.dataset.bound) {
      btn.dataset.bound = '1';
      btn.addEventListener('click', async () => {
        // Lê a URL atual do campo (a loja pode ter sido renomeada depois).
        const currentUrl = ($(input) && $(input).value) || url;
        try {
          await navigator.clipboard.writeText(currentUrl);
          analytics.capture('store_link_copied', {
            source, store_id: storeSettings && storeSettings.id,
            store_slug: storeSettings && storeSettings.slug,
          });
          msg('Link da loja copiado! Compartilhe com seus clientes 🔗');
        } catch { msg('Não consegui copiar automaticamente. Selecione o link e copie manualmente.', 'error'); }
      });
    }
  }
  const open = $('#openStoreLink'); if (open) open.href = url;
  const hint = $('#storeLinkHint');
  if (hint) hint.textContent = storeSettings.pixConfigured
    ? '✅ Pix configurado: sua loja já pode receber pedidos.'
    : '⚠️ Falta configurar sua chave Pix em Config. para a loja poder vender.';
}
async function loadSettings() {
  try {
    const d = await api('/api/store/settings');
    storeSettings = d.store;
    const form = $('#settingsForm');
    form.elements.name.value = d.store.name || '';
    form.elements.pixKey.value = d.store.pixKey || '';
    form.elements.pixReceiverName.value = d.store.pixReceiverName || '';
    form.elements.pixReceiverCity.value = d.store.pixReceiverCity || '';
    form.elements.protectedEnabled.checked = Boolean(d.store.protectedEnabled);
    form.elements.payoutPixKey.value = d.store.payoutPixKey || '';
    form.elements.payoutPixReceiverName.value = d.store.payoutPixReceiverName || '';
    form.elements.payoutPixReceiverCity.value = d.store.payoutPixReceiverCity || '';
    $('#protectedFeeHint').textContent =
      `Comissão da plataforma: ${d.store.platformFeePercent}% sobre cada venda protegida, descontada do repasse. Exemplo: venda de R$ 100,00 → você recebe ${brl(Math.round(10000 * (100 - d.store.platformFeePercent) / 100))}. O comprador paga o preço do produto.`;
    $('#protectedPlatformHint').textContent = d.store.platformPixConfigured
      ? '✅ Pix da plataforma configurado: ao ativar, as vendas protegidas já podem abrir.'
      : '⚠️ O Pix da plataforma ainda não foi configurado pelo dono do LootLoja: você pode salvar o opt-in, mas a venda protegida só abre depois disso.';
    renderStoreCode(d.store.code);
    renderProfile(d.store);
    renderStoreLink();
  } catch { /* painel segue sem configurações carregadas */ }
}
$('#settingsForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const payload = formData(e.target);
    payload.protectedEnabled = e.target.elements.protectedEnabled.checked;
    const d = await api('/api/store/settings', { method: 'PATCH', body: JSON.stringify(payload) });
    storeSettings = d.store;
    renderStoreCode(d.store.code);
    renderStoreLink();
    msg(d.message);
    refresh();
  } catch (err) { msg(err.message, 'error'); }
});

const orderStatusLabel = {
  pending: '⏳ Aguardando confirmação do Pix', paid: '💚 Pago',
  delivered: '✅ Entregue', canceled: '❌ Cancelado', refunded: '↩️ Reembolsado',
};
const protectedStatusLabel = {
  awaiting_platform_confirmation: '🛡️ Protegido · aguardando confirmação da plataforma',
  delivered_awaiting_confirmation: '🛡️ Protegido · entregue, valor retido aguardando comprador',
  disputed: '🛡️ Protegido · em disputa, repasse congelado',
  release_ready: '🛡️ Protegido · liberado para repasse',
  paid_out: '🛡️ Protegido · repassado para você',
  refunded: '🛡️ Protegido · reembolsado ao comprador',
  canceled: '🛡️ Protegido · cancelado pela plataforma',
};
async function loadOrders() {
  const el = $('#ordersList');
  try {
    const { orders } = await api('/api/orders');
    el.innerHTML = orders.length ? orders.map((o) => `
      <article class="request-card order-card">
        <strong>${escapeHtml(o.product_name)} — ${brl(o.total_cents)}</strong>
        <span>${escapeHtml(o.payment_mode === 'protected'
          ? (protectedStatusLabel[o.protected_status] || o.protected_status_label || '🛡️ Compra protegida')
          : (orderStatusLabel[o.status] || o.status))}</span>
        ${o.payment_mode === 'protected' ? `<span>Você recebe ${brl(o.seller_net_cents)} · comissão ${brl(o.platform_fee_cents)} (${escapeHtml(o.platform_fee_percent)}%)${o.release_at && o.protected_status === 'delivered_awaiting_confirmation' ? ` · libera até ${escapeHtml(fmtDateTime(o.release_at))} sem disputa` : ''}${o.payout_at ? ` · repassado em ${escapeHtml(fmtDateTime(o.payout_at))}` : ''}</span>` : ''}
        <span class="ph-mask">Comprador: ${escapeHtml(o.customer_name || '—')}${o.customer_email ? ` (${escapeHtml(o.customer_email)})` : ''}${o.customer_whatsapp ? ` · WhatsApp ${escapeHtml(o.customer_whatsapp)}` : ''}</span>
        <small class="ph-mask">Pedido nº ${escapeHtml(o.id)} · txid ${escapeHtml(o.txid || '—')} · ${escapeHtml(new Date(o.created_at).toLocaleString('pt-BR'))}</small>
        ${o.status === 'delivered' && o.delivered_code
          ? `<small class="ph-no-capture">Código entregue: <code>${escapeHtml(o.delivered_code)}</code></small>` : ''}
        ${o.payment_mode !== 'protected' && (o.status === 'pending' || o.status === 'paid') ? `
        <div class="row">
          <button type="button" class="btn-primary" data-order-confirm="${escapeHtml(o.id)}">Confirmar pagamento e entregar</button>
          <button type="button" class="btn-ghost danger" data-order-cancel="${escapeHtml(o.id)}">Cancelar pedido</button>
        </div>` : ''}
      </article>`).join('')
      : `<div class="empty-state"><span class="empty-icon" aria-hidden="true">🧾</span>
           <strong>Nenhum pedido ainda</strong>
           Compartilhe o link da sua loja pública para começar a vender.</div>`;
    el.querySelectorAll('[data-order-confirm]').forEach((btn) => btn.addEventListener('click', async () => {
      if (!confirm('O Pix já caiu na sua conta? Ao confirmar, um código do estoque é entregue ao comprador na hora.')) return;
      try {
        const d = await api(`/api/orders/${btn.dataset.orderConfirm}/confirm`, { method: 'POST', body: '{}' });
        msg(d.message); loadOrders(); refresh();
      } catch (err) { msg(err.message, 'error'); }
    }));
    el.querySelectorAll('[data-order-cancel]').forEach((btn) => btn.addEventListener('click', async () => {
      if (!confirm('Cancelar este pedido? Nenhum código será entregue.')) return;
      try {
        const d = await api(`/api/orders/${btn.dataset.orderCancel}/cancel`, { method: 'POST', body: '{}' });
        msg(d.message); loadOrders();
      } catch (err) { msg(err.message, 'error'); }
    }));
  } catch (err) { el.innerHTML = `<p class="section-sub">${escapeHtml(err.message)}</p>`; }
}



/* ----- Conta: perfil, verificação, segurança, suporte ----- */
function showAccountTab(name) {
  $$('[data-account-tab]').forEach((tab) => {
    const active = tab.dataset.accountTab === name;
    tab.setAttribute('aria-selected', String(active));
    tab.tabIndex = active ? 0 : -1;
  });
  $$('[data-account-panel]').forEach((panel) => { panel.hidden = panel.dataset.accountPanel !== name; });
  if (name === 'verification') loadVerification();
  if (name === 'support') loadSupport();
}
$$('[data-account-tab]').forEach((tab, i, tabs) => {
  tab.addEventListener('click', () => showAccountTab(tab.dataset.accountTab));
  tab.addEventListener('keydown', (e) => {
    if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(e.key)) return;
    e.preventDefault();
    const next = e.key === 'Home' ? tabs[0] : e.key === 'End' ? tabs[tabs.length - 1]
      : tabs[(i + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
    showAccountTab(next.dataset.accountTab); next.focus();
  });
});

let currentLogoData = null;
let logoRemoved = false;
function renderProfile(store) {
  if (!store) return;
  const form = $('#profileForm');
  form.elements.name.value = store.name || '';
  form.elements.description.value = store.description || '';
  form.elements.logoUrl.value = store.logoUrl || '';
  currentLogoData = store.logoData || null;
  logoRemoved = false;
  $('#profileStoreName').textContent = store.name || 'Sua loja';
  $('#profileVerified').hidden = !store.verified;
  $('#verifiedBadge').hidden = !store.verified;
  const src = safeImageSrc({ image_data: store.logoData, image_url: store.logoUrl });
  const preview = $('#profileLogoPreview');
  preview.innerHTML = src ? `<img class="ph-no-capture" src="${escapeHtml(src)}" alt="">` : '🎮';
  const wrap = $('#logoPreview');
  if (src) { $('#logoPreviewImg').src = src; wrap.hidden = false; }
  else { $('#logoPreviewImg').removeAttribute('src'); wrap.hidden = true; }
}
$('#logoInput').addEventListener('change', async (e) => {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  try {
    currentLogoData = await compressImage(file);
    logoRemoved = false;
    $('#profileForm').elements.logoUrl.value = '';
    $('#logoPreviewImg').src = currentLogoData;
    $('#logoPreview').hidden = false;
    msg('Logo pronta! 📷');
  } catch (err) { msg(err.message || 'Não consegui ler essa imagem.', 'error'); }
  e.target.value = '';
});
$('#removeLogo').addEventListener('click', () => {
  currentLogoData = null; logoRemoved = true;
  $('#profileForm').elements.logoUrl.value = '';
  $('#logoPreview').hidden = true;
});
$('#profileForm').elements.logoUrl.addEventListener('change', (e) => {
  const url = e.target.value.trim();
  if (/^https?:\/\/[^\s"'<>]+$/.test(url)) {
    currentLogoData = null; logoRemoved = false;
    $('#logoPreviewImg').src = url;
    $('#logoPreview').hidden = false;
  }
});
$('#profileForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const d = formData(e.target);
  try {
    const result = await api('/api/store/profile', { method: 'PATCH', body: JSON.stringify({
      name: d.name, description: d.description || '',
      logoData: logoRemoved ? null : currentLogoData,
      logoUrl: String(d.logoUrl || '').trim() || null,
    }) });
    if (storeSettings) storeSettings = { ...storeSettings, ...result.store };
    renderProfile(result.store);
    renderStoreLink();
    msg(result.message);
    refresh();
  } catch (err) { msg(err.message, 'error'); }
});

const verificationLabel = {
  none: 'Sua loja ainda não é verificada.',
  pending: '⏳ Solicitação em análise. Avisamos quando houver decisão.',
  verified: '✓ Sua loja é verificada! O selo já aparece na loja pública.',
  rejected: 'A última solicitação foi recusada. Você pode solicitar de novo.',
};
async function loadVerification() {
  const el = $('#verificationBox');
  if (!el) return;
  try {
    const d = await api('/api/store/verification');
    const canRequest = d.verificationStatus === 'none' || d.verificationStatus === 'rejected';
    el.innerHTML = `
      <p><strong>${escapeHtml(verificationLabel[d.verificationStatus] || d.verificationStatus)}</strong></p>
      ${d.latestRequest ? `<p class="form-hint">Última solicitação: ${escapeHtml(fmtDateTime(d.latestRequest.requestedAt))} · ${escapeHtml(d.latestRequest.status)}</p>` : ''}
      ${canRequest ? '<button type="button" class="btn-primary" id="requestVerification">Solicitar verificação</button>' : ''}`;
    const btn = $('#requestVerification');
    if (btn) btn.addEventListener('click', async () => {
      try {
        const result = await api('/api/store/verification/request', { method: 'POST', body: '{}' });
        msg(result.message); loadVerification();
      } catch (err) { msg(err.message, 'error'); }
    });
  } catch (err) { el.innerHTML = `<p class="section-sub">${escapeHtml(err.message)}</p>`; }
}

$('#deleteAccountForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!confirm('Excluir sua conta e loja? A loja sairá do ar e esta ação não pode ser desfeita.')) return;
  try {
    const d = await api('/api/auth/delete-account', { method: 'POST', body: JSON.stringify(formData(e.target)) });
    analytics.reset();
    msg(d.message);
    setTimeout(() => location.reload(), 900);
  } catch (err) { msg(err.message, 'error'); }
});
$('#changePasswordForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const d = await api('/api/auth/change-password',
      { method: 'POST', body: JSON.stringify(formData(e.target)) });
    e.target.reset();
    msg(d.message);
  } catch (err) { msg(err.message, 'error'); }
});

async function loadSupport() {
  const box = $('#supportBox'); const faq = $('#supportFaq');
  if (!box) return;
  try {
    const { support } = await api('/api/support');
    box.innerHTML = support.configured ? `
      <p><strong>Fale com a gente:</strong></p>
      <div class="row">
        ${support.whatsappUrl ? `<a class="btn-primary btn-link" href="${escapeHtml(support.whatsappUrl)}" target="_blank" rel="noopener">💬 WhatsApp do suporte</a>` : ''}
        ${support.email ? `<a class="btn-ghost btn-link ph-mask" href="mailto:${escapeHtml(support.email)}">✉️ ${escapeHtml(support.email)}</a>` : ''}
      </div>
      <p class="form-hint">Informe o código da sua loja (${escapeHtml(currentStoreCode || 'LL-······')}) para agilizar o atendimento.</p>`
      : `<p><strong>O contato direto do suporte ainda não foi configurado.</strong></p>
         <p class="form-hint">Enquanto isso, confira as perguntas frequentes abaixo e informe o código da sua loja (${escapeHtml(currentStoreCode || 'LL-······')}) em qualquer contato.</p>`;
    faq.innerHTML = (support.faq || []).map((item) => `
      <details class="faq-item"><summary>${escapeHtml(item.q)}</summary><p>${escapeHtml(item.a)}</p></details>`).join('');
  } catch (err) { box.innerHTML = `<p class="section-sub">${escapeHtml(err.message)}</p>`; }
}

/* ----- Carteira e minhas vendas ----- */
async function loadWallet() {
  try {
    const [{ wallet }, { sales }] = await Promise.all([api('/api/wallet'), api('/api/sales')]);
    $('#walletTotal').textContent = brl(wallet.totalSoldCents);
    $('#statWallet').textContent = brl(wallet.totalSoldCents);
    $('#walletToday').textContent = brl(wallet.todayCents);
    $('#wallet7').textContent = brl(wallet.last7DaysCents);
    $('#wallet30').textContent = brl(wallet.last30DaysCents);
    $('#walletPending').textContent = wallet.pendingCount;
    $('#walletPendingNote').textContent = wallet.pendingCount
      ? `Pedidos aguardando confirmação (${brl(wallet.pendingCents)})`
      : 'Pedidos aguardando confirmação';
    const prot = wallet.protected || {};
    $('#walletProtectedAwaiting').textContent = brl(prot.awaitingNetCents);
    $('#walletProtectedAwaitingNote').textContent =
      `A receber líquido (retido aguardando) · ${prot.awaitingCount || 0} pedido(s)${prot.disputedCount ? ` · ${prot.disputedCount} em disputa` : ''}`;
    $('#walletProtectedReady').textContent = brl(prot.releaseReadyNetCents);
    $('#walletProtectedReadyNote').textContent =
      `Liberado para repasse · ${prot.releaseReadyCount || 0} pedido(s)`;
    $('#walletProtectedPaid').textContent = brl(prot.paidOutNetCents);
    $('#walletProtectedPaidNote').textContent =
      `Já repassado para você · ${prot.paidOutCount || 0} pedido(s)`;
    $('#walletProtectedFees').textContent = brl(prot.feesPaidCents);
    $('#walletProtectedNote').textContent = prot.enabled
      ? `Compra protegida ativa · comissão de ${prot.feePercent}% só nas vendas protegidas. Repasse em até 2 dias úteis após a liberação.`
      : `Compra protegida desligada · comissão de ${prot.feePercent ?? 10}% se você ativar em Conta → Pix da loja.`;
    $('#walletTicket').textContent = brl(wallet.averageTicketCents);
    $('#walletTicketNote').textContent = `Ticket médio · ${wallet.salesCount} venda(s) concluída(s)`;
    $('#salesList').innerHTML = sales.length ? sales.map((sale) => `
      <article class="request-card">
        <strong>${escapeHtml(sale.productName)} — ${brl(sale.totalCents)}</strong>
        <span class="ph-mask">Comprador: ${escapeHtml(sale.customerName || '—')}${sale.customerEmail ? ` (${escapeHtml(sale.customerEmail)})` : ''}</span>
        ${sale.paymentMode === 'protected'
          ? `<span>🛡️ ${escapeHtml(sale.protectedStatusLabel || 'Compra protegida')} · você recebe ${brl(sale.sellerNetCents)} · comissão ${brl(sale.feeCents)} (${escapeHtml(sale.feePercent)}%)</span>`
          : ''}
        <small>${escapeHtml(fmtDateTime(sale.soldAt))} · ✅ Entregue</small>
      </article>`).join('')
      : `<div class="empty-state"><span class="empty-icon" aria-hidden="true">👛</span>
           <strong>Nenhuma venda concluída ainda</strong>
           Quando você confirmar um Pix em Pedidos, a venda aparece aqui e entra na carteira.</div>`;
  } catch (err) { msg(err.message, 'error'); }
}

/* ----- Admin: verificações ----- */
async function loadAdminVerifications() {
  const el = $('#adminVerifications');
  if (!el) return;
  try {
    const { verifications } = await api('/api/admin/verifications');
    el.innerHTML = verifications.length ? verifications.map((v) => `
      <article class="request-card">
        <strong>${escapeHtml(v.storeName)} ${v.verificationStatus === 'verified' ? '✓' : ''} — ${escapeHtml(v.status === 'pending' ? '⏳ Aguardando análise' : v.status === 'approved' ? '✅ Aprovada' : '❌ Recusada')}</strong>
        <span class="ph-mask">Dono: ${escapeHtml(v.ownerEmail)} · código ${escapeHtml(v.storeCode || '—')} · /loja/${escapeHtml(v.storeSlug)}</span>
        <small>${escapeHtml(v.productCount)} produto(s) · solicitada em ${escapeHtml(fmtDateTime(v.requestedAt))}${v.decidedAt ? ` · decidida em ${escapeHtml(fmtDateTime(v.decidedAt))}` : ''}</small>
        ${v.status === 'pending' ? `
        <div class="row">
          <button type="button" class="btn-primary" data-verification-decide="approve" data-id="${escapeHtml(v.id)}">Aprovar e dar selo ✓</button>
          <button type="button" class="btn-ghost danger" data-verification-decide="reject" data-id="${escapeHtml(v.id)}">Recusar</button>
        </div>` : ''}
      </article>`).join('')
      : '<p class="section-sub">Nenhuma solicitação de verificação. 🎉</p>';
    el.querySelectorAll('[data-verification-decide]').forEach((btn) =>
      btn.addEventListener('click', async () => {
        try {
          const d = await api(`/api/admin/verifications/${btn.dataset.id}/${btn.dataset.verificationDecide}`,
            { method: 'POST', body: '{}' });
          msg(d.message); loadAdminVerifications(); loadAdminStores();
        } catch (err) { msg(err.message, 'error'); }
      }));
  } catch (err) { el.innerHTML = `<p class="section-sub">${escapeHtml(err.message)}</p>`; }
}


/* ----- Mensagens: chat com compradores ----- */
let currentConversationId = null;
let currentConversationStatus = 'open';
function renderUnreadBadge(count) {
  const badge = $('#unreadBadge');
  const total = Number(count) || 0;
  badge.hidden = total <= 0;
  badge.textContent = total > 99 ? '99+' : String(total);
}
async function loadConversations() {
  const el = $('#conversationsList');
  try {
    const d = await api('/api/messages');
    renderUnreadBadge(d.unreadTotal);
    el.innerHTML = d.conversations.length ? d.conversations.map((c) => `
      <button type="button" class="conversation-item${c.id === currentConversationId ? ' active' : ''}"
        data-conversation="${escapeHtml(c.id)}">
        <span class="conversation-item-head">
          <strong class="ph-mask">${escapeHtml(c.buyerName)}</strong>
          ${c.unread ? `<span class="unread-pill">${escapeHtml(c.unread)}</span>` : ''}
        </span>
        <span class="conversation-preview ph-mask">${c.lastSender === 'seller' ? 'Você: ' : ''}${escapeHtml(c.lastMessage || '')}</span>
        <small>${c.orderId ? `Pedido nº ${escapeHtml(c.orderId)}${c.orderProductName ? ` · ${escapeHtml(c.orderProductName)}` : ''} · ` : ''}${escapeHtml(fmtDateTime(c.lastMessageAt || c.createdAt))}${c.status === 'blocked' ? ' · 🚫 bloqueada' : ''}</small>
      </button>`).join('')
      : `<div class="empty-state"><span class="empty-icon" aria-hidden="true">💬</span>
           <strong>Nenhuma conversa ainda</strong>
           Quando um comprador falar com a sua loja, a conversa aparece aqui.</div>`;
    el.querySelectorAll('[data-conversation]').forEach((btn) =>
      btn.addEventListener('click', () => openConversation(btn.dataset.conversation)));
  } catch (err) { el.innerHTML = `<p class="section-sub">${escapeHtml(err.message)}</p>`; }
}
function renderSellerConversation(c) {
  currentConversationId = c.id;
  currentConversationStatus = c.status;
  $('#conversationBox').hidden = false;
  $('#conversationTitle').textContent =
    `${c.buyerName}${c.orderId ? ` · pedido nº ${c.orderId}` : ''}${c.status === 'blocked' ? ' · 🚫 bloqueada' : ''}`;
  window.LootLojaChat.renderMessages($('#sellerChatMessages'), c.messages, 'seller');
  $('#sellerChatForm').hidden = c.status === 'blocked';
  $('#blockConversation').textContent = c.status === 'blocked' ? 'Desbloquear' : 'Bloquear';
}
async function openConversation(id) {
  try {
    const d = await api(`/api/messages/${id}`);
    renderSellerConversation(d.conversation);
    loadConversations();
  } catch (err) { msg(err.message, 'error'); }
}
$('#refreshConversation').addEventListener('click', () => {
  if (currentConversationId) openConversation(currentConversationId);
  loadConversations();
});
$('#sellerChatForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!currentConversationId) return;
  const form = e.target;
  const message = form.elements.message.value.trim();
  if (!message) return;
  const submit = $('#sellerChatSubmit');
  submit.disabled = true;
  try {
    const d = await api(`/api/messages/${currentConversationId}/messages`,
      { method: 'POST', body: JSON.stringify({ message }) });
    form.reset();
    renderSellerConversation(d.conversation);
    loadConversations();
  } catch (err) { msg(err.message, 'error'); } finally { submit.disabled = false; }
});
$('#blockConversation').addEventListener('click', async () => {
  if (!currentConversationId) return;
  const action = currentConversationStatus === 'blocked' ? 'unblock' : 'block';
  if (action === 'block' && !window.confirm(
    'Bloquear esta conversa? O comprador não consegue mais enviar mensagens.')) return;
  try {
    const d = await api(`/api/messages/${currentConversationId}/${action}`,
      { method: 'POST', body: '{}' });
    msg(d.message);
    openConversation(currentConversationId);
  } catch (err) { msg(err.message, 'error'); }
});

/* ----- Fornecedores: exclusivo do plano Loja (servidor decide) ----- */
const SUPPLIER_TYPE_LABELS = {
  distribuidor: '🏭 Distribuidor/atacado', marketplace: '🛒 Marketplace',
  loja: '🏪 Loja', comparador: '🔎 Comparador', oficial: '✅ Loja oficial',
};
async function loadSuppliers() {
  const el = $('#suppliersBox');
  el.innerHTML = '<p class="section-sub">Carregando fornecedores…</p>';
  try {
    const res = await fetch('/api/suppliers', { headers: { 'Content-Type': 'application/json' } });
    const d = await res.json().catch(() => ({}));
    if (res.status === 403 && d.upgrade) {
      el.innerHTML = `
        <article class="price-card featured suppliers-upsell">
          <p class="featured-tag">Exclusivo do plano Loja</p>
          <h3>🏭 Lista de fornecedores de gift cards</h3>
          <p class="section-sub">Descubra onde comprar gift cards mais barato para revender na sua loja:
            distribuidores e lojas do <strong>Brasil, EUA, Europa e Ásia</strong>, organizados por região,
            com os melhores destacados para você começar pelos mais baratos e confiáveis.</p>
          <ul>
            <li>Fornecedores brasileiros com Pix e suporte em português</li>
            <li>Distribuidores/atacado internacionais para comprar em quantidade</li>
            <li>Destaques ⭐ com o porquê de cada um</li>
          </ul>
          <p class="price">R$ 59,90<small>/mês no plano Loja</small></p>
          <button type="button" class="btn-primary" data-goto="plans">Fazer upgrade para o Loja</button>
        </article>`;
      el.querySelector('[data-goto]').addEventListener('click', () => showSection('plans'));
      return;
    }
    if (!res.ok) throw new Error(d.error || 'Erro inesperado');
    const data = d.suppliers;
    el.innerHTML = `
      <p class="section-sub">${escapeHtml(data.total)} fornecedores · ${escapeHtml(data.highlights)} destaques ⭐.
        ${escapeHtml(data.sourceNote)}</p>
      <p class="chat-safety">⚠️ ${escapeHtml(data.notice)}</p>
      <label class="suppliers-search">Buscar fornecedor
        <input id="supplierSearch" type="search" placeholder="Ex.: xbox, atacado, nuuvem…" autocomplete="off">
      </label>
      <label class="check-field">
        <input type="checkbox" id="supplierHighlightsOnly">
        <span>⭐ Mostrar só os destaques (melhores/mais baratos)</span>
      </label>
      <div id="suppliersList"></div>`;
    const render = () => {
      const query = $('#supplierSearch').value.trim().toLowerCase();
      const onlyHighlights = $('#supplierHighlightsOnly').checked;
      $('#suppliersList').innerHTML = data.categories.map((category) => {
        const visible = category.suppliers.filter((supplier) =>
          (!onlyHighlights || supplier.highlight)
          && (!query || `${supplier.name} ${supplier.note} ${SUPPLIER_TYPE_LABELS[supplier.type] || ''}`
            .toLowerCase().includes(query)));
        if (!visible.length) return '';
        return `
          <h3 class="subsection-title">${escapeHtml(category.name)} (${visible.length})</h3>
          <p class="section-sub">${escapeHtml(category.description)}</p>
          <div class="suppliers-grid">${visible.map((supplier) => `
            <article class="request-card supplier-card${supplier.highlight ? ' is-highlight' : ''}">
              <strong>${supplier.highlight ? '⭐ ' : ''}${escapeHtml(supplier.name)}</strong>
              <span class="chip">${escapeHtml(SUPPLIER_TYPE_LABELS[supplier.type] || supplier.type)}</span>
              ${supplier.note ? `<small>${escapeHtml(supplier.note)}</small>` : ''}
              <a class="btn-ghost btn-link" href="${escapeHtml(supplier.url)}"
                target="_blank" rel="noopener noreferrer nofollow">Abrir site ↗</a>
            </article>`).join('')}</div>`;
      }).join('') || '<p class="section-sub">Nenhum fornecedor encontrado com esse filtro.</p>';
    };
    $('#supplierSearch').addEventListener('input', render);
    $('#supplierHighlightsOnly').addEventListener('change', render);
    render();
  } catch (err) { el.innerHTML = `<p class="section-sub">${escapeHtml(err.message)}</p>`; }
}

/* ----- Admin: denúncias de chat ----- */

/* ----- Admin: compra protegida / repasses ----- */
function protectedAdminCard(o, actionsHtml) {
  return `
    <article class="request-card">
      <strong>${escapeHtml(o.storeName)} · ${escapeHtml(o.productName)} — ${brl(o.totalCents)}</strong>
      <span>${escapeHtml(o.protectedStatusLabel || o.protectedStatus)}</span>
      <span>Vendedor recebe <strong>${brl(o.sellerNetCents)}</strong> · comissão ${brl(o.feeCents)} (${escapeHtml(o.feePercent)}%)</span>
      <span class="ph-mask">Comprador: ${escapeHtml(o.buyerName || '—')}${o.buyerEmail ? ` (${escapeHtml(o.buyerEmail)})` : ''}${o.buyerWhatsapp ? ` · WhatsApp ${escapeHtml(o.buyerWhatsapp)}` : ''}</span>
      <small class="ph-mask">Pedido nº ${escapeHtml(o.id)} · loja ${escapeHtml(o.storeCode || '—')} · txid ${escapeHtml(o.txid || '—')} · ${escapeHtml(fmtDateTime(o.createdAt))}${o.releaseAt ? ` · libera até ${escapeHtml(fmtDateTime(o.releaseAt))}` : ''}</small>
      ${o.payoutPixKey ? `<small class="ph-no-capture">Pix de repasse: <code>${escapeHtml(o.payoutPixKey)}</code> · ${escapeHtml(o.payoutPixReceiverName || '')} · ${escapeHtml(o.payoutPixReceiverCity || '')}
        <button type="button" class="link-btn" data-copy-text="${escapeHtml(o.payoutPixKey)}">Copiar chave</button></small>` : ''}
      ${o.disputeReason ? `<p class="ph-mask"><strong>Motivo da disputa:</strong> ${escapeHtml(o.disputeReason)}</p>` : ''}
      ${o.disputeRefundPixKey ? `<small class="ph-no-capture">Pix de reembolso do comprador: <code>${escapeHtml(o.disputeRefundPixKey)}</code>
        <button type="button" class="link-btn" data-copy-text="${escapeHtml(o.disputeRefundPixKey)}">Copiar chave</button></small>` : ''}
      ${actionsHtml || ''}
    </article>`;
}
async function loadAdminProtected() {
  const el = $('#adminProtected');
  const summaryEl = $('#adminProtectedSummary');
  if (!el) return;
  try {
    const d = await api('/api/admin/protected-orders');
    const t = d.totals || {};
    summaryEl.innerHTML = [
      ['🔒', brl(t.heldGrossCents), `retido (${t.heldCount || 0} pedido(s))`],
      ['🔓', brl(t.toPayoutNetCents), `a repassar (${t.toPayoutCount || 0})`],
      ['🧾', brl(t.feesCollectedCents), 'comissões já retidas'],
      ['🚩', t.disputedCount || 0, 'disputas abertas'],
    ].map(([icon, value, label]) => `
      <article class="stat-card"><p><strong>${escapeHtml(value)}</strong>${icon} ${escapeHtml(label)}</p></article>`).join('');
    const q = d.queues || {};
    const section = (title, list, actions) => `
      <h3 class="subsection-title">${escapeHtml(title)} (${list.length})</h3>
      ${list.length ? list.map((o) => protectedAdminCard(o, actions(o))).join('')
        : '<p class="section-sub">Nada nesta fila. 🎉</p>'}`;
    el.innerHTML =
      section('⏳ Aguardando confirmação do Pix na plataforma', q.awaitingConfirmation || [], (o) => `
        <div class="row">
          <button type="button" class="btn-primary" data-protected-action="confirm-payment" data-id="${escapeHtml(o.id)}">Confirmar Pix e entregar código</button>
          <button type="button" class="btn-ghost danger" data-protected-action="reject-payment" data-id="${escapeHtml(o.id)}">Recusar / cancelar</button>
          <button type="button" class="btn-ghost danger" data-protected-action="refund" data-id="${escapeHtml(o.id)}">Reembolsar comprador</button>
        </div>`)
      + section('🚩 Disputas abertas (repasse congelado)', q.disputes || [], (o) => `
        <div class="row">
          <button type="button" class="btn-primary" data-protected-action="resolve-release" data-id="${escapeHtml(o.id)}">Decidir: liberar repasse</button>
          <button type="button" class="btn-ghost danger" data-protected-action="resolve-refund" data-id="${escapeHtml(o.id)}">Decidir: reembolsar comprador</button>
        </div>`)
      + section('🔓 Liberados para repasse', q.releaseReady || [], (o) => `
        <div class="row">
          <button type="button" class="btn-primary" data-protected-action="mark-payout" data-id="${escapeHtml(o.id)}">Já repassei ${brl(o.sellerNetCents)} — marcar feito</button>
        </div>`)
      + section('🔒 Entregues aguardando comprador (48h)', q.awaitingBuyer || [], () => '')
      + section('✅ Concluídos recentes', q.recentCompleted || [], () => '');
    el.querySelectorAll('[data-copy-text]').forEach((btn) => btn.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(btn.dataset.copyText); msg('Chave Pix copiada! 📋'); }
      catch { msg('Não consegui copiar. Selecione a chave e copie manualmente.', 'error'); }
    }));
    el.querySelectorAll('[data-protected-action]').forEach((btn) => btn.addEventListener('click', async () => {
      const action = btn.dataset.protectedAction;
      const confirms = {
        'confirm-payment': 'O Pix já caiu na conta da plataforma? Ao confirmar, o código é entregue e o valor fica retido.',
        'reject-payment': 'Cancelar este pedido protegido? Nenhum código será entregue.',
        refund: 'Marcar reembolso ao comprador? Faça o Pix de volta antes ou logo depois de marcar.',
        'resolve-release': 'Decidir a disputa a favor da loja e liberar o repasse?',
        'resolve-refund': 'Decidir a disputa a favor do comprador e marcar reembolso? Faça o Pix de volta.',
        'mark-payout': 'Você já fez o Pix de repasse para a chave da loja? Marcar como feito não move dinheiro sozinho.',
      };
      if (!confirm(confirms[action] || 'Confirmar ação?')) return;
      const endpoint = action.startsWith('resolve-') ? 'resolve-dispute' : action;
      const body = action === 'resolve-release' ? { decision: 'release' }
        : action === 'resolve-refund' ? { decision: 'refund' } : {};
      try {
        const result = await api(`/api/admin/protected-orders/${btn.dataset.id}/${endpoint}`,
          { method: 'POST', body: JSON.stringify(body) });
        msg(result.message); loadAdminProtected(); refresh();
      } catch (err) { msg(err.message, 'error'); }
    }));
  } catch (err) {
    summaryEl.innerHTML = '';
    el.innerHTML = `<p class="section-sub">${escapeHtml(err.message)}</p>`;
  }
}

async function loadAdminChatReports() {
  const el = $('#adminChatReports');
  if (!el) return;
  try {
    const { reports } = await api('/api/admin/chat-reports');
    el.innerHTML = reports.length ? reports.map((r) => `
      <article class="request-card">
        <strong>${r.status === 'pending' ? '🚩 Pendente' : '✅ Resolvida'} — ${escapeHtml(r.storeName)}</strong>
        <span class="ph-mask">Loja ${escapeHtml(r.storeCode || '')} · /loja/${escapeHtml(r.storeSlug)} · comprador ${escapeHtml(r.buyerName)} · conversa nº ${escapeHtml(r.conversationId)} (${escapeHtml(r.messageCount)} mensagens${r.conversationStatus === 'blocked' ? ', bloqueada' : ''})</span>
        ${r.reason ? `<small class="ph-mask">Motivo: ${escapeHtml(r.reason)}</small>` : ''}
        <small>Denunciada em ${escapeHtml(fmtDateTime(r.createdAt))}${r.resolvedAt ? ` · resolvida em ${escapeHtml(fmtDateTime(r.resolvedAt))}` : ''}</small>
        ${r.status === 'pending' ? `
        <div class="row">
          <button type="button" class="btn-primary" data-report-resolve="${escapeHtml(r.id)}">Marcar como resolvida</button>
        </div>` : ''}
      </article>`).join('')
      : '<p class="section-sub">Nenhuma denúncia de conversa. 🎉</p>';
    el.querySelectorAll('[data-report-resolve]').forEach((btn) =>
      btn.addEventListener('click', async () => {
        try {
          const d = await api(`/api/admin/chat-reports/${btn.dataset.reportResolve}/resolve`,
            { method: 'POST', body: '{}' });
          msg(d.message); loadAdminChatReports();
        } catch (err) { msg(err.message, 'error'); }
      }));
  } catch (err) { el.innerHTML = `<p class="section-sub">${escapeHtml(err.message)}</p>`; }
}

let landingViewedSent = false;
let signupStartedSent = false;
let pendingLoginEvent = false;
async function refresh() {
  try {
    const me = await api('/api/me');
    analytics.identify(me.user.id, me.store.id);
    if (pendingLoginEvent) {
      pendingLoginEvent = false;
      analytics.capture('login_completed', { store_id: me.store.id, plan: me.subscription.plan });
    }
    $('#auth').hidden = true; $('#panel').hidden = false;
    $('#hello').textContent = `Olá, ${me.user.name} 👋`;
    renderPlanStatus(me.subscription);
    renderStoreCode(me.store.code);
    $('#verifiedBadge').hidden = !me.store.verified;
    $('#securityEmail').textContent = me.user.email;
    $('#securityPlan').textContent = planStatusText(me.subscription);
    $('#featuredHint').textContent = me.featuredLimit === null
      ? '(destaques ilimitados no seu plano)'
      : `(até ${me.featuredLimit} no plano ${me.subscription.planName})`;
    loadWallet();
    $('#mode').textContent = me.paymentMode === 'mock' ? '⚠️ Modo teste'
      : me.paymentMode === 'pix-manual' ? '💚 Pix manual' : `Pagamento: Asaas ${me.paymentMode}`;
    $('#adminNav').hidden = !me.isAdmin;
    renderUnreadBadge(me.unreadMessages);
    if (me.isAdmin) loadAdminRequests();
    loadMyRequests();
    loadSettings();
    loadOrders();
    const { products } = await api('/api/products');
    renderProducts(products);
  } catch {
    $('#auth').hidden = false; $('#panel').hidden = true;
    if (!landingViewedSent) {
      landingViewedSent = true;
      analytics.capture('landing_viewed', { page: 'landing' });
    }
    const health = await api('/health').catch(() => null);
    if (health) $('#mode').textContent = health.paymentMode === 'mock' ? '⚠️ Modo teste'
      : health.paymentMode === 'pix-manual' ? '💚 Pix manual' : '';
  }
}
function markSignupStarted() {
  if (signupStartedSent) return;
  signupStartedSent = true;
  analytics.capture('signup_started', { page: 'landing' });
}
$('#registerForm').addEventListener('focusin', markSignupStarted);
$('#registerForm').addEventListener('submit', async (e) => { e.preventDefault();
  markSignupStarted();
  try {
    const d = await api('/api/auth/register', { method: 'POST', body: JSON.stringify({ ...formData(e.target), acceptedTerms: e.target.acceptedTerms.checked }) });
    analytics.identify(d.user.id, d.store.id);
    analytics.capture('signup_completed', { store_id: d.store.id, plan: 'gratis' });
    msg('Conta criada! Sua loja já está no ar 🎉'); refresh();
  } catch (err) { msg(err.message, 'error'); } });
$('#loginForm').addEventListener('submit', async (e) => { e.preventDefault();
  try {
    await api('/api/auth/login', { method: 'POST', body: JSON.stringify(formData(e.target)) });
    pendingLoginEvent = true; // dispara no refresh, já identificado
    msg('Login feito! Bem-vindo de volta 👋'); refresh();
  } catch (err) { msg(err.message, 'error'); } });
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
  const form = e.target;
  const d = formData(form);
  const priceText = String(d.price).trim();
  const priceCents = Math.round(parseFloat(
    priceText.includes(',') ? priceText.replace(/\./g, '').replace(',', '.') : priceText) * 100);
  if (!Number.isFinite(priceCents) || priceCents < 0) { msg('Preço inválido. Ex.: 19,90', 'error'); return; }
  const category = d.category === '__outra' ? String(d.customCategory || '').trim() : (d.category || '');
  const promoText = String(d.promoPrice || '').trim();
  let promoPriceCents = null; let promoEndsAt = null;
  if (promoText) {
    promoPriceCents = Math.round(parseFloat(
      promoText.includes(',') ? promoText.replace(/\./g, '').replace(',', '.') : promoText) * 100);
    if (!Number.isFinite(promoPriceCents) || promoPriceCents < 0) {
      msg('Preço promocional inválido. Ex.: 14,90', 'error'); return;
    }
    if (promoPriceCents >= priceCents) {
      msg('O preço promocional precisa ser menor que o preço normal.', 'error'); return;
    }
    if (!d.promoEndsAt) { msg('Informe até quando a oferta vale.', 'error'); return; }
    promoEndsAt = new Date(d.promoEndsAt).toISOString();
  }
  const payload = {
    name: d.name, priceCents, description: d.description || '', category,
    imageData: imageRemoved ? null : currentImageData,
    imageUrl: String(d.imageUrl || '').trim() || null,
    featured: Boolean(form.elements.featured.checked),
    promoPriceCents, promoEndsAt,
  };
  try {
    if (editingProductId) {
      await api(`/api/products/${editingProductId}`, { method: 'PATCH', body: JSON.stringify(payload) });
      if (String(d.codes || '').trim()) {
        const added = await api(`/api/products/${editingProductId}/codes`,
          { method: 'POST', body: JSON.stringify({ codes: d.codes }) });
        msg(`Produto atualizado e ${added.added} código(s) adicionado(s) ao estoque ⚡`);
      } else msg('Produto atualizado! ✏️');
    } else {
      const created = await api('/api/products',
        { method: 'POST', body: JSON.stringify({ ...payload, codes: d.codes || '' }) });
      const stock = Number(created.product.stock_available) || 0;
      const knownCategories = ['Roblox', 'Free Fire', 'Fortnite', 'Valorant', 'Minecraft',
        'Gift cards', 'Contas', 'Itens', 'Serviços'];
      analytics.capture('product_created', {
        product_id: created.product.id,
        price_cents: created.product.price_cents,
        category: knownCategories.includes(created.product.category) ? created.product.category : 'outra',
        has_image: Boolean(created.product.image_data || created.product.image_url),
        stock_count: stock,
      });
      msg(stock ? `Produto cadastrado com ${stock} código(s) em estoque 📦⚡` : 'Produto cadastrado! 📦');
    }
    resetProductForm();
    refresh();
  } catch (err) { msg(err.message, 'error'); } });
$$('[data-plan]').forEach((btn) => btn.addEventListener('click', async () => {
  analytics.capture('plan_checkout_started', { plan: btn.dataset.plan });
  try {
    const d = await api('/api/subscription/checkout', { method: 'POST', body: JSON.stringify({ plan: btn.dataset.plan }) });
    if (!d.reused) {
      analytics.capture('payment_request_created', {
        plan: btn.dataset.plan,
        mode: d.mode,
        amount_cents: (d.request && d.request.amountCents)
          || (d.payment && d.payment.amountCents) || undefined,
      });
    }
    msg(d.message);
    if (d.mode === 'pix-manual') { showPixBox(d); loadMyRequests(); } else refresh();
  } catch (err) { msg(err.message, 'error'); } }));
$('#cancelPlan').addEventListener('click', async () => {
  try { const d = await api('/api/subscription/cancel', { method: 'POST', body: '{}' }); msg(d.message); refresh(); }
  catch (err) { msg(err.message, 'error'); } });
async function doLogout() {
  try {
    await api('/api/auth/logout', { method: 'POST', body: '{}' });
    analytics.reset();
    msg('Você saiu. Até logo! 👋'); showSection('overview'); refresh();
  } catch (err) { msg(err.message, 'error'); } }
$('#logout').addEventListener('click', doLogout);
$('#logoutAccount').addEventListener('click', doLogout);
refresh();
