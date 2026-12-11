// Tenno Tracker — self-hosted front end.
// Data: warframe.market (prices) and api.warframestat.us (world state).

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const asset = (thumb) => (thumb ? `https://warframe.market/static/assets/${thumb}` : "");
const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const plat = (n) => (n == null ? "—" : `${Number(n).toLocaleString("en-US")}p`);

async function api(path) {
  const res = await fetch(path);
  if (!res.ok) {
    let msg = `Request failed (${res.status})`;
    try {
      const body = await res.json();
      if (body?.error) msg = body.error;
    } catch {}
    throw new Error(msg);
  }
  return res.json();
}

function toast(text, kind = "") {
  const node = document.createElement("div");
  node.className = `toast ${kind}`;
  node.textContent = text;
  $("#toasts").appendChild(node);
  setTimeout(() => node.remove(), 4200);
}

/* ------------------------------ tabs ------------------------------ */

// One place to switch tabs, so the saved tab can open before the first paint.
function showTab(tab) {
  const btn = document.querySelector(`.tabs button[data-tab="${tab}"]`);
  if (!btn) return;
  $$(".tabs button").forEach((b) => b.classList.toggle("active", b === btn));
  $$(".view").forEach((v) => v.classList.toggle("active", v.id === `view-${tab}`));
  localStorage.setItem("tenno.tab", tab);
  if (tab === "plan") {
    renderPlan();
    maybeRefreshPlan();
  }
  if (tab === "mastery") openMastery();
  if (tab === "farming") openFarming();
  if (tab === "world" && !ws) loadWorld().catch((e) => toast(e.message, "err"));
}

$$(".tabs button").forEach((btn) =>
  btn.addEventListener("click", () => showTab(btn.dataset.tab))
);

/* ------------------------------ market ------------------------------ */

const CHIPS = [
  { id: null, label: "All items" },
  { id: "set", label: "Prime sets" },
  { id: "prime", label: "Prime items" },
  { id: "mod", label: "Mods" },
  { id: "relic", label: "Relics" },
  { id: "arcane_enhancement", label: "Arcanes" },
  { id: "riven_mod", label: "Rivens" },
];

const market = { tag: null, query: "", results: [], prices: new Map(), selected: null };
const priceRetried = new Set();
let known = new Map(); // slug -> {name, thumb}

function renderChips() {
  $("#chips").innerHTML = CHIPS.map(
    (c) => `<button class="chip ${market.tag === c.id ? "active" : ""}" data-tag="${c.id ?? ""}">${c.label}</button>`
  ).join("");
  $$("#chips .chip").forEach((chip) =>
    chip.addEventListener("click", () => {
      market.tag = chip.dataset.tag || null;
      renderChips();
      search();
    })
  );
}

// Jump to the market for one item name. Clear the tag chip, or a weapon such as
// Dark Dagger stays hidden behind "Mods" and shows "No items found".
async function showMarketFor(name, info = {}) {
  $('.tabs button[data-tab="market"]').click();
  market.tag = null;
  market.query = name;
  $("#search").value = name;
  renderChips();
  const results = await search();
  window.scrollTo({ top: 0, behavior: "smooth" });
  // Mastery says "Nova Prime", the market says "Nova Prime Set". Match both.
  const norm = (s) => s.toLowerCase().replace(/\s+(blueprint|set)$/, "");
  const key = norm(name);
  const hit = results.find((r) => norm(r.name) === key);
  if (hit) return openDetail(hit.slug);
  toast(`${name} is not on warframe.market`, "err");
  return showNoMarketCard(name, info);
}

// Some items are not sold on warframe.market. Show a card anyway, with the
// wiki link and where to farm it, so the panel is never empty.
async function showNoMarketCard(name, info = {}) {
  market.selected = null;
  current = null;
  currentData = null;
  $$("#results .row").forEach((r) => r.classList.remove("selected"));
  const wiki = `https://wiki.warframe.com/w/${encodeURIComponent(name.replace(/ /g, "_"))}`;
  const sub = [info.c, info.mr ? `MR ${info.mr}` : ""].filter(Boolean).join(" · ");
  $("#detail").innerHTML = `
    <div class="d-head">
      ${info.img ? `<img src="https://cdn.warframestat.us/img/${esc(info.img)}" alt="" onerror="this.style.visibility='hidden'" />` : `<span class="m-ico"></span>`}
      <div>
        <h2>${esc(name)}</h2>
        ${sub ? `<div class="tags muted">${esc(sub)}</div>` : ""}
        <p class="d-desc">No live prices: this item is not sold on warframe.market.</p>
      </div>
    </div>
    <div class="d-stats"><a class="pill" href="${wiki}" target="_blank" rel="noreferrer">wiki</a></div>
    <div class="d-where" id="d-where"></div>`;
  if (!ws) {
    try {
      ws = await api("/api/worldstate");
    } catch {}
  }
  const box = $("#d-where");
  if (!box) return;
  box.innerHTML = await whereBlock(name);
}

let searchTimer;
$("#search").addEventListener("input", (e) => {
  market.query = e.target.value.trim();
  clearTimeout(searchTimer);
  searchTimer = setTimeout(search, 260);
});

async function search() {
  const params = new URLSearchParams({ limit: "36" });
  if (market.query) params.set("q", market.query);
  if (market.tag) params.set("tag", market.tag);
  try {
    const data = await api(`/api/items?${params}`);
    market.results = data.items;
    market.results.forEach((it) => known.set(it.slug, { name: it.name, thumb: it.thumb }));
    renderResults();
    // Prices for the rows on screen first. Scrolling loads the rest.
    observeVisiblePrices();
    return market.results;
  } catch (e) {
    toast(e.message, "err");
    return [];
  }
}

function renderResults() {
  const list = $("#results");
  if (!market.results.length) {
    list.innerHTML = `<div class="loading">No items found.</div>`;
    $("#results-hint").textContent = "";
    return;
  }
  const label = market.query ? `Matches for “${market.query}”` : `Browsing ${CHIPS.find((c) => c.id === market.tag)?.label ?? "all items"}`;
  $("#results-hint").textContent = `${label} — ${market.results.length} shown`;
  list.innerHTML = market.results
    .map(
      (it) => `
      <div class="row ${market.selected === it.slug ? "selected" : ""}" data-slug="${it.slug}">
        <img class="ico" src="${asset(it.thumb)}" alt="" loading="lazy" decoding="async" />
        <div class="meta">
          <div class="nm">${esc(it.name)}</div>
          <div class="tags">${esc(it.tags.filter((t) => t !== "component").slice(0, 3).join(" · "))}</div>
        </div>
        <div class="price" data-price="${it.slug}">${priceHtmlFor(it.slug)}</div>
        ${
          inPlan({ slug: it.slug, name: it.name })
            ? `<span class="added" title="In your plan">✓</span>`
            : `<button class="mini" data-add="${it.slug}" title="Add to farm plan">+</button>`
        }
      </div>`
    )
    .join("");
}

$("#results").addEventListener("click", (e) => {
  const addBtn = e.target.closest("[data-add]");
  if (addBtn) {
    e.stopPropagation();
    const slug = addBtn.dataset.add;
    const item = market.results.find((i) => i.slug === slug);
    if (item && addToPlan(item, 1)) {
      addBtn.outerHTML = `<span class="added" title="In your plan">✓</span>`;
    }
    return;
  }
  const row = e.target.closest(".row");
  if (row) openDetail(row.dataset.slug);
});

function priceHtmlFor(slug) {
  const p = market.prices.get(slug);
  return p ? priceCell(p) : `<span class="spin">…</span>`;
}

function priceCell(p) {
  if (!p || p.error) return `<span class="spin">retry</span>`;
  if (p.sell == null) return `<div class="spin">no orders</div>`;
  const rank = p.maxRank != null ? ` R${p.maxRank}` : "";
  return `<div class="sell">${p.sell}p<span class="rank">${rank}</span></div>`;
}

// Prices live for one minute. A cached price is drawn at once, then refreshed.
// Ask for a price only when its row is near the screen.
const priceAsked = new Set();

function requestPrices(cells) {
  const slugs = cells
    .map((c) => c.dataset.price)
    .filter((s) => s && !priceAsked.has(s));
  slugs.forEach((s) => priceAsked.add(s));
  if (slugs.length) fillPrices([...new Set(slugs)]);
}

const priceObserver =
  typeof IntersectionObserver === "function"
    ? new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            priceObserver.unobserve(entry.target);
            requestPrices([entry.target]);
          }
        },
        { rootMargin: "250px" }
      )
    : null;

function observeVisiblePrices() {
  const cells = $$("#results .price").filter((c) => c.textContent.trim() === "…");
  if (!cells.length) return;
  // The top rows start at once, so the list never sits empty.
  requestPrices(cells.slice(0, 8));
  if (!priceObserver) {
    requestPrices(cells.slice(8));
    return;
  }
  for (const cell of cells.slice(8)) priceObserver.observe(cell);
}

// Scrolling is the fallback: rows near the screen ask for their price too.
window.addEventListener(
  "scroll",
  () => {
    const cells = $$("#results .price").filter(
      (c) => c.textContent.trim() === "…" && !priceAsked.has(c.dataset.price)
    );
    if (!cells.length) return;
    const near = cells.filter((c) => c.getBoundingClientRect().top < window.innerHeight + 300);
    if (!near.length) return;
    near.forEach((c) => priceObserver?.unobserve(c));
    requestPrices(near);
  },
  { passive: true }
);

