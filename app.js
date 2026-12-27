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
const isManual = (id) => String(id || "").startsWith("manual-");
const imgAttrs = (e, q = "low") => e?.image ? `data-cid="${esc(e.tcgdex_id)}" data-q="${q}" src="${esc(img(e.image, q))}"`
  : e?.photo_path ? `data-photo="${esc(e.photo_path)}" src=""` : `data-cid="${esc(e?.tcgdex_id || "")}" data-q="${q}" src=""`;
const photoUrlCache = {};
async function fillPhotos(root) {
  const els = [...root.querySelectorAll("img[data-photo]")].filter((x) => !x.getAttribute("src"));
  if (!els.length) return;
  const need = [...new Set(els.map((x) => x.dataset.photo).filter((p) => !photoUrlCache[p]))];
  if (need.length) { const { data } = await sb.storage.from("photos").createSignedUrls(need, 3600); (data || []).forEach((d) => { if (d.signedUrl) photoUrlCache[d.path] = d.signedUrl; }); }
  els.forEach((x) => { const u = photoUrlCache[x.dataset.photo]; if (u) x.src = u; });
}
function fixImages(root) {
  fillPhotos(root).catch(() => {});
  root.querySelectorAll("img[data-cid]").forEach(async (el) => {
    if (!el.dataset.cid || isManual(el.dataset.cid)) return;
    const q = el.dataset.q || "low";
    const tryEn = async () => { el.onerror = null; const u = await enImage(el.dataset.cid); if (u) el.src = img(u, q); };
    if (!el.getAttribute("src")) return tryEn();
    el.onerror = () => {
      const s = el.getAttribute("src");
      if (s.includes("/de/")) { el.onerror = tryEn; el.src = s.replace("/de/", "/en/"); } else tryEn();
    };
  });
}
const CONDS = [["M", "Mint – neuwertig"], ["NM", "Near Mint – nahezu neuwertig"], ["EX", "Excellent – sehr gut"], ["GD", "Good – gut"], ["LP", "Light Played – leicht bespielt"], ["PL", "Played – bespielt"], ["PO", "Poor – stark bespielt"]];
const REGIONS = [["Kanto", 1, 151], ["Johto", 152, 251], ["Hoenn", 252, 386], ["Sinnoh", 387, 493], ["Einall", 494, 649], ["Kalos", 650, 721], ["Alola", 722, 809], ["Galar", 810, 898], ["Hisui", 899, 905], ["Paldea", 906, 1025]];
let history = [], collTab = "sCards", scanLang = "";
const LANGS = ["DE", "EN", "FR", "IT", "ES", "PT", "NL", "JP", "KO", "ZH"];

let me = null, members = [], coll = [], setsCache = null, ocrWorker = null, stream = null;

/* ---------- TCGdex ---------- */
let apiActive = 0; const apiQueue = [];
async function api(path, lang = LANG) {
  if (apiActive >= 4) await new Promise((r) => apiQueue.push(r));
  apiActive++;
  try { return await apiRaw(path, lang); } finally { apiActive--; const n = apiQueue.shift(); if (n) n(); }
}
async function apiRaw(path, lang = LANG) {
  let r;
  try { r = await fetch(`${API}/${lang}/${path}`); } catch (e) { throw new Error("Netzwerk: " + e.message); }
  if (r.status === 404) return null;
  if (!r.ok) throw new Error("TCGdex " + r.status);
  return r.json();
}
async function getSets() {
  if (setsCache) return setsCache;
  try { const c = JSON.parse(localStorage.getItem("sets3_" + LANG) || "null"); if (c && Date.now() - c.t < 7 * 864e5) return (setsCache = c.d); } catch {}
  const [de, en] = await Promise.all([api("sets").catch(() => []), LANG === "en" ? [] : api("sets", "en").catch(() => [])]);
  setsCache = Object.fromEntries([...(en || []), ...(de || [])].map((s) => [s.id, s])); // deutsche Namen haben Vorrang
  if (de && de.length) { try { localStorage.setItem("sets3_" + LANG, JSON.stringify({ t: Date.now(), d: setsCache })); } catch {} }
  else setsCache = null; // beim nächsten Mal neu versuchen
  return Object.fromEntries([...(en || []), ...(de || [])].map((s) => [s.id, s]));
  return setsCache;
}
const setIdOf = (cardId) => cardId.slice(0, cardId.lastIndexOf("-"));

