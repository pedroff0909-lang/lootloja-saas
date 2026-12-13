'use strict';
/* Rodapé legal + consentimento de analytics (LGPD).
 * PostHog só carrega com aceite explícito. Recusar não bloqueia o site.
 * O cookie de sessão é essencial e separado desta escolha. */
(function () {
  var KEY = 'lootloja_analytics_consent_v1';
  function stored() {
    try { return window.localStorage.getItem(KEY); } catch (e) { return null; }
  }
  function save(value) {
    try { window.localStorage.setItem(KEY, value); } catch (e) { /* sem storage: vale só nesta página */ }
    window.dispatchEvent(new CustomEvent('lootloja-consent-changed', { detail: { value: value } }));
  }
  window.LootLojaConsent = {
    value: stored,
    accepted: function () { return stored() === 'accepted'; },
    open: function () { showBanner(true); },
  };

  function ensureSkipLink() {
    var main = document.querySelector('main');
    if (!main || document.querySelector('.skip-link')) return;
    if (!main.id) main.id = 'conteudo';
    var link = document.createElement('a');
    link.className = 'skip-link';
    link.href = '#' + main.id;
    link.textContent = 'Pular para o conteúdo';
    document.body.insertBefore(link, document.body.firstChild);
  }
  function ensureFooter() {
    if (document.querySelector('.site-footer')) return;
    var footer = document.createElement('footer');
    footer.className = 'site-footer';
    footer.innerHTML = '<nav aria-label="Links legais">'
      + '<a href="/privacidade">Privacidade</a>'
      + '<a href="/termos">Termos de Uso</a>'
      + '<a href="/reembolso">Reembolso</a>'
      + '<button type="button" data-open-consent>Privacidade e cookies</button>'
      + '</nav><p>LootLoja — venda com descrição verdadeira e imagens que você tem direito de usar.</p>';
    document.body.appendChild(footer);
    footer.querySelector('[data-open-consent]').addEventListener('click', function () { showBanner(true); });
  }
  function hideBanner() {
    var banner = document.querySelector('.cookie-banner');
    if (banner) banner.remove();
  }
  function showBanner(force) {
    if (!force && stored()) return;
    hideBanner();
    var banner = document.createElement('section');
    banner.className = 'cookie-banner';
    banner.setAttribute('role', 'region');
    banner.setAttribute('aria-label', 'Consentimento de cookies e analytics');
    banner.innerHTML = '<div><strong>Sua privacidade</strong>'
      + '<p>Usamos cookie essencial para manter o login. Com seu aceite, também usamos o PostHog para entender o uso do site, com senhas, Pix e códigos mascarados. Recusar não impede usar o LootLoja. '
      + '<a href="/privacidade">Ler a Política de Privacidade</a>.</p></div>'
      + '<div class="cookie-actions">'
      + '<button type="button" class="btn-ghost" data-consent="rejected">Recusar analytics</button>'
      + '<button type="button" class="btn-primary" data-consent="accepted">Aceitar analytics</button>'
      + '</div>';
    document.body.appendChild(banner);
    banner.querySelectorAll('[data-consent]').forEach(function (button) {
      button.addEventListener('click', function () {
        save(button.dataset.consent);
        hideBanner();
      });
    });
    if (force) {
      var first = banner.querySelector('[data-consent="rejected"]');
      if (first) first.focus();
    }
  }
  function init() { ensureSkipLink(); ensureFooter(); showBanner(false); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
