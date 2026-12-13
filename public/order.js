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

async function api(path, options = {}) {
  const res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...options });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Erro inesperado');
  return data;
}

const token = decodeURIComponent(location.pathname.replace(/^\/pedido\//, '').replace(/\/$/, ''));
const statusInfo = {
  pending: { icon: '⏳', title: 'Aguardando confirmação do Pix',
    text: 'Se você já pagou, aguarde a loja conferir o Pix e confirmar. O código aparece aqui automaticamente depois da confirmação — esta página atualiza sozinha.' },
  paid: { icon: '💚', title: 'Pagamento confirmado',
    text: 'A loja confirmou seu pagamento. O código aparece aqui assim que a entrega for concluída.' },
  delivered: { icon: '✅', title: 'Pedido entregue!',
    text: 'Aqui está o código do seu produto. Guarde ele em um lugar seguro.' },
  canceled: { icon: '❌', title: 'Pedido cancelado',
    text: 'Este pedido foi cancelado pela loja. Se você já pagou via Pix, fale com a loja para combinar o reembolso.' },
  refunded: { icon: '↩️', title: 'Pedido reembolsado',
    text: 'Este pedido foi reembolsado. Se tiver dúvidas, fale com a loja.' },
};
let pollTimer = null;

const protectedInfo = {
  awaiting_platform_confirmation: { icon: '🛡️', title: 'Compra protegida — aguardando a plataforma',
    text: 'Pague o Pix para o LootLoja. O valor fica retido: a plataforma confere o pagamento, entrega o código aqui e o vendedor só recebe depois da sua confirmação (ou 48h sem disputa).' },
  delivered_awaiting_confirmation: { icon: '✅', title: 'Código entregue — confira se funcionou',
    text: 'Teste o código. Se funcionou, toque em "Recebi e funcionou" para liberar o repasse. Se deu problema, abra uma disputa antes da liberação automática em 48h.' },
  disputed: { icon: '🚩', title: 'Disputa aberta — repasse congelado',
    text: 'A plataforma vai analisar o caso. O vendedor não recebe enquanto a disputa estiver aberta. Use o chat abaixo se precisar falar com a loja.' },
  release_ready: { icon: '🔓', title: 'Compra protegida liberada',
    text: 'O valor foi liberado para repasse ao vendedor. Obrigado por confirmar!' },
  paid_out: { icon: '💚', title: 'Compra protegida concluída',
    text: 'O repasse ao vendedor já foi feito. Obrigado pela compra!' },
  refunded: { icon: '↩️', title: 'Compra protegida reembolsada',
    text: 'O reembolso foi marcado pela plataforma. Confira sua conta Pix.' },
  canceled: { icon: '❌', title: 'Pedido protegido cancelado',
    text: 'Este pedido foi cancelado pela plataforma e nenhum código foi entregue. Se você já pagou, fale com o suporte.' },
};
function renderOrder(o) {
  const info = (o.protected && protectedInfo[o.protected.status])
    || statusInfo[o.status] || statusInfo.pending;
  document.title = `Pedido — ${o.store.name} · LootLoja`;
  $('#orderTitle').textContent = `${info.icon} ${info.title}`;
  const back = $('#backToStore');
  back.hidden = false;
  back.href = `/loja/${encodeURIComponent(o.store.slug)}`;
  back.textContent = `Voltar para ${o.store.name}`;
  $('#orderBody').innerHTML = `
    <p class="section-sub">${escapeHtml(info.text)}</p>
    <article class="request-card">
      <strong>${escapeHtml(o.product.name)} — ${brl(o.totalCents)}</strong>
      <span>Loja: ${escapeHtml(o.store.name)}</span>
      <small class="ph-mask">Pedido nº ${escapeHtml(o.id)} · txid ${escapeHtml(o.txid || '—')} · ${escapeHtml(new Date(o.createdAt).toLocaleString('pt-BR'))}</small>
      ${o.protected ? `<small>🛡️ ${escapeHtml(o.protected.statusLabel)}${o.protected.releaseAt && o.protected.status === 'delivered_awaiting_confirmation' ? ` · liberação automática em ${escapeHtml(new Date(o.protected.releaseAt).toLocaleString('pt-BR'))} sem disputa` : ''}</small>` : ''}
    </article>
    ${o.protected && o.protected.canConfirm ? `
      <div class="protected-actions">
        <button type="button" class="btn-primary" id="confirmReceipt">✅ Recebi e funcionou</button>
        <button type="button" class="btn-ghost danger" id="openDispute">🚩 Deu problema — abrir disputa</button>
        <form id="disputeForm" class="product-form" hidden>
          <label>O que aconteceu? *
            <textarea name="reason" rows="3" maxlength="1000" required placeholder="Ex.: o código veio inválido / já usado / não chegou o que comprei"></textarea>
          </label>
          <label>Sua chave Pix para reembolso (opcional, ajuda se a disputa for procedente)
            <input name="refundPixKey" maxlength="77" autocomplete="off" placeholder="E-mail, CPF, celular +55… ou chave aleatória">
          </label>
          <label class="hp-field" aria-hidden="true">Site
            <input name="website" tabindex="-1" autocomplete="off">
          </label>
          <button class="btn-primary">Enviar disputa e congelar repasse</button>
        </form>
      </div>` : ''}
    ${o.status === 'delivered' && o.deliveredCode ? `
      <div class="delivered-code ph-no-capture">
        <span>Seu código</span>
        <code>${escapeHtml(o.deliveredCode)}</code>
        <button type="button" class="btn-primary" id="copyCode">Copiar código</button>
      </div>` : ''}
    ${o.status === 'pending' && o.brCode ? `
      <div class="pix-box ph-no-capture">
        <h3>Pague via Pix — ${brl(o.totalCents)}</h3>
        <p class="section-sub">Ainda não pagou? Escaneie o QR Code ou copie o código abaixo.</p>
        <div class="pix-qr">${o.qrSvg || ''}</div>
        <label>${o.paymentMode === 'protected' ? 'Chave Pix do LootLoja (compra protegida)' : 'Chave Pix da loja'}
          <input readonly value="${escapeHtml(o.pixKey || '')}">
        </label>
        <label>Código Pix copia-e-cola
          <textarea readonly rows="3">${escapeHtml(o.brCode)}</textarea>
        </label>
        <button type="button" class="btn-primary" id="copyOrderPix">Copiar código Pix</button>
        <p class="form-hint ph-mask">Recebedor: ${escapeHtml(o.receiverName || '')} · Identificação (txid): ${escapeHtml(o.txid || '')}</p>
      </div>` : ''}`;
  const copyCode = $('#copyCode');
  if (copyCode) copyCode.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(o.deliveredCode); msg('Código copiado! 📋'); }
    catch { msg('Não consegui copiar automaticamente. Selecione o código e copie manualmente.', 'error'); }
  });
  const copyPix = $('#copyOrderPix');
  if (copyPix) copyPix.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(o.brCode); msg('Código Pix copiado! Cole no app do seu banco 📋'); }
    catch { msg('Não consegui copiar automaticamente. Selecione o código e copie manualmente.', 'error'); }
  });
  const confirmBtn = $('#confirmReceipt');
  if (confirmBtn) confirmBtn.addEventListener('click', async () => {
    if (!confirm('O código funcionou? Ao confirmar, o valor é liberado para repasse ao vendedor.')) return;
    confirmBtn.disabled = true;
    try {
      const d = await api(`/api/public/orders/${encodeURIComponent(token)}/confirm-receipt`,
        { method: 'POST', body: '{}' });
      msg(d.message); renderOrder(d.order);
    } catch (err) { msg(err.message, 'error'); confirmBtn.disabled = false; }
  });
  const disputeBtn = $('#openDispute');
  if (disputeBtn) disputeBtn.addEventListener('click', () => {
    $('#disputeForm').hidden = false;
    $('#disputeForm').elements.reason.focus();
  });
  const disputeForm = $('#disputeForm');
  if (disputeForm) disputeForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(e.target).entries());
    try {
      const d = await api(`/api/public/orders/${encodeURIComponent(token)}/dispute`,
        { method: 'POST', body: JSON.stringify(data) });
      const analytics = window.LootLojaAnalytics || { capture() {} };
      analytics.capture('dispute_opened', { order_id: o.id, store_slug: o.store.slug });
      msg(d.message); renderOrder(d.order);
    } catch (err) { msg(err.message, 'error'); }
  });
  // Enquanto aguarda, atualiza sozinho para o código aparecer sem recarregar.
  clearTimeout(pollTimer);
  if (o.status === 'pending' || o.status === 'paid'
    || (o.protected && o.protected.status === 'delivered_awaiting_confirmation')) {
    pollTimer = setTimeout(() => loadOrder(true), 10000);
  }
}