async function fillPrices(slugs) {
  const stale = slugs.filter((s) => {
    const p = market.prices.get(s);
    return !p || Date.now() - (p.t || 0) > 60_000;
  });
  // Every chunk at once, not one after the other: prices land together.
  const chunks = [];
  for (let i = 0; i < stale.length; i += 8) chunks.push(stale.slice(i, i + 8));
  await Promise.all(
    chunks.map(async (chunk) => {
    try {
      const data = await api(`/api/prices?slugs=${chunk.join(",")}`);
      for (const p of data.prices) {
        const cell = document.querySelector(`[data-price="${p.slug}"]`);
        if (p.error) {
          if (cell) cell.innerHTML = `<span class="spin">retry</span>`;
          // warframe.market drops a request now and then. Ask once more.
          if (!priceRetried.has(p.slug)) {
            priceRetried.add(p.slug);
            setTimeout(() => {
              market.prices.delete(p.slug);
              fillPrices([p.slug]);
            }, 2500);
          }
          continue;
        }
        p.t = Date.now();
        market.prices.set(p.slug, p);
        if (cell) cell.innerHTML = priceCell(p);
      }
    } catch {
      for (const s of chunk) {
        const cell = document.querySelector(`[data-price="${s}"]`);
        if (cell) cell.innerHTML = `<span class="spin">—</span>`;
      }
    }
    })
  );
}

/* ------------------------------ item detail ------------------------------ */

let current = null;
let currentData = null;
let chartMode = "48h";
let detailRank = null; // null = all ranks, number = exact rank

async function openDetail(slug) {
  // A price refresh re-opens the same card, so keep the rank the user picked.
  const sameCard = current === slug && currentData != null;
  market.selected = slug;
  $$("#results .row").forEach((r) => r.classList.toggle("selected", r.dataset.slug === slug));
  current = slug;
  currentData = null;
  $("#detail").innerHTML = `<div class="loading">Loading market data…</div>`;
  try {
    const [item, orders, stats] = await Promise.all([
      api(`/api/item/${slug}`).catch(() => null),
      api(`/api/orders/${slug}`).catch(() => null),
      api(`/api/stats/${slug}`).catch(() => null),
    ]);
    if (current !== slug) return;
    const base = known.get(slug) ?? { name: slug, thumb: null };
    currentData = { slug, item, orders, stats, name: item?.i18n?.en?.name ?? base.name, thumb: item?.i18n?.en?.thumb ?? base.thumb };
    if (!sameCard) detailRank = typeof item?.maxRank === "number" ? item.maxRank : null;
    known.set(slug, { name: currentData.name, thumb: currentData.thumb });
    renderDetail();
  } catch (e) {
    $("#detail").innerHTML = `<div class="callout">${esc(e.message)}</div>`;
  }
}

function renderDetail() {
  const d = currentData;
  if (!d) return;
  const name = d.name;
  const en = d.item?.i18n?.en ?? {};
  const maxRank = typeof d.item?.maxRank === "number" ? d.item.maxRank : null;
  const byRank = (o) => detailRank == null || o.rank === detailRank;
  const sells = (d.orders?.sell ?? []).filter(byRank);
  const best = sells[0];
  const chips = [];
  if (d.item?.ducats) chips.push(`<span class="pill gold">${d.item.ducats} ducats</span>`);
  if (d.item?.reqMasteryRank) chips.push(`<span class="pill">MR ${d.item.reqMasteryRank}</span>`);
  if (d.item?.tradingTax) chips.push(`<span class="pill">tax ${d.item.tradingTax.toLocaleString("en-US")} cr</span>`);
  if (d.item?.tradable === false) chips.push(`<span class="pill">not tradable</span>`);
  if (best) chips.push(`<span class="pill gold">cheapest ${plat(best.platinum)}</span>`);
  if (en.wikiLink) chips.push(`<a class="pill" href="${esc(en.wikiLink)}" target="_blank" rel="noreferrer">wiki</a>`);

  $("#detail").innerHTML = `
    <div class="d-head">
      <img src="${asset(d.thumb)}" alt="" />
      <div>
        <h2>${esc(name)}</h2>
        <div class="tags muted">${esc((d.item?.tags ?? []).join(" · "))}</div>
        ${en.description ? `<p class="d-desc">${esc(en.description)}</p>` : ""}
      </div>
    </div>
    <div class="d-stats">${chips.join("")}</div>
    <div class="d-actions">
      <button class="btn" id="d-refresh">Refresh prices</button>
      ${
        inPlan({ slug: d.slug, name })
          ? `<button class="btn" id="d-add" disabled>In your plan ✓</button>`
          : `<button class="btn" id="d-add">Add to farm plan</button>`
      }
      ${maxRank != null
        ? `<label class="pill">rank <select id="d-rank">
             <option value="all" ${detailRank == null ? "selected" : ""}>all</option>
             ${Array.from({ length: maxRank + 1 }, (_, r) => `<option value="${r}" ${detailRank === r ? "selected" : ""}>${r}</option>`).join("")}
           </select></label>`
        : ""}
      <button class="btn ghost" id="d-market">Open on warframe.market</button>
    </div>
    <div class="chart-tabs">
      <button data-mode="48h" class="${chartMode === "48h" ? "active" : ""}">48 hours</button>
      <button data-mode="90d" class="${chartMode === "90d" ? "active" : ""}">90 days</button>
    </div>
    <div class="chart">${drawChart(statsPoints(d.stats, chartMode))}</div>
    ${maxRank != null ? '<p class="hint">History includes every rank.</p>' : ""}
    <div class="orders">
      <div>
        <h3>SELLERS${detailRank != null ? ` · RANK ${detailRank}` : ""}</h3>
        ${orderList(sells, name)}
      </div>
    </div>
    <div id="d-where" class="d-where"></div>
  `;
  fillWhere(d);

  $("#d-add").addEventListener("click", (e) => {
    if (!addToPlan({ slug: d.slug, name, thumb: d.thumb }, 1)) return;
    e.currentTarget.textContent = "In your plan ✓";
    e.currentTarget.disabled = true;
  });
  $("#d-refresh").addEventListener("click", () => {
    market.prices.delete(d.slug);
    fillPrices([d.slug]);
    openDetail(d.slug);
  });
  $("#d-market").addEventListener("click", () =>
    window.open(`https://warframe.market/items/${d.slug}`, "_blank", "noreferrer")
  );
  $$(".chart-tabs button").forEach((b) =>
    b.addEventListener("click", () => {
      chartMode = b.dataset.mode;
      renderDetail();
    })
  );
  const rankSelect = $("#d-rank");
  if (rankSelect)
    rankSelect.addEventListener("change", () => {
      detailRank = rankSelect.value === "all" ? null : Number(rankSelect.value);
      renderDetail();
    });
  $$("#detail .order").forEach((el) =>
    el.addEventListener("click", () => {
      const msg = `/w ${el.dataset.who} Hi! I want to buy: ${el.dataset.item} for ${el.dataset.plat}p (warframe.market)`;
      copyText(msg, `Copied message to ${el.dataset.who}`);
    })
  );
}

// Only offers from players who are in the game or online now.
async function copyText(text, okMsg) {
  try {
    await navigator.clipboard.writeText(text);
    toast(okMsg, "ok");
  } catch {
    toast(text);
  }
}

// Green dot = in game now. Orange dot = online, not in game yet.
function orderList(orders, name) {
  const live = (orders ?? []).filter((o) => o.user.status === "ingame" || o.user.status === "online");
  if (!live.length) return `<div class="callout">No sellers online right now.</div>`;
  const ingame = live.filter((o) => o.user.status === "ingame");
  const shown = ingame.length ? ingame : live;
  const note = `<p class="hint">Click an offer to copy the message.</p>`;
  return `${note}${shown
    .slice(0, 6)
    .map(
      (o) => `
      <div class="order" data-who="${esc(o.user.name)}" data-plat="${o.platinum}" data-item="${esc(name)}" title="Copy message to ${esc(
        o.user.name
      )}">
        <span class="plat">${o.platinum}p</span>
        <span class="who">${esc(o.user.name)}</span>
        <span class="qty">×${o.quantity}${o.rank != null ? ` · R${o.rank}` : ""}</span>
      </div>`
    )
    .join("")}`;
}

/* ------------------------------ chart ------------------------------ */

function flattenStats(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value;
  return Object.values(value).flatMap((v) => (Array.isArray(v) ? v : []));
}

