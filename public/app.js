"use strict";

const DEFAULT_WATCHLIST = ["AAPL", "MSFT", "NVDA", "TSLA", "AMD", "SPY"];
const REFRESH_INTERVAL_MS = 15000;
const ALERT_COOLDOWN_MS = 30 * 60 * 1000;

const STORAGE = {
  watchlist: "stock-ai-dashboard.watchlist",
  events: "stock-ai-dashboard.events",
  rules: "stock-ai-dashboard.rules",
  sensitivity: "stock-ai-dashboard.sensitivity",
  notified: "stock-ai-dashboard.notified"
};

const SENSITIVITY = {
  conservative: { buy: 38, sell: -38, confidence: 78, label: "Conservative sensitivity" },
  balanced: { buy: 28, sell: -28, confidence: 70, label: "Balanced sensitivity" },
  aggressive: { buy: 20, sell: -20, confidence: 62, label: "Aggressive sensitivity" }
};

const state = {
  watchlist: loadJson(STORAGE.watchlist, DEFAULT_WATCHLIST),
  stocks: new Map(),
  selected: null,
  chartRange: "intraday",
  sensitivity: loadJson(STORAGE.sensitivity, "balanced"),
  events: loadJson(STORAGE.events, []),
  rules: loadJson(STORAGE.rules, []),
  notified: loadJson(STORAGE.notified, {}),
  searchTimer: null,
  refreshTimer: null,
  countdownTimer: null,
  nextRefreshAt: Date.now() + REFRESH_INTERVAL_MS,
  loading: false
};

const els = {
  marketStatus: document.querySelector("#market-status"),
  addForm: document.querySelector("#add-stock-form"),
  symbolInput: document.querySelector("#symbol-input"),
  searchResults: document.querySelector("#search-results"),
  refreshButton: document.querySelector("#refresh-button"),
  notificationButton: document.querySelector("#notification-button"),
  tracked: document.querySelector("#metric-tracked"),
  buy: document.querySelector("#metric-buy"),
  sell: document.querySelector("#metric-sell"),
  confidence: document.querySelector("#metric-confidence"),
  countdown: document.querySelector("#refresh-countdown"),
  feedBadge: document.querySelector("#feed-badge"),
  watchlist: document.querySelector("#watchlist"),
  selectedTitle: document.querySelector("#selected-title"),
  selectedSubtitle: document.querySelector("#selected-subtitle"),
  chart: document.querySelector("#chart"),
  recommendation: document.querySelector("#recommendation"),
  indicatorGrid: document.querySelector("#indicator-grid"),
  sensitivitySelect: document.querySelector("#sensitivity-select"),
  alertStatus: document.querySelector("#alert-status"),
  alertSymbol: document.querySelector("#alert-symbol"),
  alertDirection: document.querySelector("#alert-direction"),
  alertPrice: document.querySelector("#alert-price"),
  priceAlertForm: document.querySelector("#price-alert-form"),
  clearAlertsButton: document.querySelector("#clear-alerts-button"),
  priceRules: document.querySelector("#price-rules"),
  alertFeed: document.querySelector("#alert-feed"),
  toastRegion: document.querySelector("#toast-region"),
  rangeButtons: document.querySelectorAll("[data-range]")
};

function init() {
  state.watchlist = state.watchlist.length ? sanitizeSymbols(state.watchlist) : DEFAULT_WATCHLIST;
  state.selected = state.watchlist[0] || null;
  els.sensitivitySelect.value = SENSITIVITY[state.sensitivity] ? state.sensitivity : "balanced";
  state.sensitivity = els.sensitivitySelect.value;

  bindEvents();
  renderLoading();
  renderStaticControls();
  refreshStocks();
  startTimers();
}

