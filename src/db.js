'use strict';
// Camada de banco do LootLoja — uma API async, dois motores:
//
//   DATABASE_URL definida  -> Postgres na nuvem (Supabase/Neon) via driver `pg`.
//                             É o modo de produção na Vercel (serverless):
//                             nada é gravado no filesystem.
//   DATABASE_URL ausente   -> SQLite local em arquivo (node:sqlite, sem
//                             dependência). É o modo de desenvolvimento,
//                             testes locais e do plano B no Render (Docker).
//
// Todo o resto do app usa só esta interface, com SQL portável e placeholders
// `?` (traduzidos para $1, $2... no Postgres):
//   await db.get(sql, ...params)   -> primeira linha ou undefined
//   await db.all(sql, ...params)   -> todas as linhas
//   await db.run(sql, ...params)   -> { changes, lastInsertRowid }
//   await db.transaction(async (tx) => { ... use tx.get/all/run ... })
//
// Regras para o SQL continuar portável entre os dois motores:
// - datas/horas sempre como parâmetro ISO gerado no JS (nada de datetime('now'));
// - booleanos como TRUE/FALSE (o SQLite aceita, valendo 1/0);
// - "INSERT ... ON CONFLICT DO NOTHING" em vez de INSERT OR IGNORE;
// - INSERT com "RETURNING id" quando precisar do id criado.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'lootloja.db');
const DATABASE_URL = process.env.DATABASE_URL || '';

// Código público da loja (ex.: LL-7K9QX2): curto, legível e sem caracteres
// ambíguos (sem I, L, O, 0 e 1). Não é segredo nem autoriza acesso sozinho;
// serve para o vendedor informar ao suporte e o admin localizar a loja.
const STORE_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
function generateStoreCode() {
  let suffix = '';
  for (let i = 0; i < 6; i++) {
    suffix += STORE_CODE_ALPHABET[crypto.randomInt(STORE_CODE_ALPHABET.length)];
  }
  return `LL-${suffix}`;
}
// Aceita o que uma pessoa digitaria: LL-7K9QX2, ll7k9qx2 ou só 7K9QX2.
function normalizeStoreCode(value) {
  const compact = String(value || '').trim().toUpperCase().replace(/[\s-]/g, '');
  const suffix = compact.startsWith('LL') && compact.length === 8 ? compact.slice(2) : compact;
  if (suffix.length !== 6 || ![...suffix].every((c) => STORE_CODE_ALPHABET.includes(c))) return null;
  return `LL-${suffix}`;
}

const PLANS = [
  ['gratis', 'Grátis', 0, 5, 'Até 5 produtos para começar'],
  ['pro', 'Pro', 2990, 100, 'Até 100 produtos, entrega automática e relatórios'],
  ['loja', 'Loja', 5990, null, 'Produtos ilimitados, lista de fornecedores e recursos avançados'],
];

