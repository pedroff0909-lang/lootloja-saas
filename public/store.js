'use strict';
const $ = (s) => document.querySelector(s);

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
// Analytics (PostHog): sem chave, no-op. Sem nome/e-mail/WhatsApp/chave Pix.
const analytics = window.LootLojaAnalytics || { capture() {}, identify() {}, reset() {} };

async function api(path, options = {}) {
  const res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...options });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Erro inesperado');
  return data;
}

// Só renderiza imagem que passa na mesma validação do servidor.
const safeImageSrc = (p) => {
  if (p.imageData && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(p.imageData)) return p.imageData;
  if (p.imageUrl && /^https?:\/\/[^\s"'<>]+$/.test(p.imageUrl)) return p.imageUrl;
  return null;
};

const slug = decodeURIComponent(location.pathname.replace(/^\/loja\//, '').replace(/\/$/, ''));
let storeInfo = null;
let productsCache = [];
let selectedProduct = null;

function renderProducts() {
  const query = $('#searchInput').value.trim().toLowerCase();
  const category = $('#categoryFilter').value;
  const visible = productsCache.filter((p) =>
    (!category || p.category === category)
    && (!query || `${p.name} ${p.description || ''} ${p.category || ''}`.toLowerCase().includes(query)));
  $('#storeProducts').innerHTML = visible.length ? visible.map((p) => {
    const src = safeImageSrc(p);
    const stock = Number(p.stockAvailable) || 0;
    const canBuy = storeInfo.pixConfigured && stock > 0;
    return `
    <li class="product-card store-card">
      ${src
        ? `<img class="product-photo ph-no-capture" src="${escapeHtml(src)}" alt="Foto de ${escapeHtml(p.name)}" loading="lazy">`
        : '<span class="product-photo placeholder" aria-hidden="true">🎁</span>'}
      <div class="product-info">
        <div class="product-head">
          <strong>${escapeHtml(p.name)}</strong>
          <span class="product-price">${brl(p.priceCents)}</span>
        </div>
        <div class="product-tags">
          ${p.category ? `<span class="chip">${escapeHtml(p.category)}</span>` : ''}
          ${stock > 0
            ? `<span class="chip stock-chip">⚡ ${stock} em estoque</span>`
            : '<span class="chip paused-chip">Esgotado</span>'}
        </div>
        ${p.description ? `<p class="product-desc">${escapeHtml(p.description)}</p>` : ''}
        <button type="button" class="btn-primary buy-btn" data-buy="${escapeHtml(p.id)}" ${canBuy ? '' : 'disabled'}>
          ${stock <= 0 ? 'Esgotado' : storeInfo.pixConfigured ? 'Comprar via Pix' : 'Compra indisponível'}
        </button>
      </div>
    </li>`;
  }).join('')
    : `<li class="empty-state"><span class="empty-icon" aria-hidden="true">🔍</span>
         <strong>Nenhum produto encontrado</strong>
         Tente outra busca ou categoria.</li>`;
  $('#storeProducts').querySelectorAll('[data-buy]').forEach((btn) =>
    btn.addEventListener('click', () => startCheckout(btn.dataset.buy)));
}

function startCheckout(productId) {
  selectedProduct = productsCache.find((p) => String(p.id) === String(productId));
  if (!selectedProduct) return;
  $('#checkoutTitle').textContent = `Comprar: ${selectedProduct.name}`;
  $('#checkoutSub').textContent = `${brl(selectedProduct.priceCents)} · pagamento via Pix direto para ${storeInfo.name}.`;
  $('#orderPixBox').innerHTML = '';
  $('#checkoutForm').hidden = false;
  $('#checkoutBox').hidden = false;
  $('#checkoutBox').scrollIntoView({ behavior: 'smooth', block: 'start' });
  analytics.capture('checkout_started', {
    store_slug: slug, product_id: selectedProduct.id,
    price_cents: selectedProduct.priceCents,
  });
  $('#checkoutForm').elements.name.focus();
}
$('#checkoutCancel').addEventListener('click', () => {
  $('#checkoutBox').hidden = true;
  selectedProduct = null;
});
$('#searchInput').addEventListener('input', renderProducts);
$('#categoryFilter').addEventListener('change', renderProducts);

$('#checkoutForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!selectedProduct) return;
  const form = e.target;
  const data = Object.fromEntries(new FormData(form).entries());
  const submit = $('#checkoutSubmit');
  submit.disabled = true;
  try {
    const d = await api(`/api/public/stores/${encodeURIComponent(slug)}/orders`, {
      method: 'POST',
      body: JSON.stringify({ productId: selectedProduct.id, ...data }),
    });
    form.hidden = true;
    const o = d.order;
    analytics.capture('order_created', {
      store_slug: slug, product_id: selectedProduct.id, order_id: o.id,
      total_cents: o.totalCents, status: o.status,
    });
    // qrSvg é gerado pelo servidor a partir do BR Code; o restante é escapado.
    $('#orderPixBox').innerHTML = `
      <div class="pix-box">
        <h3>Pague via Pix — ${brl(o.totalCents)}</h3>
        <p class="section-sub">Escaneie o QR Code ou copie o código abaixo. O pagamento vai direto para a loja
          <strong>${escapeHtml(o.store.name)}</strong>. Assim que a loja confirmar que o Pix caiu, o código do produto
          aparece na página do seu pedido.</p>
        <div class="pix-qr">${o.qrSvg || ''}</div>
        <label>Chave Pix da loja
          <input readonly value="${escapeHtml(o.pixKey || '')}">
        </label>
        <label>Código Pix copia-e-cola
          <textarea readonly rows="3">${escapeHtml(o.brCode || '')}</textarea>
        </label>
        <button type="button" class="btn-primary" id="copyOrderPix">Copiar código Pix</button>
        <p class="form-hint ph-mask">Recebedor: ${escapeHtml(o.receiverName || '')} · Identificação (txid): ${escapeHtml(o.txid || '')}</p>
        <a class="btn-ghost btn-link" href="/pedido/${encodeURIComponent(d.accessToken)}">Acompanhar meu pedido →</a>
        <p class="form-hint">⚠️ Guarde o link do pedido: é lá que você recebe o código. Não feche esta página sem salvar.</p>
      </div>`;
    $('#copyOrderPix').addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(o.brCode); msg('Código Pix copiado! Cole no app do seu banco 📋'); }
      catch { msg('Não consegui copiar automaticamente. Selecione o código e copie manualmente.', 'error'); }
    });
    msg(d.message);
    $('#orderPixBox').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (err) {
    msg(err.message, 'error');
  } finally {
    submit.disabled = false;
  }
});

async function loadStore() {
  try {
    const d = await api(`/api/public/stores/${encodeURIComponent(slug)}`);
    storeInfo = d.store;
    productsCache = d.products;
    document.title = `${storeInfo.name} — LootLoja`;
    $('#storeName').textContent = storeInfo.name;
    $('#pixWarning').hidden = storeInfo.pixConfigured;
    analytics.capture('store_viewed', {
      store_slug: storeInfo.slug, product_count: productsCache.length,
      pix_configured: storeInfo.pixConfigured,
    });
    const categories = [...new Set(productsCache.map((p) => p.category).filter(Boolean))].sort();
    $('#categoryFilter').innerHTML = '<option value="">Todas</option>'
      + categories.map((c) => `<option>${escapeHtml(c)}</option>`).join('');
    if (!productsCache.length) {
      $('#storeProducts').innerHTML = `<li class="empty-state"><span class="empty-icon" aria-hidden="true">🕹️</span>
        <strong>Esta loja ainda não tem produtos</strong>Volte em breve!</li>`;
      return;
    }
    renderProducts();
  } catch (err) {
    $('#storeName').textContent = 'Loja não encontrada';
    $('#storeProducts').innerHTML = `<li class="empty-state"><span class="empty-icon" aria-hidden="true">🔍</span>
      <strong>${escapeHtml(err.message)}</strong>Confira se o link da loja está completo.</li>`;
  }
}
loadStore();
