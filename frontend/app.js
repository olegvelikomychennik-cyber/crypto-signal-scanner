/* Crypto 15M Signal Scanner — dashboard logic (vanilla JS, no dependencies).
 *
 * Data flow:
 *  - /data/*.json files are refreshed every 60 s (produced by the Python engine
 *    every 15 min via GitHub Actions). The "last data update" label always shows
 *    the browser refresh time of those files.
 *  - Live prices are fetched directly from Binance's public ticker every 20 s.
 *    A price is labelled "LIVE" ONLY when that browser fetch succeeded; if it
 *    fails we fall back to the scan-time price and label it "SCAN".
 *  - Performance metrics for the selected date range are recomputed client-side
 *    from signals.json with the same definitions as the Python engine
 *    (win rate = wins / (wins + losses); ambiguous/expired excluded).
 */
"use strict";

const DATA_INTERVAL_MS = 60_000;
const PRICE_INTERVAL_MS = 20_000;
const PRICE_ENDPOINTS = [
  "https://fapi.binance.com/fapi/v1/ticker/price",
  "https://www.binance.com/fapi/v1/ticker/price",
];

const TZ = "Asia/Kuala_Lumpur";
const $ = (id) => document.getElementById(id);
const fmtTime = (ms) => ms ? new Date(ms).toLocaleString("ru-RU", {
  timeZone: TZ, hour12: false, day: "2-digit", month: "short",
  hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "—";
const fmtClock = (ms) => ms ? new Date(ms).toLocaleTimeString("ru-RU", {
  timeZone: TZ, hour12: false }) : "—";
const fmtPrice = (v) => v == null ? "—" : Number(v).toLocaleString("en-US", { maximumFractionDigits: 6 });
const fmtAgo = (ms) => {
  if (!ms) return "—";
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 90) return `${Math.round(s)} сек. назад`;
  if (s < 5400) return `${Math.round(s / 60)} мин. назад`;
  return `${(s / 3600).toFixed(1)} ч назад`;
};
const fmtDur = (ms) => {
  if (ms == null) return "—";
  const m = Math.round(ms / 60000);
  if (m < 60) return `${m} мин.`;
  return `${Math.floor(m / 60)} ч ${m % 60} мин.`;
};

const UI_LABELS = {
  HEALTHY: "НОРМА", DEGRADED: "СБОЙ", STALE: "УСТАРЕЛИ", OFFLINE: "НЕТ СВЯЗИ",
  FAILED: "ОШИБКА", UNKNOWN: "НЕИЗВЕСТНО", OK: "РАБОТАЕТ", FRESH: "АКТУАЛЬНЫЕ",
  LIVE: "АКТУАЛЬНЫЕ",
  WAITING_TRIGGER: "ОЖИДАЕТ ТРИГГЕРА", TRIGGERED: "АКТИВЕН",
  WIN: "ПРИБЫЛЬ", LOSS: "УБЫТОК", EXPIRED: "ИСТЁК", AMBIGUOUS: "НЕОДНОЗНАЧНО",
  CANCELLED: "ОТМЕНЁН",
  TRENDING_UP: "ВОСХОДЯЩИЙ ТРЕНД", TRENDING_DOWN: "НИСХОДЯЩИЙ ТРЕНД",
  RANGING: "БОКОВОЕ ДВИЖЕНИЕ", MIXED: "СМЕШАННЫЙ",
  bullish: "бычий", bearish: "медвежий", neutral: "нейтральный", unknown: "неизвестно",
  strong_bullish: "сильно бычий", strong_bearish: "сильно медвежий",
  bullish_alignment: "бычье согласование", bearish_alignment: "медвежье согласование",
  DISCOUNT: "ДИСКОНТ", PREMIUM: "ПРЕМИЯ",
  ASIA: "АЗИЯ", LONDON: "ЛОНДОН", NEW_YORK: "НЬЮ-ЙОРК", OFF: "ВНЕ СЕССИИ",
};
const uiLabel = (value) => UI_LABELS[value] || String(value ?? "—").replaceAll("_", " ");

const state = {
  signals: [], status: null, snapshots: [], performance: null, screener: null,
  lastDataUpdate: null, embeddedLoaded: false,
  livePrices: {}, liveOk: false, liveAt: null,
  activeFilter: new Set(["A+", "A", "B+"]),
  perfRange: 7, histRange: 7, histDir: "all", histQuality: "all",
  histOutcome: "all", histSearch: "",
  screenerSearch: "", screenerSort: { key: "rank", dir: 1 },
};

/* ------------------------------------------------------------------ data */
async function loadJSON(name) {
  const res = await fetch(`data/${name}?t=${Date.now()}`, { cache: "no-store" });
  if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
  return res.json();
}

async function refreshData() {
  try {
    const [signals, status, snapshots, performance, screener] = await Promise.all([
      loadJSON("signals.json"), loadJSON("system-status.json"),
      loadJSON("market-snapshots.json").catch(() => []),
      loadJSON("performance.json").catch(() => null),
      loadJSON("universe-snapshot.json").catch(() => null),
    ]);
    state.signals = Array.isArray(signals?.signals) ? signals.signals : [];
    state.status = status || null;
    state.snapshots = Array.isArray(snapshots) ? snapshots : [];
    state.performance = performance;
    state.screener = screener;
    state.lastDataUpdate = Date.now();
    state.embeddedLoaded = false;
    $("preview-notice").classList.add("hidden");
    renderAll();
  } catch (err) {
    // No reachable data files (offline file:// open, sandboxed preview, blocked
    // network): fall back to the snapshot embedded at build time, if present.
    if (window.__EMBEDDED_DATA__ && !state.embeddedLoaded) {
      const d = window.__EMBEDDED_DATA__;
      state.signals = Array.isArray(d.signals?.signals) ? d.signals.signals : [];
      state.status = d.status || null;
      state.snapshots = Array.isArray(d.snapshots) ? d.snapshots : [];
      state.performance = d.performance || null;
      state.screener = d.screener || null;
      state.lastDataUpdate = d.builtAt || null;
      state.embeddedLoaded = true;
      renderAll();
    }
    console.warn("data refresh failed:", err);
    $("preview-notice").classList.remove("hidden");
  }
}

/* live prices from the browser (Binance public ticker, CORS-enabled) */
async function refreshPrices() {
  const symbols = [...new Set(state.signals
    .filter(s => s.status === "WAITING_TRIGGER" || s.status === "TRIGGERED")
    .map(s => s.symbol))];
  if (!symbols.length) { state.liveOk = false; renderTopChips(); return; }
  for (const base of PRICE_ENDPOINTS) {
    try {
      const qs = encodeURIComponent(JSON.stringify(symbols.slice(0, 40)));
      const res = await fetch(`${base}?symbols=${qs}`, { cache: "no-store" });
      if (!res.ok) continue;
      const rows = await res.json();
      if (!Array.isArray(rows)) continue;
      rows.forEach(r => { state.livePrices[r.symbol] = parseFloat(r.price); });
      state.liveOk = true;
      state.liveAt = Date.now();
      renderTopChips(); renderActive(); renderRecent();
      return;
    } catch (_) { /* try next endpoint */ }
  }
  state.liveOk = false;
  renderTopChips(); renderActive(); renderRecent();
}

/* ------------------------------------------------------------------ render */
function renderAll() {
  renderTopChips();
  renderStatus();
  renderOverview();
  renderScreener();
  renderActive();
  renderRecent();
  renderFunnel();
  renderPerformance();
  renderHistory();
  renderLogs();
  $("ft-version").textContent = state.status?.version ? `версия движка ${state.status.version}` : "";
}

/* Health as reported by the last scan is a statement about THAT scan, not
 * about now. If the scheduler stopped (GitHub cron skips runs, a workflow got
 * disabled, the repo went quiet) the last scan can say HEALTHY forever while
 * the page shows hours-old prices. Age is measured in the browser against
 * wall-clock time and always overrides the stored health. */
const STALE_AFTER_MS = 45 * 60_000;    // 3 missed 15-minute scans
const OFFLINE_AFTER_MS = 3 * 3600_000; // no successful scan for 3 hours

function dataAgeMs() {
  const st = state.status;
  const last = st?.lastScan?.executedAt ?? st?.lastSuccessfulScan;
  return last ? Math.max(0, Date.now() - last) : null;
}

/** Effective health = stored health downgraded by how old the data actually is. */
function effectiveHealth() {
  const stored = state.status?.health ?? "UNKNOWN";
  const age = dataAgeMs();
  if (age == null) return { level: stored, age, stale: false };
  if (age >= OFFLINE_AFTER_MS) return { level: "OFFLINE", age, stale: true };
  if (age >= STALE_AFTER_MS) return { level: "STALE", age, stale: true };
  return { level: stored, age, stale: false };
}

function renderTopChips() {
  const st = state.status;
  const { level: health, age, stale } = effectiveHealth();
  const chip = $("chip-health");
  chip.textContent =
    health === "HEALTHY" ? "СИСТЕМА РАБОТАЕТ" :
    health === "DEGRADED" ? "СБОЙ В РАБОТЕ" :
    health === "STALE" ? "ДАННЫЕ УСТАРЕЛИ" :
    health === "OFFLINE" ? "СКАНЕР НЕ РАБОТАЕТ" :
    health === "FAILED" ? "СИСТЕМА НЕ РАБОТАЕТ" : "…";
  chip.className = "chip " + (health === "HEALTHY" ? "chip-ok" :
    (health === "DEGRADED" || health === "STALE") ? "chip-warn" : "chip-bad");
  const last = st?.lastScan?.executedAt;
  // Always show how old the data is, not just when the scan happened -- a
  // bare timestamp reads as "current" to anyone who does not check the date.
  $("chip-lastscan").textContent = last
    ? `последнее сканирование ${fmtClock(last)} MYT · ${fmtAgo(last)}`
    : "последнее сканирование —";
  const next = st?.nextExpectedScanAt;
  $("chip-nextscan").textContent = next ? `следующее ~${fmtClock(next)} MYT` : "следующее —";
  const pm = $("chip-price-mode");
  if (state.liveOk) {
    pm.textContent = `АКТУАЛЬНАЯ ЦЕНА ${fmtClock(state.liveAt)}`;
    pm.className = "chip chip-ok";
  } else {
    pm.textContent = "цена: на момент сканирования";
    pm.className = "chip";
  }
  $("data-updated").textContent = state.lastDataUpdate
    ? `Обновление данных: ${fmtTime(state.lastDataUpdate)}${state.embeddedLoaded ? " (встроенный снимок — автономный файл)" : ""}`
    : "Обновление данных: —";

  const notice = $("health-notice");
  const ageTxt = age != null ? fmtDur(age) : "неизвестно";
  if (health === "OFFLINE") {
    notice.textContent = `⛔ Успешного сканирования не было ${ageTxt}. Похоже, планировщик остановлен — ` +
      `всё ниже является историческим снимком, а НЕ текущим состоянием рынка. Не принимайте решения по этим уровням.`;
    notice.classList.remove("hidden");
  } else if (health === "STALE") {
    notice.textContent = `⚠ Данные устарели на ${ageTxt} (сканирование ожидается каждые 15 мин.). ` +
      `Запуски были задержаны или пропущены — цены и сигналы могут быть неактуальны.`;
    notice.classList.remove("hidden");
  } else if (health === "FAILED") {
    notice.textContent = "⚠ ПОСЛЕДНЕЕ сканирование завершилось ошибкой — API недоступен. Показаны данные последнего успешного сканирования. Симулированные данные не используются.";
    notice.classList.remove("hidden");
  } else if (health === "DEGRADED") {
    notice.textContent = "⚠ Последнее сканирование завершилось с неполными данными (часть символов не обработана или данные задержаны).";
    notice.classList.remove("hidden");
  } else notice.classList.add("hidden");
  document.body.classList.toggle("data-stale", stale);
}

function renderStatus() {
  const st = state.status; if (!st) return;
  const ls = st.lastScan || {};
  const eff = effectiveHealth();
  $("st-system").textContent = uiLabel(eff.level);
  $("st-health-sub").textContent = eff.stale
    ? `данные устарели на ${fmtDur(eff.age)} · статус сканирования: ${uiLabel(st.health)}`
    : (ls.status ? `сканирование: ${uiLabel(ls.status)}` : "—");
  $("st-lastscan").textContent = ls.executedAt
    ? `${fmtClock(ls.executedAt)} (${fmtAgo(ls.executedAt)})` : "—";
  $("st-jitter").textContent = ls.jitterSeconds != null ? `по расписанию ${fmtClock(ls.scheduledAt)} · отклонение ${ls.jitterSeconds} с` : "—";
  $("st-nextscan").textContent = st.nextExpectedScanAt ? fmtClock(st.nextExpectedScanAt) : "—";
  $("st-duration").textContent = ls.durationMs != null ? (ls.durationMs / 1000).toFixed(1) + " с" : "—";
  $("st-symbols").textContent = `${ls.symbolsValid ?? 0}/${ls.symbolsScanned ?? 0} обработано · ошибок: ${ls.dataFailures ?? 0}`;
  $("st-universe").textContent = `${ls.universeSize ?? st.universeSize ?? "—"} пар`;
  $("st-universe-src").textContent = ls.universeSource ? `источник: ${ls.universeSource}` : "—";
  const api = ls.apiHealth ?? "—";
  $("st-api").textContent = uiLabel(api);
  $("st-api-reqs").textContent = ls.apiStats ? `${ls.apiStats.requests ?? 0} запросов · ошибок: ${ls.apiStats.errors ?? 0} · повторов: ${ls.apiStats.retries ?? 0}` : "—";
  const fresh = ls.dataFreshness ?? {};
  $("st-fresh").textContent = uiLabel(fresh.label);
  $("st-fresh-age").textContent = fresh.ageSeconds != null ? `возраст свечи: ${fmtDur(fresh.ageSeconds * 1000)}` : "—";
  const active = state.signals.filter(s => s.status === "WAITING_TRIGGER" || s.status === "TRIGGERED");
  $("st-active").textContent = active.length;
  $("st-active-sub").textContent = `${active.filter(s => s.status === "TRIGGERED").length} активных · ${active.filter(s => s.status === "WAITING_TRIGGER").length} ожидают`;
}

function renderOverview() {
  const snap = state.snapshots[state.snapshots.length - 1];
  const bar = $("breadth-bar"), legend = $("breadth-legend");
  bar.innerHTML = ""; legend.innerHTML = "";
  if (!snap) return;
  const colors = { TRENDING_UP: "var(--green)", TRENDING_DOWN: "var(--red)",
                   RANGING: "var(--amber)", MIXED: "var(--blue)" };
  const total = Object.values(snap.breadth || {}).reduce((a, b) => a + b, 0) || 1;
  for (const [k, v] of Object.entries(snap.breadth || {})) {
    if (!v) continue;
    const seg = document.createElement("div");
    seg.className = "seg";
    seg.style.background = colors[k] || "var(--muted)";
    seg.style.width = `${(v / total) * 100}%`;
    seg.title = `${uiLabel(k)}: ${v}`;
    if (v / total > 0.08) seg.textContent = v;
    bar.appendChild(seg);
    const li = document.createElement("span");
    li.innerHTML = `<span class="dot" style="background:${colors[k]}"></span>${uiLabel(k)} · ${v} (${Math.round(100 * v / total)}%)`;
    legend.appendChild(li);
  }
  const top = snap.topVolume || [];
  $("top-volume").innerHTML = top.slice(0, 10).map((t, i) =>
    `<li><span><span class="rank">#${i + 1}</span>${t.symbol}</span>
     <span>$${Number(t.quoteVolume / 1e6).toFixed(1)}M</span></li>`).join("");
}

/* --------------------------------------------------- universe screener */
function renderScreener() {
  const tbody = document.querySelector("#screener-table tbody");
  const rows = state.screener?.rows || [];
  $("screener-meta").textContent = rows.length
    ? `${rows.length} пар · снимок ${fmtTime(state.screener.generatedAt)} · источник: ${state.screener.universeSource || "—"}`
    : "";
  $("screener-empty").classList.toggle("hidden", rows.length > 0);
  let list = rows;
  if (state.screenerSearch)
    list = list.filter(r => r.symbol.toLowerCase().includes(state.screenerSearch));
  const { key, dir } = state.screenerSort;
  list = [...list].sort((a, b) => {
    const va = a[key], vb = b[key];
    if (typeof va === "number" || typeof vb === "number")
      return ((va ?? -1e9) - (vb ?? -1e9)) * dir;
    return String(va ?? "").localeCompare(String(vb ?? "")) * dir;
  });
  const biasCls = (b) => b?.includes("bullish") ? "dir-l" : (b?.includes("bearish") ? "dir-s" : "");
  tbody.innerHTML = list.slice(0, 120).map(r => {
    const f = r.fundingRatePct;
    const fCls = f == null ? "" : (Math.abs(f) >= 0.05 ? "funding-hot" : "");
    return `<tr>
      <td class="muted">${r.rank || ""}</td>
      <td><b>${r.symbol}</b></td>
      <td>${fmtPrice(r.price)}</td>
      <td class="${biasCls(r.bias1d)}">${uiLabel(r.bias1d)}</td>
      <td class="${biasCls(r.bias4h)}">${uiLabel(r.bias4h)}</td>
      <td class="${biasCls(r.bias1h)}">${uiLabel(r.bias1h)}</td>
      <td>${uiLabel(r.regime)}</td>
      <td>${r.rsi == null ? "—" : r.rsi.toFixed(0)}</td>
      <td>${r.adx == null ? "—" : r.adx.toFixed(0)}</td>
      <td>${r.atrPercent == null ? "—" : r.atrPercent.toFixed(2)}</td>
      <td>${r.relVolume == null ? "—" : r.relVolume.toFixed(2)}</td>
      <td class="${fCls}">${f == null ? "—" : f.toFixed(4)}</td>
    </tr>`;
  }).join("");
}

function signalCard(s) {
  const long = s.direction === "LONG";
  const live = state.livePrices[s.symbol];
  const price = state.liveOk && live != null ? live : s.currentPrice;
  const priceLbl = state.liveOk && live != null ? "АКТУАЛЬНАЯ ЦЕНА" : "ЦЕНА НА МОМЕНТ СКАНИРОВАНИЯ";
  const trigger = s.triggerPrice;
  const gapPct = trigger ? ((price - trigger) / trigger * 100) : null;
  const gapTxt = gapPct == null ? "" :
    (s.status === "WAITING_TRIGGER"
      ? (long ? `до срабатывания +${Math.max(0, ((trigger - price) / price) * 100).toFixed(2)}%`
              : `до срабатывания −${Math.max(0, ((price - trigger) / price) * 100).toFixed(2)}%`)
      : `исполнено по ${fmtPrice(s.entryPrice)}`);
  const zone = Array.isArray(s.entryZone) ? s.entryZone : [null, null];
  const f = s.fvg, ob = s.orderBlock;
  const card = document.createElement("div");
  card.className = `sig-card ${long ? "long" : "short"}`;
  card.innerHTML = `
    <div class="sig-head">
      <span class="sig-symbol">${s.symbol} <span class="sig-dir">${s.direction === "LONG" ? "ЛОНГ" : "ШОРТ"}</span></span>
      <span class="sig-quality q-${s.quality}">${s.quality} · ${Number(s.score).toFixed(1)}/100</span>
    </div>
    <div class="sig-price-row">
      <div class="price-box">
        <span class="lbl">${priceLbl} <span>${state.liveOk && live != null ? fmtAgo(state.liveAt) : fmtAgo(s.currentPriceAt)}</span></span>
        <div class="val">${fmtPrice(price)}</div>
      </div>
      <div class="price-box">
        <span class="lbl">ТРИГГЕР</span>
        <div class="val">${fmtPrice(trigger)}</div>
        <div class="trigger-gap">${gapTxt}</div>
      </div>
    </div>
    <div class="sig-levels">
      <div class="lvl"><span class="lbl">Зона входа</span><div class="val">${fmtPrice(zone[0])}–${fmtPrice(zone[1])}</div></div>
      <div class="lvl tp"><span class="lbl">Тейк-профит</span><div class="val">${fmtPrice(s.takeProfit)}</div></div>
      <div class="lvl sl"><span class="lbl">Стоп-лосс</span><div class="val">${fmtPrice(s.stopLoss)}</div></div>
      <div class="lvl rr"><span class="lbl">Риск / прибыль</span><div class="val">1 : ${Number(s.riskReward).toFixed(2)}</div></div>
      <div class="lvl"><span class="lbl">Тренд 4H</span><div class="val">${uiLabel(s.htf4hBias)}</div></div>
      <div class="lvl"><span class="lbl">Тренд 1H</span><div class="val">${uiLabel(s.htf1hBias)}</div></div>
    </div>
    <div class="sig-meta">
      <span class="tag on">снятие ликвидности ${s.liquiditySweep ? "@" + fmtPrice(s.liquiditySweep.level) : "—"}</span>
      <span class="tag ${s.structure?.event?.startsWith("CHoCH") ? "on" : ""}">${s.structure?.event ?? "—"}</span>
      <span class="tag ${s.displacement ? "on" : "off"}">импульс ${s.displacement ? "✓" : "✗"}</span>
      <span class="tag ${f ? "on" : "off"}">FVG ${f ? "@" + fmtPrice(f.bottom) + "–" + fmtPrice(f.top) : "✗"}</span>
      <span class="tag ${ob ? "on" : "off"}">Блок ордеров ${ob ? "@" + fmtPrice(ob.bottom) + "–" + fmtPrice(ob.top) : "✗"}</span>
      <span class="tag">объём ${Number(s.relativeVolume).toFixed(2)}×</span>
      <span class="tag">RSI ${Number(s.rsi).toFixed(0)}</span>
      <span class="tag">ADX ${Number(s.adx).toFixed(0)}</span>
      <span class="tag">${uiLabel(s.marketRegime)}</span>
      <span class="tag">Тренд 1D: ${uiLabel(s.htf1dBias || "unknown")}</span>
      ${s.session ? `<span class="tag ${s.session !== "OFF" ? "on" : "off"}">${uiLabel(s.session)} · KZ</span>` : ""}
      ${s.fundingRatePct != null ? `<span class="tag ${s.fundingExtreme ? "hot" : ""}">ставка финансирования ${s.fundingRatePct.toFixed(4)}%/8ч${s.fundingExtreme ? " ⚠" : ""}</span>` : ""}
      ${s.rangeLabel ? `<span class="tag ${s.rangeLabel === "DISCOUNT" || s.rangeLabel === "PREMIUM" ? "on" : ""}">${uiLabel(s.rangeLabel)} ${(s.rangePosition * 100).toFixed(0)}%</span>` : ""}
    </div>
    <div class="sig-status">
      <span class="status-badge st-${s.status}">${s.status.replace("_", " ")}</span>
      <span class="sig-time">создан ${fmtTime(s.generatedAt)} · ${s.timeframe}</span>
    </div>`;
  return card;
}

function renderActive() {
  const grid = $("active-grid"), empty = $("active-empty");
  const active = state.signals
    .filter(s => (s.status === "WAITING_TRIGGER" || s.status === "TRIGGERED")
                 && state.activeFilter.has(s.quality))
    .sort((a, b) => b.score - a.score || b.generatedAt - a.generatedAt);
  grid.innerHTML = "";
  empty.classList.toggle("hidden", state.signals
    .filter(s => s.status === "WAITING_TRIGGER" || s.status === "TRIGGERED").length > 0);
  const order = { "A+": 0, "A": 1, "B+": 2 };
  active.sort((a, b) => (order[a.quality] ?? 9) - (order[b.quality] ?? 9) || b.score - a.score);
  active.forEach(s => grid.appendChild(signalCard(s)));
}

function renderRecent() {
  const tbody = document.querySelector("#recent-table tbody");
  const recent = [...state.signals].sort((a, b) => b.generatedAt - a.generatedAt).slice(0, 10);
  $("recent-empty").classList.toggle("hidden", recent.length > 0);
  tbody.innerHTML = recent.map(s => `
    <tr>
      <td>${fmtTime(s.generatedAt)}</td>
      <td><b>${s.symbol}</b></td>
      <td class="${s.direction === "LONG" ? "dir-l" : "dir-s"}">${s.direction === "LONG" ? "ЛОНГ" : "ШОРТ"}</td>
      <td class="sig-quality q-${s.quality}">${s.quality} ${Number(s.score).toFixed(0)}</td>
      <td>${fmtPrice(s.triggerPrice)}</td>
      <td>${fmtPrice(s.takeProfit)}</td>
      <td>${fmtPrice(s.stopLoss)}</td>
      <td>1:${Number(s.riskReward).toFixed(2)}</td>
      <td><span class="status-badge st-${s.status}">${uiLabel(s.status)}</span></td>
    </tr>`).join("");
}

/* --------------------------------------------------- performance (JS mirror) */
function perfFor(rangeDays) {
  const since = rangeDays ? Date.now() - rangeDays * 864e5 : 0;
  const sigs = state.signals.filter(s => s.generatedAt >= since);
  const count = (st) => sigs.filter(s => s.status === st).length;
  const wins = count("WIN"), losses = count("LOSS");
  const rWins = sigs.filter(s => s.status === "WIN").map(s => s.rMultiple ?? 0);
  const rLosses = sigs.filter(s => s.status === "LOSS").map(s => s.rMultiple ?? 0);
  const grossW = rWins.reduce((a, b) => a + b, 0);
  const grossL = Math.abs(rLosses.reduce((a, b) => a + b, 0));
  const byDir = (d) => {
    const sub = sigs.filter(s => s.direction === d);
    const w = sub.filter(s => s.status === "WIN").length;
    const l = sub.filter(s => s.status === "LOSS").length;
    return { w, l, n: w + l, wr: w + l ? (100 * w / (w + l)) : null };
  };
  const byQ = (q) => {
    const sub = sigs.filter(s => s.quality === q);
    const w = sub.filter(s => s.status === "WIN").length;
    const l = sub.filter(s => s.status === "LOSS").length;
    return { w, l, n: w + l, wr: w + l ? (100 * w / (w + l)) : null };
  };
  return {
    total: sigs.length, waiting: count("WAITING_TRIGGER"), triggeredOpen: count("TRIGGERED"),
    wins, losses, expired: count("EXPIRED"), ambiguous: count("AMBIGUOUS"), cancelled: count("CANCELLED"),
    resolved: wins + losses,
    winRate: wins + losses ? 100 * wins / (wins + losses) : null,
    pf: grossL > 0 ? grossW / grossL : null,
    avgRr: sigs.length ? sigs.reduce((a, s) => a + (s.riskReward || 0), 0) / sigs.length : null,
    avgScore: sigs.length ? sigs.reduce((a, s) => a + (s.score || 0), 0) / sigs.length : null,
    long: byDir("LONG"), short: byDir("SHORT"),
    q: { "A+": byQ("A+"), "A": byQ("A"), "B+": byQ("B+") },
    sigs,
  };
}

function renderPerformance() {
  const p = perfFor(state.perfRange);
  $("pf-total").textContent = p.total;
  $("pf-waiting").textContent = `${p.waiting} ожидают · ${p.triggeredOpen} активны`;
  $("pf-resolved").textContent = p.resolved;
  $("pf-split").textContent = `${p.wins} прибыль · ${p.losses} убыток · ${p.expired} истекло · ${p.ambiguous} неоднозначно · ${p.cancelled} отменено`;
  $("pf-winrate").textContent = p.winRate == null ? "—" + "" : p.winRate.toFixed(1) + "%";
  $("pf-winrate-n").textContent = `по ${p.wins} прибыльным из ${p.resolved} закрытых сделок`;
  $("pf-pf").textContent = p.pf == null ? "—" : p.pf.toFixed(2);
  $("pf-rr").textContent = p.avgRr == null ? "—" : "1:" + p.avgRr.toFixed(2);
  $("pf-score").textContent = p.avgScore == null ? "—" : `средний балл ${p.avgScore.toFixed(1)}`;

  const st = state.performance;
  $("pf-streaks").textContent = st ? `${st.maxWinningStreak ?? 0} / ${st.maxLosingStreak ?? 0}` : "—";
  $("pf-times").textContent = st && st.avgTimeToTpMs != null
    ? `среднее до тейк-профита ${fmtDur(st.avgTimeToTpMs)} · до стоп-лосса ${fmtDur(st.avgTimeToSlMs ?? null)}` : "—";

  const eng = state.performance || {};
  $("pf-expectancy").textContent = eng.expectancyR == null ? "—" : (eng.expectancyR > 0 ? "+" : "") + eng.expectancyR.toFixed(3) + "R";
  $("pf-maxdd").textContent = eng.maxDrawdownR == null ? "—" : "-" + eng.maxDrawdownR.toFixed(2) + "R";
  $("pf-sharpe").textContent = eng.sharpeR == null ? "—" : eng.sharpeR.toFixed(2);
  const slip = eng.slippage || {};
  $("pf-slip").textContent = slip.avgPct == null ? "—" : slip.avgPct.toFixed(3) + "%";
  $("pf-slip-n").textContent = `триггер / исполнение · сделок: ${slip.fills || 0} · макс. ${slip.maxPct == null ? "—" : slip.maxPct.toFixed(3) + "%"}`;
  const mc = eng.monteCarlo;
  $("pf-mc").textContent = mc ? `${mc.terminalRp50 > 0 ? "+" : ""}${mc.terminalRp50}R` : "—";
  $("pf-mc-sub").textContent = mc ? `моделирование ${mc.paths}×${mc.tradesPerPath} сделок (p5 ${mc.terminalRp5}R · p95 ${mc.terminalRp95}R)` : "нужно ≥ 5 закрытых сделок";
  $("pf-mcdd").textContent = mc ? "-" + mc.maxDDp95 + "R" : "—";

  const cal = eng.scoreCalibration || {};
  const ctbody = document.querySelector("#calibration-table tbody");
  ctbody.innerHTML = ["A+", "A", "B+"].map(q => {
    const c = cal[q];
    if (!c) return `<tr><td class="sig-quality q-${q}">${q}</td><td colspan="6" class="muted">пока нет данных</td></tr>`;
    const ci = c.wilson95 || {};
    return `<tr>
      <td class="sig-quality q-${q}">${q}</td>
      <td>${c.signals}</td><td>${c.resolved}</td><td class="dir-l">${c.wins}</td>
      <td class="dir-s">${c.losses}</td>
      <td>${c.winRate == null ? "—" : c.winRate.toFixed(1) + "%"}</td>
      <td>${ci.lower == null ? "—" : ci.lower + "% – " + ci.upper + "%"}</td>
    </tr>`;
  }).join("");

  drawEquityChart(p.sigs);
  drawQualityChart(p);
  drawDirectionChart(p);
  drawOutcomeChart(p);
}

/* --------------------------------------------------- SVG charts (no libs) */
const NS = "http://www.w3.org/2000/svg";
function svgEl(tag, attrs) {
  const el = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
}

function drawEquityChart(sigs) {
  const box = $("chart-equity"); box.innerHTML = "";
  const resolved = sigs.filter(s => s.status === "WIN" || s.status === "LOSS")
    .sort((a, b) => (a.closedAt ?? 0) - (b.closedAt ?? 0));
  if (resolved.length < 2) {
    box.innerHTML = `<div class="empty">Для графика нужно ≥ 2 закрытых сделок
      (сейчас ${resolved.length}). История будет пополняться по мере закрытия сигналов.</div>`;
    return;
  }
  const W = 560, H = 190, PAD = 28;
  let cum = 0;
  const pts = resolved.map(s => { cum += (s.rMultiple ?? 0); return cum; });
  const min = Math.min(0, ...pts), max = Math.max(1, ...pts);
  const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: "none" });
  const x = (i) => PAD + (i / (pts.length - 1)) * (W - 2 * PAD);
  const y = (v) => H - PAD - ((v - min) / (max - min)) * (H - 2 * PAD);
  [0, 0.5, 1].forEach(f => svg.appendChild(svgEl("line", {
    x1: PAD, x2: W - PAD, y1: y(min + f * (max - min)), y2: y(min + f * (max - min)),
    class: "grid-line" })));
  const zero = svgEl("line", { x1: PAD, x2: W - PAD, y1: y(0), y2: y(0), class: "zero-line" });
  svg.appendChild(zero);
  const path = pts.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
  svg.appendChild(svgEl("path", { d: path, fill: "none", stroke: pts[pts.length - 1] >= 0 ? "var(--green)" : "var(--red)", "stroke-width": 2 }));
  const last = svgEl("circle", { cx: x(pts.length - 1), cy: y(pts[pts.length - 1]), r: 3.5,
    fill: pts[pts.length - 1] >= 0 ? "var(--green)" : "var(--red)" });
  svg.appendChild(last);
  const label = svgEl("text", { x: W - PAD, y: Math.max(12, y(pts[pts.length - 1]) - 8),
    "text-anchor": "end", class: "bar-label" });
  label.textContent = `${pts[pts.length - 1] >= 0 ? "+" : ""}${pts[pts.length - 1].toFixed(1)}R за ${pts.length} сделок`;
  svg.appendChild(label);
  box.appendChild(svg);
}

