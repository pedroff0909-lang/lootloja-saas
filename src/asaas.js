'use strict';
// Cliente Asaas. Sem ASAAS_API_KEY no ambiente, opera em MOCK local:
// nenhuma cobrança real é criada. Com a chave (sandbox primeiro),
// cria cliente + assinatura mensal via API oficial.
// Docs: https://docs.asaas.com — confira taxas/condições na conta antes de produção.
const crypto = require('node:crypto');

function config() {
  const env = (process.env.ASAAS_ENV || 'sandbox').toLowerCase();
  return {
    apiKey: process.env.ASAAS_API_KEY || '',
    env,
    baseUrl: env === 'production' ? 'https://api.asaas.com/v3' : 'https://api-sandbox.asaas.com/v3',
  };
}
function isMock() { return !config().apiKey; }

async function asaasFetch(pathname, options = {}) {
  const { apiKey, baseUrl } = config();
  const res = await fetch(baseUrl + pathname, {
    ...options,
    headers: { access_token: apiKey, 'Content-Type': 'application/json', ...(options.headers || {}) },
  });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = { raw: text }; }
  if (!res.ok) throw new Error(`Asaas HTTP ${res.status}: ${JSON.stringify(data).slice(0, 300)}`);
  return data;
}

// Cria (ou reaproveita) cliente e assinatura mensal. Retorna ids + cobrança pendente.
async function createSubscription({ store, owner, plan, existingCustomerId }) {
  if (isMock()) {
    const suffix = crypto.randomBytes(6).toString('hex');
    return {
      provider: 'mock',
      customerId: existingCustomerId || `mock_cus_${suffix}`,
      subscriptionId: `mock_sub_${suffix}`,
      paymentId: `mock_pay_${suffix}`,
      invoiceUrl: null,
      pixPayload: `MOCK-PIX-${suffix}`,
      status: 'pending',
    };
  }
  let customerId = existingCustomerId;
  if (!customerId) {
    const customer = await asaasFetch('/customers', {
      method: 'POST',
      body: JSON.stringify({ name: owner.name, email: owner.email, externalReference: `store:${store.id}` }),
    });
    customerId = customer.id;
  }
  const nextDueDate = new Date().toISOString().slice(0, 10);
  const subscription = await asaasFetch('/subscriptions', {
    method: 'POST',
    body: JSON.stringify({
      customer: customerId,
      billingType: 'PIX',
      cycle: 'MONTHLY',
      value: plan.price_cents / 100,
      nextDueDate,
      description: `LootLoja plano ${plan.name} — loja ${store.name}`,
      externalReference: `store:${store.id}:plan:${plan.code}`,
    }),
  });
  // Busca a primeira cobrança gerada para devolver link/Pix ao cliente.
  let payment = null;
  try {
    const list = await asaasFetch(`/subscriptions/${subscription.id}/payments`);
    payment = (list.data && list.data[0]) || null;
  } catch { /* cobrança pode demorar a aparecer; webhook confirma depois */ }
  return {
    provider: 'asaas',
    customerId,
    subscriptionId: subscription.id,
    paymentId: payment ? payment.id : null,
    invoiceUrl: payment ? payment.invoiceUrl : null,
    pixPayload: null,
    status: 'pending',
  };
}

async function cancelSubscription(providerSubscriptionId) {
  if (isMock() || !providerSubscriptionId || providerSubscriptionId.startsWith('mock_')) return { ok: true, mock: true };
  await asaasFetch(`/subscriptions/${providerSubscriptionId}`, { method: 'DELETE' });
  return { ok: true };
}

module.exports = { createSubscription, cancelSubscription, isMock, config };