function bindEvents() {
  els.addForm.addEventListener("submit", (event) => {
    event.preventDefault();
    addSymbol(els.symbolInput.value);
  });

  els.symbolInput.addEventListener("input", () => {
    window.clearTimeout(state.searchTimer);
    state.searchTimer = window.setTimeout(() => searchSymbols(els.symbolInput.value), 220);
  });

  document.addEventListener("click", (event) => {
    if (!els.addForm.contains(event.target)) {
      closeSearchResults();
    }
  });

  els.watchlist.addEventListener("click", (event) => {
    const removeButton = event.target.closest("[data-remove]");
    if (removeButton) {
      removeSymbol(removeButton.dataset.remove);
      return;
    }

    const row = event.target.closest("[data-select]");
    if (row) {
      selectSymbol(row.dataset.select);
    }
  });

  els.watchlist.addEventListener("keydown", (event) => {
    const row = event.target.closest("[data-select]");
    if (!row || !["Enter", " "].includes(event.key)) {
      return;
    }

    event.preventDefault();
    selectSymbol(row.dataset.select);
  });

  els.refreshButton.addEventListener("click", () => refreshStocks({ force: true }));
  els.notificationButton.addEventListener("click", enableNotifications);
  els.clearAlertsButton.addEventListener("click", clearAlerts);

  els.rangeButtons.forEach((button) => {
    button.addEventListener("click", () => {
      state.chartRange = button.dataset.range;
      render();
    });
  });

  els.sensitivitySelect.addEventListener("change", () => {
    state.sensitivity = els.sensitivitySelect.value;
    saveJson(STORAGE.sensitivity, state.sensitivity);
    render();
    evaluateAlerts([...state.stocks.values()]);
  });

  els.priceAlertForm.addEventListener("submit", (event) => {
    event.preventDefault();
    addPriceRule();
  });

  els.priceRules.addEventListener("click", (event) => {
    const removeButton = event.target.closest("[data-rule-remove]");
    if (removeButton) {
      removePriceRule(removeButton.dataset.ruleRemove);
    }
  });
}

function startTimers() {
  window.clearInterval(state.refreshTimer);
  window.clearInterval(state.countdownTimer);

  state.refreshTimer = window.setInterval(() => refreshStocks(), REFRESH_INTERVAL_MS);
  state.countdownTimer = window.setInterval(updateCountdown, 1000);
}

async function refreshStocks(options = {}) {
  if (state.loading && !options.force) {
    return;
  }

  if (!state.watchlist.length) {
    render();
    return;
  }

  state.loading = true;
  els.refreshButton.classList.add("active");
  els.marketStatus.textContent = "Updating market data";

  try {
    const response = await fetch(`/api/stocks?symbols=${encodeURIComponent(state.watchlist.join(","))}`);
    const payload = await response.json();
    if (!response.ok && response.status !== 207) {
      throw new Error(payload.error || "Market data request failed");
    }

    payload.stocks.forEach((stock) => {
      state.stocks.set(stock.symbol, stock);
    });

    if (payload.failures && payload.failures.length) {
      toast(`${payload.failures.length} quote request failed`, "error");
    }

    if (!state.selected || !state.watchlist.includes(state.selected)) {
      state.selected = state.watchlist[0];
    }

    evaluateAlerts(payload.stocks);
    els.marketStatus.textContent = `Updated ${formatTime(Date.now())}`;
  } catch (error) {
    els.marketStatus.textContent = "Market data unavailable";
    toast(error.message || "Market data unavailable", "error");
  } finally {
    state.loading = false;
    state.nextRefreshAt = Date.now() + REFRESH_INTERVAL_MS;
    els.refreshButton.classList.remove("active");
    render();
  }
}

async function searchSymbols(query) {
  const cleaned = cleanSymbol(query);
  if (cleaned.length < 1) {
    closeSearchResults();
    return;
  }

  try {
    const response = await fetch(`/api/search?q=${encodeURIComponent(cleaned)}`);
    const payload = await response.json();
    const results = payload.results || [];
    if (!results.length) {
      closeSearchResults();
      return;
    }

    els.searchResults.innerHTML = results.map((result) => `
      <button class="search-result" type="button" data-symbol="${escapeHtml(result.symbol)}" role="option">
        <strong>${escapeHtml(result.symbol)}</strong>
        <span>${escapeHtml(result.name)} · ${escapeHtml(result.exchange || result.type || "Market")}</span>
      </button>
    `).join("");

    els.searchResults.querySelectorAll("[data-symbol]").forEach((button) => {
      button.addEventListener("click", () => addSymbol(button.dataset.symbol));
    });

    els.searchResults.classList.add("open");
  } catch (error) {
    closeSearchResults();
  }
}

function closeSearchResults() {
  els.searchResults.classList.remove("open");
  els.searchResults.innerHTML = "";
}

