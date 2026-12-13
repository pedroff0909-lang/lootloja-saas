-- LootLoja — schema Postgres/Supabase de produção (multi-tenant).
-- O dev local usa SQLite (src/db.js) com as mesmas tabelas.
-- Em produção: rode este arquivo no Postgres/Supabase, aponte o backend para ele
-- e mantenha TODA consulta filtrada por store_id (defesa em profundidade com RLS).
-- RLS abaixo usa a configuração de sessão app.store_id, definida pelo backend
-- após o login:  SELECT set_config('app.store_id', '<id da loja>', true);
-- Webhooks/jobs usam a role de serviço (service_role), que ignora RLS de propósito
-- e só escreve em payments/subscriptions/webhook_events.

create table if not exists users (
  id bigint generated always as identity primary key,
  name text not null,
  email text not null unique,
  password_hash text not null,
  created_at timestamptz not null default now()
);
create table if not exists stores (
  id bigint generated always as identity primary key,
  owner_user_id bigint not null references users(id),
  name text not null,
  slug text not null unique,
  created_at timestamptz not null default now()
);
create table if not exists memberships (
  store_id bigint not null references stores(id) on delete cascade,
  user_id bigint not null references users(id) on delete cascade,
  role text not null default 'owner' check (role in ('owner','admin','staff')),
  primary key (store_id, user_id)
);
create table if not exists sessions (
  id bigint generated always as identity primary key,
  user_id bigint not null references users(id) on delete cascade,
  token_hash text not null unique,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
create table if not exists password_resets (
  id bigint generated always as identity primary key,
  user_id bigint not null references users(id) on delete cascade,
  token_hash text not null unique,
  expires_at timestamptz not null,
  used_at timestamptz,
  created_at timestamptz not null default now()
);
create table if not exists plans (
  code text primary key,
  name text not null,
  price_cents integer not null,
  max_products integer,
  description text not null
);
insert into plans(code,name,price_cents,max_products,description) values
  ('gratis','Grátis',0,5,'Até 5 produtos para começar'),
  ('pro','Pro',2990,100,'Até 100 produtos, entrega automática e relatórios'),
  ('loja','Loja',5990,null,'Produtos ilimitados e recursos avançados')
on conflict (code) do nothing;

create table if not exists subscriptions (
  id bigint generated always as identity primary key,
  store_id bigint not null unique references stores(id) on delete cascade,
  plan_code text not null default 'gratis' references plans(code),
  pending_plan_code text references plans(code),
  status text not null default 'active' check (status in ('active','pending','past_due','canceled')),
  provider text,
  provider_customer_id text,
  provider_subscription_id text,
  current_period_end timestamptz,
  grace_until timestamptz,
  canceled_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create table if not exists products (
  id bigint generated always as identity primary key,
  store_id bigint not null references stores(id) on delete cascade,
  name text not null,
  description text not null default '',
  price_cents integer not null check (price_cents >= 0),
  active boolean not null default true,
  created_at timestamptz not null default now()
);
create index if not exists idx_products_store on products(store_id, active);
create table if not exists stock_codes (
  id bigint generated always as identity primary key,
  store_id bigint not null references stores(id) on delete cascade,
  product_id bigint not null references products(id) on delete cascade,
  code text not null,
  status text not null default 'available' check (status in ('available','delivered')),
  delivered_order_id bigint,
  created_at timestamptz not null default now()
);
create table if not exists customers (
  id bigint generated always as identity primary key,
  store_id bigint not null references stores(id) on delete cascade,
  name text not null,
  email text not null,
  created_at timestamptz not null default now(),
  unique (store_id, email)
);
create table if not exists orders (
  id bigint generated always as identity primary key,
  store_id bigint not null references stores(id) on delete cascade,
  product_id bigint not null references products(id),
  customer_id bigint references customers(id),
  status text not null default 'paid' check (status in ('pending','paid','delivered','canceled','refunded')),
  total_cents integer not null,
  delivered_code text,
  created_at timestamptz not null default now()
);
create table if not exists payments (
  id bigint generated always as identity primary key,
  store_id bigint not null references stores(id) on delete cascade,
  subscription_id bigint references subscriptions(id),
  provider text not null,
  provider_payment_id text unique,
  plan_code text references plans(code),
  amount_cents integer not null,
  status text not null default 'pending' check (status in ('pending','confirmed','overdue','canceled','refunded')),
  invoice_url text,
  pix_payload text,
  due_date date,
  paid_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create table if not exists webhook_events (
  id bigint generated always as identity primary key,
  provider text not null,
  event_id text not null,
  event_type text not null,
  payload_json jsonb not null,
  processed_at timestamptz not null default now(),
  unique (provider, event_id)
);
create table if not exists email_outbox (
  id bigint generated always as identity primary key,
  store_id bigint references stores(id) on delete set null,
  to_email text not null,
  template text not null,
  subject text not null,
  body text not null,
  status text not null default 'queued' check (status in ('queued','sent','failed')),
  provider text not null default 'mock',
  error text,
  created_at timestamptz not null default now(),
  sent_at timestamptz
);
create table if not exists audit_log (
  id bigint generated always as identity primary key,
  store_id bigint references stores(id) on delete set null,
  user_id bigint references users(id) on delete set null,
  action text not null,
  details_json jsonb not null default '{}',
  created_at timestamptz not null default now()
);

-- Isolamento (RLS): cada loja só enxerga as próprias linhas.
do $$
declare t text;
begin
  foreach t in array array['products','stock_codes','customers','orders','payments','subscriptions']
  loop
    execute format('alter table %I enable row level security', t);
    execute format('drop policy if exists %I on %I', t || '_isolamento', t);
    execute format(
      'create policy %I on %I using (store_id = nullif(current_setting(''app.store_id'', true), '''')::bigint)
       with check (store_id = nullif(current_setting(''app.store_id'', true), '''')::bigint)',
      t || '_isolamento', t);
  end loop;
end $$;
alter table webhook_events enable row level security;
alter table email_outbox enable row level security;
alter table audit_log enable row level security;
-- Sem políticas públicas nessas três: só a role de serviço do backend acessa.
