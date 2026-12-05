export type MarkdownNode =
  | { type: 'text'; text: string }
  | { type: 'bold'; children: MarkdownNode[] }
  | { type: 'italic'; children: MarkdownNode[] }
  | { type: 'underline'; children: MarkdownNode[] }
  | { type: 'strike'; children: MarkdownNode[] }
  | { type: 'spoiler'; children: MarkdownNode[] }
  | { type: 'code'; text: string }
  | { type: 'codeblock'; text: string; lang?: string }
  | { type: 'link'; href: string; children: MarkdownNode[] };

const ESCAPE_OPEN = '\uE000';
const ESCAPE_CLOSE = '\uE001';
const SAFE_URL = /^https?:\/\//i;

function escaped(text: string): { value: string; escapes: string[] } {
  const escapes: string[] = [];
  const value = text
    .replace(/\uE000|\uE001/g, '')
    .replace(/\\([\\`*_{}~|[\]()#+.!-])/g, (_match, char: string) => {
      escapes.push(char);
      return `${ESCAPE_OPEN}${escapes.length - 1}${ESCAPE_CLOSE}`;
    });
  return { value, escapes };
}

function restoreEscapes(text: string, escapes: string[]): string {
  return text.replace(
    new RegExp(`${ESCAPE_OPEN}(\\d+)${ESCAPE_CLOSE}`, 'g'),
    (_match, index: string) => escapes[Number(index)] ?? '',
  );
}

function pushText(out: MarkdownNode[], text: string, escapes: string[]): void {
  const value = restoreEscapes(text, escapes);
  if (!value) return;
  const previous = out[out.length - 1];
  if (previous?.type === 'text') previous.text += value;
  else out.push({ type: 'text', text: value });
}

function sanitizeHref(raw: string): string | null {
  const href = raw.trim();
  if (!SAFE_URL.test(href)) return null;
  try {
    const url = new URL(href);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.toString();
  } catch {
    return null;
  }
}

/**
 * Small Telegram-style inline parser. It deliberately returns a tree instead
 * of HTML: message text is attacker-controlled and must never be injected via
 * innerHTML.
 *
 * Supported: **bold**, *bold*, __underline__, _italic_, ~~strike~~, ~strike~,
 * ||spoiler||, `inline code`, ```code blocks``` and [label](https://url).
 */
export function parseMarkdown(input: string): MarkdownNode[] {
  const { value, escapes } = escaped(input.replace(/\r\n?/g, '\n'));
  return parse(value, 0, escapes);
}

function parse(text: string, depth: number, escapes: string[]): MarkdownNode[] {
  const out: MarkdownNode[] = [];
  if (!text) return out;
  if (depth > 4) {
    pushText(out, text, escapes);
    return out;
  }

  const pattern =
    /```([^\n`]*)\n?([\s\S]*?)```|`([^`\n]+)`|\*\*([^\n]+?)\*\*|\*([^*\n]+?)\*|__([^\n]+?)__|_([^_\n]+?)_|~~([^\n]+?)~~|~([^~\n]+?)~|\|\|([^\n]+?)\|\||\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/;

  let cursor = 0;
  while (cursor < text.length) {
    const match = pattern.exec(text.slice(cursor));
    if (!match) break;
    const start = cursor + match.index;
    if (start > cursor) pushText(out, text.slice(cursor, start), escapes);

    if (match[0].startsWith('```')) {
      const lang = match[1]?.trim().slice(0, 24) || undefined;
      out.push({
        type: 'codeblock',
        text: restoreEscapes(match[2] ?? '', escapes).replace(/\n$/, ''),
        lang,
      });
    } else if (match[3] !== undefined) {
      out.push({ type: 'code', text: restoreEscapes(match[3], escapes) });
    } else if (match[4] !== undefined) {
      out.push({ type: 'bold', children: parse(match[4], depth + 1, escapes) });
    } else if (match[5] !== undefined) {
      out.push({ type: 'bold', children: parse(match[5], depth + 1, escapes) });
    } else if (match[6] !== undefined) {
      out.push({ type: 'underline', children: parse(match[6], depth + 1, escapes) });
    } else if (match[7] !== undefined) {
      out.push({ type: 'italic', children: parse(match[7], depth + 1, escapes) });
    } else if (match[8] !== undefined || match[9] !== undefined) {
      out.push({
        type: 'strike',
        children: parse(match[8] ?? match[9] ?? '', depth + 1, escapes),
      });
    } else if (match[10] !== undefined) {
      out.push({ type: 'spoiler', children: parse(match[10], depth + 1, escapes) });
    } else if (match[11] !== undefined && match[12] !== undefined) {
      const href = sanitizeHref(match[12]);
      if (href) {
        out.push({ type: 'link', href, children: parse(match[11], depth + 1, escapes) });
      } else {
        pushText(out, match[0], escapes);
      }
    }

    cursor = start + match[0].length;
  }
  if (cursor < text.length) pushText(out, text.slice(cursor), escapes);
  return out;
}

function appendAutoLink(fragment: DocumentFragment | HTMLElement, text: string): void {
  const pattern = /(https?:\/\/[^\s<]+|www\.[^\s<]+)/gi;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text))) {
    let raw = match[0];
    let trailing = '';
    while (/[.,!?;:)]$/.test(raw)) {
      trailing = raw.slice(-1) + trailing;
      raw = raw.slice(0, -1);
    }
    if (match.index > last) fragment.append(text.slice(last, match.index));
    fragment.append(
      document.createElement('a'),
    );
    const anchor = fragment.lastChild as HTMLAnchorElement;
    anchor.className = 'msg__link';
    anchor.href = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer nofollow';
    anchor.textContent = raw;
    if (trailing) fragment.append(trailing);
    last = match.index + match[0].length;
  }
  if (last < text.length) fragment.append(text.slice(last));
}