function addSymbol(value) {
  const symbol = cleanSymbol(value);
  if (!symbol) {
    return;
  }

  if (!state.watchlist.includes(symbol)) {
    state.watchlist = [...state.watchlist, symbol].slice(0, 18);
    saveJson(STORAGE.watchlist, state.watchlist);
  }

  state.selected = symbol;
  els.symbolInput.value = "";
  closeSearchResults();
  renderStaticControls();
  renderLoading();
  refreshStocks({ force: true });
}

function removeSymbol(symbol) {
  state.watchlist = state.watchlist.filter((item) => item !== symbol);
  state.stocks.delete(symbol);
  state.rules = state.rules.filter((rule) => rule.symbol !== symbol);
  if (state.selected === symbol) {
    state.selected = state.watchlist[0] || null;
  }

  saveJson(STORAGE.watchlist, state.watchlist);
  saveJson(STORAGE.rules, state.rules);
  renderStaticControls();
  render();
}

function selectSymbol(symbol) {
  state.selected = symbol;
  render();
}

function addPriceRule() {
  const symbol = cleanSymbol(els.alertSymbol.value || state.selected);
  const price = Number(els.alertPrice.value);
  const direction = els.alertDirection.value === "below" ? "below" : "above";

  if (!symbol || !Number.isFinite(price) || price <= 0) {
    toast("Enter a valid alert price", "error");
    return;
  }

  const rule = {
    id: `${symbol}-${direction}-${price}-${Date.now()}`,
    symbol,
    direction,
    price,
    createdAt: Date.now(),
    triggeredAt: null
  };

  state.rules = [rule, ...state.rules].slice(0, 12);
  saveJson(STORAGE.rules, state.rules);
  els.alertPrice.value = "";
  renderPriceRules();
}

function removePriceRule(id) {
  state.rules = state.rules.filter((rule) => rule.id !== id);
  saveJson(STORAGE.rules, state.rules);
  renderPriceRules();
}

function clearAlerts() {
  state.events = [];
  state.notified = {};
  saveJson(STORAGE.events, state.events);
  saveJson(STORAGE.notified, state.notified);
  renderAlertFeed();
}

async function enableNotifications() {
  if (!("Notification" in window)) {
    toast("Browser notifications are unavailable", "error");
    return;
  }

  const permission = await Notification.requestPermission();
  if (permission === "granted") {
    els.notificationButton.classList.add("active");
    toast("Browser alerts enabled");
  } else {
    toast("Browser alerts were not enabled", "error");
  }
}

function evaluateAlerts(stocks) {
  const thresholds = SENSITIVITY[state.sensitivity];
  const createdEvents = [];

  stocks.forEach((stock) => {
    const analysis = analyzeStock(stock);
    if (["BUY", "SELL"].includes(analysis.signal) && analysis.confidence >= thresholds.confidence) {
      const key = `${stock.symbol}:${analysis.signal}`;
      const lastNotified = state.notified[key] || 0;
      if (Date.now() - lastNotified > ALERT_COOLDOWN_MS) {
        const event = {
          id: `${key}:${Date.now()}`,
          type: analysis.signal.toLowerCase(),
          symbol: stock.symbol,
          title: `${stock.symbol} ${analysis.signal}`,
          detail: `${analysis.confidence}% confidence at ${formatCurrency(stock.price, stock.currency)}`,
          createdAt: Date.now()
        };
        createdEvents.push(event);
        state.notified[key] = Date.now();
      }
    }

    state.rules.forEach((rule) => {
      if (rule.symbol !== stock.symbol || rule.triggeredAt) {
        return;
      }

      const crossed = rule.direction === "above"
        ? stock.price >= rule.price
        : stock.price <= rule.price;

      if (crossed) {
        rule.triggeredAt = Date.now();
        createdEvents.push({
          id: `${rule.id}:triggered`,
          type: "price",
          symbol: stock.symbol,
          title: `${stock.symbol} crossed ${rule.direction}`,
          detail: `${formatCurrency(stock.price, stock.currency)} vs ${formatCurrency(rule.price, stock.currency)}`,
          createdAt: Date.now()
        });
      }
    });
  });

  if (createdEvents.length) {
    state.events = [...createdEvents, ...state.events].slice(0, 40);
    saveJson(STORAGE.events, state.events);
    saveJson(STORAGE.notified, state.notified);
    saveJson(STORAGE.rules, state.rules);
    createdEvents.forEach(pushBrowserNotification);
  }
}

