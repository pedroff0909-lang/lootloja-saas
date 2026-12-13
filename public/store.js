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

/* Favoritos: só no navegador do comprador (localStorage), sem cadastro. */
const favoritesKey = `lootloja:favorites:${slug}`;
let favoritesOnly = false;
function loadFavorites() {
  try {
    const parsed = JSON.parse(localStorage.getItem(favoritesKey) || '[]');
    return new Set(Array.isArray(parsed) ? parsed.map(String) : []);
  } catch { return new Set(); }
}
let favorites = loadFavorites();
function saveFavorites() {
  try { localStorage.setItem(favoritesKey, JSON.stringify([...favorites])); } catch { /* navegador sem storage */ }
  $('#favoritesCount').textContent = favorites.size;
}
function toggleFavorite(productId) {
  const id = String(productId);
  if (favorites.has(id)) {
    favorites.delete(id);
    analytics.capture('favorite_removed', { store_slug: slug, product_id: Number(productId) });
    msg('Removido dos favoritos.');
  } else {
    favorites.add(id);
    analytics.capture('favorite_added', { store_slug: slug, product_id: Number(productId) });
    msg('Salvo nos favoritos ♡');
  }
  saveFavorites();
  renderProducts();
}
$('#favoritesToggle').addEventListener('click', () => {
  favoritesOnly = !favoritesOnly;
  $('#favoritesToggle').setAttribute('aria-pressed', String(favoritesOnly));
  $('#favoritesToggle').classList.toggle('active-toggle', favoritesOnly);
  renderProducts();
});

function promoCountdown(endsAt) {
  const ms = new Date(endsAt).getTime() - Date.now();
  if (ms <= 0) return 'terminando…';
  const totalMinutes = Math.floor(ms / 60000);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return `termina em ${days}d ${hours}h`;
  if (hours > 0) return `termina em ${hours}h ${minutes}min`;
  return `termina em ${Math.max(1, minutes)}min`;
}
function productCard(p) {
  const src = safeImageSrc(p);
  const stock = Number(p.stockAvailable) || 0;
  const canBuy = storeInfo.pixConfigured && stock > 0;
  const isFavorite = favorites.has(String(p.id));
  return `
  <li class="product-card store-card" data-product-card="${escapeHtml(p.id)}">
    ${src
      ? `<img class="product-photo ph-no-capture" src="${escapeHtml(src)}" alt="Foto de ${escapeHtml(p.name)}" loading="lazy">`
      : '<span class="product-photo placeholder" aria-hidden="true">🎁</span>'}
    <button type="button" class="favorite-btn${isFavorite ? ' is-favorite' : ''}"
      data-favorite="${escapeHtml(p.id)}" aria-pressed="${isFavorite}"
      aria-label="${isFavorite ? 'Remover dos favoritos' : 'Salvar nos favoritos'}: ${escapeHtml(p.name)}">${isFavorite ? '♥' : '♡'}</button>
    <div class="product-info">
      <div class="product-head">
        <strong>${escapeHtml(p.name)}</strong>
        <span class="product-price">${p.isPromo
          ? `<s class="old-price">${brl(p.originalPriceCents)}</s> ${brl(p.priceCents)}`
          : brl(p.priceCents)}</span>
      </div>
      <div class="product-tags">
        ${p.featured ? '<span class="chip featured-chip">⭐ Destaque</span>' : ''}
        ${p.isPromo ? `<span class="chip promo-chip">🔥 Oferta do dia · <span data-promo-countdown="${escapeHtml(p.promoEndsAt)}">${escapeHtml(promoCountdown(p.promoEndsAt))}</span></span>` : ''}
        ${p.category ? `<span class="chip">${escapeHtml(p.category)}</span>` : ''}
        ${stock > 0
          ? `<span class="chip stock-chip">⚡ ${stock} em estoque</span>`
          : '<span class="chip paused-chip">Esgotado</span>'}
        ${storeInfo.protectedPurchase ? '<span class="chip featured-chip">🛡️ Compra protegida</span>' : ''}
        ${Number(p.viewsCount) ? `<span class="chip">👁 ${escapeHtml(p.viewsCount)}</span>` : ''}
      </div>
      ${p.description ? `<p class="product-desc">${escapeHtml(p.description)}</p>` : ''}
      <button type="button" class="btn-primary buy-btn" data-buy="${escapeHtml(p.id)}" ${canBuy ? '' : 'disabled'}>
        ${stock <= 0 ? 'Esgotado' : storeInfo.pixConfigured ? 'Comprar via Pix' : 'Compra indisponível'}
      </button>
    </div>
  </li>`;
}
function sortProducts(list) {
  const sort = $('#sortFilter').value;
  const byIdDesc = (a, b) => b.id - a.id;
  const sorted = [...list];
  if (sort === 'recent') sorted.sort(byIdDesc);
  else if (sort === 'views') sorted.sort((a, b) => b.viewsCount - a.viewsCount || byIdDesc(a, b));
  else if (sort === 'price_asc') sorted.sort((a, b) => a.priceCents - b.priceCents || byIdDesc(a, b));
  else if (sort === 'price_desc') sorted.sort((a, b) => b.priceCents - a.priceCents || byIdDesc(a, b));
  else sorted.sort((a, b) => Number(b.featured) - Number(a.featured) || byIdDesc(a, b));
  return sorted;
}
/* Visualização ("mais buscados"): conta quando o card aparece na tela, uma
   vez por visita; o servidor ainda deduplica por IP por 1 hora. */
