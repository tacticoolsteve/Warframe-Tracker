import { join } from "node:path";
import { mkdirSync, unlinkSync } from "node:fs";

const ROOT = import.meta.dir;
const PUBLIC = join(ROOT, "public");
const DATA_DIR = join(ROOT, "data");
const INDEX_FILE = join(DATA_DIR, "market-items.json");

mkdirSync(DATA_DIR, { recursive: true });

// warframe.market rejects requests without a browser-like agent
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const MARKET = "https://api.warframe.market";
const STATUS = "https://api.warframestat.us";
const GAME = "https://api.warframe.com";
const MASTERY_FILE = join(DATA_DIR, "mastery-items.json");
const FARM_FILE = join(DATA_DIR, "farm-items.json");
const RAW_ITEMS_FILE = join(DATA_DIR, "items-raw.json");

type SlimItem = { slug: string; name: string; tags: string[]; thumb: string | null };
type CacheEntry = { t: number; body: unknown };

const mem = new Map<string, CacheEntry>();

async function fetchJSON(url: string, retries = 1): Promise<any> {
  const res = await fetch(url, { headers: { "User-Agent": UA, Accept: "application/json" } });
  if ((res.status === 429 || res.status >= 500) && retries > 0) {
    await Bun.sleep(600);
    return fetchJSON(url, retries - 1);
  }
  if (!res.ok) throw new Error(`upstream ${res.status} for ${url}`);
  return res.json();
}

// ---------- wiki acquisition line ----------

// Items that are not drops (market blueprints, Nightwave offers) have no data in
// the game files. The wiki page has a short "Acquisition" section for them.
const WIKI = "https://wiki.warframe.com/api.php";

function cleanWiki(raw: string) {
  // Keep the plain sentences, one line per paragraph.
  // Drop tables, sub-headings, bullet lists and templates.
  const flat = raw
    .split("\n")
    .filter((l) => !/^\s*(\{\||\|-|\||\}|#|;|={2,}|\[\[File:)/.test(l))
    .map((l) => l.replace(/^\s*\*+\s*/, "")) // keep list lines, drop the bullet
    .join("\n")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<ref[^>]*>[\s\S]*?<\/ref>/g, "")
    .replace(/<ref[^>]*\/>/g, "")
    .replace(/<[^>]+>/g, "")
    .replace(/\{\{\s*Nc\s*\|\s*(\d+)\s*\}\}/gi, "$1 Nightwave Creds")
    .replace(/\{\{\s*sc\s*\|\s*([\d,]+)\s*\}\}/gi, "$1 Credits")
    .replace(/\{\{\s*(?:[Ff]action|[Mm]|[Ww]|[Ww]eapon|[Dd])\s*\|\s*([^|}]+)[^}]*\}\}/g, "$1")
    .replace(/\{\{[^{}]*\}\}/g, "")
    .replace(/\[https?:\/\/\S+\s+([^\]]+)\]/g, "$1")
    .replace(/\[https?:\/\/\S+\]/g, "")
    .replace(/\[\[[^\]|]+\|([^\]]+)\]\]/g, "$1")
    .replace(/\[\[([^\]]+)\]\]/g, "$1")
    .replace(/'{2,}/g, "");
  const paras = flat
    .split("\n")
    .map((p) => p.replace(/\s+/g, " ").trim())
    .filter((p) => p.length > 20);
  const kept: string[] = [];
  let size = 0;
  for (const p of paras) {
    if (kept.length >= 4 || size + p.length > 900) break;
    kept.push(/\.$/.test(p) ? p : `${p}.`);
    size += p.length;
  }
  return kept.join("\n");
}

async function acquisition(name: string) {
  return cachedJSON(`acq:${name.toLowerCase()}`, 24 * 3600_000, async () => {
    // The wiki blocks browser-like agents with a bot check, so send our own name.
    const url = `${WIKI}?action=parse&format=json&redirects=1&prop=wikitext&page=${encodeURIComponent(name)}`;
    const res = await fetch(url, {
      headers: { "User-Agent": "WarframeTracker/1.0 (personal farm helper)", Accept: "application/json" },
    });
    if (!res.ok) throw new Error(`wiki ${res.status}`);
    const raw = await res.json();
    const page: string = raw?.parse?.wikitext?.["*"] ?? "";
    // Most pages have an "Acquisition" heading. Some write the line inside
    // a template: {{Acquisition|Nepheri's blueprint is acquired from ...}}
    let source = "";
    const heading = page.match(/==\s*Acquisition\s*==([\s\S]*?)(\n==[^=]|$)/i);
    if (heading) source = heading[1];
    else {
      const tpl = page.match(/\{\{\s*Acquisition\s*\|([^}]*)\}/i);
      // The text may hold a wiki link such as [[Bounty#Narmer Bounties|Narmer
      // Bounties]], so keep the whole argument and only cut named settings.
      let arg = tpl ? tpl[1].trim() : "";
      if (arg && !/^[a-z_]+\s*=/i.test(arg)) {
        arg = arg.replace(/\|[a-z_]+\s*=[^|]*$/gi, "").trim();
        source = arg;
      }
    }
    return { text: cleanWiki(source) };
  });
}