// Vollständige Karte + Cardmarket-Preise (Fallback auf englische Daten, falls die deutsche Antwort keine Preise hat)
async function getCard(id) {
  let c = await api("cards/" + encodeURIComponent(id)).catch(() => null);
  if (!c) { c = await api("cards/" + encodeURIComponent(id), "en"); if (c) c.langFallback = true; return c; }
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
  // Bei Fotos aus der Galerie: Karte füllt meist fast das ganze Bild
  const ratio = 63 / 88;
  let h = srcH * 0.96, w = h * ratio;
  if (w > srcW * 0.96) { w = srcW * 0.96; h = w / ratio; }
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
// Rechnet den sichtbaren Rahmen auf die echten Kamerapixel um (Video ist per object-fit:cover beschnitten)
function frameRegion(video) {
  const vw = video.videoWidth, vh = video.videoHeight;
  const box = video.getBoundingClientRect(), fr = document.querySelector(".frame").getBoundingClientRect();
  const sc = Math.max(box.width / vw, box.height / vh);
  const ox = (box.width - vw * sc) / 2, oy = (box.height - vh * sc) / 2;
  return { x: (fr.left - box.left - ox) / sc, y: (fr.top - box.top - oy) / sc, w: fr.width / sc, h: fr.height / sc };
}
function cardCanvas(source) {
  const isVideo = !!source.videoWidth;
  const W = source.videoWidth || source.naturalWidth || source.width;
  const H = source.videoHeight || source.naturalHeight || source.height;
  const r = isVideo ? frameRegion(source) : cardRegion(W, H);
  const c = document.createElement("canvas");
  c.width = Math.round(r.w); c.height = Math.round(r.h);
  c.getContext("2d").drawImage(source, r.x, r.y, r.w, r.h, 0, 0, c.width, c.height);
  return c;
}
async function recognize(source) {
  const full = typeof source === "object" && source.tagName === "CANVAS" && source.dataset.card ? source : cardCanvas(source);
  const r = { w: full.width, h: full.height };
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

/* ---------- KI-Erkennung (Google Gemini) ---------- */
let aiKey = null, alarmPct = 20;
async function loadSettings() {
  const { data } = await sb.from("app_settings").select("key,value");
  const m = Object.fromEntries((data || []).map((r) => [r.key, r.value]));
  aiKey = m.gemini_key || null;
  alarmPct = parseInt(m.alarm_pct, 10) || 20;
  aiModel = m.gemini_model || "gemini-2.5-flash-lite";
}
let aiModel = "gemini-2.5-flash-lite";
async function aiRecognize(canvas) {
  const s = Math.min(1, 900 / Math.max(canvas.width, canvas.height));
  const c = document.createElement("canvas");
  c.width = Math.round(canvas.width * s); c.height = Math.round(canvas.height * s);
  c.getContext("2d").drawImage(canvas, 0, 0, c.width, c.height);
  const b64 = c.toDataURL("image/jpeg", 0.85).split(",")[1];
  const prompt = `Das Foto zeigt eine Pokémon-Sammelkarte (meist deutsch). Lies die Karte genau ab und antworte NUR mit JSON:
{"name":"Kartenname genau wie aufgedruckt, ohne KP/Stufe","name_en":"englischer Name des Pokémon/der Karte","number":"Kartennummer links vom Schrägstrich, z. B. 136 oder TG05 oder SV045","total":"Zahl rechts vom Schrägstrich oder leer","set_code":"Set-Kürzel falls aufgedruckt (z. B. PAL, SVI) sonst leer","language":"Sprache des aufgedruckten Kartentexts als Kürzel: DE, EN, FR, IT, ES, PT, NL, JP, KO oder ZH"}`;
  // Modelle nacheinander probieren, jedes höchstens 12 s; bei Überlastung sofort zum nächsten
  const models = [...new Set([aiModel, "gemini-2.5-flash-lite", "gemini-2.5-flash", "gemini-flash-lite-latest"])];
  const body = JSON.stringify({ contents: [{ parts: [{ text: prompt }, { inline_data: { mime_type: "image/jpeg", data: b64 } }] }], generationConfig: { responseMimeType: "application/json", temperature: 0, thinkingConfig: { thinkingBudget: 0 } } });
  let r = null, lastErr = "";
  for (const m of models) {
    status(`KI erkennt die Karte (${m})…`, true);
    if (scanAbort?.signal.aborted) throw new Error("abgebrochen");
    const ctl = new AbortController(), to = setTimeout(() => ctl.abort(), 12000);
    scanAbort?.signal.addEventListener("abort", () => ctl.abort(), { once: true });
    try {
      r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(m)}:generateContent`, { method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": aiKey }, body, signal: ctl.signal });
      if (r.ok) { if (m !== aiModel) aiModel = m; break; }
      lastErr = `KI ${r.status} (${m})`;
      if (r.status === 400) { // manche Modelle kennen thinkingConfig nicht → ohne erneut
        const r2 = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(m)}:generateContent`, { method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": aiKey }, body: body.replace(',"thinkingConfig":{"thinkingBudget":0}', ""), signal: ctl.signal });
        if (r2.ok) { r = r2; aiModel = m; break; }
      }
      if (![503, 429, 404, 500].includes(r.status)) break;
    } catch (e) { lastErr = `KI Zeitüberschreitung (${m})`; r = null; }
    finally { clearTimeout(to); }
  }
  if (!r) throw new Error(lastErr);
  if (!r.ok) { const t = await r.text(); throw new Error(lastErr + ": " + t.slice(0, 160)); }
  const j = await r.json();
  const txt = j.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "{}";
  const o = JSON.parse(txt.replace(/^```json|```$/g, "").trim());
  const num = String(o.number || "").toUpperCase().replace(/\s/g, "");
  const tot = String(o.total || "").toUpperCase().replace(/\s/g, "");
  const lg = String(o.language || "").toUpperCase().slice(0, 2);
  return { lang: LANGS.includes(lg) ? lg : "", name: String(o.name || "").trim(), nameEn: String(o.name_en || "").trim(), number: num ? { num, total: tot || null } : null };
}
function openSettings() {
  openModal(`<h2 style="margin-top:0">Einstellungen <span class="mut" style="font-size:13px">Version 28</span></h2>
    <p class="mut">Für die KI-Erkennung wird ein kostenloser Google-Gemini-Schlüssel benötigt (aistudio.google.com → „Get API key“). Er wird in eurer geschützten Datenbank gespeichert und gilt für euch beide.</p>
    <label>Gemini API-Schlüssel</label><input id="sKey" type="password" autocomplete="off" placeholder="${aiKey ? "gespeichert – zum Ändern neu eingeben" : "AIza…"}">
    <label>Modell</label><input id="sModel" value="${esc(aiModel)}">
    <label>Preis-Alarm ab Abweichung (%)</label><input id="sAlarm" type="number" min="5" max="200" value="${esc(alarmPct)}">
    <h3 class="ph" style="margin-top:16px">Daten sichern</h3>
    <div class="row"><button class="btn sec small" id="expCsv">Sammlung als CSV (Excel)</button><button class="btn sec small" id="expJson">Komplett-Backup (JSON)</button></div>
    <p class="mut" style="font-size:13px">Das Backup enthält Sammlung, Verlauf und Binder (ohne Fotos). Am besten ab und zu speichern.</p>
    <div class="row" style="margin-top:14px"><button class="btn grow" id="sSave">Speichern</button><button class="btn sec" id="sTest">KI testen</button>${aiKey ? '<button class="btn danger" id="sDel">Schlüssel löschen</button>' : ""}<button class="btn sec" id="x">Schließen</button></div>
    <div id="sMsg"></div>`);
  $("x").onclick = closeModal;
  $("sTest").onclick = async () => {
    const key = $("sKey").value.trim() || aiKey, model = $("sModel").value.trim() || aiModel;
    if (!key) { $("sMsg").innerHTML = '<div class="msg">Kein Schlüssel eingetragen.</div>'; return; }
    $("sMsg").innerHTML = '<p class="mut"><span class="spin"></span> Teste…</p>';
    try {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, { method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": key }, body: JSON.stringify({ contents: [{ parts: [{ text: "Antworte nur mit: OK" }] }] }) });
      const t = await r.text();
      $("sMsg").innerHTML = r.ok ? '<div class="msg" style="background:rgba(31,138,76,.15)">KI funktioniert ✓</div>' : `<div class="msg">Fehler ${r.status}: ${esc(t.slice(0, 300))}</div>`;
    } catch (e) { $("sMsg").innerHTML = `<div class="msg">Keine Verbindung: ${esc(e.message)}</div>`; }
  };
  $("expCsv").onclick = exportCsv;
  $("expJson").onclick = exportJson;
  $("sSave").onclick = async () => {
    const rows = [{ key: "gemini_model", value: $("sModel").value.trim() || "gemini-flash-latest" }, { key: "alarm_pct", value: String(parseInt($("sAlarm").value, 10) || 20) }];
    if ($("sKey").value.trim()) rows.push({ key: "gemini_key", value: $("sKey").value.trim() });
    const { error } = await sb.from("app_settings").upsert(rows);
    if (error) { $("sMsg").innerHTML = `<div class="msg">${esc(error.message)}</div>`; return; }
    await loadSettings(); closeModal(); status(aiKey ? "KI-Erkennung aktiv ✓" : "");
  };
  if ($("sDel")) $("sDel").onclick = async () => { await sb.from("app_settings").delete().eq("key", "gemini_key"); await loadSettings(); closeModal(); };
}
$("btnSettings").onclick = openSettings;

const catOf = (c) => c.category || (c.energyType ? "Energy" : c.trainerType ? "Trainer" : c.hp ? "Pokemon" : null);
const dexTxt = (ids) => (ids && ids.length) ? " · " + ids.map((d) => "Pokédex #" + String(d).padStart(4, "0")).join(", ") : "";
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
let lastDiag = "";
async function findCandidates(name, number, nameEn = "") {
  const sets = await getSets();
  const found = new Map();
  const add = (arr, lang) => (arr || []).forEach((c) => { if (!found.has(c.id) || (lang === LANG && found.get(c.id)._lang !== LANG)) found.set(c.id, { ...c, _lang: lang }); });
  const jobs = [];
  const diag = { ok: 0, err: [] };
  const q = (path, lang) => jobs.push(api(path, lang).then((r) => { diag.ok++; add(r, lang); }).catch((e) => diag.err.push(`${lang}/${path.split("?")[0]}: ${e.message}`)));
  if (number?.num) {
    const raw = number.num, digits = raw.replace(/^[A-Z]+/, ""), pre = raw.slice(0, raw.length - digits.length);
    const variants = new Set([raw, pre + String(parseInt(digits, 10)), pre + digits.padStart(3, "0"), pre + digits.padStart(2, "0")]);
    for (const v of variants) { q("cards?localId=eq:" + encodeURIComponent(v), LANG); q("cards?localId=eq:" + encodeURIComponent(v), "en"); }
    q("cards?localId=" + encodeURIComponent(digits), "en"); // Sicherheitsnetz ohne eq:-Filter (enthält-Suche, wird unten gefiltert)
  }
  if (name && name.length >= 3) {
    q("cards?name=" + encodeURIComponent(name), LANG);
    const first = name.split(" ")[0];
    if (first.length >= 4 && first !== name) q("cards?name=" + encodeURIComponent(first), LANG);
  }
  if (name && name.length >= 3) q("cards?name=" + encodeURIComponent(name), "en"); // Name auch in englischen Daten
  if (nameEn && nameEn.length >= 3 && nameEn !== name) q("cards?name=" + encodeURIComponent(nameEn), "en");
  await Promise.all(jobs);
  lastDiag = `TCGdex: ${diag.ok} Antworten, ${found.size} Karten gefunden` + (diag.err.length ? `, ${diag.err.length} Fehler – ${diag.err[0]}` : "");
  const totalNum = number?.total && /^\d+$/.test(number.total) ? parseInt(number.total, 10) : null;
  const numDigits = number?.num ? parseInt(number.num.replace(/^[A-Z]+/, ""), 10) : null;
  const res = [...found.values()].map((c) => {
    const set = sets[setIdOf(c.id)];
    let score = (name || nameEn) ? Math.max(sim(name, c.name), sim(nameEn, c.name)) * 2 : 0;
    const lid = parseInt(String(c.localId).replace(/^[A-Z]+/i, ""), 10);
    if (numDigits != null && lid === numDigits) score += 1.5;
    if (totalNum && set?.cardCount?.official === totalNum) score += 1.5;
    return { ...c, setName: set?.name || setIdOf(c.id), setTotal: set?.cardCount?.official, score };
  }).filter((c) => c.score >= 1.5 || !number).sort((a, b) => b.score - a.score).slice(0, 15);
  // Treffer, die nur aus den englischen Daten kamen: deutschen Namen nachladen
  await Promise.all(res.map((c, i) => c._lang === LANG ? null : api("cards/" + encodeURIComponent(c.id)).then((d) => { if (d) res[i] = { ...c, name: d.name, image: d.image || c.image, setName: d.set?.name || c.setName, _lang: LANG }; }).catch(() => {})));
  return res;
}
function renderCandidates(list) {
  const box = $("results");
  if (!list.length) { box.innerHTML = '<p class="mut">Keine passende Karte gefunden. Versuche es mit besserem Licht oder suche per Name.</p><p class="mut" style="font-size:13px">' + esc(lastDiag) + "</p>"; return; }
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
let scanId = 0, scanAbort = null;
async function runScan(source) {
  const my = ++scanId; scanAbort = new AbortController();
  const gone = () => my !== scanId; // abgebrochen?
  $("btnShot").disabled = true;
  $("results").innerHTML = "";
  try {
    const card = cardCanvas(source); card.dataset.card = "1";
    let name = "", number = null, nameEn = "", how = "Texterkennung", aiErr = "", lang = "";
    if (!aiKey) await loadSettings().catch(() => {});
    if (gone()) return;
    if (aiKey) {
      try { status("KI erkennt die Karte…", true); ({ name, number, nameEn, lang } = await aiRecognize(card)); how = "KI"; }
      catch (e) { if (gone()) return; aiErr = e.message; status("KI-Fehler – nutze Texterkennung…", true); }
    } else aiErr = "kein Gemini-Schlüssel gespeichert (⚙)";
    if (gone()) return;
    if (!name && !number) { how = "Texterkennung"; ({ name, number } = await recognize(card)); }
    if (gone()) return;
    $("ocrOut").textContent = `[${how}] ` + [name || "(kein Name)", number ? number.num + (number.total ? "/" + number.total : "") : "(keine Nummer)"].join(" · ") + (aiErr ? " — KI: " + aiErr : "");
    $("q").value = [name, number ? number.num + (number.total ? "/" + number.total : "") : ""].filter(Boolean).join(" ");
    status("Suche passende Karten…", true);
    scanLang = lang || "DE";
    const list = await findCandidates(name, number, nameEn);
    if (gone()) return;
    status(list.length ? "" : "Nichts gefunden.");
    if (list.length && list[0].score >= 4.3 && (!list[1] || list[0].score - list[1].score > 0.8)) { status("Treffer!"); openNew(list[0].id); }
    renderCandidates(list);
  } catch (e) { if (!gone()) status("Fehler: " + e.message); }
  finally { if (!gone()) $("btnShot").disabled = false; }
}
$("btnCancel").onclick = () => {
  scanId++; if (scanAbort) scanAbort.abort();
  $("btnShot").disabled = false; $("results").innerHTML = ""; status("Abgebrochen.");
};
$("btnShot").onclick = () => { const v = $("video"); if (stream && v.videoWidth) runScan(v); else $("fileIn").click(); };
$("fileIn").onchange = (e) => {
  const f = e.target.files[0]; if (!f) return;
  const im = new Image();
  im.onload = () => { runScan(im); URL.revokeObjectURL(im.src); };
  im.src = URL.createObjectURL(f);
  e.target.value = "";
};
$("searchForm").onsubmit = async (e) => {
  e.preventDefault(); scanLang = "DE";
  const q = $("q").value.trim(); if (!q) return;
  const number = parseNumber(q);
  const name = q.replace(/[A-Z]{0,3}\s?\d{1,3}\s*\/\s*[A-Z]{0,3}\s?\d{1,3}/i, "").trim();
  status("Suche…", true);
  const list = await findCandidates(name, number);
  status(""); renderCandidates(list);
};

/* ---------- Dialoge ---------- */
/* Zurück-Geste/-Taste: geöffnete Karte schließen bzw. zum vorherigen Tab, statt die App zu beenden */
let curView = "vHome", pendingBack = false, wantPush = false;
const modalOpen = () => !$("modal").classList.contains("hidden");
function openModal(html) {
  const was = modalOpen();
  $("sheet").innerHTML = html; fixImages($("sheet")); $("modal").classList.remove("hidden");
  if (!was) { if (pendingBack) wantPush = true; else window.history.pushState({ m: 1, v: curView }, ""); }
}
function hideModal() { $("modal").classList.add("hidden"); $("sheet").innerHTML = ""; }
function closeModal() {
  if (!modalOpen()) return;
  hideModal();
  if (window.history.state?.m) { pendingBack = true; window.history.back(); }
}
window.addEventListener("popstate", (ev) => {
  if (pendingBack) { pendingBack = false; if (wantPush) { wantPush = false; window.history.pushState({ m: 1, v: curView }, ""); } return; }
  if (modalOpen()) { hideModal(); return; }                 // Zurück schließt die Karte
  const st = ev.state || {};
  if (st.base) { window.history.pushState({ v: "vHome" }, ""); if (curView !== "vHome") show("vHome", true); return; } // App nicht verlassen
  show(st.v || "vHome", true);
});
window.history.replaceState({ base: 1 }, "");
window.history.pushState({ v: "vHome" }, "");
// iPhone-Homescreen-App: Wisch vom linken Rand nach rechts = Zurück
if (navigator.standalone) {
  let sx = null, sy = 0;
  document.addEventListener("touchstart", (e) => { const t = e.touches[0]; sx = t.clientX < 28 ? t.clientX : null; sy = t.clientY; }, { passive: true });
  document.addEventListener("touchend", (e) => {
    if (sx == null) return;
    const t = e.changedTouches[0], dx = t.clientX - sx, dy = Math.abs(t.clientY - sy); sx = null;
    if (dx > 70 && dy < 60) { if (modalOpen()) closeModal(); else if (curView !== "vHome") window.history.back(); }
  }, { passive: true });
}
$("modal").onclick = (e) => { if (e.target.id === "modal") closeModal(); };
// Karte nach unten wegwischen statt Seite neu laden
(() => {
  const sh = $("sheet"); let y0 = null, dy = 0;
  sh.addEventListener("touchstart", (e) => { y0 = sh.scrollTop <= 0 ? e.touches[0].clientY : null; dy = 0; sh.style.transition = "none"; }, { passive: true });
  sh.addEventListener("touchmove", (e) => {
    if (y0 == null) return;
    dy = e.touches[0].clientY - y0;
    if (dy > 0 && sh.scrollTop <= 0) { e.preventDefault(); sh.style.transform = `translateY(${dy}px)`; } else { dy = 0; sh.style.transform = ""; }
  }, { passive: false });
  sh.addEventListener("touchend", () => {
    sh.style.transition = "transform .2s ease";
    if (dy > 110) { sh.style.transform = "translateY(100%)"; setTimeout(() => { closeModal(); sh.style.transform = ""; sh.style.transition = ""; }, 200); }
    else sh.style.transform = "";
    y0 = null; dy = 0;
  });
})();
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
      <div class="grow"><label>Zustand</label><select id="eCond">${CONDS.map(([c, t]) => `<option value="${c}" ${c === (e.condition || "NM") ? "selected" : ""}>${c} – ${t}</option>`).join("")}</select></div>
      <div class="grow"><label>Anzahl</label><input id="eQty" type="number" min="1" value="${esc(e.quantity || 1)}"></div>
    </div>
    <label>Sprache meiner Karte</label><select id="eLang">${LANGS.map((l) => `<option ${l === (e.language || scanLang || "DE") ? "selected" : ""}>${l}</option>`).join("")}</select>
    <label>Gehört</label><select id="eOwner">${ownerOptions(e.owner || "Gemeinsam")}</select>
    ${e.id && !(e.dex_ids || []).length && !/^(trainer|energ)/i.test(norm(e.category)) ? `<label>Pokédex-Nr. (fehlt bei TCGdex)</label><input id="eDex" type="number" min="1" max="1025" inputmode="numeric" placeholder="z. B. 25">` : ""}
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
    <p class="mut" style="margin-top:2px">${esc(c.set?.name)} · ${esc(c.localId)}/${esc(c.set?.cardCount?.official ?? "?")} ${c.rarity ? "· " + esc(c.rarity) : ""}${esc(dexTxt(c.dexId))}</p>
    ${(() => { const own = coll.filter((r) => r.tcgdex_id === c.id); const n = own.reduce((a, r) => a + r.quantity, 0); return n ? `<div class="msg" style="background:rgba(31,95,191,.12)">Schon ${n}× in der Sammlung (${esc(condShort(own))}). Gleiche Angaben werden zusammengezählt.</div>` : ""; })()}
    <div id="pt"></div>
    <a class="btn sec small" href="${esc(cmLink(c.name))}" target="_blank" rel="noopener">Auf Cardmarket ansehen</a>
    ${editFields({})}
    ${binders.length ? `<label>In Binder / Box legen</label><select id="eBinder"><option value="">– nicht einsortieren –</option>${binderOptions()}</select>` : ""}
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
        rarity: c.rarity || null, image: c.image || null, variant: v, dex_ids: c.dexId || [], category: catOf(c), condition: $("eCond").value,
        quantity: Math.max(1, parseInt($("eQty").value, 10) || 1), owner: $("eOwner").value, note: $("eNote").value || null, language: $("eLang").value,
        price_trend: p.trend, price_avg30: p.avg30, price_low: p.low, price_updated: p.updated, price_checked: new Date().toISOString()
      };
      const f = $("ePhoto").files[0];
      const same = !f && coll.find((r) => r.tcgdex_id === row.tcgdex_id && r.variant === row.variant && r.condition === row.condition && (r.language || "DE") === row.language && r.owner === row.owner);
      let error;
      let rowId = same?.id;
      if (same) ({ error } = await sb.from("collection").update({ quantity: same.quantity + row.quantity }).eq("id", same.id));
      else { if (f) row.photo_path = await uploadPhoto(f); let d; ({ data: d, error } = await sb.from("collection").insert(row).select("id").single()); rowId = d?.id; }
      if (!error && rowId && $("eBinder")?.value) await placeInBinder($("eBinder").value, rowId, Math.max(1, parseInt($("eQty").value, 10) || 1));
      if (error) throw error;
      closeModal(); status(`„${c.name}“ wurde hinzugefügt ✓`);
      $("results").innerHTML = "";
      await loadColl(); snapshot("add", c.name);
    } catch (e) { $("eMsg").innerHTML = `<div class="msg">${esc(e.message)}</div>`; $("save").disabled = false; }
  };
}
async function openEntry(e) {
  let photoUrl = "";
  if (e.photo_path) { const { data } = await sb.storage.from("photos").createSignedUrl(e.photo_path, 3600); photoUrl = data?.signedUrl || ""; }
  openModal(`
    <img class="big" alt="" ${imgAttrs(e, "high")}>
    <h2 style="margin:0">${esc(e.name)} <span class="lang inl ${e.language === "DE" || !e.language ? "" : "other"}">${esc(e.language || "DE")}</span></h2>
    <p class="mut" style="margin-top:2px">${esc(e.set_name)} · ${esc(e.local_id)}/${esc(e.set_total ?? "?")} ${e.rarity ? "· " + esc(e.rarity) : ""}${esc(dexTxt(e.dex_ids))}</p>
    <div style="display:flex;justify-content:flex-end;margin-bottom:-4px"><button class="btn sec small" id="pFixBtn" style="min-height:30px;font-size:13px;padding:0 10px">✎ Preis korrigieren</button></div>
    <div id="pFix" class="${e.price_lock ? "" : "hidden"}" style="background:var(--card);border:1px solid var(--line);border-radius:12px;padding:10px;margin:8px 0;font-size:14px">
      <div id="srcPrices" class="mut" style="margin-bottom:6px"><span class="spin"></span> Lade TCGdex-Preise…</div>
      <label style="display:flex;gap:8px;align-items:center;color:var(--ink);margin:4px 0"><input type="checkbox" id="pLock" style="width:auto;min-height:0" ${e.price_lock ? "checked" : ""}> Eigener Preis (wird nicht überschrieben)</label>
      <input id="pVal" type="number" step="0.01" min="0" inputmode="decimal" placeholder="€ pro Stück" value="${e.price_lock ? esc(e.price_trend ?? "") : ""}" ${e.price_lock ? "" : "disabled"}>
      <div class="mut" style="font-size:12px;margin-top:4px">Speichern unten nicht vergessen.</div>
    </div>
    <table class="prices">
      <tr><td>${e.price_lock ? "Eigener Preis (Stück)" : "Trendpreis (Stück)"}</td><td>${eur(e.price_trend)}</td></tr>
      <tr><td>Ø 30 Tage</td><td>${eur(e.price_avg30)}</td></tr>
      <tr><td>Ab</td><td>${eur(e.price_low)}</td></tr>
      <tr><td>Wert gesamt (×${esc(e.quantity)})</td><td>${eur((e.price_trend || 0) * e.quantity)}</td></tr>
      <tr><td>Zustandsbereinigt (${esc(e.condition)}, ${Math.round((COND_F[e.condition] ?? 1) * 100)} %)</td><td>${eur(adjOf(e))}</td></tr>
    </table>
    <p class="mut">Zuletzt geprüft: ${e.price_checked ? new Date(e.price_checked).toLocaleString("de-DE") : "–"}</p>

    <div class="row"><a class="btn sec small" href="${esc(cmLink(e.name))}" target="_blank" rel="noopener">Cardmarket</a><button class="btn sec small" id="one">Preis aktualisieren</button></div>
    ${photoUrl ? `<img class="photo" alt="Eigenes Foto" src="${esc(photoUrl)}">` : ""}
    ${binderInfo(e)}
    ${editFields(e)}
    <div class="row" style="margin-top:16px"><button class="btn grow" id="save">Speichern</button><button class="btn danger" id="del">Löschen</button><button class="btn sec" id="x">Schließen</button></div>
    <div id="eMsg"></div>`);
  $("x").onclick = closeModal;
  bindBinderInfo(e);
  $("pFixBtn").onclick = () => $("pFix").classList.toggle("hidden");
  $("pLock").onchange = () => { $("pVal").disabled = !$("pLock").checked; if ($("pLock").checked) $("pVal").focus(); };
  (isManual(e.tcgdex_id) ? Promise.resolve("manual") : getCard(e.tcgdex_id)).then((c) => {
    const el = $("srcPrices"); if (!el) return;
    if (c === "manual") { el.textContent = "Von Hand angelegt – Preis bitte selbst pflegen."; return; }
    const cm = c?.pricing?.cardmarket;
    if (!cm) { el.textContent = "TCGdex hat für diese Karte keine Cardmarket-Preise."; return; }
    const n = pickPrice(c, "normal"), h = pickPrice(c, "holo");
    el.innerHTML = `TCGdex/Cardmarket: <b>Normal ${eur(n.trend)}</b>${h.trend != null ? ` · <b>Holo/Reverse ${eur(h.trend)}</b>` : ""}`;
    ["normal", "holo"].forEach((v) => { const pr = pickPrice(c, v).trend; if (pr == null) return; const b = document.createElement("button"); b.className = "btn sec small"; b.style.margin = "6px 6px 0 0"; b.textContent = `${v === "holo" ? "Holo/Reverse" : "Normal"} übernehmen`; b.onclick = () => { $("pLock").checked = true; $("pVal").disabled = false; $("pVal").value = pr; }; el.appendChild(b); });
  }).catch(() => { const el = $("srcPrices"); if (el) el.textContent = "TCGdex nicht erreichbar."; });
  $("one").onclick = async () => { $("one").disabled = true; await refreshOne(e); closeModal(); loadColl(); };
  $("save").onclick = async () => {
    $("save").disabled = true;
    try {
      const lock = $("pLock").checked, pv = parseFloat(String($("pVal").value).replace(",", "."));
      if (lock && !(pv >= 0)) throw new Error("Bitte einen Preis eintragen.");
      const dx = $("eDex") ? parseInt($("eDex").value, 10) : NaN;
      const upd = { ...(dx > 0 ? { dex_ids: [dx] } : {}), price_lock: lock, ...(lock ? { price_prev: e.price_trend, price_trend: pv } : {}), variant: $("eVar").value, condition: $("eCond").value, quantity: Math.max(1, parseInt($("eQty").value, 10) || 1), owner: $("eOwner").value, note: $("eNote").value || null, language: $("eLang").value };
      const f = $("ePhoto").files[0];
      if (f) { upd.photo_path = await uploadPhoto(f); if (e.photo_path) await sb.storage.from("photos").remove([e.photo_path]); }
      const { error } = await sb.from("collection").update(upd).eq("id", e.id);
      if (error) throw error;
      if ((!lock && e.price_lock) || (!lock && upd.variant !== e.variant)) await refreshOne({ ...e, ...upd });
      closeModal(); loadColl();
    } catch (err) { $("eMsg").innerHTML = `<div class="msg">${esc(err.message)}</div>`; $("save").disabled = false; }
  };
  $("del").onclick = async () => {
    if ($("del").dataset.sure !== "1") { $("del").dataset.sure = "1"; $("del").textContent = "Wirklich löschen?"; return; }
    if (e.photo_path) await sb.storage.from("photos").remove([e.photo_path]);
    await sb.from("collection").delete().eq("id", e.id);
    closeModal(); await loadColl(); snapshot("del", e.name);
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
  await loadBinders();
  renderColl();
  checkOfficial().catch(() => {});
  if (!$("vValue").classList.contains("hidden")) renderValue();
  if (!$("vHome").classList.contains("hidden")) renderHome();
  if (collTab !== "sCards" && !$("vColl").classList.contains("hidden")) renderTab();
}
// Gleiche Karte (gleiche TCGdex-ID = gleiches Set + Nummer) wird zu einer Kachel zusammengefasst
function groupsOf(list) {
  const g = new Map();
  list.forEach((e) => { const x = g.get(e.tcgdex_id) || { id: e.tcgdex_id, rows: [], first: e }; x.rows.push(e); g.set(e.tcgdex_id, x); });
  return [...g.values()].map((x) => ({ ...x, qty: x.rows.reduce((a, r) => a + r.quantity, 0), value: x.rows.reduce((a, r) => a + (r.price_trend || 0) * r.quantity, 0), adj: x.rows.reduce((a, r) => a + adjOf(r), 0), newest: Math.max(...x.rows.map((r) => +new Date(r.created_at))) }));
}
const condShort = (rows) => { const m = {}; rows.forEach((r) => m[r.condition] = (m[r.condition] || 0) + r.quantity); return Object.entries(m).map(([c, n]) => n > 1 ? `${n}× ${c}` : c).join(", "); };
function renderColl() {
  renderManualHint();
  const t = norm($("fText").value), o = $("fOwner").value, s = $("fSort").value;
  const rows = coll.filter((e) => (!t || norm(e.name + e.set_name).includes(t)) && (!o || e.owner === o));
  const list = groupsOf(rows);
  const numOf = (e) => parseInt(String(e.local_id).replace(/^[A-Z]+/i, ""), 10) || 0;
  const dexOf = (e) => (e.dex_ids && e.dex_ids[0]) || 99999;
  list.sort(s === "num" ? (a, b) => numOf(a.first) - numOf(b.first) || (a.first.set_name || "").localeCompare(b.first.set_name || "", "de")
    : s === "dex" ? (a, b) => dexOf(a.first) - dexOf(b.first) || numOf(a.first) - numOf(b.first) :
    s === "value" ? (a, b) => b.value - a.value : s === "name" ? (a, b) => a.first.name.localeCompare(b.first.name, "de") : s === "set" ? (a, b) => (a.first.set_name || "").localeCompare(b.first.set_name || "", "de") || parseInt(a.first.local_id) - parseInt(b.first.local_id) : (a, b) => b.newest - a.newest);
  $("sumVal").textContent = eur(list.reduce((a, g) => a + g.value, 0));
  $("sumAdj").textContent = "Zustandsbereinigt: " + eur(rows.reduce((a, e) => a + adjOf(e), 0));
  $("sumCnt").textContent = list.reduce((a, g) => a + g.qty, 0);
  $("collEmpty").classList.toggle("hidden", coll.length > 0);
  $("collList").innerHTML = list.map((g) => {
    const e = g.first, langs = [...new Set(g.rows.map((r) => r.language || "DE"))];
    return `
    <button class="tile" data-g="${esc(g.id)}">
      <span class="lang ${langs.length === 1 && langs[0] === "DE" ? "" : "other"}">${esc(langs.join("/"))}</span>
      ${g.qty > 1 ? `<span class="qty">×${g.qty}</span>` : ""}
      <img loading="lazy" alt="" ${imgAttrs(e)}>
      <b>${esc(e.name)}</b>
      <span class="mut" style="display:block;font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(e.set_name)} · ${esc(condShort(g.rows))}</span>
      <span class="p">${eur(g.value)}${g.rows.some((r) => r.price_lock) ? ' <span class="mut" style="font-weight:400">✎</span>' : ""}</span>
      ${Math.abs(g.adj - g.value) > 0.004 ? `<span class="mut" style="display:block;font-size:12px">bereinigt ${eur(g.adj)}</span>` : ""}
    </button>`;
  }).join("");
  fixImages($("collList"));
  $("collList").querySelectorAll(".tile").forEach((b) => b.onclick = () => openGroup(b.dataset.g));
}
function openGroup(tid) {
  const rows = coll.filter((r) => r.tcgdex_id === tid);
  if (!rows.length) return closeModal();
  if (rows.length === 1 && rows[0].quantity === 1) return openEntry(rows[0]);
  const e = rows[0], qty = rows.reduce((a, r) => a + r.quantity, 0), val = rows.reduce((a, r) => a + (r.price_trend || 0) * r.quantity, 0);
  const label = (c) => (CONDS.find(([k]) => k === c) || [c, ""])[1];
  openModal(`
    <img class="big" alt="" ${imgAttrs(e, "high")}>
    <h2 style="margin:0">${esc(e.name)}</h2>
    <p class="mut" style="margin-top:2px">${esc(e.set_name)} · ${esc(e.local_id)}/${esc(e.set_total ?? "?")}${esc(dexTxt(e.dex_ids))} · ${qty} Stück · ${eur(val)} · bereinigt ${eur(rows.reduce((a, r) => a + adjOf(r), 0))}</p>
    <h3 class="ph" style="margin-top:14px">Deine Exemplare</h3>
    ${rows.map((r) => `
      <div class="li">
        <span class="lang inl ${(r.language || "DE") === "DE" ? "" : "other"}">${esc(r.language || "DE")}</span>
        <button class="grow" data-edit="${esc(r.id)}" style="background:none;border:0;padding:0;text-align:left;color:inherit">
          <b>${esc(r.condition)}</b> <span class="mut">${esc(label(r.condition))}</span><br>
          <span class="mut">${r.variant === "holo" ? "Holo · " : ""}${esc(r.owner)} · ${eur(r.price_trend)}/Stk. → ${eur((r.price_trend || 0) * (COND_F[r.condition] ?? 1))} (${Math.round((COND_F[r.condition] ?? 1) * 100)} %)${r.photo_path ? " · 📷" : ""}</span>
        </button>
        <div class="row" style="flex-wrap:nowrap;gap:4px">
          <button class="btn sec small" data-minus="${esc(r.id)}" aria-label="weniger">−</button>
          <b style="min-width:22px;text-align:center">${esc(r.quantity)}</b>
          <button class="btn sec small" data-plus="${esc(r.id)}" aria-label="mehr">+</button>
        </div>
      </div>`).join("")}
    <p class="mut">Tippe auf ein Exemplar, um Zustand, Sprache oder Foto zu ändern.</p>
    <div class="row" style="margin-top:12px"><button class="btn grow" id="gAdd">Weiteres Exemplar hinzufügen</button><button class="btn sec" id="x">Schließen</button></div>`);
  $("x").onclick = closeModal;
  $("gAdd").onclick = () => openNew(tid);
  $("sheet").querySelectorAll("[data-edit]").forEach((b) => b.onclick = () => openEntry(coll.find((r) => r.id === b.dataset.edit)));
  const change = async (id, d) => {
    const r = coll.find((x) => x.id === id); const n = r.quantity + d;
    if (n <= 0) { if (r.photo_path) await sb.storage.from("photos").remove([r.photo_path]); await sb.from("collection").delete().eq("id", id); }
    else await sb.from("collection").update({ quantity: n }).eq("id", id);
    await loadColl(); snapshot(d > 0 ? "add" : "del", r.name); openGroup(tid);
  };
  $("sheet").querySelectorAll("[data-plus]").forEach((b) => b.onclick = () => change(b.dataset.plus, 1));
  $("sheet").querySelectorAll("[data-minus]").forEach((b) => b.onclick = () => change(b.dataset.minus, -1));
}
["fText", "fOwner", "fSort"].forEach((id) => $(id).addEventListener("input", renderColl));

async function refreshOne(e) {
  if (isManual(e.tcgdex_id)) return;
  const c = await getCard(e.tcgdex_id).catch(() => null);
  if (!c) return;
  const p = pickPrice(c, e.variant);
  const meta = { price_checked: new Date().toISOString(), ...(c.dexId?.length || !(e.dex_ids || []).length ? { dex_ids: c.dexId || [] } : {}), category: catOf(c), ...(!e.image && c.image ? { image: c.image } : {}) };
  if (e.price_lock) { await sb.from("collection").update(meta).eq("id", e.id); return; } // eigener Preis bleibt
  await sb.from("collection").update({ price_prev: e.price_trend, price_trend: p.trend, price_avg30: p.avg30, price_low: p.low, price_updated: p.updated, price_checked: new Date().toISOString(), ...(c.dexId?.length || !(e.dex_ids || []).length ? { dex_ids: c.dexId || [] } : {}), category: catOf(c), ...(!e.image && c.image ? { image: c.image } : {}) }).eq("id", e.id);
}
$("btnRefresh").onclick = async () => {
  const b = $("btnRefresh"); if (b.disabled) return; b.disabled = true;
  const ids = [...new Set(coll.map((e) => e.tcgdex_id))];
  let i = 0;
  for (const e of coll) { b.textContent = `${++i}/${coll.length}`; await refreshOne(e); await sleep(120); }
  b.textContent = "Preise ↻"; b.disabled = false;
  await loadColl(); await snapshot("refresh"); show("vValue");
  void ids;
};

/* ---------- Wert-Verlauf ---------- */
const COND_F = { M: 1, NM: 1, EX: 0.8, GD: 0.5, LP: 0.35, PL: 0.2, PO: 0.1 };
const adjOf = (e) => (e.price_trend || 0) * e.quantity * (COND_F[e.condition] ?? 1);
const totalAdj = () => coll.reduce((a, e) => a + adjOf(e), 0);
const totalValue = () => coll.reduce((a, e) => a + (e.price_trend || 0) * e.quantity, 0);
const totalCards = () => coll.reduce((a, e) => a + e.quantity, 0);
async function snapshot(kind, note = null) {
  await sb.from("value_history").insert({ kind, note, total: Math.round(totalValue() * 100) / 100, cards: totalCards() });
  if (!$("vValue").classList.contains("hidden")) loadHistory();
}
async function loadHistory() {
  const { data } = await sb.from("value_history").select("*").order("taken_at", { ascending: true }).limit(2000);
  history = data || [];
  renderValue(); renderHome();
}
const fmtD = (d) => new Date(d).toLocaleDateString("de-DE", { day: "2-digit", month: "2-digit", year: "2-digit" });
const fmtDT = (d) => new Date(d).toLocaleString("de-DE", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
const dayKey = (d) => { const x = new Date(d); return `${x.getFullYear()}-${x.getMonth() + 1}-${x.getDate()}`; };
function renderValue() {
  $("vSum").textContent = eur(totalValue());
  $("vAdj").textContent = "Zustandsbereinigt: " + eur(totalAdj());
  $("vCnt").textContent = totalCards();
  const refs = history.filter((h) => h.kind === "refresh");
  $("vUpd").textContent = refs.length ? " · Preise vom " + fmtDT(refs[refs.length - 1].taken_at) : " · Preise noch nie komplett aktualisiert";
  if (refs.length >= 2) {
    const d = refs[refs.length - 1].total - refs[refs.length - 2].total;
    $("vDelta").textContent = ` ${d >= 0 ? "▲" : "▼"} ${eur(Math.abs(d))} seit letzter Aktualisierung`;
  } else $("vDelta").textContent = "";
  // Verlauf
  const lab = { refresh: "Preise aktualisiert", add: "Hinzugefügt", del: "Entfernt" };
  $("histList").innerHTML = history.length ? history.slice().reverse().slice(0, 5).map((h) => `
    <div class="li"><span><b>${esc(lab[h.kind] || h.kind)}</b>${h.note ? " · " + esc(h.note) : ""}<br><span class="mut">${esc(fmtDT(h.taken_at))} · ${esc(h.cards)} Karten</span></span><span class="v">${eur(h.total)}</span></div>`).join("")
    : '<p class="mut">Noch kein Verlauf. Er beginnt mit der nächsten hinzugefügten Karte oder „Preise ↻“.</p>';
  // Top-Liste
  const top = coll.filter((e) => (e.price_trend || 0) >= 10).sort((a, b) => b.price_trend - a.price_trend);
  $("topList").innerHTML = top.length ? top.map((e) => `
    <button class="li" data-id="${esc(e.id)}"><img alt="" ${imgAttrs(e)}>
      <span><b>${esc(e.name)}</b>${e.quantity > 1 ? " ×" + esc(e.quantity) : ""}<br><span class="mut">${esc(e.set_name)} · ${esc(e.local_id)} · ${esc(e.condition)}</span></span>
      <span class="v">${eur(e.price_trend)}</span></button>`).join("") : '<p class="mut">Noch keine Karte über 10 €.</p>';
  fixImages($("topList"));
  $("topList").querySelectorAll(".li").forEach((b) => b.onclick = () => openEntry(coll.find((x) => x.id === b.dataset.id)));
  drawChart();
}
function drawChart() {
  const svg = $("chart"), W = svg.clientWidth, H = svg.clientHeight;
  if (!W) return;
  if (history.length < 1) { svg.innerHTML = `<text x="${W / 2}" y="${H / 2}" text-anchor="middle" fill="currentColor" opacity=".5" font-size="14">Noch keine Daten</text>`; return; }
  const pad = { l: 52, r: 10, t: 10, b: 26 };
  const now = Date.now();
  const t0 = Math.min(new Date(history[0].taken_at).getTime(), now - 864e5), t1 = now;
  const maxV = Math.max(1, ...history.map((h) => +h.total)) * 1.1;
  const x = (t) => pad.l + (t - t0) / (t1 - t0 || 1) * (W - pad.l - pad.r);
  const y = (v) => pad.t + (1 - v / maxV) * (H - pad.t - pad.b);
  // neue Karten je Tag (aus der Sammlung)
  const perDay = {};
  coll.forEach((e) => { const k = dayKey(e.created_at); perDay[k] = (perDay[k] || 0) + e.quantity; });
  const maxN = Math.max(1, ...Object.values(perDay));
  const bw = Math.max(3, Math.min(14, (W - pad.l - pad.r) / Math.max(10, (t1 - t0) / 864e5) * 0.7));
  const bars = Object.entries(perDay).map(([k, n]) => {
    const [Y, M, D] = k.split("-").map(Number); const t = new Date(Y, M - 1, D, 12).getTime();
    if (t < t0) return "";
    const h = n / maxN * (H - pad.t - pad.b) * 0.35;
    return `<rect x="${x(t) - bw / 2}" y="${H - pad.b - h}" width="${bw}" height="${h}" fill="currentColor" opacity=".18"><title>${n} Karten am ${fmtD(t)}</title></rect>`;
  }).join("");
  const pts = history.map((h) => [x(new Date(h.taken_at).getTime()), y(+h.total), h]);
  const line = pts.map((p, i) => (i ? "L" : "M") + p[0].toFixed(1) + " " + p[1].toFixed(1)).join(" ");
  const ticks = [0, 0.5, 1].map((f) => { const v = maxV / 1.1 * f; return `<line x1="${pad.l}" x2="${W - pad.r}" y1="${y(v)}" y2="${y(v)}" stroke="currentColor" opacity=".1"/><text x="${pad.l - 6}" y="${y(v) + 4}" text-anchor="end" font-size="11" fill="currentColor" opacity=".6">${Math.round(v)} €</text>`; }).join("");
  const xl = `<text x="${pad.l}" y="${H - 6}" font-size="11" fill="currentColor" opacity=".6">${fmtD(t0)}</text><text x="${W - pad.r}" y="${H - 6}" text-anchor="end" font-size="11" fill="currentColor" opacity=".6">heute</text>`;
  const dots = pts.map((p, i) => p[2].kind === "del" ? "" : `<circle data-i="${i}" cx="${p[0]}" cy="${p[1]}" r="${p[2].kind === "refresh" ? 5 : 3.5}" fill="${p[2].kind === "refresh" ? "var(--red)" : "var(--ok)"}" stroke="var(--card)" stroke-width="1.5"/>`).join("");
  svg.innerHTML = ticks + bars + `<path d="${line}" fill="none" stroke="var(--red)" stroke-width="2.5" stroke-linejoin="round"/>` + dots + xl;
  svg.querySelectorAll("circle").forEach((c) => c.onclick = () => {
    const h = history[+c.dataset.i];
    $("chartTip").textContent = `${fmtDT(h.taken_at)} · ${h.kind === "refresh" ? "Preise aktualisiert" : "Hinzugefügt: " + (h.note || "")} · ${eur(h.total)} · ${h.cards} Karten`;
  });
}
const chartRO = new ResizeObserver(() => drawChart()); chartRO.observe($("chartBox"));

/* ---------- Start ---------- */
const memberName = (id) => members.find((m) => m.user_id === id)?.display_name || "";
function miniCard(e, sub) {
  return `<button data-id="${esc(e.id)}"><img loading="lazy" alt="" ${imgAttrs(e)}><b>${esc(e.name)}</b><span class="mut" style="font-size:12px">${sub}</span></button>`;
}
function bindOpen(root) { fixImages(root); root.querySelectorAll("[data-id]").forEach((b) => b.onclick = () => openEntry(coll.find((x) => x.id === b.dataset.id))); }
function renderHome() {
  if ($("vHome").classList.contains("hidden")) return;
  $("hSum").textContent = eur(totalValue());
  $("hAdj").textContent = "Zustandsbereinigt: " + eur(totalAdj());
  $("hCnt").textContent = `· ${totalCards()} Karten`;
  const refs = history.filter((h) => h.kind === "refresh");
  if (refs.length >= 2) {
    const d = refs[refs.length - 1].total - refs[refs.length - 2].total;
    $("hDelta").innerHTML = `<span class="${d >= 0 ? "up" : "down"}">${d >= 0 ? "▲" : "▼"} ${esc(eur(Math.abs(d)))}</span> seit letzter Aktualisierung`;
  } else $("hDelta").textContent = "";
  // Mini-Graph
  const sv = $("spark"), W = sv.clientWidth || 300, H = 56, pts = history.map((h) => +h.total);
  if (pts.length >= 2) {
    const mx = Math.max(...pts), mn = Math.min(...pts), rg = mx - mn || 1;
    const d = pts.map((v, i) => `${i ? "L" : "M"}${(i / (pts.length - 1) * W).toFixed(1)} ${(H - 4 - (v - mn) / rg * (H - 8)).toFixed(1)}`).join(" ");
    sv.setAttribute("viewBox", `0 0 ${W} ${H}`);
    sv.innerHTML = `<path d="${d} L${W} ${H} L0 ${H}Z" fill="var(--red)" opacity=".12"/><path d="${d}" fill="none" stroke="var(--red)" stroke-width="2.5" vector-effect="non-scaling-stroke"/>`;
  } else sv.innerHTML = "";
  // Preis-Alarm: aktueller Trend weicht stark vom 30-Tage-Schnitt ab
  const al = coll.filter((e) => !e.price_lock && e.price_trend > 0 && e.price_avg30 > 0)
    .map((e) => ({ e, pct: (e.price_trend - e.price_avg30) / e.price_avg30 * 100 }))
    .filter((x) => Math.abs(x.pct) >= alarmPct && Math.abs(x.e.price_trend - x.e.price_avg30) >= 0.5)
    .sort((a, b) => Math.abs(b.pct) - Math.abs(a.pct));
  const seen = new Set(), alU = al.filter((x) => !seen.has(x.e.tcgdex_id) && seen.add(x.e.tcgdex_id)).slice(0, 8);
  $("hAlarmBox").classList.toggle("hidden", !alU.length);
  $("hAlarm").innerHTML = alU.map(({ e, pct }) => `<button class="li" data-id="${esc(e.id)}"><img alt="" ${imgAttrs(e)}><span><b>${esc(e.name)}</b><br><span class="mut">Ø 30 Tage ${eur(e.price_avg30)} → jetzt ${eur(e.price_trend)}</span></span><span class="v ${pct > 0 ? "up" : "down"}">${pct > 0 ? "▲ +" : "▼ "}${Math.round(pct)} %</span></button>`).join("");
  bindOpen($("hAlarm"));
  $("hAlarmCnt").textContent = alU.length;
  $("hAlarmTgl").onclick = () => { const o = $("hAlarm").classList.toggle("hidden"); $("hAlarmArrow").textContent = o ? "▾" : "▴"; };
  // Karte des Tages
  if (coll.length) {
    const t = new Date(), seed = t.getFullYear() * 400 + t.getMonth() * 32 + t.getDate();
    const e = coll[(seed * 2654435761 >>> 0) % coll.length];
    $("hDay").innerHTML = `<button class="day" data-id="${esc(e.id)}"><img alt="" ${imgAttrs(e, "high")}><span><b style="font-size:19px">${esc(e.name)}</b><br><span class="mut">${esc(e.set_name)} · ${esc(e.local_id)}${e.set_total ? "/" + esc(e.set_total) : ""}</span><br><span class="mut">${esc(e.language || "DE")} · ${esc(e.condition)} · ${esc(e.owner)}</span><br><b class="up">${eur(e.price_trend)}</b></span></button>`;
    bindOpen($("hDay"));
  } else $("hDay").innerHTML = '<p class="mut">Scanne deine erste Karte!</p>';
  // Zuletzt hinzugefügt
  const recent = coll.slice().sort((a, b) => new Date(b.created_at) - new Date(a.created_at)).slice(0, 6);
  $("hRecent").innerHTML = recent.map((e) => miniCard(e, `${esc(memberName(e.added_by) || e.owner)} · ${esc(fmtD(e.created_at))}`)).join("") || '<p class="mut">Noch nichts.</p>';
  bindOpen($("hRecent"));
  // Gewinner & Verlierer
  const mv = coll.filter((e) => e.price_prev != null && e.price_trend != null && e.price_trend !== +e.price_prev).map((e) => ({ e, d: e.price_trend - e.price_prev }));
  const up = mv.filter((x) => x.d > 0).sort((a, b) => b.d - a.d).slice(0, 3), dn = mv.filter((x) => x.d < 0).sort((a, b) => a.d - b.d).slice(0, 3);
  const row = ({ e, d }) => `<button class="li" data-id="${esc(e.id)}"><img alt="" ${imgAttrs(e)}><span><b>${esc(e.name)}</b><br><span class="mut">${eur(e.price_prev)} → ${eur(e.price_trend)}</span></span><span class="v ${d > 0 ? "up" : "down"}">${d > 0 ? "+" : "−"}${eur(Math.abs(d))}</span></button>`;
  $("hMovers").innerHTML = mv.length ? up.map(row).join("") + dn.map(row).join("") : '<p class="mut">Erscheint nach der nächsten Preisaktualisierung („Preise ↻“).</p>';
  bindOpen($("hMovers"));
  // Top 3
  const top = coll.filter((e) => e.price_trend).sort((a, b) => b.price_trend - a.price_trend).slice(0, 3);
  $("hTop").innerHTML = top.map((e, i) => `<button class="li" data-id="${esc(e.id)}"><b style="width:20px">${i + 1}.</b><img alt="" ${imgAttrs(e)}><span><b>${esc(e.name)}</b><br><span class="mut">${esc(e.set_name)}</span></span><span class="v">${eur(e.price_trend)}</span></button>`).join("") || '<p class="mut">Noch keine Preise.</p>';
  bindOpen($("hTop"));
}
$("hToValue").onclick = () => show("vValue");

/* ---------- Sammlung: Sets & Pokédex ---------- */
document.querySelectorAll("#seg button").forEach((b) => b.onclick = () => {
  collTab = b.dataset.s;
  document.querySelectorAll("#seg button").forEach((x) => x.classList.toggle("on", x === b));
  ["sCards", "sSets", "sDex", "sBind"].forEach((id) => $(id).classList.toggle("hidden", id !== collTab));
  renderTab();
});
function renderTab() { if (collTab === "sSets") renderSets(); else if (collTab === "sDex") renderDex(); else if (collTab === "sBind") renderBinders(); }
const setDetail = {};
async function renderSets() {
  const sets = await getSets().catch(() => ({}));
  const by = {};
  coll.forEach((e) => { if (isManual(e.tcgdex_id)) return; const id = setIdOf(e.tcgdex_id); (by[id] = by[id] || { ids: new Set(), cards: 0, value: 0 }); by[id].ids.add(e.tcgdex_id); by[id].cards += e.quantity; by[id].value += (e.price_trend || 0) * e.quantity; });
  const list = Object.entries(by).map(([id, d]) => ({ id, ...d, name: sets[id]?.name || id, total: sets[id]?.cardCount?.total, official: sets[id]?.cardCount?.official }))
    .sort((a, b) => b.ids.size / (b.total || 999) - a.ids.size / (a.total || 999));
  $("sSets").innerHTML = list.length ? '<p class="mut">Verschiedene Karten je Set. Tippe auf ein Set, um fehlende Karten zu sehen.</p>' + list.map((s) => `
    <div class="grp" data-id="${esc(s.id)}" role="button" tabindex="0">
      <div class="h"><b>${esc(s.name)}</b><span>${s.ids.size} / ${esc(s.total ?? "?")}</span></div>
      <div class="bar"><i style="width:${s.total ? Math.min(100, s.ids.size / s.total * 100) : 0}%"></i></div>
      <div class="mut" style="margin-top:4px">${s.cards} Karten insgesamt · Wert ${eur(s.value)}${s.official && s.total !== s.official ? ` · offiziell ${s.official}, mit Geheimkarten ${s.total}` : ""}</div>
      <div class="det"></div>
    </div>`).join("") : '<p class="mut">Noch keine Karten.</p>';
  $("sSets").querySelectorAll(".grp").forEach((g) => g.onclick = (ev) => { if (ev.target.closest(".mini")) return; toggleSet(g, by[g.dataset.id].ids); });
}
async function toggleSet(g, owned) {
  const det = g.querySelector(".det");
  if (det.innerHTML) { det.innerHTML = ""; return; }
  det.innerHTML = '<p class="mut"><span class="spin"></span> Lade Set…</p>';
  try {
    const s = setDetail[g.dataset.id] || (setDetail[g.dataset.id] = await api("sets/" + encodeURIComponent(g.dataset.id)));
    const cards = s?.cards || [];
    const miss = cards.filter((c) => !owned.has(c.id)).length;
    det.innerHTML = `<div class="mut" style="margin-top:8px">${miss} fehlen · <label style="display:inline;margin:0"><input type="checkbox" class="onlyMiss" style="width:auto;min-height:0"> nur fehlende</label></div><div class="mini">` +
      cards.map((c) => `<div class="${owned.has(c.id) ? "" : "no"}" data-own="${owned.has(c.id) ? 1 : 0}"><img loading="lazy" alt="" data-cid="${esc(c.id)}" src="${esc(img(c.image))}">${esc(c.localId)}</div>`).join("") + "</div>";
    fixImages(det);
    det.querySelector(".onlyMiss").onchange = (ev) => det.querySelectorAll(".mini > div").forEach((d) => d.style.display = ev.target.checked && d.dataset.own === "1" ? "none" : "");
    det.querySelector("label").onclick = (ev) => ev.stopPropagation();
  } catch { det.innerHTML = '<p class="mut">Set konnte nicht geladen werden.</p>'; }
}
// Ein Beispielbild je Pokédex-Nummer (für Pokémon, die ihr noch nicht habt), dauerhaft zwischengespeichert
let dexCache = {};
try { dexCache = JSON.parse(localStorage.getItem("dexImg1") || "{}"); } catch {}
async function dexSample(d) {
  if (dexCache[d] !== undefined) return dexCache[d];
  let pick = null;
  for (const lang of [LANG, "en"]) {
    const r = await api("dex-ids/" + d, lang).catch(() => null);
    const cards = (Array.isArray(r) ? r : r?.cards) || [];
    const c = cards.filter((x) => x.image).pop(); // neueste Karte mit Bild
    if (c) { pick = { image: c.image, name: lang === LANG ? c.name : (cards.find((x) => x.name)?.name || c.name), id: c.id }; break; }
    if (!pick && cards[0]?.name && lang === LANG) pick = { image: null, name: cards[0].name, id: cards[0].id };
  }
  dexCache[d] = pick;
  try { localStorage.setItem("dexImg1", JSON.stringify(dexCache)); } catch {}
  return pick;
}
let dexQuery = "";
async function dexSearch(q, species) {
  const box = $("dexRes");
  if (!q) { box.innerHTML = ""; return; }
  box.innerHTML = '<p class="mut"><span class="spin"></span> Suche…</p>';
  let ids = [];
  const n = parseInt(q.replace(/^#/, ""), 10);
  if (/^#?\d+$/.test(q)) ids = [n];
  else {
    // 1) in der eigenen Sammlung, 2) bekannte Namen im Zwischenspeicher, 3) bei TCGdex nachschlagen
    const nq = norm(q);
    coll.forEach((e) => { if (norm(e.name).includes(nq)) (e.dex_ids || []).forEach((d) => ids.push(d)); });
    Object.entries(dexCache).forEach(([d, p]) => { if (p?.name && norm(p.name).includes(nq)) ids.push(+d); });
    if (!ids.length) {
      const hits = (await api("cards?name=" + encodeURIComponent(q)).catch(() => null)) || [];
      for (const h of hits.slice(0, 3)) { const c = await api("cards/" + encodeURIComponent(h.id)).catch(() => null); if (c?.dexId?.length) { ids.push(...c.dexId); break; } }
    }
    ids = [...new Set(ids)].sort((a, b) => a - b).slice(0, 12);
  }
  if (!ids.length || ids.some((d) => !(d > 0))) { box.innerHTML = '<p class="mut">Kein Pokémon gefunden.</p>'; return; }
  const parts = await Promise.all(ids.map(async (d) => {
    const groups = groupsOf(coll.filter((e) => (e.dex_ids || []).includes(d))).sort((a, b) => b.value - a.value);
    const region = (REGIONS.find(([, a, b]) => d >= a && d <= b) || ["?"])[0];
    if (groups.length) {
      const name = groups[0].first.name;
      return `<div class="panel"><b>#${String(d).padStart(4, "0")} ${esc(name)}</b> <span class="mut">· ${esc(region)} · ${groups.reduce((a, g) => a + g.qty, 0)} Karten</span>
        <div class="mini">${groups.map((g) => `<div data-g="${esc(g.id)}" style="cursor:pointer"><img alt="" ${imgAttrs(g.first)}>${esc(g.first.set_name || "")}${g.qty > 1 ? " ×" + g.qty : ""}</div>`).join("")}</div></div>`;
    }
    const p = await dexSample(d);
    return `<div class="panel"><b>#${String(d).padStart(4, "0")} ${esc(p?.name || "")}</b> <span class="mut">· ${esc(region)} · noch keine Karte</span>
      <div class="mini"><div class="no"><img alt="" src="${esc(p?.image ? img(p.image) : "")}">fehlt</div></div></div>`;
  }));
  box.innerHTML = parts.join("");
  fixImages(box);
  box.querySelectorAll("[data-g]").forEach((x) => x.onclick = () => openGroup(x.dataset.g));
}
// Mega-Entwicklungen: zählen nicht zum Pokédex, eigene Kachel
const isMega = (name) => /^(mega[\s-]|m[\s-](?=[A-ZÄÖÜ]))/i.test(String(name || "").trim());
const megaKey = (name) => norm(String(name).replace(/^(mega[\s-]|m[\s-])/i, "").replace(/[\s-]*(ex|gx|v|vmax)$/i, "").replace(/[\s-]+[xy]$/i, "$&"));
const megaLabel = (name) => "Mega-" + String(name).replace(/^(mega[\s-]|m[\s-])/i, "").replace(/[\s-]*(ex|EX)$/, "").trim();
let megaCat = null;
async function megaCatalog() {
  if (megaCat) return megaCat;
  try { const c = JSON.parse(localStorage.getItem("megaCat1") || "null"); if (c && Date.now() - c.t < 7 * 864e5) return (megaCat = c.d); } catch {}
  const r = (await api("cards?name=Mega").catch(() => [])) || [];
  const m = {};
  r.filter((c) => isMega(c.name)).forEach((c) => { const k = megaKey(c.name); if (!m[k] || (!m[k].image && c.image)) m[k] = { id: c.id, name: megaLabel(c.name), image: c.image || null }; });
  megaCat = m;
  try { if (r.length) localStorage.setItem("megaCat1", JSON.stringify({ t: Date.now(), d: m })); } catch {}
  return m;
}
function renderDex() {
  const species = new Map(); let other = 0, unknown = 0;
  const trainers = [], energies = [], noDex = [];
  const megas = [];
  coll.forEach((e) => {
    const ids = e.dex_ids || [];
    if (isMega(e.name)) { megas.push(e); return; }
    if (!ids.length) {
      const cat = norm(e.category);
      if (cat.startsWith("pok")) { unknown += e.quantity; noDex.push(e); return; } // Pokémon ohne Pokédex-Daten (alte Einträge)
      if (cat.includes("energ") || (!cat && /energ/i.test(e.name))) energies.push(e); else trainers.push(e);
      other += e.quantity; return;
    }
    ids.forEach((d) => {
      const s = species.get(d) || { cards: 0, best: null };
      s.cards += e.quantity;
      if (!s.best || (e.price_trend || 0) > (s.best.price_trend || 0)) s.best = e; // wertvollste Karte dieses Pokémon
      species.set(d, s);
    });
  });
  const total = REGIONS.reduce((a, r) => a + r[2] - r[1] + 1, 0);
  let html = `<form id="dexForm" class="row" style="margin-bottom:10px"><input id="dexQ" class="grow" placeholder="Pokémon-Name oder Pokédex-Nr., z. B. Glurak oder 6" value="${esc(dexQuery)}"><button class="btn small">Suchen</button></form><div id="dexRes"></div>
  <div class="stat" style="margin-bottom:12px"><div><span class="mut">Pokémon-Arten</span><b>${species.size} / ${total}</b></div><div><span class="mut">Trainer & Energie</span><b>${other}</b></div></div>`;
  if (unknown) html += `<div class="msg">TCGdex liefert für ${unknown === 1 ? "diese Karte" : "diese Karten"} keine Pokédex-Nummer: ${noDex.map((e) => `<button class="linkb" data-g="${esc(e.tcgdex_id)}">${esc(e.name)} (${esc(e.set_name || "")})</button>`).join(", ")}. Antippen und unter „Pokédex-Nr.“ selbst eintragen.</div>`;
  html += REGIONS.map(([n, a, b], ri) => {
    const own = [...species.keys()].filter((d) => d >= a && d <= b);
    const cards = own.reduce((s, d) => s + species.get(d).cards, 0), size = b - a + 1;
    return `<div class="grp" data-r="${ri}"><div class="h" role="button" tabindex="0"><b>${n}</b><span>${own.length} / ${size}</span></div>
      <div class="bar"><i style="width:${own.length / size * 100}%"></i></div>
      <div class="mut" style="margin-top:4px">${cards} Karten · Nr. ${a}–${b}</div>
      <div class="det"></div></div>`;
  }).join("");
  const extra = [["Trainer", trainers], ["Energie", energies]].map(([n, rows], k) => {
    const gs = groupsOf(rows).sort((a, b) => b.value - a.value), cnt = rows.reduce((a, r) => a + r.quantity, 0);
    return `<div class="grp" data-x="${k}"><div class="h" role="button" tabindex="0"><b>${n}</b><span>${gs.length} verschiedene</span></div>
      <div class="mut" style="margin-top:4px">${cnt} Karten · Wert ${eur(gs.reduce((a, g) => a + g.value, 0))}</div>
      <div class="det hidden">${gs.length ? `<div class="mini">${gs.map((g) => `<div data-g="${esc(g.id)}" style="cursor:pointer"><img loading="lazy" alt="" ${imgAttrs(g.first)}>${esc(g.first.name)}${g.qty > 1 ? " ×" + g.qty : ""}</div>`).join("")}</div>` : '<p class="mut">Noch keine.</p>'}</div></div>`;
  }).join("");
  html += `<div class="grp" id="megaGrp"><div class="h" role="button" tabindex="0"><b>Mega-Entwicklungen</b><span>${new Set(megas.map((e) => megaKey(e.name))).size} Formen</span></div>
    <div class="mut" style="margin-top:4px">${megas.reduce((a, r) => a + r.quantity, 0)} Karten · zählen nicht zum Pokédex</div><div class="det"></div></div>`;
  html += extra;
  $("sDex").innerHTML = html;
  $("megaGrp").onclick = async (ev) => {
    if (ev.target.closest(".mini")) return;
    const det = $("megaGrp").querySelector(".det");
    if (det.innerHTML) { det.innerHTML = ""; return; }
    det.innerHTML = '<p class="mut"><span class="spin"></span> Lade Mega-Formen…</p>';
    const cat = await megaCatalog();
    const own = {};
    megas.forEach((e) => { const k = megaKey(e.name); own[k] = own[k] || { qty: 0, best: null }; own[k].qty += e.quantity; if (!own[k].best || (e.price_trend || 0) > (own[k].best.price_trend || 0)) own[k].best = e; });
    const keys = [...new Set([...Object.keys(cat), ...Object.keys(own)])].sort((a, b) => (megaLabel(own[a]?.best.name || cat[a].name)).localeCompare(megaLabel(own[b]?.best.name || cat[b].name), "de"));
    det.innerHTML = `<div class="mut" style="margin-top:8px">${Object.keys(own).length} von ${keys.length} · <label style="display:inline;margin:0"><input type="checkbox" class="onlyMiss" style="width:auto;min-height:0"> nur fehlende</label></div><div class="mini">` + keys.map((k) => {
      const o = own[k];
      return o ? `<div data-g="${esc(o.best.tcgdex_id)}" style="cursor:pointer"><img loading="lazy" alt="" ${imgAttrs(o.best)}>${esc(megaLabel(o.best.name))}${o.qty > 1 ? " ×" + o.qty : ""}</div>`
        : `<div class="no"><img loading="lazy" alt="" data-cid="${esc(cat[k].id)}" src="${esc(img(cat[k].image))}">${esc(cat[k].name)}</div>`;
    }).join("") + "</div>";
    fixImages(det);
    det.querySelector("label").onclick = (e2) => e2.stopPropagation();
    det.querySelector(".onlyMiss").onchange = (e2) => det.querySelectorAll(".mini > div").forEach((x) => x.style.display = e2.target.checked && !x.classList.contains("no") ? "none" : "");
    det.querySelectorAll("[data-g]").forEach((x) => x.onclick = () => openGroup(x.dataset.g));
  };
  $("sDex").querySelectorAll(".grp[data-x]").forEach((g) => {
    fixImages(g);
    g.querySelectorAll("[data-g]").forEach((x) => x.onclick = (ev) => { ev.stopPropagation(); openGroup(x.dataset.g); });
    g.onclick = () => g.querySelector(".det").classList.toggle("hidden");
  });
  $("dexForm").onsubmit = (ev) => { ev.preventDefault(); dexQuery = $("dexQ").value.trim(); dexSearch(dexQuery, species); };
  if (dexQuery) dexSearch(dexQuery, species);
  $("sDex").querySelectorAll(".msg [data-g]").forEach((b) => b.onclick = () => openGroup(b.dataset.g));
  $("sDex").querySelectorAll(".grp[data-r]").forEach((g) => g.onclick = (ev) => {
    if (ev.target.closest(".mini")) return;
    const det = g.querySelector(".det");
    if (det.innerHTML) { det.innerHTML = ""; return; }
    const [, a, b] = REGIONS[+g.dataset.r];
    let cells = "";
    for (let d = a; d <= b; d++) {
      const s = species.get(d);
      cells += s
        ? `<div data-g="${esc(s.best.tcgdex_id)}" style="cursor:pointer"><img loading="lazy" alt="" ${imgAttrs(s.best)}>#${d}${s.cards > 1 ? ` ×${s.cards}` : ""}</div>`
        : `<div class="no" data-dex="${d}"><img loading="lazy" alt="">#${d}</div>`;
    }
    det.innerHTML = `<div class="mut" style="margin-top:8px"><label style="display:inline;margin:0"><input type="checkbox" class="onlyMiss" style="width:auto;min-height:0"> nur fehlende</label></div><div class="mini">${cells}</div>`;
    fixImages(det);
    det.querySelector("label").onclick = (e2) => e2.stopPropagation();
    det.querySelector(".onlyMiss").onchange = (e2) => det.querySelectorAll(".mini > div").forEach((x) => x.style.display = e2.target.checked && !x.classList.contains("no") ? "none" : "");
    det.querySelectorAll("[data-g]").forEach((x) => x.onclick = () => openGroup(x.dataset.g));
    // Bilder fehlender Pokémon erst laden, wenn sie ins Bild scrollen
    const io = new IntersectionObserver((ents) => ents.forEach(async (en) => {
      if (!en.isIntersecting) return;
      io.unobserve(en.target);
      const p = await dexSample(en.target.dataset.dex);
      const im = en.target.querySelector("img");
      if (p?.image) im.src = img(p.image);
      if (p?.name) { en.target.title = p.name; en.target.lastChild.textContent = "#" + en.target.dataset.dex + " " + p.name; }
    }), { rootMargin: "200px" });
    det.querySelectorAll("[data-dex]").forEach((x) => io.observe(x));
  });
}

/* ---------- Navigation & Login ---------- */
function show(v, fromPop = false) {
  if (!fromPop && v !== curView) window.history.pushState({ v }, "");
  curView = v;
  ["vHome", "vScan", "vColl", "vFind", "vValue"].forEach((x) => $(x).classList.toggle("hidden", x !== v));
  if (v === "vFind" && !$("findRes").innerHTML) renderFind();
  if (v === "vValue" || v === "vHome") loadHistory();
  if (v === "vColl") renderTab();
  document.querySelectorAll("nav button").forEach((b) => b.classList.toggle("on", b.dataset.v === v));
  if (v === "vScan") startCam(); else stopCam();
  try { localStorage.setItem("view", v); } catch {}
}
document.querySelectorAll("nav button").forEach((b) => b.onclick = () => show(b.dataset.v));

async function enter(session) {
  me = session?.user || null;
  const inApp = !!me;
  $("vLogin").classList.toggle("hidden", inApp);
  ["nav", "btnLogout", "btnRefresh", "btnSettings"].forEach((id) => $(id).classList.toggle("hidden", !inApp));
  if (!inApp) { stopCam(); ["vHome", "vScan", "vColl", "vFind", "vValue"].forEach((x) => $(x).classList.add("hidden")); return; }
  const { data, error } = await sb.from("members").select("user_id,display_name");
  if (error || !data?.length) {
    $("vLogin").classList.remove("hidden");
    $("loginMsg").innerHTML = '<div class="msg">Dieses Konto ist nicht freigeschaltet (fehlt in der Tabelle „members“).</div>';
    return;
  }
  members = data;
  $("fOwner").innerHTML = '<option value="">Alle</option>' + ownerOptions("").replace(/ selected/g, "");
  show("vHome"); loadColl(); getSets().catch(() => {}); loadSettings().catch(() => {});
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

/* ---------- Export ---------- */
function download(name, text, type) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name; document.body.appendChild(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
function exportCsv() {
  const num = (n) => n == null || n === "" ? "" : String(Math.round(n * 100) / 100).replace(".", ",");
  const q = (v) => { const t = String(v ?? ""); return /[;"\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
  const head = ["Name", "Set", "Nummer", "Set-Größe", "Sprache", "Zustand", "Variante", "Anzahl", "Besitzer", "Preis/Stk (Trend)", "Eigener Preis", "Wert", "Zustandsbereinigt", "Pokédex", "Binder", "Notiz", "Hinzugefügt", "TCGdex-ID"];
  const rows = coll.map((e) => [e.name, e.set_name, e.local_id, e.set_total, e.language || "DE", e.condition, e.variant === "holo" ? "Holo/Reverse" : "Normal", e.quantity, e.owner, num(e.price_trend), e.price_lock ? "ja" : "", num((e.price_trend || 0) * e.quantity), num(adjOf(e)), (e.dex_ids || []).join(" "), slotsOf(e.id).map((s) => isBox(s.b) ? `Box ${s.b.name}` : `${s.b.name} S.${s.page} P.${s.pos}`).join(" | "), e.note, fmtD(e.created_at), e.tcgdex_id]);
  download(`kartenscan-${today()}.csv`, "﻿" + [head, ...rows].map((r) => r.map(q).join(";")).join("\r\n"), "text/csv;charset=utf-8");
}
async function exportJson() {
  const [h, b, s2] = await Promise.all([sb.from("value_history").select("*"), sb.from("binders").select("*"), sb.from("binder_slots").select("*")]);
  download(`kartenscan-backup-${today()}.json`, JSON.stringify({ exported: new Date().toISOString(), collection: coll, value_history: h.data || [], binders: b.data || [], binder_slots: s2.data || [], members }, null, 1), "application/json");
}

/* ---------- Karte von Hand anlegen ---------- */
$("btnManual").onclick = () => openManual();
function openManual() {
  openModal(`<h2 style="margin-top:0">Karte von Hand anlegen</h2>
    <p class="mut">Für Karten, die TCGdex (noch) nicht kennt, z. B. ganz neue Promos. Den Preis pflegst du selbst, ein eigenes Foto dient als Bild.</p>
    <label>Name</label><input id="mName" placeholder="z. B. Mewtu">
    <div class="row"><div class="grow"><label>Set</label><input id="mSet" placeholder="z. B. MEP Black Star Promos"></div></div>
    <div class="row"><div class="grow"><label>Nummer</label><input id="mNum" placeholder="104"></div><div class="grow"><label>von (optional)</label><input id="mTot" type="number" min="1"></div></div>
    <div class="row"><div class="grow"><label>Art</label><select id="mCat"><option value="Pokemon">Pokémon</option><option value="Trainer">Trainer</option><option value="Energy">Energie</option></select></div><div class="grow"><label>Pokédex-Nr.</label><input id="mDex" type="number" min="1" max="1025" placeholder="z. B. 150"></div></div>
    <label>Preis pro Stück (€)</label><input id="mPrice" type="number" step="0.01" min="0" inputmode="decimal" placeholder="z. B. Trendpreis von Cardmarket">
    ${editFields({ language: "DE" })}
    ${binders.length ? `<label>In Binder / Box legen</label><select id="eBinder"><option value="">– nicht einsortieren –</option>${binderOptions()}</select>` : ""}
    <div class="row" style="margin-top:16px"><button class="btn grow" id="mSave">Anlegen</button><button class="btn sec" id="x">Abbrechen</button></div><div id="eMsg"></div>`);
  $("x").onclick = closeModal;
  $("mSave").onclick = async () => {
    const name = $("mName").value.trim();
    if (!name) { $("eMsg").innerHTML = '<div class="msg">Bitte einen Namen eintragen.</div>'; return; }
    $("mSave").disabled = true;
    try {
      const price = parseFloat(String($("mPrice").value).replace(",", ".")), dex = parseInt($("mDex").value, 10);
      const row = { tcgdex_id: "manual-" + crypto.randomUUID(), name, set_name: $("mSet").value.trim() || "Von Hand angelegt", local_id: $("mNum").value.trim() || null,
        set_total: parseInt($("mTot").value, 10) || null, category: $("mCat").value, dex_ids: dex > 0 && $("mCat").value === "Pokemon" ? [dex] : [],
        variant: $("eVar").value, condition: $("eCond").value, quantity: Math.max(1, parseInt($("eQty").value, 10) || 1), owner: $("eOwner").value,
        note: $("eNote").value || null, language: $("eLang").value, price_trend: price >= 0 ? price : null, price_lock: true, price_checked: new Date().toISOString() };
      const f = $("ePhoto").files[0];
      if (f) row.photo_path = await uploadPhoto(f);
      const { data, error } = await sb.from("collection").insert(row).select("id").single();
      if (error) throw error;
      if ($("eBinder")?.value) await placeInBinder($("eBinder").value, data.id, row.quantity);
      closeModal(); status(`„${name}“ wurde angelegt ✓`); await loadColl(); snapshot("add", name);
    } catch (e) { $("eMsg").innerHTML = `<div class="msg">${esc(e.message)}</div>`; $("mSave").disabled = false; }
  };
}

/* ---------- Binder ---------- */
let binders = [], slots = [];
async function loadBinders() {
  const [b, s2] = await Promise.all([sb.from("binders").select("*").order("created_at"), sb.from("binder_slots").select("*")]);
  binders = b.data || []; slots = s2.data || [];
}
const isBox = (b) => b?.kind === "box";
const capOf = (b) => isBox(b) ? 1e6 : b.cols * b.rows * b.pages;
const icon = (b) => isBox(b) ? "📦" : "📒";
const perPage = (b) => b.cols * b.rows;
function slotsOf(rowId) {
  return slots.filter((x) => x.collection_id === rowId).map((x) => { const b = binders.find((y) => y.id === x.binder_id); return b ? { b, slot: x.slot, page: Math.floor(x.slot / perPage(b)) + 1, pos: x.slot % perPage(b) + 1 } : null; }).filter(Boolean);
}
const placedCount = (rowId) => slots.filter((x) => x.collection_id === rowId).length;
async function placeInBinder(binderId, rowId, n = 1) {
  const b = binders.find((x) => x.id === binderId); if (!b) return;
  const used = new Set(slots.filter((x) => x.binder_id === b.id).map((x) => x.slot)), ins = [];
  for (let i = 0; i < capOf(b) && ins.length < n; i++) if (!used.has(i)) ins.push({ binder_id: b.id, slot: i, collection_id: rowId });
  if (!ins.length) { alertMsg(`„${b.name}“ ist voll.`); return; }
  const { error } = await sb.from("binder_slots").insert(ins);
  if (error) alertMsg(error.message);
  await loadBinders();
}
const binderOptions = () => binders.map((b) => `<option value="${esc(b.id)}">${icon(b)} ${esc(b.name)}</option>`).join("");
function alertMsg(t) { status(t); const m = $("eMsg"); if (m) m.innerHTML = `<div class="msg">${esc(t)}</div>`; }
function binderInfo(e) {
  const where = slotsOf(e.id), free = e.quantity - where.length;
  return `<div class="panel" style="padding:12px;margin-top:10px"><b>Binder & Boxen</b>
    ${where.length ? where.map((w) => `<div class="mut">${icon(w.b)} ${esc(w.b.name)}${isBox(w.b) ? "" : ` · Seite ${w.page} · Platz ${w.pos}`} <button class="linkb" data-ob="${esc(w.b.id)}" data-op="${w.page - 1}">öffnen</button></div>`).join("") : '<div class="mut">Noch in keinem Binder und keiner Box.</div>'}
    ${binders.length && free > 0 ? `<div class="row" style="margin-top:8px"><select id="biSel" class="grow">${binderOptions()}</select><button class="btn sec small" id="biPut">Einsortieren</button></div>` : ""}</div>`;
}
function bindBinderInfo(e) {
  $("sheet").querySelectorAll("[data-ob]").forEach((x) => x.onclick = () => openBinder(x.dataset.ob, +x.dataset.op));
  if ($("biPut")) $("biPut").onclick = async () => { await placeInBinder($("biSel").value, e.id, 1); openEntry(coll.find((r) => r.id === e.id)); };
}
function renderBinders() {
  const box = $("sBind");
  const tile = (b) => {
    const n = slots.filter((x) => x.binder_id === b.id).length;
    return `<button class="tile" data-b="${esc(b.id)}"><img alt="" ${b.cover_path ? `data-photo="${esc(b.cover_path)}" src=""` : 'src=""'} style="aspect-ratio:3/4"><b>${icon(b)} ${esc(b.name)}</b>${isBox(b)
      ? `<span class="mut" style="font-size:12px;display:block">Box · ${n} Karten</span>`
      : `<span class="mut" style="font-size:12px;display:block">${b.cols}×${b.rows} · ${b.pages} Seiten · ${n}/${capOf(b)}</span><div class="bar"><i style="width:${n / capOf(b) * 100}%"></i></div>`}</button>`;
  };
  const bs = binders.filter((b) => !isBox(b)), xs = binders.filter(isBox);
  box.innerHTML = `<div class="row" style="margin-bottom:12px"><button class="btn grow" id="bNew">＋ Neuer Binder</button><button class="btn grow" id="xNew">＋ Neue Box</button></div>`
    + (binders.length ? `${bs.length ? `<h3 class="ph">Binder</h3><div class="grid" style="margin-bottom:14px">${bs.map(tile).join("")}</div>` : ""}${xs.length ? `<h3 class="ph">Boxen</h3><div class="grid">${xs.map(tile).join("")}</div>` : ""}`
      : '<p class="mut">Noch keine Binder oder Boxen. Leg den ersten an!</p>');
  fixImages(box);
  $("bNew").onclick = () => binderForm(null, "binder");
  $("xNew").onclick = () => binderForm(null, "box");
  box.querySelectorAll("[data-b]").forEach((x) => x.onclick = () => openBinder(x.dataset.b, 0));
}
function binderForm(b, kind = "binder") {
  kind = b?.kind || kind;
  const box = kind === "box", word = box ? "Box" : "Binder";
  const lay = b ? `${b.cols}x${b.rows}` : "3x3";
  openModal(`<h2 style="margin-top:0">${b ? word + " bearbeiten" : box ? "Neue Box" : "Neuer Binder"}</h2>
    <label>Name</label><input id="bName" value="${esc(b?.name || "")}" placeholder="${box ? "z. B. Bulk-Box, Doppelte" : "z. B. Karmesin & Purpur"}">
    <div class="row ${box ? "hidden" : ""}"><div class="grow"><label>Fächer pro Seite</label><select id="bLay">${["2x2", "3x3", "3x4", "4x3", "4x4"].map((l) => `<option ${l === lay ? "selected" : ""} value="${l}">${l.replace("x", " × ")} (${l.split("x").reduce((a, c) => a * c, 1)} Karten)</option>`).join("")}</select></div>
      <div class="grow"><label>Seiten insgesamt</label><input id="bPages" type="number" min="1" max="500" value="${esc(b?.pages || 20)}"></div></div>
    <p class="mut ${box ? "hidden" : ""}" id="bCap"></p>
    ${box ? '<p class="mut">In einer Box gibt es keine Reihenfolge – nur drin oder nicht drin.</p>' : ""}
    <label>Cover-Foto</label><input id="bCover" type="file" accept="image/*">
    <div class="row" style="margin-top:16px"><button class="btn grow" id="bSave">Speichern</button>${b ? '<button class="btn danger" id="bDel">Löschen</button>' : ""}<button class="btn sec" id="x">Abbrechen</button></div><div id="eMsg"></div>`);
  const cap = () => { const [c, r] = $("bLay").value.split("x").map(Number); $("bCap").textContent = `Platz für ${c * r * (parseInt($("bPages").value, 10) || 0)} Karten`; };
  cap(); $("bLay").onchange = cap; $("bPages").oninput = cap;
  $("x").onclick = () => b ? openBinder(b.id, 0) : closeModal();
  $("bSave").onclick = async () => {
    const name = $("bName").value.trim(); if (!name) return alertMsg("Bitte einen Namen eintragen.");
    const [cols, rows] = $("bLay").value.split("x").map(Number), pages = Math.max(1, parseInt($("bPages").value, 10) || 1);
    if (b && !box) { const maxSlot = Math.max(-1, ...slots.filter((x) => x.binder_id === b.id).map((x) => x.slot)); if (maxSlot >= cols * rows * pages) return alertMsg("So klein geht nicht – es stecken Karten auf hinteren Plätzen. Erst umsortieren."); }
    $("bSave").disabled = true;
    try {
      const rec = box ? { name, kind: "box", cols: 1, rows: 1, pages: 1 } : { name, kind: "binder", cols, rows, pages };
      const f = $("bCover").files[0];
      if (f) { rec.cover_path = await uploadPhoto(f); if (b?.cover_path) await sb.storage.from("photos").remove([b.cover_path]); }
      const { data, error } = b ? await sb.from("binders").update(rec).eq("id", b.id).select().single() : await sb.from("binders").insert(rec).select().single();
      if (error) throw error;
      await loadBinders(); renderTab(); openBinder(data.id, 0);
    } catch (e) { alertMsg(e.message); $("bSave").disabled = false; }
  };
  if (b) $("bDel").onclick = async () => {
    if ($("bDel").dataset.sure !== "1") { $("bDel").dataset.sure = "1"; $("bDel").textContent = "Wirklich? Karten bleiben in der Sammlung"; return; }
    if (b.cover_path) await sb.storage.from("photos").remove([b.cover_path]);
    await sb.from("binders").delete().eq("id", b.id);
    await loadBinders(); closeModal(); renderTab();
  };
}
function openBinder(id, page) {
  const b = binders.find((x) => x.id === id); if (!b) return closeModal();
  if (isBox(b)) return openBox(b);
  page = Math.min(Math.max(0, page), b.pages - 1);
  const pp = perPage(b), base = page * pp, mine = slots.filter((x) => x.binder_id === b.id), n = mine.length;
  let cells = "";
  for (let i = 0; i < pp; i++) {
    const sl = mine.find((x) => x.slot === base + i), e = sl && coll.find((r) => r.id === sl.collection_id);
    cells += e ? `<button class="pocket" data-s="${base + i}"><img alt="" ${imgAttrs(e)}><span>${esc(e.name)}</span></button>` : `<button class="pocket empty" data-s="${base + i}">＋</button>`;
  }
  openModal(`<div class="row" style="align-items:flex-start"><div class="grow"><h2 style="margin:0">${esc(b.name)}</h2><p class="mut" style="margin:2px 0 0">${b.cols}×${b.rows} · ${n}/${capOf(b)} Karten · Wert ${eur(mine.reduce((a, x) => { const r = coll.find((y) => y.id === x.collection_id); return a + (r?.price_trend || 0); }, 0))}</p></div><button class="btn sec small" id="bEdit">Bearbeiten</button></div>
    <div class="row" style="margin:12px 0;justify-content:space-between;flex-wrap:nowrap"><button class="btn sec small" id="pPrev" ${page ? "" : "disabled"}>‹</button><b>Seite ${page + 1} / ${b.pages}</b><button class="btn sec small" id="pNext" ${page < b.pages - 1 ? "" : "disabled"}>›</button></div>
    <div class="pockets" style="grid-template-columns:repeat(${b.cols},minmax(0,1fr))">${cells}</div>
    <div id="bAct"></div>
    <button class="btn sec" id="x" style="width:100%;margin-top:12px">Schließen</button>`);
  $("x").onclick = closeModal;
  $("bEdit").onclick = () => binderForm(b);
  $("pPrev").onclick = () => openBinder(id, page - 1);
  $("pNext").onclick = () => openBinder(id, page + 1);
  $("sheet").querySelectorAll(".pocket").forEach((p) => p.onclick = () => {
    const slot = +p.dataset.s, sl = mine.find((x) => x.slot === slot);
    if (!sl) return pickForSlot(b, slot, page);
    const e = coll.find((r) => r.id === sl.collection_id);
    $("bAct").innerHTML = `<div class="panel" style="margin-top:12px;padding:12px"><b>${esc(e?.name || "Karte")}</b> <span class="mut">Seite ${page + 1} · Platz ${slot - base + 1}</span>
      <div class="row" style="margin-top:8px"><button class="btn sec small" id="aOpen">Karte ansehen</button><button class="btn sec small" id="aOut">Aus Binder nehmen</button></div></div>`;
    $("aOpen").onclick = () => e && openEntry(e);
    $("aOut").onclick = async () => { await sb.from("binder_slots").delete().eq("binder_id", b.id).eq("slot", slot); await loadBinders(); openBinder(id, page); };
  });
}
function pickForSlot(b, slot, page) {
  if (isBox(b)) { const used = new Set(slots.filter((x) => x.binder_id === b.id).map((x) => x.slot)); slot = 0; while (used.has(slot)) slot++; }
  const avail = coll.filter((r) => r.quantity - placedCount(r.id) > 0).sort((a, c) => a.name.localeCompare(c.name, "de"));
  openModal(`<h2 style="margin-top:0">Karte einsortieren</h2><p class="mut">${icon(b)} ${esc(b.name)}${isBox(b) ? "" : ` · Seite ${page + 1} · Platz ${slot % perPage(b) + 1}`}</p>
    <input id="pkQ" placeholder="Suchen…" style="margin-bottom:8px"><div id="pkList"></div><button class="btn sec" id="x" style="width:100%;margin-top:10px">Zurück</button>`);
  const draw = () => {
    const t = norm($("pkQ").value);
    const list = avail.filter((r) => !t || norm(r.name + r.set_name).includes(t)).slice(0, 60);
    $("pkList").innerHTML = list.length ? list.map((r) => `<button class="li" data-id="${esc(r.id)}"><img alt="" ${imgAttrs(r)}><span><b>${esc(r.name)}</b><br><span class="mut">${esc(r.set_name)} · ${esc(r.local_id)} · ${esc(r.condition)} · noch ${r.quantity - placedCount(r.id)} frei</span></span></button>`).join("") : '<p class="mut">Keine freien Karten – alle stecken schon in Bindern.</p>';
    fixImages($("pkList"));
    $("pkList").querySelectorAll("[data-id]").forEach((x) => x.onclick = async () => {
      const { error } = await sb.from("binder_slots").insert({ binder_id: b.id, slot, collection_id: x.dataset.id });
      if (error) return alertMsg(error.message);
      await loadBinders(); openBinder(b.id, page);
    });
  };
  draw(); $("pkQ").oninput = draw;
  $("x").onclick = () => openBinder(b.id, page);
}

/* ---------- Selbst angelegte Karten: 1× pro Woche nach offizieller Version suchen ---------- */
let officialRunning = false;
async function checkOfficial() {
  if (officialRunning) return; officialRunning = true;
  try {
    const due = coll.filter((e) => isManual(e.tcgdex_id) && e.local_id && !e.official_id && (!e.official_checked || Date.now() - new Date(e.official_checked) > 7 * 864e5));
    if (!due.length) return;
    const sets = await getSets().catch(() => ({}));
    let found = false;
    for (const e of due) {
      const n = parseInt(String(e.local_id).replace(/^[A-Z]+/i, ""), 10);
      const hits = [...((await api("cards?name=" + encodeURIComponent(e.name)).catch(() => null)) || []), ...((await api("cards?name=" + encodeURIComponent(e.name), "en").catch(() => null)) || [])];
      const m = hits.filter((c) => parseInt(String(c.localId).replace(/^[A-Z]+/i, ""), 10) === n && sim(e.name, c.name) > 0.75)
        .map((c) => ({ c, s: (e.set_total && sets[setIdOf(c.id)]?.cardCount?.official === e.set_total ? 2 : 0) + (e.set_name && sim(e.set_name, sets[setIdOf(c.id)]?.name || "") > 0.5 ? 1 : 0) + (/^(svp|mep|swshp|smp|xyp|bwp|dpp)/.test(setIdOf(c.id)) && /promo/i.test(e.set_name || "") ? 1 : 0) }))
        .sort((a, b) => b.s - a.s)[0];
      const upd = { official_checked: new Date().toISOString(), ...(m ? { official_id: m.c.id } : {}) };
      await sb.from("collection").update(upd).eq("id", e.id);
      Object.assign(e, upd); if (m) found = true;
    }
    if (found) renderManualHint();
  } finally { officialRunning = false; }
}
function renderManualHint() {
  const box = $("manualHint"); if (!box) return;
  const hits = coll.filter((e) => isManual(e.tcgdex_id) && e.official_id);
  const open = coll.filter((e) => isManual(e.tcgdex_id) && !e.official_id);
  box.innerHTML = (hits.length ? `<div class="msg" style="background:rgba(31,138,76,.15)">Für ${hits.length === 1 ? "eine selbst angelegte Karte" : hits.length + " selbst angelegte Karten"} gibt es jetzt eine offizielle Version: ${hits.map((e) => `<button class="linkb" data-off="${esc(e.id)}">${esc(e.name)} ${esc(e.local_id || "")}</button>`).join(", ")}. Antippen zum Prüfen und Übernehmen.</div>` : "")
    + (open.length ? `<div class="mut" style="font-size:13px;margin-bottom:10px">${open.length} selbst angelegte ${open.length === 1 ? "Karte wird" : "Karten werden"} 1× pro Woche bei TCGdex gesucht.</div>` : "");
  box.querySelectorAll("[data-off]").forEach((b) => b.onclick = () => openOfficial(coll.find((r) => r.id === b.dataset.off)));
}
async function openOfficial(e) {
  openModal('<p><span class="spin"></span> Lade offizielle Karte…</p>');
  const c = await getCard(e.official_id).catch(() => null);
  if (!c) { openModal('<p>Konnte die Karte nicht laden.</p><button class="btn sec" id="x">Schließen</button>'); $("x").onclick = closeModal; return; }
  const p = pickPrice(c, e.variant);
  openModal(`<div class="row" style="flex-wrap:nowrap;gap:10px;align-items:flex-start">
      <div style="flex:1;text-align:center"><div class="mut">Deine Karte</div><img alt="" ${imgAttrs(e)} style="width:100%;aspect-ratio:63/88;object-fit:cover;border-radius:8px;background:var(--line)"><b>${esc(e.name)}</b><div class="mut">${esc(e.set_name)} · ${esc(e.local_id)}</div><div>${eur(e.price_trend)}</div></div>
      <div style="flex:1;text-align:center"><div class="mut">Offiziell (TCGdex)</div><img alt="" data-cid="${esc(c.id)}" src="${esc(img(c.image))}" style="width:100%;aspect-ratio:63/88;object-fit:cover;border-radius:8px;background:var(--line)"><b>${esc(c.name)}</b><div class="mut">${esc(c.set?.name)} · ${esc(c.localId)}/${esc(c.set?.cardCount?.official ?? "?")}</div><div>${eur(p?.trend)}</div></div></div>
    <p class="mut">Beim Übernehmen bleiben Anzahl, Zustand, Sprache, Besitzer, Foto, Notiz und Binder-Platz erhalten. Der Preis kommt danach automatisch von Cardmarket.</p>
    <div class="row"><button class="btn grow" id="oYes">Ist dieselbe – übernehmen</button><button class="btn sec" id="oNo">Passt nicht</button></div><div id="eMsg"></div>`);
  fixImages($("sheet"));
  $("oNo").onclick = async () => { await sb.from("collection").update({ official_id: null, official_checked: new Date().toISOString() }).eq("id", e.id); closeModal(); await loadColl(); };
  $("oYes").onclick = async () => {
    $("oYes").disabled = true;
    const { error } = await sb.from("collection").update({ tcgdex_id: c.id, name: c.name, set_name: c.set?.name || e.set_name, local_id: c.localId, set_total: c.set?.cardCount?.official ?? e.set_total,
      rarity: c.rarity || null, image: c.image || null, dex_ids: c.dexId?.length ? c.dexId : e.dex_ids, category: catOf(c), price_lock: false, official_id: null,
      price_trend: p?.trend ?? e.price_trend, price_avg30: p?.avg30 ?? null, price_low: p?.low ?? null, price_updated: p?.updated ?? null, price_checked: new Date().toISOString() }).eq("id", e.id);
    if (error) { $("eMsg").innerHTML = `<div class="msg">${esc(error.message)}</div>`; $("oYes").disabled = false; return; }
    closeModal(); await loadColl();
  };
}

function openBox(b) {
  const mine = slots.filter((x) => x.binder_id === b.id).map((x) => ({ x, e: coll.find((r) => r.id === x.collection_id) })).filter((y) => y.e)
    .sort((a, c) => a.e.name.localeCompare(c.e.name, "de"));
  const val = mine.reduce((a, y) => a + (y.e.price_trend || 0), 0);
  openModal(`<div class="row" style="align-items:flex-start"><div class="grow"><h2 style="margin:0">📦 ${esc(b.name)}</h2><p class="mut" style="margin:2px 0 0">${mine.length} Karten · Wert ${eur(val)}</p></div><button class="btn sec small" id="bEdit">Bearbeiten</button></div>
    <button class="btn" id="xAdd" style="width:100%;margin:12px 0">＋ Karte in die Box legen</button>
    ${mine.length > 8 ? '<input id="xQ" placeholder="In der Box suchen…" style="margin-bottom:8px">' : ""}
    <div class="mini" id="xList">${mine.map((y) => `<div data-slot="${y.x.slot}" data-name="${esc(norm(y.e.name + y.e.set_name))}" style="cursor:pointer"><img loading="lazy" alt="" ${imgAttrs(y.e)}>${esc(y.e.name)}</div>`).join("") || '<p class="mut">Noch leer.</p>'}</div>
    <div id="bAct"></div>
    <button class="btn sec" id="x" style="width:100%;margin-top:12px">Schließen</button>`);
  fixImages($("sheet"));
  $("x").onclick = closeModal;
  $("bEdit").onclick = () => binderForm(b);
  $("xAdd").onclick = () => pickForSlot(b, 0, 0);
  if ($("xQ")) $("xQ").oninput = () => { const t = norm($("xQ").value); $("xList").querySelectorAll("[data-slot]").forEach((d) => d.style.display = !t || d.dataset.name.includes(t) ? "" : "none"); };
  $("xList").querySelectorAll("[data-slot]").forEach((d) => d.onclick = () => {
    const slot = +d.dataset.slot, e = mine.find((y) => y.x.slot === slot)?.e;
    $("bAct").innerHTML = `<div class="panel" style="margin-top:12px;padding:12px"><b>${esc(e?.name || "Karte")}</b> <span class="mut">${esc(e?.set_name || "")} · ${esc(e?.condition || "")}</span>
      <div class="row" style="margin-top:8px"><button class="btn sec small" id="aOpen">Karte ansehen</button><button class="btn sec small" id="aOut">Aus Box nehmen</button></div></div>`;
    $("bAct").scrollIntoView({ behavior: "smooth", block: "nearest" });
    $("aOpen").onclick = () => e && openEntry(e);
    $("aOut").onclick = async () => { await sb.from("binder_slots").delete().eq("binder_id", b.id).eq("slot", slot); await loadBinders(); openBox(binders.find((y) => y.id === b.id)); };
  });
}

/* ---------- Suche: Sets & Pokémon (Katalog) ---------- */
let findMode = "sets", setOrder = null;
async function setList() {
  if (setOrder) return setOrder;
  const [de, en] = await Promise.all([api("sets").catch(() => []), api("sets", "en").catch(() => [])]);
  const map = new Map();
  (en || []).forEach((x, i) => map.set(x.id, { ...x, i }));
  (de || []).forEach((x, i) => map.set(x.id, { ...(map.get(x.id) || {}), ...x, i: map.get(x.id)?.i ?? 10000 + i }));
  setOrder = [...map.values()].sort((a, b) => b.i - a.i); // neueste zuerst
  return setOrder;
}
const ownedIds = () => new Set(coll.map((e) => e.tcgdex_id));
document.querySelectorAll("#findSeg button").forEach((b) => b.onclick = () => {
  findMode = b.dataset.f;
  document.querySelectorAll("#findSeg button").forEach((x) => x.classList.toggle("on", x === b));
  $("findQ").placeholder = findMode === "sets" ? "Set suchen, z. B. Paldea oder 151" : "Pokémon-Name oder Pokédex-Nr., z. B. Glurak oder 6";
  $("findQ").value = ""; renderFind();
});
$("findForm").onsubmit = (e) => { e.preventDefault(); renderFind(); };
$("findQ").addEventListener("input", () => { if (findMode === "sets") renderFind(); });
async function renderFind() {
  const box = $("findRes"), q = $("findQ").value.trim();
  if (findMode === "sets") {
    box.innerHTML = '<p class="mut"><span class="spin"></span> Lade Sets…</p>';
    const list = await setList(), t = norm(q), own = coll.reduce((m, e) => { if (!isManual(e.tcgdex_id)) { const k = setIdOf(e.tcgdex_id); (m[k] = m[k] || new Set()).add(e.tcgdex_id); } return m; }, {});
    const shown = list.filter((x) => !t || norm(x.name + " " + x.id).includes(t)).slice(0, 150);
    box.innerHTML = shown.length ? shown.map((x) => `<button class="li" data-set="${esc(x.id)}">${x.logo ? `<img alt="" src="${esc(x.logo)}.png" style="width:64px;aspect-ratio:auto;object-fit:contain;background:none" onerror="this.style.visibility='hidden'">` : '<span style="width:64px"></span>'}
      <span><b>${esc(x.name)}</b><br><span class="mut">${esc(x.cardCount?.official ?? x.cardCount?.total ?? "?")} Karten${own[x.id] ? ` · ihr habt ${own[x.id].size}` : ""}</span></span><span class="v mut">›</span></button>`).join("") : '<p class="mut">Kein Set gefunden.</p>';
    box.querySelectorAll("[data-set]").forEach((b) => b.onclick = () => showSet(b.dataset.set));
    return;
  }
  if (!q) { box.innerHTML = '<p class="mut">Gib einen Namen oder eine Pokédex-Nummer ein.</p>'; return; }
  box.innerHTML = '<p class="mut"><span class="spin"></span> Suche…</p>';
  let cards = [];
  if (/^#?\d+$/.test(q)) {
    const n = parseInt(q.replace("#", ""), 10);
    for (const lang of [LANG, "en"]) { const r = await api("dex-ids/" + n, lang).catch(() => null); const c = (Array.isArray(r) ? r : r?.cards) || []; const seen = new Set(cards.map((x) => x.id)); cards.push(...c.filter((x) => !seen.has(x.id)).map((x) => ({ ...x, _l: lang }))); }
  } else {
    const [de, en] = await Promise.all([api("cards?name=" + encodeURIComponent(q)).catch(() => []), api("cards?name=" + encodeURIComponent(q), "en").catch(() => [])]);
    const seen = new Set((de || []).map((x) => x.id));
    cards = [...(de || []).map((x) => ({ ...x, _l: LANG })), ...(en || []).filter((x) => !seen.has(x.id)).map((x) => ({ ...x, _l: "en" }))];
  }
  const list = await setList(), idx = Object.fromEntries(list.map((x, i) => [x.id, i])), names = Object.fromEntries(list.map((x) => [x.id, x.name])), own = ownedIds();
  cards.sort((a, b) => (idx[setIdOf(a.id)] ?? 1e5) - (idx[setIdOf(b.id)] ?? 1e5) || String(a.localId).localeCompare(String(b.localId), "de", { numeric: true }));
  const total = cards.length; cards = cards.slice(0, 200);
  box.innerHTML = total ? `<p class="mut">${total} Karten${total > 200 ? " (die neuesten 200)" : ""} · ✓ = in eurer Sammlung</p><div class="grid">${cards.map((c) => `
    <button class="tile" data-card="${esc(c.id)}">${own.has(c.id) ? '<span class="qty" style="background:var(--ok)">✓</span>' : ""}<img loading="lazy" alt="" data-cid="${esc(c.id)}" src="${esc(img(c.image))}">
      <b>${esc(c.name)}</b><span class="mut" style="display:block;font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(names[setIdOf(c.id)] || setIdOf(c.id))} · ${esc(c.localId)}</span></button>`).join("")}</div>` : '<p class="mut">Nichts gefunden.</p>';
  fixImages(box);
  box.querySelectorAll("[data-card]").forEach((b) => b.onclick = () => openNew(b.dataset.card));
}
async function showSet(id) {
  const box = $("findRes");
  box.innerHTML = '<p class="mut"><span class="spin"></span> Lade Set…</p>';
  let s = await api("sets/" + encodeURIComponent(id)).catch(() => null);
  if (!s?.cards?.length) s = await api("sets/" + encodeURIComponent(id), "en").catch(() => null) || s;
  const own = ownedIds(), cards = s?.cards || [], have = cards.filter((c) => own.has(c.id)).length;
  box.innerHTML = `<button class="btn sec small" id="fBack">‹ Alle Sets</button>
    <h3 class="ph" style="margin-top:12px">${esc(s?.name || id)}</h3>
    <p class="mut">${cards.length} Karten · ihr habt ${have} · ✓ = in eurer Sammlung</p>
    <label style="display:flex;gap:8px;align-items:center;color:var(--ink);margin-bottom:8px"><input type="checkbox" id="fMiss" style="width:auto;min-height:0"> nur fehlende</label>
    <div class="grid" id="fGrid">${cards.map((c) => `<button class="tile" data-card="${esc(c.id)}" data-own="${own.has(c.id) ? 1 : 0}">${own.has(c.id) ? '<span class="qty" style="background:var(--ok)">✓</span>' : ""}<img loading="lazy" alt="" data-cid="${esc(c.id)}" src="${esc(img(c.image))}"><b>${esc(c.name)}</b><span class="mut" style="font-size:12px">${esc(c.localId)}</span></button>`).join("") || '<p class="mut">Keine Karten.</p>'}</div>`;
  fixImages(box);
  $("fBack").onclick = () => renderFind();
  $("fMiss").onchange = () => $("fGrid").querySelectorAll("[data-own]").forEach((t) => t.style.display = $("fMiss").checked && t.dataset.own === "1" ? "none" : "");
  box.querySelectorAll("[data-card]").forEach((b) => b.onclick = () => openNew(b.dataset.card));
}
})();