interface RenderOptions {
  preview?: boolean;
}

const revealedSpoilers = new Set<string>();

interface SpoilerParticle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  radius: number;
  alpha: number;
}

interface SpoilerEffect {
  element: HTMLElement;
  canvas: HTMLCanvasElement;
  context: CanvasRenderingContext2D;
  particles: SpoilerParticle[];
  width: number;
  height: number;
  color: string;
}

const spoilerEffects = new Map<HTMLElement, SpoilerEffect>();
let spoilerFrame = 0;
let spoilerLast = 0;

function createParticles(width: number, height: number): SpoilerParticle[] {
  const count = Math.max(28, Math.min(220, Math.round((width * height) / 14)));
  const particles: SpoilerParticle[] = [];
  for (let index = 0; index < count; index++) {
    particles.push({
      x: Math.random() * width,
      y: Math.random() * height,
      vx: (Math.random() - 0.5) * 14,
      vy: (Math.random() - 0.5) * 14,
      radius: 0.45 + Math.random() * 1.25,
      alpha: 0.35 + Math.random() * 0.6,
    });
  }
  return particles;
}

function removeSpoilerEffect(element: HTMLElement): void {
  const effect = spoilerEffects.get(element);
  if (!effect) return;
  effect.canvas.remove();
  spoilerEffects.delete(element);
  if (!spoilerEffects.size && spoilerFrame) {
    cancelAnimationFrame(spoilerFrame);
    spoilerFrame = 0;
  }
}

function resizeSpoiler(effect: SpoilerEffect): boolean {
  const width = Math.max(1, Math.round(effect.element.clientWidth));
  const height = Math.max(1, Math.round(effect.element.clientHeight));
  if (width === effect.width && height === effect.height) return false;
  const ratio = Math.min(2, window.devicePixelRatio || 1);
  effect.width = width;
  effect.height = height;
  effect.canvas.width = Math.round(width * ratio);
  effect.canvas.height = Math.round(height * ratio);
  effect.context.setTransform(ratio, 0, 0, ratio, 0, 0);
  effect.particles = createParticles(width, height);
  effect.color = getComputedStyle(effect.element.parentElement ?? effect.element).color;
  return true;
}

function drawSpoiler(effect: SpoilerEffect, delta: number, animate: boolean): void {
  const { context, width, height } = effect;
  context.clearRect(0, 0, width, height);
  context.fillStyle = effect.color;
  for (const particle of effect.particles) {
    if (animate) {
      particle.vx += (Math.random() - 0.5) * 8 * delta;
      particle.vy += (Math.random() - 0.5) * 8 * delta;
      particle.vx = Math.max(-22, Math.min(22, particle.vx));
      particle.vy = Math.max(-22, Math.min(22, particle.vy));
      particle.x += particle.vx * delta;
      particle.y += particle.vy * delta;
      if (particle.x < 0) particle.x += width;
      else if (particle.x > width) particle.x -= width;
      if (particle.y < 0) particle.y += height;
      else if (particle.y > height) particle.y -= height;
    }
    context.globalAlpha = particle.alpha;
    context.beginPath();
    context.arc(particle.x, particle.y, particle.radius, 0, Math.PI * 2);
    context.fill();
  }
  context.globalAlpha = 1;
}

function spoilerTick(now: number): void {
  const delta = Math.min(0.05, Math.max(0.008, (now - (spoilerLast || now)) / 1000));
  spoilerLast = now;
  for (const [element, effect] of spoilerEffects) {
    if (!element.isConnected || element.classList.contains('is-revealed')) {
      removeSpoilerEffect(element);
      continue;
    }
    resizeSpoiler(effect);
    drawSpoiler(effect, delta, true);
  }
  if (spoilerEffects.size) spoilerFrame = requestAnimationFrame(spoilerTick);
  else spoilerFrame = 0;
}