function pushBrowserNotification(event) {
  toast(`${event.title}: ${event.detail}`);
  if ("Notification" in window && Notification.permission === "granted") {
    new Notification(event.title, { body: event.detail });
  }
}

function renderLoading() {
  if (state.stocks.size) {
    return;
  }

  els.watchlist.innerHTML = state.watchlist.map(() => `<div class="skeleton"></div>`).join("");
  els.chart.innerHTML = `<div class="empty-state">Loading market data</div>`;
  els.recommendation.innerHTML = "";
  els.indicatorGrid.innerHTML = "";
}

function render() {
  renderMetrics();
  renderWatchlist();
  renderSelectedStock();
  renderStaticControls();
  renderPriceRules();
  renderAlertFeed();
  updateCountdown();

  els.rangeButtons.forEach((button) => {
    button.classList.toggle("active", button.dataset.range === state.chartRange);
  });
}

function renderMetrics() {
  const analyses = state.watchlist
    .map((symbol) => state.stocks.get(symbol))
    .filter(Boolean)
    .map(analyzeStock);

  const buyCount = analyses.filter((analysis) => analysis.signal === "BUY").length;
  const sellCount = analyses.filter((analysis) => analysis.signal === "SELL").length;
  const averageConfidence = analyses.length
    ? Math.round(analyses.reduce((sum, item) => sum + item.confidence, 0) / analyses.length)
    : null;

  els.tracked.textContent = String(state.watchlist.length);
  els.buy.textContent = String(buyCount);
  els.sell.textContent = String(sellCount);
  els.confidence.textContent = averageConfidence === null ? "--" : `${averageConfidence}%`;
}

function renderWatchlist() {
  if (!state.watchlist.length) {
    els.watchlist.innerHTML = `<div class="empty-state">No tracked symbols</div>`;
    return;
  }

  els.watchlist.innerHTML = state.watchlist.map((symbol) => {
    const stock = state.stocks.get(symbol);
    if (!stock) {
      return `<div class="watch-row" role="button" tabindex="0" data-select="${escapeHtml(symbol)}">
        <div class="watch-main"><strong>${escapeHtml(symbol)}</strong><span>Loading</span></div>
        <div class="price-main"><strong>--</strong></div>
        <div class="change-main"><strong>--</strong></div>
        <span class="signal-pill hold">HOLD</span>
        <button class="remove-button" type="button" data-remove="${escapeHtml(symbol)}" aria-label="Remove ${escapeHtml(symbol)}">x</button>
      </div>`;
    }

    const analysis = analyzeStock(stock);
    const changeClass = stock.change >= 0 ? "change-pos" : "change-neg";
    return `<div class="watch-row ${state.selected === symbol ? "selected" : ""}" role="button" tabindex="0" data-select="${escapeHtml(symbol)}">
      <div class="watch-main">
        <strong>${escapeHtml(symbol)}</strong>
        <span>${escapeHtml(shortName(stock.name, symbol))}</span>
      </div>
      <div class="price-main">
        <strong>${formatCurrency(stock.price, stock.currency)}</strong>
      </div>
      <div class="change-main ${changeClass}">
        <strong>${formatPercent(stock.changePercent)}</strong>
      </div>
      <span class="signal-pill ${analysis.signal.toLowerCase()}">${analysis.signal}</span>
      <button class="remove-button" type="button" data-remove="${escapeHtml(symbol)}" aria-label="Remove ${escapeHtml(symbol)}">x</button>
    </div>`;
  }).join("");
}

