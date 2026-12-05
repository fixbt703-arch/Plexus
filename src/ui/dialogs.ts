import type { App } from './app';
import type { AccentId, Contact, Density, FontSize, UpdateStatus, Wallpaper } from '../types';
import {
  copyText,
  formatFullDate,
  formatLastSeen,
  h,
  plural,
  shortKey,
} from '../core/utils';
import { encodeNsec } from '../core/crypto';
import { inviteMessage } from '../core/invite';
import { normalizeRelayUrl } from '../core/relay';
import { ACCENT_PALETTES, DEFAULT_RELAYS } from '../core/store';
import { qrSvg } from '../core/qr';
import {
  generateTotpSecret,
  makeRecoveryCode,
  otpauthUri,
  verifyTotp,
} from '../core/vault';
import { avatarEl, brandMark } from './brand';
import { icon } from './icons';
import { confirmDialog, openModal, type ModalHandle } from './modal';
import { toast, toastError } from './toast';

const VERSION = '1.0.11';

function settingsSection(title: string, ...children: Node[]): HTMLElement {
  return h(
    'section',
    { class: 'settings__group' },
    h('h3', { class: 'settings__group-title', text: title }),
    ...children,
  );
}

function settingRow(title: string, description: string | null, control: Node): HTMLElement {
  if (control instanceof HTMLElement && !control.getAttribute('aria-label')) {
    control.setAttribute('aria-label', title);
  }
  return h(
    'div',
    { class: 'setting-row' },
    h(
      'div',
      { class: 'setting-row__text' },
      h('span', { class: 'setting-row__title', text: title }),
      description ? h('span', { class: 'setting-row__desc', text: description }) : null,
    ),
    h('div', { class: 'setting-row__control' }, control),
  );
}

function switchControl(checked: boolean, onChange: (next: boolean) => void): HTMLButtonElement {
  const button = h('button', {
    class: `switch${checked ? ' is-on' : ''}`,
    type: 'button',
    role: 'switch',
    'aria-checked': checked ? 'true' : 'false',
  });
  button.append(h('span', { class: 'switch__thumb' }));
  button.addEventListener('click', () => {
    const next = !button.classList.contains('is-on');
    button.classList.toggle('is-on', next);
    button.setAttribute('aria-checked', next ? 'true' : 'false');
    onChange(next);
  });
  return button;
}

function segmented<T extends string>(
  options: Array<{ value: T; label: string; iconName?: string }>,
  value: T,
  onChange: (next: T) => void,
): HTMLElement {
  const group = h('div', { class: 'segment', role: 'radiogroup' });
  const render = (): void => {
    group.replaceChildren(
      ...options.map((option) =>
        h(
          'button',
          {
            class: `segment__item${option.value === value ? ' is-active' : ''}`,
            type: 'button',
            role: 'radio',
            'aria-checked': option.value === value ? 'true' : 'false',
            onclick: () => {
              value = option.value;
              render();
              onChange(value);
            },
          },
          option.iconName ? h('span', { class: 'segment__icon', html: icon(option.iconName, 16) }) : null,
          option.label,
        ),
      ),
    );
  };
  render();
  return group;
}

function copyButton(getText: () => string, label = 'Копировать', success = 'Скопировано'): HTMLButtonElement {
  const button = h(
    'button',
    { class: 'btn btn--secondary btn--sm', type: 'button' },
    h('span', { class: 'btn__icon', html: icon('copy', 16) }),
    label,
  );
  button.addEventListener('click', async () => {
    const ok = await copyText(getText());
    if (ok) toast(success, { tone: 'success', iconName: 'check' });
    else toastError('Не удалось скопировать. Выделите текст вручную.');
  });
  return button;
}