function statsPoints(stats, mode) {
  if (!stats) return [];
  if (mode === "48h") {
    const seen = new Set();
    return flattenStats(stats.statistics_live)
      .filter((x) => x?.datetime && x.wa_price != null)
      .sort((a, b) => Date.parse(a.datetime) - Date.parse(b.datetime))
      .filter((x) => (seen.has(x.datetime) ? false : seen.add(x.datetime)))
      .slice(-48)
      .map((x) => ({ t: Date.parse(x.datetime), v: x.wa_price ?? x.avg_price, vol: x.volume ?? 0 }));
  }
  const days = new Map();
  for (const x of flattenStats(stats.statistics_closed)) {
    if (!x?.datetime || x.wa_price == null) continue;
    const day = x.datetime.slice(0, 10);
    const cur = days.get(day) ?? { w: 0, v: 0, vol: 0 };
    const vol = x.volume ?? 0;
    cur.w += (x.wa_price ?? x.avg_price) * (vol || 1);
    cur.v += vol || 1;
    cur.vol += vol;
    days.set(day, cur);
  }
  return [...days.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .slice(-90)
    .map(([day, d]) => ({ t: Date.parse(day), v: Math.round((d.w / d.v) * 10) / 10, vol: d.vol }));
}

function drawChart(points) {
  if (points.length < 2) return `<div class="callout">Not enough market history for this item.</div>`;
  const W = 620, H = 200, L = 36, R = 10, T = 12, B = 30, VH = 26;
  const ts = points.map((p) => p.t);
  const vs = points.map((p) => p.v);
  const minX = Math.min(...ts), maxX = Math.max(...ts);
  let minY = Math.min(...vs), maxY = Math.max(...vs);
  if (minY === maxY) { minY -= 1; maxY += 1; }
  const padY = (maxY - minY) * 0.12;
  minY = Math.max(0, minY - padY);
  maxY += padY;
  const x = (t) => L + ((t - minX) / (maxX - minX || 1)) * (W - L - R);
  const y = (v) => T + (1 - (v - minY) / (maxY - minY || 1)) * (H - T - B - VH);
  const maxVol = Math.max(1, ...points.map((p) => p.vol || 0));
  const line = points.map((p, i) => `${i ? "L" : "M"}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join(" ");
  const area = `${line} L${x(points[points.length - 1].t).toFixed(1)},${H - B} L${x(points[0].t).toFixed(1)},${H - B} Z`;
  const bars = points
    .map((p) => {
      const w = Math.max(1.5, (W - L - R) / points.length - 1.5);
      const h = ((p.vol || 0) / maxVol) * VH;
      return `<rect class="vol" x="${(x(p.t) - w / 2).toFixed(1)}" y="${(H - B - h).toFixed(1)}" width="${w.toFixed(1)}" height="${h.toFixed(1)}" rx="1" />`;
    })
    .join("");
  const gridLines = [0, 0.25, 0.5, 0.75, 1]
    .map((f) => {
      const v = maxY - (maxY - minY) * f;
      const yy = y(v);
      return `<line class="grid" x1="${L}" x2="${W - R}" y1="${yy.toFixed(1)}" y2="${yy.toFixed(1)}" />
              <text x="4" y="${(yy + 3).toFixed(1)}">${Math.round(v)}p</text>`;
    })
    .join("");
  const fmt = (t) =>
    new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  return `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="price history">
    ${gridLines}${bars}
    <path class="area" d="${area}" /><path class="line" d="${line}" />
    <text x="${L}" y="${H - 8}">${fmt(minX)}</text>
    <text x="${W - R}" y="${H - 8}" text-anchor="end">${fmt(maxX)}</text>
  </svg>`;
}

/* ------------------------------ farm plan ------------------------------ */

const PLAN_KEY = "tenno.plan.v1";
let plan = loadPlan();

function loadPlan() {
  try {
    const raw = JSON.parse(localStorage.getItem(PLAN_KEY) || "[]");
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

function savePlan() {
  localStorage.setItem(PLAN_KEY, JSON.stringify(plan));
  updatePlanBadge();
}

function updatePlanBadge() {
  const count = plan.reduce((n, i) => n + (Number(i.qty) || 1), 0);
  $("#plan-count").textContent = count;
}

// Farm-only items have no warframe.market slug, so the name is the key.
const planKey = (slug, name) => slug ?? `name:${name}`;

function inPlan(item) {
  const id = planKey(item.slug, item.name);
  return plan.some((p) => planKey(p.slug, p.name) === id);
}

function addToPlan(item, qty = 1) {
  if (inPlan(item)) {
    toast(`${item.name} is already in your plan`, "ok");
    return false;
  }
  plan.push({ slug: item.slug ?? null, name: item.name, thumb: item.thumb ?? null, qty, price: null });
  savePlan();
  toast(`${item.name} added to farm plan`, "ok");
  if ($("#view-plan").classList.contains("active")) renderPlan();
  // Keep the market rows in step with the plan, even when the add came from the card.
  const rowBtn = document.querySelector(`#results .row[data-slug="${item.slug}"] [data-add]`);
  if (rowBtn) rowBtn.outerHTML = `<span class="added" title="In your plan">✓</span>`;
  if (item.slug) refreshPlanPrices([item.slug]);
  return true;
}

const expandedPlan = new Set();

let planSig = "";

function renderPlan(force = false) {
  const body = $("#plan-body");
  const costEl = $("#plan-cost");
  // Nothing in the plan changed: keep the rows already on the page.
  const sig = plan.map((p) => `${planKey(p.slug, p.name)}|${p.price}|${p.qty}`).join("~");
  if (!force && sig === planSig && body.children.length) {
    updatePlanBadge();
    return;
  }
  planSig = sig;
  if (!plan.length) {
    body.innerHTML = `<div class="plan-empty">Your plan is empty. Add items from Market or Farming.</div>`;
    $("#plan-items").textContent = "0";
    costEl.textContent = "—";
    costEl.classList.add("muted");
    return;
  }
  body.innerHTML = `
    <div class="plan-row head"><span>Item</span><span>Price</span><span></span></div>
    ${plan
      .map((p, i) => {
        const id = planKey(p.slug, p.name);
        const price = p.price;
        return `<div class="plan-item">
          <div class="plan-row" data-plan-row="${esc(id)}">
            <div class="item">
              ${p.thumb ? `<img src="${asset(p.thumb)}" alt="" loading="lazy" decoding="async" />` : `<span class="m-ico"></span>`}
              <div style="min-width:0">
                <div class="nm" data-open="${i}" title="Open the market card">${esc(p.name)}</div>
                <div class="sub" data-acq="${i}"></div>
              </div>
            </div>
            ${
              price == null
                ? `<span class="num muted">—</span>`
                : `<button class="num price-btn" data-copy-price="${i}" title="Copy a buy message">${price}p</button>`
            }
            <button class="mini" data-remove="${i}" title="Remove">×</button>
          </div>
          ${
            expandedPlan.has(id)
              ? `<div class="plan-expand" data-expand="${esc(id)}"><div class="callout">Loading drops…</div></div>`
              : ""
          }
        </div>`;
      })
      .join("")}`;

  const priced = plan.filter((p) => p.price != null);
  const cost = priced.reduce((sum, p) => sum + p.price, 0);
  // No priced item, or a total of zero: show the same dash as the rows.
  costEl.textContent = cost > 0 ? `${cost.toLocaleString("en-US")}p` : "—";
  costEl.classList.toggle("muted", cost <= 0);
  $("#plan-items").textContent = String(plan.length);
  updatePlanBadge();
  fillPlanAcq();
  fillPlanExpand();

  // Click a row to open its drops in place. The name opens the market card.
  // Only this row changes: the rest of the list stays as it is.
  body.querySelectorAll("[data-plan-row]").forEach((row) =>
    row.addEventListener("click", async (e) => {
      if (e.target.closest("[data-open]") || e.target.closest("button")) return;
      const id = row.dataset.planRow;
      const box = row.closest(".plan-item");
      const open = box.querySelector("[data-expand]");
      if (open) {
        expandedPlan.delete(id);
        open.remove();
        return;
      }
      expandedPlan.add(id);
      const panel = document.createElement("div");
      panel.className = "plan-expand";
      panel.dataset.expand = id;
      panel.innerHTML = `<div class="callout">Loading drops…</div>`;
      box.appendChild(panel);
      const item = plan.find((p) => planKey(p.slug, p.name) === id);
      if (!item) return;
      const html = await planDrops(item, id);
      if (panel.isConnected) panel.innerHTML = html;
    })
  );

  body.querySelectorAll("[data-remove]").forEach((btn) =>
    btn.addEventListener("click", () => {
      plan.splice(Number(btn.dataset.remove), 1);
      savePlan();
      renderPlan();
    })
  );
  // Click a price to copy a buy message for the cheapest seller online.
  body.querySelectorAll("[data-copy-price]").forEach((btn) =>
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      const p = plan[Number(btn.dataset.copyPrice)];
      if (!p?.slug) return;
      btn.disabled = true;
      try {
        const data = await api(`/api/orders/${p.slug}`);
        const sells = data.sell ?? [];
        const best = sells.find((o) => o.user.status === "ingame") ?? sells[0];
        if (!best) return toast("No seller online right now", "err");
        copyText(
          `/w ${best.user.name} Hi! I want to buy: ${p.name} for ${best.platinum}p (warframe.market)`,
          `Copied message to ${best.user.name}`
        );
      } catch {
        toast("No seller online right now", "err");
      } finally {
        btn.disabled = false;
      }
    })
  );
  body.querySelectorAll("[data-open]").forEach((el) =>
    el.addEventListener("click", () => {
      const p = plan[Number(el.dataset.open)];
      if (!p) return;
      if (p.slug) {
        $('.tabs button[data-tab="market"]').click();
        openDetail(p.slug);
        window.scrollTo({ top: 0, behavior: "smooth" });
      } else showMarketFor(p.name);
    })
  );
}

// Under each plan item: what the wiki says about getting it.
// The line is kept per item, so switching tabs does not fetch it again.
const acqCache = new Map();
async function planAcqLine(p) {
  const key = p.name.toLowerCase();
  if (acqCache.has(key)) return acqCache.get(key);
  let line = "";
  try {
    const data = await api(`/api/acquisition/${encodeURIComponent(p.name)}`);
    line = String(data?.text ?? "").split("\n")[0];
  } catch {}
  if (!line) line = await planFallbackLine(p.name);
  acqCache.set(key, line);
  return line;
}

async function fillPlanAcq() {
  const cells = $$("#plan-body [data-acq]");
  if (!cells.length) return;
  await Promise.all(
    cells.map(async (el) => {
      const p = plan[Number(el.dataset.acq)];
      if (!p) return;
      const line = await planAcqLine(p);
      if (el.isConnected) el.textContent = line;
    })
  );
}

// No wiki line: give the relic count or the number of farm spots instead.
async function planFallbackLine(name) {
  if (!(await ensureFarmData())) return "";
  const relics = relicsFor(name.replace(/ Set$/i, ""));
  if (relics.length) return `${relics.length} rel${relics.length > 1 ? "ics" : "ic"} drop it`;
  const drops = partComps(farmEntryFor(name), name).flatMap((c) => c.drops).filter(goodDrop);
  const spots = new Set(drops.map((d) => d.l));
  return spots.size ? `${spots.size} farm spots` : "";
}

