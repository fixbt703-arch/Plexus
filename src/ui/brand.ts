import { avatarBackground, initials } from '../core/utils';

const MARK = `<svg class="brand__mark-svg" viewBox="0 0 72 72" aria-hidden="true">
  <defs>
    <linearGradient id="brand-bubble" x1="0" y1="0" x2="1" y2="1">
      <stop stop-color="#a78bfa"/>
      <stop offset=".45" stop-color="#6d5efc"/>
      <stop offset="1" stop-color="#22d3ee"/>
    </linearGradient>
  </defs>
  <path d="M18 14 H54 C59 14 63 18 63 23 V42 C63 47 59 51 54 51 H37 L27 58 V51 H18 C13 51 9 47 9 42 V23 C9 18 13 14 18 14 Z" fill="url(#brand-bubble)"/>
  <path d="M27 33 H45" stroke="#0b1020" stroke-width="1.4" opacity=".2"/>
  <g fill="#fff">
    <circle cx="27" cy="33" r="2.35"/>
    <circle cx="36" cy="33" r="2.95"/>
    <circle cx="45" cy="33" r="2.35"/>
  </g>
</svg>`;

export function brandMark(size: number, className = ''): HTMLDivElement {
  const node = document.createElement('div');
  node.className = `brand${className ? ` ${className}` : ''}`;
  node.style.width = `${size}px`;
  node.style.height = `${size}px`;
  node.style.borderRadius = `${Math.round(size * 0.26)}px`;
  node.innerHTML = MARK;
  return node;
}

export function brandWordmark(): HTMLDivElement {
  const node = document.createElement('div');
  node.className = 'brand-wordmark';
  node.innerHTML = `<span class="brand-wordmark__name">Plexus</span><span class="brand-wordmark__dot"></span>`;
  return node;
}

export function avatarEl(
  name: string,
  color: string,
  size: 'xs' | 'sm' | 'md' | 'lg' | 'xl' = 'md',
  online = false,
  avatar?: string,
): HTMLDivElement {
  const node = document.createElement('div');
  node.className = `avatar avatar--${size}`;
  node.style.background = avatarBackground(color);
  node.setAttribute('aria-hidden', 'true');
  if (avatar) {
    const image = document.createElement('img');
    image.className = 'avatar__img';
    image.src = avatar;
    image.alt = '';
    node.append(image);
  } else {
    const label = document.createElement('span');
    label.className = 'avatar__initials';
    label.textContent = initials(name);
    node.append(label);
  }
  if (online) {
    const dot = document.createElement('i');
    dot.className = 'avatar__online';
    node.append(dot);
  }
  return node;
}