export function openAddContactDialog(
  app: App,
  initialTab: 'mine' | 'add' = 'mine',
  initialCode = '',
): ModalHandle {
  const identity = app.store.identity;
  if (!identity) throw new Error('No identity');
  const invite = app.messenger?.getInvite() ?? '';
  let tab: 'mine' | 'add' | 'username' = initialCode ? 'add' : initialTab;

  const minePanel = h('div', { class: 'add-contact__panel' });
  const addPanel = h('div', { class: 'add-contact__panel add-contact__panel--hidden' });
  const usernamePanel = h('div', { class: 'add-contact__panel' });

  const mineContent = h(
    'div',
    { class: 'invite' },
    h(
      'div',
      { class: 'invite__qr' },
      h('div', { class: 'invite__qr-inner', html: qrSvg(invite, 4, 2) }),
    ),
    h(
      'p',
      { class: 'invite__hint' },
      'Покажите QR-код или отправьте другу код ниже. Ему достаточно открыть Plexus и вставить код.',
    ),
    h(
      'div',
      { class: 'invite__code' },
      h('textarea', {
        class: 'invite__code-input',
        readonly: true,
        rows: 3,
        spellcheck: false,
        'data-testid': 'invite-code',
        value: invite,
        onclick: (event: Event) => (event.target as HTMLTextAreaElement).select(),
      }),
    ),
    h(
      'div',
      { class: 'invite__actions' },
      copyButton(() => invite, 'Скопировать код', 'Код приглашения скопирован'),
      copyButton(() => inviteMessage(identity), 'Скопировать приглашение', 'Приглашение скопировано'),
    ),
    h(
      'p',
      { class: 'invite__note' },
      h('span', { class: 'invite__note-icon', html: icon('lock', 14) }),
      'Код содержит только ваш публичный ключ, имя и цвет. Ключ доступа не передаётся.',
    ),
  );
  minePanel.append(mineContent);

  const addInput = h('textarea', {
    class: 'field__input field__input--area',
    rows: 4,
    placeholder: 'Вставьте код PLEXUS1…, npub… или ссылку-приглашение',
    spellcheck: false,
    'data-testid': 'add-contact-input',
  });
  if (initialCode) addInput.value = initialCode;
  const addError = h('p', { class: 'form-error', role: 'alert' });
  const addSubmit = h(
    'button',
    { class: 'btn btn--primary btn--block', type: 'submit', 'data-testid': 'add-contact-submit' },
    h('span', { class: 'btn__icon', html: icon('plus', 18) }),
    'Добавить контакт',
  );

  const addForm = h(
    'form',
    { class: 'add-contact__form' },
    h(
      'p',
      { class: 'dialog-text' },
      'Вставьте код, который прислал друг. Он начинается с PLEXUS1, npub или содержит 64 символа ключа.',
    ),
    h('div', { class: 'field' }, addInput),
    addError,
    addSubmit,
  );
  addForm.addEventListener('submit', (event) => {
    event.preventDefault();
    addError.textContent = '';
    const value = addInput.value.trim();
    if (!value) {
      addError.textContent = 'Вставьте код приглашения.';
      addInput.focus();
      return;
    }
    const result = app.messenger?.addContactByCode(value);
    if (!result || result.error || !result.contact) {
      addError.textContent = result?.error ?? 'Не удалось добавить контакт';
      return;
    }
    handle.close();
    toast(`Контакт «${result.contact.name}» добавлен`, { tone: 'success', iconName: 'users' });
    app.openChat(result.contact.pk);
  });
  addPanel.append(addForm);

  const usernameInput = h('input', {
    class: 'field__input',
    type: 'text',
    placeholder: '@username',
    autocomplete: 'off',
    spellcheck: false,
    'data-testid': 'username-search-input',
  });
  const usernameError = h('p', { class: 'form-error', role: 'alert' });
  const usernameResult = h('div', { class: 'username-result', 'data-testid': 'username-result' });
  const usernameSubmit = h(
    'button',
    {
      class: 'btn btn--primary btn--block',
      type: 'submit',
      'data-testid': 'username-search',
    },
    h('span', { class: 'btn__icon', html: icon('search', 18) }),
    'Найти по юзернейму',
  );
  const usernameForm = h(
    'form',
    { class: 'add-contact__form' },
    h(
      'p',
      { class: 'dialog-text' },
      'Введите @username из профиля друга. Поиск идёт по публичному реестру relay-сети; уникальность юзернейма проверяется по доступным узлам.',
    ),
    h('div', { class: 'field' }, usernameInput),
    usernameError,
    usernameSubmit,
    usernameResult,
  );
  usernameForm.addEventListener('submit', (event) => {
    event.preventDefault();
    usernameError.textContent = '';
    usernameResult.replaceChildren();
    const username = usernameInput.value.trim().replace(/^@/, '').toLowerCase();
    if (!/^[a-z0-9_]{3,20}$/.test(username)) {
      usernameError.textContent = 'Юзернейм: 3–20 символов, латиница, цифры и _.';
      return;
    }
    usernameSubmit.disabled = true;
    usernameResult.append(h('p', { class: 'settings__note', text: 'Ищем в relay…' }));
    void (async () => {
      try {
        const lookup = await app.messenger?.lookupUsername(username);
        usernameResult.replaceChildren();
        if (!lookup) {
          usernameError.textContent = `@${username} не найден.`;
          return;
        }
        if (lookup.pk === identity.pk) {
          usernameError.textContent = 'Это ваш собственный юзернейм.';
          return;
        }
        const add = h(
          'button',
          {
            class: 'btn btn--primary btn--sm',
            type: 'button',
            'data-testid': 'username-add',
          },
          'Добавить',
        );
        add.addEventListener('click', () => {
          const contact = app.messenger?.addContactFromProfile(lookup);
          if (!contact) {
            usernameError.textContent = 'Не удалось добавить контакт.';
            return;
          }
          handle.close();
          toast(`Контакт «${contact.name}» добавлен`, { tone: 'success', iconName: 'users' });
          app.openChat(contact.pk);
        });
        usernameResult.append(
          h(
            'div',
            { class: 'username-card' },
            avatarEl(
              lookup.record.name,
              lookup.record.color,
              'lg',
              false,
              lookup.record.avatar,
            ),
            h(
              'div',
              { class: 'username-card__text' },
              h('span', { class: 'username-card__name', text: lookup.record.name }),
              h('span', { class: 'username-card__handle', text: `@${lookup.record.username}` }),
              lookup.record.about
                ? h('span', { class: 'username-card__about', text: lookup.record.about })
                : null,
            ),
            add,
          ),
        );
      } finally {
        usernameSubmit.disabled = false;
      }
    })();
  });
  usernamePanel.append(usernameForm);

  const tabMine = h(
    'button',
    {
      class: 'tab',
      type: 'button',
      'data-testid': 'tab-mine',
      onclick: () => selectTab('mine'),
    },
    'Мой код',
  );
  const tabAdd = h(
    'button',
    {
      class: 'tab',
      type: 'button',
      'data-testid': 'tab-add',
      onclick: () => selectTab('add'),
    },
    'По коду',
  );
  const tabUsername = h(
    'button',
    {
      class: 'tab',
      type: 'button',
      'data-testid': 'tab-username',
      onclick: () => selectTab('username'),
    },
    '@username',
  );
  const tabs = h('div', { class: 'tabs tabs--three' }, tabMine, tabAdd, tabUsername);

  const selectTab = (next: 'mine' | 'add' | 'username'): void => {
    tab = next;
    tabMine.classList.toggle('is-active', tab === 'mine');
    tabAdd.classList.toggle('is-active', tab === 'add');
    tabUsername.classList.toggle('is-active', tab === 'username');
    minePanel.classList.toggle('add-contact__panel--hidden', tab !== 'mine');
    addPanel.classList.toggle('add-contact__panel--hidden', tab !== 'add');
    usernamePanel.classList.toggle('add-contact__panel--hidden', tab !== 'username');
    if (tab === 'add') setTimeout(() => addInput.focus(), 50);
    if (tab === 'username') setTimeout(() => usernameInput.focus(), 50);
  };
  const content = h('div', { class: 'add-contact' }, usernamePanel);
  const handle = openModal({
    title: 'Добавить по @username',
    subtitle: 'Найдите друга по нику — ключи больше не нужны',
    content,
    className: 'modal--add-contact',
  });
  window.setTimeout(() => usernameInput.focus(), 80);
  return handle;
}