function renderSelectedStock() {
  const stock = state.selected ? state.stocks.get(state.selected) : null;

  if (!stock) {
    els.selectedTitle.textContent = state.selected || "Select a stock";
    els.selectedSubtitle.textContent = "Waiting for quotes";
    els.chart.innerHTML = `<div class="empty-state">Waiting for quote data</div>`;
    els.recommendation.innerHTML = "";
    els.indicatorGrid.innerHTML = "";
    return;
  }

  const analysis = analyzeStock(stock);
  const changeClass = stock.change >= 0 ? "change-pos" : "change-neg";
  els.selectedTitle.textContent = `${stock.symbol} · ${formatCurrency(stock.price, stock.currency)}`;
  els.selectedSubtitle.innerHTML = `
    <span class="${changeClass}">${formatSignedCurrency(stock.change, stock.currency)} ${formatPercent(stock.changePercent)}</span>
    <span class="mini-meta">Market ${escapeHtml(stock.marketState)} · ${escapeHtml(stock.exchange)} · ${formatTime(stock.marketTime)}</span>
  `;

  renderChart(stock);
  renderRecommendation(stock, analysis);
  renderIndicators(analysis);
}

function renderChart(stock) {
  const series = state.chartRange === "history" ? stock.history : stock.intraday;
  const points = series.filter((point) => Number.isFinite(point.close));

  if (points.length < 2) {
    els.chart.innerHTML = `<div class="empty-state">No chart data available</div>`;
    return;
  }

  const width = 840;
  const height = 330;
  const pad = { top: 18, right: 48, bottom: 34, left: 50 };
  const xs = points.map((point) => point.time);
  const ys = points.map((point) => point.close);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const yPadding = Math.max((maxY - minY) * 0.16, maxY * 0.003, 1);
  const low = minY - yPadding;
  const high = maxY + yPadding;
  const plotWidth = width - pad.left - pad.right;
  const plotHeight = height - pad.top - pad.bottom;
  const xScale = (value) => pad.left + ((value - minX) / Math.max(maxX - minX, 1)) * plotWidth;
  const yScale = (value) => pad.top + (1 - ((value - low) / Math.max(high - low, 1))) * plotHeight;
  const path = points.map((point, index) => {
    const command = index === 0 ? "M" : "L";
    return `${command}${roundForPath(xScale(point.time))},${roundForPath(yScale(point.close))}`;
  }).join(" ");
  const areaPath = `${path} L${roundForPath(xScale(points[points.length - 1].time))},${height - pad.bottom} L${pad.left},${height - pad.bottom} Z`;
  const gridLines = [0, 0.25, 0.5, 0.75, 1].map((ratio) => {
    const y = pad.top + ratio * plotHeight;
    const labelValue = high - ratio * (high - low);
    return `<line class="chart-grid" x1="${pad.left}" x2="${width - pad.right}" y1="${y}" y2="${y}"></line>
      <text class="chart-axis" x="${width - pad.right + 8}" y="${y + 4}">${formatCompactCurrency(labelValue, stock.currency)}</text>`;
  }).join("");
  const leftLabel = formatDate(points[0].time, state.chartRange);
  const rightLabel = formatDate(points[points.length - 1].time, state.chartRange);

  els.chart.innerHTML = `
    <svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeHtml(stock.symbol)} price chart">
      <defs>
        <linearGradient id="priceGradient" x1="0" x2="0" y1="0" y2="1">
          <stop offset="0%" stop-color="#246bfe" stop-opacity="0.22"></stop>
          <stop offset="100%" stop-color="#246bfe" stop-opacity="0.02"></stop>
        </linearGradient>
      </defs>
      ${gridLines}
      <path class="chart-area" d="${areaPath}"></path>
      <path class="chart-line" d="${path}"></path>
      <text class="chart-axis" x="${pad.left}" y="${height - 9}">${leftLabel}</text>
      <text class="chart-axis" x="${width - pad.right - 80}" y="${height - 9}">${rightLabel}</text>
    </svg>
  `;
}

function renderRecommendation(stock, analysis) {
  const signalClass = analysis.signal.toLowerCase();
  els.recommendation.innerHTML = `
    <div class="signal-card ${signalClass}">
      <span>AI Signal</span>
      <strong>${analysis.signal}</strong>
      <span>${analysis.confidence}% confidence · ${analysis.risk} risk</span>
      <div class="confidence-bar" aria-hidden="true"><span style="width: ${analysis.confidence}%"></span></div>
    </div>
    <ul class="reason-list">
      ${analysis.reasons.map((reason) => `<li>${escapeHtml(reason)}</li>`).join("")}
      <li>Current price is ${formatCurrency(stock.price, stock.currency)} with ${formatVolume(stock.volume)} shares traded.</li>
    </ul>
  `;
}

