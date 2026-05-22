const http = require("node:http");
const fs = require("node:fs/promises");
const path = require("node:path");

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "127.0.0.1";
const CACHE_TTL_MS = Number(process.env.CACHE_TTL_MS || 12000);
const REQUEST_TIMEOUT_MS = Number(process.env.REQUEST_TIMEOUT_MS || 9000);
const ALLOW_DEMO_FALLBACK = process.env.ALLOW_DEMO_FALLBACK !== "false";

const PUBLIC_DIR = path.join(__dirname, "public");
const cache = new Map();

const MIME_TYPES = new Map([
  [".html", "text/html; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".svg", "image/svg+xml; charset=utf-8"],
  [".ico", "image/x-icon"]
]);

function sendJson(response, statusCode, payload) {
  response.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store"
  });
  response.end(JSON.stringify(payload));
}

function sendError(response, statusCode, message, details) {
  sendJson(response, statusCode, {
    error: message,
    details: details ? String(details) : undefined
  });
}

function cleanSymbol(value) {
  return String(value || "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9.\-=^]/g, "")
    .slice(0, 18);
}

function parseSymbols(searchParams) {
  const symbols = String(searchParams.get("symbols") || searchParams.get("symbol") || "")
    .split(",")
    .map(cleanSymbol)
    .filter(Boolean);

  return [...new Set(symbols)].slice(0, 18);
}

async function getCached(key, ttlMs, loader) {
  const existing = cache.get(key);
  if (existing && Date.now() - existing.createdAt < ttlMs) {
    return existing.value;
  }

  const value = await loader();
  cache.set(key, { createdAt: Date.now(), value });
  return value;
}

async function fetchJson(url) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        "accept": "application/json,text/plain,*/*",
        "user-agent": "Stock AI Dashboard/1.0"
      }
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status} from upstream`);
    }

    return await response.json();
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchYahooChart(symbol, range, interval) {
  const url = new URL(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}`);
  url.searchParams.set("range", range);
  url.searchParams.set("interval", interval);
  url.searchParams.set("includePrePost", "true");
  url.searchParams.set("events", "div,splits");

  const payload = await fetchJson(url);
  const chartError = payload && payload.chart && payload.chart.error;
  if (chartError) {
    throw new Error(chartError.description || chartError.code || "Yahoo chart error");
  }

  const result = payload && payload.chart && payload.chart.result && payload.chart.result[0];
  if (!result || !result.meta) {
    throw new Error("Yahoo chart response did not include market data");
  }

  return result;
}

function toNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function round(value, places = 2) {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    return null;
  }

  const factor = 10 ** places;
  return Math.round(number * factor) / factor;
}

function normalizeSeries(chart) {
  const timestamps = Array.isArray(chart.timestamp) ? chart.timestamp : [];
  const quote = chart.indicators && chart.indicators.quote && chart.indicators.quote[0]
    ? chart.indicators.quote[0]
    : {};

  return timestamps
    .map((timestamp, index) => ({
      time: timestamp * 1000,
      open: round(quote.open && quote.open[index], 4),
      high: round(quote.high && quote.high[index], 4),
      low: round(quote.low && quote.low[index], 4),
      close: round(quote.close && quote.close[index], 4),
      volume: toNumber(quote.volume && quote.volume[index])
    }))
    .filter((point) => Number.isFinite(point.close));
}