export function openSettingsDialog(app: App): ModalHandle {
  const identity = app.store.identity;
  if (!identity) throw new Error('No identity');

  const profileName = h('input', {
    class: 'field__input',
    type: 'text',
    maxlength: 32,
    value: identity.name,
    autocomplete: 'off',
    'aria-label': 'Имя',
    'data-testid': 'settings-name',
  });
  const profileUsername = h('input', {
    class: 'field__input',
    type: 'text',
    maxlength: 20,
    value: identity.username || '',
    placeholder: 'username',
    autocomplete: 'off',
    'aria-label': '@username',
    'data-testid': 'settings-username',
  });
  const profileAbout = h('textarea', {
    class: 'field__input field__input--area',
    maxlength: 200,
    rows: 2,
    placeholder: 'Пара слов о себе',
    'aria-label': 'О себе',
    'data-testid': 'settings-about',
    value: identity.about || '',
  });
  let profileAvatar = identity.avatar || '';
  const avatarPreview = h('div', { class: 'settings__avatar-preview' });
  const renderAvatarPreview = (): void => {
    avatarPreview.replaceChildren(
      avatarEl(identity.name, identity.color, 'lg', false, profileAvatar || undefined),
    );
  };
  renderAvatarPreview();
  const avatarInput = h('input', {
    type: 'file',
    accept: 'image/*',
    class: 'settings__avatar-input',
    tabindex: -1,
    'aria-hidden': 'true',
    'data-testid': 'settings-avatar-input',
  });
  const avatarPick = h(
    'button',
    { class: 'btn btn--secondary btn--sm', type: 'button', 'data-testid': 'settings-avatar' },
    'Фото',
  );
  const avatarRemove = h(
    'button',
    { class: 'link-btn', type: 'button' },
    'Убрать',
  );
  avatarPick.addEventListener('click', () => avatarInput.click());
  avatarRemove.addEventListener('click', () => {
    profileAvatar = '';
    renderAvatarPreview();
  });
  let avatarToken = 0;
  avatarInput.addEventListener('change', () => {
    const file = avatarInput.files?.[0];
    avatarInput.value = '';
    if (!file) return;
    const token = ++avatarToken;
    void (async () => {
      let bitmap: ImageBitmap | null = null;
      try {
        bitmap = await createImageBitmap(file);
        const size = Math.min(bitmap.width, bitmap.height);
        const canvas = document.createElement('canvas');
        canvas.width = 160;
        canvas.height = 160;
        const context = canvas.getContext('2d');
        if (!context) return;
        context.drawImage(
          bitmap,
          (bitmap.width - size) / 2,
          (bitmap.height - size) / 2,
          size,
          size,
          0,
          0,
          160,
          160,
        );
        if (token !== avatarToken) return;
        profileAvatar = canvas.toDataURL('image/jpeg', 0.7);
        renderAvatarPreview();
      } catch {
        if (token === avatarToken) toastError('Не удалось прочитать изображение.');
      } finally {
        bitmap?.close();
      }
    })();
  });
  const profileSave = h(
    'button',
    { class: 'btn btn--secondary btn--sm', type: 'button', 'data-testid': 'settings-profile-save' },
    'Сохранить',
  );
  profileSave.addEventListener('click', async () => {
    const username = profileUsername.value.trim().replace(/^@/, '').toLowerCase();
    if (username && !/^[a-z0-9_]{3,20}$/.test(username)) {
      toastError('Юзернейм: 3–20 символов, латиница, цифры и _.');
      return;
    }
    profileSave.disabled = true;
    const originalLabel = profileSave.textContent;
    try {
      if (username && username !== identity.username) {
        profileSave.textContent = 'Проверяем…';
        const check = await app.messenger?.checkUsername(username);
        if (check && !check.available) {
          toastError(`@${username} уже занят другим пользователем.`);
          return;
        }
      }
      app.store.updateIdentity({
        name: profileName.value,
        avatar: profileAvatar,
        about: profileAbout.value,
        username,
      });
      app.profileChanged();
      renderAvatarPreview();
      if (app.messenger) {
        const published = await app.messenger.publishUsername();
        if (username && !published) {
          toast('Профиль сохранён локально. Реестр юзернеймов сейчас недоступен.', {
            iconName: 'link',
          });
          return;
        }
      }
      toast('Профиль обновлён', { tone: 'success', iconName: 'check' });
    } finally {
      profileSave.disabled = false;
      profileSave.textContent = originalLabel;
    }
  });

  const themeSegment = segmented(
    [
      { value: 'light' as const, label: 'Светлая', iconName: 'sun' },
      { value: 'dark' as const, label: 'Тёмная', iconName: 'moon' },
      { value: 'system' as const, label: 'Системная', iconName: 'monitor' },
    ],
    app.store.settings.theme,
    (theme) => {
      app.store.setSettings({ theme });
      app.applyTheme();
    },
  );

  const accentPicker = h('div', {
    class: 'accent-swatches',
    role: 'radiogroup',
    'aria-label': 'Акцентный цвет',
  });
  const renderAccents = (): void => {
    accentPicker.replaceChildren(
      ...(Object.entries(ACCENT_PALETTES) as Array<
        [AccentId, (typeof ACCENT_PALETTES)[AccentId]]
      >).map(([id, palette]) =>
        h('button', {
          class: `accent-swatch${app.store.settings.accent === id ? ' is-selected' : ''}`,
          type: 'button',
          role: 'radio',
          'aria-checked': app.store.settings.accent === id ? 'true' : 'false',
          'aria-label': palette.name,
          title: palette.name,
          style: { background: `linear-gradient(135deg, ${palette.from}, ${palette.to})` },
          onclick: () => {
            app.store.setSettings({ accent: id });
            app.applyTheme();
            renderAccents();
          },
        }),
      ),
    );
  };
  renderAccents();

  const fontSegment = segmented<FontSize>(
    [
      { value: 'small', label: 'Мелкий' },
      { value: 'normal', label: 'Обычный' },
      { value: 'large', label: 'Крупный' },
    ],
    app.store.settings.fontSize,
    (fontSize) => {
      app.store.setSettings({ fontSize });
      app.applyTheme();
    },
  );

  const densitySegment = segmented<Density>(
    [
      { value: 'cozy', label: 'Свободно' },
      { value: 'compact', label: 'Компактно' },
    ],
    app.store.settings.density,
    (density) => {
      app.store.setSettings({ density });
      app.applyTheme();
    },
  );

  const wallpaperSegment = segmented<Wallpaper>(
    [
      { value: 'aurora', label: 'Аврора' },
      { value: 'plain', label: 'Чистый' },
      { value: 'dots', label: 'Точки' },
    ],
    app.store.settings.wallpaper,
    (wallpaper) => {
      app.store.setSettings({ wallpaper });
      app.applyTheme();
    },
  );

  const soundSwitch = switchControl(app.store.settings.sound, (next) => {
    app.store.setSettings({ sound: next });
  });

  const previewsSwitch = switchControl(app.store.settings.messagePreviews, (next) => {
    app.store.setSettings({ messagePreviews: next });
  });

  const receiptsSwitch = switchControl(app.store.settings.readReceipts, (next) => {
    app.store.setSettings({ readReceipts: next });
  });

  const typingSwitch = switchControl(app.store.settings.typingIndicator, (next) => {
    app.store.setSettings({ typingIndicator: next });
  });

  const presenceSwitch = switchControl(app.store.settings.presence, (next) => {
    app.store.setSettings({ presence: next });
    if (app.activeChat) app.renderChatList();
  });

  const deviceSyncSwitch = switchControl(app.store.settings.deviceSync, (next) => {
    app.store.setSettings({ deviceSync: next });
    if (next) app.messenger?.scheduleSync();
  });

  const notificationsSwitch = switchControl(app.store.settings.notifications, (next) => {
    if (!next) {
      app.store.setSettings({ notifications: false });
      return;
    }
    void app.requestNotifications().then((granted) => {
      if (granted) {
        app.store.setSettings({ notifications: true });
      } else {
        app.store.setSettings({ notifications: false });
        notificationsSwitch.classList.remove('is-on');
        notificationsSwitch.setAttribute('aria-checked', 'false');
        toastError('Уведомления недоступны. Разрешите их в настройках браузера.');
      }
    });
  });

  const blossomInput = h('input', {
    class: 'field__input',
    type: 'url',
    value: app.store.settings.blossomServer,
    placeholder: 'https://blossom.example.com',
    spellcheck: false,
    autocomplete: 'off',
    'data-testid': 'blossom-server',
  });
  const blossomError = h('p', { class: 'form-error' });
  const saveBlossom = (): void => {
    const value = blossomInput.value.trim().replace(/\/+$/, '');
    if (!/^https?:\/\/[^\s]+$/i.test(value)) {
      blossomError.textContent = 'Нужен адрес вида https://blossom.example.com';
      return;
    }
    blossomError.textContent = '';
    app.store.setSettings({ blossomServer: value.slice(0, 300) });
    toast('Blossom-сервер сохранён', { tone: 'success' });
  };
  blossomInput.addEventListener('change', saveBlossom);
  blossomInput.addEventListener('blur', saveBlossom);
  const blossomBox = h(
    'div',
    { class: 'blossom-box' },
    h('label', { class: 'field__label', text: 'Blossom-сервер для файлов больше 8 МБ' }),
    h('div', { class: 'field' }, blossomInput),
    blossomError,
    h(
      'p',
      { class: 'settings__note' },
      'До 8 МБ файл идёт через relay, 8–100 МБ — частями на выбранный публичный Blossom-сервер, а от 100 МБ — напрямую между онлайн-участниками по WebRTC. Лимит вложения — 10 ГБ. Публичные Blossom-серверы обычно ограничены 100 МБ, поэтому большие файлы используют прямую передачу.',
    ),
  );

  const relaysBox = h('div', { class: 'relays' });
  const relayInput = h('input', {
    class: 'field__input',
    type: 'text',
    placeholder: 'wss://relay.example.com',
    spellcheck: false,
    autocomplete: 'off',
  });
  const relayError = h('p', { class: 'form-error' });
  const addRelay = (): void => {
    relayError.textContent = '';
    const normalized = normalizeRelayUrl(relayInput.value);
    if (!normalized) {
      relayError.textContent = 'Нужен адрес вида wss://relay.example.com';
      return;
    }
    if (app.store.settings.relays.includes(normalized)) {
      relayError.textContent = 'Этот узел уже добавлен.';
      return;
    }
    const next = [...app.store.settings.relays, normalized];
    app.messenger?.restartNetwork(next);
    relayInput.value = '';
    renderRelays();
    toast('Узел сети добавлен', { tone: 'success' });
  };

  const renderRelays = (): void => {
    const snapshot = app.messenger?.getConnection();
    relaysBox.replaceChildren(
      ...app.store.settings.relays.map((url) => {
        const state = snapshot?.relays.find((relay) => relay.url === url)?.state ?? 'closed';
        return h(
          'div',
          { class: 'relay-row' },
          h('span', { class: `relay-row__dot relay-row__dot--${state}` }),
          h('span', { class: 'relay-row__url', text: url }),
          h(
            'button',
            {
              class: 'icon-btn icon-btn--tiny',
              type: 'button',
              'aria-label': `Удалить ${url}`,
              onclick: () => {
                const next = app.store.settings.relays.filter((item) => item !== url);
                app.messenger?.restartNetwork(next);
                renderRelays();
              },
            },
            h('span', { html: icon('close', 14) }),
          ),
        );
      }),
    );
  };
  renderRelays();

  const turnUrl = h('input', {
    class: 'field__input',
    type: 'text',
    placeholder: 'turn:turn.example.com:3478',
    spellcheck: false,
    autocomplete: 'off',
    value: app.store.settings.turnUrl,
    'aria-label': 'TURN URL',
    'data-testid': 'turn-url',
  });
  const turnUsername = h('input', {
    class: 'field__input',
    type: 'text',
    placeholder: 'Логин TURN',
    autocomplete: 'off',
    value: app.store.settings.turnUsername,
    'aria-label': 'TURN username',
    'data-testid': 'turn-username',
  });
  const turnCredential = h('input', {
    class: 'field__input',
    type: 'password',
    placeholder: 'Пароль TURN',
    autocomplete: 'new-password',
    value: app.store.settings.turnCredential,
    'aria-label': 'TURN credential',
    'data-testid': 'turn-credential',
  });
  const saveTurn = (): void => {
    app.store.setSettings({
      turnUrl: turnUrl.value,
      turnUsername: turnUsername.value,
      turnCredential: turnCredential.value,
    });
  };
  for (const field of [turnUrl, turnUsername, turnCredential]) {
    field.addEventListener('change', saveTurn);
    field.addEventListener('blur', saveTurn);
  }
  const turnBox = h(
    'div',
    { class: 'turn-box' },
    h(
      'p',
      { class: 'settings__note' },
      'Публичный STUN уже включён. TURN нужен, если звонок не соединяется за симметричным NAT; можно указать свой TURN-сервер. Учётные данные хранятся только на этом устройстве.',
    ),
    h('div', { class: 'turn-grid' }, turnUrl, turnUsername, turnCredential),
  );

  const keyValue = h('code', {
    class: 'secret',
    text: '••••••••••••••••••••••••••••••••••••••••',
  });
  let keyVisible = false;
  const keyToggle = h(
    'button',
    { class: 'btn btn--secondary btn--sm', type: 'button' },
    h('span', { class: 'btn__icon', html: icon('key', 16) }),
    'Показать',
  );
  keyToggle.addEventListener('click', () => {
    keyVisible = !keyVisible;
    keyValue.textContent = keyVisible ? encodeNsec(identity.sk) : '••••••••••••••••••••••••••••••••••••••••';
    keyToggle.lastChild!.textContent = keyVisible ? 'Скрыть' : 'Показать';
  });
  const keyCopy = copyButton(
    () => encodeNsec(identity.sk),
    'Копировать ключ',
    'Ключ скопирован. Никому его не передавайте',
  );

  const resetButton = h(
    'button',
    { class: 'btn btn--danger btn--block', type: 'button' },
    h('span', { class: 'btn__icon', html: icon('trash', 16) }),
    'Сбросить все данные',
  );
  resetButton.addEventListener('click', async () => {
    const confirmed = await confirmDialog({
      title: 'Сбросить Plexus?',
      message: 'Профиль, контакты и переписка будут удалены с этого устройства. Восстановить их можно только по ключу доступа, если вы его сохранили.',
      confirmLabel: 'Сбросить всё',
    });
    if (confirmed) app.resetAll();
  });

  const updateBox = h('div', { class: 'updates' });
  const statusText = (status: UpdateStatus | null): string => {
    if (!status) return 'Проверим обновления автоматически при запуске.';
    switch (status.state) {
      case 'checking':
        return 'Проверяем GitHub…';
      case 'none':
        return `Установлена последняя версия${status.version ? ` (${status.version})` : ''}.`;
      case 'available':
        return `Доступна версия ${status.version}.`;
      case 'downloading':
        return `Скачиваем обновление… ${status.percent ?? 0}%`;
      case 'ready':
        return 'Обновление скачано. Можно установить и перезапустить.';
      case 'error':
        return `Не удалось проверить обновления: ${status.error ?? 'ошибка сети'}`;
      case 'unsupported':
        return 'Автообновление доступно только в собранной Windows-версии.';
      default:
        return 'Проверим обновления автоматически при запуске.';
    }
  };
  const renderUpdate = (): void => {
    const status = app.getUpdateStatus();
    const desktopUpdates = window.plexusDesktop?.updates;
    const actions = h('div', { class: 'updates__actions' });
    if (desktopUpdates) {
      if (status?.state === 'ready') {
        actions.append(
          h(
            'button',
            {
              class: 'btn btn--primary btn--sm',
              type: 'button',
              'data-testid': 'update-install',
              onclick: () => app.installUpdate(),
            },
            'Установить и перезапустить',
          ),
        );
      } else if (status?.state === 'available') {
        actions.append(
          h(
            'button',
            {
              class: 'btn btn--primary btn--sm',
              type: 'button',
              'data-testid': 'update-download',
              onclick: () => app.downloadUpdate(),
            },
            h('span', { class: 'btn__icon', html: icon('download', 16) }),
            'Скачать обновление',
          ),
        );
      }
      actions.append(
        h(
          'button',
          {
            class: 'btn btn--secondary btn--sm',
            type: 'button',
            'data-testid': 'update-check',
            disabled: status?.state === 'checking' || status?.state === 'downloading',
            onclick: () => app.checkUpdates(),
          },
          'Проверить',
        ),
      );
      if (status?.state === 'error') {
        actions.append(
          h(
            'button',
            { class: 'link-btn', type: 'button', onclick: () => app.openUpdatePage() },
            'Открыть GitHub Releases',
          ),
        );
      }
    }
    updateBox.replaceChildren(
      h(
        'div',
        { class: 'about-line' },
        h('span', { class: 'about-line__name', text: 'Версия' }),
        h('span', { class: 'about-line__version', text: VERSION }),
      ),
      h('p', { class: 'settings__note', text: statusText(status) }),
      status?.state === 'available' && status.notes
        ? h('p', { class: 'updates__notes', text: status.notes.slice(0, 500) })
        : '',
      actions,
    );
  };
  const onUpdate = (): void => renderUpdate();
  window.addEventListener('plexus-update-status', onUpdate);
  renderUpdate();

  const content = h(
    'div',
    { class: 'settings' },
    settingsSection(
      'Профиль',
      h(
        'div',
        { class: 'settings__profile' },
        h(
          'div',
          { class: 'settings__avatar-column' },
          avatarPreview,
          h('div', { class: 'settings__avatar-actions' }, avatarPick, avatarRemove),
          avatarInput,
        ),
        h(
          'div',
          { class: 'settings__profile-fields' },
          h('label', { class: 'field__label', text: 'Имя' }),
          h('div', { class: 'field' }, profileName),
          h('label', { class: 'field__label', text: 'Юзернейм' }),
          h('div', { class: 'field field--prefix' }, h('span', { class: 'field__prefix', text: '@' }), profileUsername),
          h('label', { class: 'field__label', text: 'О себе' }),
          h('div', { class: 'field' }, profileAbout),
          h(
            'div',
            { class: 'settings__profile-meta' },
            h('span', {
              class: 'settings__npub',
              text: identity.username ? `@${identity.username}` : 'Без @username',
            }),
            profileSave,
          ),
        ),
      ),
      h(
        'p',
        { class: 'settings__note' },
        'Юзернейм — отображаемое имя, оно передаётся контактам. Глобальная уникальность без сервера невозможна: для добавления друга по-прежнему нужен инвайт или ключ.',
      ),
    ),
    settingsSection(
      'Оформление',
      settingRow('Тема', 'Как выглядит Plexus', themeSegment),
      settingRow('Акцент', 'Цвет акцентов и исходящих сообщений', accentPicker),
      settingRow('Размер текста', 'Размер текста в сообщениях', fontSegment),
      settingRow('Плотность', 'Расстояние между сообщениями', densitySegment),
      settingRow('Фон чата', 'Аврора, чистый фон или точки', wallpaperSegment),
    ),
    settingsSection(
      'Приватность',
      settingRow('Отчёты о прочтении', 'Собеседник видит, что вы прочитали', receiptsSwitch),
      settingRow('Индикатор набора', 'Показывать, что вы печатаете', typingSwitch),
      settingRow('Статус «в сети»', 'Передавать и показывать статус присутствия', presenceSwitch),
    ),
    settingsSection(
      'Звук и уведомления',
      settingRow('Звуки', 'Тихий сигнал при отправке и получении', soundSwitch),
      settingRow('Уведомления', 'Показывать, когда окно свёрнуто', notificationsSwitch),
      settingRow('Текст в уведомлении', 'Показывать текст сообщения', previewsSwitch),
    ),
    settingsSection(
      'Сеть',
      settingRow(
        'Синхронизация между устройствами',
        'Контакты, настройки и копии отправленных сообщений',
        deviceSyncSwitch,
      ),
      h(
        'p',
        { class: 'settings__note' },
        'Plexus не имеет своих серверов. Сообщения и синхронизация передаются через публичные relay-узлы в зашифрованном виде — они видят только шифротекст.',
      ),
      blossomBox,
      relaysBox,
      h('div', { class: 'relay-add' }, relayInput, h('button', { class: 'btn btn--secondary', type: 'button', onclick: addRelay }, 'Добавить')),
      relayError,
      turnBox,
      h(
        'div',
        { class: 'relay-reset' },
        h(
          'button',
          {
            class: 'link-btn',
            type: 'button',
            onclick: () => {
              app.messenger?.restartNetwork([...DEFAULT_RELAYS]);
              renderRelays();
            },
          },
          'Вернуть стандартные узлы',
        ),
      ),
    ),
    settingsSection(
      'Безопасность',
      h(
        'div',
        { class: `security-status${app.is2FAEnabled() ? ' is-on' : ''}` },
        h('span', { html: icon('shield', 18) }),
        h('span', {
          text: app.is2FAEnabled()
            ? '2FA включена · пароль + TOTP'
            : '2FA выключена',
        }),
      ),
      h(
        'p',
        { class: 'settings__note' },
        app.is2FAEnabled()
          ? 'При входе на этом устройстве потребуется пароль и код из приложения-аутентификатора. Данные и переписка сохраняются.'
          : 'Включите локальную 2FA: ключ будет зашифрован паролем, а вход подтверждён кодом TOTP. Это защита устройства, а не серверная 2FA.',
      ),
      h(
        'button',
        {
          class: 'btn btn--secondary btn--block',
          type: 'button',
          'data-testid': '2fa-settings',
          onclick: () => {
            if (app.is2FAEnabled()) openDisableTwoFactor(app, () => handle.close());
            else openTwoFactorSetup(app, () => handle.close());
          },
        },
        h('span', { class: 'btn__icon', html: icon('shield', 16) }),
        app.is2FAEnabled() ? 'Отключить 2FA' : 'Включить 2FA',
      ),
      h(
        'button',
        {
          class: 'btn btn--danger btn--block settings__logout',
          type: 'button',
          'data-testid': 'logout',
          onclick: async () => {
            const confirmed = await confirmDialog({
              title: 'Выйти из аккаунта?',
              message: app.is2FAEnabled()
                ? 'Данные останутся на устройстве. Для следующего входа понадобится пароль и код 2FA.'
                : 'Данные останутся на устройстве. Для следующего входа достаточно нажать «Войти».',
              confirmLabel: 'Выйти',
            });
            if (!confirmed) return;
            handle.close();
            await app.logout();
          },
        },
        h('span', { class: 'btn__icon', html: icon('logout', 16) }),
        'Выйти из аккаунта',
      ),
    ),
    settingsSection(
      'Ключ доступа',
      h(
        'p',
        { class: 'settings__note' },
        'Это ваш аккаунт. Сохраните ключ в надёжном месте: по нему можно восстановить профиль на другом устройстве. Любой, кто получит ключ, сможет читать ваши сообщения.',
      ),
      h('div', { class: 'secret-row' }, keyValue),
      h('div', { class: 'key-actions' }, keyToggle, keyCopy),
    ),
    settingsSection('Обновления', updateBox),
    settingsSection(
      'О приложении',
      h(
        'div',
        { class: 'about-line' },
        h('span', { class: 'about-line__name', text: 'Plexus' }),
        h('span', { class: 'about-line__version', text: `версия ${VERSION}` }),
      ),
      h(
        'p',
        { class: 'settings__note' },
        'Windows-приложение и один HTML-файл. Без аккаунтов и серверов Plexus. Сквозное шифрование NIP-44, подписи EdDSA (secp256k1).',
      ),
      h(
        'button',
        {
          class: 'link-btn',
          type: 'button',
          onclick: () => {
            handle.close();
            openAboutDialog();
          },
        },
        'Подробнее о Plexus',
      ),
    ),
    settingsSection('Опасная зона', resetButton),
  );

  const handle = openModal({
    title: 'Настройки',
    subtitle: 'Всё хранится только на этом устройстве',
    content,
    wide: true,
    className: 'modal--settings',
    onClose: () => window.removeEventListener('plexus-update-status', onUpdate),
  });
  return handle;
}

