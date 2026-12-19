(() => {
  const $ = (s) => document.querySelector(s);
  const rub = (n) => n.toLocaleString("ru-RU") + " ₽";
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  let sessionId = localStorage.getItem("shop-session") || "";
  let products = [];
  let cart = { items: [], total: 0, count: 0 };
  let category = "Все";

  async function api(url, body) {
    const res = await fetch(url, {
      method: body ? "POST" : "GET",
      headers: { "Content-Type": "application/json", ...(sessionId ? { "X-Session-Id": sessionId } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (data.sessionId && data.sessionId !== sessionId) {
      sessionId = data.sessionId;
      localStorage.setItem("shop-session", sessionId);
    }
    if (data.cart) setCart(data.cart);
    if (!res.ok) throw new Error(data.error || "Ошибка сервера");
    return data;
  }

  // ---------- Каталог ----------
  function renderCategories() {
    const cats = ["Все", ...new Set(products.map((p) => p.category))];
    $("#categories").innerHTML = cats
      .map((c) => `<button class="chip${c === category ? " active" : ""}" data-cat="${esc(c)}">${esc(c)}</button>`)
      .join("");
  }

  function renderGrid() {
    const q = $("#search").value.trim().toLowerCase();
    const list = products.filter(
      (p) =>
        (category === "Все" || p.category === category) &&
        (!q || `${p.name} ${p.description} ${p.category}`.toLowerCase().includes(q))
    );
    $("#empty").hidden = list.length > 0;
    $("#grid").innerHTML = list
      .map(
        (p) => `
      <article class="card" id="card-${p.id}">
        <div class="card-img">${p.emoji}</div>
        <div class="card-cat">${esc(p.category)}</div>
        <h3>${esc(p.name)}</h3>
        <p>${esc(p.description)}</p>
        <div class="card-meta"><span>★ ${p.rating}</span><span>В наличии: ${p.stock}</span></div>
        <div class="card-buy">
          <span class="price">${rub(p.price)}</span>
          <button class="btn primary" data-add="${p.id}">В корзину</button>
        </div>
      </article>`
      )
      .join("");
  }

  // ---------- Корзина ----------
  function setCart(next) {
    const prev = cart.count;
    cart = next;
    $("#cart-count").textContent = cart.count;
    if (cart.count !== prev) {
      const b = $("#cart-btn");
      b.classList.remove("bump");
      void b.offsetWidth;
      b.classList.add("bump");
    }
    $("#cart-total").textContent = rub(cart.total);
    $("#checkout").disabled = cart.count === 0;
    $("#cart-items").innerHTML = cart.items.length
      ? cart.items
          .map(
            (i) => `
        <div class="cart-row">
          <div class="em">${i.emoji}</div>
          <div><div class="nm">${esc(i.name)}</div><div class="pr">${rub(i.price)} × ${i.qty} = ${rub(i.sum)}</div></div>
          <div class="qty">
            <button data-delta="-1" data-id="${i.id}" aria-label="Меньше">−</button>
            <span>${i.qty}</span>
            <button data-delta="1" data-id="${i.id}" aria-label="Больше">+</button>
          </div>
        </div>`
          )
          .join("")
      : `<p class="empty">Корзина пуста.<br/>Попросите ИИ-консультанта подобрать что-нибудь!</p>`;
  }

  function openCart(open) {
    $("#cart").classList.toggle("open", open);
    $("#cart").setAttribute("aria-hidden", String(!open));
    $("#overlay").hidden = !open;
  }

  function toast(text) {
    const t = $("#toast");
    t.textContent = text;
    t.hidden = false;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => (t.hidden = true), 2600);
  }

  // ---------- Чат ----------
  const log = $("#chat-log");
  const history = JSON.parse(sessionStorage.getItem("shop-chat") || "[]");

  function linkify(text) {
    let html = esc(text).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>");
    // Названия товаров в ответе становятся ссылками на карточки.
    for (const p of [...products].sort((a, b) => b.name.length - a.name.length)) {
      const name = esc(p.name);
      if (html.includes(name)) {
        html = html.split(name).join(`<span class="prod-link" data-goto="${p.id}">${name}</span>`);
      }
    }
    return html;
  }

  function addMsg(role, text, save = true) {
    const el = document.createElement("div");
    el.className = "msg " + role;
    if (role === "bot") el.innerHTML = linkify(text);
    else el.textContent = text;
    log.appendChild(el);
    log.scrollTop = log.scrollHeight;
    if (save && role !== "err") {
      history.push({ role, text });
      sessionStorage.setItem("shop-chat", JSON.stringify(history.slice(-50)));
    }
    return el;
  }

  function addNote(text) {
    const el = document.createElement("div");
    el.className = "cart-note";
    el.textContent = text;
    log.appendChild(el);
    log.scrollTop = log.scrollHeight;
  }

  function openChat(open) {
    $("#chat").hidden = !open;
    $("#chat-fab").hidden = open;
    if (open) {
      if (!log.children.length) {
        if (history.length) history.forEach((m) => addMsg(m.role, m.text, false));
        else addMsg("bot", "Здравствуйте! 👋 Я ИИ-консультант магазина. Помогу подобрать технику под ваши задачи и бюджет, сравню модели и добавлю товары в корзину. Что ищете?");
      }
      $("#chat-suggest").hidden = history.length > 0;
      setTimeout(() => $("#chat-input").focus(), 50);
    }
  }

  let sending = false;
  async function send(text) {
    text = text.trim();
    if (!text || sending) return;
    sending = true;
    $("#chat-suggest").hidden = true;
    $("#chat-input").value = "";
    $("#chat-form .send").disabled = true;
    addMsg("user", text);
    const typing = addMsg("bot", "", false);
    typing.innerHTML = '<span class="typing"><i></i><i></i><i></i></span>';
    const before = cart.count;
    try {
      const data = await api("/api/chat", { message: text });
      typing.remove();
      addMsg("bot", data.reply);
      if (cart.count !== before) addNote(`🛒 Корзина обновлена: ${cart.count} шт. на ${rub(cart.total)}`);
    } catch (e) {
      typing.remove();
      addMsg("err", e.message);
    } finally {
      sending = false;
      $("#chat-form .send").disabled = false;
      $("#chat-input").focus();
    }
  }

  // ---------- События ----------
  document.addEventListener("click", async (e) => {
    const t = e.target.closest("button, [data-goto]");
    if (!t) return;
    if (t.dataset.cat) {
      category = t.dataset.cat;
      renderCategories();
      renderGrid();
    } else if (t.dataset.add) {
      try {
        await api("/api/cart", { productId: t.dataset.add, delta: 1 });
        toast("Добавлено в корзину");
      } catch (err) {
        toast(err.message);
      }
    } else if (t.dataset.delta) {
      await api("/api/cart", { productId: t.dataset.id, delta: Number(t.dataset.delta) }).catch((err) => toast(err.message));
    } else if (t.dataset.goto) {
      category = "Все";
      $("#search").value = "";
      renderCategories();
      renderGrid();
      const card = document.getElementById("card-" + t.dataset.goto);
      if (card) {
        card.scrollIntoView({ behavior: "smooth", block: "center" });
        card.classList.remove("flash");
        void card.offsetWidth;
        card.classList.add("flash");
      }
    } else if (t.parentElement?.id === "chat-suggest") {
      send(t.textContent);
    }
  });

  $("#search").addEventListener("input", renderGrid);
  $("#cart-btn").addEventListener("click", () => openCart(true));
  $("#cart-close").addEventListener("click", () => openCart(false));
  $("#overlay").addEventListener("click", () => openCart(false));
  $("#chat-fab").addEventListener("click", () => openChat(true));
  $("#hero-chat").addEventListener("click", () => openChat(true));
  $("#chat-close").addEventListener("click", () => openChat(false));
  $("#chat-form").addEventListener("submit", (e) => {
    e.preventDefault();
    send($("#chat-input").value);
  });
  $("#checkout").addEventListener("click", async () => {
    try {
      const data = await api("/api/checkout", {});
      openCart(false);
      toast(`Заказ ${data.orderId} на ${rub(data.total)} оформлен! (демо)`);
    } catch (err) {
      toast(err.message);
    }
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") openCart(false);
  });

  // ---------- Старт ----------
  (async () => {
    const data = await api("/api/products");
    products = data.products;
    $("#store-name").textContent = data.store;
    document.title = `${data.store} — магазин электроники`;
    renderCategories();
    renderGrid();
    await api("/api/cart");
  })().catch(() => toast("Не удалось загрузить каталог"));
})();