function drawQualityChart(p) {
  const box = $("chart-quality"); box.innerHTML = "";
  const rows = ["A+", "A", "B+"].map(q => ({ q, ...p.q[q] }));
  const W = 560, H = 190, rowH = 44, pad = 46, barW = W - pad - 90;
  const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}` });
  rows.forEach((r, i) => {
    const y0 = 16 + i * rowH;
    const n = r.w + r.l || 1;
    const wl = (r.w / n) * barW, ll = (r.l / n) * barW;
    svg.appendChild(svgEl("text", { x: pad - 8, y: y0 + 14, "text-anchor": "end", class: "axis-label" })).textContent = r.q;
    svg.appendChild(svgEl("rect", { x: pad, y: y0, width: Math.max(wl, 0), height: 20, rx: 3, fill: "var(--green)" }));
    svg.appendChild(svgEl("rect", { x: pad + wl, y: y0, width: Math.max(ll, 0), height: 20, rx: 3, fill: "var(--red)" }));
    svg.appendChild(svgEl("text", { x: pad + barW + 8, y: y0 + 14, class: "bar-label" })).textContent =
      `П:${r.w} / У:${r.l}${r.wr != null ? ` · ${r.wr.toFixed(0)}%` : ""} (n=${r.n})`;
  });
  box.appendChild(svg);
}

function drawDirectionChart(p) {
  const box = $("chart-direction"); box.innerHTML = "";
  const W = 560, H = 190, rowH = 60, pad = 60, barW = W - pad - 120;
  const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}` });
  [["LONG", p.long, "var(--green)"], ["SHORT", p.short, "var(--red)"]].forEach(([name, d], i) => {
    const y0 = 24 + i * rowH;
    const n = d.w + d.l || 1;
    svg.appendChild(svgEl("text", { x: pad - 8, y: y0 + 14, "text-anchor": "end", class: "axis-label" })).textContent = name === "LONG" ? "ЛОНГ" : "ШОРТ";
    svg.appendChild(svgEl("rect", { x: pad, y: y0, width: barW, height: 20, rx: 3, fill: "var(--card-2)", stroke: "var(--line)" }));
    svg.appendChild(svgEl("rect", { x: pad, y: y0, width: Math.max((d.w / n) * barW, 0), height: 20, rx: 3, fill: d3color(name) }));
    svg.appendChild(svgEl("text", { x: pad + barW + 8, y: y0 + 14, class: "bar-label" })).textContent =
      `П:${d.w} / У:${d.l} · ${d.wr == null ? "—" : d.wr.toFixed(0) + "%"} (n=${d.n})`;
  });
  function d3color(name) { return name === "LONG" ? "var(--green)" : "var(--red)"; }
  box.appendChild(svg);
}