function normalizeStock(symbol, intradayChart, historyChart) {
  const meta = intradayChart.meta || {};
  const intraday = normalizeSeries(intradayChart);
  const history = normalizeSeries(historyChart);
  const lastIntraday = intraday[intraday.length - 1] || {};
  const lastHistory = history[history.length - 1] || {};
  const previousClose = toNumber(meta.chartPreviousClose)
    ?? toNumber(meta.previousClose)
    ?? toNumber(lastHistory.close);
  const price = toNumber(meta.regularMarketPrice)
    ?? toNumber(meta.postMarketPrice)
    ?? toNumber(meta.preMarketPrice)
    ?? toNumber(lastIntraday.close)
    ?? toNumber(lastHistory.close);
  const change = price !== null && previousClose !== null ? price - previousClose : null;
  const changePercent = change !== null && previousClose ? (change / previousClose) * 100 : null;

  return {
    symbol,
    name: meta.longName || meta.shortName || symbol,
    exchange: meta.fullExchangeName || meta.exchangeName || meta.exchange || "Market",
    currency: meta.currency || "USD",
    price: round(price, 2),
    previousClose: round(previousClose, 2),
    change: round(change, 2),
    changePercent: round(changePercent, 2),
    dayHigh: round(meta.regularMarketDayHigh ?? lastIntraday.high, 2),
    dayLow: round(meta.regularMarketDayLow ?? lastIntraday.low, 2),
    fiftyTwoWeekHigh: round(meta.fiftyTwoWeekHigh, 2),
    fiftyTwoWeekLow: round(meta.fiftyTwoWeekLow, 2),
    volume: toNumber(meta.regularMarketVolume) ?? toNumber(lastIntraday.volume),
    marketTime: meta.regularMarketTime ? meta.regularMarketTime * 1000 : lastIntraday.time || Date.now(),
    marketState: meta.marketState || "UNKNOWN",
    source: "yahoo",
    intraday,
    history,
    fetchedAt: Date.now()
  };
}

async function getStock(symbol) {
  return getCached(`stock:${symbol}`, CACHE_TTL_MS, async () => {
    try {
      const [intradayChart, historyChart] = await Promise.all([
        fetchYahooChart(symbol, "1d", "1m"),
        fetchYahooChart(symbol, "6mo", "1d")
      ]);

      return normalizeStock(symbol, intradayChart, historyChart);
    } catch (error) {
      if (!ALLOW_DEMO_FALLBACK) {
        throw error;
      }

      return makeDemoStock(symbol, error);
    }
  });
}

async function searchSymbols(query) {
  const cleaned = cleanSymbol(query);
  if (!cleaned) {
    return [];
  }

  return getCached(`search:${cleaned}`, 60 * 60 * 1000, async () => {
    try {
      const url = new URL("https://query2.finance.yahoo.com/v1/finance/search");
      url.searchParams.set("q", cleaned);
      url.searchParams.set("quotesCount", "8");
      url.searchParams.set("newsCount", "0");
      url.searchParams.set("enableFuzzyQuery", "true");
      const payload = await fetchJson(url);
      const quotes = Array.isArray(payload.quotes) ? payload.quotes : [];

      return quotes
        .filter((quote) => quote.symbol && ["EQUITY", "ETF", "MUTUALFUND", "INDEX"].includes(quote.quoteType))
        .slice(0, 8)
        .map((quote) => ({
          symbol: cleanSymbol(quote.symbol),
          name: quote.shortname || quote.longname || quote.symbol,
          exchange: quote.exchDisp || quote.exchange || "Market",
          type: quote.quoteType || "EQUITY"
        }));
    } catch (error) {
      return [{
        symbol: cleaned,
        name: `${cleaned} quote`,
        exchange: "Symbol lookup unavailable",
        type: "EQUITY",
        source: "fallback"
      }];
    }
  });
}

function hashSymbol(symbol) {
  return symbol.split("").reduce((hash, char) => (hash * 31 + char.charCodeAt(0)) >>> 0, 7);
}

function seededNoise(seed) {
  const raw = Math.sin(seed) * 10000;
  return raw - Math.floor(raw);
}