// Drops for one plan row. Kept, so opening the same row again is instant.
const planDropCache = new Map();
async function planDrops(item, id) {
  if (planDropCache.has(id)) return planDropCache.get(id);
  // The row already shows the wiki line, so the panel lists only the drops.
  const html = await whereBlock(item.name, true);
  planDropCache.set(id, html);
  return html;
}

// Expanded plan rows: missions and relics in place.
async function fillPlanExpand() {
  const slots = $$("#plan-body [data-expand]");
  if (!slots.length) return;
  for (const slot of slots) {
    const item = plan.find((p) => planKey(p.slug, p.name) === slot.dataset.expand);
    if (!item) continue;
    slot.innerHTML = await planDrops(item, slot.dataset.expand);
  }
}

// Prices on the plan are a snapshot. Refresh them when they are older than 10 minutes.
function maybeRefreshPlan() {
  if (!plan.length) return;
  const last = Number(localStorage.getItem("tenno.planUpdatedAt") || 0);
  if (Date.now() - last > 10 * 60_000) refreshPlanPrices();
}

async function refreshPlanPrices(onlySlugs) {
  const slugs = (onlySlugs ?? plan.map((p) => p.slug)).filter(Boolean);
  if (!slugs.length) return;
  const btn = $("#plan-refresh");
  if (btn) btn.disabled = true;
  for (let i = 0; i < slugs.length; i += 8) {
    const chunk = slugs.slice(i, i + 8);
    try {
      const data = await api(`/api/prices?slugs=${chunk.join(",")}`);
      for (const row of data.prices) if (!row.error) market.prices.set(row.slug, row);
    } catch (e) {
      toast(e.message, "err");
    }
  }
  if (btn) btn.disabled = false;
  // Keep the last good price when the market fails or has no seller.
  for (const p of plan) {
    const live = market.prices.get(p.slug);
    if (live && live.sell != null) p.price = live.sell;
  }
  savePlan();
  localStorage.setItem("tenno.planUpdatedAt", String(Date.now()));
  if ($("#view-plan").classList.contains("active")) renderPlan();
  const hits = plan.filter((p) => p.target && p.price != null && p.price <= p.target && !p.owned);
  if (onlySlugs == null && hits.length) toast(`${hits.length} item(s) at or below your target price`, "ok");
}

$("#plan-refresh").addEventListener("click", () => refreshPlanPrices());
$("#plan-clear").addEventListener("click", () => {
  if (!plan.length) return;
  if (!confirm("Clear the whole farm plan?")) return;
  plan = [];
  savePlan();
  renderPlan();
});

/* ------------------------------ mastery ------------------------------ */

const ACCOUNT_KEY = "tenno.account";
const PROFILES_KEY = "tenno.profiles";
const mastery = { profile: null, items: null, xp: new Map(), category: null, q: "", onlyMissing: true, sort: "progress", page: 1 };
const MASTERY_PAGE = 25;

// Accept a plain ID, a profile link, or any text that holds one. Find the 24 hex ID inside.
function idFromText(text) {
  const match = String(text ?? "").match(/[0-9a-f]{24}/i);
  return match ? match[0].toLowerCase() : null;
}

function loadProfiles() {
  try {
    const list = JSON.parse(localStorage.getItem(PROFILES_KEY) || "[]");
    return Array.isArray(list) ? list.filter((p) => p && /^[0-9a-f]{24}$/i.test(p.id)) : [];
  } catch {
    return [];
  }
}
let profiles = loadProfiles();

function renderProfileSelect() {
  const sel = $("#m-profiles");
  if (!sel) return;
  const current = mastery.profile?.id ?? localStorage.getItem(ACCOUNT_KEY) ?? "";
  sel.innerHTML =
    `<option value="">Saved operators</option>` +
    profiles
      .map((p) => `<option value="${p.id}" ${p.id === current ? "selected" : ""}>${esc(p.name || p.id.slice(0, 6))}</option>`)
      .join("");
}

// XP for a rank: 1000 * r * (r + 1) / 2 (rank 30 = 465,000; rank 40 = 820,000)
const xpForRank = (r) => (1000 * r * (r + 1)) / 2;
const rankForXp = (xp) => Math.max(0, Math.floor((Math.sqrt(1 + (8 * xp) / 1000) - 1) / 2));

function masteryStatus(item) {
  const xp = mastery.xp.get(item.u) ?? 0;
  const need = xpForRank(item.cap);
  if (xp >= need) return { done: true, pct: 100, rank: item.cap, xp };
  return {
    done: false,
    pct: Math.min(99, Math.round((xp / need) * 100)),
    rank: Math.min(rankForXp(xp), item.cap),
    xp,
  };
}

function openMastery() {
  const saved = localStorage.getItem(ACCOUNT_KEY) || "";
  const input = $("#m-id");
  if (saved && !input.value) input.value = saved;
  renderProfileSelect();
  if (!mastery.items) loadMasteryData();
  if (saved && !mastery.profile) loadProfile(saved);
  else renderMastery();
}

async function loadMasteryData() {
  try {
    const data = await api("/api/mastery-items");
    mastery.items = data.items;
    renderMasteryChips();
    renderMastery();
  } catch (e) {
    toast(e.message, "err");
  }
}

async function loadProfile(id, refresh = false) {
  $("#m-list").innerHTML = `<div class="loading">Loading profile…</div>`;
  try {
    const profile = await api(`/api/profile/${id}${refresh ? "?refresh=1" : ""}`);
    profile.loadedAt = Date.now();
    mastery.profile = profile;
    mastery.xp = new Map(profile.xp.map((x) => [x.u, x.xp]));
    localStorage.setItem(ACCOUNT_KEY, id);
    if (!profiles.some((p) => p.id === id)) profiles.push({ id, name: profile.name });
    else profiles = profiles.map((p) => (p.id === id ? { id, name: profile.name } : p));
    localStorage.setItem(PROFILES_KEY, JSON.stringify(profiles));
    $("#m-id").value = id;
    renderProfileSelect();
    renderMasteryChips();
    renderMastery();
    if ($("#view-farming").classList.contains("active")) renderFarming();
    return profile;
  } catch (e) {
    $("#m-list").innerHTML = `<div class="callout">${esc(e.message)}</div>`;
    toast("Could not load that profile", "err");
  }
}

$("#m-profiles").addEventListener("change", (e) => {
  const id = e.target.value;
  if (id) loadProfile(id);
});

$("#m-refresh").addEventListener("click", () => {
  const id = mastery.profile?.id ?? localStorage.getItem(ACCOUNT_KEY) ?? "";
  if (!id) return toast("Load a profile first", "err");
  loadProfile(id, true).then((p) => p && toast(`Profile refreshed: ${p.name}`, "ok"));
});

$("#m-load").addEventListener("click", () => {
  const id = idFromText($("#m-id").value);
  if (!id) {
    toast("Paste your account ID: 24 letters and numbers", "err");
    return;
  }
  mastery.profile = null;
  loadProfile(id);
});

// The ID help panel. Open from the Mastery tab, close with the ×, the backdrop or Esc.
function syncScrollLock() {
  const locked = !$("#id-modal").hidden || !$("#lightbox").hidden;
  document.body.style.overflow = locked ? "hidden" : "";
}

function setIdModal(open) {
  const modal = $("#id-modal");
  if (!modal) return;
  modal.hidden = !open;
  if (!open) setLightbox(null);
  syncScrollLock();
}

// One picture, full screen, over everything.
function setLightbox(src) {
  const box = $("#lightbox");
  if (!src) {
    box.hidden = true;
    $("#lightbox-img").removeAttribute("src");
  } else {
    $("#lightbox-img").src = src;
    box.hidden = false;
  }
  syncScrollLock();
}

$("#id-help").addEventListener("click", (e) => {
  e.preventDefault();
  setIdModal(true);
});
$("#id-modal-close").addEventListener("click", () => setIdModal(false));
$("#id-modal").addEventListener("click", (e) => {
  const shot = e.target.closest(".modal-steps img");
  if (shot) return setLightbox(shot.src);
  if (e.target === $("#id-modal")) setIdModal(false);
});
$("#lightbox").addEventListener("click", () => setLightbox(null));
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (!$("#lightbox").hidden) return setLightbox(null);
  setIdModal(false);
});

// A game log holds other 24-character codes, so read only an ID behind a known key.
function idFromFile(text) {
  const found =
    String(text).match(/"(?:user_id|gid|accountId|playerId)"\s*:\s*"?([0-9a-f]{24})"?/i) ??
    String(text).match(/\bplayerId=([0-9a-f]{24})\b/i);
  return found ? found[1].toLowerCase() : null;
}

// Drop a file that holds the account ID, such as the page from warframe.com/api/user-data.
const masteryView = $("#view-mastery");
["dragenter", "dragover"].forEach((type) =>
  masteryView.addEventListener(type, (e) => {
    e.preventDefault();
    masteryView.classList.add("drop-on");
  })
);
masteryView.addEventListener("dragleave", (e) => {
  if (masteryView.contains(e.relatedTarget)) return;
  masteryView.classList.remove("drop-on");
});
masteryView.addEventListener("drop", async (e) => {
  e.preventDefault();
  masteryView.classList.remove("drop-on");
  const file = e.dataTransfer?.files?.[0];
  if (!file) return;
  let text = "";
  try {
    text = await file.slice(0, 2_000_000).text();
  } catch {
    return toast("Could not read that file", "err");
  }
  const id = idFromFile(text);
  if (!id) return toast("No account ID in that file", "err");
  $("#m-id").value = id;
  loadProfile(id);
});


