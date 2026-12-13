// Message bridge for embedded views (§11.4): iframes, Android/iOS WebViews, Flutter webview_flutter.
// Maps a small JSON protocol onto the same API. Checks origin, size and rate; validates every message.
import type { ChartApi, SeriesApi } from './chart.ts';

export interface BridgeOptions {
  /** Exact origins allowed to drive the chart. Never '*'. */
  allowedOrigins: string[];
  /** Where messages arrive. Default: window. */
  port?: Window;
  maxMessageBytes?: number;
  maxMessagesPerSecond?: number;
}

type Msg = { v: 1; op: string; series?: string; data?: unknown; id?: string | number };
const OPS = new Set(['addSeries', 'setHistory', 'push', 'setTimeframe', 'setFeedStatus', 'heartbeat', 'applyOptions', 'scrollToLive', 'fitContent', 'destroy']);
const EVENTS = ['gap', 'needHistory', 'revision', 'stale', 'feedStatus', 'warning', 'viewChange'] as const;

export function attachBridge(chart: ChartApi, o: BridgeOptions): () => void {
  if (!Array.isArray(o.allowedOrigins) || o.allowedOrigins.length === 0 || o.allowedOrigins.includes('*')) {
    throw new Error('[E_BRIDGE_ORIGIN] attachBridge needs explicit allowedOrigins (no wildcard)');
  }
  const port = o.port ?? window;
  const maxBytes = o.maxMessageBytes ?? 1_000_000, maxRate = o.maxMessagesPerSecond ?? 200;
  const series = new Map<string, SeriesApi>();
  let windowStart = 0, count = 0;
  let peer: { source: MessageEventSource; origin: string } | null = null;
  const offs: Array<() => void> = [];

  const reply = (body: Record<string, unknown>) => {
    if (!peer) return;
    (peer.source as Window).postMessage({ v: 1, ...body }, peer.origin); // only to the allowed origin that spoke to us
  };

  const onMessage = (ev: MessageEvent) => {
    if (!o.allowedOrigins.includes(ev.origin) || !ev.source) return;
    const now = Date.now();
    if (now - windowStart > 1000) { windowStart = now; count = 0; }
    if (++count > maxRate) return;
    const m = ev.data as Msg;
    if (!m || typeof m !== 'object' || m.v !== 1 || typeof m.op !== 'string' || !OPS.has(m.op)) return;
    if (typeof m.data === 'string' ? m.data.length > maxBytes : JSON.stringify(m.data ?? null).length > maxBytes) {
      reply({ ev: 'error', id: m.id, code: 'E_TOO_LARGE' }); return;
    }
    peer = { source: ev.source, origin: ev.origin };
    try {
      const sid = typeof m.series === 'string' ? m.series : 'main';
      switch (m.op) {
        case 'addSeries': series.set(sid, chart.addSeries({ ...(m.data as object), id: sid } as Parameters<ChartApi['addSeries']>[0])); break;
        case 'setHistory': series.get(sid)?.setHistory(m.data as never, { mode: 'replace' }); break;
        case 'push': series.get(sid)?.push(m.data as never); break;
        case 'setTimeframe': chart.setTimeframe(m.data as never); break;
        case 'setFeedStatus': chart.setFeedStatus(m.data as never); break;
        case 'heartbeat': chart.heartbeat(); break;
        case 'applyOptions': chart.applyOptions(m.data as never); break;
        case 'scrollToLive': chart.scrollToLive(); break;
        case 'fitContent': chart.fitContent(); break;
        case 'destroy': detach(); chart.destroy(); return;
      }
      if (m.id !== undefined) reply({ ev: 'ack', id: m.id });
    } catch (err) {
      reply({ ev: 'error', id: m.id, message: String((err as Error).message ?? err).slice(0, 300) });
    }
  };

  port.addEventListener('message', onMessage);
  for (const name of EVENTS) offs.push(chart.on(name, (e) => reply({ ev: name, data: e as unknown as Record<string, unknown> })));
  function detach(): void {
    port.removeEventListener('message', onMessage);
    for (const off of offs.splice(0)) off();
    series.clear(); peer = null;
  }
  return detach;
}
