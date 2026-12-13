'use strict';
// Entrypoint serverless da Vercel: toda rota /api/*, /health e /webhooks/*
// cai aqui (ver rewrites no vercel.json) e é atendida pelo mesmo handler do
// servidor local. Os arquivos de public/ são servidos pela CDN da Vercel.
const { handler } = require('../src/server');

module.exports = handler;
