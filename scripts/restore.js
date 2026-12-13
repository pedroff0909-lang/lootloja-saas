'use strict';
// Restaura um backup para um destino (padrão: banco atual, guardando cópia do anterior).
// Uso: node scripts/restore.js backups/arquivo.db [destino.db]
// IMPORTANTE: pare o servidor antes de restaurar sobre o banco em uso.
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { DB_PATH, DATABASE_URL } = require('../src/db');
if (DATABASE_URL) {
  console.error('DATABASE_URL definida: o banco é Postgres (Supabase/Neon). Backup/restauração de arquivo SQLite não se aplica — use o backup do provedor ou pg_dump/pg_restore com a connection string.');
  process.exit(1);
}

const src = process.argv[2];
const dest = process.argv[3] || DB_PATH;
if (!src || !fs.existsSync(src)) { console.error('Informe um arquivo de backup existente.'); process.exit(1); }
const check = new DatabaseSync(src, { readOnly: true });
const integrity = check.prepare('PRAGMA integrity_check').get().integrity_check;
const counts = {};
for (const t of ['users', 'stores', 'products', 'orders', 'subscriptions']) {
  counts[t] = check.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get().c;
}
check.close();
if (integrity !== 'ok') { console.error('Backup corrompido, restauração cancelada.'); process.exit(1); }
fs.mkdirSync(path.dirname(dest), { recursive: true });
if (fs.existsSync(dest) && path.resolve(dest) !== path.resolve(src)) {
  fs.copyFileSync(dest, `${dest}.antes-da-restauracao-${Date.now()}`);
}
fs.copyFileSync(src, dest);
for (const suffix of ['-wal', '-shm']) { try { fs.unlinkSync(dest + suffix); } catch { /* sem wal */ } }
console.log(JSON.stringify({ ok: true, restoredFrom: src, restoredTo: dest, counts }));