function drawOutcomeChart(p) {
  const box = $("chart-outcomes"); box.innerHTML = "";
  const parts = [["WIN", p.wins, "var(--green)"], ["LOSS", p.losses, "var(--red)"],
                 ["EXPIRED", p.expired, "var(--muted)"], ["AMBIGUOUS", p.ambiguous, "var(--violet)"],
                 ["CANCELLED", p.cancelled, "var(--amber)"]];
  const total = parts.reduce((a, [, v]) => a + v, 0) || 1;
  const W = 560, H = 190, rowH = 32, pad = 90, barW = W - pad - 80;
  const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}` });
  parts.forEach(([name, v, color], i) => {
    const y0 = 12 + i * rowH;
    svg.appendChild(svgEl("text", { x: pad - 8, y: y0 + 13, "text-anchor": "end", class: "axis-label" })).textContent = uiLabel(name);
    svg.appendChild(svgEl("rect", { x: pad, y: y0, width: Math.max((v / total) * barW, 1), height: 17, rx: 3, fill: color, opacity: .85 }));
    svg.appendChild(svgEl("text", { x: pad + (v / total) * barW + 6, y: y0 + 13, class: "bar-label" })).textContent = v;
  });
  box.appendChild(svg);
}

/* --------------------------------------------------- history table */
function renderHistory() {
  const p = perfFor(state.histRange);
  let rows = p.sigs;
  if (state.histDir !== "all") rows = rows.filter(s => s.direction === state.histDir.toUpperCase());
  if (state.histQuality !== "all") rows = rows.filter(s => s.quality === state.histQuality);
  if (state.histOutcome !== "all") rows = rows.filter(s => s.status === state.histOutcome);
  if (state.histSearch) rows = rows.filter(s => s.symbol.toLowerCase().includes(state.histSearch));
  rows.sort((a, b) => b.generatedAt - a.generatedAt);
  const tbody = document.querySelector("#history-table tbody");
  $("history-empty").classList.toggle("hidden", rows.length > 0);
  $("history-count").textContent = `Показано сигналов: ${rows.length} из ${state.signals.length}`;
  tbody.innerHTML = rows.slice(0, 300).map(s => {
    const dur = s.closedAt && s.triggeredAt ? s.closedAt - s.triggeredAt :
      (s.closedAt ? s.closedAt - s.generatedAt : null);
    return `<tr>
      <td>${fmtTime(s.generatedAt)}</td>
      <td><b>${s.symbol}</b></td>
      <td class="${s.direction === "LONG" ? "dir-l" : "dir-s"}">${s.direction === "LONG" ? "ЛОНГ" : "ШОРТ"}</td>
      <td>${Number(s.score).toFixed(1)}</td>
      <td class="sig-quality q-${s.quality}">${s.quality}</td>
      <td>${fmtPrice(s.triggerPrice)}</td>
      <td>${fmtPrice(s.entryZone?.[0])}–${fmtPrice(s.entryZone?.[1])}</td>
      <td>${fmtPrice(s.takeProfit)}</td>
      <td>${fmtPrice(s.stopLoss)}</td>
      <td>1:${Number(s.riskReward).toFixed(2)}</td>
      <td><span class="status-badge st-${s.status}">${uiLabel(s.status)}</span></td>
      <td>${s.rMultiple != null ? (s.rMultiple > 0 ? "+" : "") + Number(s.rMultiple).toFixed(2) + "R" : "—"}</td>
      <td>${fmtDur(dur)}</td>
    </tr>`;
  }).join("");
}

function renderLogs() {
  const logs = state.status?.logs ?? [];
  const tail = logs.slice(-140).reverse();
  $("log-box").innerHTML = tail.length
    ? tail.map(l => {
        const cls = l.level === "error" ? "lv-error" : l.level === "warn" ? "lv-warn" : "lv-info";
        const level = l.level === "error" ? "ОШИБ" : l.level === "warn" ? "ПРЕД" : "ИНФО";
        return `<span class="${cls}">[${fmtTime(l.ts)}] [${level}] ${escapeHtml(translateLogMessage(l.msg))}</span>`;
      }).join("\n")
    : "—";
}

function translateLogMessage(message) {
  const phrases = [
    ["no qualifying setups this scan -- zero signals generated", "На этом сканировании подходящих конфигураций нет — сигналы не созданы"],
    ["no valid symbol data -- marking scan FAILED, retaining previous data", "Нет корректных данных по инструментам — сканирование завершилось ошибкой, сохранены предыдущие данные"],
    ["scan FAILED -- retaining previous dashboard data", "Ошибка сканирования — сохранены предыдущие данные панели"],
    ["immutability violation reverted:", "Нарушение неизменности отменено:"],
    ["payload validation:", "Проверка данных:"],
    ["universe build failed:", "Не удалось сформировать набор инструментов:"],
    ["derivatives unavailable (funding):", "Данные ставок финансирования недоступны:"],
    ["derivatives: funding rates for", "Данные ставок финансирования для"],
    ["klines failed for", "Не удалось загрузить свечи для"],
    ["klines collected for", "Свечи загружены для"],
    ["rebuild skipped:", "сборка пропущена:"],
    ["invalid new signal", "Некорректный новый сигнал"],
    ["dry run -- no files written", "Пробный запуск — файлы не записаны"],
    ["SCAN COMPLETE", "СКАНИРОВАНИЕ ЗАВЕРШЕНО"],
    ["scan start", "Запуск сканирования"],
    ["scheduled=", "по расписанию="],
    [" actual=", " фактически="],
    ["(jitter ", "(отклонение "],
    ["universe:", "Набор инструментов:"],
    ["symbols selected from", "инструментов выбрано из"],
    ["USDT perp candidates", "кандидатов бессрочных контрактов USDT"],
    ["symbols scanned", "инструментов просканировано"],
    ["valid,", "корректно,"],
    ["data failures,", "ошибок данных,"],
    ["signals generated", "сигналов создано"],
    ["rejected ", "Отклонено "],
    ["HTF conflict", "конфликт старших таймфреймов"],
    ["HTF not aligned", "старшие таймфреймы не согласованы"],
    ["4H regime", "режим 4H"],
    ["RANGING", "БОКОВОЕ ДВИЖЕНИЕ"],
    ["relVol", "относительный объём"],
    ["volatility out of band", "волатильность вне допустимого диапазона"],
    ["outside", "вне диапазона"],
    ["< min", "< минимум"],
    ["and not emerging", "и тренд не формируется"],
    ["no CHoCH/BOS after sweep", "после снятия ликвидности нет CHoCH/BOS"],
    ["no displacement after structure event", "после изменения структуры нет импульса"],
    ["no liquidity sweep in window", "нет снятия ликвидности в заданном интервале"],
    ["late entry", "поздний вход"],
  ];
  return phrases.reduce((text, [from, to]) => text.replaceAll(from, to), String(message))
    .replace(/\b(strong_bullish|strong_bearish|bullish|bearish|neutral)\b/g, uiLabel);
}
const escapeHtml = (s) => String(s).replace(/[&<>"']/g,
  c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/* --------------------------------------------------- interactions */
function bindPills(containerId, onPick, multi) {
  const root = $(containerId);
  root.addEventListener("click", (ev) => {
    const btn = ev.target.closest(".pill"); if (!btn) return;
    if (multi) {
      const q = btn.dataset.q;
      if (state.activeFilter.has(q)) { btn.classList.remove("active"); state.activeFilter.delete(q); }
      else { btn.classList.add("active"); state.activeFilter.add(q); }
    } else {
      root.querySelectorAll(".pill").forEach(b => b.classList.remove("active"));
      btn.classList.add("active");
    }
    onPick(btn);
  });
}
bindPills("active-filter", () => renderActive(), true);
bindPills("perf-range", (b) => { state.perfRange = +b.dataset.range; renderPerformance(); });
bindPills("hist-direction", (b) => { state.histDir = b.dataset.d; renderHistory(); });
bindPills("hist-quality", (b) => { state.histQuality = b.dataset.q; renderHistory(); });
bindPills("hist-outcome", (b) => { state.histOutcome = b.dataset.o; renderHistory(); });
bindPills("hist-range", (b) => { state.histRange = +b.dataset.range; renderHistory(); });
$("hist-search").addEventListener("input", (e) => {
  state.histSearch = e.target.value.trim().toLowerCase(); renderHistory();
});

document.querySelector("#screener-table thead").addEventListener("click", (ev) => {
  const th = ev.target.closest("th.sortable"); if (!th) return;
  const key = th.dataset.k;
  state.screenerSort = { key, dir: state.screenerSort.key === key ? -state.screenerSort.dir : 1 };
  renderScreener();
});
$("screener-search").addEventListener("input", (e) => {
  state.screenerSearch = e.target.value.trim().toUpperCase(); renderScreener();
});

$("csv-export").addEventListener("click", () => {
  const p = perfFor(state.histRange);
  let rows = p.sigs;
  if (state.histDir !== "all") rows = rows.filter(s => s.direction === state.histDir.toUpperCase());
  if (state.histQuality !== "all") rows = rows.filter(s => s.quality === state.histQuality);
  if (state.histOutcome !== "all") rows = rows.filter(s => s.status === state.histOutcome);
  if (state.histSearch) rows = rows.filter(s => s.symbol.toLowerCase().includes(state.histSearch));
  rows.sort((a, b) => b.generatedAt - a.generatedAt);
  const head = ["generatedAt","symbol","direction","score","quality","triggerPrice","entryLow",
    "entryHigh","takeProfit","stopLoss","riskReward","status","rMultiple","session",
    "fundingRatePct","rangeLabel","htf1dBias","htf4hBias","htf1hBias"];
  const lines = [head.join(",")];
  for (const s of rows) {
    lines.push(head.map(k => {
      if (k === "generatedAt") return new Date(s.generatedAt).toISOString();
      if (k === "entryLow") return s.entryZone?.[0] ?? "";
      if (k === "entryHigh") return s.entryZone?.[1] ?? "";
      const v = s[k];
      return v == null ? "" : String(v);
    }).map(v => /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v).join(","));
  }
  const blob = new Blob([lines.join("\n")], { type: "text/csv" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `signals-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
});