async function loadOrder(silent = false) {
  try {
    const d = await api(`/api/public/orders/${encodeURIComponent(token)}`);
    renderOrder(d.order);
    if (!silent) msg('Status atualizado.');
  } catch (err) {
    $('#orderTitle').textContent = 'Pedido não encontrado';
    $('#orderBody').innerHTML = `<p class="section-sub">${escapeHtml(err.message)}</p>`;
    if (!silent) msg(err.message, 'error');
  }
}
$('#refreshOrder').addEventListener('click', () => loadOrder());
loadOrder(true);

/* Chat com a loja sobre este pedido: usa o token do pedido, sem cadastro.
   Atualiza junto com o polling do status. */
let orderChatStarted = false;
function renderOrderChat(conversation) {
  const box = $('#orderChatMessages');
  if (!conversation) { box.hidden = true; return; }
  box.hidden = false;
  window.LootLojaChat.renderMessages(box, conversation.messages, 'buyer');
  $('#orderChatForm').hidden = conversation.status === 'blocked';
}
async function loadOrderChat() {
  try {
    const d = await api(`/api/public/orders/${encodeURIComponent(token)}/chat`);
    renderOrderChat(d.conversation);
  } catch { /* chat é opcional; o pedido segue normal */ }
}
$('#orderChatForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.target;
  const data = Object.fromEntries(new FormData(form).entries());
  const submit = $('#orderChatSubmit');
  submit.disabled = true;
  try {
    const d = await api(`/api/public/orders/${encodeURIComponent(token)}/chat`, {
      method: 'POST', body: JSON.stringify(data),
    });
    if (!orderChatStarted) {
      orderChatStarted = true;
      const analytics = window.LootLojaAnalytics || { capture() {} };
      analytics.capture('chat_started', { source: 'order' });
    }
    form.reset();
    renderOrderChat(d.conversation);
    msg('Mensagem enviada para a loja 💬');
  } catch (err) { msg(err.message, 'error'); } finally { submit.disabled = false; }
});
loadOrderChat();
setInterval(loadOrderChat, 15000);
