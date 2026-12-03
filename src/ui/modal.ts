import { h } from '../core/utils';
import { icon } from './icons';

export interface ModalOptions {
  title?: string;
  subtitle?: string;
  content: Node;
  footer?: Node;
  wide?: boolean;
  className?: string;
  onClose?: () => void;
}

export interface ModalHandle {
  root: HTMLElement;
  close: () => void;
}

const stack: ModalHandle[] = [];
let scrollLocks = 0;

function lockScroll(): void {
  scrollLocks++;
  document.body.classList.add('modal-open');
}

function unlockScroll(): void {
  scrollLocks = Math.max(0, scrollLocks - 1);
  if (scrollLocks === 0) document.body.classList.remove('modal-open');
}

export function openModal(options: ModalOptions): ModalHandle {
  const root = h('div', { class: `modal ${options.className ?? ''}` });
  const backdrop = h('div', { class: 'modal__backdrop' });
  const card = h('div', {
    class: `modal__card${options.wide ? ' modal__card--wide' : ''}`,
    role: 'dialog',
    'aria-modal': 'true',
    tabindex: -1,
  });

  if (options.title) {
    const head = h(
      'header',
      { class: 'modal__head' },
      h(
        'div',
        { class: 'modal__titles' },
        h('h2', { class: 'modal__title', text: options.title }),
        options.subtitle ? h('p', { class: 'modal__subtitle', text: options.subtitle }) : null,
      ),
      h(
        'button',
        {
          class: 'icon-btn icon-btn--ghost modal__close',
          type: 'button',
          'aria-label': 'Закрыть',
          onclick: () => close(),
        },
        h('span', { html: icon('close', 20) }),
      ),
    );
    card.append(head);
  } else {
    const closeButton = h(
      'button',
      {
        class: 'icon-btn icon-btn--ghost modal__close modal__close--floating',
        type: 'button',
        'aria-label': 'Закрыть',
        onclick: () => close(),
      },
      h('span', { html: icon('close', 20) }),
    );
    card.append(closeButton);
  }

  const body = h('div', { class: 'modal__body' }, options.content);
  card.append(body);
  if (options.footer) card.append(h('footer', { class: 'modal__foot' }, options.footer));

  root.append(backdrop, card);
  document.getElementById('modal-root')?.append(root);
  lockScroll();

  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    document.removeEventListener('keydown', onKey, true);
    unlockScroll();
    root.classList.remove('is-open');
    window.setTimeout(() => root.remove(), 200);
    const index = stack.findIndex((item) => item.root === root);
    if (index >= 0) stack.splice(index, 1);
    options.onClose?.();
  };

  const onKey = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape') return;
    if (stack[stack.length - 1]?.root !== root) return;
    event.stopPropagation();
    close();
  };

  backdrop.addEventListener('click', close);
  document.addEventListener('keydown', onKey, true);

  const handle: ModalHandle = { root, close };
  stack.push(handle);

  requestAnimationFrame(() => {
    root.classList.add('is-open');
    const focusTarget =
      card.querySelector<HTMLElement>('[autofocus]') ??
      card.querySelector<HTMLElement>('input, textarea, select') ??
      card;
    focusTarget.focus({ preventScroll: true });
  });

  return handle;
}

export function closeAllModals(): void {
  for (const handle of [...stack].reverse()) handle.close();
}

export function hasOpenModal(): boolean {
  return stack.length > 0;
}

export interface ConfirmOptions {
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
}

export function confirmDialog(options: ConfirmOptions): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: boolean, close: () => void): void => {
      if (settled) return;
      settled = true;
      resolve(value);
      close();
    };
    const handle = openModal({
      title: options.title,
      content: h('p', { class: 'dialog-text', text: options.message }),
      className: 'modal--dialog',
      onClose: () => {
        if (!settled) {
          settled = true;
          resolve(false);
        }
      },
    });
    const footer = h(
      'div',
      { class: 'dialog-actions' },
      h(
        'button',
        {
          class: 'btn btn--secondary',
          type: 'button',
          onclick: () => finish(false, handle.close),
        },
        options.cancelLabel ?? 'Отмена',
      ),
      h(
        'button',
        {
          class: `btn ${options.danger === false ? 'btn--primary' : 'btn--danger'}`,
          type: 'button',
          autofocus: true,
          onclick: () => finish(true, handle.close),
        },
        options.confirmLabel ?? 'Удалить',
      ),
    );
    handle.root.querySelector('.modal__card')?.append(h('footer', { class: 'modal__foot' }, footer));
    requestAnimationFrame(() => {
      footer.querySelector<HTMLElement>('button:last-child')?.focus({ preventScroll: true });
    });
  });
}