/* Rejection funnel: turns "0 signals" from an unexplained silence into an
 * auditable chain. Reads the stable stage codes the engine now emits. */
const FUNNEL_LABELS = {
  data_incomplete: "Неполные данные",
  htf_conflict: "Тренды 4H и 1H направлены противоположно",
  htf_not_aligned: "Старшие таймфреймы не согласованы",
  bias1d_conflict: "Тренд 1D противоречит направлению",
  regime_ranging: "Боковое движение на 4H",
  volatility_out_of_band: "ATR% вне допустимого диапазона",
  momentum_adx_low: "Слишком низкий ADX (тренд не формируется)",
  momentum_rsi_out_of_band: "RSI вне допустимого диапазона",
  volume_thin: "Относительный объём ниже минимума",
  no_liquidity_sweep: "Нет снятия ликвидности в заданном интервале",
  no_structure_event: "После снятия ликвидности нет CHoCH/BOS",
  no_displacement: "После изменения структуры нет импульса",
  no_fvg_or_order_block: "Нет FVG и блока ордеров",
  late_entry: "Поздний вход (цена уже прошла уровень)",
  risk_model_rejected: "Отклонено моделью риска (SL/TP/RR/издержки)",
  entry_blocked_by_structure: "Вход слишком близко к противоположной структуре",
  funding_extreme: "Экстремальная ставка финансирования (перекос позиций)",
  score_below_threshold: "Оценка конъюнкции ниже порога",
  rr_below_min: "Соотношение риска и прибыли ниже минимума",
  duplicate_active: "Дубликат активного сигнала",
  symbol_cooldown: "Для символа действует период ожидания",
  duplicate_setup_hash: "Такая же конфигурация уже встречалась",
  max_active_signals: "Достигнут лимит активных сигналов",
};

