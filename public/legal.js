'use strict';
(function () {
  var path = window.location.pathname.replace(/\/$/, '');
  var titles = {
    '/privacidade': 'Política de Privacidade — LootLoja',
    '/termos': 'Termos de Uso — LootLoja',
    '/reembolso': 'Política de Reembolso — LootLoja',
  };
  var anchors = { '/privacidade': 'privacidade', '/termos': 'termos', '/reembolso': 'reembolso' };
  if (titles[path]) document.title = titles[path];
  fetch('/api/public-config', { credentials: 'same-origin', cache: 'no-store' })
    .then(function (res) { return res.ok ? res.json() : null; })
    .then(function (data) {
      var legal = data && data.legal;
      if (!legal) return;
      document.querySelectorAll('[data-legal-version]').forEach(function (el) { el.textContent = legal.version; });
      if (legal.operatorName) {
        document.querySelectorAll('[data-legal-operator]').forEach(function (el) { el.textContent = legal.operatorName; });
      }
      if (legal.operatorId) {
        document.querySelectorAll('[data-legal-operator-id]').forEach(function (el) { el.textContent = legal.operatorId; });
        document.querySelectorAll('[data-legal-operator-id-wrap]').forEach(function (el) { el.hidden = false; });
      }
      if (legal.contactEmail) {
        document.querySelectorAll('[data-legal-contact]').forEach(function (el) {
          el.textContent = legal.contactEmail;
          el.href = 'mailto:' + legal.contactEmail;
        });
      }
    })
    .catch(function () { /* texto padrão honesto continua na página */ })
    .finally(function () {
      var anchor = anchors[path];
      if (anchor) {
        var el = document.getElementById(anchor);
        if (el) el.scrollIntoView();
      }
    });
})();