function renderIndicators(analysis) {
  const indicators = [
    { label: "RSI 14", value: formatNumber(analysis.rsi), detail: analysis.rsiState },
    { label: "SMA 20", value: formatNumber(analysis.sma20), detail: analysis.priceVsSma20 },
    { label: "SMA 50", value: formatNumber(analysis.sma50), detail: analysis.trendState },
    { label: "MACD", value: formatNumber(analysis.macdHistogram, 3), detail: analysis.macdState },
    { label: "20D Return", value: formatPercent(analysis.return20), detail: "medium momentum" },
    { label: "5D Return", value: formatPercent(analysis.return5), detail: "short momentum" },
    { label: "Volatility", value: `${formatNumber(analysis.volatility)}%`, detail: analysis.risk },
    { label: "Score", value: String(Math.round(analysis.score)), detail: "ensemble output" }
  ];

  els.indicatorGrid.innerHTML = indicators.map((item) => `
    <div class="indicator">
      <span>${escapeHtml(item.label)}</span>
      <strong>${escapeHtml(item.value)}</strong>
      <small>${escapeHtml(item.detail)}</small>
    </div>
  `).join("");
}

function renderStaticControls() {
  const selected = state.selected || state.watchlist[0] || "";
  els.alertStatus.textContent = SENSITIVITY[state.sensitivity].label;
  els.alertSymbol.innerHTML = state.watchlist.map((symbol) => `
    <option value="${escapeHtml(symbol)}" ${symbol === selected ? "selected" : ""}>${escapeHtml(symbol)}</option>
  `).join("");

  const hasDemo = [...state.stocks.values()].some((stock) => stock.source === "demo");
  els.feedBadge.textContent = hasDemo ? "Demo" : "Live";
  els.feedBadge.classList.toggle("demo", hasDemo);

  if ("Notification" in window && Notification.permission === "granted") {
    els.notificationButton.classList.add("active");
  }
}

function renderPriceRules() {
  if (!state.rules.length) {
    els.priceRules.innerHTML = "";
    return;
  }

  els.priceRules.innerHTML = state.rules.map((rule) => `
    <div class="rule-row">
      <div>
        <strong>${escapeHtml(rule.symbol)} ${escapeHtml(rule.direction)} ${formatCurrency(rule.price, "USD")}</strong>
        <span>${rule.triggeredAt ? `Triggered ${formatTime(rule.triggeredAt)}` : "Active"}</span>
      </div>
      <button class="remove-button" type="button" data-rule-remove="${escapeHtml(rule.id)}" aria-label="Remove price alert">x</button>
    </div>
  `).join("");
}

function renderAlertFeed() {
  if (!state.events.length) {
    els.alertFeed.innerHTML = `<div class="empty-state">No alerts yet</div>`;
    return;
  }

  els.alertFeed.innerHTML = state.events.map((event) => `
    <div class="alert-item ${escapeHtml(event.type)}">
      <strong>${escapeHtml(event.title)}</strong>
      <span>${escapeHtml(event.detail)} · ${formatTime(event.createdAt)}</span>
    </div>
  `).join("");
}

function updateCountdown() {
  const seconds = Math.max(0, Math.ceil((state.nextRefreshAt - Date.now()) / 1000));
  els.countdown.textContent = state.loading ? "Refreshing now" : `Next refresh in ${seconds}s`;
}

