import { icon } from './icons';

type ToastTone = 'default' | 'success' | 'error';

export function toast(
  message: string,
  options: { tone?: ToastTone; iconName?: string; duration?: number } = {},
): void {
  const container = document.getElementById('toasts');
  if (!container) return;
  const tone = options.tone ?? 'default';
  const node = document.createElement('div');
  node.className = `toast toast--${tone}`;
  const iconName = options.iconName ?? (tone === 'error' ? 'alert' : tone === 'success' ? 'check' : 'info');
  const glyph = document.createElement('span');
  glyph.className = 'toast__icon';
  glyph.innerHTML = icon(iconName, 18);
  const text = document.createElement('span');
  text.className = 'toast__text';
  text.textContent = message;
  node.append(glyph, text);
  node.setAttribute('role', 'status');
  container.append(node);
  requestAnimationFrame(() => node.classList.add('is-visible'));
  let timer = 0;
  const dismiss = (): void => {
    window.clearTimeout(timer);
    node.classList.remove('is-visible');
    window.setTimeout(() => node.remove(), 220);
  };
  timer = window.setTimeout(dismiss, options.duration ?? 2800);
  node.addEventListener('click', dismiss);
}

export function toastError(message: string): void {
  toast(message, { tone: 'error', duration: 3600 });
}

export interface ProgressToast {
  update: (message: string) => void;
  close: (message?: string) => void;
}

export function progressToast(message: string): ProgressToast {
  const container = document.getElementById('toasts');
  if (!container) return { update: () => undefined, close: () => undefined };
  const node = document.createElement('div');
  node.className = 'toast toast--default toast--progress';
  const glyph = document.createElement('span');
  glyph.className = 'toast__icon';
  glyph.innerHTML = icon('upload', 18);
  const text = document.createElement('span');
  text.className = 'toast__text';
  text.textContent = message;
  node.append(glyph, text);
  node.setAttribute('role', 'status');
  container.append(node);
  requestAnimationFrame(() => node.classList.add('is-visible'));
  let closed = false;
  const dismiss = (): void => {
    node.classList.remove('is-visible');
    window.setTimeout(() => node.remove(), 220);
  };
  return {
    update: (next) => {
      if (!closed) text.textContent = next;
    },
    close: (final) => {
      if (closed) return;
      closed = true;
      if (final) {
        text.textContent = final;
        window.setTimeout(dismiss, 900);
      } else {
        dismiss();
      }
    },
  };
}