export function openTwoFactorSetup(app: App, onEnabled: () => void): ModalHandle {
  const identity = app.store.identity;
  if (!identity) throw new Error('No identity');
  const secret = generateTotpSecret();
  const recoveryCode = makeRecoveryCode();
  const password = h('input', {
    class: 'field__input',
    type: 'password',
    autocomplete: 'new-password',
    placeholder: 'Минимум 8 символов',
    'data-testid': '2fa-password',
  });
  const passwordConfirm = h('input', {
    class: 'field__input',
    type: 'password',
    autocomplete: 'new-password',
    placeholder: 'Повторите пароль',
    'data-testid': '2fa-password-confirm',
  });
  const codeInput = h('input', {
    class: 'field__input auth__code',
    type: 'text',
    inputmode: 'numeric',
    maxlength: 6,
    autocomplete: 'one-time-code',
    placeholder: '000000',
    'data-testid': '2fa-code',
  });
  const saved = h('input', { type: 'checkbox', 'data-testid': '2fa-saved' });
  const error = h('p', { class: 'form-error', role: 'alert' });
  const submit = h(
    'button',
    {
      class: 'btn btn--primary btn--block',
      type: 'button',
      'data-testid': '2fa-enable',
    },
    'Включить 2FA',
  );

  const secretText = h('code', { class: 'twofa-secret', 'data-testid': '2fa-secret', text: secret });
  const recoveryText = h('code', {
    class: 'twofa-recovery',
    'data-testid': '2fa-recovery-code',
    text: recoveryCode,
  });

  const form = h(
    'form',
    { class: 'twofa-form' },
    h(
      'div',
      { class: 'twofa-note' },
      h('span', { class: 'twofa-note__icon', html: icon('shield', 18) }),
      h(
        'p',
        null,
        'Ключ доступа будет зашифрован паролем. При каждом входе понадобится код из приложения-аутентификатора. Это локальная 2FA: она не защищает от того, у кого уже есть файлы устройства и пароль.',
      ),
    ),
    h(
      'div',
      { class: 'twofa-grid' },
      h(
        'label',
        { class: 'twofa-field' },
        h('span', { class: 'field__label', text: 'Пароль' }),
        h('div', { class: 'field' }, password),
      ),
      h(
        'label',
        { class: 'twofa-field' },
        h('span', { class: 'field__label', text: 'Повторите пароль' }),
        h('div', { class: 'field' }, passwordConfirm),
      ),
    ),
    h(
      'div',
      { class: 'twofa-qr' },
      h('div', { class: 'invite__qr-inner' }, h('div', { html: qrSvg(otpauthUri(secret, identity.name)) })),
      h(
        'div',
        { class: 'twofa-qr__side' },
        h('span', { class: 'field__label', text: 'Секрет для ручного ввода' }),
        h('div', { class: 'secret-row' }, secretText),
        h(
          'div',
          { class: 'key-actions' },
          copyButton(() => secret, 'Скопировать секрет', 'Секрет скопирован'),
        ),
        h(
          'p',
          { class: 'twofa-hint' },
          'Откройте Google Authenticator, 1Password, Bitwarden или другое TOTP-приложение и отсканируйте QR-код.',
        ),
      ),
    ),
    h(
      'label',
      { class: 'twofa-field twofa-field--code' },
      h('span', { class: 'field__label', text: 'Код из приложения' }),
      h('div', { class: 'field' }, codeInput),
    ),
    h(
      'div',
      { class: 'twofa-recovery-block' },
      h('span', { class: 'field__label', text: 'Код восстановления — сохраните его' }),
      h('div', { class: 'secret-row' }, recoveryText),
      h(
        'div',
        { class: 'key-actions' },
        copyButton(() => recoveryCode, 'Скопировать код восстановления', 'Код восстановления скопирован'),
      ),
      h(
        'label',
        { class: 'check-row' },
        saved,
        h('span', { text: 'Я сохранил код восстановления в надёжном месте' }),
      ),
    ),
  );

  submit.disabled = true;
  saved.addEventListener('change', () => {
    submit.disabled = !saved.checked;
  });

  const footer = h('div', { class: 'twofa-footer' }, error, submit);

  const handle = openModal({
    title: 'Включить 2FA',
    subtitle: 'Пароль + одноразовый код (TOTP)',
    content: form,
    footer,
    wide: true,
    className: 'modal--2fa',
  });

  const enable = async (): Promise<void> => {
    error.textContent = '';
    if (password.value.length < 8) {
      error.textContent = 'Пароль должен содержать минимум 8 символов.';
      password.focus();
      return;
    }
    if (password.value !== passwordConfirm.value) {
      error.textContent = 'Пароли не совпадают.';
      passwordConfirm.focus();
      return;
    }
    const code = codeInput.value.replace(/\D/g, '');
    if (code.length !== 6) {
      error.textContent = 'Введите шестизначный код из аутентификатора.';
      codeInput.focus();
      return;
    }
    if (!saved.checked) {
      error.textContent = 'Сохраните код восстановления и подтвердите это.';
      return;
    }
    if (!(await verifyTotp(secret, code))) {
      error.textContent = 'Код не подошёл. Проверьте время на устройстве и попробуйте снова.';
      codeInput.select();
      return;
    }
    submit.disabled = true;
    try {
      await app.enable2FA(password.value, secret, recoveryCode);
      handle.close();
      onEnabled();
      toast('2FA включена. При следующем входе понадобится код из аутентификатора.', {
        tone: 'success',
        iconName: 'shield',
        duration: 4200,
      });
    } catch (caught) {
      submit.disabled = false;
      error.textContent =
        caught instanceof Error ? caught.message : 'Не удалось включить 2FA.';
    }
  };

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void enable();
  });
  submit.addEventListener('click', () => void enable());

  return handle;
}

