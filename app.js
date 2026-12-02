(() => {
"use strict";
const CFG = window.APP_CONFIG;
const LANG = CFG.LANG || "de";
const API = "https://api.tcgdex.net/v2";
const sb = window.supabase.createClient(CFG.SUPABASE_URL, CFG.SUPABASE_ANON_KEY);
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const eur = (n) => (n == null || isNaN(n)) ? "–" : Number(n).toLocaleString("de-DE", { style: "currency", currency: "EUR" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const img = (base, q = "low") => base ? `${base}/${q}.webp` : "";
// Bild nachladen, wenn TCGdex für die deutsche Karte kein Bild hat
const enImgCache = {};
async function enImage(id) {
  if (!(id in enImgCache)) enImgCache[id] = api("cards/" + encodeURIComponent(id), "en").then((c) => c?.image || null).catch(() => null);
  return enImgCache[id];
}
function fixImages(root) {
  root.querySelectorAll("img[data-cid]").forEach(async (el) => {
    const q = el.dataset.q || "low";
    const tryEn = async () => { el.onerror = null; const u = await enImage(el.dataset.cid); if (u) el.src = img(u, q); };
    if (!el.getAttribute("src")) return tryEn();
    el.onerror = () => {
      const s = el.getAttribute("src");
      if (s.includes("/de/")) { el.onerror = tryEn; el.src = s.replace("/de/", "/en/"); } else tryEn();
    };
  });
}
const CONDS = ["M", "NM", "EX", "GD", "LP", "PL", "PO"];

let me = null, members = [], coll = [], setsCache = null, ocrWorker = null, stream = null;

/* ---------- TCGdex ---------- */
async function api(path, lang = LANG) {
  const r = await fetch(`${API}/${lang}/${path}`);
  if (r.status === 404) return null;
  if (!r.ok) throw new Error("TCGdex " + r.status);
  return r.json();
}
async function getSets() {
  if (setsCache) return setsCache;
  try { const c = JSON.parse(localStorage.getItem("sets_" + LANG) || "null"); if (c && Date.now() - c.t < 7 * 864e5) return (setsCache = c.d); } catch {}
  const list = (await api("sets")) || [];
  setsCache = Object.fromEntries(list.map((s) => [s.id, s]));
  try { localStorage.setItem("sets_" + LANG, JSON.stringify({ t: Date.now(), d: setsCache })); } catch {}
  return setsCache;
}
const setIdOf = (cardId) => cardId.slice(0, cardId.lastIndexOf("-"));

// Vollständige Karte + Cardmarket-Preise (Fallback auf englische Daten, falls die deutsche Antwort keine Preise hat)
async function getCard(id) {
  const c = await api("cards/" + encodeURIComponent(id));
  if (!c) return null;
  if (!c.pricing?.cardmarket || !c.image) {
    try {
      const en = await api("cards/" + encodeURIComponent(id), "en");
      if (!c.pricing?.cardmarket && en?.pricing?.cardmarket) c.pricing = en.pricing;
      if (!c.image && en?.image) c.image = en.image;
    } catch {}
  }
  return c;
}
function pickPrice(card, variant) {
  const cm = card?.pricing?.cardmarket;
  if (!cm) return { trend: null, avg30: null, low: null, avg7: null, updated: null };
  const s = variant === "holo" ? "-holo" : "";
  const g = (k) => cm[k + s] ?? (s ? null : null);
  return { trend: g("trend") ?? g("avg"), avg30: g("avg30"), avg7: g("avg7"), low: g("low"), updated: cm.updated || null };
}

/* ---------- Texterkennung ---------- */
async function worker() {
  if (ocrWorker) return ocrWorker;
  status("Texterkennung wird geladen (nur beim ersten Mal etwas länger)…", true);
  ocrWorker = await Tesseract.createWorker(LANG === "de" ? "deu" : "eng");
  return ocrWorker;
}
function cropCanvas(src, x, y, w, h, scale = 2) {
  const c = document.createElement("canvas");
  c.width = Math.round(w * scale); c.height = Math.round(h * scale);
  const g = c.getContext("2d");
  g.filter = "grayscale(1) contrast(1.6)";
  g.drawImage(src, x, y, w, h, 0, 0, c.width, c.height);
  return c;
}
// Schneidet den Kartenbereich (Rahmen) aus dem Kamera- bzw. Fotobild
function cardRegion(srcW, srcH) {
  const ratio = 63 / 88;
  let h = srcH * 0.86, w = h * ratio;
  if (w > srcW * 0.95) { w = srcW * 0.95; h = w / ratio; }
  return { x: (srcW - w) / 2, y: (srcH - h) / 2, w, h };
}
function parseNumber(text) {
  const t = text.toUpperCase().replace(/[|\\]/g, "/").replace(/O(?=\d)/g, "0");
  const m = t.match(/([A-Z]{0,3}\s?\d{1,3})\s*\/\s*([A-Z]{0,3}\s?\d{1,3})/);
  if (m) return { num: m[1].replace(/\s/g, ""), total: m[2].replace(/\s/g, "") };
  const p = t.match(/\b(SWSH|SM|XY|SVP|SV|BW)\s?(\d{2,3})\b/);
  if (p) return { num: p[1] + p[2], total: null };
  return null;
}
function cleanName(text) {
  const lines = text.split("\n").map((l) => l.replace(/[^A-Za-zÄÖÜäöüß\- .']/g, " ").replace(/\s+/g, " ").trim()).filter((l) => l.length >= 3);
  const bad = /^(KP|HP|BASIS|PHASE|STUFE|ENTWICKELT|BASIC|STAGE)\b/i;
  const l = lines.map((x) => x.split(" ").filter((w) => !bad.test(w) && w.length > 1).join(" ")).sort((a, b) => b.length - a.length)[0] || "";
  return l.replace(/\b(KP|HP)\b.*$/i, "").trim();
}
async function recognize(source) {
  const W = source.videoWidth || source.naturalWidth || source.width;
  const H = source.videoHeight || source.naturalHeight || source.height;
  const r = cardRegion(W, H);
  const full = document.createElement("canvas");
  full.width = r.w; full.height = r.h;
  full.getContext("2d").drawImage(source, r.x, r.y, r.w, r.h, 0, 0, r.w, r.h);
  const w = await worker();
  status("Lese Kartennamen…", true);
  const nameTxt = (await w.recognize(cropCanvas(full, r.w * 0.03, r.h * 0.025, r.w * 0.72, r.h * 0.10))).data.text;
  status("Lese Kartennummer…", true);
  let numTxt = (await w.recognize(cropCanvas(full, 0, r.h * 0.88, r.w, r.h * 0.11, 2.5))).data.text;
  let number = parseNumber(numTxt);
  if (!number) { // zweiter Versuch: gesamte Karte
    status("Suche Nummer auf der ganzen Karte…", true);
    numTxt = (await w.recognize(cropCanvas(full, 0, 0, r.w, r.h, 1.5))).data.text;
    number = parseNumber(numTxt);
  }
  return { name: cleanName(nameTxt), number };
}

/* ---------- Abgleich ---------- */
function norm(s) { return String(s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]/g, ""); }
function lev(a, b) {
  const m = a.length, n = b.length; if (!m) return n; if (!n) return m;
  let p = Array.from({ length: n + 1 }, (_, i) => i);
  for (let i = 1; i <= m; i++) { const c = [i]; for (let j = 1; j <= n; j++) c[j] = Math.min(p[j] + 1, c[j - 1] + 1, p[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); p = c; }
  return p[n];
}
function sim(a, b) {
  a = norm(a); b = norm(b); if (!a || !b) return 0;
  if (a.includes(b) || b.includes(a)) return 0.9 + 0.1 * Math.min(a.length, b.length) / Math.max(a.length, b.length);
  return 1 - lev(a, b) / Math.max(a.length, b.length);
}
async function findCandidates(name, number) {
  const sets = await getSets();
  const found = new Map();
  const add = (arr) => (arr || []).forEach((c) => found.set(c.id, c));
  const jobs = [];
  if (number?.num) {
    const raw = number.num, digits = raw.replace(/^[A-Z]+/, ""), pre = raw.slice(0, raw.length - digits.length);
    const variants = new Set([raw, pre + String(parseInt(digits, 10)), pre + digits.padStart(3, "0"), pre + digits.padStart(2, "0")]);
    for (const v of variants) jobs.push(api("cards?localId=eq:" + encodeURIComponent(v)).then(add).catch(() => {}));
  }
  if (name && name.length >= 3) {
    jobs.push(api("cards?name=" + encodeURIComponent(name)).then(add).catch(() => {}));
    const first = name.split(" ")[0];
    if (first.length >= 4 && first !== name) jobs.push(api("cards?name=" + encodeURIComponent(first)).then(add).catch(() => {}));
  }
  await Promise.all(jobs);
  const totalNum = number?.total && /^\d+$/.test(number.total) ? parseInt(number.total, 10) : null;
  const numDigits = number?.num ? parseInt(number.num.replace(/^[A-Z]+/, ""), 10) : null;
  return [...found.values()].map((c) => {
    const set = sets[setIdOf(c.id)];
    let score = name ? sim(name, c.name) * 2 : 0;
    const lid = parseInt(String(c.localId).replace(/^[A-Z]+/i, ""), 10);
    if (numDigits != null && lid === numDigits) score += 1.5;
    if (totalNum && set?.cardCount?.official === totalNum) score += 1.5;
    return { ...c, setName: set?.name || setIdOf(c.id), setTotal: set?.cardCount?.official, score };
  }).sort((a, b) => b.score - a.score).slice(0, 15);
}
function renderCandidates(list) {
  const box = $("results");
  if (!list.length) { box.innerHTML = '<p class="mut">Keine passende Karte gefunden. Versuche es mit besserem Licht oder suche per Name.</p>'; return; }
  box.innerHTML = '<p class="mut">Tippe auf die richtige Karte:</p>' + list.map((c, i) => `
    <button class="cand" data-i="${i}">
      <img loading="lazy" alt="" data-cid="${esc(c.id)}" src="${esc(img(c.image))}">
      <span class="grow"><b>${esc(c.name)}</b><br><span class="mut">${esc(c.setName)} · ${esc(c.localId)}${c.setTotal ? "/" + esc(c.setTotal) : ""}</span></span>
    </button>`).join("");
  fixImages(box);
  box.querySelectorAll(".cand").forEach((b) => b.onclick = () => openNew(list[+b.dataset.i].id));
}

/* ---------- Scan-Ablauf ---------- */
function status(t, busy) { $("scanStatus").innerHTML = (busy ? '<span class="spin"></span> ' : "") + esc(t); }
async function startCam() {
  if (stream) return;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment", width: { ideal: 1920 }, height: { ideal: 1440 } }, audio: false });
    $("video").srcObject = stream;
    status("");
  } catch (e) {
    $("camBox").classList.add("hidden");
    status("Kamera nicht verfügbar – nutze „Foto wählen“.");
  }
}
function stopCam() { if (stream) { stream.getTracks().forEach((t) => t.stop()); stream = null; } }
async function runScan(source) {
  $("btnShot").disabled = true;
  $("results").innerHTML = "";
  try {
    const { name, number } = await recognize(source);
    $("ocrOut").textContent = [name || "(kein Name)", number ? number.num + (number.total ? "/" + number.total : "") : "(keine Nummer)"].join(" · ");
    $("q").value = [name, number ? number.num + (number.total ? "/" + number.total : "") : ""].filter(Boolean).join(" ");
    status("Suche passende Karten…", true);
    const list = await findCandidates(name, number);
    status(list.length ? "" : "Nichts gefunden.");
    if (list.length && list[0].score >= 4.3 && (!list[1] || list[0].score - list[1].score > 0.8)) { status("Treffer!"); openNew(list[0].id); }
    renderCandidates(list);
  } catch (e) { status("Fehler: " + e.message); }
  $("btnShot").disabled = false;
}
$("btnShot").onclick = () => { const v = $("video"); if (stream && v.videoWidth) runScan(v); else $("fileIn").click(); };
$("fileIn").onchange = (e) => {
  const f = e.target.files[0]; if (!f) return;
  const im = new Image();
  im.onload = () => { runScan(im); URL.revokeObjectURL(im.src); };
  im.src = URL.createObjectURL(f);
  e.target.value = "";
};
$("searchForm").onsubmit = async (e) => {
  e.preventDefault();
  const q = $("q").value.trim(); if (!q) return;
  const number = parseNumber(q);
  const name = q.replace(/[A-Z]{0,3}\s?\d{1,3}\s*\/\s*[A-Z]{0,3}\s?\d{1,3}/i, "").trim();
  status("Suche…", true);
  const list = await findCandidates(name, number);
  status(""); renderCandidates(list);
};

/* ---------- Dialoge ---------- */
function openModal(html) { $("sheet").innerHTML = html; fixImages($("sheet")); $("modal").classList.remove("hidden"); }
function closeModal() { $("modal").classList.add("hidden"); $("sheet").innerHTML = ""; }
$("modal").onclick = (e) => { if (e.target.id === "modal") closeModal(); };
const cmLink = (name) => `https://www.cardmarket.com/de/Pokemon/Products/Search?searchString=${encodeURIComponent(name)}`;
function priceTable(card, variant) {
  const p = pickPrice(card, variant);
  if (!card?.pricing?.cardmarket) return '<p class="mut">Für diese Karte gibt es aktuell keine Cardmarket-Preise.</p>';
  return `<table class="prices">
    <tr><td>Trendpreis</td><td>${eur(p.trend)}</td></tr>
    <tr><td>Ø 7 Tage</td><td>${eur(p.avg7)}</td></tr>
    <tr><td>Ø 30 Tage</td><td>${eur(p.avg30)}</td></tr>
    <tr><td>Ab (niedrigster)</td><td>${eur(p.low)}</td></tr>
  </table><p class="mut">Cardmarket, Stand ${p.updated ? new Date(p.updated).toLocaleDateString("de-DE") : "unbekannt"}. Preise gelten für Near Mint, nicht nach Zustand oder Sprache getrennt.</p>`;
}
function ownerOptions(sel) {
  return ["Gemeinsam", ...members.map((m) => m.display_name)].map((o) => `<option ${o === sel ? "selected" : ""}>${esc(o)}</option>`).join("");
}
function editFields(e) {
  return `
    <label>Variante</label>
    <select id="eVar"><option value="normal" ${e.variant !== "holo" ? "selected" : ""}>Normal</option><option value="holo" ${e.variant === "holo" ? "selected" : ""}>Holo / Reverse Holo</option></select>
    <div class="row">
      <div class="grow"><label>Zustand</label><select id="eCond">${CONDS.map((c) => `<option ${c === (e.condition || "NM") ? "selected" : ""}>${c}</option>`).join("")}</select></div>
      <div class="grow"><label>Anzahl</label><input id="eQty" type="number" min="1" value="${esc(e.quantity || 1)}"></div>
    </div>
    <label>Gehört</label><select id="eOwner">${ownerOptions(e.owner || "Gemeinsam")}</select>
    <label>Notiz</label><input id="eNote" value="${esc(e.note || "")}">
    <label>Eigenes Foto (optional)</label><input id="ePhoto" type="file" accept="image/*">`;
}
async function openNew(id) {
  openModal('<p><span class="spin"></span> Lade Karte…</p>');
  const c = await getCard(id).catch(() => null);
  if (!c) { openModal('<p>Karte konnte nicht geladen werden.</p><button class="btn sec" id="x">Schließen</button>'); $("x").onclick = closeModal; return; }
  const draw = () => {
    const v = $("eVar")?.value || "normal";
    $("pt").innerHTML = priceTable(c, v);
  };
  openModal(`
    <img class="big" alt="" data-q="high" data-cid="${esc(c.id)}" src="${esc(img(c.image, "high"))}">
    <h2 style="margin:0">${esc(c.name)}</h2>
    <p class="mut" style="margin-top:2px">${esc(c.set?.name)} · ${esc(c.localId)}/${esc(c.set?.cardCount?.official ?? "?")} ${c.rarity ? "· " + esc(c.rarity) : ""}</p>
    <div id="pt"></div>
    <a class="btn sec small" href="${esc(cmLink(c.name))}" target="_blank" rel="noopener">Auf Cardmarket ansehen</a>
    ${editFields({})}
    <div class="row" style="margin-top:16px"><button class="btn grow" id="save">Zur Sammlung hinzufügen</button><button class="btn sec" id="x">Abbrechen</button></div>
    <div id="eMsg"></div>`);
  draw(); $("eVar").onchange = draw;
  $("x").onclick = closeModal;
  $("save").onclick = async () => {
    $("save").disabled = true;
    try {
      const v = $("eVar").value, p = pickPrice(c, v);
      const row = {
        tcgdex_id: c.id, name: c.name, set_name: c.set?.name, local_id: c.localId, set_total: c.set?.cardCount?.official ?? null,
        rarity: c.rarity || null, image: c.image || null, variant: v, condition: $("eCond").value,
        quantity: Math.max(1, parseInt($("eQty").value, 10) || 1), owner: $("eOwner").value, note: $("eNote").value || null,
        price_trend: p.trend, price_avg30: p.avg30, price_low: p.low, price_updated: p.updated, price_checked: new Date().toISOString()
      };
      const f = $("ePhoto").files[0];
      if (f) row.photo_path = await uploadPhoto(f);
      const { error } = await sb.from("collection").insert(row);
      if (error) throw error;
      closeModal(); status(`„${c.name}“ wurde hinzugefügt ✓`);
      $("results").innerHTML = "";
      loadColl();
    } catch (e) { $("eMsg").innerHTML = `<div class="msg">${esc(e.message)}</div>`; $("save").disabled = false; }
  };
}
async function openEntry(e) {
  let photoUrl = "";
  if (e.photo_path) { const { data } = await sb.storage.from("photos").createSignedUrl(e.photo_path, 3600); photoUrl = data?.signedUrl || ""; }
  openModal(`
    <img class="big" alt="" data-q="high" data-cid="${esc(e.tcgdex_id)}" src="${esc(img(e.image, "high"))}">
    <h2 style="margin:0">${esc(e.name)}</h2>
    <p class="mut" style="margin-top:2px">${esc(e.set_name)} · ${esc(e.local_id)}/${esc(e.set_total ?? "?")} ${e.rarity ? "· " + esc(e.rarity) : ""}</p>
    <table class="prices">
      <tr><td>Trendpreis (Stück)</td><td>${eur(e.price_trend)}</td></tr>
      <tr><td>Ø 30 Tage</td><td>${eur(e.price_avg30)}</td></tr>
      <tr><td>Ab</td><td>${eur(e.price_low)}</td></tr>
      <tr><td>Wert gesamt (×${esc(e.quantity)})</td><td>${eur((e.price_trend || 0) * e.quantity)}</td></tr>
    </table>
    <p class="mut">Zuletzt geprüft: ${e.price_checked ? new Date(e.price_checked).toLocaleString("de-DE") : "–"}</p>
    <div class="row"><a class="btn sec small" href="${esc(cmLink(e.name))}" target="_blank" rel="noopener">Cardmarket</a><button class="btn sec small" id="one">Preis aktualisieren</button></div>
    ${photoUrl ? `<img class="photo" alt="Eigenes Foto" src="${esc(photoUrl)}">` : ""}
    ${editFields(e)}
    <div class="row" style="margin-top:16px"><button class="btn grow" id="save">Speichern</button><button class="btn danger" id="del">Löschen</button><button class="btn sec" id="x">Schließen</button></div>
    <div id="eMsg"></div>`);
  $("x").onclick = closeModal;
  $("one").onclick = async () => { $("one").disabled = true; await refreshOne(e); closeModal(); loadColl(); };
  $("save").onclick = async () => {
    $("save").disabled = true;
    try {
      const upd = { variant: $("eVar").value, condition: $("eCond").value, quantity: Math.max(1, parseInt($("eQty").value, 10) || 1), owner: $("eOwner").value, note: $("eNote").value || null };
      const f = $("ePhoto").files[0];
      if (f) { upd.photo_path = await uploadPhoto(f); if (e.photo_path) await sb.storage.from("photos").remove([e.photo_path]); }
      const { error } = await sb.from("collection").update(upd).eq("id", e.id);
      if (error) throw error;
      if (upd.variant !== e.variant) await refreshOne({ ...e, ...upd });
      closeModal(); loadColl();
    } catch (err) { $("eMsg").innerHTML = `<div class="msg">${esc(err.message)}</div>`; $("save").disabled = false; }
  };
  $("del").onclick = async () => {
    if ($("del").dataset.sure !== "1") { $("del").dataset.sure = "1"; $("del").textContent = "Wirklich löschen?"; return; }
    if (e.photo_path) await sb.storage.from("photos").remove([e.photo_path]);
    await sb.from("collection").delete().eq("id", e.id);
    closeModal(); loadColl();
  };
}

/* ---------- Fotos ---------- */
async function uploadPhoto(file) {
  const bmp = await createImageBitmap(file);
  const s = Math.min(1, 1400 / Math.max(bmp.width, bmp.height));
  const c = document.createElement("canvas");
  c.width = Math.round(bmp.width * s); c.height = Math.round(bmp.height * s);
  c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
  const blob = await new Promise((r) => c.toBlob(r, "image/jpeg", 0.82));
  const path = `${crypto.randomUUID()}.jpg`;
  const { error } = await sb.storage.from("photos").upload(path, blob, { contentType: "image/jpeg" });
  if (error) throw error;
  return path;
}

/* ---------- Sammlung ---------- */
async function loadColl() {
  const { data, error } = await sb.from("collection").select("*").order("created_at", { ascending: false });
  if (error) { $("collList").innerHTML = `<div class="msg">${esc(error.message)}</div>`; return; }
  coll = data || [];
  renderColl();
}
function renderColl() {
  const t = norm($("fText").value), o = $("fOwner").value, s = $("fSort").value;
  let list = coll.filter((e) => (!t || norm(e.name + e.set_name).includes(t)) && (!o || e.owner === o));
  const val = (e) => (e.price_trend || 0) * e.quantity;
  list.sort(s === "value" ? (a, b) => val(b) - val(a) : s === "name" ? (a, b) => a.name.localeCompare(b.name, "de") : s === "set" ? (a, b) => (a.set_name || "").localeCompare(b.set_name || "", "de") || parseInt(a.local_id) - parseInt(b.local_id) : () => 0);
  $("sumVal").textContent = eur(list.reduce((a, e) => a + val(e), 0));
  $("sumCnt").textContent = list.reduce((a, e) => a + e.quantity, 0);
  $("collEmpty").classList.toggle("hidden", coll.length > 0);
  $("collList").innerHTML = list.map((e) => `
    <button class="tile" data-id="${esc(e.id)}">
      <img loading="lazy" alt="" data-cid="${esc(e.tcgdex_id)}" src="${esc(img(e.image))}">
      <b>${esc(e.name)}${e.quantity > 1 ? " ×" + esc(e.quantity) : ""}</b>
      <span class="mut" style="display:block;font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(e.set_name)} · ${esc(e.condition)}${e.variant === "holo" ? " · Holo" : ""}</span>
      <span class="p">${eur(e.price_trend)}</span>
    </button>`).join("");
  fixImages($("collList"));
  $("collList").querySelectorAll(".tile").forEach((b) => b.onclick = () => openEntry(coll.find((x) => x.id === b.dataset.id)));
}
["fText", "fOwner", "fSort"].forEach((id) => $(id).addEventListener("input", renderColl));

async function refreshOne(e) {
  const c = await getCard(e.tcgdex_id).catch(() => null);
  if (!c) return;
  const p = pickPrice(c, e.variant);
  await sb.from("collection").update({ price_trend: p.trend, price_avg30: p.avg30, price_low: p.low, price_updated: p.updated, price_checked: new Date().toISOString(), ...(!e.image && c.image ? { image: c.image } : {}) }).eq("id", e.id);
}
$("btnRefresh").onclick = async () => {
  const b = $("btnRefresh"); if (b.disabled) return; b.disabled = true;
  const ids = [...new Set(coll.map((e) => e.tcgdex_id))];
  let i = 0;
  for (const e of coll) { b.textContent = `${++i}/${coll.length}`; await refreshOne(e); await sleep(120); }
  b.textContent = "Preise ↻"; b.disabled = false;
  loadColl(); show("vColl");
  void ids;
};

/* ---------- Navigation & Login ---------- */
function show(v) {
  ["vScan", "vColl"].forEach((x) => $(x).classList.toggle("hidden", x !== v));
  document.querySelectorAll("nav button").forEach((b) => b.classList.toggle("on", b.dataset.v === v));
  if (v === "vScan") startCam(); else stopCam();
  try { localStorage.setItem("view", v); } catch {}
}
document.querySelectorAll("nav button").forEach((b) => b.onclick = () => show(b.dataset.v));

async function enter(session) {
  me = session?.user || null;
  const inApp = !!me;
  $("vLogin").classList.toggle("hidden", inApp);
  ["nav", "btnLogout", "btnRefresh"].forEach((id) => $(id).classList.toggle("hidden", !inApp));
  if (!inApp) { stopCam(); ["vScan", "vColl"].forEach((x) => $(x).classList.add("hidden")); return; }
  const { data, error } = await sb.from("members").select("user_id,display_name");
  if (error || !data?.length) {
    $("vLogin").classList.remove("hidden");
    $("loginMsg").innerHTML = '<div class="msg">Dieses Konto ist nicht freigeschaltet (fehlt in der Tabelle „members“).</div>';
    return;
  }
  members = data;
  $("fOwner").innerHTML = '<option value="">Alle</option>' + ownerOptions("").replace(/ selected/g, "");
  let v = "vScan"; try { v = localStorage.getItem("view") || v; } catch {}
  show(v); loadColl(); getSets().catch(() => {});
}
$("loginForm").onsubmit = async (e) => {
  e.preventDefault();
  $("loginMsg").innerHTML = "";
  const { error } = await sb.auth.signInWithPassword({ email: $("email").value.trim(), password: $("pw").value });
  if (error) $("loginMsg").innerHTML = `<div class="msg">Anmeldung fehlgeschlagen: ${esc(error.message)}</div>`;
};
$("btnLogout").onclick = () => sb.auth.signOut();
sb.auth.onAuthStateChange((ev, session) => { if (ev === "SIGNED_IN" || ev === "SIGNED_OUT" || ev === "INITIAL_SESSION") enter(session); });

// Live-Aktualisierung, wenn die andere Person eine Karte hinzufügt
sb.channel("coll").on("postgres_changes", { event: "*", schema: "public", table: "collection" }, () => { if (me) loadColl(); }).subscribe();
})();
