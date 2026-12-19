import "dotenv/config";
import express from "express";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import * as db from "./db.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(express.json({ limit: "100kb" }));
// Локально раздаём public/ сами; на Vercel эти файлы отдаёт CDN.
app.use(express.static(path.join(here, "public")));

// Клиент берёт ключ из ANTHROPIC_API_KEY (или из профиля `ant auth login`).
const client = new Anthropic();
const MODEL = process.env.CLAUDE_MODEL || "claude-opus-5-5";
const STORE_NAME = process.env.STORE_NAME || "ТехноМаркет";
const MAX_HISTORY_MESSAGES = 60;
const MAX_TOOL_ROUNDS = 8;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function sessionId(req) {
  const raw = String(req.get("x-session-id") || "");
  return UUID_RE.test(raw) ? raw.toLowerCase() : crypto.randomUUID();
}

// Оборачивает обработчик: ошибки базы превращаются в понятный ответ.
const route = (fn) => async (req, res) => {
  if (!db.dbConfigured) {
    return res.status(503).json({ error: "Магазин не настроен: на сервере не заданы SUPABASE_URL и SUPABASE_SECRET_KEY." });
  }
  try {
    await fn(req, res, sessionId(req));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Ошибка сервера. Попробуйте ещё раз." });
  }
};

async function cartView(sid) {
  const rows = await db.getCart(sid);
  const products = await db.getProducts();
  const items = rows
    .map((r) => {
      const p = products.find((x) => x.id === r.product_id);
      return p && { id: p.id, name: p.name, emoji: p.emoji, price: p.price, qty: r.qty, sum: p.price * r.qty };
    })
    .filter(Boolean);
  return { items, total: items.reduce((t, i) => t + i.sum, 0), count: items.reduce((t, i) => t + i.qty, 0) };
}

async function setQty(sid, productId, qty) {
  const p = await db.findProduct(productId);
  if (!p) return { ok: false, error: `Товар ${productId} не найден` };
  const q = Math.max(0, Math.min(Math.floor(Number(qty) || 0), p.stock));
  await db.setCartQty(sid, productId, q);
  return { ok: true, qty: q, stock: p.stock };
}

// ---------- REST API магазина ----------
app.get("/api/products", route(async (_req, res) => {
  res.json({ store: STORE_NAME, products: await db.getProducts() });
}));

app.get("/api/cart", route(async (_req, res, sid) => {
  res.json({ sessionId: sid, cart: await cartView(sid) });
}));

app.post("/api/cart", route(async (req, res, sid) => {
  const { productId, qty, delta } = req.body || {};
  let target = qty;
  if (delta !== undefined) {
    const row = (await db.getCart(sid)).find((r) => r.product_id === productId);
    target = (row?.qty || 0) + Number(delta);
  }
  const r = await setQty(sid, String(productId || ""), target);
  if (!r.ok) return res.status(400).json({ error: r.error });
  res.json({ sessionId: sid, cart: await cartView(sid) });
}));

app.post("/api/checkout", route(async (_req, res, sid) => {
  const r = await db.checkout(sid);
  if (r.error) return res.status(400).json({ sessionId: sid, error: r.error, cart: await cartView(sid) });
  // Демо: здесь можно подключить платёжный сервис.
  res.json({ sessionId: sid, orderId: r.orderId, total: r.total, cart: await cartView(sid) });
}));

// ---------- ИИ-консультант ----------
// Системный промпт и набор инструментов не меняются между запросами:
// так работает кэширование промпта, а история диалога только дописывается.
const CATEGORIES = ["Смартфоны", "Аудио", "Ноутбуки", "Планшеты", "Гаджеты", "Аксессуары"];

const SYSTEM = `Ты — дружелюбный ИИ-консультант интернет-магазина электроники «${STORE_NAME}».
Помогай покупателям выбрать технику, сравнивай товары, отвечай на вопросы и оформляй корзину.

Правила:
- Отвечай по-русски, кратко и по делу: обычно 2–5 предложений или короткий список.
- Сведения о товарах (наличие, цены, характеристики) бери только из инструментов, ничего не выдумывай. Если подходящего товара нет, скажи об этом честно и предложи ближайшую альтернативу из каталога.
- Цены пиши в рублях, например «17 990 ₽».
- Добавляй товар в корзину или убирай его, только если покупатель об этом попросил или явно согласился.
- Упоминая товар, называй его точное название из каталога.
- Оплату и доставку ты не оформляешь: для оформления заказа предложи нажать «Оформить заказ» в корзине.
- Доставка по всей России 1–5 дней, бесплатно от 5 000 ₽; возврат в течение 14 дней; гарантия 1 год.
- На вопросы, не связанные с магазином и техникой, вежливо возвращай разговор к покупкам.

Основные категории каталога: ${CATEGORIES.join(", ")}.
В начале каждого сообщения покупателя в квадратных скобках указано текущее содержимое его корзины.`;

const TOOLS = [
  {
    name: "search_products",
    description:
      "Ищет товары в каталоге магазина. Возвращает id, название, категорию, цену, рейтинг, наличие и описание. Пустая строка или 0 в параметре означает, что этот фильтр не применяется. Чтобы увидеть весь каталог, вызови с пустыми фильтрами.",
    strict: true,
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Слова для поиска по названию и описанию, например «шумоподавление»; пустая строка, чтобы не фильтровать" },
        category: { type: "string", description: `Категория, например ${CATEGORIES.join(", ")}; пустая строка, чтобы не фильтровать` },
        max_price: { type: "number", description: "Максимальная цена в рублях; 0, чтобы не ограничивать" },
      },
      required: ["query", "category", "max_price"],
      additionalProperties: false,
    },
  },
  {
    name: "update_cart",
    description:
      "Меняет корзину покупателя: задаёт количество товара. quantity 0 удаляет товар. Вызывай, только когда покупатель попросил добавить, изменить или убрать товар. Возвращает новое содержимое корзины.",
    strict: true,
    input_schema: {
      type: "object",
      properties: {
        product_id: { type: "string", description: "id товара из search_products, например p3" },
        quantity: { type: "integer", description: "Новое количество этого товара в корзине (0, чтобы удалить)" },
      },
      required: ["product_id", "quantity"],
      additionalProperties: false,
    },
  },
];