export function openDisableTwoFactor(app: App, onDisabled: () => void): ModalHandle {
  const password = h('input', {
    class: 'field__input',
    type: 'password',
    autocomplete: 'current-password',
    placeholder: 'Пароль от аккаунта',
    'data-testid': '2fa-disable-password',
  });
  const error = h('p', { class: 'form-error', role: 'alert' });
  const submit = h(
    'button',
    { class: 'btn btn--danger btn--block', type: 'submit', 'data-testid': '2fa-disable' },
    'Отключить 2FA',
  );
  const form = h(
    'form',
    { class: 'twofa-form' },
    h(
      'p',
      { class: 'dialog-text' },
      'После отключения ключ снова будет храниться на устройстве в открытом виде. Вход по паролю и коду больше не потребуется.',
    ),
    h(
      'label',
      { class: 'twofa-field' },
      h('span', { class: 'field__label', text: 'Подтвердите паролем' }),
      h('div', { class: 'field' }, password),
    ),
    error,
    submit,
  );
  const handle = openModal({
    title: 'Отключить 2FA',
    subtitle: 'Понадобится текущий пароль',
    content: form,
    className: 'modal--2fa',
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    error.textContent = '';
    if (!password.value) {
      error.textContent = 'Введите пароль.';
      password.focus();
      return;
    }
    submit.disabled = true;
    try {
      await app.disable2FA(password.value);
      handle.close();
      onDisabled();
      toast('2FA отключена', { tone: 'success', iconName: 'shield' });
    } catch {
      submit.disabled = false;
      error.textContent = 'Неверный пароль.';
      password.select();
    }
  });
  return handle;
}