function makeDemoStock(symbol, error) {
  const seed = hashSymbol(symbol);
  const now = Date.now();
  const intervalMs = 60 * 1000;
  const currentMinute = Math.floor(now / intervalMs);
  const base = 35 + (seed % 420);
  const trend = ((seed % 17) - 8) / 1000;
  const history = [];
  const intraday = [];
  let previous = base;

  for (let index = 130; index >= 0; index -= 1) {
    const daySeed = seed + index * 19;
    const drift = (130 - index) * trend * base;
    const wave = Math.sin((130 - index) / 8 + seed) * base * 0.018;
    const noise = (seededNoise(daySeed) - 0.5) * base * 0.025;
    const close = Math.max(2, base + drift + wave + noise);
    const open = previous;
    const high = Math.max(open, close) * (1 + seededNoise(daySeed + 1) * 0.015);
    const low = Math.min(open, close) * (1 - seededNoise(daySeed + 2) * 0.015);
    history.push({
      time: now - index * 24 * 60 * 60 * 1000,
      open: round(open, 4),
      high: round(high, 4),
      low: round(low, 4),
      close: round(close, 4),
      volume: Math.round(800000 + seededNoise(daySeed + 3) * 12000000)
    });
    previous = close;
  }

  const previousClose = history[history.length - 2].close;
  for (let index = 96; index >= 0; index -= 1) {
    const minuteSeed = seed + (currentMinute - index) * 13;
    const percentMove = Math.sin((96 - index) / 9 + seed) * 0.008
      + (seededNoise(minuteSeed) - 0.5) * 0.006;
    const close = previousClose * (1 + percentMove + ((96 - index) / 96) * trend);
    intraday.push({
      time: now - index * intervalMs,
      open: round(close * (1 + (seededNoise(minuteSeed + 4) - 0.5) * 0.004), 4),
      high: round(close * (1 + seededNoise(minuteSeed + 5) * 0.006), 4),
      low: round(close * (1 - seededNoise(minuteSeed + 6) * 0.006), 4),
      close: round(close, 4),
      volume: Math.round(25000 + seededNoise(minuteSeed + 7) * 900000)
    });
  }

  const last = intraday[intraday.length - 1];
  const change = last.close - previousClose;

  return {
    symbol,
    name: `${symbol} demo quote`,
    exchange: "Demo market",
    currency: "USD",
    price: round(last.close, 2),
    previousClose: round(previousClose, 2),
    change: round(change, 2),
    changePercent: round((change / previousClose) * 100, 2),
    dayHigh: round(Math.max(...intraday.map((point) => point.high)), 2),
    dayLow: round(Math.min(...intraday.map((point) => point.low)), 2),
    fiftyTwoWeekHigh: round(Math.max(...history.map((point) => point.high)), 2),
    fiftyTwoWeekLow: round(Math.min(...history.map((point) => point.low)), 2),
    volume: intraday.reduce((sum, point) => sum + point.volume, 0),
    marketTime: last.time,
    marketState: "DEMO",
    source: "demo",
    sourceNote: `Live data unavailable: ${error.message}`,
    intraday,
    history,
    fetchedAt: Date.now()
  };
}

async function handleApi(request, response, url) {
  if (url.pathname === "/api/stocks") {
    const symbols = parseSymbols(url.searchParams);
    if (!symbols.length) {
      return sendError(response, 400, "Add at least one stock symbol.");
    }

    const settled = await Promise.allSettled(symbols.map(getStock));
    const stocks = settled
      .filter((result) => result.status === "fulfilled")
      .map((result) => result.value);
    const failures = settled
      .map((result, index) => result.status === "rejected"
        ? { symbol: symbols[index], message: result.reason.message }
        : null)
      .filter(Boolean);

    return sendJson(response, failures.length ? 207 : 200, {
      stocks,
      failures,
      fetchedAt: Date.now()
    });
  }

  if (url.pathname === "/api/search") {
    const results = await searchSymbols(url.searchParams.get("q"));
    return sendJson(response, 200, { results });
  }

  return sendError(response, 404, "Unknown API route.");
}

async function serveStatic(request, response, url) {
  const requestedPath = decodeURIComponent(url.pathname === "/" ? "/index.html" : url.pathname);
  const resolvedPath = path.normalize(path.join(PUBLIC_DIR, requestedPath));

  if (!resolvedPath.startsWith(PUBLIC_DIR)) {
    response.writeHead(403);
    response.end("Forbidden");
    return;
  }

  try {
    const data = await fs.readFile(resolvedPath);
    const contentType = MIME_TYPES.get(path.extname(resolvedPath)) || "application/octet-stream";
    response.writeHead(200, {
      "content-type": contentType,
      "cache-control": "no-cache"
    });
    response.end(data);
  } catch (error) {
    if (error.code === "ENOENT") {
      response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      response.end("Not found");
      return;
    }

    response.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
    response.end("Server error");
  }
}

const server = http.createServer(async (request, response) => {
  try {
    const url = new URL(request.url, `http://${request.headers.host || `${HOST}:${PORT}`}`);

    if (url.pathname.startsWith("/api/")) {
      await handleApi(request, response, url);
      return;
    }

    await serveStatic(request, response, url);
  } catch (error) {
    sendError(response, 500, "Unexpected server error.", error.message);
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Stock AI Dashboard running at http://${HOST}:${PORT}`);
});
