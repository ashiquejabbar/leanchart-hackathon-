// Spike S4 input: records a real public Binance kline stream (no API key, public market data).
// Usage: node spikes/record-binance.mjs <minutes> <out.jsonl>
// Forces one disconnect halfway through to capture reconnect behaviour.
import { writeFileSync, appendFileSync } from 'node:fs';

const minutes = Number(process.argv[2] ?? 20);
const out = process.argv[3] ?? 'spikes/binance-recording.jsonl';
const HOSTS = ['wss://data-stream.binance.vision/stream', 'wss://stream.binance.com:9443/stream'];
const STREAMS = 'btcusdt@kline_1m/ethusdt@kline_1m';
writeFileSync(out, '');
const endAt = Date.now() + minutes * 60_000;
let hostIdx = 0, forcedDrop = false, ws;

function log(obj) { appendFileSync(out, JSON.stringify(obj) + '\n'); }

function connect() {
  const url = `${HOSTS[hostIdx]}?streams=${STREAMS}`;
  log({ meta: 'connect', url, at: Date.now() });
  ws = new WebSocket(url);
  ws.onmessage = (m) => log({ at: Date.now(), msg: JSON.parse(m.data) });
  ws.onerror = () => log({ meta: 'error', at: Date.now() });
  ws.onclose = () => {
    log({ meta: 'close', at: Date.now() });
    if (Date.now() >= endAt) return;
    if (!forcedDrop) hostIdx = (hostIdx + 1) % HOSTS.length;
    setTimeout(connect, forcedDrop ? 45_000 : 2_000);
    forcedDrop = false;
  };
}
connect();
setTimeout(() => { forcedDrop = true; log({ meta: 'forced-drop', at: Date.now() }); ws.close(); }, (minutes * 60_000) / 2);
setTimeout(() => { try { ws.close(); } catch {} ; setTimeout(() => process.exit(0), 500); }, minutes * 60_000);