$("#m-id").addEventListener("keydown", (e) => {
  if (e.key === "Enter") $("#m-load").click();
});
// Filtering 800 rows is cheap, but not on every key press.
let masteryTimer;
$("#m-search").addEventListener("input", (e) => {
  mastery.q = e.target.value.trim().toLowerCase();
  mastery.page = 1;
  clearTimeout(masteryTimer);
  masteryTimer = setTimeout(renderMastery, 120);
});

$("#m-sort").addEventListener("change", (e) => {
  mastery.sort = e.target.value;
  mastery.page = 1;
  renderMastery();
});

function compareMastery(a, b, mode) {
  if (mode === "mr-asc" || mode === "mr-desc") {
    const diff = mode === "mr-asc" ? a.mr - b.mr : b.mr - a.mr;
    return diff || a.n.localeCompare(b.n);
  }
  if (mode === "name") return a.n.localeCompare(b.n);
  if (mode === "category") return a.c.localeCompare(b.c) || a.n.localeCompare(b.n);
  // closest to mastery: items in progress first, then the lowest MR requirement
  const sa = masteryStatus(a);
  const sb = masteryStatus(b);
  if (sa.done !== sb.done) return sa.done ? 1 : -1;
  const pa = sa.xp > 0 ? sa.pct : -1;
  const pb = sb.xp > 0 ? sb.pct : -1;
  if (pa !== pb) return pb - pa;
  return a.mr - b.mr || a.n.localeCompare(b.n);
}

function renderMasteryChips() {
  if (!mastery.items) return;
  const counts = new Map();
  for (const it of mastery.items) counts.set(it.c, (counts.get(it.c) ?? 0) + 1);
  const cats = [...counts.entries()].sort((a, b) => b[1] - a[1]).filter(([c]) => c !== "Other");
  $("#m-chips").innerHTML = `
    <button class="chip ${mastery.category === null ? "active" : ""}" data-cat="">All</button>
    ${cats.map(([c, n]) => `<button class="chip ${mastery.category === c ? "active" : ""}" data-cat="${esc(c)}">${esc(c)} ${n}</button>`).join("")}
    <button class="chip ${mastery.onlyMissing ? "active" : ""}" data-missing="1">Missing only</button>`;
  $$("#m-chips .chip").forEach((chip) =>
    chip.addEventListener("click", () => {
      if (chip.dataset.missing) mastery.onlyMissing = !mastery.onlyMissing;
      else mastery.category = chip.dataset.cat || null;
      mastery.page = 1;
      renderMasteryChips();
      renderMastery();
    })
  );
}

function renderMastery() {
  const list = $("#m-list");
  if (!mastery.items) {
    list.innerHTML = `<div class="loading">Preparing item list…</div>`;
    return;
  }
  if (!mastery.profile) {
    $("#m-name").textContent = "—";
    $("#m-mr").textContent = "—";
    $("#m-mastered").textContent = "—";
    $("#m-missing").textContent = "—";
    list.innerHTML = `<div class="plan-empty">Enter your account ID and press Load profile.<br><span class="muted">Find it in the warframe.com cookie <code>gid</code>: press F12, open Application, Cookies.</span></div>`;
    return;
  }

  let mastered = 0;
  for (const it of mastery.items) if (masteryStatus(it).done) mastered++;
  const p = mastery.profile;
  $("#m-name").textContent = p.name;
  $("#m-mr").textContent = String(p.masteryRank);
  $("#m-mastered").textContent =
    `${mastered} / ${mastery.items.length} (${Math.round((mastered / mastery.items.length) * 100)}%)`;
  $("#m-missing").textContent = String(mastery.items.length - mastered);

  let rows = mastery.items;
  if (mastery.category) rows = rows.filter((i) => i.c === mastery.category);
  if (mastery.q) rows = rows.filter((i) => i.n.toLowerCase().includes(mastery.q));
  if (mastery.onlyMissing) rows = rows.filter((i) => !masteryStatus(i).done);

  rows = rows.slice().sort((a, b) => compareMastery(a, b, mastery.sort));

  if (!rows.length) {
    list.innerHTML = `<div class="plan-empty">Nothing matches this filter.</div>`;
    return;
  }

  // 25 rows a page, so a full list never builds hundreds of rows at once.
  const total = rows.length;
  const pages = Math.max(1, Math.ceil(total / MASTERY_PAGE));
  mastery.page = Math.min(Math.max(1, mastery.page), pages);
  const from = (mastery.page - 1) * MASTERY_PAGE;
  const shown = rows.slice(from, from + MASTERY_PAGE);

  list.innerHTML = shown
    .map((it) => {
      const st = masteryStatus(it);
      const cls = st.done ? "done" : st.xp > 0 ? "partial" : "none";
      const label = st.done ? "Mastered" : st.xp > 0 ? `rank ${st.rank} · ${st.pct}%` : "not started";
      return `<div class="m-row" data-name="${esc(it.n)}" data-cat="${esc(it.c)}" data-mr="${esc(
        it.mr ?? ""
      )}" data-img="${esc(it.img ?? "")}">
        ${it.img ? `<img src="https://cdn.warframestat.us/img/${esc(it.img)}" alt="" loading="lazy" decoding="async" onerror="this.style.visibility='hidden'" />` : `<span class="m-ico"></span>`}
        <div class="item">
          <div class="nm">${esc(it.n)}</div>
          <div class="sub">${esc(it.c)} · MR ${it.mr}${it.cap > 30 ? ` · rank 40` : ""}</div>
          <div class="bar"><i style="width:${st.pct}%"></i></div>
        </div>
        <span class="mstat ${cls}">${label}</span>
      </div>`;
    })
    .join("") + pagerHtml(mastery.page, pages, total);
}

// Page buttons: 1 … 4 5 6 … 33
function pagerHtml(page, pages, total) {
  if (pages < 2) return `<div class="pager"><span class="muted">${total} items · page 1 of 1</span></div>`;
  const nums = [];
  const want = new Set([1, pages]);
  for (let n = page - 2; n <= page + 2; n++) if (n >= 1 && n <= pages) want.add(n);
  let last = 0;
  for (const n of [...want].sort((a, b) => a - b)) {
    if (last && n - last > 1) nums.push(`<span class="muted">…</span>`);
    nums.push(`<button class="pager-btn ${n === page ? "active" : ""}" data-page="${n}">${n}</button>`);
    last = n;
  }
  return `<div class="pager">
    <button class="pager-btn" data-page="${Math.max(1, page - 1)}" ${page === 1 ? "disabled" : ""}>Prev</button>
    ${nums.join("")}
    <button class="pager-btn" data-page="${Math.min(pages, page + 1)}" ${page === pages ? "disabled" : ""}>Next</button>
    <span class="muted">${total} items · page ${page} of ${pages}</span>
  </div>`;
}

$("#m-list").addEventListener("click", (e) => {
  const pageBtn = e.target.closest("[data-page]");
  if (pageBtn && !pageBtn.disabled) {
    mastery.page = Number(pageBtn.dataset.page) || 1;
    renderMastery();
    $("#m-list").scrollIntoView({ block: "start", behavior: "smooth" });
    return;
  }
  const row = e.target.closest(".m-row");
  if (!row) return;
  showMarketFor(row.dataset.name, { c: row.dataset.cat, mr: row.dataset.mr, img: row.dataset.img });
});

/* ------------------------------ optimized farming ------------------------------ */

const farming = { map: new Map(), relics: new Map(), loaded: false, prices: new Map() };
const relicCache = new Map();

let farmLoad = null;
async function ensureFarmData() {
  if (farming.loaded) return true;
  // Two tabs can ask at the same time: share one request.
  if (farmLoad) return farmLoad;
  farmLoad = loadFarmData();
  const ok = await farmLoad;
  farmLoad = null;
  return ok;
}

async function loadFarmData() {
  try {
    const [data, relicData] = await Promise.all([api("/api/farm-data"), api("/api/relic-map")]);
    farming.map = new Map(data.items.map((i) => [i.u, i]));
    farming.relics = new Map(Object.entries(relicData.parts ?? {}));
    farming.loaded = true;
    relicCache.clear();
    return true;
  } catch {
    return false;
  }
}

function openFissures(tier) {
  const want = String(tier).toLowerCase();
  return (ws?.fissures ?? []).filter((f) => !f.expired && String(f.tier ?? "").toLowerCase() === want);
}

const titleCase = (s) => String(s).replace(/\b[a-z]/g, (m) => m.toUpperCase());

const PART_WORDS = new Set([
  "blueprint", "set", "chassis", "neuroptics", "systems", "helmet", "barrel", "receiver", "stock",
  "string", "limb", "upper", "lower", "blade", "handle", "hilt", "link", "gauntlet", "wiring",
  "carapace", "cerebrum", "disc",
]);

const goodDrop = (d) => d.ch >= 5 && !/cache|conclave/i.test(d.l);

// A component list also holds crafting resources such as Narmer Isoplast.
// Keep the parts that belong to the item itself.
function partComps(entry, name) {
  const base = String(name).toLowerCase().replace(/\s+set$/, "");
  return (entry?.comps ?? []).filter((c) => {
    const n = String(c.n ?? "").toLowerCase();
    return n.startsWith(base) || n === "blueprint";
  });
}

// Farm data is keyed by the full item name, so strip part words to find the base item.
function farmEntryFor(name) {
  const byName = new Map([...farming.map.values()].map((x) => [x.n.toLowerCase(), x]));
  const words = String(name).toLowerCase().replace(/_/g, " ").split(" ");
  while (words.length) {
    const hit = byName.get(words.join(" "));
    if (hit) return hit;
    if (!PART_WORDS.has(words[words.length - 1])) break;
    words.pop();
  }
  return null;
}

