// Rebuilds the saved item lists in data/ from DE's item dump and warframe.market.
// A GitHub workflow runs this every day, so new game updates reach the site alone.
//
// The mapping below mirrors server.ts (buildMastery / buildFarm / buildRelics).
// Keep both in step if the shape of the saved files changes.
import { join } from "node:path";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";

const ROOT = join(import.meta.dir, "..");
const DATA = join(ROOT, "data");
mkdirSync(DATA, { recursive: true });

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const STATUS = "https://api.warframestat.us";
const MARKET = "https://api.warframe.market";

const round1 = (n: number) => Math.round((n ?? 0) * 10) / 10;
const isMissionLocation = (loc: string) =>
  typeof loc === "string" && loc.includes("/") && loc.includes("(") && !/conclave/i.test(loc);

function save(name: string, data: unknown) {
  const text = JSON.stringify(data);
  const path = join(DATA, name);
  if (existsSync(path) && readFileSync(path, "utf8") === text) {
    console.log(`${name}: unchanged`);
    return false;
  }
  writeFileSync(path, text);
  console.log(`${name}: updated`);
  return true;
}

async function getJSON(url: string) {
  const res = await fetch(url, { headers: { "User-Agent": UA, Accept: "application/json" } });
  if (!res.ok) throw new Error(`${url} -> ${res.status}`);
  return res.json();
}

const all: any[] = await getJSON(`${STATUS}/items`);
console.log(`item dump: ${all.length} entries`);

const mastery = all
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

const resources = new Set(
  all.filter((i) => i.type === "Resource").map((i) => String(i.name ?? "").toLowerCase())
);
const farm = all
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
          .map((d: any) => ({ l: d.location, ch: round1(d.chance) })),
      }))
      .filter((c: any) => c.drops.length),
  }))
  .filter((i) => i.comps.length);

const relics: Record<string, { r: string; ch: number; rar: string }[]> = {};
for (const it of all.filter((i) => i.type === "Relic")) {
  const base = String(it.name ?? "").replace(/ (Intact|Exceptional|Flawless|Radiant)$/i, "");
  for (const reward of it.rewards ?? []) {
    const name = reward?.item?.name;
    if (!name) continue;
    const key = String(name).toLowerCase();
    const list = (relics[key] ??= []);
    if (!list.some((x) => x.r === base)) {
      list.push({ r: base, ch: round1(reward.chance), rar: reward.rarity ?? "" });
    }
  }
}

save("mastery-items.json", mastery);
save("farm-items.json", farm);
save("relic-map.json", relics);
console.log(`mastery ${mastery.length}, farm ${farm.length}, relic parts ${Object.keys(relics).length}`);

const market = await getJSON(`${MARKET}/v2/items`);
const items = (market.data ?? [])
  .map((x: any) => ({
    slug: x.slug,
    name: x.i18n?.en?.name ?? x.slug.replace(/_/g, " "),
    tags: x.tags ?? [],
    thumb: x.i18n?.en?.thumb ?? null,
  }))
  .sort((a: any, b: any) => a.name.localeCompare(b.name));
if (!items.length) throw new Error("market item list is empty");
const marketPath = join(DATA, "market-items.json");
let sameItems = false;
try {
  const old = JSON.parse(readFileSync(marketPath, "utf8"));
  sameItems = JSON.stringify(old.items) === JSON.stringify(items);
} catch {}
if (sameItems) {
  console.log("market-items.json: unchanged");
} else {
  save("market-items.json", { fetchedAt: Date.now(), items });
}
console.log(`market ${items.length}`);
