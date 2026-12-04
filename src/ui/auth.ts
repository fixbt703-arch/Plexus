import type { LocalAccount } from '../core/auth';
import { h, shortKey } from '../core/utils';
import { avatarEl, brandMark } from './brand';
import { icon } from './icons';

export interface AuthHandlers {
  onQuickLogin: () => Promise<string | null> | string | null;
  onUnlock: (password: string, code: string, recoveryCode: string) => Promise<string | null>;
  onKeyLogin: (nsec: string) => Promise<string | null>;
}

export function createAuthScreen(account: LocalAccount, handlers: AuthHandlers): HTMLElement {
  const error = h('p', { class: 'auth__error', role: 'alert' });
  const lockNote = h(
    'p',
    { class: 'auth__note' },
    h('span', { class: 'auth__note-icon', html: icon('lock', 14) }),
    'Локальная защита: ключ зашифрован паролем, вход подтверждается кодом TOTP. Это не серверная 2FA — она защищает приложение на этом устройстве.',
  );

  const profile = h(
    'div',
    { class: 'auth__profile' },
    avatarEl(account.name, account.color, 'xl', false, account.avatar),
    h('h1', { class: 'auth__name', text: account.name }),
    h('p', {
      class: 'auth__key',
      text: account.username ? `@${account.username}` : 'Без @username',
    }),
  );

  const card = h(
    'div',
    { class: 'auth__card' },
    h(
      'div',
      { class: 'auth__brand' },
      brandMark(42),
      h('span', { class: 'auth__brand-name', text: 'Plexus' }),
    ),
    profile,
  );

  const passwordInput = h('input', {
    class: 'field__input',
    type: 'password',
    autocomplete: 'current-password',
    placeholder: 'Пароль от аккаунта',
    'aria-label': 'Пароль',
    'data-testid': 'auth-password',
  });
  const codeInput = h('input', {
    class: 'field__input auth__code',
    type: 'text',
    inputmode: 'numeric',
    autocomplete: 'one-time-code',
    maxlength: 6,
    placeholder: '000000',
    'aria-label': 'Код из приложения-аутентификатора',
    'data-testid': 'auth-code',
  });
  const recoveryInput = h('input', {
    class: 'field__input',
    type: 'text',
    autocomplete: 'off',
    placeholder: 'XXXX-XXXX-XXXX-XXXX',
    'aria-label': 'Код восстановления',
    'data-testid': 'auth-recovery',
  });
  const recoveryLabel = h(
    'label',
    { class: 'auth__field auth__field--hidden' },
    h('span', { class: 'field__label', text: 'Код восстановления' }),
    h('div', { class: 'field' }, recoveryInput),
  );
  const codeLabel = h(
    'label',
    { class: 'auth__field' },
    h('span', { class: 'field__label', text: 'Код из приложения-аутентификатора' }),
    h('div', { class: 'field' }, codeInput),
  );

  const submit = h(
    'button',
    { class: 'btn btn--primary btn--block btn--lg', type: 'submit', 'data-testid': 'auth-submit' },
    'Войти',
  );

  const protectedForm = h(
    'form',
    { class: 'auth__form' },
    h(
      'label',
      { class: 'auth__field' },
      h('span', { class: 'field__label', text: 'Пароль' }),
      h('div', { class: 'field' }, passwordInput),
    ),
    codeLabel,
    recoveryLabel,
    submit,
  );

  let recoveryMode = false;
  const recoveryToggle = h(
    'button',
    {
      class: 'link-btn auth__link',
      type: 'button',
      onclick: () => {
        recoveryMode = !recoveryMode;
        recoveryLabel.classList.toggle('auth__field--hidden', !recoveryMode);
        codeLabel.classList.toggle('auth__field--hidden', recoveryMode);
        recoveryToggle.textContent = recoveryMode
          ? 'Ввести код из приложения'
          : 'Использовать код восстановления';
        if (recoveryMode) codeInput.value = '';
        else recoveryInput.value = '';
        error.textContent = '';
        (recoveryMode ? recoveryInput : codeInput).focus();
      },
    },
    'Использовать код восстановления',
  );

  const quickButton = h(
    'button',
    {
      class: 'btn btn--primary btn--block btn--lg',
      type: 'button',
      'data-testid': 'auth-quick-login',
      onclick: async () => {
        quickButton.disabled = true;
        error.textContent = '';
        const message = await handlers.onQuickLogin();
        if (message) {
          error.textContent = message;
          quickButton.disabled = false;
        }
      },
    },
    h('span', { class: 'btn__icon', html: icon('arrowright', 18) }),
    'Войти',
  );

  const nsecInput = h('textarea', {
    class: 'field__input field__input--area',
    rows: 3,
    placeholder: 'nsec1…',
    spellcheck: false,
    autocomplete: 'off',
  });
  const keyForm = h(
    'form',
    { class: 'auth__form auth__form--hidden', 'data-testid': 'auth-key-form' },
    h(
      'p',
      { class: 'auth__hint' },
      'Ключ доступа — это ваш аккаунт. Вход по ключу отключает локальную 2FA на этом устройстве.',
    ),
    h('div', { class: 'field' }, nsecInput),
    h(
      'button',
      { class: 'btn btn--primary btn--block', type: 'submit' },
      'Войти по ключу',
    ),
  );

  const keyToggle = h(
    'button',
    {
      class: 'link-btn auth__link',
      type: 'button',
      onclick: () => {
        const hidden = keyForm.classList.contains('auth__form--hidden');
        keyForm.classList.toggle('auth__form--hidden', !hidden);
        protectedForm.classList.toggle('auth__form--hidden', hidden || !account.protected);
        quickButton.classList.toggle('auth__form--hidden', hidden || account.protected);
        keyToggle.textContent = hidden ? 'Назад ко входу' : 'Войти по ключу доступа';
        error.textContent = '';
        if (hidden) nsecInput.focus();
      },
    },
    'Войти по ключу доступа',
  );

  if (account.protected) {
    card.append(
      h('p', { class: 'auth__lead', text: 'Введите пароль и одноразовый код.' }),
      protectedForm,
      recoveryToggle,
      keyToggle,
      keyForm,
      error,
      lockNote,
    );
  } else {
    card.append(
      h('p', { class: 'auth__lead', text: 'Аккаунт сохранён на этом устройстве.' }),
      quickButton,
      error,
      keyToggle,
      keyForm,
    );
  }

  protectedForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    error.textContent = '';
    const password = passwordInput.value;
    const code = codeInput.value.replace(/\D/g, '');
    const recovery = recoveryMode ? recoveryInput.value.trim() : '';
    if (!password) {
      error.textContent = 'Введите пароль.';
      passwordInput.focus();
      return;
    }
    if (!recovery && code.length !== 6) {
      error.textContent = 'Введите шестизначный код из аутентификатора.';
      codeInput.focus();
      return;
    }
    submit.disabled = true;
    const message = await handlers.onUnlock(password, code, recovery);
    if (message) {
      error.textContent = message;
      submit.disabled = false;
      passwordInput.select();
    }
  });

  keyForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    error.textContent = '';
    const key = nsecInput.value.trim();
    if (!key) {
      error.textContent = 'Вставьте ключ доступа.';
      nsecInput.focus();
      return;
    }
    const message = await handlers.onKeyLogin(key);
    if (message) error.textContent = message;
  });

  const root = h(
    'div',
    { class: 'auth', 'data-testid': 'auth' },
    h('div', { class: 'auth__aurora auth__aurora--one' }),
    h('div', { class: 'auth__aurora auth__aurora--two' }),
    card,
  );

  requestAnimationFrame(() => {
    root.classList.add('is-ready');
    if (account.protected) passwordInput.focus();
    else quickButton.focus();
  });

  return root;
}