// ---------------------------------------------------------------- SQLite ----
const SQLITE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    terms_version TEXT,
    terms_accepted_at TEXT,
    deleted_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS stores (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_user_id INTEGER NOT NULL REFERENCES users(id),
    name TEXT NOT NULL,
    slug TEXT NOT NULL UNIQUE,
    code TEXT UNIQUE,
    pix_key TEXT,
    pix_receiver_name TEXT,
    pix_receiver_city TEXT,
    logo_data TEXT,
    logo_url TEXT,
    description TEXT NOT NULL DEFAULT '',
    verification_status TEXT NOT NULL DEFAULT 'none'
      CHECK (verification_status IN ('none','pending','verified','rejected')),
    protected_enabled INTEGER NOT NULL DEFAULT 0,
    payout_pix_key TEXT,
    payout_pix_receiver_name TEXT,
    payout_pix_receiver_city TEXT,
    deleted_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS memberships (
    store_id INTEGER NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role TEXT NOT NULL DEFAULT 'owner' CHECK (role IN ('owner','admin','staff')),
    PRIMARY KEY (store_id, user_id)
  );
  CREATE TABLE IF NOT EXISTS sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS password_resets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    expires_at TEXT NOT NULL,
    used_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS plans (
    code TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    price_cents INTEGER NOT NULL,
    max_products INTEGER,
    description TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS subscriptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    store_id INTEGER NOT NULL UNIQUE REFERENCES stores(id) ON DELETE CASCADE,
    plan_code TEXT NOT NULL DEFAULT 'gratis' REFERENCES plans(code),
    pending_plan_code TEXT REFERENCES plans(code),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','pending','past_due','canceled')),
    provider TEXT,
    provider_customer_id TEXT,
    provider_subscription_id TEXT,
    current_period_end TEXT,
    grace_until TEXT,
    canceled_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS products (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    store_id INTEGER NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    category TEXT NOT NULL DEFAULT '',
    image_data TEXT,
    image_url TEXT,
    price_cents INTEGER NOT NULL CHECK (price_cents >= 0),
    featured INTEGER NOT NULL DEFAULT 0,
    promo_price_cents INTEGER CHECK (promo_price_cents IS NULL OR promo_price_cents >= 0),
    promo_ends_at TEXT,
    views_count INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_products_store ON products(store_id, active);
  CREATE TABLE IF NOT EXISTS stock_codes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    store_id INTEGER NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
    product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    code TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'available' CHECK (status IN ('available','delivered')),
    delivered_order_id INTEGER,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS customers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    store_id INTEGER NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    email TEXT NOT NULL,
    whatsapp TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(store_id, email)
  );
  CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    store_id INTEGER NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
    product_id INTEGER NOT NULL REFERENCES products(id),
    customer_id INTEGER REFERENCES customers(id),
    status TEXT NOT NULL DEFAULT 'paid' CHECK (status IN ('pending','paid','delivered','canceled','refunded')),
    total_cents INTEGER NOT NULL,
    delivered_code TEXT,
    access_token_hash TEXT UNIQUE,
    txid TEXT UNIQUE,
    pix_payload TEXT,
    paid_at TEXT,
    delivered_at TEXT,
    canceled_at TEXT,
    updated_at TEXT,
    payment_mode TEXT NOT NULL DEFAULT 'direct'
      CHECK (payment_mode IN ('direct','protected')),
    protected_status TEXT
      CHECK (protected_status IS NULL OR protected_status IN
        ('awaiting_platform_confirmation','delivered_awaiting_confirmation',
         'disputed','release_ready','paid_out','refunded','canceled')),
    platform_fee_percent REAL,
    platform_fee_cents INTEGER,
    seller_net_cents INTEGER,
    payout_pix_key TEXT,
    payout_pix_receiver_name TEXT,
    payout_pix_receiver_city TEXT,
    platform_confirmed_at TEXT,
    platform_confirmed_by TEXT,
    buyer_confirmed_at TEXT,
    release_at TEXT,
    released_at TEXT,
    payout_at TEXT,
    payout_by TEXT,
    refunded_at TEXT,
    refunded_by TEXT,
    dispute_reason TEXT,
    dispute_refund_pix_key TEXT,
    dispute_opened_at TEXT,
    dispute_decided_at TEXT,
    dispute_decided_by TEXT,
    dispute_decision TEXT CHECK (dispute_decision IS NULL OR dispute_decision IN ('refund','release')),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_orders_store_status ON orders(store_id, status, id);
  CREATE INDEX IF NOT EXISTS idx_orders_protected ON orders(payment_mode, protected_status, release_at);
  CREATE TABLE IF NOT EXISTS payments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    store_id INTEGER NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
    subscription_id INTEGER REFERENCES subscriptions(id),
    provider TEXT NOT NULL,
    provider_payment_id TEXT UNIQUE,
    plan_code TEXT REFERENCES plans(code),
    amount_cents INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','confirmed','overdue','canceled','refunded')),
    invoice_url TEXT,
    pix_payload TEXT,
    due_date TEXT,
    paid_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS webhook_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    provider TEXT NOT NULL,
    event_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    processed_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(provider, event_id)
  );
  CREATE TABLE IF NOT EXISTS email_outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    store_id INTEGER REFERENCES stores(id) ON DELETE SET NULL,
    to_email TEXT NOT NULL,
    template TEXT NOT NULL,
    subject TEXT NOT NULL,
    body TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sent','failed')),
    provider TEXT NOT NULL DEFAULT 'mock',
    error TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    sent_at TEXT
  );
  CREATE TABLE IF NOT EXISTS audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    store_id INTEGER REFERENCES stores(id) ON DELETE SET NULL,
    user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    action TEXT NOT NULL,
    details_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS payment_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    store_id INTEGER NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
    plan TEXT NOT NULL REFERENCES plans(code),
    amount_cents INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
    txid TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    decided_at TEXT,
    decided_by TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_payment_requests_store ON payment_requests(store_id, status);
  CREATE TABLE IF NOT EXISTS rate_limit_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    bucket_hash TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_rate_limit_bucket ON rate_limit_events(bucket_hash, created_at);
  CREATE TABLE IF NOT EXISTS plan_activations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    store_id INTEGER NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
    plan_code TEXT NOT NULL REFERENCES plans(code),
    previous_plan_code TEXT REFERENCES plans(code),
    days INTEGER NOT NULL DEFAULT 0,
    origin TEXT NOT NULL CHECK (origin IN ('manual','cortesia','pagamento_externo','pix_manual','asaas','desativacao')),
    activated_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    activated_by_email TEXT,
    new_period_end TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_plan_activations_store ON plan_activations(store_id, id DESC);
  CREATE TABLE IF NOT EXISTS store_verifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    store_id INTEGER NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
    requested_at TEXT NOT NULL DEFAULT (datetime('now')),
    decided_at TEXT,
    decided_by_email TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_store_verifications_status
    ON store_verifications(status, id);
  CREATE INDEX IF NOT EXISTS idx_store_verifications_store
    ON store_verifications(store_id, id DESC);
  CREATE TABLE IF NOT EXISTS chat_conversations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    store_id INTEGER NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
    order_id INTEGER REFERENCES orders(id) ON DELETE SET NULL,
    buyer_name TEXT NOT NULL,
    access_token_hash TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','blocked')),
    buyer_last_read_message_id INTEGER NOT NULL DEFAULT 0,
    seller_last_read_message_id INTEGER NOT NULL DEFAULT 0,
    last_message_id INTEGER,
    last_message_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_chat_conv_store ON chat_conversations(store_id, last_message_at DESC, id DESC);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_conv_order ON chat_conversations(order_id) WHERE order_id IS NOT NULL;
  CREATE TABLE IF NOT EXISTS chat_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id INTEGER NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE,
    sender TEXT NOT NULL CHECK (sender IN ('buyer','seller')),
    body TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_chat_msg_conv ON chat_messages(conversation_id, id);
  CREATE TABLE IF NOT EXISTS chat_reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id INTEGER NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE,
    store_id INTEGER NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
    reason TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','resolved')),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    resolved_at TEXT,
    resolved_by_email TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_chat_reports_status ON chat_reports(status, id DESC);