async function runTool(sid, name, input) {
  if (name === "search_products") {
    const words = String(input.query || "").toLowerCase().split(/\s+/).filter(Boolean);
    const cat = String(input.category || "").toLowerCase();
    const max = Number(input.max_price) || 0;
    const found = (await db.getProducts()).filter((p) => {
      const text = `${p.name} ${p.category} ${p.description}`.toLowerCase();
      return (
        (!cat || p.category.toLowerCase() === cat) &&
        (!max || p.price <= max) &&
        (words.length === 0 || words.some((w) => text.includes(w)))
      );
    });
    return { results: found, count: found.length };
  }
  if (name === "update_cart") {
    const r = await setQty(sid, input.product_id, input.quantity);
    if (!r.ok) return { error: r.error };
    const note = r.qty < input.quantity ? `В наличии только ${r.stock} шт.` : undefined;
    return { ok: true, note, cart: await cartView(sid) };
  }
  return { error: `Неизвестный инструмент ${name}` };
}

async function cartSummary(sid) {
  const c = await cartView(sid);
  if (!c.count) return "Корзина: пусто";
  return "Корзина: " + c.items.map((i) => `${i.name} (${i.id}) × ${i.qty}`).join("; ") + `; итого ${c.total} ₽`;
}

app.post("/api/chat", route(async (req, res, sid) => {
  const text = String(req.body?.message || "").trim().slice(0, 2000);
  if (!text) return res.status(400).json({ error: "Пустое сообщение" });
  if (!process.env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN) {
    return res.status(503).json({ sessionId: sid, error: "ИИ-консультант не настроен: на сервере не задан ключ API.", cart: await cartView(sid) });
  }

  // История хранится в Supabase и только дописывается. Слишком длинную начинаем заново.
  let messages = await db.getChatHistory(sid);
  if (messages.length > MAX_HISTORY_MESSAGES) messages = [];
  messages.push({ role: "user", content: `[${await cartSummary(sid)}]\n\n${text}` });

  try {
    let reply = "";
    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      const response = await client.beta.messages.create({
        model: MODEL,
        max_tokens: 16000,
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default", // если модель откажет, запрос продолжит подходящая резервная модель
        output_config: { effort: "low" }, // для чата быстрее и дешевле; повысьте, если ответы слабые
        cache_control: { type: "ephemeral" },
        system: SYSTEM,
        tools: TOOLS,
        messages,
      });

      if (response.stop_reason === "refusal") {
        // Ход, на который модель отказалась отвечать, в историю не сохраняем.
        return res.json({
          sessionId: sid,
          reply: "Извините, с этим я помочь не могу. Давайте подберём что-нибудь из техники?",
          cart: await cartView(sid),
        });
      }

      // Добавляем ответ целиком, включая блоки размышлений: так требует API.
      messages.push({ role: "assistant", content: response.content });
      reply = response.content
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join("\n")
        .trim();

      if (response.stop_reason === "pause_turn") continue;
      if (response.stop_reason !== "tool_use") break;

      const results = [];
      for (const b of response.content.filter((x) => x.type === "tool_use")) {
        results.push({ type: "tool_result", tool_use_id: b.id, content: JSON.stringify(await runTool(sid, b.name, b.input)) });
      }
      messages.push({ role: "user", content: results });

      // Ходы закончились, а последнее сообщение — результаты инструментов: начинаем историю заново.
      if (round === MAX_TOOL_ROUNDS - 1) messages = [];
    }
    await db.saveChatHistory(sid, messages);
    res.json({ sessionId: sid, reply: reply || "Готово! Чем ещё помочь?", cart: await cartView(sid) });
  } catch (err) {
    let msg = "Консультант временно недоступен. Попробуйте ещё раз чуть позже.";
    if (err instanceof Anthropic.AuthenticationError) {
      console.error("Неверный ключ: проверьте ANTHROPIC_API_KEY");
      msg = "ИИ-консультант не настроен: ключ API на сервере неверный.";
    } else if (err instanceof Anthropic.RateLimitError) {
      console.error("Превышен лимит запросов к Claude API");
      msg = "Сейчас слишком много запросов. Попробуйте через минуту.";
    } else if (err instanceof Anthropic.APIError) {
      console.error(`Ошибка Claude API ${err.status}:`, err.message);
    } else {
      console.error(err);
    }
    res.status(502).json({ sessionId: sid, error: msg, cart: await cartView(sid).catch(() => undefined) });
  }
}));

// На Vercel приложение запускается как функция, локально — как обычный сервер.
if (!process.env.VERCEL) {
  const PORT = Number(process.env.PORT) || 3000;
  app.listen(PORT, () => {
    console.log(`${STORE_NAME}: http://localhost:${PORT}`);
    if (!db.dbConfigured) console.warn("Внимание: не заданы SUPABASE_URL и SUPABASE_SECRET_KEY.");
    if (!process.env.ANTHROPIC_API_KEY) console.warn("Внимание: ANTHROPIC_API_KEY не задан, ИИ-чат отвечать не будет.");
  });
}

export default app;