const viewedThisVisit = new Set();
let viewObserver = null;
function trackProductViews(root) {
  const cards = root.querySelectorAll('[data-product-card]');
  const send = (productId) => {
    if (viewedThisVisit.has(String(productId))) return;
    viewedThisVisit.add(String(productId));
    api(`/api/public/stores/${encodeURIComponent(slug)}/products/${productId}/view`,
      { method: 'POST', body: '{}' })
      .then((d) => {
        const product = productsCache.find((x) => String(x.id) === String(productId));
        if (product && d.viewsCount !== undefined) product.viewsCount = d.viewsCount;
        if (d.counted) {
          analytics.capture('product_viewed', { store_slug: slug, product_id: Number(productId) });
        }
      })
      .catch(() => { /* contador é opcional; a loja segue normal */ });
  };
  if (!('IntersectionObserver' in window)) { cards.forEach((c) => send(c.dataset.productCard)); return; }
  if (!viewObserver) {
    viewObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          send(entry.target.dataset.productCard);
          viewObserver.unobserve(entry.target);
        }
      }
    }, { threshold: 0.4 });
  }
  cards.forEach((c) => viewObserver.observe(c));
}
function bindCards(root) {
  root.querySelectorAll('[data-buy]').forEach((btn) =>
    btn.addEventListener('click', () => startCheckout(btn.dataset.buy)));
  root.querySelectorAll('[data-favorite]').forEach((btn) =>
    btn.addEventListener('click', () => toggleFavorite(btn.dataset.favorite)));
  trackProductViews(root);
}
function renderProducts() {
  const query = $('#searchInput').value.trim().toLowerCase();
  const category = $('#categoryFilter').value;
  const visible = sortProducts(productsCache.filter((p) =>
    (!favoritesOnly || favorites.has(String(p.id)))
    && (!category || p.category === category)
    && (!query || `${p.name} ${p.description || ''} ${p.category || ''}`.toLowerCase().includes(query))));
  const filtering = favoritesOnly || Boolean(query) || Boolean(category);
  const highlights = filtering ? [] : sortProducts(productsCache.filter((p) => p.featured));
  const highlightsSection = $('#highlightsSection');
  highlightsSection.hidden = !highlights.length;
  if (highlights.length) {
    $('#highlightProducts').innerHTML = highlights.map(productCard).join('');
    bindCards($('#highlightProducts'));
  }
  $('#storeProducts').innerHTML = visible.length ? visible.map(productCard).join('')
    : `<li class="empty-state"><span class="empty-icon" aria-hidden="true">${favoritesOnly ? '♡' : '🔍'}</span>
         <strong>${favoritesOnly ? 'Nenhum favorito ainda' : 'Nenhum produto encontrado'}</strong>
         ${favoritesOnly ? 'Toque no coração de um produto para salvar aqui.' : 'Tente outra busca ou categoria.'}</li>`;
  bindCards($('#storeProducts'));
}
/* Contagem regressiva das ofertas, atualizada a cada minuto. */
setInterval(() => {
  document.querySelectorAll('[data-promo-countdown]').forEach((el) => {
    el.textContent = promoCountdown(el.dataset.promoCountdown);
  });
}, 60000);