function renderFunnel() {
  const card = $("funnel-card");
  if (!card) return;
  const ls = state.status?.lastScan || {};
  const funnel = ls.rejectFunnel;
  const tbody = card.querySelector("tbody");
  tbody.innerHTML = "";

  if (!Array.isArray(funnel) || !funnel.length) {
    card.classList.add("hidden");
    return;
  }
  card.classList.remove("hidden");

  // Evaluations = symbols x both directions; each rejection consumes one.
  const evaluated = (ls.symbolsValid ?? 0) * 2;
  const total = funnel.reduce((a, r) => a + (r.rejected || 0), 0);
  $("funnel-intro").textContent =
    `${evaluated || total} проверок направлений по ${ls.symbolsValid ?? 0} символам · ` +
    `отклонено: ${total} · опубликовано: ${ls.signalsGenerated ?? 0}`;

  let remaining = evaluated || total;
  for (const row of funnel) {
    remaining -= row.rejected || 0;
    const tr = document.createElement("tr");
    const label = FUNNEL_LABELS[row.stage] || row.stage;
    tr.innerHTML =
      `<td>${label}</td>` +
      `<td class="num">${row.rejected}</td>` +
      `<td class="num">${Math.max(0, remaining)}</td>`;
    tbody.appendChild(tr);
  }
}

/* --------------------------------------------------- boot */
refreshData();
refreshPrices();
setInterval(refreshData, DATA_INTERVAL_MS);
setInterval(refreshPrices, PRICE_INTERVAL_MS);
setInterval(renderTopChips, 10_000); // keep "ago" labels fresh
