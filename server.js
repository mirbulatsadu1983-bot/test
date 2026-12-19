import "dotenv/config";
import express from "express";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import { products, findProduct } from "./products.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(express.json({ limit: "100kb" }));
app.use(express.static(path.join(here, "public")));

// Клиент берёт ключ из ANTHROPIC_API_KEY (или из профиля `ant auth login`).
const client = new Anthropic();
const MODEL = process.env.CLAUDE_MODEL || "claude-opus-5-5";
const STORE_NAME = process.env.STORE_NAME || "ТехноМаркет";

// ---------- Сессии: корзина и история чата (в памяти) ----------
// Для продакшена замените на Redis или базу данных.
const sessions = new Map();
const MAX_SESSIONS = 5000;
const MAX_HISTORY_MESSAGES = 60;
const MAX_TOOL_ROUNDS = 8;

function getSession(req) {
  const raw = String(req.get("x-session-id") || "");
  const id = /^[a-zA-Z0-9-]{8,64}$/.test(raw) ? raw : crypto.randomUUID();
  let s = sessions.get(id);
  if (!s) {
    if (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
    s = { id, cart: new Map(), messages: [], busy: false };
    sessions.set(id, s);
  }
  return s;
}

function cartView(s) {
  const items = [...s.cart.entries()].map(([id, qty]) => {
    const p = findProduct(id);
    return { id, name: p.name, emoji: p.emoji, price: p.price, qty, sum: p.price * qty };
  });
  return { items, total: items.reduce((t, i) => t + i.sum, 0), count: items.reduce((t, i) => t + i.qty, 0) };
}

function setQty(s, id, qty) {
  const p = findProduct(id);
  if (!p) return { ok: false, error: `Товар ${id} не найден` };
  const q = Math.max(0, Math.min(Math.floor(Number(qty) || 0), p.stock));
  if (q === 0) s.cart.delete(id);
  else s.cart.set(id, q);
  return { ok: true, qty: q, stock: p.stock };
}

// ---------- REST API магазина ----------
app.get("/api/products", (_req, res) => res.json({ store: STORE_NAME, products }));

app.get("/api/cart", (req, res) => {
  const s = getSession(req);
  res.json({ sessionId: s.id, cart: cartView(s) });
});

app.post("/api/cart", (req, res) => {
  const s = getSession(req);
  const { productId, qty, delta } = req.body || {};
  const current = s.cart.get(productId) || 0;
  const r = setQty(s, productId, delta !== undefined ? current + Number(delta) : qty);
  if (!r.ok) return res.status(400).json({ error: r.error });
  res.json({ sessionId: s.id, cart: cartView(s) });
});

app.post("/api/checkout", (req, res) => {
  const s = getSession(req);
  const cart = cartView(s);
  if (!cart.count) return res.status(400).json({ error: "Корзина пуста" });
  const orderId = "ORD-" + crypto.randomBytes(3).toString("hex").toUpperCase();
  s.cart.clear();
  // Демо: здесь можно подключить платёжный сервис и сохранение заказа.
  res.json({ sessionId: s.id, orderId, total: cart.total, cart: cartView(s) });
});

// ---------- ИИ-консультант ----------
// Системный промпт и набор инструментов не меняются между запросами:
// так работает кэширование промпта, а история диалога только дописывается.
const categories = [...new Set(products.map((p) => p.category))];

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

Категории каталога: ${categories.join(", ")}.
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
        category: { type: "string", description: `Категория: одна из ${categories.join(", ")}; пустая строка, чтобы не фильтровать` },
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

function runTool(s, name, input) {
  if (name === "search_products") {
    const words = String(input.query || "").toLowerCase().split(/\s+/).filter(Boolean);
    const cat = String(input.category || "").toLowerCase();
    const max = Number(input.max_price) || 0;
    const found = products.filter((p) => {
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
    const r = setQty(s, input.product_id, input.quantity);
    if (!r.ok) return { error: r.error };
    const note = r.qty < input.quantity ? `В наличии только ${r.stock} шт.` : undefined;
    return { ok: true, note, cart: cartView(s) };
  }
  return { error: `Неизвестный инструмент ${name}` };
}

function cartSummary(s) {
  const c = cartView(s);
  if (!c.count) return "Корзина: пусто";
  return "Корзина: " + c.items.map((i) => `${i.name} (${i.id}) × ${i.qty}`).join("; ") + `; итого ${c.total} ₽`;
}

app.post("/api/chat", async (req, res) => {
  const s = getSession(req);
  const text = String(req.body?.message || "").trim().slice(0, 2000);
  if (!text) return res.status(400).json({ error: "Пустое сообщение" });
  if (!process.env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN) {
    return res.status(503).json({ sessionId: s.id, error: "ИИ-консультант не настроен: на сервере не задан ключ API.", cart: cartView(s) });
  }
  if (s.busy) return res.status(429).json({ error: "Подождите, консультант ещё отвечает" });

  // История только дописывается. Если она стала слишком длинной, начинаем диалог заново.
  if (s.messages.length > MAX_HISTORY_MESSAGES) s.messages = [];

  s.busy = true;
  const startLength = s.messages.length;
  s.messages.push({ role: "user", content: `[${cartSummary(s)}]\n\n${text}` });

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
        messages: s.messages,
      });

      if (response.stop_reason === "refusal") {
        s.messages.length = startLength; // убираем ход, на который модель отказалась отвечать
        return res.json({
          sessionId: s.id,
          reply: "Извините, с этим я помочь не могу. Давайте подберём что-нибудь из техники?",
          cart: cartView(s),
        });
      }

      // Добавляем ответ целиком, включая блоки размышлений: так требует API.
      s.messages.push({ role: "assistant", content: response.content });
      reply = response.content
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join("\n")
        .trim();

      if (response.stop_reason === "pause_turn") continue;
      if (response.stop_reason !== "tool_use") break;

      const results = response.content
        .filter((b) => b.type === "tool_use")
        .map((b) => ({
          type: "tool_result",
          tool_use_id: b.id,
          content: JSON.stringify(runTool(s, b.name, b.input)),
        }));
      s.messages.push({ role: "user", content: results });

      if (round === MAX_TOOL_ROUNDS - 1) {
        // Ходы закончились, а последнее сообщение — результаты инструментов: начинаем историю заново.
        s.messages = [];
      }
    }
    res.json({ sessionId: s.id, reply: reply || "Готово! Чем ещё помочь?", cart: cartView(s) });
  } catch (err) {
    s.messages.length = startLength;
    let msg = "Консультант временно недоступен. Попробуйте ещё раз чуть позже.";
    if (err instanceof Anthropic.AuthenticationError) {
      console.error("Неверный или отсутствующий ключ: задайте ANTHROPIC_API_KEY в .env");
      msg = "ИИ-консультант не настроен: на сервере не задан ключ API.";
    } else if (err instanceof Anthropic.RateLimitError) {
      console.error("Превышен лимит запросов к Claude API");
      msg = "Сейчас слишком много запросов. Попробуйте через минуту.";
    } else if (err instanceof Anthropic.APIError) {
      console.error(`Ошибка Claude API ${err.status}:`, err.message);
    } else {
      console.error(err);
    }
    res.status(502).json({ sessionId: s.id, error: msg, cart: cartView(s) });
  } finally {
    s.busy = false;
  }
});

const PORT = Number(process.env.PORT) || 3000;
app.listen(PORT, () => {
  console.log(`${STORE_NAME}: http://localhost:${PORT}`);
  if (!process.env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN) {
    console.warn("Внимание: ANTHROPIC_API_KEY не задан. Магазин работает, но ИИ-чат отвечать не будет.");
  }
});