export function openProfileDialog(app: App, contact: Contact): ModalHandle {
  const online = app.messenger?.isOnline(contact.pk) ?? false;
  const status = online ? 'в сети' : formatLastSeen(contact.lastSeen);
  const content = h(
    'div',
    { class: 'profile' },
    h(
      'div',
      { class: 'profile__hero' },
      avatarEl(contact.name, contact.color, 'xl', online, contact.avatar),
      h('h2', { class: 'profile__name', text: contact.name }),
      contact.username
        ? h('p', { class: 'profile__username', text: `@${contact.username}` })
        : null,
      h('p', { class: `profile__status${online ? ' is-online' : ''}`, text: status }),
      contact.about ? h('p', { class: 'profile__about', text: contact.about }) : null,
    ),
    h(
      'div',
      { class: 'profile__rows' },
      h(
        'div',
        { class: 'profile__row' },
        h('span', { class: 'profile__row-label', text: 'Юзернейм' }),
        h('span', {
          class: 'profile__row-value',
          text: contact.username ? `@${contact.username}` : 'не указан',
        }),
      ),
      h(
        'div',
        { class: 'profile__row' },
        h('span', { class: 'profile__row-label', text: 'В контактах с' }),
        h('span', { class: 'profile__row-value', text: formatFullDate(contact.addedAt) }),
      ),
    ),
    h(
      'div',
      { class: 'profile__actions' },
      h(
        'button',
        {
          class: 'btn btn--primary',
          type: 'button',
          onclick: () => {
            handle.close();
            app.openChat(contact.pk);
          },
        },
        'Написать',
      ),
    ),
    h(
      'button',
      {
        class: 'btn btn--danger btn--block profile__delete',
        type: 'button',
        onclick: async () => {
          const confirmed = await confirmDialog({
            title: 'Удалить чат?',
            message: `Переписка с «${contact.name}» будет удалена на этом устройстве. У собеседника сообщения останутся.`,
            confirmLabel: 'Удалить',
          });
          if (confirmed) {
            app.messenger?.removeContact(contact.pk);
            handle.close();
            app.afterContactRemoved(contact.pk);
            toast('Чат удалён');
          }
        },
      },
      'Удалить чат',
    ),
  );
  const handle = openModal({ title: 'Профиль', content, className: 'modal--profile' });
  return handle;
}