function analyzeStock(stock) {
  const history = stock.history || [];
  const closes = history.map((point) => point.close).filter(Number.isFinite);
  const volumes = history.map((point) => point.volume).filter(Number.isFinite);
  const latest = Number(stock.price);
  const sma20 = sma(closes, 20);
  const sma50 = sma(closes, 50);
  const rsi = computeRsi(closes, 14);
  const macd = computeMacd(closes);
  const return5 = periodReturn(closes, 5);
  const return20 = periodReturn(closes, 20);
  const volatility = computeVolatility(closes, 20);
  const volumeRatio = volumes.length && stock.volume ? stock.volume / Math.max(sma(volumes, 20) || stock.volume, 1) : 1;
  const intradayMove = Number(stock.changePercent) || 0;
  const reasons = [];
  let score = 0;

  if (Number.isFinite(latest) && Number.isFinite(sma20)) {
    const above = latest > sma20;
    score += above ? 9 : -9;
    reasons.push(`${above ? "Price is above" : "Price is below"} the 20-day moving average.`);
  }

  if (Number.isFinite(sma20) && Number.isFinite(sma50)) {
    const trendUp = sma20 > sma50;
    score += trendUp ? 13 : -13;
    reasons.push(`${trendUp ? "Medium-term trend is rising" : "Medium-term trend is weakening"} versus the 50-day average.`);
  }

  if (Number.isFinite(rsi)) {
    if (rsi < 32) {
      score += 12;
      reasons.push("RSI is in an oversold zone that can precede rebounds.");
    } else if (rsi > 70) {
      score -= 14;
      reasons.push("RSI is stretched, so upside momentum may be crowded.");
    } else if (rsi >= 45 && rsi <= 62) {
      score += 5;
      reasons.push("RSI sits in a constructive middle range.");
    } else {
      reasons.push("RSI is neutral and does not dominate the signal.");
    }
  }

  if (Number.isFinite(macd.histogram)) {
    const positive = macd.histogram > 0;
    score += positive ? 10 : -10;
    reasons.push(`MACD momentum is ${positive ? "positive" : "negative"} on the daily series.`);
  }

  if (Number.isFinite(return20)) {
    if (return20 > 6) {
      score += 10;
      reasons.push("20-day performance shows strong upside momentum.");
    } else if (return20 < -6) {
      score -= 10;
      reasons.push("20-day performance shows persistent downside pressure.");
    }
  }

  if (Number.isFinite(return5)) {
    score += clamp(return5, -6, 6);
  }

  if (Number.isFinite(intradayMove)) {
    score += clamp(intradayMove * 1.3, -8, 8);
  }

  if (Number.isFinite(volumeRatio) && volumeRatio > 1.6) {
    const direction = intradayMove >= 0 ? 1 : -1;
    score += direction * 6;
    reasons.push(`Volume is ${formatNumber(volumeRatio, 1)}x its recent average.`);
  }

  if (Number.isFinite(volatility) && volatility > 48) {
    score -= 6;
    reasons.push("Elevated volatility lowers the risk-adjusted score.");
  }

  const thresholds = SENSITIVITY[state.sensitivity] || SENSITIVITY.balanced;
  const signal = score >= thresholds.buy ? "BUY" : score <= thresholds.sell ? "SELL" : "HOLD";
  const confidence = clamp(Math.round(52 + Math.abs(score) * 0.85), 52, 96);
  const risk = volatility > 48 ? "High" : volatility > 28 ? "Medium" : "Low";

  return {
    signal,
    confidence,
    score,
    risk,
    reasons: reasons.slice(0, 4),
    rsi,
    rsiState: rsi > 70 ? "overbought" : rsi < 32 ? "oversold" : "neutral",
    sma20,
    sma50,
    priceVsSma20: latest > sma20 ? "price above" : "price below",
    trendState: sma20 > sma50 ? "rising trend" : "falling trend",
    macdHistogram: macd.histogram,
    macdState: macd.histogram > 0 ? "positive momentum" : "negative momentum",
    return5,
    return20,
    volatility
  };
}

function sma(values, period) {
  if (values.length < period) {
    return null;
  }

  const slice = values.slice(-period);
  return slice.reduce((sum, value) => sum + value, 0) / slice.length;
}

function periodReturn(values, period) {
  if (values.length <= period) {
    return null;
  }

  const start = values[values.length - 1 - period];
  const end = values[values.length - 1];
  return start ? ((end - start) / start) * 100 : null;
}

function computeRsi(values, period) {
  if (values.length <= period) {
    return null;
  }

  let gains = 0;
  let losses = 0;
  const slice = values.slice(-(period + 1));
  for (let index = 1; index < slice.length; index += 1) {
    const change = slice[index] - slice[index - 1];
    if (change >= 0) {
      gains += change;
    } else {
      losses += Math.abs(change);
    }
  }

  if (losses === 0) {
    return 100;
  }

  const relativeStrength = gains / losses;
  return 100 - (100 / (1 + relativeStrength));
}

function ema(values, period) {
  if (!values.length) {
    return [];
  }

  const multiplier = 2 / (period + 1);
  const output = [values[0]];
  for (let index = 1; index < values.length; index += 1) {
    output.push((values[index] - output[index - 1]) * multiplier + output[index - 1]);
  }
  return output;
}

