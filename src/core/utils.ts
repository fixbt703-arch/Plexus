export const STORAGE_PREFIX = 'plexus.v1.';

/** Tiny DOM builder. Content is always inserted as text unless `html` is passed explicitly. */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Record<string, unknown> | null = null,
  ...children: Array<Node | string | number | null | undefined | false>
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined || value === null || value === false) continue;
      if (key === 'class') node.className = String(value);
      else if (key === 'text') node.textContent = String(value);
      else if (key === 'html') node.innerHTML = String(value); // trusted static markup only
      else if (key === 'dataset') Object.assign(node.dataset, value as Record<string, string>);
      else if (key === 'style' && typeof value === 'object') Object.assign(node.style, value);
      else if (key.startsWith('on') && typeof value === 'function') {
        node.addEventListener(key.slice(2).toLowerCase(), value as EventListener);
      } else if (key in node) {
        (node as unknown as Record<string, unknown>)[key] = value;
      } else {
        node.setAttribute(key, String(value));
      }
    }
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

export function loadJSON<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(STORAGE_PREFIX + key);
    if (raw === null) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function saveJSON(key: string, value: unknown): boolean {
  try {
    localStorage.setItem(STORAGE_PREFIX + key, JSON.stringify(value));
    return true;
  } catch (error) {
    console.warn('[plexus] storage write failed', key, error);
    return false;
  }
}

export function removeStored(key: string): void {
  try {
    localStorage.removeItem(STORAGE_PREFIX + key);
  } catch {
    /* ignore */
  }
}

export function uid(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
  } catch {
    /* ignore */
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

export const AVATAR_PALETTES: Record<string, [string, string]> = {
  blue: ['#55b3ff', '#3d5afe'],
  violet: ['#b18cff', '#6d28d9'],
  coral: ['#ff8a9b', '#e11d48'],
  green: ['#4ade9f', '#059669'],
  amber: ['#ffc857', '#d97706'],
  pink: ['#ff8ed4', '#c026d3'],
  teal: ['#4ee0d0', '#0d9488'],
  slate: ['#a8b6c6', '#475569'],
};

export const AVATAR_KEYS = Object.keys(AVATAR_PALETTES);

export function normalizeColor(color: string | undefined | null): string {
  if (color && Object.prototype.hasOwnProperty.call(AVATAR_PALETTES, color)) return color;
  return 'blue';
}

export function colorFromSeed(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return AVATAR_KEYS[hash % AVATAR_KEYS.length];
}

export function avatarBackground(color: string | undefined): string {
  const [from, to] = AVATAR_PALETTES[normalizeColor(color)];
  return `linear-gradient(140deg, ${from}, ${to})`;
}

export function initials(name: string): string {
  const clean = name.trim().replace(/\s+/g, ' ');
  if (!clean) return '?';
  const parts = clean.split(' ').filter(Boolean);
  if (parts.length === 1) {
    return Array.from(parts[0]).slice(0, 2).join('').toUpperCase();
  }
  const first = Array.from(parts[0])[0] ?? '';
  const second = Array.from(parts[1])[0] ?? '';
  return (first + second).toUpperCase();
}

const MONTHS_GENITIVE = [
  'января',
  'февраля',
  'марта',
  'апреля',
  'мая',
  'июня',
  'июля',
  'августа',
  'сентября',
  'октября',
  'ноября',
  'декабря',
];

const MONTHS_SHORT = [
  'янв',
  'фев',
  'мар',
  'апр',
  'мая',
  'июн',
  'июл',
  'авг',
  'сен',
  'окт',
  'ноя',
  'дек',
];

function pad(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

export function startOfDay(ts: number): number {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function formatTime(ts: number): string {
  const d = new Date(ts);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatDayLabel(ts: number, now = Date.now()): string {
  const day = startOfDay(ts);
  const today = startOfDay(now);
  const oneDay = 86_400_000;
  const d = new Date(ts);
  if (day === today) return 'Сегодня';
  if (day === today - oneDay) return 'Вчера';
  const base = `${d.getDate()} ${MONTHS_GENITIVE[d.getMonth()]}`;
  return d.getFullYear() === new Date(now).getFullYear() ? base : `${base} ${d.getFullYear()}`;
}

export function formatFullDate(ts: number): string {
  const d = new Date(ts);
  return `${d.getDate()} ${MONTHS_GENITIVE[d.getMonth()]} ${d.getFullYear()}`;
}

export function formatChatStamp(ts: number, now = Date.now()): string {
  const day = startOfDay(ts);
  const today = startOfDay(now);
  const oneDay = 86_400_000;
  if (day === today) return formatTime(ts);
  if (day === today - oneDay) return 'вчера';
  const d = new Date(ts);
  if (d.getFullYear() === new Date(now).getFullYear()) {
    return `${d.getDate()} ${MONTHS_SHORT[d.getMonth()]}`;
  }
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${String(d.getFullYear()).slice(-2)}`;
}

export function formatLastSeen(ts: number | undefined, now = Date.now()): string {
  if (!ts) return 'не в сети';
  const diff = now - ts;
  if (diff < 60_000) return 'был(а) только что';
  if (diff < 3_600_000) return `был(а) ${Math.max(1, Math.floor(diff / 60_000))} мин назад`;
  const day = startOfDay(ts);
  const today = startOfDay(now);
  if (day === today) return `был(а) в ${formatTime(ts)}`;
  if (day === today - 86_400_000) return `был(а) вчера в ${formatTime(ts)}`;
  return `был(а) ${new Date(ts).getDate()} ${MONTHS_GENITIVE[new Date(ts).getMonth()]}`;
}

export function isSameDay(a: number, b: number): boolean {
  return startOfDay(a) === startOfDay(b);
}

export function clampText(text: string, max: number): string {
  const single = text.replace(/\s+/g, ' ').trim();
  if (single.length <= max) return single;
  return `${single.slice(0, Math.max(0, max - 1))}…`;
}

export function plural(count: number, forms: [string, string, string]): string {
  const abs = Math.abs(count) % 100;
  const last = abs % 10;
  if (abs > 10 && abs < 20) return forms[2];
  if (last > 1 && last < 5) return forms[1];
  if (last === 1) return forms[0];
  return forms[2];
}

export function debounce<A extends unknown[]>(fn: (...args: A) => void, ms: number) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return (...args: A) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      fn(...args);
    }, ms);
  };
}

export function throttle<A extends unknown[]>(fn: (...args: A) => void, ms: number) {
  let last = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastArgs: A | null = null;
  return (...args: A) => {
    const now = Date.now();
    const remaining = ms - (now - last);
    lastArgs = args;
    if (remaining <= 0) {
      last = now;
      fn(...args);
    } else if (!timer) {
      timer = setTimeout(() => {
        timer = null;
        last = Date.now();
        if (lastArgs) fn(...lastArgs);
      }, remaining);
    }
  };
}

export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through */
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    area.style.pointerEvents = 'none';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

export function escapeSelector(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(value);
  return value.replace(/[^a-zA-Z0-9_-]/g, (ch) => `\\${ch}`);
}

export function isHex64(value: string): boolean {
  return /^[0-9a-f]{64}$/i.test(value);
}

export function shortKey(pubkey: string): string {
  if (!pubkey) return '';
  return `${pubkey.slice(0, 6)}…${pubkey.slice(-4)}`;
}

export function safeTrim(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, max);
}
