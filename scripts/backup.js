'use strict';
// Backup consistente do SQLite via VACUUM INTO (não copia arquivo "no meio" de uma escrita).
// Uso: node scripts/backup.js [destino.db]   (padrão: backups/lootloja-AAAA-MM-DD-HHMMSS.db)
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { DB_PATH, DATABASE_URL } = require('../src/db');
if (DATABASE_URL) {
  console.error('DATABASE_URL definida: o banco é Postgres (Supabase/Neon). Backup/restauração de arquivo SQLite não se aplica — use o backup do provedor ou pg_dump/pg_restore com a connection string.');
  process.exit(1);
}

const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
const dest = process.argv[2] || path.join(__dirname, '..', 'backups', `lootloja-${stamp}.db`);
fs.mkdirSync(path.dirname(dest), { recursive: true });
const db = new DatabaseSync(DB_PATH, { readOnly: true });
db.exec(`VACUUM INTO '${dest.replace(/'/g, "''")}'`);
db.close();
const check = new DatabaseSync(dest, { readOnly: true });
const integrity = check.prepare('PRAGMA integrity_check').get();
const users = check.prepare('SELECT COUNT(*) AS c FROM users').get().c;
check.close();
console.log(JSON.stringify({ ok: integrity.integrity_check === 'ok', backup: dest, bytes: fs.statSync(dest).size, users }));
if (integrity.integrity_check !== 'ok') process.exit(1);
