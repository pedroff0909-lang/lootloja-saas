'use strict';
// Pix manual (Nubank) — ponte enquanto a conta Asaas não sai.
//
// Não há API/webhook: o app gera a cobrança (BR Code copia-e-cola + QR),
// o vendedor paga para a chave Pix do Pedro e envia o comprovante, e o
// Pedro confere no app do banco e aprova no painel (ADMIN_EMAILS).
//
// Configuração por variáveis de ambiente:
//   PIX_KEY            chave Pix de quem recebe (obrigatória p/ ativar)
//   PIX_RECEIVER_NAME  nome de quem recebe (como aparece no banco)
//   PIX_RECEIVER_CITY  cidade de quem recebe
//   ADMIN_EMAILS       e-mails (vírgula) que podem aprovar/recusar
const qrcode = require('qrcode-generator');

function config() {
  return {
    key: String(process.env.PIX_KEY || '').trim(),
    receiverName: String(process.env.PIX_RECEIVER_NAME || 'LootLoja').trim(),
    receiverCity: String(process.env.PIX_RECEIVER_CITY || 'SAO PAULO').trim(),
    adminEmails: String(process.env.ADMIN_EMAILS || '')
      .split(',').map((e) => e.trim().toLowerCase()).filter(Boolean),
  };
}
function isConfigured() { return Boolean(config().key); }
function isAdmin(email) {
  return config().adminEmails.includes(String(email || '').trim().toLowerCase());
}

// BR Code (EMV): campos TLV "id + tamanho(2) + valor".
function tlv(id, value) {
  const v = String(value);
  return `${id}${String(v.length).padStart(2, '0')}${v}`;
}
// Nome/cidade no BR Code: sem acento, maiúsculas, limites do padrão Pix
// (nome até 25, cidade até 15 caracteres).
function normalize(text, max) {
  return String(text || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim()
    .toUpperCase().slice(0, max) || 'LOOTLOJA';
}
// CRC16-CCITT (0xFFFF), exigido no fim do BR Code.
function crc16(payload) {
  let crc = 0xffff;
  for (let i = 0; i < payload.length; i++) {
    crc ^= payload.charCodeAt(i) << 8;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) : (crc << 1);
      crc &= 0xffff;
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

function buildBrCode({ key, receiverName, receiverCity, amountCents, txid }) {
  const merchantAccount = tlv('00', 'br.gov.bcb.pix') + tlv('01', key);
  const amount = (amountCents / 100).toFixed(2);
  const payload = [
    tlv('00', '01'),               // formato do payload
    tlv('26', merchantAccount),    // conta Pix
    tlv('52', '0000'),             // categoria do recebedor
    tlv('53', '986'),              // moeda BRL
    tlv('54', amount),             // valor
    tlv('58', 'BR'),               // país
    tlv('59', normalize(receiverName, 25)),
    tlv('60', normalize(receiverCity, 15)),
    tlv('62', tlv('05', txid)),    // txid (identifica a solicitação)
    '6304',                        // CRC16 a seguir
  ].join('');
  return payload + crc16(payload);
}

// QR Code em SVG gerado no servidor (sem CDN, leve p/ serverless).
function qrSvg(text) {
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  const count = qr.getModuleCount();
  const margin = 2;
  const size = count + margin * 2;
  let path = '';
  for (let row = 0; row < count; row++) {
    for (let col = 0; col < count; col++) {
      if (qr.isDark(row, col)) path += `M${col + margin} ${row + margin}h1v1h-1z`;
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" role="img" aria-label="QR Code Pix">`
    + `<rect width="${size}" height="${size}" fill="#fff"/><path d="${path}" fill="#000"/></svg>`;
}

// Valida e normaliza uma chave Pix informada pelo vendedor.
// Aceita: e-mail, CPF (11 dígitos), CNPJ (14), celular (+55...) e EVP (UUID).
// Nunca aceita espaços/controle nem chave longa demais para o BR Code.
function validatePixKey(value) {
  const raw = String(value || '').trim();
  if (!raw) return { key: null };
  if (raw.length > 77 || /[\s\u0000-\u001f\u007f]/.test(raw)) {
    return { error: 'Chave Pix inválida. Confira e tente de novo.' };
  }
  if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(raw)) return { key: raw.toLowerCase() };
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw)) {
    return { key: raw.toLowerCase() };
  }
  const digits = raw.replace(/\D/g, '');
  // Celular com DDI: +5511999999999 (12/13 dígitos começando com 55).
  if (raw.startsWith('+')) {
    if (/^\+55\d{10,11}$/.test(raw)) return { key: raw };
    return { error: 'Chave Pix de celular inválida. Use o formato +5511999999999.' };
  }
  // CPF/CNPJ formatados ou só dígitos.
  if (/^[\d.\-/]+$/.test(raw) && (digits.length === 11 || digits.length === 14)) {
    // 11 dígitos pode ser CPF ou celular com DDD; como chave Pix, o banco
    // diferencia pelo cadastro — mantemos só os dígitos (forma do CPF).
    return { key: digits };
  }
  return { error: 'Chave Pix inválida. Use e-mail, CPF, CNPJ, celular (+55...) ou chave aleatória.' };
}

module.exports = { config, isConfigured, isAdmin, buildBrCode, qrSvg, crc16, validatePixKey };
