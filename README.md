# Stock AI Dashboard

A dependency-light dashboard for tracking stock quotes, charting recent price action, and generating transparent buy, sell, and hold signals.

## Run

```bash
npm start
```

Open `http://127.0.0.1:3000`.

## Data And Signals

- The local Node server proxies Yahoo Finance chart data for the browser.
- Quotes refresh every 15 seconds while the page is open.
- If live data is unreachable, the server falls back to clearly labeled demo data so the UI still runs.
- The AI signal engine is a transparent ensemble of RSI, moving averages, MACD, short-term momentum, volume, and volatility.
- Recommendations are educational analysis only and are not financial advice.

Set `ALLOW_DEMO_FALLBACK=false` to make live-data failures surface as errors instead of demo quotes.
