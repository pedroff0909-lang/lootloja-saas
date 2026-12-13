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
async function api(path, options = {}) {
  const res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...options });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Erro inesperado');
  return data;
}

const token = decodeURIComponent(location.pathname.replace(/^\/chat\//, '').replace(/\/$/, ''));
let pollTimer = null;

function renderConversation(c) {
  document.title = `Conversa com ${c.store.name} — LootLoja`;
  $('#chatTitle').textContent = `💬 ${c.store.name}${c.store.verified ? ' ✓' : ''}`;
  const back = $('#backToStore');
  back.hidden = false;
  back.href = `/loja/${encodeURIComponent(c.store.slug)}`;
  back.textContent = `Voltar para ${c.store.name}`;
  window.LootLojaChat.renderMessages($('#chatMessages'), c.messages, 'buyer');
  const blocked = c.status === 'blocked';
  $('#chatForm').hidden = blocked;
  if (blocked) msg('Esta conversa foi encerrada pela loja.', 'error');
}

async function loadChat(silent = false) {
  try {
    const d = await api(`/api/public/chat/${encodeURIComponent(token)}`);
    renderConversation(d.conversation);
    if (!silent) msg('Conversa atualizada.');
  } catch (err) {
    $('#chatTitle').textContent = 'Conversa não encontrada';
    $('#chatMessages').innerHTML = '';
    $('#chatForm').hidden = true;
    if (!silent) msg(err.message, 'error');
  }
  clearTimeout(pollTimer);
  pollTimer = setTimeout(() => loadChat(true), 15000);
}

$('#chatForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.target;
  const message = form.elements.message.value.trim();
  if (!message) return;
  const submit = $('#chatSubmit');
  submit.disabled = true;
  try {
    const d = await api(`/api/public/chat/${encodeURIComponent(token)}/messages`, {
      method: 'POST', body: JSON.stringify({ message }),
    });
    form.reset();
    renderConversation(d.conversation);
  } catch (err) { msg(err.message, 'error'); } finally { submit.disabled = false; }
});
$('#refreshChat').addEventListener('click', () => loadChat());
$('#reportChat').addEventListener('click', async () => {
  const reason = window.prompt(
    'Denunciar esta conversa para a equipe do LootLoja? Conte rapidamente o motivo (opcional):');
  if (reason === null) return;
  try {
    const d = await api(`/api/public/chat/${encodeURIComponent(token)}/report`, {
      method: 'POST', body: JSON.stringify({ reason: reason || '' }),
    });
    msg(d.message);
  } catch (err) { msg(err.message, 'error'); }
});
loadChat(true);