function computeMacd(values) {
  if (values.length < 35) {
    return { macd: null, signal: null, histogram: null };
  }

  const ema12 = ema(values, 12);
  const ema26 = ema(values, 26);
  const line = values.map((_, index) => ema12[index] - ema26[index]);
  const signalLine = ema(line.slice(26), 9);
  const macd = line[line.length - 1];
  const signal = signalLine[signalLine.length - 1];
  return {
    macd,
    signal,
    histogram: Number.isFinite(macd) && Number.isFinite(signal) ? macd - signal : null
  };
}

function computeVolatility(values, period) {
  if (values.length <= period) {
    return null;
  }

  const returns = [];
  const slice = values.slice(-(period + 1));
  for (let index = 1; index < slice.length; index += 1) {
    returns.push((slice[index] - slice[index - 1]) / slice[index - 1]);
  }

  const mean = returns.reduce((sum, value) => sum + value, 0) / returns.length;
  const variance = returns.reduce((sum, value) => sum + (value - mean) ** 2, 0) / returns.length;
  return Math.sqrt(variance) * Math.sqrt(252) * 100;
}

function sanitizeSymbols(symbols) {
  return [...new Set(symbols.map(cleanSymbol).filter(Boolean))].slice(0, 18);
}

function cleanSymbol(value) {
  return String(value || "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9.\-=^]/g, "")
    .slice(0, 18);
}

function loadJson(key, fallback) {
  try {
    const value = window.localStorage.getItem(key);
    return value ? JSON.parse(value) : fallback;
  } catch (error) {
    return fallback;
  }
}

function saveJson(key, value) {
  window.localStorage.setItem(key, JSON.stringify(value));
}

function formatCurrency(value, currency = "USD") {
  if (!Number.isFinite(Number(value))) {
    return "--";
  }

  return new Intl.NumberFormat(undefined, {
    style: "currency",
    currency,
    maximumFractionDigits: Number(value) >= 100 ? 2 : 3
  }).format(value);
}

function formatCompactCurrency(value, currency = "USD") {
  if (!Number.isFinite(Number(value))) {
    return "--";
  }

  return new Intl.NumberFormat(undefined, {
    style: "currency",
    currency,
    notation: "compact",
    maximumFractionDigits: 1
  }).format(value);
}

function formatSignedCurrency(value, currency = "USD") {
  if (!Number.isFinite(Number(value))) {
    return "--";
  }

  const formatted = formatCurrency(Math.abs(value), currency);
  return `${value >= 0 ? "+" : "-"}${formatted}`;
}

function formatPercent(value) {
  if (!Number.isFinite(Number(value))) {
    return "--";
  }

  const sign = value > 0 ? "+" : "";
  return `${sign}${Number(value).toFixed(2)}%`;
}

function formatNumber(value, places = 2) {
  if (!Number.isFinite(Number(value))) {
    return "--";
  }

  return Number(value).toFixed(places);
}

function formatVolume(value) {
  if (!Number.isFinite(Number(value))) {
    return "--";
  }

  return new Intl.NumberFormat(undefined, {
    notation: "compact",
    maximumFractionDigits: 1
  }).format(value);
}

function formatTime(value) {
  if (!value) {
    return "--";
  }

  return new Intl.DateTimeFormat(undefined, {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit"
  }).format(new Date(value));
}

function formatDate(value, range) {
  const options = range === "history"
    ? { month: "short", day: "numeric" }
    : { hour: "numeric", minute: "2-digit" };
  return new Intl.DateTimeFormat(undefined, options).format(new Date(value));
}

function shortName(name, symbol) {
  const cleaned = String(name || symbol).replace(/,?\s+(Inc\.?|Corporation|Corp\.?|Common Stock|Class A)$/i, "");
  return cleaned.length > 20 ? `${cleaned.slice(0, 19)}...` : cleaned;
}

function roundForPath(value) {
  return Math.round(value * 100) / 100;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function toast(message) {
  const item = document.createElement("div");
  item.className = "toast";
  item.textContent = message;
  els.toastRegion.append(item);
  window.setTimeout(() => item.remove(), 4200);
}

init();