export function openAboutDialog(): ModalHandle {
  const content = h(
    'div',
    { class: 'about' },
    h(
      'div',
      { class: 'about__hero' },
      brandMark(64),
      h('h2', { class: 'about__title', text: 'Plexus' }),
      h('p', { class: 'about__tagline', text: 'Связь без серверов' }),
      h('span', { class: 'about__version', text: `версия ${VERSION}` }),
    ),
    h(
      'ul',
      { class: 'about__list' },
      h('li', { html: icon('shield', 18) + '<span><b>Сквозное шифрование.</b> Сообщения шифруются на устройстве по схеме NIP-44 и подписываются ключом EdDSA. Relay видит только шифротекст.</span>' }),
      h('li', { html: icon('users', 18) + '<span><b>Без аккаунтов.</b> Нет серверов Plexus, регистрации, номера телефона и облака. Профиль — это @username и ключ, который хранится у вас.</span>' }),
      h('li', { html: icon('link', 18) + '<span><b>Публичные relay-узлы.</b> Это транспорты, как курьеры: они хранят зашифрованные конверты, пока адресат не заберёт их. Узлы можно заменить в настройках.</span>' }),
      h('li', { html: icon('download', 18) + '<span><b>Без установки.</b> Plexus.exe запускается двойным кликом; есть и веб-версия одним HTML-файлом.</span>' }),
    ),
    h(
      'p',
      { class: 'about__hint' },
      `Чтобы добавить друга, оба открывают Plexus и находят друг друга по @username. Сообщения доставляются, даже если получатель был офлайн: узел сохранит зашифрованный конверт.`,
    ),
    h(
      'div',
      { class: 'about__actions' },
      h('button', { class: 'btn btn--primary btn--block', type: 'button', onclick: () => handle.close() }, 'Понятно'),
    ),
  );
  const handle = openModal({ title: 'О Plexus', content, className: 'modal--about' });
  return handle;
}

export function pluralNodes(count: number): string {
  return `${count} ${plural(count, ['узел', 'узла', 'узлов'])}`;
}

