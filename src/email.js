'use strict';
// E-mail transacional: sempre grava na outbox primeiro.
// Sem provedor configurado = mock local (fica na outbox, status queued).
// Com RESEND_API_KEY + EMAIL_FROM, envia via Resend e marca sent/failed.
const TEMPLATES = {
  welcome: (d) => ({ subject: 'Bem-vindo ao LootLoja 🎮', body: `Olá, ${d.name}!\n\nSua loja "${d.storeName}" foi criada no plano Grátis.\nCadastre seus primeiros produtos e comece a vender.\n\nEquipe LootLoja` }),
  password_reset: (d) => ({ subject: 'Recuperação de senha do LootLoja', body: `Olá, ${d.name}.\n\nUse o link abaixo em até 15 minutos para criar uma nova senha:\n${d.resetUrl}\n\nO link só funciona uma vez. Se não foi você que pediu, ignore este e-mail: sua senha continua a mesma.` }),
  password_changed: (d) => ({ subject: 'Sua senha do LootLoja foi alterada 🔒', body: `Olá, ${d.name}.\n\nA senha da sua conta no LootLoja foi alterada em ${d.changedAt} (horário de Brasília) e todas as sessões abertas foram encerradas.\n\nSe foi você, não precisa fazer nada: é só entrar com a nova senha.\nSe NÃO foi você, sua conta pode estar em risco. Recupere o acesso agora pela opção "Esqueci minha senha" na tela de entrada e troque a senha de novo. Se não conseguir entrar, fale com o suporte do LootLoja.` }),
  charge_created: (d) => ({ subject: `Cobrança do plano ${d.planName} criada`, body: `Olá!\n\nCriamos a cobrança de ${d.amount} do plano ${d.planName}.\nPague aqui: ${d.invoiceUrl || '(link no painel)'}\n\nAssim que o pagamento confirmar, o plano libera sozinho.` }),
  payment_confirmed: (d) => ({ subject: `Pagamento confirmado — plano ${d.planName} ativo ✅`, body: `Olá!\n\nRecebemos ${d.amount} e o plano ${d.planName} da sua loja já está ativo.\nObrigado por assinar o LootLoja!` }),
  order_created_buyer: (d) => ({ subject: `Pedido recebido — ${d.storeName} 🛒`, body: `Olá, ${d.name}!\n\nRecebemos seu pedido de "${d.productName}" (${d.amount}) na loja ${d.storeName}.\nPague via Pix com o código da página do pedido e aguarde a loja confirmar o pagamento.\n\nAcompanhe seu pedido aqui:\n${d.trackingUrl}\n\nGuarde esse link: é por ele que você recebe o código do produto.` }),
  order_created_seller: (d) => ({ subject: `Novo pedido na sua loja 🛒 ${d.amount}`, body: `Você recebeu um novo pedido na loja ${d.storeName}:\n\nProduto: ${d.productName}\nComprador: ${d.buyerName} (${d.buyerEmail})\nValor: ${d.amount}\nIdentificação Pix (txid): ${d.txid}\n\nConfira o Pix na sua conta e, quando o dinheiro cair, confirme o pedido no painel do LootLoja para entregar o código automaticamente.` }),
  order_delivered: (d) => ({ subject: `Seu código chegou! ✅ ${d.storeName}`, body: `Olá, ${d.name}!\n\nPagamento confirmado. Aqui está o código do seu pedido "${d.productName}" na loja ${d.storeName}:\n\n${d.code}\n\nVocê também pode ver o código na página do pedido:\n${d.trackingUrl}\n\nObrigado pela compra!` }),
  order_canceled: (d) => ({ subject: `Pedido cancelado — ${d.storeName}`, body: `Olá, ${d.name}.\n\nSeu pedido de "${d.productName}" na loja ${d.storeName} foi cancelado.\nSe você já pagou via Pix, fale com a loja para combinar o reembolso.` }),
  payment_overdue: (d) => ({ subject: 'Pagamento atrasado do LootLoja', body: `Olá!\n\nA cobrança do plano ${d.planName} venceu. Você tem alguns dias de tolerância para pagar sem perder os recursos.\nRegularize aqui: ${d.invoiceUrl || '(link no painel)'}` }),
  plan_activated: (d) => ({ subject: `Plano ${d.planName} ativado na sua loja ✅`, body: `Olá!\n\nO plano ${d.planName} da loja "${d.storeName}" foi ativado por ${d.days} dia(s), válido até ${d.periodEnd}.\nConfira no painel do LootLoja.\n\nEquipe LootLoja` }),
  plan_deactivated: (d) => ({ subject: 'Sua loja voltou para o plano Grátis', body: `Olá!\n\nA loja "${d.storeName}" voltou para o plano Grátis. Seus produtos continuam cadastrados; valem os limites do plano Grátis.\nSe isso foi um engano, fale com o suporte informando o código da sua loja: ${d.storeCode}.\n\nEquipe LootLoja` }),
};

async function queueEmail(db, { storeId = null, to, template, data = {} }) {
  const make = TEMPLATES[template];
  if (!make) throw new Error(`template desconhecido: ${template}`);
  const { subject, body } = make(data);
  const info = await db.run(
    'INSERT INTO email_outbox(store_id,to_email,template,subject,body,provider) VALUES (?,?,?,?,?,?) RETURNING id',
    storeId, to, template, subject, body, process.env.RESEND_API_KEY ? 'resend' : 'mock');
  const id = Number(info.lastInsertRowid);
  if (process.env.RESEND_API_KEY && process.env.EMAIL_FROM) {
    try {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: process.env.EMAIL_FROM, to: [to], subject, text: body }),
      });
      if (!res.ok) throw new Error(`Resend HTTP ${res.status}`);
      await db.run('UPDATE email_outbox SET status=?, sent_at=? WHERE id=?', 'sent', new Date().toISOString(), id);
    } catch (err) {
      await db.run('UPDATE email_outbox SET status=?, error=? WHERE id=?', 'failed', String(err.message || err), id);
    }
  }
  return id;
}
module.exports = { queueEmail, TEMPLATES };