function startCheckout(productId) {
  selectedProduct = productsCache.find((p) => String(p.id) === String(productId));
  if (!selectedProduct) return;
  $('#checkoutTitle').textContent = `Comprar: ${selectedProduct.name}`;
  $('#checkoutSub').textContent = storeInfo.protectedPurchase
    ? `${brl(selectedProduct.priceCents)} · 🛡️ compra protegida: você paga para o LootLoja, o valor fica retido até confirmar que funcionou (ou 48h sem disputa) e só depois o vendedor recebe.`
    : `${brl(selectedProduct.priceCents)} · pagamento via Pix direto para ${storeInfo.name}.`;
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
$('#sortFilter').addEventListener('change', renderProducts);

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
    analytics.capture(o.paymentMode === 'protected' ? 'protected_order_created' : 'order_created', {
      store_slug: slug, product_id: selectedProduct.id, order_id: o.id,
      total_cents: o.totalCents, status: o.status,
    });
    // qrSvg é gerado pelo servidor a partir do BR Code; o restante é escapado.
    $('#orderPixBox').innerHTML = `
      <div class="pix-box">
        <h3>Pague via Pix — ${brl(o.totalCents)}</h3>
        <p class="section-sub">${o.paymentMode === 'protected'
          ? `Escaneie o QR Code ou copie o código abaixo. 🛡️ <strong>Compra protegida:</strong> o pagamento vai para o <strong>LootLoja</strong> e fica retido. A plataforma confirma, entrega o código e o vendedor só recebe depois que você confirmar que funcionou (ou 48h sem disputa).`
          : `Escaneie o QR Code ou copie o código abaixo. O pagamento vai direto para a loja
          <strong>${escapeHtml(o.store.name)}</strong>. Assim que a loja confirmar que o Pix caiu, o código do produto
          aparece na página do seu pedido.`}</p>
        <div class="pix-qr">${o.qrSvg || ''}</div>
        <label>${o.paymentMode === 'protected' ? 'Chave Pix do LootLoja (compra protegida)' : 'Chave Pix da loja'}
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
    $('#storeVerified').hidden = !storeInfo.verified;
    const logoSrc = safeImageSrc({ imageData: storeInfo.logoData, imageUrl: storeInfo.logoUrl });
    if (logoSrc) {
      $('#storeLogo').innerHTML = `<img src="${escapeHtml(logoSrc)}" alt="Logo de ${escapeHtml(storeInfo.name)}">`;
      $('#storeLogo').hidden = false;
    }
    if (storeInfo.description) {
      $('#storeDescription').textContent = storeInfo.description;
      $('#storeDescription').hidden = false;
    }
    saveFavorites();
    $('#pixWarning').hidden = storeInfo.pixConfigured;
    const protectedWarning = $('#protectedInfo');
    if (protectedWarning) protectedWarning.hidden = !storeInfo.protectedPurchase;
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

/* Chat com a loja: abre conversa sem cadastro e entrega o link /chat/<token>
   para o comprador voltar. O token também fica salvo neste navegador. */
const chatTokenKey = `lootloja:chat:${slug}`;
function showChatOpened(token) {
  const box = $('#chatOpened');
  box.hidden = false;
  box.innerHTML = `
    <div class="pix-box">
      <h3>Mensagem enviada! 💬</h3>
      <p class="section-sub">A loja responde nesta conversa. Guarde o link abaixo para voltar e ver a resposta — não compartilhe, quem tiver o link lê a conversa.</p>
      <label>Link da sua conversa
        <input readonly value="${escapeHtml(location.origin + '/chat/' + token)}">
      </label>
      <div class="row">
        <a class="btn-primary btn-link" href="/chat/${encodeURIComponent(token)}">Abrir conversa →</a>
        <button type="button" class="btn-ghost" id="copyChatLink">Copiar link</button>
      </div>
    </div>`;
  $('#copyChatLink').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(`${location.origin}/chat/${token}`); msg('Link da conversa copiado! 📋'); }
    catch { msg('Não consegui copiar automaticamente. Selecione o link e copie manualmente.', 'error'); }
  });
}
try {
  const savedChatToken = localStorage.getItem(chatTokenKey);
  if (savedChatToken) showChatOpened(savedChatToken);
} catch { /* navegador sem storage */ }
$('#chatOpenForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.target;
  const data = Object.fromEntries(new FormData(form).entries());
  const submit = $('#chatOpenSubmit');
  submit.disabled = true;
  try {
    const d = await api(`/api/public/stores/${encodeURIComponent(slug)}/chat`, {
      method: 'POST', body: JSON.stringify(data),
    });
    analytics.capture('chat_started', { store_slug: slug, source: 'store' });
    try { localStorage.setItem(chatTokenKey, d.accessToken); } catch { /* sem storage */ }
    form.hidden = true;
    showChatOpened(d.accessToken);
    msg(d.message);
    $('#chatOpened').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (err) { msg(err.message, 'error'); } finally { submit.disabled = false; }
});
