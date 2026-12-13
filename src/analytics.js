'use strict';
// Configuração pública do PostHog.
//
// POSTHOG_KEY é a "Project API Key" (phc_...), pública por design: ela vai
// para o navegador para o posthog-js enviar eventos. Não é segredo e não
// dá acesso de leitura ao projeto. Nenhuma outra variável/segredo é exposto
// pelo endpoint que usa esta função.
//
// Sem POSTHOG_KEY (ou com chave fora do formato phc_...), retorna null e o
// navegador não carrega script externo nenhum — o app funciona como antes.
const POSTHOG_HOSTS = {
  'https://us.i.posthog.com': 'https://us.posthog.com',
  'https://eu.i.posthog.com': 'https://eu.posthog.com',
};

function posthogConfig(env = process.env) {
  const key = String(env.POSTHOG_KEY || '').trim();
  if (!/^phc_[A-Za-z0-9_-]+$/.test(key)) return null;

  // Só os hosts oficiais de ingestão (US/EU). Um POSTHOG_HOST inválido ou
  // desconhecido cai para o padrão US em vez de virar origem de script.
  const requestedHost = String(env.POSTHOG_HOST || '').trim().replace(/\/+$/, '');
  const host = Object.prototype.hasOwnProperty.call(POSTHOG_HOSTS, requestedHost)
    ? requestedHost
    : 'https://us.i.posthog.com';

  return { provider: 'posthog', key, host, uiHost: POSTHOG_HOSTS[host] };
}

module.exports = { posthogConfig };
