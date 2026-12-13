// Visual tokens (§9.9). Contrast ratios against each background are published in the design document.
export interface Theme {
  name: string;
  bg: string;
  text: string;
  muted: string;
  grid: string;
  axisLine: string;
  up: string;
  down: string;
  gap: string;
  warn: string;
  accent: string;
  panel: string;
  panelBorder: string;
  crosshair: string;
  font: string;
}

const FONT = 'system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';

export const LIGHT: Theme = Object.freeze({
  name: 'light', bg: '#FFFFFF', text: '#1B2430', muted: '#5F6B7A', grid: '#EEF1F4', axisLine: '#D5DAE1',
  up: '#0E8F6A', down: '#D6333D', gap: '#8A94A3', warn: '#A66300', accent: '#6741D9',
  panel: 'rgba(255,255,255,0.92)', panelBorder: '#D5DAE1', crosshair: '#5F6B7A', font: FONT,
});

export const DARK: Theme = Object.freeze({
  name: 'dark', bg: '#0F1420', text: '#E6EAF2', muted: '#9AA5B8', grid: '#1C2433', axisLine: '#2A3446',
  up: '#22C08F', down: '#F0626B', gap: '#6B7689', warn: '#F0A73A', accent: '#9775FA',
  panel: 'rgba(15,20,32,0.92)', panelBorder: '#2A3446', crosshair: '#9AA5B8', font: FONT,
});

/** Colour-vision-deficiency preset: blue / orange instead of green / red. */
export function cvd(t: Theme): Theme {
  return t.name === 'dark' ? { ...t, up: '#5B9BFF', down: '#F59E3C' } : { ...t, up: '#1D63D8', down: '#C2570A' };
}

/** Accepts only known token keys with string values (pollution-safe). */
export function mergeTheme(base: Theme, patch: unknown): Theme {
  const out: Theme = { ...base };
  if (!patch || typeof patch !== 'object') return out;
  for (const k of Object.keys(base) as Array<keyof Theme>) {
    const v = (patch as Record<string, unknown>)[k];
    if (typeof v === 'string' && v.length < 200) out[k] = v;
  }
  return out;
}

/** Applies an alpha to a #RRGGBB colour. */
export function withAlpha(hex: string, a: number): string {
  if (!/^#[0-9a-fA-F]{6}$/.test(hex)) return hex;
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}