function startSpoilerEffect(element: HTMLElement): void {
  if (typeof window === 'undefined' || spoilerEffects.has(element)) return;
  if (element.classList.contains('is-revealed')) return;
  const canvas = document.createElement('canvas');
  canvas.className = 'msg__spoiler-canvas';
  canvas.setAttribute('aria-hidden', 'true');
  const context = canvas.getContext('2d');
  if (!context) return;
  element.append(canvas);
  const effect: SpoilerEffect = {
    element,
    canvas,
    context,
    particles: [],
    width: 0,
    height: 0,
    color: getComputedStyle(element.parentElement ?? element).color,
  };
  spoilerEffects.set(element, effect);
  if (!spoilerFrame) {
    spoilerLast = 0;
    spoilerFrame = requestAnimationFrame(spoilerTick);
  }
}

function plainText(nodes: MarkdownNode[]): string {
  let result = '';
  for (const node of nodes) {
    if (node.type === 'text' || node.type === 'code' || node.type === 'codeblock') {
      result += node.text;
    } else {
      result += plainText(node.children);
    }
  }
  return result;
}

function revealSpoiler(key: string): void {
  revealedSpoilers.add(key);
  for (const spoiler of document.querySelectorAll<HTMLElement>('.msg__spoiler')) {
    if (spoiler.textContent !== key) continue;
    spoiler.classList.add('is-revealed');
    removeSpoilerEffect(spoiler);
    spoiler.removeAttribute('role');
    spoiler.removeAttribute('tabindex');
    spoiler.removeAttribute('title');
  }
}

function appendNodes(
  fragment: DocumentFragment | HTMLElement,
  nodes: MarkdownNode[],
  options: RenderOptions = {},
): void {
  for (const node of nodes) {
    if (node.type === 'text') {
      if (options.preview) fragment.append(node.text);
      else appendAutoLink(fragment, node.text);
      continue;
    }
    if (node.type === 'code') {
      const code = document.createElement('code');
      code.className = 'msg__inline-code';
      code.textContent = node.text;
      fragment.append(code);
      continue;
    }
    if (node.type === 'codeblock') {
      if (options.preview) {
        fragment.append(document.createTextNode(node.text.replace(/\s+/g, ' ')));
        continue;
      }
      const pre = document.createElement('pre');
      pre.className = 'msg__code-block';
      if (node.lang) pre.dataset.lang = node.lang;
      const code = document.createElement('code');
      code.textContent = node.text.replace(/^\n/, '').replace(/\n$/, '');
      pre.append(code);
      fragment.append(pre);
      continue;
    }
    if (node.type === 'link') {
      if (options.preview) {
        appendNodes(fragment, node.children, options);
        continue;
      }
      const anchor = document.createElement('a');
      anchor.className = 'msg__link';
      anchor.href = node.href;
      anchor.target = '_blank';
      anchor.rel = 'noopener noreferrer nofollow';
      appendNodes(anchor, node.children, options);
      fragment.append(anchor);
      continue;
    }

    const tag =
      node.type === 'bold'
        ? 'strong'
        : node.type === 'italic'
          ? 'em'
          : node.type === 'underline'
            ? 'u'
            : node.type === 'strike'
              ? 's'
              : 'span';
    const element = document.createElement(tag);
    if (node.type === 'spoiler') {
      const key = plainText(node.children);
      const alreadyRevealed = revealedSpoilers.has(key);
      element.className =
        `${options.preview ? 'msg__spoiler is-preview' : 'msg__spoiler'}${alreadyRevealed ? ' is-revealed' : ''}`;
      if (!options.preview && !alreadyRevealed) {
        element.setAttribute('role', 'button');
        element.setAttribute('tabindex', '0');
        element.setAttribute('title', 'Показать спойлер');
        element.addEventListener('click', (event) => {
          if (!element.classList.contains('is-revealed')) {
            event.stopPropagation();
            revealSpoiler(key);
          }
        });
        element.addEventListener('keydown', (event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            revealSpoiler(key);
          }
        });
      }
    }
    appendNodes(element, node.children, options);
    fragment.append(element);
    if (node.type === 'spoiler' && !element.classList.contains('is-revealed')) {
      startSpoilerEffect(element);
    }
  }
}

export function renderMarkdown(text: string): DocumentFragment {
  const fragment = document.createDocumentFragment();
  appendNodes(fragment, parseMarkdown(text));
  return fragment;
}

/** Compact inline formatting for chat-list previews (no block elements or links). */
export function renderMarkdownPreview(text: string): DocumentFragment {
  const fragment = document.createDocumentFragment();
  appendNodes(fragment, parseMarkdown(text), { preview: true });
  return fragment;
}