// Where to get an item: relics and missions, plus any fissure that is open now.
async function whereBlock(name, skipWiki = false) {
  const ok = await ensureFarmData();
  if (!ok) {
    return `<div class="where-block"><div class="wk">Acquisition</div><div class="callout">Farm data did not load. Try again later.</div></div>`;
  }

  const key = name.toLowerCase().replace(/_/g, " ");
  const base = key.endsWith(" set") ? key.slice(0, -4) : key;
  const entry = farmEntryFor(name);

  const relicRows = [];
  for (const [part, list] of farming.relics) {
    if (part !== base && !part.startsWith(`${base} `)) continue;
    for (const hit of list) relicRows.push({ part, relic: hit.r, ch: hit.ch, rar: hit.rar });
  }
  relicRows.sort((a, b) => b.ch - a.ch || a.relic.localeCompare(b.relic));

  const missionRows = [];
  for (const comp of partComps(entry, name)) {
    for (const drop of comp.drops) {
      if (!goodDrop(drop)) continue;
      const spot = parseSpot(drop.l);
      if (!spot) continue;
      missionRows.push({ part: comp.n, node: spot.node, planet: spot.planet, mode: spot.mode, rot: spot.rot, ch: drop.ch });
    }
  }
  missionRows.sort((a, b) => b.ch - a.ch);

  const relicHtml = relicRows
    .slice(0, 8)
    .map((r) => {
      const tier = r.relic.split(" ")[0];
      const open = openFissures(tier);
      const when = open.length
        ? `<span class="fiss-open">${open.slice(0, 2).map((f) => esc(f.node)).join(", ")}</span>`
        : `<span class="muted">no ${esc(tier)} fissure now</span>`;
      return `<div class="where-row">
        <div class="wl"><b>${esc(r.relic)}</b> <span class="muted">${esc(titleCase(r.part))} · ${esc(r.rar || "—")} ${r.ch}%</span></div>
        ${when}
      </div>`;
    })
    .join("");

  const missionHtml = missionRows
    .slice(0, 8)
    .map(
      (m) => `<div class="where-row">
        <div class="wl"><b>${esc(m.node)}</b> <span class="muted">${esc(m.planet)} · ${esc(m.mode)}${m.rot ? ` · Rotation ${esc(m.rot)}` : ""}</span></div>
        <span class="v">${esc(titleCase(m.part))} · ${m.ch}%</span>
      </div>`
    )
    .join("");

  // The wiki line explains how the item is bought or earned, which drop tables
  // do not show. Ask for it even when the item has drops.
  let wikiText = "";
  if (!skipWiki) {
    try {
      const a = await api(`/api/acquisition/${encodeURIComponent(name)}`);
      wikiText = a?.text ?? "";
    } catch {}
  }

  const hasDrops = Boolean(relicHtml || missionHtml);
  const wikiHtml = wikiText
    ? wikiText
        .split("\n")
        .map((p) => `<p class="hint">${esc(p)}</p>`)
        .join("")
    : "";

  // No wiki line and no drops: say so. Otherwise list only the drops.
  const headHtml = wikiHtml
    ? `<div class="wk">Acquisition</div>${wikiHtml}`
    : hasDrops
      ? ""
      : `<div class="wk">Acquisition</div><div class="callout">No drop data for this item. Some items come from quests, vendors or events.</div>`;

  return `<div class="where-block">
    ${headHtml}
    ${relicHtml ? `<div class="wk${wikiHtml ? " sub" : ""}">Relics</div>${relicHtml}` : ""}
    ${missionHtml ? `<div class="wk${wikiHtml ? " sub" : ""}">Missions</div>${missionHtml}` : ""}
  </div>`;
}

async function fillWhere(d) {
  const box = $("#d-where");
  if (!box) return;
  box.innerHTML = `<div class="where-block"><div class="wk">Acquisition</div><div class="callout">Looking up drop spots…</div></div>`;
  if (!ws) {
    try {
      ws = await api("/api/worldstate");
    } catch {}
  }
  const html = await whereBlock(d.name);
  if (currentData?.slug !== d.slug) return;
  box.innerHTML = html;
}

function relicsFor(name) {
  if (relicCache.has(name)) return relicCache.get(name);
  const prefix = `${String(name).toLowerCase()} `;
  const out = new Map();
  for (const [part, list] of farming.relics) {
    if (!part.startsWith(prefix)) continue;
    for (const hit of list) if (!out.has(hit.r)) out.set(hit.r, hit);
  }
  const found = [...out.values()];
  relicCache.set(name, found);
  return found;
}

function bestRelics(missing) {
  const map = new Map();
  for (const it of missing) {
    for (const hit of relicsFor(it.n)) {
      let rec = map.get(hit.r);
      if (!rec) {
        rec = { name: hit.r, items: new Set(), best: 0 };
        map.set(hit.r, rec);
      }
      rec.items.add(it.n);
      rec.best = Math.max(rec.best, hit.ch);
    }
  }
  return [...map.values()].sort((a, b) => b.items.size - a.items.size || b.best - a.best).slice(0, 10);
}

async function openFarming() {
  const saved = localStorage.getItem(ACCOUNT_KEY) || "";
  const stale = mastery.profile && Date.now() - (mastery.profile.loadedAt ?? 0) > 10 * 60_000;
  if (!mastery.items) await loadMasteryData();
  if (!farming.loaded && !(await ensureFarmData())) {
    toast("Could not load farm data", "err");
  }
  if (saved && (!mastery.profile || stale)) await loadProfile(saved, stale);
  renderFarming();
  fillFarmPrices();
}

function parseSpot(loc) {
  const m = loc.match(/^([^/]+)\/(.+?)\s*\(([^)]+)\)(?:,\s*Rotation\s+(\w+))?/);
  if (!m) return null;
  return { planet: m[1], node: m[2], mode: m[3], rot: m[4] || "" };
}

function farmSpots(missing) {
  const map = new Map();
  for (const it of missing) {
    const entry = farming.map.get(it.u);
    if (!entry) continue;
    for (const comp of partComps(entry, it.n))
      for (const drop of comp.drops) {
        // skip low-chance and non-mission drop entries (caches, conclave)
        if (!goodDrop(drop)) continue;
        const parsed = parseSpot(drop.l);
        if (!parsed) continue;
        let spot = map.get(drop.l);
        if (!spot) {
          spot = { loc: drop.l, ...parsed, items: new Map(), best: 0 };
          map.set(drop.l, spot);
        }
        spot.items.set(it.n, Math.max(spot.items.get(it.n) ?? 0, drop.ch));
        spot.best = Math.max(spot.best, drop.ch);
      }
  }
  return [...map.values()].sort((a, b) => b.items.size - a.items.size || b.best - a.best);
}

let farmSuggestions = [];

// Which of the three lower lists is open. Kept for the next visit.
let farmRef = localStorage.getItem("tenno.farmRef") || "fissures";

