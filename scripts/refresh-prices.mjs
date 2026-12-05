// Nächtliche Preisaktualisierung für KartenScan (läuft in GitHub Actions)
const BASE = process.env.SUPABASE_URL?.trim().replace(/\/+$/, "").replace(/\/rest\/v1$/, ""); // auch ".../rest/v1/" zulassen
const KEY = process.env.SUPABASE_SECRET;
if (!BASE || !KEY) { console.error("SUPABASE_URL oder SUPABASE_SECRET fehlt"); process.exit(1); }
const H = { apikey: KEY, "Content-Type": "application/json" };
if (KEY.split(".").length === 3) H.Authorization = "Bearer " + KEY; // alter service_role-JWT
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function db(path, opt = {}) {
  const r = await fetch(`${BASE}/rest/v1/${path}`, { ...opt, headers: { ...H, ...(opt.headers || {}) } });
  if (!r.ok) throw new Error(`${r.status} ${path}: ${await r.text()}`);
  return r.status === 204 ? null : r.json().catch(() => null);
}
async function tcg(lang, id) {
  for (let i = 0; i < 3; i++) {
    try { const r = await fetch(`https://api.tcgdex.net/v2/${lang}/cards/${encodeURIComponent(id)}`); if (r.status === 404) return null; if (r.ok) return r.json(); } catch {}
    await sleep(2000 * (i + 1));
  }
  return null;
}
function pick(card, variant) {
  const cm = card?.pricing?.cardmarket; if (!cm) return null;
  const s = variant === "holo" ? "-holo" : "";
  return { trend: cm["trend" + s] ?? cm["avg" + s] ?? null, avg30: cm["avg30" + s] ?? null, low: cm["low" + s] ?? null, updated: cm.updated || null };
}

const rows = await db("collection?select=*");
const cache = new Map();
let changed = 0;
for (const e of rows) {
  if (String(e.tcgdex_id).startsWith("manual-")) continue;
  if (!cache.has(e.tcgdex_id)) {
    let c = await tcg("de", e.tcgdex_id);
    if (!c?.pricing?.cardmarket) { const en = await tcg("en", e.tcgdex_id); if (en?.pricing) c = c ? { ...c, pricing: en.pricing } : en; }
    cache.set(e.tcgdex_id, c);
    await sleep(250);
  }
  const c = cache.get(e.tcgdex_id); if (!c) continue;
  const upd = { price_checked: new Date().toISOString() };
  if (c.dexId?.length) upd.dex_ids = c.dexId;
  if (!e.price_lock) {
    const p = pick(c, e.variant);
    if (p) Object.assign(upd, { price_prev: e.price_trend, price_trend: p.trend, price_avg30: p.avg30, price_low: p.low, price_updated: p.updated });
  }
  await db(`collection?id=eq.${e.id}`, { method: "PATCH", body: JSON.stringify(upd), headers: { Prefer: "return=minimal" } });
  changed++;
}
const fresh = await db("collection?select=price_trend,quantity");
const total = Math.round(fresh.reduce((a, r) => a + (Number(r.price_trend) || 0) * r.quantity, 0) * 100) / 100;
const cards = fresh.reduce((a, r) => a + r.quantity, 0);
await db("value_history", { method: "POST", body: JSON.stringify({ kind: "refresh", note: "automatisch", total, cards }), headers: { Prefer: "return=minimal" } });
console.log(`Fertig: ${changed} Einträge geprüft, Gesamtwert ${total} €, ${cards} Karten`);
