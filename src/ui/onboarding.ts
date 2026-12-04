import { AVATAR_KEYS, avatarBackground, h, initials } from '../core/utils';
import { brandMark } from './brand';
import { icon } from './icons';

export interface OnboardingHandlers {
  onCreate: (
    name: string,
    color: string,
    username: string,
  ) => Promise<string | null> | string | null;
  onImport: (nsec: string, name: string, color: string) => string | null;
}

const COLOR_NAMES: Record<string, string> = {
  blue: 'Синий',
  violet: 'Фиолетовый',
  coral: 'Коралловый',
  green: 'Зелёный',
  amber: 'Янтарный',
  pink: 'Розовый',
  teal: 'Бирюзовый',
  slate: 'Графитовый',
};

export function createOnboarding(handlers: OnboardingHandlers): HTMLElement {
  let color = AVATAR_KEYS[Math.floor(Math.random() * AVATAR_KEYS.length)];

  const error = h('p', { class: 'onboarding__error', role: 'alert' });
  const nameInput = h('input', {
    class: 'field__input field__input--lg',
    id: 'ob-name',
    type: 'text',
    maxlength: 32,
    placeholder: 'Например, Аня',
    autocomplete: 'off',
    autofocus: true,
    'aria-label': 'Как вас зовут',
    'data-testid': 'onboarding-name',
  });
  const usernameInput = h('input', {
    class: 'field__input',
    id: 'ob-username',
    type: 'text',
    maxlength: 20,
    placeholder: 'anya',
    autocomplete: 'off',
    spellcheck: false,
    'aria-label': '@username для поиска',
    'data-testid': 'onboarding-username',
  });
  const preview = h('div', { class: 'avatar avatar--xl onboarding__preview' });
  preview.style.background = avatarBackground(color);
  const previewInitials = h('span', { class: 'avatar__initials', text: '?' });
  preview.append(previewInitials);

  const swatches = h('div', { class: 'swatches', role: 'radiogroup', 'aria-label': 'Цвет профиля' });
  const renderSwatches = (): void => {
    swatches.replaceChildren(
      ...AVATAR_KEYS.map((key) => {
        const selected = key === color;
        return h('button', {
          class: `swatch${selected ? ' is-selected' : ''}`,
          type: 'button',
          role: 'radio',
          'aria-checked': selected ? 'true' : 'false',
          'aria-label': COLOR_NAMES[key] ?? key,
          style: { background: avatarBackground(key) },
          onclick: () => {
            color = key;
            preview.style.background = avatarBackground(color);
            renderSwatches();
          },
        });
      }),
    );
  };
  renderSwatches();

  const updatePreview = (): void => {
    const value = nameInput.value.trim();
    previewInitials.textContent = value ? initials(value) : '?';
  };
  nameInput.addEventListener('input', updatePreview);

  const createButton = h(
    'button',
    { class: 'btn btn--primary btn--block btn--lg', type: 'submit', 'data-testid': 'onboarding-create' },
    'Создать профиль',
    h('span', { class: 'btn__icon', html: icon('arrowright', 18) }),
  );

  const createForm = h(
    'form',
    { class: 'onboarding__form' },
    h('label', { class: 'field__label', for: 'ob-name' }, 'Как вас зовут?'),
    h('div', { class: 'field' }, nameInput),
    h('label', { class: 'field__label', for: 'ob-username' }, '@username для поиска'),
    h(
      'div',
      { class: 'field field--prefix' },
      h('span', { class: 'field__prefix', text: '@' }),
      usernameInput,
    ),
    h('div', { class: 'field__hint' }, 'По нику вас смогут найти и добавить. Имя и аватар видят только собеседники.'),
    h('div', { class: 'onboarding__colors' }, preview, swatches),
    createButton,
  );

  const importKey = h('textarea', {
    class: 'field__input field__input--area',
    rows: 3,
    placeholder: 'nsec1…',
    autocomplete: 'off',
    spellcheck: false,
    'aria-label': 'Ключ доступа',
    'data-testid': 'onboarding-key',
  });
  const importName = h('input', {
    class: 'field__input',
    type: 'text',
    maxlength: 32,
    placeholder: 'Ваше имя (необязательно)',
    autocomplete: 'off',
    'aria-label': 'Имя',
  });
  const importButton = h(
    'button',
    { class: 'btn btn--primary btn--block', type: 'submit', 'data-testid': 'onboarding-import' },
    'Восстановить профиль',
  );
  const importForm = h(
    'form',
    { class: 'onboarding__form onboarding__form--hidden' },
    h(
      'div',
      { class: 'onboarding__form-head' },
      h('h2', { class: 'onboarding__form-title', text: 'Вход по ключу' }),
      h('p', { class: 'onboarding__form-sub', text: 'Введите ключ доступа, который сохранили на другом устройстве.' }),
    ),
    h('label', { class: 'field__label' }, 'Ключ доступа'),
    h('div', { class: 'field' }, importKey),
    h('label', { class: 'field__label' }, 'Имя'),
    h('div', { class: 'field' }, importName),
    importButton,
    h(
      'button',
      {
        class: 'link-btn',
        type: 'button',
        onclick: () => showMode('create'),
      },
      'Назад к созданию профиля',
    ),
  );

  const importToggle = h(
    'button',
    {
      class: 'link-btn onboarding__switch',
      type: 'button',
      'data-testid': 'onboarding-import-toggle',
      onclick: () => showMode('import'),
    },
    'У меня уже есть ключ доступа',
  );

  const showMode = (mode: 'create' | 'import'): void => {
    error.textContent = '';
    const importing = mode === 'import';
    createForm.classList.toggle('onboarding__form--hidden', importing);
    importForm.classList.toggle('onboarding__form--hidden', !importing);
    importToggle.classList.toggle('onboarding__switch--hidden', importing);
    if (importing) importKey.focus();
    else nameInput.focus();
  };

  createForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (createButton.disabled) return;
    error.textContent = '';
    const name = nameInput.value.trim();
    if (!name) {
      error.textContent = 'Введите имя — его увидят собеседники.';
      createForm.classList.remove('is-shaking');
      void createForm.offsetWidth;
      createForm.classList.add('is-shaking');
      nameInput.focus();
      return;
    }
    const username = usernameInput.value.trim().replace(/^@/, '').toLowerCase();
    if (username && !/^[a-z0-9_]{3,20}$/.test(username)) {
      error.textContent = 'Юзернейм: 3–20 символов, латиница, цифры и _.';
      usernameInput.focus();
      return;
    }
    createButton.disabled = true;
    const label = createButton.firstChild;
    if (label instanceof Text) label.textContent = 'Проверяем… ';
    try {
      const message = await handlers.onCreate(name, color, username);
      if (message) error.textContent = message;
    } finally {
      createButton.disabled = false;
      if (label instanceof Text) label.textContent = 'Создать профиль';
    }
  });

  importForm.addEventListener('submit', (event) => {
    event.preventDefault();
    error.textContent = '';
    const key = importKey.value.trim();
    if (!key) {
      error.textContent = 'Вставьте ключ доступа.';
      importKey.focus();
      return;
    }
    const message = handlers.onImport(key, importName.value.trim() || 'Я', color);
    if (message) error.textContent = message;
  });

  const trust = h(
    'div',
    { class: 'onboarding__trust' },
    h('span', { class: 'trust-item', html: icon('shield', 16) + '<span>E2EE</span>' }),
    h('span', { class: 'trust-item', html: icon('users', 16) + '<span>Без аккаунтов</span>' }),
    h('span', { class: 'trust-item', html: icon('download', 16) + '<span>Без установки</span>' }),
  );

  const card = h(
    'div',
    { class: 'onboarding__card' },
    h(
      'div',
      { class: 'onboarding__brand' },
      brandMark(44),
      h('div', { class: 'onboarding__brand-text' }, h('span', { class: 'onboarding__brand-name', text: 'Plexus' })),
    ),
    h('h1', { class: 'onboarding__title', text: 'Создайте профиль' }),
    h('p', { class: 'onboarding__subtitle', text: 'Без номера телефона, почты и пароля. Ключ останется на этом устройстве.' }),
    createForm,
    importForm,
    importToggle,
    error,
    trust,
  );

  const intro = h(
    'div',
    { class: 'onboarding__intro' },
    h('span', { class: 'onboarding__eyebrow' }, 'PLEXUS 1.0'),
    h('h2', { class: 'onboarding__headline' }, 'Общайтесь ', h('span', { class: 'text-gradient', text: 'напрямую' }), '.'),
    h(
      'p',
      { class: 'onboarding__lead' },
      'Сообщения шифруются на вашем устройстве и идут только адресату. Никаких серверов Plexus, аккаунтов и номеров телефона.',
    ),
    h(
      'ul',
      { class: 'feature-list' },
      h('li', { html: icon('lock', 18) + '<span><b>Сквозное шифрование.</b> Ключи есть только у вас двоих.</span>' }),
      h('li', { html: icon('users', 18) + '<span><b>Вы сами решаете, кто рядом.</b> Добавление по @username.</span>' }),
      h('li', { html: icon('sparkles', 18) + '<span><b>Plexus.exe.</b> Запускается двойным кликом — без установки и аккаунтов.</span>' }),
    ),
    h(
      'div',
      { class: 'demo' },
      h(
        'div',
        { class: 'demo__bubble demo__bubble--in' },
        'Привет! Теперь без серверов?',
        h('span', { class: 'demo__time', text: '12:41' }),
      ),
      h(
        'div',
        { class: 'demo__bubble demo__bubble--out' },
        'Только ты и я. Всё зашифровано 🔒',
        h('span', { class: 'demo__time demo__time--out', text: '12:42' }),
      ),
      h('div', { class: 'demo__typing', html: '<i></i><i></i><i></i>' }),
      h('div', { class: 'demo__node demo__node--a' }),
      h('div', { class: 'demo__node demo__node--b' }),
      h('div', { class: 'demo__node demo__node--c' }),
    ),
  );

  const root = h('div', { class: 'onboarding', 'data-testid': 'onboarding' }, intro, card);

  requestAnimationFrame(() => {
    root.classList.add('is-ready');
    nameInput.focus({ preventScroll: true });
  });

  return root;
}