function renderFarming() {
  const body = $("#f-body");
  const ref = farmRef;
  if (!mastery.profile) {
    body.innerHTML = `<div class="plan-empty">Load a profile in the Mastery tab to get farming suggestions.</div>`;
    return;
  }
  if (!mastery.items || !farming.loaded) {
    body.innerHTML = `<div class="loading">Preparing farming data…</div>`;
    return;
  }
  if (!ws) {
    loadWorld()
      .then(() => {
        if ($("#view-farming").classList.contains("active")) renderFarming();
      })
      .catch(() => {});
  }

  const p = mastery.profile;
  const mr = p.masteryRank;
  const status = new Map(mastery.items.map((it) => [it.u, masteryStatus(it)]));
  const missing = mastery.items.filter((it) => !status.get(it.u).done);
  const inProgress = missing
    .filter((it) => status.get(it.u).xp > 0 && status.get(it.u).pct >= 10)
    .sort((a, b) => xpForRank(a.cap) - status.get(a.u).xp - (xpForRank(b.cap) - status.get(b.u).xp));
  const notStarted = missing.filter((it) => status.get(it.u).xp === 0);
  const ready = notStarted.filter((it) => it.mr <= mr);
  const locked = notStarted.filter((it) => it.mr > mr);

  farmSuggestions = ready
    .map((it) => {
      const entry = farming.map.get(it.u);
      const drops = partComps(entry, it.n).flatMap((c) => c.drops).filter(goodDrop);
      const locs = new Set(drops.map((d) => d.l));
      const best = drops.reduce((m, d) => Math.max(m, d.ch), 0);
      let score = 0;
      if (locs.size) score += 50 + Math.min(15, locs.size);
      score += 30 - Math.min(30, (mr - it.mr) * 2);
      if (entry?.s) score += 3;
      return { it, score, locs, best, entry };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, 24);

  const spots = farmSpots(notStarted).slice(0, 12);
  const relics = bestRelics(notStarted);
  const fissurePlan = relics
    .map((r) => ({ relic: r, open: openFissures(r.name.split(" ")[0]) }))
    .filter((x) => x.open.length);

  body.innerHTML = `
    <div class="plan-head">
      <div class="stat"><span>Operator</span><b>${esc(p.name)}</b></div>
      <div class="stat"><span>Mastery rank</span><b>${mr}</b></div>
      <div class="stat"><span>Ready to level</span><b>${ready.length}</b></div>
      <div class="stat"><span>In progress</span><b>${inProgress.length}</b></div>
      <div class="stat"><span>Locked by rank</span><b>${locked.length}</b></div>
      <div class="actions">
        <button class="btn" id="f-plan-all">Add top 5 to plan</button>
        <button class="btn ghost" id="f-refresh" title="Get new prices and fissures">Refresh</button>
      </div>
    </div>
    <p class="hint">Ready to level: unmastered items at or below your rank. Rank 30 items count as done.</p>

    <div class="farm-grid">
      <div class="card">
        <h3>Closest to mastery</h3>
        <div class="list">
          ${inProgress.length
            ? inProgress.slice(0, 12).map((it) => {
                const st = status.get(it.u);
                const left = Math.max(0, xpForRank(it.cap) - st.xp);
                return `<div class="f-row" data-name="${esc(it.n)}">
                  <div class="item">
                    <div class="nm">${esc(it.n)}</div>
                    <div class="sub">rank ${st.rank} / ${it.cap} · ${Math.round(left / 1000)}k XP left</div>
                    <div class="bar"><i style="width:${st.pct}%"></i></div>
                  </div>
                  <span class="mstat partial">${st.pct}%</span>
                </div>`;
              }).join("")
            : '<div class="callout">Nothing half-leveled. Start any item below.</div>'}
        </div>
      </div>

      <div class="card">
        <h3>Best next items at MR ${mr}</h3>
        <div class="list">
          ${farmSuggestions.slice(0, 10).map((s) => {
            const relicList = relicsFor(s.it.n);
            const spotsText = relicList.length
              ? `${relicList.length} relic${relicList.length > 1 ? "s" : ""} · ${relicList.slice(0, 2).map((r) => r.r).join(", ")}`
              : s.locs.size
                ? `${s.locs.size} farm spot${s.locs.size > 1 ? "s" : ""} · best ${s.best}% drop`
                : "market / dojo";
            return `<div class="f-row" data-name="${esc(s.it.n)}">
              <div class="item">
                <div class="nm">${esc(s.it.n)} <span class="pill">MR ${s.it.mr}</span></div>
                <div class="sub">${esc(s.it.c)} · ${esc(spotsText)}</div>
              </div>
              ${s.it.s ? `<span class="fprice" data-fprice="${s.it.s}">…</span>` : `<span class="fprice muted">—</span>`}
              ${
                inPlan({ slug: s.it.s ?? null, name: s.it.n })
                  ? `<span class="added" title="In your plan">✓</span>`
                  : `<button class="mini" data-add-plan="${s.it.s ?? ""}" data-add-name="${esc(s.it.n)}" data-add-thumb="${esc(s.it.t ?? "")}" title="Add to plan">+</button>`
              }
            </div>`;
          }).join("") || '<div class="callout">Nothing left to build at your rank.</div>'}
        </div>
      </div>

      <div class="card wide">
        <div class="ref-head">
          <h3>More for your relics and drops</h3>
          <div class="chips">
            <button class="chip ${ref === "fissures" ? "active" : ""}" data-farm-ref="fissures">Fissures</button>
            <button class="chip ${ref === "relics" ? "active" : ""}" data-farm-ref="relics">Relics</button>
            <button class="chip ${ref === "spots" ? "active" : ""}" data-farm-ref="spots">Farm Spots</button>
          </div>
        </div>

        <div class="ref-panel" data-ref-panel="fissures" ${ref === "fissures" ? "" : "hidden"}>
          <p class="hint">Open these relics in the fissures shown. Each one can drop parts you still miss.</p>
          <div class="list">
            ${fissurePlan.length
              ? fissurePlan.map((x) => `<div class="spot">
                  <div class="li">
                    <span><b>${esc(x.relic.name)}</b> relic</span>
                    <span class="v">${x.relic.items.size} missing · best ${x.relic.best}%</span>
                  </div>
                  <div class="spot-items">
                    ${x.open.slice(0, 4).map((f) => `<span class="chip tiny">${esc(f.node)} · ${dur(Date.parse(f.expiry) - Date.now())}</span>`).join("")}
                    ${x.open.length > 4 ? `<span class="muted">+${x.open.length - 4} more</span>` : ""}
                  </div>
                </div>`).join("")
              : '<div class="callout">No fissure is open for these relics right now. New ones start all day.</div>'}
          </div>
        </div>

        <div class="ref-panel" data-ref-panel="relics" ${ref === "relics" ? "" : "hidden"}>
        <p class="hint">Run these relics in void fissures. They drop parts for several items you still miss.</p>
        <div class="list">
          ${relics.length
            ? relics.map((r) => `<div class="spot">
                <div class="li">
                  <span><b>${esc(r.name)}</b> relic</span>
                  <span class="v">${r.items.size} missing · best drop ${r.best}%</span>
                </div>
                <div class="spot-items">
                  ${[...r.items].slice(0, 8).map((n) => `<button class="chip tiny" data-name="${esc(n)}">${esc(n)}</button>`).join("")}
                  ${r.items.size > 8 ? `<span class="muted">+${r.items.size - 8} more</span>` : ""}
                </div>
              </div>`).join("")
            : '<div class="callout">No relic data for your missing items.</div>'}
        </div>
        </div>

        <div class="ref-panel" data-ref-panel="spots" ${ref === "spots" ? "" : "hidden"}>
        <p class="hint">Ranked by how many missing items drop there. One run can feed several items.</p>
        <div class="list">
          ${spots.length
            ? spots.map((s) => `<div class="spot">
                <div class="li">
                  <span><b>${esc(s.node)}</b> <span class="muted">(${esc(s.planet)})</span> · ${esc(s.mode)}${s.rot ? ` · Rotation ${esc(s.rot)}` : ""}</span>
                  <span class="v">${s.items.size} missing · best ${s.best}%</span>
                </div>
                <div class="spot-items">
                  ${[...s.items.keys()].slice(0, 8).map((n) => `<button class="chip tiny" data-name="${esc(n)}">${esc(n)}</button>`).join("")}
                  ${s.items.size > 8 ? `<span class="muted">+${s.items.size - 8} more</span>` : ""}
                </div>
              </div>`).join("")
            : '<div class="callout">No spot data for your missing items.</div>'}
        </div>
        </div>
      </div>
    </div>
  `;
}

// Farming prices are kept for a minute, so switching tabs paints at once.
const farmPriceCache = new Map(); // slug -> { text, t }

function fillFarmPrices() {
  const slugs = farmSuggestions.map((s) => s.it.s).filter(Boolean).slice(0, 16);
  const paint = (slug) => {
    const hit = farmPriceCache.get(slug);
    const text = hit ? hit.text : "…";
    document.querySelectorAll(`[data-fprice="${slug}"]`).forEach((el) => {
      el.textContent = text;
    });
  };
  slugs.forEach(paint);
  const stale = slugs.filter((s) => {
    const hit = farmPriceCache.get(s);
    return !hit || Date.now() - hit.t > 60_000;
  });
  for (let i = 0; i < stale.length; i += 8) {
    const chunk = stale.slice(i, i + 8);
    api(`/api/prices?slugs=${chunk.join(",")}`)
      .then((data) => {
        for (const row of data.prices) {
          const text = row.error || row.sell == null ? "—" : `${row.sell}p`;
          farmPriceCache.set(row.slug, { text, t: Date.now() });
          paint(row.slug);
        }
      })
      .catch(() => {
        for (const s of chunk) {
          document.querySelectorAll(`[data-fprice="${s}"]`).forEach((el) => {
            el.textContent = "—";
          });
        }
      });
  }
}

$("#f-body").addEventListener("click", (e) => {
  const add = e.target.closest("[data-add-plan]");
  if (add) {
    addToPlan({
      slug: add.dataset.addPlan || null,
      name: add.dataset.addName,
      thumb: add.dataset.addThumb || null,
    });
    add.outerHTML = `<span class="added" title="In your plan">✓</span>`;
    return;
  }
  if (e.target.closest("#f-plan-all")) {
    farmSuggestions.slice(0, 5).forEach((s) => addToPlan({ slug: s.it.s ?? null, name: s.it.n, thumb: s.it.t }));
    toast("Top 5 added to your plan", "ok");
    return;
  }
  const refChip = e.target.closest("[data-farm-ref]");
  if (refChip) {
    farmRef = refChip.dataset.farmRef;
    localStorage.setItem("tenno.farmRef", farmRef);
    $$("#f-body [data-farm-ref]").forEach((b) =>
      b.classList.toggle("active", b.dataset.farmRef === farmRef)
    );
    $$("#f-body [data-ref-panel]").forEach((p) => {
      p.hidden = p.dataset.refPanel !== farmRef;
    });
    return;
  }
  if (e.target.closest("#f-refresh")) {
    // New prices and new fissures for the same item list.
    const btn = e.target.closest("#f-refresh");
    btn.disabled = true;
    farmPriceCache.clear();
    ws = null;
    loadWorld()
      .catch(() => {})
      .then(() => {
        renderFarming();
        fillFarmPrices();
        toast("Farming list refreshed", "ok");
      })
      .finally(() => {
        btn.disabled = false;
      });
    return;
  }
  const target = e.target.closest("[data-name]");
  if (target) showMarketFor(target.dataset.name);
});

/* ------------------------------ world state ------------------------------ */

let ws = null;
let tierFilter = "all";
let fissureExpanded = false;
let worldTimer = null;

const dur = (ms) => {
  if (ms <= 0) return "now";
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m ${s % 60}s`;
  return `${s}s`;
};
const tLeft = (iso) => (iso ? `<em data-ts="${esc(iso)}">${dur(Date.parse(iso) - Date.now())}</em>` : `<em>—</em>`);

async function loadWorld() {
  ws = await api("/api/worldstate");
  renderWorld();
  if (!worldTimer) worldTimer = setInterval(() => {
    if ($("#view-world").classList.contains("active")) loadWorld().catch(() => {});
  }, 60_000);
}

function stateLabel(c) {
  if (c.isDay != null) return c.isDay ? "Day" : "Night";
  if (c.state != null) return String(c.state).replace(/^\w/, (m) => m.toUpperCase());
  if (c.isWarm != null) return c.isWarm ? "Warm" : "Cold";
  return "—";
}

function cycleRow(name, c, lamp) {
  return `<div class="cycle"><span class="lamp ${lamp}"></span><b>${name}</b><span class="state">${esc(stateLabel(c))}</span>${tLeft(c.expiry)}</div>`;
}

function renderWorld() {
  if (!ws) return;
  const fissures = (ws.fissures ?? []).filter((f) => !f.expired);
  const tiers = ["all", "lith", "meso", "neo", "axi", "requiem", "omnia"];
  const shown = tierFilter === "all" ? fissures : fissures.filter((f) => (f.tier || "").toLowerCase() === tierFilter);
  const invasions = (ws.invasions ?? []).filter((i) => !i.completed);
  const vt = ws.voidTrader ?? {};
  const vtActive = vt.activation && Date.now() >= Date.parse(vt.activation) && Date.now() < Date.parse(vt.expiry ?? 0);
  const sortie = ws.sortie ?? {};
  const archon = ws.archonHunt ?? {};
  const arb = ws.arbitration ?? {};
  const arbActive = arb.expiry && Date.parse(arb.expiry) < 1e12;
  const sp = ws.steelPath ?? {};
  const nw = ws.nightwave ?? {};

  $("#world").innerHTML = `
    <div class="card">
      <h3>Cycles</h3>
      ${cycleRow("Earth", ws.earthCycle ?? {}, ws.earthCycle?.isDay ? "day" : "night")}
      ${cycleRow("Cetus", ws.cetusCycle ?? {}, ws.cetusCycle?.isDay ? "day" : "night")}
      ${cycleRow("Orb Vallis", ws.vallisCycle ?? {}, ws.vallisCycle?.isWarm ? "warm" : "cold")}
      ${cycleRow("Cambion Drift", ws.cambionCycle ?? {}, ws.cambionCycle?.state === "fass" ? "fass" : "vome")}
      ${cycleRow("Zariman", ws.zarimanCycle ?? {}, ws.zarimanCycle?.isCorpus ? "night" : "day")}
      ${cycleRow("Duviri", ws.duviriCycle ?? {}, "")}
    </div>

    <div class="card wide">
      <h3>Void Fissures <span class="muted" style="letter-spacing:0;text-transform:none;font-weight:400">${fissures.length} open</span></h3>
      <div class="chips" style="margin-bottom:8px">
        ${tiers.map((t) => `<button class="chip ${tierFilter === t ? "active" : ""}" data-tier="${t}">${t === "all" ? "All" : t[0].toUpperCase() + t.slice(1)}</button>`).join("")}
      </div>
      <div class="list">
        ${shown.length ? shown.slice(0, fissureExpanded ? 60 : 12).map(fissureRow).join("") : '<div class="callout">No fissures for this filter.</div>'}
      </div>
      ${shown.length > 12 ? `<button class="btn ghost" id="fissure-more" style="margin-top:10px">${fissureExpanded ? "Show fewer" : `Show all ${shown.length}`}</button>` : ""}
    </div>

    <div class="card">
      <h3>Sortie</h3>
      <div class="li"><span class="k">${esc(sortie.boss ?? "—")}</span><span class="v">${tLeft(sortie.expiry)}</span></div>
      ${(sortie.variants ?? []).map((v) => `<div class="mission">${esc(v.missionType)} — ${esc(v.node)}<div class="t">${esc(v.modifierDescription ?? v.modifier ?? "")}</div></div>`).join("")}
    </div>

    <div class="card">
      <h3>Archon Hunt</h3>
      <div class="li"><span class="k">Resets in</span><span class="v">${tLeft(archon.expiry)}</span></div>
      ${(archon.missions ?? []).map((m) => `<div class="mission">${esc(m.type ?? m.missionType ?? "")} — ${esc(m.node ?? "")}</div>`).join("") || '<div class="callout">No archon hunt data.</div>'}
    </div>

    <div class="card">
      <h3>Baro Ki'Teer</h3>
      ${vtActive
        ? `<div class="li"><span class="k">${esc(vt.location)}</span><span class="v">leaves in ${tLeft(vt.expiry)}</span></div>
           <div class="list">${(vt.inventory ?? []).slice(0, 8).map((i) => `<div class="li"><span>${esc(i.item)}</span><span class="v">${plat(i.ducats)} · ${plat(i.credits)}</span></div>`).join("") || '<div class="callout">Inventory not posted yet.</div>'}</div>`
        : `<div class="li"><span class="k">Next visit</span><span class="v">${tLeft(vt.activation)}</span></div>
           <div class="li"><span class="k">Location</span><span class="v">${esc(vt.location ?? "—")}</span></div>`}
    </div>

    <div class="card">
      <h3>Arbitration</h3>
      ${arbActive
        ? `<div class="li"><span class="k">${esc(arb.type)}</span><span class="v">${tLeft(arb.expiry)}</span></div>
           <div class="li"><span class="k">Enemy</span><span class="v">${esc(arb.enemy)}</span></div>`
        : `<div class="callout">No arbitration right now.</div>`}
    </div>

    <div class="card">
      <h3>Steel Path</h3>
      <div class="li"><span class="k">${esc(sp.currentReward?.name ?? "—")}</span><span class="v">${sp.currentReward?.cost ?? "—"} SE</span></div>
      <div class="li"><span class="k">Rotation resets</span><span class="v">${tLeft(sp.expiry)}</span></div>
    </div>

    <div class="card">
      <h3>Nightwave</h3>
      <div class="li"><span class="k">Season</span><span class="v">${esc(nw.season ?? "—")}</span></div>
      <div class="li"><span class="k">${esc(nw.tag ?? "")}</span><span class="v">${tLeft(nw.expiry)}</span></div>
    </div>

    <div class="card wide">
      <h3>Invasions</h3>
      <div class="list">
        ${invasions.length
          ? invasions.slice(0, 8).map(invasionRow).join("")
          : '<div class="callout">No open invasions.</div>'}
      </div>
    </div>

    <div class="card">
      <h3>Daily Deals</h3>
      <div class="list">
        ${(ws.dailyDeals ?? []).length
          ? ws.dailyDeals.slice(0, 5).map((d) => `<div class="li"><span>${esc(d.item)}</span><span class="v">${d.discount ? `-${d.discount}% · ` : ""}${plat(d.salePrice)}</span></div>`).join("")
          : '<div class="callout">No deals today.</div>'}
      </div>
    </div>

    <div class="card">
      <h3>Events</h3>
      <div class="list">
        ${(ws.events ?? []).length
          ? ws.events.slice(0, 4).map((ev) => `<div class="mission">${esc(ev.description ?? ev.tooltip ?? "Event")}${ev.maximumScore ? `<div class="t">${ev.currentScore ?? 0} / ${ev.maximumScore}</div>` : ""}</div>`).join("")
          : '<div class="callout">No events running.</div>'}
      </div>
    </div>
  `;

  $$("#world [data-tier]").forEach((chip) =>
    chip.addEventListener("click", () => {
      tierFilter = chip.dataset.tier;
      renderWorld();
    })
  );
  const more = $("#fissure-more");
  if (more)
    more.addEventListener("click", () => {
      fissureExpanded = !fissureExpanded;
      renderWorld();
    });
  tickTimers();
}

function fissureRow(f) {
  const tier = (f.tier ?? "").toLowerCase();
  const cls = ["lith", "meso", "neo", "axi", "requiem", "omnia"].includes(tier) ? tier : "";
  return `<div class="fissure">
    <span class="tier ${cls}">${esc(f.tier ?? "?")}</span>
    <span class="node">${esc(f.missionType)} · ${esc(f.node)}</span>
    ${f.isHard ? '<span class="flag">SP</span>' : ""}
    ${f.isStorm ? '<span class="flag">Storm</span>' : ""}
    ${tLeft(f.expiry ?? f.expiration)}
  </div>`;
}

function invasionRow(inv) {
  const pct = Math.max(0, Math.min(100, inv.completion ?? 0));
  const reward = [...(inv.attacker?.reward?.countedItems ?? []).map((i) => i.type), ...(inv.defender?.reward?.countedItems ?? []).map((i) => i.type)]
    .filter((v, i, a) => v && a.indexOf(v) === i)
    .join(", ");
  const credits = Math.max(inv.attacker?.reward?.credits ?? 0, inv.defender?.reward?.credits ?? 0);
  return `<div class="mission">
    <div class="li" style="border:0;padding:0">
      <span>${esc(inv.node)} — ${esc(inv.desc ?? "")}</span>
      <span class="v">${inv.expiry ? tLeft(inv.expiry) : ""}</span>
    </div>
    <div class="t">${esc(inv.attacker?.faction ?? "")} vs ${esc(inv.defender?.faction ?? "")} · ${reward}${credits ? ` · ${credits.toLocaleString("en-US")} cr` : ""}</div>
    <div class="bar"><i style="width:${pct}%"></i></div>
  </div>`;
}

/* ------------------------------ ticking ------------------------------ */

function tickTimers() {
  const now = Date.now();
  $$("[data-ts]").forEach((el) => {
    el.textContent = dur(Date.parse(el.dataset.ts) - now);
  });
}

setInterval(tickTimers, 1000);

/* ------------------------------ boot ------------------------------ */

renderChips();
updatePlanBadge();
renderPlan();

// Open the right tab at once, before the first paint, so a saved tab or a
// shared link never shows the market first. A shared link like /?id=<id>
// opens that profile on the Mastery tab.
const sharedId = idFromText(new URLSearchParams(location.search).get("id") ?? "");
if (sharedId) localStorage.setItem(ACCOUNT_KEY, sharedId);
showTab(sharedId ? "mastery" : localStorage.getItem("tenno.tab") || "market");

search();
refreshPlanPrices();
