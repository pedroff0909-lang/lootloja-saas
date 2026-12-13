'use strict';
/*
 * Renderização compartilhada do chat (loja pública, pedido, /chat e painel).
 * Segurança: texto sempre escapado; só links http/https viram clicáveis,
 * com rel="noopener noreferrer nofollow" e target="_blank".
 * As mensagens levam ph-mask: conteúdo do chat nunca aparece na gravação
 * de sessão do PostHog.
 */
(function () {
  var escapeHtml = function (v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  };
  function linkify(text) {
    return escapeHtml(text).replace(/https?:\/\/[^\s<]+/g, function (raw) {
      var url = raw;
      var trail = '';
      while (/[.,;:!?)]$/.test(url)) { trail = url.slice(-1) + trail; url = url.slice(0, -1); }
      if (!/^https?:\/\/[^\s"'<>]+$/.test(url)) return raw;
      return '<a href="' + url + '" target="_blank" rel="noopener noreferrer nofollow">'
        + url + '</a>' + trail;
    });
  }
  function fmtTime(value) {
    var date = new Date(value);
    return Number.isNaN(date.getTime()) ? '' : date.toLocaleString('pt-BR', {
      day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit',
    });
  }
  // me: 'buyer' | 'seller' — define de que lado a bolha fica.
  function renderMessages(el, messages, me) {
    if (!el) return;
    el.innerHTML = messages && messages.length ? messages.map(function (m) {
      var mine = m.sender === me;
      return '<div class="chat-bubble-row ' + (mine ? 'mine' : 'theirs') + '">'
        + '<div class="chat-bubble ph-mask">'
        + '<p>' + linkify(m.body).replace(/\n/g, '<br>') + '</p>'
        + '<small>' + escapeHtml(fmtTime(m.createdAt)) + '</small>'
        + '</div></div>';
    }).join('')
      : '<p class="section-sub chat-empty">Nenhuma mensagem ainda. Escreva a primeira! 💬</p>';
    el.scrollTop = el.scrollHeight;
  }
  window.LootLojaChat = { renderMessages: renderMessages, linkify: linkify, escapeHtml: escapeHtml };
})();
