-- ============================================================================
-- LootLoja — schema Postgres para o Supabase (plano grátis) ou Neon.
--
-- COMO APLICAR (Pedro, uma vez só, ~2 minutos):
--   1. Crie o projeto grátis em https://supabase.com (guarde a senha do
--      banco que você definir na criação — ela não vai para o chat).
--   2. No painel do projeto, abra "SQL Editor" > "New query".
--   3. Cole TODO este arquivo e clique em "Run". Pode rodar de novo sem
--      medo: é idempotente (CREATE TABLE IF NOT EXISTS / ON CONFLICT).
--   4. Pegue a connection string em "Connect" (botão no topo do painel) >
--      "Transaction pooler" — é a que tem a porta 6543 e o usuário no
--      formato postgres.<ref-do-projeto>. Essa é a certa para serverless
--      (Vercel): o pooler concentra as conexões das instâncias.
--      NÃO use a conexão direta (porta 5432) na Vercel.
--   5. A connection string (com a senha) entra SÓ na tela segura de
--      variáveis de ambiente da Vercel, como DATABASE_URL — nunca no
--      código, nunca no chat, nunca no GitHub.
--
-- Observação: o app também cria estas tabelas sozinho na primeira
-- requisição (src/db.js), então colar este arquivo é uma confirmação
-- extra, não um ponto único de falha. O isolamento entre lojas é feito
-- em toda consulta do backend com filtro por store_id; o RLS abaixo,
-- sem políticas públicas, bloqueia acesso direto pelas chaves
-- anon/authenticated da API pública do Supabase.
-- ============================================================================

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
  ALTER TABLE stores ADD COLUMN IF NOT EXISTS pix_key text;
  ALTER TABLE stores ADD COLUMN IF NOT EXISTS pix_receiver_name text;
  ALTER TABLE stores ADD COLUMN IF NOT EXISTS pix_receiver_city text;
  -- Código público da loja (LL-XXXXXX), gerado pelo app também para lojas antigas.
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
-- Migração idempotente para bancos criados antes de categoria/imagem do produto.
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
  ALTER TABLE customers ADD COLUMN IF NOT EXISTS whatsapp text;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS access_token_hash text;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS txid text;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS pix_payload text;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS paid_at timestamptz;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivered_at timestamptz;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS canceled_at timestamptz;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS updated_at timestamptz;
  -- Compra protegida: colunas em orders/stores (ambas já com RLS abaixo).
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

-- Solicitações de pagamento Pix manual (aprovação pelo admin)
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

-- Planos (preços ainda como hipótese)
INSERT INTO plans(code,name,price_cents,max_products,description) VALUES
  ('gratis','Grátis',0,5,'Até 5 produtos para começar'),
  ('pro','Pro',2990,100,'Até 100 produtos, entrega automática e relatórios'),
  ('loja','Loja',5990,NULL,'Produtos ilimitados, lista de fornecedores e recursos avançados')
ON CONFLICT (code) DO NOTHING;

-- RLS ligado em tudo, sem políticas públicas (ver cabeçalho).
CREATE TABLE IF NOT EXISTS rate_limit_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  bucket_hash text NOT NULL,
  created_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rate_limit_bucket ON rate_limit_events(bucket_hash, created_at);

-- Histórico de ativações de plano (manual/cortesia/pagamento externo/Pix/Asaas).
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

-- Verificação da loja (solicitação do vendedor + decisão do admin, sem documento).
CREATE TABLE IF NOT EXISTS store_verifications (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  store_id bigint NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  requested_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  decided_by_email text
);
CREATE INDEX IF NOT EXISTS idx_store_verifications_status ON store_verifications(status, id);
CREATE INDEX IF NOT EXISTS idx_store_verifications_store ON store_verifications(store_id, id DESC);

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

-- Chat vendedor <-> comprador (comprador sem cadastro, token como hash).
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
ALTER TABLE chat_conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE chat_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE chat_reports ENABLE ROW LEVEL SECURITY;