`;

function createSqliteDb(dbPath = DB_PATH) {
  const { DatabaseSync } = require('node:sqlite');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const raw = new DatabaseSync(dbPath);
  raw.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  raw.exec(SQLITE_SCHEMA);
  // Migração idempotente para bancos SQLite criados antes de categoria/imagem
  // (o SQLite não tem ADD COLUMN IF NOT EXISTS, então conferimos as colunas).
  const productColumns = new Set(
    raw.prepare('PRAGMA table_info(products)').all().map((c) => c.name));
  if (!productColumns.has('category')) raw.exec("ALTER TABLE products ADD COLUMN category TEXT NOT NULL DEFAULT ''");
  if (!productColumns.has('image_data')) raw.exec('ALTER TABLE products ADD COLUMN image_data TEXT');
  if (!productColumns.has('image_url')) raw.exec('ALTER TABLE products ADD COLUMN image_url TEXT');
  // Migração idempotente para a loja pública: Pix do vendedor em stores,
  // WhatsApp do comprador e token/txid do pedido público em orders.
  const addColumn = (table, column, ddl) => {
    const cols = new Set(raw.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
    if (!cols.has(column)) raw.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
  };
  addColumn('users', 'terms_version', 'terms_version TEXT');
  addColumn('users', 'terms_accepted_at', 'terms_accepted_at TEXT');
  addColumn('users', 'deleted_at', 'deleted_at TEXT');
  addColumn('stores', 'deleted_at', 'deleted_at TEXT');
  addColumn('stores', 'pix_key', 'pix_key TEXT');
  addColumn('stores', 'pix_receiver_name', 'pix_receiver_name TEXT');
  addColumn('stores', 'pix_receiver_city', 'pix_receiver_city TEXT');
  addColumn('stores', 'code', 'code TEXT');
  raw.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_stores_code
    ON stores(code) WHERE code IS NOT NULL AND code <> ''`);
  // Lojas antigas ganham código na primeira abertura (migração idempotente).
  for (const store of raw.prepare(
    "SELECT id FROM stores WHERE code IS NULL OR code='' ORDER BY id").all()) {
    for (let attempt = 0; attempt < 50; attempt++) {
      try {
        raw.prepare("UPDATE stores SET code=? WHERE id=? AND (code IS NULL OR code='')")
          .run(generateStoreCode(), store.id);
        break;
      } catch (err) {
        if (!/unique/i.test(String(err.message || err)) || attempt === 49) throw err;
      }
    }
  }
  // Perfil público, verificação, destaques, oferta do dia e visualizações.
  addColumn('stores', 'logo_data', 'logo_data TEXT');
  addColumn('stores', 'logo_url', 'logo_url TEXT');
  addColumn('stores', 'description', "description TEXT NOT NULL DEFAULT ''");
  addColumn('stores', 'verification_status',
    "verification_status TEXT NOT NULL DEFAULT 'none'");
  // Compra protegida (escrow manual): opt-in da loja + Pix de repasse.
  addColumn('stores', 'protected_enabled', 'protected_enabled INTEGER NOT NULL DEFAULT 0');
  addColumn('stores', 'payout_pix_key', 'payout_pix_key TEXT');
  addColumn('stores', 'payout_pix_receiver_name', 'payout_pix_receiver_name TEXT');
  addColumn('stores', 'payout_pix_receiver_city', 'payout_pix_receiver_city TEXT');
  addColumn('products', 'featured', 'featured INTEGER NOT NULL DEFAULT 0');
  addColumn('products', 'promo_price_cents', 'promo_price_cents INTEGER');
  addColumn('products', 'promo_ends_at', 'promo_ends_at TEXT');
  addColumn('products', 'views_count', 'views_count INTEGER NOT NULL DEFAULT 0');
  addColumn('customers', 'whatsapp', 'whatsapp TEXT');
  addColumn('orders', 'access_token_hash', 'access_token_hash TEXT');
  addColumn('orders', 'txid', 'txid TEXT');
  addColumn('orders', 'pix_payload', 'pix_payload TEXT');
  addColumn('orders', 'paid_at', 'paid_at TEXT');
  addColumn('orders', 'delivered_at', 'delivered_at TEXT');
  addColumn('orders', 'canceled_at', 'canceled_at TEXT');
  addColumn('orders', 'updated_at', 'updated_at TEXT');
  // Compra protegida: estados/valores separados do fluxo direto. Colunas em
  // orders (tabela já protegida por RLS no Postgres) + auditoria em audit_log.
  addColumn('orders', 'payment_mode', "payment_mode TEXT NOT NULL DEFAULT 'direct'");
  addColumn('orders', 'protected_status', 'protected_status TEXT');
  addColumn('orders', 'platform_fee_percent', 'platform_fee_percent REAL');
  addColumn('orders', 'platform_fee_cents', 'platform_fee_cents INTEGER');
  addColumn('orders', 'seller_net_cents', 'seller_net_cents INTEGER');
  addColumn('orders', 'payout_pix_key', 'payout_pix_key TEXT');
  addColumn('orders', 'payout_pix_receiver_name', 'payout_pix_receiver_name TEXT');
  addColumn('orders', 'payout_pix_receiver_city', 'payout_pix_receiver_city TEXT');
  addColumn('orders', 'platform_confirmed_at', 'platform_confirmed_at TEXT');
  addColumn('orders', 'platform_confirmed_by', 'platform_confirmed_by TEXT');
  addColumn('orders', 'buyer_confirmed_at', 'buyer_confirmed_at TEXT');
  addColumn('orders', 'release_at', 'release_at TEXT');
  addColumn('orders', 'released_at', 'released_at TEXT');
  addColumn('orders', 'payout_at', 'payout_at TEXT');
  addColumn('orders', 'payout_by', 'payout_by TEXT');
  addColumn('orders', 'refunded_at', 'refunded_at TEXT');
  addColumn('orders', 'refunded_by', 'refunded_by TEXT');
  addColumn('orders', 'dispute_reason', 'dispute_reason TEXT');
  addColumn('orders', 'dispute_refund_pix_key', 'dispute_refund_pix_key TEXT');
  addColumn('orders', 'dispute_opened_at', 'dispute_opened_at TEXT');
  addColumn('orders', 'dispute_decided_at', 'dispute_decided_at TEXT');
  addColumn('orders', 'dispute_decided_by', 'dispute_decided_by TEXT');
  addColumn('orders', 'dispute_decision', 'dispute_decision TEXT');
  raw.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_access_token
    ON orders(access_token_hash) WHERE access_token_hash IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_txid
    ON orders(txid) WHERE txid IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_orders_store_status ON orders(store_id, status, id);
    CREATE INDEX IF NOT EXISTS idx_orders_protected ON orders(payment_mode, protected_status, release_at);`);
  const seed = raw.prepare(
    'INSERT INTO plans(code,name,price_cents,max_products,description) VALUES (?,?,?,?,?) ON CONFLICT(code) DO NOTHING');
  for (const plan of PLANS) seed.run(...plan);

  const api = {
    kind: 'sqlite',
    async get(sql, ...params) { return raw.prepare(sql).get(...params); },
    async all(sql, ...params) { return raw.prepare(sql).all(...params); },
    async run(sql, ...params) {
      // Com RETURNING, o node:sqlite devolve a linha via .get(); sem ele, via .run().
      if (/\bRETURNING\b/i.test(sql)) {
        const row = raw.prepare(sql).get(...params);
        return { changes: row ? 1 : 0, lastInsertRowid: row ? Number(row.id) : null };
      }
      const info = raw.prepare(sql).run(...params);
      return { changes: Number(info.changes), lastInsertRowid: Number(info.lastInsertRowid) };
    },
    async transaction(fn) {
      raw.exec('BEGIN');
      try { const result = await fn(api); raw.exec('COMMIT'); return result; }
      catch (err) { try { raw.exec('ROLLBACK'); } catch { /* já sem transação */ } throw err; }
    },
    async close() { raw.close(); },
  };
  return api;
}

// -------------------------------------------------------------- Postgres ----
// Mesmo desenho do schema.sql (que é a versão para colar no SQL Editor do
// Supabase). O app também aplica este DDL sozinho na primeira consulta de
// cada instância, de forma idempotente, para não quebrar se o schema ainda
// não tiver sido colado manualmente.
const PG_SCHEMA = `
  CREATE TABLE IF NOT EXISTS users (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name text NOT NULL,
    email text NOT NULL UNIQUE,
    password_hash text NOT NULL,
    terms_version text,
    terms_accepted_at timestamptz,
    deleted_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now()
  );
  ALTER TABLE users ADD COLUMN IF NOT EXISTS terms_version text;
  ALTER TABLE users ADD COLUMN IF NOT EXISTS terms_accepted_at timestamptz;
  ALTER TABLE users ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
  CREATE TABLE IF NOT EXISTS stores (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    owner_user_id bigint NOT NULL REFERENCES users(id),
    name text NOT NULL,
    slug text NOT NULL UNIQUE,
    code text UNIQUE,
    pix_key text,
    pix_receiver_name text,
    pix_receiver_city text,
    logo_data text,
    logo_url text,
    description text NOT NULL DEFAULT '',
    verification_status text NOT NULL DEFAULT 'none'
      CHECK (verification_status IN ('none','pending','verified','rejected')),
    protected_enabled boolean NOT NULL DEFAULT false,
    payout_pix_key text,
    payout_pix_receiver_name text,
    payout_pix_receiver_city text,
    deleted_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now()
  );
  ALTER TABLE stores ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
  -- Migração idempotente: Pix da loja pública do vendedor.
  ALTER TABLE stores ADD COLUMN IF NOT EXISTS pix_key text;
  ALTER TABLE stores ADD COLUMN IF NOT EXISTS pix_receiver_name text;
  ALTER TABLE stores ADD COLUMN IF NOT EXISTS pix_receiver_city text;
  ALTER TABLE stores ADD COLUMN IF NOT EXISTS code text;
  ALTER TABLE stores ADD COLUMN IF NOT EXISTS logo_data text;
  ALTER TABLE stores ADD COLUMN IF NOT EXISTS logo_url text;
  ALTER TABLE stores ADD COLUMN IF NOT EXISTS description text NOT NULL DEFAULT '';
  ALTER TABLE stores ADD COLUMN IF NOT EXISTS verification_status text NOT NULL DEFAULT 'none';
  -- Compra protegida (escrow manual): opt-in + Pix de repasse do vendedor.
  ALTER TABLE stores ADD COLUMN IF NOT EXISTS protected_enabled boolean NOT NULL DEFAULT false;
  ALTER TABLE stores ADD COLUMN IF NOT EXISTS payout_pix_key text;
  ALTER TABLE stores ADD COLUMN IF NOT EXISTS payout_pix_receiver_name text;
  ALTER TABLE stores ADD COLUMN IF NOT EXISTS payout_pix_receiver_city text;
  CREATE UNIQUE INDEX IF NOT EXISTS idx_stores_code ON stores(code) WHERE code IS NOT NULL AND code <> '';
  CREATE TABLE IF NOT EXISTS memberships (
    store_id bigint NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
    user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role text NOT NULL DEFAULT 'owner' CHECK (role IN ('owner','admin','staff')),
    PRIMARY KEY (store_id, user_id)
  );
  CREATE TABLE IF NOT EXISTS sessions (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash text NOT NULL UNIQUE,
    expires_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE TABLE IF NOT EXISTS password_resets (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash text NOT NULL UNIQUE,
    expires_at timestamptz NOT NULL,
    used_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE TABLE IF NOT EXISTS plans (
    code text PRIMARY KEY,
    name text NOT NULL,
    price_cents integer NOT NULL,
    max_products integer,
    description text NOT NULL
  );
  CREATE TABLE IF NOT EXISTS subscriptions (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    store_id bigint NOT NULL UNIQUE REFERENCES stores(id) ON DELETE CASCADE,
    plan_code text NOT NULL DEFAULT 'gratis' REFERENCES plans(code),
    pending_plan_code text REFERENCES plans(code),
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','pending','past_due','canceled')),
    provider text,
    provider_customer_id text,
    provider_subscription_id text,
    current_period_end timestamptz,
    grace_until timestamptz,
    canceled_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE TABLE IF NOT EXISTS products (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    store_id bigint NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
    name text NOT NULL,
    description text NOT NULL DEFAULT '',
    category text NOT NULL DEFAULT '',
    image_data text,
    image_url text,
    price_cents integer NOT NULL CHECK (price_cents >= 0),
    featured boolean NOT NULL DEFAULT false,
    promo_price_cents integer CHECK (promo_price_cents IS NULL OR promo_price_cents >= 0),
    promo_ends_at timestamptz,
    views_count integer NOT NULL DEFAULT 0,
    active boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS idx_products_store ON products(store_id, active);
  -- Migração idempotente para bancos criados antes de categoria/imagem.
  ALTER TABLE products ADD COLUMN IF NOT EXISTS category text NOT NULL DEFAULT '';
  ALTER TABLE products ADD COLUMN IF NOT EXISTS image_data text;
  ALTER TABLE products ADD COLUMN IF NOT EXISTS image_url text;
  ALTER TABLE products ADD COLUMN IF NOT EXISTS featured boolean NOT NULL DEFAULT false;
  ALTER TABLE products ADD COLUMN IF NOT EXISTS promo_price_cents integer;
  ALTER TABLE products ADD COLUMN IF NOT EXISTS promo_ends_at timestamptz;
  ALTER TABLE products ADD COLUMN IF NOT EXISTS views_count integer NOT NULL DEFAULT 0;
  CREATE TABLE IF NOT EXISTS stock_codes (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    store_id bigint NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
    product_id bigint NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    code text NOT NULL,
    status text NOT NULL DEFAULT 'available' CHECK (status IN ('available','delivered')),
    delivered_order_id bigint,
    created_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS idx_stock_codes_available
    ON stock_codes(product_id, status) WHERE status = 'available';
  CREATE TABLE IF NOT EXISTS customers (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    store_id bigint NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
    name text NOT NULL,
    email text NOT NULL,
    whatsapp text,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (store_id, email)
  );
  CREATE TABLE IF NOT EXISTS orders (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    store_id bigint NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
    product_id bigint NOT NULL REFERENCES products(id),
    customer_id bigint REFERENCES customers(id),
    status text NOT NULL DEFAULT 'paid' CHECK (status IN ('pending','paid','delivered','canceled','refunded')),
    total_cents integer NOT NULL,
    delivered_code text,
    access_token_hash text UNIQUE,
    txid text UNIQUE,
    pix_payload text,
    paid_at timestamptz,
    delivered_at timestamptz,
    canceled_at timestamptz,
    updated_at timestamptz,
    payment_mode text NOT NULL DEFAULT 'direct'
      CHECK (payment_mode IN ('direct','protected')),
    protected_status text
      CHECK (protected_status IS NULL OR protected_status IN
        ('awaiting_platform_confirmation','delivered_awaiting_confirmation',
         'disputed','release_ready','paid_out','refunded','canceled')),
    platform_fee_percent double precision,
    platform_fee_cents integer,
    seller_net_cents integer,
    payout_pix_key text,
    payout_pix_receiver_name text,
    payout_pix_receiver_city text,
    platform_confirmed_at timestamptz,
    platform_confirmed_by text,
    buyer_confirmed_at timestamptz,
    release_at timestamptz,
    released_at timestamptz,
    payout_at timestamptz,
    payout_by text,
    refunded_at timestamptz,
    refunded_by text,
    dispute_reason text,
    dispute_refund_pix_key text,
    dispute_opened_at timestamptz,
    dispute_decided_at timestamptz,
    dispute_decided_by text,
    dispute_decision text CHECK (dispute_decision IS NULL OR dispute_decision IN ('refund','release')),
    created_at timestamptz NOT NULL DEFAULT now()
  );
  -- Migração idempotente: compra pública (token do comprador + Pix do vendedor).
  ALTER TABLE customers ADD COLUMN IF NOT EXISTS whatsapp text;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS access_token_hash text;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS txid text;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS pix_payload text;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS paid_at timestamptz;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivered_at timestamptz;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS canceled_at timestamptz;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS updated_at timestamptz;
  -- Compra protegida: colunas em orders/stores, tabelas já com RLS (PG_RLS).
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_mode text NOT NULL DEFAULT 'direct';
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS protected_status text;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS platform_fee_percent double precision;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS platform_fee_cents integer;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS seller_net_cents integer;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS payout_pix_key text;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS payout_pix_receiver_name text;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS payout_pix_receiver_city text;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS platform_confirmed_at timestamptz;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS platform_confirmed_by text;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS buyer_confirmed_at timestamptz;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS release_at timestamptz;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS released_at timestamptz;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS payout_at timestamptz;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS payout_by text;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS refunded_at timestamptz;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS refunded_by text;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS dispute_reason text;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS dispute_refund_pix_key text;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS dispute_opened_at timestamptz;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS dispute_decided_at timestamptz;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS dispute_decided_by text;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS dispute_decision text;
  CREATE INDEX IF NOT EXISTS idx_orders_protected ON orders(payment_mode, protected_status, release_at);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_access_token ON orders(access_token_hash) WHERE access_token_hash IS NOT NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_txid ON orders(txid) WHERE txid IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_orders_store_status ON orders(store_id, status, id);
  CREATE TABLE IF NOT EXISTS payments (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    store_id bigint NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
    subscription_id bigint REFERENCES subscriptions(id),
    provider text NOT NULL,
    provider_payment_id text UNIQUE,
    plan_code text REFERENCES plans(code),
    amount_cents integer NOT NULL,
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','confirmed','overdue','canceled','refunded')),
    invoice_url text,
    pix_payload text,
    due_date date,
    paid_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE TABLE IF NOT EXISTS webhook_events (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    provider text NOT NULL,
    event_id text NOT NULL,
    event_type text NOT NULL,
    payload_json jsonb NOT NULL,
    processed_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (provider, event_id)
  );
  CREATE TABLE IF NOT EXISTS email_outbox (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    store_id bigint REFERENCES stores(id) ON DELETE SET NULL,
    to_email text NOT NULL,
    template text NOT NULL,
    subject text NOT NULL,
    body text NOT NULL,
    status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sent','failed')),
    provider text NOT NULL DEFAULT 'mock',
    error text,
    created_at timestamptz NOT NULL DEFAULT now(),
    sent_at timestamptz
  );
  CREATE TABLE IF NOT EXISTS audit_log (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    store_id bigint REFERENCES stores(id) ON DELETE SET NULL,
    user_id bigint REFERENCES users(id) ON DELETE SET NULL,
    action text NOT NULL,
    details_json jsonb NOT NULL DEFAULT '{}',
    created_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE TABLE IF NOT EXISTS payment_requests (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    store_id bigint NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
    plan text NOT NULL REFERENCES plans(code),
    amount_cents integer NOT NULL,
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
    txid text NOT NULL UNIQUE,
    created_at timestamptz NOT NULL DEFAULT now(),
    decided_at timestamptz,
    decided_by text
  );
  CREATE INDEX IF NOT EXISTS idx_payment_requests_store ON payment_requests(store_id, status);
  CREATE TABLE IF NOT EXISTS rate_limit_events (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    bucket_hash text NOT NULL,
    created_at timestamptz NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_rate_limit_bucket ON rate_limit_events(bucket_hash, created_at);
  CREATE TABLE IF NOT EXISTS plan_activations (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    store_id bigint NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
    plan_code text NOT NULL REFERENCES plans(code),
    previous_plan_code text REFERENCES plans(code),
    days integer NOT NULL DEFAULT 0,
    origin text NOT NULL CHECK (origin IN ('manual','cortesia','pagamento_externo','pix_manual','asaas','desativacao')),
    activated_by_user_id bigint REFERENCES users(id) ON DELETE SET NULL,
    activated_by_email text,
    new_period_end timestamptz,
    created_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS idx_plan_activations_store ON plan_activations(store_id, id DESC);
  CREATE TABLE IF NOT EXISTS store_verifications (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    store_id bigint NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
    requested_at timestamptz NOT NULL DEFAULT now(),
    decided_at timestamptz,
    decided_by_email text
  );
  CREATE INDEX IF NOT EXISTS idx_store_verifications_status
    ON store_verifications(status, id);
  CREATE INDEX IF NOT EXISTS idx_store_verifications_store
    ON store_verifications(store_id, id DESC);
  CREATE TABLE IF NOT EXISTS chat_conversations (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    store_id bigint NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
    order_id bigint REFERENCES orders(id) ON DELETE SET NULL,
    buyer_name text NOT NULL,
    access_token_hash text NOT NULL UNIQUE,
    status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','blocked')),
    buyer_last_read_message_id bigint NOT NULL DEFAULT 0,
    seller_last_read_message_id bigint NOT NULL DEFAULT 0,
    last_message_id bigint,
    last_message_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS idx_chat_conv_store ON chat_conversations(store_id, last_message_at DESC, id DESC);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_conv_order ON chat_conversations(order_id) WHERE order_id IS NOT NULL;
  CREATE TABLE IF NOT EXISTS chat_messages (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    conversation_id bigint NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE,
    sender text NOT NULL CHECK (sender IN ('buyer','seller')),
    body text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS idx_chat_msg_conv ON chat_messages(conversation_id, id);
  CREATE TABLE IF NOT EXISTS chat_reports (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    conversation_id bigint NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE,
    store_id bigint NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
    reason text NOT NULL DEFAULT '',
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','resolved')),
    created_at timestamptz NOT NULL DEFAULT now(),
    resolved_at timestamptz,
    resolved_by_email text
  );
  CREATE INDEX IF NOT EXISTS idx_chat_reports_status ON chat_reports(status, id DESC);
`;

// RLS ligado em todas as tabelas, sem políticas públicas: no Supabase isso
// impede acesso direto pelas chaves anon/authenticated (API pública). O app
// conecta como dono do banco (role postgres), que não é barrado pelo RLS, e
// o isolamento entre lojas é feito em toda consulta com filtro por store_id.
const PG_RLS = `
  ALTER TABLE users ENABLE ROW LEVEL SECURITY;
  ALTER TABLE stores ENABLE ROW LEVEL SECURITY;
  ALTER TABLE memberships ENABLE ROW LEVEL SECURITY;
  ALTER TABLE sessions ENABLE ROW LEVEL SECURITY;
  ALTER TABLE password_resets ENABLE ROW LEVEL SECURITY;
  ALTER TABLE plans ENABLE ROW LEVEL SECURITY;
  ALTER TABLE subscriptions ENABLE ROW LEVEL SECURITY;
  ALTER TABLE products ENABLE ROW LEVEL SECURITY;
  ALTER TABLE stock_codes ENABLE ROW LEVEL SECURITY;
  ALTER TABLE customers ENABLE ROW LEVEL SECURITY;
  ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
  ALTER TABLE payments ENABLE ROW LEVEL SECURITY;
  ALTER TABLE webhook_events ENABLE ROW LEVEL SECURITY;
  ALTER TABLE email_outbox ENABLE ROW LEVEL SECURITY;
  ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
  ALTER TABLE payment_requests ENABLE ROW LEVEL SECURITY;
  ALTER TABLE rate_limit_events ENABLE ROW LEVEL SECURITY;
  ALTER TABLE plan_activations ENABLE ROW LEVEL SECURITY;
  ALTER TABLE store_verifications ENABLE ROW LEVEL SECURITY;
  ALTER TABLE chat_conversations ENABLE ROW LEVEL SECURITY;
  ALTER TABLE chat_messages ENABLE ROW LEVEL SECURITY;
  ALTER TABLE chat_reports ENABLE ROW LEVEL SECURITY;
`;

function toPgPlaceholders(sql) {
  let i = 0;
  return sql.replace(/\?/g, () => `$${++i}`);
}

function createPostgresDb(connectionString = DATABASE_URL) {
  const { Pool, types } = require('pg');
  // bigint (ids e COUNT) volta como string por padrão; queremos number.
  types.setTypeParser(20, (v) => Number(v));
  const needsSsl = /supabase\.co|neon\.tech|sslmode=(require|verify)/i.test(connectionString)
    || process.env.PGSSLMODE === 'require';
  const pool = new Pool({
    connectionString,
    // Serverless: cada instância da Vercel abre poucas conexões; quem
    // concentra de verdade é o pooler do Supabase (porta 6543).
    max: Number(process.env.PG_POOL_MAX || 2),
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 10_000,
    ...(needsSsl ? { ssl: { rejectUnauthorized: false } } : {}),
  });
  pool.on('error', (err) => {
    console.log(JSON.stringify({ level: 'error', msg: 'pg_pool_error', error: String(err.message || err) }));
  });

  let migrated = null;
  function ensureSchema() {
    if (!migrated) {
      migrated = (async () => {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          // Trava para duas instâncias frias não rodarem o DDL ao mesmo tempo.
          await client.query('SELECT pg_advisory_xact_lock(727272)');
          await client.query(PG_SCHEMA);
          await client.query(PG_RLS);
          for (const plan of PLANS) {
            await client.query(
              'INSERT INTO plans(code,name,price_cents,max_products,description) VALUES ($1,$2,$3,$4,$5) ON CONFLICT(code) DO NOTHING',
              plan);
          }
          // Lojas antigas ganham código (idempotente; a trava acima evita
          // duas instâncias frias gerando ao mesmo tempo).
          const missing = await client.query(
            "SELECT id FROM stores WHERE code IS NULL OR code='' ORDER BY id");
          for (const store of missing.rows) {
            for (let attempt = 0; attempt < 50; attempt++) {
              const code = generateStoreCode();
              const exists = await client.query('SELECT id FROM stores WHERE code=$1', [code]);
              if (exists.rows.length) continue;
              await client.query(
                "UPDATE stores SET code=$1 WHERE id=$2 AND (code IS NULL OR code='')",
                [code, store.id]);
              break;
            }
          }
          await client.query('COMMIT');
        } catch (err) {
          try { await client.query('ROLLBACK'); } catch { /* já sem transação */ }
          migrated = null; // permite tentar de novo na próxima requisição
          throw err;
        } finally {
          client.release();
        }
      })();
    }
    return migrated;
  }

  function wrap(runQuery) {
    return {
      kind: 'postgres',
      async get(sql, ...params) {
        const { rows } = await runQuery(toPgPlaceholders(sql), params);
        return rows[0];
      },
      async all(sql, ...params) {
        const { rows } = await runQuery(toPgPlaceholders(sql), params);
        return rows;
      },
      async run(sql, ...params) {
        const result = await runQuery(toPgPlaceholders(sql), params);
        const row = result.rows && result.rows[0];
        return {
          changes: result.rowCount || 0,
          lastInsertRowid: row && row.id !== undefined ? Number(row.id) : null,
        };
      },
    };
  }

  const api = wrap(async (sql, params) => {
    await ensureSchema();
    return pool.query(sql, params);
  });
  api.transaction = async (fn) => {
    await ensureSchema();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(wrap((sql, params) => client.query(sql, params)));
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch { /* já sem transação */ }
      throw err;
    } finally {
      client.release();
    }
  };
  api.close = async () => { await pool.end(); };
  return api;
}

// ----------------------------------------------------------------- geral ----
let singleton = null;
function getDb() {
  if (!singleton) singleton = DATABASE_URL ? createPostgresDb() : createSqliteDb();
  return singleton;
}
// Compatibilidade com o nome antigo (scripts e testes).
function openDb() { return getDb(); }

module.exports = { getDb, openDb, createSqliteDb, createPostgresDb, generateStoreCode, normalizeStoreCode, DB_PATH, DATABASE_URL };