async function cachedJSON(key: string, ttlMs: number, load: () => Promise<unknown>) {
  const hit = mem.get(key);
  if (hit && Date.now() - hit.t < ttlMs) return hit.body;
  try {
    const body = await load();
    mem.set(key, { t: Date.now(), body });
    return body;
  } catch (err) {
    if (hit) return hit.body;
    throw err;
  }
}

// ---------- market item index ----------

let index: SlimItem[] = [];
let searchBlob: { item: SlimItem; key: string; words: string[] }[] = [];

function setIndex(items: SlimItem[]) {
  index = items;
  searchBlob = items.map((item) => {
    const key = item.name.toLowerCase();
    return { item, key, words: key.split(/[^a-z0-9']+/) };
  });
}

async function loadIndex() {
  const file = Bun.file(INDEX_FILE);
  if (await file.exists()) {
    try {
      const saved = await file.json();
      if (Array.isArray(saved?.items) && saved.items.length) setIndex(saved.items);
    } catch {}
  }
  if (index.length && Date.now() - (await lastFresh()) < 7 * 24 * 3600 * 1000) return index;
  try {
    const raw = await fetchJSON(`${MARKET}/v2/items`);
    const items: SlimItem[] = (raw.data ?? []).map((x: any) => ({
      slug: x.slug,
      name: x.i18n?.en?.name ?? x.slug.replace(/_/g, " "),
      tags: x.tags ?? [],
      thumb: x.i18n?.en?.thumb ?? null,
    }));
    if (!items.length) throw new Error("empty item list");
    items.sort((a, b) => a.name.localeCompare(b.name));
    setIndex(items);
    await Bun.write(INDEX_FILE, JSON.stringify({ fetchedAt: Date.now(), items }));
    console.log(`market index: ${items.length} items`);
  } catch (err) {
    if (!index.length) throw err;
    console.warn("market index refresh failed, using cached copy:", String(err));
  }
  return index;
}

async function lastFresh() {
  const file = Bun.file(INDEX_FILE);
  if (!(await file.exists())) return 0;
  return file.lastModified || 0;
}

function searchItems(q: string, tag: string | null, limit: number) {
  let pool = searchBlob;
  if (tag) pool = pool.filter((x) => x.item.tags.includes(tag));
  const term = q.trim().toLowerCase();
  if (!term) return pool.slice(0, limit).map((x) => x.item);
  const scored: { score: number; item: SlimItem }[] = [];
  for (const x of pool) {
    let score = -1;
    if (x.key === term) score = 0;
    else if (x.key.startsWith(term)) score = 1;
    else if (x.words.some((w) => w.startsWith(term))) score = 2;
    else if (x.key.includes(term)) score = 3;
    if (score >= 0) scored.push({ score, item: x.item });
  }
  scored.sort((a, b) => a.score - b.score || a.item.name.length - b.item.name.length);
  return scored.slice(0, limit).map((s) => s.item);
}

// ---------- market prices ----------

type Order = {
  platinum: number;
  quantity: number;
  rank: number | null;
  user: { name: string; status: string; rep: number };
};

async function ordersFor(slug: string) {
  const all: any[] = await cachedJSON(`orders:${slug}`, 5 * 60_000, async () => {
    const raw = await fetchJSON(`${MARKET}/v2/orders/item/${slug}`);
    return raw.data ?? [];
  });
  const norm = (o: any): Order => ({
    platinum: o.platinum,
    quantity: o.quantity,
    rank: o.rank ?? null,
    user: {
      name: o.user?.ingameName ?? "?",
      status: o.user?.status ?? "offline",
      rep: o.user?.reputation ?? 0,
    },
  });
  // Only offers from people who can answer now. Offline orders are old prices.
  const live = all.filter(
    (o) => o.visible !== false && (o.user?.status === "ingame" || o.user?.status === "online")
  );
  const sells = live
    .filter((o) => o.type === "sell")
    .sort((a, b) => a.platinum - b.platinum || (b.user?.reputation ?? 0) - (a.user?.reputation ?? 0))
    .map(norm);
  const buys = live
    .filter((o) => o.type === "buy")
    .sort((a, b) => b.platinum - a.platinum || (b.user?.reputation ?? 0) - (a.user?.reputation ?? 0))
    .map(norm);
  return { sells, buys };
}

async function mapLimit<T, R>(list: T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(list.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, list.length) }, async () => {
    while (i < list.length) {
      const at = i++;
      try {
        out[at] = await fn(list[at]);
      } catch {
        out[at] = undefined as R;
      }
    }
  });
  await Promise.all(workers);
  return out;
}

async function itemDetail(slug: string) {
  return cachedJSON(`item:${slug}`, 24 * 3600_000, async () => {
    const raw = await fetchJSON(`${MARKET}/v2/item/${slug}`);
    return raw.data ?? null;
  });
}

// Ranked items (mods, arcanes) trade at their max rank. Use that price when we can.
async function priceOf(slug: string) {
  try {
    const { sells, buys } = await ordersFor(slug);
    let maxRank: number | null = null;
    if (sells.some((o) => o.rank != null) || buys.some((o) => o.rank != null)) {
      const detail: any = await itemDetail(slug).catch(() => null);
      maxRank = typeof detail?.maxRank === "number" ? detail.maxRank : null;
    }
    const pick = (list: Order[]) => (maxRank != null ? list.filter((o) => o.rank === maxRank) : list);
    const s = pick(sells);
    const b = pick(buys);
    return {
      slug,
      sell: s[0]?.platinum ?? null,
      buy: b[0]?.platinum ?? null,
      onlineSell: s.filter((o) => o.user.status === "ingame").length,
      onlineBuy: b.filter((o) => o.user.status === "ingame").length,
      maxRank,
    };
  } catch {
    return { slug, sell: null, buy: null, onlineSell: 0, onlineBuy: 0, maxRank: null, error: true };
  }
}

// ---------- mastery item index ----------

type MasteryItem = { u: string; n: string; t: string; c: string; mr: number; cap: number; img: string | null };
let masteryIndex: MasteryItem[] = [];

// One-time download of the full game item dump, then a compact list of masterable items.
async function ensureRawItems() {
  if (await Bun.file(RAW_ITEMS_FILE).exists()) return;
  console.log("item data: downloading (~80 MB, one time)…");
  const res = await fetch(`${STATUS}/items`, { headers: { "User-Agent": UA } });
  if (!res.ok) throw new Error(`item dump download failed (${res.status})`);
  await Bun.write(RAW_ITEMS_FILE, res);
}

async function ensureMasteryIndex(): Promise<MasteryItem[]> {
  if (masteryIndex.length) return masteryIndex;
  const file = Bun.file(MASTERY_FILE);
  if (await file.exists()) {
    try {
      masteryIndex = await file.json();
      if (masteryIndex.length) return masteryIndex;
    } catch {}
  }
  await ensureRawItems();
  const all: any[] = await Bun.file(RAW_ITEMS_FILE).json();
  masteryIndex = all
    .filter((i) => i.masterable && i.uniqueName)
    .map((i) => ({
      u: i.uniqueName,
      n: i.name,
      t: i.type ?? "",
      c: i.category ?? "Other",
      mr: i.masteryReq ?? 0,
      cap: i.maxLevelCap ?? 30,
      img: i.imageName ?? null,
    }))
    .sort((a, b) => a.n.localeCompare(b.n));
  await Bun.write(MASTERY_FILE, JSON.stringify(masteryIndex));
  console.log(`mastery index: ${masteryIndex.length} items`);
  return masteryIndex;
}

// ---------- farm spots (mission drops per masterable item) ----------

type Drop = { l: string; ch: number };
type FarmEntry = { u: string; n: string; comps: { n: string; drops: Drop[] }[] };
let farmIndex: FarmEntry[] = [];

const RELIC_FILE = join(DATA_DIR, "relic-map.json");
type RelicHit = { r: string; ch: number; rar: string };
let relicMap: Record<string, RelicHit[]> = {};

const isMissionLocation = (loc: string) =>
  typeof loc === "string" && loc.includes("/") && loc.includes("(") && !/conclave/i.test(loc);

async function ensureFarmIndex(): Promise<FarmEntry[]> {
  if (farmIndex.length) return farmIndex;
  const file = Bun.file(FARM_FILE);
  if (await file.exists()) {
    try {
      farmIndex = await file.json();
      if (farmIndex.length) return farmIndex;
    } catch {}
  }
  await ensureRawItems();
  const all: any[] = await Bun.file(RAW_ITEMS_FILE).json();
  const resources = new Set(
    all.filter((i) => i.type === "Resource").map((i) => String(i.name ?? "").toLowerCase())
  );
  farmIndex = all
    .filter((i) => i.masterable && i.uniqueName)
    .map((i) => ({
      u: i.uniqueName,
      n: i.name,
      comps: (i.components ?? [])
        .filter((c: any) => c.name && !resources.has(String(c.name).toLowerCase()))
        .map((c: any) => ({
          n: c.name ?? "Part",
          drops: (c.drops ?? [])
            .filter((d: any) => isMissionLocation(d.location))
            .slice(0, 6)
            .map((d: any) => ({ l: d.location, ch: Math.round((d.chance ?? 0) * 10) / 10 })),
        }))
        .filter((c: any) => c.drops.length),
    }))
    .filter((i: FarmEntry) => i.comps.length);
  await Bun.write(FARM_FILE, JSON.stringify(farmIndex));
  console.log(`farm index: ${farmIndex.length} items with mission drops`);
  return farmIndex;
}

// Part name (lowercase) -> relics that can drop it.
async function ensureRelicMap(): Promise<Record<string, RelicHit[]>> {
  if (Object.keys(relicMap).length) return relicMap;
  const file = Bun.file(RELIC_FILE);
  if (await file.exists()) {
    try {
      relicMap = await file.json();
      if (Object.keys(relicMap).length) return relicMap;
    } catch {}
  }
  await ensureRawItems();
  const all: any[] = await Bun.file(RAW_ITEMS_FILE).json();
  const out: Record<string, RelicHit[]> = {};
  for (const it of all.filter((i) => i.type === "Relic")) {
    const base = String(it.name ?? "").replace(/ (Intact|Exceptional|Flawless|Radiant)$/i, "");
    for (const reward of it.rewards ?? []) {
      const name = reward?.item?.name;
      if (!name) continue;
      const key = String(name).toLowerCase();
      const list = (out[key] ??= []);
      if (!list.some((x) => x.r === base)) {
        list.push({ r: base, ch: Math.round((reward.chance ?? 0) * 10) / 10, rar: reward.rarity ?? "" });
      }
    }
  }
  relicMap = out;
  await Bun.write(RELIC_FILE, JSON.stringify(out));
  console.log(`relic map: ${Object.keys(out).length} parts`);
  return relicMap;
}

async function cleanupRawItems() {
  const hasMastery = await Bun.file(MASTERY_FILE).exists();
  const hasFarm = await Bun.file(FARM_FILE).exists();
  const hasRelics = await Bun.file(RELIC_FILE).exists();
  if (hasMastery && hasFarm && hasRelics) {
    try {
      unlinkSync(RAW_ITEMS_FILE);
    } catch {}
  }
}

// ---------- http ----------

function json(body: unknown, status = 200, cache = "no-store") {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": cache },
  });
}

