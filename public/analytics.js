'use strict';
/*
 * PostHog do LootLoja — carregamento leve e privacidade primeiro.
 *
 * - A chave pública (phc_...) vem de GET /api/public-config, que lê
 *   POSTHOG_KEY/POSTHOG_HOST das variáveis de ambiente. Sem chave, este
 *   arquivo não injeta script externo nenhum e o app funciona igual.
 * - Com chave, carrega o posthog-js oficial de forma assíncrona a partir
 *   do CDN do PostHog (us-assets/eu-assets.i.posthog.com/static/array.js),
 *   sem bloquear a página e sem dependência no servidor.
 * - Eventos chamados antes do SDK carregar ficam numa fila local.
 * - Privacidade/LGPD: autocapture e pageview automáticos DESLIGADOS (só
 *   eventos manuais do funil), todos os inputs mascarados na gravação de
 *   sessão, elementos .ph-mask/[data-ph-mask] mascarados, elementos
 *   .ph-no-capture/[data-ph-no-capture] fora da gravação, Do Not Track
 *   respeitado e um before_send que remove token de pedido/chat/reset, e-mails
 *   e qualquer propriedade sensível antes de enviar.
 */
(function () {
  var queue = [];
  var state = 'waiting-consent'; // waiting-consent | loading | ready | disabled
  var started = false;
  var identifiedId = null;

  function doNotTrack() {
    var value = navigator.doNotTrack || window.doNotTrack || navigator.msDoNotTrack;
    return value === '1' || value === 'yes' || value === true;
  }

  var SENSITIVE_KEY = /(pass(word)?|token|secret|pix|br_?code|copia|delivered_?code|stock_?code|code$|email|e-mail|whatsapp|phone|telefone|cpf|cnpj|name$|nome)/i;
  var EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;

  function sanitizeString(value) {
    return String(value)
      // Token de acompanhamento do pedido nunca sai do navegador.
      .replace(/\/(pedido|chat)\/[A-Za-z0-9_-]+/g, '/$1/[redacted]')
      // Query/hash podem carregar token de reset e outros dados: fora.
      .replace(/([?&](?:reset|token|access_token|password|email|pix|code)=)[^&#\s]*/gi, '$1[redacted]')
      .replace(EMAIL_RE, '[email redacted]')
      .slice(0, 500);
  }

  function sanitizeUrl(value) {
    var text = sanitizeString(value);
    try {
      var url = new URL(text, window.location.origin);
      // Mantém só origem + caminho (já sem token de pedido). Sem query/hash.
      return url.origin + url.pathname.replace(/\/(pedido|chat)\/[^/]+/g, '/$1/[redacted]');
    } catch (e) {
      return text.split(/[?#]/)[0];
    }
  }

  // Última barreira antes do envio: vale para evento manual, exceção
  // automática e qualquer propriedade que o SDK adicione sozinho
  // ($current_url, $pathname, $referrer, $exception_message etc.).
  function beforeSend(event) {
    if (!event || typeof event !== 'object') return event;
    var dropKeys = {
      $elements_chain: true, $el_text: true, $input_value: true,
      // Stack/frames de exceção podem carregar variáveis locais sensíveis.
      $exception_list: true, $exception_stack_trace_raw: true, $stacktrace: true,
    };
    function clean(value, key) {
      if (typeof value === 'string') {
        if (/url|pathname|referrer|href/i.test(key || '')) return sanitizeUrl(value);
        return sanitizeString(value);
      }
      if (Array.isArray(value)) return value.map(function (item) { return clean(item, key); });
      if (value && typeof value === 'object') {
        var out = {};
        Object.keys(value).forEach(function (k) {
          if (dropKeys[k] || SENSITIVE_KEY.test(k)) return;
          out[k] = clean(value[k], k);
        });
        return out;
      }
      return value;
    }
    var copy = {};
    Object.keys(event).forEach(function (k) {
      // $set/$set_once passam pela mesma limpeza (store_id fica; e-mail sai).
      copy[k] = clean(event[k], k);
    });
    return copy;
  }

  // Propriedades de evento: só primitivos curtos, sem chave sensível e sem
  // valor com cara de e-mail. Nome/descrição/código nunca entram aqui.
  function cleanProperties(properties) {
    var out = {};
    if (!properties || typeof properties !== 'object') return out;
    Object.keys(properties).forEach(function (key) {
      if (!/^[a-z][a-z0-9_]*$/.test(key) || SENSITIVE_KEY.test(key)) return;
      var value = properties[key];
      if (typeof value === 'number' && Number.isFinite(value)) out[key] = value;
      else if (typeof value === 'boolean') out[key] = value;
      else if (typeof value === 'string' && value && !EMAIL_RE.test(value)) {
        EMAIL_RE.lastIndex = 0;
        out[key] = sanitizeString(value).slice(0, 120);
      }
      EMAIL_RE.lastIndex = 0;
    });
    return out;
  }

  function flushQueue() {
    var pending = queue;
    queue = [];
    if (state !== 'ready' || !window.posthog) return;
    pending.forEach(function (item) {
      try {
        if (item.type === 'capture') window.posthog.capture(item.event, item.properties);
        else if (item.type === 'identify') window.posthog.identify(item.distinctId, item.properties);
        else if (item.type === 'reset') window.posthog.reset();
      } catch (e) { /* analytics nunca quebra o app */ }
    });
  }

  function enqueue(item) {
    if (state === 'disabled' || state === 'waiting-consent') { if (state === 'waiting-consent') queue.push(item); return; }
    queue.push(item);
    if (state === 'ready') flushQueue();
  }

  window.LootLojaAnalytics = {
    capture: function (event, properties) {
      if (!/^[a-z][a-z0-9_]*$/.test(String(event || ''))) return;
      enqueue({ type: 'capture', event: event, properties: cleanProperties(properties) });
    },
    // Só ID interno (user_<id>) + store_id. Nunca e-mail/nome.
    identify: function (userId, storeId) {
      var distinctId = 'user_' + Number(userId);
      if (!Number.isFinite(Number(userId)) || identifiedId === distinctId) return;
      identifiedId = distinctId;
      enqueue({
        type: 'identify',
        distinctId: distinctId,
        properties: cleanProperties({ store_id: Number(storeId) || undefined }),
      });
    },
    reset: function () {
      identifiedId = null;
      enqueue({ type: 'reset' });
    },
  };

  function consentAccepted() {
    try { return window.localStorage.getItem('lootloja_analytics_consent_v1') === 'accepted'; }
    catch (e) { return false; }
  }
  function disableAnalytics() {
    state = 'disabled';
    queue = [];
    try {
      if (window.posthog && window.posthog.opt_out_capturing) window.posthog.opt_out_capturing();
      if (window.posthog && window.posthog.stopSessionRecording) window.posthog.stopSessionRecording();
      if (window.posthog && window.posthog.reset) window.posthog.reset();
    } catch (e) { /* revogação nunca quebra o app */ }
    try {
      Object.keys(window.localStorage || {}).forEach(function (key) {
        if (/^ph_|posthog/i.test(key)) window.localStorage.removeItem(key);
      });
    } catch (e) { /* storage indisponível */ }
  }
  window.addEventListener('lootloja-consent-changed', function (event) {
    var value = event && event.detail && event.detail.value;
    if (value === 'accepted') startAnalytics();
    else disableAnalytics();
  });
  if (doNotTrack()) { state = 'disabled'; queue = []; return; }
  if (!consentAccepted()) return; // banner do consent.js decide; nada é buscado/carregado antes
  startAnalytics();
  function startAnalytics() {
  if (started || doNotTrack()) return;
  started = true;
  state = 'loading';
  fetch('/api/public-config', { credentials: 'same-origin', cache: 'no-store' })
    .then(function (res) { return res.ok ? res.json() : null; })
    .then(function (data) {
      var config = data && data.analytics;
      var hosts = {
        'https://us.i.posthog.com': 'https://us.posthog.com',
        'https://eu.i.posthog.com': 'https://eu.posthog.com',
      };
      if (!config || !/^phc_[A-Za-z0-9_-]+$/.test(String(config.key || ''))
        || !hosts[config.host]) {
        state = 'disabled';
        queue = [];
        return;
      }

      // Snippet oficial do PostHog (stub assíncrono): define window.posthog
      // com fila própria e injeta o SDK do CDN oficial sem bloquear a página.
      !(function (t, e) {
        var o, n, p, r;
        e.__SV || (window.posthog = e, e._i = [], e.init = function (i, s, a) {
          function g(t, e) {
            var o = e.split('.');
            2 == o.length && (t = t[o[0]], e = o[1]);
            t[e] = function () { t.push([e].concat(Array.prototype.slice.call(arguments, 0))); };
          }
          (p = t.createElement('script')).type = 'text/javascript';
          p.crossOrigin = 'anonymous';
          p.async = !0;
          p.src = s.api_host.replace('.i.posthog.com', '-assets.i.posthog.com') + '/static/array.js';
          (r = t.getElementsByTagName('script')[0]).parentNode.insertBefore(p, r);
          var u = e;
          for (void 0 !== a ? u = e[a] = [] : a = 'posthog', u.people = u.people || [],
            Object.defineProperty(u, 'toString', {
              configurable: !0, enumerable: !0, writable: !0,
              value: function (t) {
                var e = 'posthog';
                return 'posthog' !== a && (e += '.' + a), t || (e += ' (stub)'), e;
              },
            }),
            Object.defineProperty(u.people, 'toString', {
              configurable: !0, enumerable: !0, writable: !0,
              value: function () { return u.toString(1) + '.people (stub)'; },
            }),
            o = ('init capture register register_once register_for_session unregister '
              + 'unregister_for_session getFeatureFlag getFeatureFlagResult isFeatureEnabled '
              + 'reloadFeatureFlags updateEarlyAccessFeatureEnrollment getEarlyAccessFeatures '
              + 'on onFeatureFlags onSessionId getSurveys getActiveMatchingSurveys renderSurvey '
              + 'canRenderSurvey getNextSurveyStep identify setPersonProperties group resetGroups '
              + 'setPersonPropertiesForFlags resetPersonPropertiesForFlags setGroupPropertiesForFlags '
              + 'resetGroupPropertiesForFlags reset get_distinct_id getGroups get_session_id '
              + 'get_session_replay_url alias set_config startSessionRecording stopSessionRecording '
              + 'sessionRecordingStarted captureException loadToolbar get_property '
              + 'getSessionProperty createPersonProfile opt_in_capturing opt_out_capturing '
              + 'has_opted_in_capturing has_opted_out_capturing clear_opt_in_out_capturing debug').split(' '),
            n = 0; n < o.length; n++) g(u, o[n]);
          e._i.push([i, s, a]);
        }, e.__SV = 1);
      })(document, window.posthog || []);

      window.posthog.init(config.key, {
        api_host: config.host,
        ui_host: hosts[config.host],
        // Só eventos manuais do funil: nada de clique/pageview automático
        // capturando texto, URL com token ou valor de formulário.
        autocapture: false,
        capture_pageview: false,
        capture_pageleave: false,
        capture_dead_clicks: false,
        capture_heatmaps: false,
        capture_performance: false,
        enable_recording_console_log: false,
        disable_surveys: true,
        mask_all_text: true,
        mask_personal_data_properties: true,
        custom_personal_data_properties: ['reset', 'token', 'access_token', 'email', 'password', 'pix', 'code'],
        person_profiles: 'identified_only',
        persistence: 'localStorage',
        respect_dnt: true,
        // Erros do navegador (sem custo extra no plano grátis).
        capture_exceptions: true,
        session_recording: {
          maskAllInputs: true,
          maskTextSelector: '.ph-mask, [data-ph-mask]',
          blockClass: 'ph-no-capture',
          blockSelector: '.ph-no-capture, [data-ph-no-capture]',
          recordCrossOriginIframes: false,
          recordBody: false,
          recordHeaders: false,
          captureCanvas: { recordCanvas: false },
          // Rede da gravação não captura URL/headers/corpo (a API devolve
          // código entregue, chave Pix e e-mails): descarta tudo.
          maskCapturedNetworkRequestFn: function () { return null; },
        },
        before_send: beforeSend,
      });

      state = 'ready';
      flushQueue();
    })
    .catch(function () {
      // Sem config ou sem rede: segue sem analytics, sem quebrar a página.
      state = 'disabled';
      queue = [];
    });
  }
})();
