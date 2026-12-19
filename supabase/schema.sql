-- Схема базы магазина (уже применена к проекту Supabase как миграция shop_schema).
-- Чтобы развернуть её в новом проекте: выполните этот файл, затем seed.sql.

-- Каталог
create table public.products (
  id text primary key,
  name text not null,
  category text not null,
  price integer not null check (price >= 0),
  rating numeric(2,1) not null default 0,
  stock integer not null default 0 check (stock >= 0),
  emoji text not null default '📦',
  description text not null default '',
  sort_order integer not null default 0,
  created_at timestamptz not null default now()
);

-- Корзины (сессия покупателя = случайный UUID из браузера)
create table public.cart_items (
  session_id uuid not null,
  product_id text not null references public.products(id) on delete cascade,
  qty integer not null check (qty > 0),
  updated_at timestamptz not null default now(),
  primary key (session_id, product_id)
);
create index cart_items_product_id_idx on public.cart_items (product_id);

-- История диалога с ИИ-консультантом (только дописывается)
create table public.chat_sessions (
  session_id uuid primary key,
  messages jsonb not null default '[]'::jsonb,
  updated_at timestamptz not null default now()
);

-- Заказы
create table public.orders (
  id text primary key,
  session_id uuid not null,
  total integer not null check (total >= 0),
  status text not null default 'new',
  created_at timestamptz not null default now()
);
create index orders_session_id_idx on public.orders (session_id);

create table public.order_items (
  order_id text not null references public.orders(id) on delete cascade,
  product_id text not null references public.products(id),
  name text not null,
  price integer not null,
  qty integer not null check (qty > 0),
  primary key (order_id, product_id)
);
create index order_items_product_id_idx on public.order_items (product_id);

-- RLS на всех таблицах. Политик для anon/authenticated нет:
-- данные читает и пишет только сервер магазина с секретным ключом.
alter table public.products enable row level security;
alter table public.cart_items enable row level security;
alter table public.chat_sessions enable row level security;
alter table public.orders enable row level security;
alter table public.order_items enable row level security;

revoke all on public.products, public.cart_items, public.chat_sessions, public.orders, public.order_items from anon, authenticated;
grant select, insert, update, delete on public.products, public.cart_items, public.chat_sessions, public.orders, public.order_items to service_role;

-- Атомарное оформление заказа: проверка остатков, списание, очистка корзины
create or replace function public.checkout(p_session_id uuid)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_order_id text := 'ORD-' || upper(substr(md5(gen_random_uuid()::text), 1, 6));
  v_total integer;
  v_short text;
begin
  select p.name into v_short
  from public.cart_items c join public.products p on p.id = c.product_id
  where c.session_id = p_session_id and c.qty > p.stock
  limit 1;
  if v_short is not null then
    raise exception 'Недостаточно товара на складе: %', v_short;
  end if;

  select coalesce(sum(c.qty * p.price), 0) into v_total
  from public.cart_items c join public.products p on p.id = c.product_id
  where c.session_id = p_session_id;
  if v_total = 0 then
    raise exception 'Корзина пуста';
  end if;

  insert into public.orders (id, session_id, total) values (v_order_id, p_session_id, v_total);
  insert into public.order_items (order_id, product_id, name, price, qty)
    select v_order_id, p.id, p.name, p.price, c.qty
    from public.cart_items c join public.products p on p.id = c.product_id
    where c.session_id = p_session_id;
  update public.products p set stock = p.stock - c.qty
    from public.cart_items c
    where c.session_id = p_session_id and c.product_id = p.id;
  delete from public.cart_items where session_id = p_session_id;

  return jsonb_build_object('orderId', v_order_id, 'total', v_total);
end;
$$;

revoke execute on function public.checkout(uuid) from public, anon, authenticated;
grant execute on function public.checkout(uuid) to service_role;