const SLUG = /^[a-z0-9_]+$/;

async function api(path: string, url: URL) {
  if (path === "/api/health") return json({ ok: true, uptime: Math.round(process.uptime()) });

  if (path === "/api/items") {
    await loadIndex();
    const limit = Math.min(Number(url.searchParams.get("limit") ?? 60) || 60, 200);
    const items = searchItems(url.searchParams.get("q") ?? "", url.searchParams.get("tag"), limit);
    return json({ items }, 200, "public, max-age=60");
  }

  if (path === "/api/prices") {
    const slugs = (url.searchParams.get("slugs") ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter((s) => SLUG.test(s))
      .slice(0, 80);
    const rows = await mapLimit(slugs, 4, priceOf);
    return json({ prices: rows.filter(Boolean) });
  }

  const m = path.match(/^\/api\/(item|orders|stats|prices)\/([a-z0-9_]+)$/);
  if (m) {
    const [, kind, slug] = m;
    if (kind === "item") return json(await itemDetail(slug));
    if (kind === "orders") {
      const { sells, buys } = await ordersFor(slug);
      return json({ slug, sell: sells.slice(0, 20), buy: buys.slice(0, 15) });
    }
    if (kind === "stats") {
      const payload = await cachedJSON(`stats:${slug}`, 10 * 60_000, async () => {
        const raw = await fetchJSON(`${MARKET}/v1/items/${slug}/statistics`);
        return raw.payload ?? null;
      });
      return json(payload);
    }
    if (kind === "prices") return json(await priceOf(slug));
  }

  if (path === "/api/mastery-items") {
    const items = await ensureMasteryIndex();
    await loadIndex();
    const byName = new Map(index.map((i) => [i.name.toLowerCase(), i]));
    const withMarket = items.map((it) => {
      const key = it.n.toLowerCase();
      const market = byName.get(key) ?? byName.get(`${key} set`);
      return { ...it, s: market?.slug ?? null, t: market?.thumb ?? null };
    });
    return json({ items: withMarket }, 200, "public, max-age=600");
  }

  if (path === "/api/relic-map") return json({ parts: await ensureRelicMap() }, 200, "public, max-age=600");

  const acq = path.match(/^\/api\/acquisition\/(.+)$/);
  if (acq) {
    const name = decodeURIComponent(acq[1]).slice(0, 80);
    try {
      return json(await acquisition(name), 200, "public, max-age=86400");
    } catch {
      return json({ text: "" });
    }
  }

  if (path === "/api/farm-data") {
    const farm = await ensureFarmIndex();
    await loadIndex();
    const byName = new Map(index.map((i) => [i.name.toLowerCase(), i]));
    const items = farm.map((f) => {
      const market = byName.get(f.n.toLowerCase()) ?? byName.get(`${f.n.toLowerCase()} set`);
      return { u: f.u, n: f.n, comps: f.comps, s: market?.slug ?? null, t: market?.thumb ?? null };
    });
    return json({ items }, 200, "public, max-age=600");
  }

  const prof = path.match(/^\/api\/profile\/([0-9a-fA-F]{24})$/);
  if (prof) {
    const id = prof[1].toLowerCase();
    if (url.searchParams.get("refresh") === "1") mem.delete(`profile:${id}`);
    const raw: any = await cachedJSON(`profile:${id}`, 10 * 60_000, () =>
      fetchJSON(`${GAME}/cdn/getProfileViewingData.php?playerId=${id}`)
    );
    const p = raw?.Results?.[0];
    if (!p) return json({ error: "profile not found" }, 404);
    const xp: { u: string; xp: number }[] = (p.LoadOutInventory?.XPInfo ?? []).map((x: any) => ({
      u: x.ItemType,
      xp: x.XP ?? 0,
    }));
    return json({
      id,
      name:
        String(p.DisplayName ?? "Unknown")
          .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\ue000-\uf8ff\ufe00-\ufe0f]/g, "")
          .trim() || "Unknown",
      masteryRank: p.PlayerLevel ?? 0,
      guild: p.GuildName ?? "",
      created: p.Created ?? null,
      missions: p.Missions?.length ?? 0,
      xp,
      cachedAt: Date.now(),
    });
  }

  if (path === "/api/worldstate") {
    const ws = await cachedJSON("worldstate", 60_000, () => fetchJSON(`${STATUS}/pc`));
    return json(ws, 200, "public, max-age=30");
  }

  return json({ error: "not found" }, 404);
}

