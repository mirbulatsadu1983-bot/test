// Доступ к данным магазина в Supabase.
// Сервер работает с секретным ключом, браузер к базе напрямую не обращается.
import { createClient } from "@supabase/supabase-js";

const url = process.env.SUPABASE_URL;
const key = process.env.SUPABASE_SECRET_KEY;

export const dbConfigured = Boolean(url && key);

const supabase = dbConfigured
  ? createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } })
  : null;

function check({ data, error }) {
  if (error) throw new Error(`Supabase: ${error.message}`);
  return data;
}

// Каталог меняется редко: держим его в памяти экземпляра функции 60 секунд.
let productCache = { at: 0, list: [] };
export async function getProducts() {
  if (Date.now() - productCache.at < 60_000 && productCache.list.length) return productCache.list;
  const rows = check(
    await supabase
      .from("products")
      .select("id, name, category, price, rating, stock, emoji, description")
      .order("sort_order")
  );
  const list = rows.map((r) => ({ ...r, rating: Number(r.rating) }));
  productCache = { at: Date.now(), list };
  return list;
}

export async function findProduct(id) {
  return (await getProducts()).find((p) => p.id === id);
}

export function invalidateProducts() {
  productCache.at = 0;
}

export async function getCart(sessionId) {
  return check(await supabase.from("cart_items").select("product_id, qty").eq("session_id", sessionId));
}

export async function setCartQty(sessionId, productId, qty) {
  if (qty <= 0) {
    check(await supabase.from("cart_items").delete().eq("session_id", sessionId).eq("product_id", productId));
  } else {
    check(
      await supabase
        .from("cart_items")
        .upsert({ session_id: sessionId, product_id: productId, qty, updated_at: new Date().toISOString() })
    );
  }
}

export async function checkout(sessionId) {
  const { data, error } = await supabase.rpc("checkout", { p_session_id: sessionId });
  if (error) return { error: error.message };
  invalidateProducts(); // остатки изменились
  return data;
}

export async function getChatHistory(sessionId) {
  const row = check(
    await supabase.from("chat_sessions").select("messages").eq("session_id", sessionId).maybeSingle()
  );
  return row?.messages ?? [];
}

export async function saveChatHistory(sessionId, messages) {
  check(
    await supabase
      .from("chat_sessions")
      .upsert({ session_id: sessionId, messages, updated_at: new Date().toISOString() })
  );
}
