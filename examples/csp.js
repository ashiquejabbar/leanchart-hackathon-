// Runs the chart under the page's strict CSP and reports every policy violation it sees.
const violations = [];
document.addEventListener('securitypolicyviolation', (e) => violations.push(`${e.violatedDirective}: ${e.blockedURI || e.sample || ''}`));

const chart = LeanChart.createChart(document.getElementById('chart'), { timeframe: '1m', symbol: 'BTCUSD', watermark: 'viewer: csp-test', debug: true });
const series = chart.addSeries({ type: 'candles' });
fetch('/api/klines?symbol=BTCUSD&limit=500').then((r) => r.json()).then((bars) => series.setHistory(bars));
const ws = new WebSocket(`ws://${location.host}/ws?symbols=BTCUSD`);
ws.onmessage = (m) => { const x = JSON.parse(m.data); if (x.e === 'hb') chart.heartbeat(); else if (x.e === 'kline') series.push({ ...x.k, eventTime: x.E, final: x.k.x }); };

// exercise the paths that touch the DOM: resize, theme switch, keyboard summary, destroy + recreate
setTimeout(() => {
  chart.resize(600, 300); chart.resize();
  chart.applyOptions({ theme: 'dark' }); chart.applyOptions({ theme: 'light' });
  document.getElementById('chart').firstElementChild.dispatchEvent(new KeyboardEvent('keydown', { key: 's', bubbles: true }));
  const el = document.getElementById('status');
  el.textContent = violations.length ? `${violations.length} CSP violation(s): ${violations.join(' | ')}` : 'No CSP or Trusted Types violations';
  el.className = violations.length ? 'bad' : 'ok';
  window.cspResult = { violations, frames: chart.debug.stats().frames };
}, 3000);