// Hosted platforms (Render and others) set PORT and need a public interface.
const ENV_PORT = Number(process.env.PORT) || 0;
const PORT = ENV_PORT || 5173;
const HOST = process.env.HOST ?? (ENV_PORT ? "0.0.0.0" : "127.0.0.1");

const server = Bun.serve({
  port: PORT,
  hostname: HOST,
  async fetch(req) {
    const url = new URL(req.url);
    const path = url.pathname;
    try {
      if (path.startsWith("/api/")) return await api(path, url);

      const rel = path === "/" ? "index.html" : path.replace(/^\/+/, "");
      const filePath = join(PUBLIC, rel);
      if (!filePath.startsWith(PUBLIC)) return new Response("forbidden", { status: 403 });
      const file = Bun.file(filePath);
      // Pictures and fonts can stay in the browser. Code and pages always revalidate:
      // an old cached app.js must not run against a new page.
      const isAsset = /\.(webp|png|jpe?g|gif|svg|ico|woff2?)$/i.test(rel);
      const headers = { "cache-control": isAsset ? "public, max-age=604800" : "no-cache" };
      if (await file.exists()) return new Response(file, { headers });
      return new Response(Bun.file(join(PUBLIC, "index.html")), { headers });
    } catch (err: any) {
      console.error(path, String(err?.message ?? err));
      return json({ error: String(err?.message ?? err) }, 502);
    }
  },
});

console.log(`Warframe Tracker running at ${server.url}`);
loadIndex()
  .then(() => console.log("item index ready"))
  .catch((err) => console.error("item index load failed:", String(err)));
ensureMasteryIndex()
  .then((items) => console.log(`mastery index ready (${items.length})`))
  .catch((err) => console.error("mastery index load failed:", String(err)));
ensureFarmIndex()
  .then(async (items) => {
    console.log(`farm index ready (${items.length})`);
    await ensureRelicMap();
    await cleanupRawItems();
  })
  .catch((err) => console.error("farm index load failed:", String(err)));
