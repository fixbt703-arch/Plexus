import type {
  AppUpdate,
  AttachmentKind,
  AttachmentMeta,
  ConnectionSnapshot,
  Contact,
  DesktopBridge,
  IncomingNotice,
  Message,
  MessageStatus,
  ThemeMode,
  UpdateStatus,
} from '../types';
import { Messenger } from '../core/messenger';
import type { CallSnapshot } from '../core/calls';
import type { GroupCallSnapshot } from '../core/groupCall';
import type { TransferSnapshot } from '../core/transfer';
import { ACCENT_PALETTES, Store } from '../core/store';
import { decodeNsec, publicKeyFromSecret, wipeConversationKeys } from '../core/crypto';
import { clearMediaStore } from '../core/media';
import { downloadRemoteFile } from '../core/blossom';
import {
  DIRECT_TRANSFER_BYTES,
  MAX_ATTACHMENT_BYTES,
  RELAY_ATTACHMENT_BYTES,
} from '../core/protocol';
import {
  disableProtection,
  enableProtection,
  isLocked,
  loadAccount,
  markAccountLogin,
  registerAccount,
  resetProtection,
  setLocked,
  unlockWithPassword,
  updateAccountProfile,
  type LocalAccount,
} from '../core/auth';
import { createAuthScreen } from './auth';
import {
  clampText,
  copyText,
  debounce,
  escapeSelector,
  formatChatStamp,
  formatDayLabel,
  formatLastSeen,
  formatTime,
  h,
  isSameDay,
  loadJSON,
  plural,
  removeStored,
  saveJSON,
  shortKey,
  throttle,
} from '../core/utils';
import { createOnboarding } from './onboarding';
import {
  openAboutDialog,
  openAddContactDialog,
  openProfileDialog,
  openSettingsDialog,
  pluralNodes,
} from './dialogs';
import { avatarEl, brandMark } from './brand';
import { icon } from './icons';
import { renderMarkdown, renderMarkdownPreview } from './markdown';
import { closeAllModals, confirmDialog, hasOpenModal, openModal } from './modal';
import { formatBytes, getBlob, getObjectUrl } from '../core/media';
import { buildEmojiPicker } from './emoji';
import { playSound, unlockSound } from './sound';
import { progressToast, toast, toastError } from './toast';

interface ShellEls {
  shell: HTMLElement;
  sidebar: HTMLElement;
  chatList: HTMLElement;
  search: HTMLInputElement;
  searchClear: HTMLButtonElement;
  chatPane: HTMLElement;
  netBar: HTMLElement;
  netBarText: HTMLElement;
  netBarSpinner: HTMLElement;
  netDot: HTMLElement;
  netStatusText: HTMLElement;
  profileSlot: HTMLElement;
}

interface MenuItem {
  label?: string;
  iconName?: string;
  danger?: boolean;
  separator?: boolean;
  onClick?: () => void;
}

type RenderOptions = {
  initial?: boolean;
  animate?: boolean;
  keepScroll?: boolean;
  stick?: boolean;
  rebuild?: boolean;
};

interface PendingAttachment {
  file: File;
  kind: AttachmentKind;
  thumb?: string;
  width?: number;
  height?: number;
  duration?: number;
  previewUrl: string;
}

function hexToRgba(hex: string, alpha: number): string {
  const value = hex.replace('#', '');
  const normalized =
    value.length === 3
      ? value
          .split('')
          .map((char) => char + char)
          .join('')
      : value.padEnd(6, '0');
  const number = Number.parseInt(normalized.slice(0, 6), 16);
  const red = (number >> 16) & 255;
  const green = (number >> 8) & 255;
  const blue = number & 255;
  return `rgba(${red}, ${green}, ${blue}, ${alpha})`;
}

function statusNode(status: MessageStatus): HTMLElement | null {

  if (status === 'sending') {
    return h('span', { class: 'msg__status is-sending', title: 'Отправляется', html: icon('clock', 14) });
  }
  if (status === 'failed') {
    return h('span', { class: 'msg__status is-failed', title: 'Не отправлено — нажмите, чтобы повторить', html: icon('alert', 14) });
  }
  if (status === 'sent') {
    return h('span', { class: 'msg__status', title: 'Отправлено', html: icon('check', 15) });
  }
  if (status === 'delivered') {
    return h('span', { class: 'msg__status', title: 'Доставлено', html: icon('checks', 16) });
  }
  return h('span', { class: 'msg__status is-read', title: 'Прочитано', html: icon('checks', 16) });
}

export class App {
  readonly store = new Store();
  messenger: Messenger | null = null;
  activeChat: string | null = null;

  private els!: ShellEls;
  private searchQuery = '';
  private replyTo: string | null = null;
  private renderedChat: string | null = null;
  private renderedIds = new Set<string>();
  private messageNodes = new Map<string, HTMLElement>();
  private visibleLimit = 200;
  private scrollBadge = 0;

  private messagesEl: HTMLElement | null = null;
  private chatEl: HTMLElement | null = null;
  private textarea: HTMLTextAreaElement | null = null;
  private sendBtn: HTMLButtonElement | null = null;
  private replyBar: HTMLElement | null = null;
  private composerArea: HTMLElement | null = null;
  private scrollBtn: HTMLButtonElement | null = null;
  private headerName: HTMLElement | null = null;
  private headerStatus: HTMLElement | null = null;
  private headerAvatar: HTMLElement | null = null;

  private emojiEl: HTMLElement | null = null;
  private popover: HTMLElement | null = null;
  private attachInput: HTMLInputElement | null = null;
  private attachmentPreviewEl: HTMLElement | null = null;
  private call: CallSnapshot | null = null;
  private callEl: HTMLElement | null = null;
  private callTimer: ReturnType<typeof setInterval> | null = null;
  private lastRungCallId = '';
  private groupCall: GroupCallSnapshot | null = null;
  private groupCallEl: HTMLElement | null = null;
  private groupCallTimer: ReturnType<typeof setInterval> | null = null;
  private lastRungGroupCallId = '';
  private pendingAttachment: PendingAttachment | null = null;
  private recorder: MediaRecorder | null = null;
  private recordingStream: MediaStream | null = null;
  private recordingTimer: ReturnType<typeof setInterval> | null = null;
  private recordingStartedAt = 0;
  private recordingChatId: string | null = null;
  private recordingStarting = false;
  private attachmentPrepareToken = 0;
  private mediaPlayback = new Map<string, { time: number; playing: boolean }>();
  private transferToasts = new Map<string, ReturnType<typeof progressToast>>();
  private stickToBottom = false;
  private recordingCancelled = false;
  private updateStatus: UpdateStatus | null = null;
  private updateNotifiedVersion = '';
  private connection: ConnectionSnapshot = { total: 0, connected: 0, connecting: 0, relays: [] };
  private mediaDark = window.matchMedia('(prefers-color-scheme: dark)');
  private coarsePointer = window.matchMedia('(pointer: coarse)').matches;
  private persistDraft = debounce(() => this.saveDraftNow(), 350);
  private scrollHandler = throttle(() => this.updateScrollButton(), 120);
  private started = false;
  private desktop: DesktopBridge | null = null;
  private account: LocalAccount | null = null;
  private globalListenersInstalled = false;

  boot(): void {
    this.store.load();
    this.desktop = window.plexusDesktop ?? null;
    if (this.desktop) {
      document.documentElement.classList.add('is-desktop');
      this.mountWindowControls();
    }
    this.applyTheme();
    this.mediaDark.addEventListener('change', () => {
      if (this.store.settings.theme === 'system') this.applyTheme();
    });
    document.addEventListener('pointerdown', () => unlockSound(), { once: true, passive: true });

    this.account = loadAccount();
    if (!this.account && this.store.identity?.sk) {
      this.account = registerAccount(this.store.identity);
    }
    if (!this.account) {
      this.renderOnboarding();
      return;
    }
    this.store.persistSecret = !this.account.protected;
    const needsAuth =
      this.account.protected || isLocked() || !this.store.identity?.sk;
    if (needsAuth) {
      this.renderAuth();
    } else {
      this.startMain();
    }
  }

  private renderAuth(): void {
    const account = this.account ?? loadAccount();
    if (!account) {
      this.renderOnboarding();
      return;
    }
    this.account = account;
    this.started = false;
    this.teardownCall();
    this.teardownGroupCall();
    this.messenger?.shutdown();
    this.messenger = null;
    const root = document.getElementById('app');
    if (!root) return;
    root.replaceChildren(
      createAuthScreen(account, {
        onQuickLogin: () => {
          if (!this.store.identity?.sk) {
            return 'Введите ключ доступа: профиль сохранён, но ключ заблокирован.';
          }
          this.finishLogin();
          return null;
        },
        onUnlock: async (password, code, recoveryCode) => {
          try {
            const result = await unlockWithPassword(account, password, code, recoveryCode);
            const identity = this.store.identity ?? {
              sk: '',
              pk: account.pk,
              name: account.name,
              color: account.color,
              createdAt: account.createdAt,
            };
            identity.sk = result.sk;
            this.store.identity = identity;
            this.store.persistSecret = result.mode === 'recovery';
            if (result.mode === 'recovery') {
              if (!resetProtection(account)) {
                throw new Error('Не удалось сохранить сброс 2FA');
              }
              this.account = loadAccount();
            }
            if (!this.store.saveIdentity()) {
              throw new Error('Не удалось сохранить профиль');
            }
            if (result.mode === 'recovery') {
              toast('2FA сброшена по коду восстановления. Настройте её заново.', {
                tone: 'success',
                iconName: 'shield',
                duration: 4200,
              });
            }
            this.finishLogin();
            return null;
          } catch (error) {
            return this.mapAuthError(error);
          }
        },
        onKeyLogin: async (nsec) => {
          const sk = decodeNsec(nsec);
          if (!sk) return 'Ключ не подошёл. Нужен ключ вида nsec1…';
          try {
            const pk = publicKeyFromSecret(sk);
            if (pk !== account.pk) return 'Это ключ другого аккаунта. Выйдите и создайте новый профиль.';
            const identity = this.store.identity ?? {
              sk: '',
              pk: account.pk,
              name: account.name,
              color: account.color,
              createdAt: account.createdAt,
            };
            if (!resetProtection(account)) {
              return 'Не удалось сохранить отключение 2FA.';
            }
            identity.sk = sk;
            this.store.identity = identity;
            this.store.persistSecret = true;
            if (!this.store.saveIdentity()) {
              return 'Не удалось сохранить ключ доступа.';
            }
            this.account = loadAccount();
            this.finishLogin();
            return null;
          } catch {
            return 'Не удалось войти по этому ключу.';
          }
        },
      }),
    );
    this.hideSplash();
  }

  private mapAuthError(error: unknown): string {
    const message = error instanceof Error ? error.message : '';
    if (message.includes('wrong password') || message.includes('corrupted')) {
      return 'Неверный пароль или повреждённые данные.';
    }
    if (message.includes('Неверный код')) return message;
    if (message.includes('2FA')) return message;
    return 'Не удалось войти. Проверьте пароль и код.';
  }

  private finishLogin(): void {
    setLocked(false);
    markAccountLogin();
    this.account = loadAccount() ?? this.account;
    this.store.persistSecret = !(this.account?.protected ?? false);
    this.startMain();
  }

  private renderOnboarding(): void {
    const root = document.getElementById('app');
    if (!root) return;
    const onboarding = createOnboarding({
      onCreate: async (name, color, username) => {
        try {
          if (username) {
            const probe = new Messenger(this.store);
            try {
              const existing = await probe.lookupUsername(username);
              if (existing) return `@${username} уже занят. Выберите другой.`;
            } finally {
              probe.shutdown();
            }
          }
          const identity = this.store.createIdentity(name, color);
          if (username) this.store.updateIdentity({ username });
          this.account = registerAccount(this.store.identity ?? identity);
          this.store.persistSecret = true;
          setLocked(false);
          this.startMain();
          return null;
        } catch {
          return 'Не удалось создать профиль. Попробуйте ещё раз.';
        }
      },
      onImport: (nsec, name, color) => {
        const key = decodeNsec(nsec);
        if (!key) return 'Ключ не подошёл. Нужен ключ вида nsec1…';
        const identity = this.store.importIdentity(key, name, color);
        if (!identity) return 'Не удалось восстановить профиль по этому ключу.';
        this.account = registerAccount(identity);
        this.store.persistSecret = true;
        setLocked(false);
        this.startMain();
        return null;
      },
    });
    root.replaceChildren(onboarding);
    this.hideSplash();
  }

  private hideSplash(): void {
    const splash = document.getElementById('splash');
    if (!splash) return;
    splash.classList.add('hidden');
    window.setTimeout(() => splash.remove(), 400);
  }

  private startMain(): void {
    if (this.started) return;
    if (!this.store.identity?.sk) {
      this.renderAuth();
      return;
    }
    this.account = loadAccount() ?? registerAccount(this.store.identity);
    this.store.persistSecret = !this.account.protected;
    markAccountLogin();
    this.started = true;
    this.mountShell();
    this.renderProfileChip();
    this.renderChatList();
    this.renderEmptyPane();

    this.messenger = new Messenger(this.store, {
      onUpdate: (update) => this.handleUpdate(update),
      onIncoming: (notice) => this.handleIncoming(notice),
      onCall: (snapshot) => this.handleCallUpdate(snapshot),
      onGroupCall: (snapshot) => this.handleGroupCallUpdate(snapshot),
      onTransfer: (snapshot) => this.handleTransferUpdate(snapshot),
    });
    this.messenger.start();
    this.updateNetwork();
    this.updateTitle();

    const lastChat = loadJSON<string>('lastChat', '');
    if (lastChat && this.store.getContact(lastChat)) {
      this.openChat(lastChat);
    }

    if (!this.globalListenersInstalled) {
      this.globalListenersInstalled = true;
      window.addEventListener('focus', this.handleFocus);
      document.addEventListener('visibilitychange', this.handleVisibility);
      document.addEventListener('keydown', this.handleGlobalKey);
      window.addEventListener('beforeunload', () => this.store.saveDrafts());
      window.addEventListener('plexus-media-ready', this.handleMediaReady);
      if (this.desktop) {
        void this.desktop.updates.status().then((status) => this.applyUpdateStatus(status));
        this.desktop.updates.onStatus((status) => this.applyUpdateStatus(status));
      }
    }

    this.hideSplash();
  }

  private mountShell(): void {
    const root = document.getElementById('app');
    if (!root) return;

    const menuButton = h(
      'button',
      { class: 'icon-btn', type: 'button', 'aria-label': 'Меню', 'data-testid': 'menu', title: 'Меню' },
      h('span', { html: icon('menu', 22) }),
    );
    menuButton.addEventListener('click', () => this.openBurgerMenu(menuButton));

    const searchInput = h('input', {
      class: 'search__input',
      type: 'text',
      placeholder: 'Поиск',
      autocomplete: 'off',
      'aria-label': 'Поиск по чатам',
      'data-testid': 'search',
    });
    const searchClear = h(
      'button',
      { class: 'search__clear', type: 'button', 'aria-label': 'Очистить поиск', hidden: true },
      h('span', { html: icon('close', 14) }),
    );
    searchInput.addEventListener('input', () => {
      this.searchQuery = searchInput.value;
      searchClear.hidden = !searchInput.value;
      this.renderChatList();
    });
    searchInput.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        searchInput.value = '';
        this.searchQuery = '';
        searchClear.hidden = true;
        this.renderChatList();
        searchInput.blur();
      }
    });
    searchClear.addEventListener('click', () => {
      searchInput.value = '';
      this.searchQuery = '';
      searchClear.hidden = true;
      this.renderChatList();
      searchInput.focus();
    });

    const composeButton = h(
      'button',
      {
        class: 'icon-btn',
        type: 'button',
        'aria-label': 'Добавить по @username',
        title: 'Добавить по @username',
        'data-testid': 'add-contact',
      },
      h('span', { html: icon('compose', 21) }),
    );
    composeButton.addEventListener('click', () => openAddContactDialog(this));

    const netBarSpinner = h('span', { class: 'netbar__spinner', html: '<i></i><i></i><i></i>' });
    const netBarText = h('span', { class: 'netbar__text', text: 'Подключение к сети…' });
    const netBar = h(
      'div',
      { class: 'netbar', hidden: true, 'data-testid': 'netbar' },
      netBarSpinner,
      netBarText,
      h(
        'button',
        { class: 'netbar__retry', type: 'button', onclick: () => this.messenger?.restartNetwork(this.store.settings.relays) },
        'Повторить',
      ),
    );

    const chatList = h('div', { class: 'chat-list', 'data-testid': 'chat-list' });
    const profileSlot = h('div', { class: 'sidebar__profile-slot' });
    const netDot = h('span', { class: 'net-dot is-offline' });
    const netStatusText = h('span', { class: 'net-status__text', text: 'Подключение…', 'data-testid': 'network-status' });
    const netStatus = h(
      'button',
      {
        class: 'net-status',
        type: 'button',
        title: 'Состояние сети Plexus',
        onclick: () => {
          const relays = this.connection.relays
            .map((relay) => `${relay.state === 'open' ? '●' : '○'} ${relay.url}`)
            .join('\n');
          toast(relays || 'Узлы не настроены', { duration: 4000, iconName: 'link' });
        },
      },
      netDot,
      netStatusText,
      h('span', { class: 'net-status__lock', html: icon('lock', 12) + '<span>E2EE</span>' }),
    );

    const brandRow = h(
      'div',
      { class: 'sidebar__brand' },
      h(
        'div',
        { class: 'sidebar__brand-id' },
        brandMark(30),
        h('span', { class: 'sidebar__brand-name', text: 'Plexus' }),
        h('span', { class: 'sidebar__brand-badge', text: '1.0' }),
      ),
      h('div', { class: 'sidebar__brand-actions' }, menuButton),
    );

    const sidebar = h(
      'aside',
      { class: 'sidebar', 'data-testid': 'sidebar' },
      brandRow,
      h(
        'header',
        { class: 'sidebar__head' },
        h(
          'label',
          { class: 'search' },
          h('span', { class: 'search__icon', html: icon('search', 18) }),
          searchInput,
          searchClear,
        ),
        composeButton,
      ),
      netBar,
      chatList,
      h('footer', { class: 'sidebar__foot' }, profileSlot, netStatus),
    );

    const chatPane = h('main', { class: 'chat-pane', 'data-testid': 'chat-pane' });
    const shell = h('div', { class: 'shell' }, sidebar, chatPane);
    root.replaceChildren(shell);
    document.body.classList.add('is-ready');

    this.els = {
      shell,
      sidebar,
      chatList,
      search: searchInput,
      searchClear,
      chatPane,
      netBar,
      netBarText,
      netBarSpinner,
      netDot,
      netStatusText,
      profileSlot,
    };
  }

  // ---------------------------------------------------------------- sidebar

  profileChanged(): void {
    this.refreshProfile();
    this.renderChatList();
    if (this.activeChat) this.updateChatHeader();
    this.messenger?.updateProfile();
  }

  refreshProfile(): void {
    if (this.store.identity) {
      updateAccountProfile(this.store.identity);
      this.account = loadAccount() ?? this.account;
    }
    this.renderProfileChip();
    if (this.activeChat) this.updateChatHeader();
    this.messenger?.scheduleSync();
  }

  private renderProfileChip(): void {
    if (!this.els || !this.store.identity) return;
    const identity = this.store.identity;
    const chip = h(
      'button',
      {
        class: 'profile-chip',
        type: 'button',
        title: 'Профиль и настройки',
        'data-testid': 'profile-chip',
        onclick: () => openSettingsDialog(this),
      },
      avatarEl(identity.name, identity.color, 'sm', false, identity.avatar),
      h(
        'span',
        { class: 'profile-chip__text' },
        h('span', { class: 'profile-chip__name', text: identity.name }),
        h('span', {
          class: 'profile-chip__key',
          text: identity.username ? `@${identity.username}` : 'Задать @username',
        }),
      ),
      h('span', { class: 'profile-chip__gear', html: icon('settings', 17) }),
    );
    this.els.profileSlot.replaceChildren(chip);
  }

  renderChatList(): void {
    if (!this.els) return;
    const contacts = this.filteredContacts();
    if (!contacts.length) {
      const empty = h(
        'div',
        { class: 'sidebar-empty' },
        h('div', { class: 'sidebar-empty__art', html: icon('message', 26) }),
        h('p', { class: 'sidebar-empty__title', text: this.searchQuery ? 'Ничего не найдено' : 'Пока никого нет' }),
        h(
          'p',
          { class: 'sidebar-empty__text', text: this.searchQuery ? 'Попробуйте другое имя' : 'Найдите друга по @username — и начните разговор напрямую.' },
        ),
        this.searchQuery
          ? null
          : h(
              'button',
              {
                class: 'btn btn--secondary btn--sm',
                type: 'button',
                onclick: () => openAddContactDialog(this),
              },
              'Найти по @username',
            ),
      );
      this.els.chatList.replaceChildren(empty);
      return;
    }

    const fragment = document.createDocumentFragment();
    for (const contact of contacts) {
      fragment.append(this.chatRow(contact));
    }
    this.els.chatList.replaceChildren(fragment);
  }

  private refreshChatListForMessage(chatId: string): void {
    if (this.searchQuery || this.els.chatList.querySelector('.sidebar-empty')) {
      this.renderChatList();
      return;
    }
    const contact = this.store.getContact(chatId);
    const existing = this.els.chatList.querySelector<HTMLElement>(
      `[data-testid="chat-row"][data-pk="${escapeSelector(chatId)}"]`,
    );
    if (!contact || !existing) {
      this.renderChatList();
      return;
    }
    const fresh = this.chatRow(contact);
    existing.replaceWith(fresh);
    const index = this.store.chatList().findIndex((item) => item.pk === chatId);
    if (index >= 0) {
      const child = this.els.chatList.children[index];
      if (child !== fresh) this.els.chatList.insertBefore(fresh, child ?? null);
    }
  }

  private filteredContacts(): Contact[] {
    const query = this.searchQuery.trim().toLowerCase();
    if (!query) return this.store.chatList();
    return this.store.chatList().filter((contact) => {
      if (contact.name.toLowerCase().includes(query)) return true;
      if (shortKey(contact.pk).toLowerCase().includes(query)) return true;
      return this.store.getMessages(contact.pk).some((message) => message.text.toLowerCase().includes(query));
    });
  }

  private chatRow(contact: Contact): HTMLElement {
    const last = this.store.getLastMessage(contact.pk);
    const unread = this.store.getUnread(contact.pk);
    const typing = !contact.group && (this.messenger?.isTyping(contact.pk) ?? false);
    const online = !contact.group && (this.messenger?.isOnline(contact.pk) ?? false);

    const preview = h('span', { class: 'chat-row__preview' });
    if (typing) {
      preview.append(h('span', { class: 'chat-row__typing', text: 'печатает…' }));
    } else if (!last) {
      preview.append(h('span', { class: 'chat-row__muted', text: 'Нет сообщений' }));
    } else {
      if (last.dir === 'out') {
        preview.append(h('span', { class: 'chat-row__prefix', text: 'Вы: ' }));
        if (last.status === 'sending') {
          preview.append(h('span', { class: 'chat-row__tick', html: icon('clock', 13) }));
        } else if (last.status === 'failed') {
          preview.append(h('span', { class: 'chat-row__tick is-failed', html: icon('alert', 13) }));
        } else if (last.status === 'read' || last.status === 'delivered') {
          preview.append(h('span', { class: 'chat-row__tick is-read', html: icon('checks', 14) }));
        }
      }
      if (contact.group && last.dir === 'in' && last.authorName) {
        preview.append(h('span', { class: 'chat-row__prefix', text: `${last.authorName}: ` }));
      }
      const previewText = h('span', { class: 'chat-row__preview-text' });
      previewText.append(renderMarkdownPreview(last.text));
      preview.append(previewText);
    }

    const time = h('time', { class: 'chat-row__time', text: last ? formatChatStamp(last.ts) : '' });
    const badge =
      unread > 0
        ? h('span', { class: 'chat-row__badge', 'data-testid': 'unread', text: unread > 99 ? '99+' : String(unread) })
        : null;

    return h(
      'button',
      {
        class: `chat-row${this.activeChat === contact.pk ? ' is-active' : ''}`,
        type: 'button',
        'data-testid': 'chat-row',
        dataset: { pk: contact.pk },
        onclick: () => this.openChat(contact.pk),
      },
      h('span', { class: 'chat-row__avatar' }, avatarEl(contact.name, contact.color, 'md', online, contact.avatar)),
      h(
        'span',
        { class: 'chat-row__body' },
        h(
          'span',
          { class: 'chat-row__top' },
          h('span', { class: 'chat-row__name', text: contact.name }),
          time,
        ),
        h('span', { class: 'chat-row__bottom' }, preview, badge),
      ),
    );
  }

  // ------------------------------------------------------------------- chat

  openChat(pk: string): void {
    const contact = this.store.getContact(pk);
    if (!contact) return;
    const same = this.activeChat === pk && this.renderedChat === pk;
    if (same) {
      this.els.shell.classList.add('is-chat-open');
      this.closeEmoji();
      this.closePopover();
      this.messenger?.markChatRead(pk);
      requestAnimationFrame(() => {
        this.scrollToBottom(false);
        if (!this.coarsePointer) this.focusComposer();
      });
      return;
    }
    if (this.activeChat && this.textarea) {
      this.store.setDraft(this.activeChat, this.textarea.value);
      this.store.saveDrafts();
    }
    this.stopVoiceRecording(true);
    this.clearPendingAttachment();
    this.activeChat = pk;
    this.replyTo = null;
    this.visibleLimit = 200;
    this.messenger?.setActiveChat(pk);
    saveJSON('lastChat', pk);
    if (!same) {
      this.renderChatView(contact);
    } else {
      this.updateChatHeader();
    }
    this.renderChatList();
    this.els.shell.classList.add('is-chat-open');
    this.closeEmoji();
    this.closePopover();
    requestAnimationFrame(() => {
      this.scrollToBottom(false);
      if (!this.coarsePointer) this.focusComposer();
    });
  }

  private closeChat(): void {
    this.abortVoiceRecording();
    this.activeChat = null;
    this.messenger?.setActiveChat(null);
    this.renderedChat = null;
    this.renderedIds.clear();
    this.els.shell.classList.remove('is-chat-open');
    removeStored('lastChat');
    this.renderChatList();
    this.renderEmptyPane();
  }

  private renderChatView(contact: Contact): void {
    const online = !contact.group && (this.messenger?.isOnline(contact.pk) ?? false);

    const headerName = h('h2', { class: 'chat-header__name', 'data-testid': 'chat-name', text: contact.name });
    const initialStatus = this.statusText(contact);
    const headerStatus = h('p', {
      class: 'chat-header__status',
      'data-testid': 'chat-status',
      text: initialStatus.text,
    });
    if (initialStatus.className) headerStatus.classList.add(initialStatus.className);
    const headerAvatar = h('span', { class: 'chat-header__avatar' }, avatarEl(contact.name, contact.color, 'md', online, contact.avatar));
    const headerPeer = h(
      'button',
      {
        class: 'chat-header__peer',
        type: 'button',
        'data-testid': 'chat-profile',
        onclick: () =>
          contact.group ? this.openGroupDialog(contact) : openProfileDialog(this, contact),
      },
      headerAvatar,
      h('span', { class: 'chat-header__meta' }, headerName, headerStatus),
    );
    const menuButton = h(
      'button',
      { class: 'icon-btn', type: 'button', 'aria-label': 'Действия с чатом', 'data-testid': 'chat-menu' },
      h('span', { html: icon('more', 20) }),
    );
    menuButton.addEventListener('click', () => this.openChatMenu(menuButton, contact));

    const callButtons = [
      h(
        'button',
        {
          class: 'icon-btn chat-header__call',
          type: 'button',
          'aria-label': contact.group ? 'Групповой аудиозвонок' : 'Аудиозвонок',
          title: contact.group ? 'Групповой аудиозвонок' : 'Аудиозвонок',
          'data-testid': contact.group ? 'group-call-audio' : 'call-audio',
          onclick: () =>
            contact.group
              ? this.startGroupCall(contact, 'audio')
              : this.startCall(contact, 'audio'),
        },
        h('span', { html: icon('phone', 19) }),
      ),
    ];

    const header = h(
      'header',
      { class: 'chat-header' },
      h(
        'button',
        { class: 'icon-btn chat-header__back', type: 'button', 'aria-label': 'Назад', 'data-testid': 'back', onclick: () => this.closeChat() },
        h('span', { html: icon('back', 22) }),
      ),
      headerPeer,
      h('div', { class: 'chat-header__actions' }, ...callButtons, menuButton),
    );

    const messages = h('div', { class: 'messages', 'data-testid': 'messages' });
    messages.addEventListener('scroll', () => this.scrollHandler(), { passive: true });

    const scrollBtn = h(
      'button',
      { class: 'scroll-btn', type: 'button', 'aria-label': 'Вниз', onclick: () => this.scrollToBottom(true) },
      h('span', { class: 'scroll-btn__icon', html: icon('arrowdown', 20) }),
      h('span', { class: 'scroll-btn__badge', hidden: true }),
    );

    const replyBar = h('div', { class: 'reply-bar', hidden: true });
    const textarea = h('textarea', {
      class: 'composer__input',
      rows: 1,
      placeholder: 'Сообщение',
      'aria-label': 'Сообщение',
      'data-testid': 'composer-input',
      value: this.store.getDraft(contact.pk),
    });
    textarea.addEventListener('input', () => {
      this.updateSendState();
      this.autosize();
      this.persistDraft();
      if (this.activeChat) this.messenger?.sendTyping(this.activeChat);
    });
    textarea.addEventListener('keydown', (event) => this.handleComposerKey(event));
    textarea.addEventListener('contextmenu', (event) => this.handleComposerContextMenu(event));
    textarea.addEventListener('blur', () => this.saveDraftNow());

    const attachInput = h('input', {
      type: 'file',
      class: 'composer__file-input',
      'data-testid': 'attach-input',
      accept: 'image/*,video/*,audio/*,.pdf,.zip,.doc,.docx,.txt',
    });
    attachInput.addEventListener('change', () => {
      const file = attachInput.files?.[0];
      attachInput.value = '';
      if (file) {
        const token = ++this.attachmentPrepareToken;
        void this.prepareAttachment(file, token);
      }
    });
    const attachButton = h(
      'button',
      { class: 'composer__tool', type: 'button', 'aria-label': 'Прикрепить файл', title: 'Прикрепить', 'data-testid': 'attach-button' },
      h('span', { html: icon('paperclip', 20) }),
    );
    attachButton.addEventListener('click', () => attachInput.click());

    const micButton = h(
      'button',
      { class: 'composer__tool', type: 'button', 'aria-label': 'Голосовое сообщение', title: 'Голосовое', 'data-testid': 'voice-button' },
      h('span', { html: icon('mic', 20) }),
    );
    micButton.addEventListener('click', () => void this.toggleVoiceRecording(micButton));

    const emojiButton = h(
      'button',
      { class: 'composer__emoji', type: 'button', 'aria-label': 'Эмодзи', title: 'Эмодзи' },
      h('span', { html: icon('smile', 22) }),
    );
    emojiButton.addEventListener('click', (event) => {
      event.stopPropagation();
      this.toggleEmoji();
    });

    const sendButton = h(
      'button',
      { class: 'send-btn', type: 'button', 'aria-label': 'Отправить', 'data-testid': 'send-button', disabled: true },
      h('span', { class: 'send-btn__icon', html: icon('send', 20) }),
    );
    sendButton.addEventListener('click', () => this.sendCurrent());

    const attachmentPreview = h('div', {
      class: 'attachment-preview',
      hidden: true,
      'data-testid': 'attachment-preview',
    });

    const mediaTools = [attachInput, attachButton, micButton];
    const composer = h(
      'div',
      { class: 'composer' },
      h('div', { class: 'composer__box' }, ...mediaTools, textarea, emojiButton),
      sendButton,
    );
    const composerArea = h(
      'div',
      { class: 'composer-area' },
      replyBar,
      attachmentPreview,
      composer,
    );

    const chat = h('div', { class: 'chat' }, header, messages, scrollBtn, composerArea);
    this.els.chatPane.replaceChildren(chat);

    this.chatEl = chat;
    this.messagesEl = messages;
    this.textarea = textarea;
    this.sendBtn = sendButton;
    this.replyBar = replyBar;
    this.composerArea = composerArea;
    this.attachInput = attachInput;
    this.attachmentPreviewEl = attachmentPreview;
    this.scrollBtn = scrollBtn;
    this.pendingAttachment = null;
    this.headerName = headerName;
    this.headerStatus = headerStatus;
    this.headerAvatar = headerAvatar;
    this.renderedChat = null;
    this.renderedIds.clear();
    this.renderMessages({ initial: true });
    this.renderReplyBar();
    this.updateSendState();
    this.autosize();
  }

  private statusText(contact: Contact): { text: string; className: string } {
    if (contact.group) {
      const count = contact.group.members.length;
      const label = count % 10 === 1 && count % 100 !== 11 ? 'участник' : 'участников';
      return { text: `${count} ${label}`, className: 'is-group' };
    }
    if (this.messenger?.isTyping(contact.pk)) {
      return { text: 'печатает…', className: 'is-typing' };
    }
    if (this.messenger?.isOnline(contact.pk)) {
      return { text: 'в сети', className: 'is-online' };
    }
    return { text: formatLastSeen(contact.lastSeen), className: '' };
  }

  private updateChatHeader(): void {
    if (!this.activeChat) return;
    const contact = this.store.getContact(this.activeChat);
    if (!contact || !this.headerName || !this.headerStatus) return;
    const status = this.statusText(contact);
    this.headerName.textContent = contact.name;
    this.headerStatus.textContent = status.text;
    this.headerStatus.className = `chat-header__status ${status.className}`;
    if (this.headerAvatar) {
      this.headerAvatar.replaceChildren(
        avatarEl(
          contact.name,
          contact.color,
          'md',
          !contact.group && (this.messenger?.isOnline(contact.pk) ?? false),
          contact.avatar,
        ),
      );
    }
  }

  // --------------------------------------------------------------- messages

  private renderMessages(options: RenderOptions = {}): void {
    const el = this.messagesEl;
    if (!el || !this.activeChat) return;
    const contact = this.store.getContact(this.activeChat);
    if (!contact) return;
    const all = this.store.getMessages(this.activeChat);
    const previousTop = el.scrollTop;
    const previousHeight = el.scrollHeight;
    const nearBottom = previousHeight - previousTop - el.clientHeight < 140;
    const initial = this.renderedChat !== this.activeChat;
    const visible = all.slice(Math.max(0, all.length - this.visibleLimit));

    const newIds: string[] = [];
    for (const message of visible) {
      if (!this.renderedIds.has(message.id)) newIds.push(message.id);
    }
    const visibleIds = new Set(visible.map((message) => message.id));
    const canReuse =
      !options.rebuild &&
      this.renderedChat === this.activeChat &&
      this.messageNodes.size > 0 &&
      Array.from(this.renderedIds).every((id) => visibleIds.has(id));
    const previousOrder = Array.from(this.renderedIds);
    const appendOnly =
      this.renderedChat === this.activeChat &&
      !initial &&
      previousOrder.length > 0 &&
      previousOrder.length < visible.length &&
      this.messageNodes.size === previousOrder.length &&
      previousOrder.every((id, index) => visible[index]?.id === id);
    const nextMessageNodes = new Map<string, HTMLElement>();

    if (appendOnly) {
      const firstNew = visible[previousOrder.length];
      const lastOld = visible[previousOrder.length - 1];
      const lastOldNode = this.messageNodes.get(lastOld.id);
      if (lastOldNode) {
        lastOldNode.classList.toggle(
          'msg--tail',
          firstNew.dir !== lastOld.dir ||
            !isSameDay(firstNew.ts, lastOld.ts) ||
            firstNew.ts - lastOld.ts > 5 * 60_000,
        );
      }
      for (const [id, node] of this.messageNodes) nextMessageNodes.set(id, node);
      const additions = document.createDocumentFragment();
      let previousMessage: Message | null = lastOld;
      for (let index = previousOrder.length; index < visible.length; index++) {
        const message = visible[index];
        if (!previousMessage || !isSameDay(previousMessage.ts, message.ts)) {
          additions.append(
            h(
              'div',
              { class: 'day' },
              h('span', { class: 'day__label', text: formatDayLabel(message.ts) }),
            ),
          );
        }
        const next = visible[index + 1];
        const groupEnds =
          !next ||
          next.dir !== message.dir ||
          !isSameDay(next.ts, message.ts) ||
          next.ts - message.ts > 5 * 60_000;
        const node = this.messageNode(message, groupEnds, options.animate ?? true, contact);
        nextMessageNodes.set(message.id, node);
        additions.append(node);
        previousMessage = message;
      }
      el.append(additions);
      this.renderedIds = new Set(visible.map((message) => message.id));
      this.messageNodes = nextMessageNodes;
      this.renderedChat = this.activeChat;
      if (!nearBottom && newIds.length) this.scrollBadge += newIds.length;
      if (this.stickToBottom || nearBottom || options.stick) {
        el.scrollTop = el.scrollHeight;
        this.stickToBottom = false;
        this.scrollBadge = 0;
      } else {
        el.scrollTop = previousTop;
      }
      this.updateScrollButton();
      return;
    }

    const fragment = document.createDocumentFragment();
    if (all.length > visible.length) {
      fragment.append(
        h(
          'button',
          {
            class: 'messages__more',
            type: 'button',
            onclick: () => {
              this.visibleLimit += 200;
              this.renderMessages({ keepScroll: true });
            },
          },
          `Показать ещё ${Math.min(200, all.length - visible.length)}`,
        ),
      );
    }

    if (!all.length) {
      fragment.append(
        h(
          'div',
          { class: 'chat-zero' },
          avatarEl(contact.name, contact.color, 'lg', false, contact.avatar),
          h('h3', { class: 'chat-zero__title', text: contact.name }),
          h('p', { class: 'chat-zero__text' }, `Это начало вашей переписки. Сообщения шифруются на устройстве и идут напрямую — серверов Plexus не существует.`),
        ),
      );
    }

    let previous: Message | null = null;
    visible.forEach((message, index) => {
      const newDay = !previous || !isSameDay(previous.ts, message.ts);
      if (newDay) {
        fragment.append(
          h('div', { class: 'day' }, h('span', { class: 'day__label', text: formatDayLabel(message.ts) })),
        );
      }
      const next = visible[index + 1];
      const groupEnds =
        !next ||
        next.dir !== message.dir ||
        !isSameDay(next.ts, message.ts) ||
        next.ts - message.ts > 5 * 60_000;
      const animate = !initial && (options.animate ?? true) && newIds.includes(message.id);
      let row = canReuse ? this.messageNodes.get(message.id) : undefined;
      if (row) {
        row.classList.toggle('msg--tail', groupEnds);
        row.classList.toggle('msg--group', Boolean(contact.group && message.dir !== 'out'));
        this.refreshMessageNodeStatus(row, contact.pk, message);
      } else {
        row = this.messageNode(message, groupEnds, animate, contact);
      }
      nextMessageNodes.set(message.id, row);
      fragment.append(row);
      previous = message;
    });

    el.querySelectorAll<HTMLMediaElement>('audio, video').forEach((media) => {
      const attachment = media.closest<HTMLElement>('[data-attachment-id]');
      const id = attachment?.dataset.attachmentId;
      if (id) {
        this.mediaPlayback.set(id, {
          time: media.currentTime || 0,
          playing: !media.paused && !media.ended,
        });
      }
    });
    el.replaceChildren(fragment);
    el.querySelectorAll<HTMLMediaElement>('audio, video').forEach((media) => {
      const attachment = media.closest<HTMLElement>('[data-attachment-id]');
      const id = attachment?.dataset.attachmentId;
      if (id) this.restoreMediaElement(media, id);
    });
    this.renderedIds = new Set(visible.map((message) => message.id));
    this.messageNodes = nextMessageNodes;
    this.renderedChat = this.activeChat;

    if (!initial && !nearBottom && newIds.length) {
      this.scrollBadge += newIds.length;
    }

    const stick = options.stick || initial || nearBottom || this.stickToBottom;
    if (stick) {
      el.scrollTop = el.scrollHeight;
      this.stickToBottom = false;
      this.scrollBadge = 0;
    } else if (options.keepScroll) {
      el.scrollTop = previousTop + (el.scrollHeight - previousHeight);
    } else {
      el.scrollTop = previousTop;
    }
    this.updateScrollButton();
  }

  private messageNode(message: Message, groupEnds: boolean, animate: boolean, contact: Contact): HTMLElement {
    if (!this.activeChat) throw new Error('No active chat');
    const chatId = this.activeChat;
    const outgoing = message.dir === 'out';
    const row = h('div', {
      class: `msg ${outgoing ? 'msg--out' : 'msg--in'}${groupEnds ? ' msg--tail' : ''}${animate ? ' msg--new' : ''}`,
      dataset: { id: message.id },
    });
    if (contact.group && !outgoing) row.classList.add('msg--group');

    const bubble = h('div', { class: 'msg__bubble' });
    let groupAvatar: HTMLElement | null = null;
    if (contact.group && !outgoing) {
      const groupProfile = message.authorPk
        ? contact.group?.memberProfiles?.[message.authorPk]
        : undefined;
      const member = message.authorPk ? this.store.getContact(message.authorPk) : undefined;
      const authorName = groupProfile?.name || message.authorName || member?.name || 'Участник';
      const authorColor = groupProfile?.color || message.authorColor || member?.color || 'blue';
      const authorAvatar = groupProfile?.avatar || message.authorAvatar || member?.avatar;
      groupAvatar = avatarEl(authorName, authorColor, 'sm', false, authorAvatar);
      groupAvatar.classList.add('msg__avatar');
      groupAvatar.title = authorName;
      groupAvatar.setAttribute('aria-label', authorName);
    }
    if (message.replyTo) {
      const original = this.store.getMessage(chatId, message.replyTo);
      if (original) {
        const originalProfile = original.authorPk
          ? contact.group?.memberProfiles?.[original.authorPk]
          : undefined;
        const author =
          original.dir === 'out'
            ? 'Вы'
            : originalProfile?.name ||
              original.authorName ||
              (contact.group ? 'Участник' : contact.name);
        const quoteText = h('span', { class: 'quote__text' });
        quoteText.append(renderMarkdownPreview(original.text));
        const quote = h(
          'button',
          {
            class: 'quote',
            type: 'button',
            onclick: (event: Event) => {
              event.stopPropagation();
              this.scrollToMessage(original.id);
            },
          },
          h('span', { class: 'quote__bar' }),
          h(
            'span',
            { class: 'quote__body' },
            h('span', { class: 'quote__author', text: author }),
            quoteText,
          ),
        );
        bubble.append(quote);
      }
    }

    if (message.attachment) {
      bubble.classList.add('msg__bubble--attachment');
      bubble.append(this.attachmentNode(message.attachment, outgoing));
    }
    if (message.text) {
      const text = h('div', { class: 'msg__text' });
      text.append(renderMarkdown(message.text));
      bubble.append(text);
    }

    const meta = h(
      'div',
      { class: 'msg__meta' },
      h('time', { class: 'msg__time', text: formatTime(message.ts) }),
    );
    if (outgoing) {
      const status = statusNode(message.status);
      if (status) {
        this.bindStatusRetry(status, chatId, message);
        meta.append(status);
      }
    }
    bubble.append(meta);

    const replyButton = h(
      'button',
      {
        class: 'msg__reply',
        type: 'button',
        'aria-label': 'Ответить',
        title: 'Ответить',
        onclick: (event: Event) => {
          event.stopPropagation();
          this.setReply(message);
        },
      },
      h('span', { html: icon('reply', 18) }),
    );
    if (groupAvatar) row.append(groupAvatar);
    row.append(bubble, replyButton);

    row.addEventListener('dblclick', () => this.setReply(message));
    row.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      this.openMessageMenu(message, event.clientX, event.clientY);
    });

    let pressTimer: number | null = null;
    const cancelPress = (): void => {
      if (pressTimer !== null) {
        window.clearTimeout(pressTimer);
        pressTimer = null;
      }
    };
    row.addEventListener('pointerdown', (event) => {
      if (event.pointerType !== 'touch') return;
      if ((event.target as HTMLElement).closest('button')) return;
      cancelPress();
      pressTimer = window.setTimeout(() => {
        pressTimer = null;
        this.openMessageMenu(message, event.clientX, event.clientY);
      }, 550);
    });
    row.addEventListener('pointerup', cancelPress);
    row.addEventListener('pointermove', cancelPress);
    row.addEventListener('pointercancel', cancelPress);

    return row;
  }

  private attachmentNode(attachment: AttachmentMeta, outgoing = false): HTMLElement {
    const box = h('div', {
      class: `attachment attachment--${attachment.kind}`,
      dataset: { attachmentId: attachment.id },
    });
    if (attachment.kind === 'image') {
      const image = h('img', {
        class: 'attachment__image',
        src: attachment.thumb || undefined,
        alt: attachment.name,
        loading: 'lazy',
      });
      if (!attachment.thumb) image.classList.add('is-waiting');
      image.addEventListener('click', async () => {
        const url = await getObjectUrl(attachment.id);
        if (url) this.openImage(url, attachment.name);
      });
      const hint = attachment.thumb
        ? null
        : h('span', { class: 'attachment__hint', text: 'Загрузка фото…' });
      void getObjectUrl(attachment.id).then((url) => {
        if (!url) {
          if (attachment.remote) {
            box.replaceChildren(this.remoteAttachmentCard(attachment, 'Скачать фото', attachment.thumb));
          } else if (attachment.transport === 'p2p') {
            box.replaceChildren(this.p2pAttachmentCard(attachment, outgoing, 'Принять фото'));
          }
          return;
        }
        image.src = url;
        image.classList.remove('is-waiting');
        hint?.remove();
      });
      box.append(image);
      if (hint) box.append(hint);
      return box;
    }

    if (attachment.kind === 'video') {
      const holder = h(
        'div',
        { class: 'attachment__video-wrap' },
        attachment.thumb
          ? h('img', { class: 'attachment__video-poster', src: attachment.thumb, alt: '' })
          : h('span', { class: 'attachment__big-icon', html: icon('video', 30) }),
        h('span', {
          class: 'attachment__hint',
          text: `Видео · ${formatBytes(attachment.size)}`,
        }),
      );
      box.append(holder);
      void getObjectUrl(attachment.id).then((url) => {
        if (!url) {
          if (attachment.remote) {
            holder.replaceWith(
              this.remoteAttachmentCard(attachment, 'Скачать видео', attachment.thumb),
            );
          } else if (attachment.transport === 'p2p') {
            holder.replaceWith(
              this.p2pAttachmentCard(attachment, outgoing, 'Принять видео'),
            );
          }
          return;
        }
        const video = h('video', {
          class: 'attachment__video',
          src: url,
          controls: true,
          preload: 'metadata',
        });
        this.restoreMediaElement(video, attachment.id);
        holder.replaceWith(video);
      });
      return box;
    }

    if (attachment.kind === 'voice') {
      const duration = attachment.duration ? this.formatDuration(attachment.duration) : '';
      box.append(
        h(
          'div',
          { class: 'attachment__voice-row' },
          h('span', { class: 'attachment__big-icon', html: icon('mic', 22) }),
          h('span', { class: 'attachment__voice-label', text: `Голосовое ${duration}` }),
        ),
      );
      void getObjectUrl(attachment.id).then((url) => {
        if (!url) {
          if (attachment.remote) {
            box.replaceChildren(this.remoteAttachmentCard(attachment, 'Скачать голосовое'));
          } else if (attachment.transport === 'p2p') {
            box.replaceChildren(
              this.p2pAttachmentCard(attachment, outgoing, 'Принять голосовое'),
            );
          }
          return;
        }
        const audio = h('audio', {
          class: 'attachment__audio',
          src: url,
          controls: true,
          preload: 'metadata',
        });
        this.restoreMediaElement(audio, attachment.id);
        box.replaceChildren(audio);
      });
      return box;
    }

    const sizeLabel = h('span', {
      class: 'attachment__file-size',
      text: formatBytes(attachment.size),
    });
    const download = h(
      'button',
      {
        class: 'attachment__download',
        type: 'button',
        'aria-label': 'Скачать файл',
        onclick: async () => {
          let blob = await getBlob(attachment.id);
          if (!blob && attachment.remote) {
            blob = await this.downloadRemoteAttachment(attachment, sizeLabel, download);
          }
          if (!blob) {
            toastError('Файл ещё не загружен.');
            return;
          }
          const url = URL.createObjectURL(blob);
          const anchor = document.createElement('a');
          anchor.href = url;
          anchor.download = attachment.name;
          anchor.click();
          window.setTimeout(() => URL.revokeObjectURL(url), 2000);
        },
      },
      h('span', { html: icon('download', 18) }),
    );
    box.append(
      h(
        'div',
        { class: 'attachment__file-row' },
        h('span', { class: 'attachment__file-icon', html: icon('file', 24) }),
        h(
          'span',
          { class: 'attachment__file-text' },
          h('span', { class: 'attachment__file-name', text: attachment.name }),
          sizeLabel,
        ),
        download,
      ),
    );
    if (attachment.transport === 'p2p') {
      void getObjectUrl(attachment.id).then((url) => {
        if (!url) {
          box.replaceChildren(this.p2pAttachmentCard(attachment, outgoing, 'Принять файл'));
        }
      });
    }
    return box;
  }

  private remoteAttachmentCard(
    attachment: AttachmentMeta,
    label: string,
    thumb?: string,
  ): HTMLElement {
    const progress = h('span', { class: 'attachment__remote-note', text: 'Файл в Blossom' });
    const button = h(
      'button',
      {
        class: 'btn btn--secondary btn--sm attachment__remote-btn',
        type: 'button',
        onclick: async () => {
          if (button.disabled) return;
          button.disabled = true;
          button.textContent = 'Скачивание…';
          const file = await this.downloadRemoteAttachment(attachment, progress);
          if (file) {
            window.dispatchEvent(new CustomEvent('plexus-media-ready', { detail: { id: attachment.id } }));
          } else {
            button.disabled = false;
            button.textContent = label;
          }
        },
      },
      label,
    );
    return h(
      'div',
      { class: 'attachment__remote' },
      thumb
        ? h('img', { class: 'attachment__remote-thumb', src: thumb, alt: '' })
        : h('span', { class: 'attachment__big-icon', html: icon(attachment.kind === 'video' ? 'video' : attachment.kind === 'voice' ? 'mic' : 'file', 28) }),
      h(
        'div',
        { class: 'attachment__remote-text' },
        h('span', { class: 'attachment__remote-name', text: attachment.name }),
        h('span', { class: 'attachment__remote-size', text: formatBytes(attachment.size) }),
        progress,
      ),
      button,
    );
  }

  private async downloadRemoteAttachment(
    attachment: AttachmentMeta,
    progressEl?: HTMLElement,
    button?: HTMLButtonElement,
  ): Promise<File | null> {
    if (!attachment.remote) return null;
    try {
      if (button) button.disabled = true;
      const file = await downloadRemoteFile(
        attachment.remote,
        attachment.mime,
        attachment.id,
        (done, total) => {
          if (progressEl) {
            progressEl.textContent = `Скачано ${Math.round((done / Math.max(1, total)) * 100)}%`;
          }
        },
      );
      if (progressEl) progressEl.textContent = 'Готово';
      return file;
    } catch (error) {
      if (progressEl) {
        progressEl.textContent = 'Ошибка загрузки';
      }
      toastError(
        error instanceof Error
          ? error.message.slice(0, 180)
          : 'Не удалось скачать файл с Blossom-сервера.',
      );
      return null;
    }
  }

  private handleTransferUpdate(snapshot: TransferSnapshot): void {
    const key = snapshot.transferId;
    let progress = this.transferToasts.get(key);
    if (snapshot.phase === 'transferring' || snapshot.phase === 'connecting') {
      if (!progress) {
        progress = progressToast(
          snapshot.direction === 'in' ? 'Получение файла…' : 'Передача файла…',
        );
        this.transferToasts.set(key, progress);
      }
      const percent = Math.round((snapshot.sent / Math.max(1, snapshot.total)) * 100);
      progress.update(
        `${snapshot.direction === 'in' ? 'Получение' : 'Передача'} файла: ${percent}%`,
      );
    } else if (snapshot.phase === 'done') {
      progress?.close('Файл передан');
      this.transferToasts.delete(key);
      if (snapshot.direction === 'in' && this.activeChat === snapshot.peer) {
        window.dispatchEvent(
          new CustomEvent('plexus-media-ready', {
            detail: { id: snapshot.attachmentId },
          }),
        );
      }
    } else if (snapshot.phase === 'failed' || snapshot.phase === 'cancelled') {
      progress?.close();
      this.transferToasts.delete(key);
      if (snapshot.phase === 'failed') {
        toastError(
          snapshot.direction === 'in'
            ? 'Передача файла прервана.'
            : 'Не удалось передать файл. Получатель должен быть онлайн.',
        );
      }
    }
  }

  private async acceptP2P(attachment: AttachmentMeta, button?: HTMLButtonElement): Promise<void> {
    if (!this.activeChat || !this.messenger) return;
    if (button) button.disabled = true;
    const accepted = await this.messenger.acceptTransfer(this.activeChat, attachment.id);
    if (!accepted) {
      if (button) button.disabled = false;
      toast('Ожидаем приглашение на передачу…', { iconName: 'clock' });
    }
  }

  private p2pAttachmentCard(
    attachment: AttachmentMeta,
    outgoing: boolean,
    label: string,
  ): HTMLElement {
    const transfer = this.activeChat
      ? this.messenger?.getTransfer(this.activeChat, attachment.id)
      : null;
    const note = h('span', {
      class: 'attachment__remote-note',
      text:
        transfer?.phase === 'transferring'
          ? `${Math.round((transfer.sent / Math.max(1, transfer.total)) * 100)}%`
          : outgoing
            ? 'Ожидает получателя'
            : 'Прямая передача · получатель онлайн',
    });
    const button = outgoing
      ? null
      : h(
          'button',
          {
            class: 'btn btn--secondary btn--sm attachment__remote-btn',
            type: 'button',
            onclick: () => void this.acceptP2P(attachment, button ?? undefined),
          },
          label,
        );
    return h(
      'div',
      { class: 'attachment__remote' },
      h('span', {
        class: 'attachment__big-icon',
        html: icon(
          attachment.kind === 'video'
            ? 'video'
            : attachment.kind === 'voice'
              ? 'mic'
              : attachment.kind === 'image'
                ? 'image'
                : 'file',
          28,
        ),
      }),
      h(
        'div',
        { class: 'attachment__remote-text' },
        h('span', { class: 'attachment__remote-name', text: attachment.name }),
        h('span', { class: 'attachment__remote-size', text: formatBytes(attachment.size) }),
        note,
      ),
      button,
    );
  }

  private restoreMediaElement(media: HTMLMediaElement, id: string): void {
    const state = this.mediaPlayback.get(id);
    if (!state) return;
    const apply = (): void => {
      try {
        if (state.time > 0 && Number.isFinite(state.time)) {
          media.currentTime = state.time;
        }
        if (state.playing) {
          void media.play().catch(() => {
            /* the browser may require a gesture; controls are visible */
          });
        }
      } catch {
        /* media metadata may not be ready yet */
      }
    };
    if (media.readyState >= 1) apply();
    else media.addEventListener('loadedmetadata', apply, { once: true });
  }

  private openImage(url: string, name: string): void {
    openModal({
      content: h(
        'div',
        { class: 'image-viewer' },
        h('img', { class: 'image-viewer__image', src: url, alt: name }),
      ),
      className: 'modal--image',
    });
  }

  private formatDuration(seconds: number): string {
    const total = Math.max(0, Math.round(seconds));
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
  }

  private bindStatusRetry(node: HTMLElement, chatId: string, message: Message): void {
    if (message.status !== 'failed') return;
    node.addEventListener('click', (event) => {
      event.stopPropagation();
      const retried = this.messenger?.retryMessage(chatId, message.id);
      if (retried) toast('Повторяем отправку…', { iconName: 'clock' });
      else toastError('Это вложение нужно отправить заново.');
    });
  }

  private refreshMessageNodeStatus(row: HTMLElement, chatId: string, message: Message): void {
    if (message.dir !== 'out') return;
    const meta = row.querySelector<HTMLElement>('.msg__meta');
    if (!meta) return;
    const current = meta.querySelector<HTMLElement>('.msg__status');
    const next = statusNode(message.status);
    if (!next) return;
    if (
      current &&
      current.className === next.className &&
      current.getAttribute('title') === next.getAttribute('title')
    ) {
      return;
    }
    this.bindStatusRetry(next, chatId, message);
    if (current) current.replaceWith(next);
    else meta.append(next);
  }

  private refreshMessageStatuses(chatId: string): void {
    if (!this.messagesEl) return;
    for (const message of this.store.getMessages(chatId)) {
      if (message.dir !== 'out') continue;
      const row = this.messageNodes.get(message.id);
      if (row) this.refreshMessageNodeStatus(row, chatId, message);
    }
  }

  private scrollToMessage(id: string): void {
    if (!this.messagesEl || !this.activeChat) return;
    const all = this.store.getMessages(this.activeChat);
    const index = all.findIndex((message) => message.id === id);
    if (index < 0) return;
    const needed = all.length - index;
    if (needed > this.visibleLimit) {
      this.visibleLimit = Math.ceil(needed / 200) * 200;
      this.renderMessages({ keepScroll: true });
      requestAnimationFrame(() => this.scrollToMessage(id));
      return;
    }
    const node = this.messagesEl.querySelector<HTMLElement>(`[data-id="${escapeSelector(id)}"]`);
    if (!node) return;
    node.scrollIntoView({ block: 'center', behavior: 'smooth' });
    node.classList.add('msg--highlight');
    window.setTimeout(() => node.classList.remove('msg--highlight'), 1200);
  }

  private isNearBottom(): boolean {
    const el = this.messagesEl;
    if (!el) return true;
    return el.scrollHeight - el.scrollTop - el.clientHeight < 140;
  }

  private scrollToBottom(smooth: boolean): void {
    const el = this.messagesEl;
    if (!el) return;
    this.scrollBadge = 0;
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
    this.updateScrollButton();
  }

  private updateScrollButton(): void {
    if (!this.messagesEl || !this.scrollBtn) return;
    const distance = this.messagesEl.scrollHeight - this.messagesEl.scrollTop - this.messagesEl.clientHeight;
    if (distance <= 220) this.scrollBadge = 0;
    this.scrollBtn.classList.toggle('is-visible', distance > 220);
    const badge = this.scrollBtn.querySelector<HTMLElement>('.scroll-btn__badge');
    if (badge) {
      badge.hidden = this.scrollBadge === 0;
      badge.textContent = String(this.scrollBadge);
    }
  }

  // ------------------------------------------------------------------ reply

  private setReply(message: Message): void {
    if (!this.activeChat) return;
    this.replyTo = message.id;
    this.renderReplyBar();
    this.focusComposer();
  }

  private renderReplyBar(): void {
    if (!this.replyBar) return;
    if (!this.replyTo || !this.activeChat) {
      this.replyBar.hidden = true;
      this.replyBar.replaceChildren();
      return;
    }
    const message = this.store.getMessage(this.activeChat, this.replyTo);
    if (!message) {
      this.replyTo = null;
      this.replyBar.hidden = true;
      this.replyBar.replaceChildren();
      return;
    }
    const contact = this.store.getContact(this.activeChat);
    const author = message.dir === 'out' ? 'Вы' : (contact?.name ?? 'Собеседник');
    const replyText = h('span', { class: 'reply-bar__text' });
    replyText.append(renderMarkdownPreview(message.text));
    const body = h(
      'div',
      { class: 'reply-bar__body' },
      h('span', { class: 'reply-bar__author', text: author }),
      replyText,
    );
    this.replyBar.replaceChildren(
      h('span', { class: 'reply-bar__accent' }),
      body,
      h(
        'button',
        {
          class: 'reply-bar__close',
          type: 'button',
          'aria-label': 'Отменить ответ',
          onclick: () => {
            this.replyTo = null;
            this.renderReplyBar();
            this.focusComposer();
          },
        },
        h('span', { html: icon('close', 16) }),
      ),
    );
    this.replyBar.hidden = false;
  }

  // ---------------------------------------------------------------- composer

  private handleComposerKey(event: KeyboardEvent): void {
    if ((event.ctrlKey || event.metaKey) && !event.altKey) {
      const key = event.key.toLowerCase();
      if (key === 'b' || key === 'i' || key === 'u') {
        event.preventDefault();
        this.formatSelection(key === 'b' ? '**' : key === 'i' ? '_' : '__');
        return;
      }
    }
    if (event.key !== 'Enter') return;
    if (event.isComposing) return;
    if (event.shiftKey || event.ctrlKey || event.metaKey) return;
    if (this.coarsePointer) return;
    event.preventDefault();
    this.sendCurrent();
  }

  private handleComposerContextMenu(event: MouseEvent): void {
    const textarea = this.textarea;
    if (!textarea) return;
    const start = textarea.selectionStart ?? 0;
    const end = textarea.selectionEnd ?? 0;
    if (start === end) return;
    event.preventDefault();
    this.openMenu(
      [
        { label: 'Жирный', iconName: 'bold', onClick: () => this.formatSelection('**') },
        { label: 'Курсив', iconName: 'italic', onClick: () => this.formatSelection('_') },
        { label: 'Подчёркнутый', iconName: 'underline', onClick: () => this.formatSelection('__') },
        { label: 'Зачёркнутый', iconName: 'strike', onClick: () => this.formatSelection('~~') },
        { label: 'Код', iconName: 'code', onClick: () => this.formatSelection('`') },
        { label: 'Спойлер', iconName: 'spoiler', onClick: () => this.formatSelection('||') },
      ],
      event.clientX,
      event.clientY,
    );
  }

  private formatSelection(marker: string): void {
    const textarea = this.textarea;
    if (!textarea) return;
    const start = textarea.selectionStart ?? 0;
    const end = textarea.selectionEnd ?? 0;
    const value = textarea.value;
    const selected = value.slice(start, end);
    const closing = marker === '```' ? '\n```' : marker;
    let next = value;
    let selectionStart = start;
    let selectionEnd = end;

    if (selected.startsWith(marker) && selected.endsWith(closing) && selected.length >= marker.length + closing.length) {
      const inner = selected.slice(marker.length, selected.length - closing.length);
      next = value.slice(0, start) + inner + value.slice(end);
      selectionEnd = start + inner.length;
    } else if (
      value.slice(Math.max(0, start - marker.length), start) === marker &&
      value.slice(end, end + closing.length) === closing
    ) {
      next =
        value.slice(0, start - marker.length) +
        selected +
        value.slice(end + closing.length);
      selectionStart = start - marker.length;
      selectionEnd = selectionStart + selected.length;
    } else {
      const useFence = marker === '`' && selected.includes('\n');
      const open = useFence ? '```\n' : marker;
      const close = useFence ? '\n```' : marker;
      next = value.slice(0, start) + open + selected + close + value.slice(end);
      selectionStart = start + open.length;
      selectionEnd = selectionStart + selected.length;
    }

    textarea.value = next;
    textarea.setSelectionRange(selectionStart, selectionEnd);
    textarea.focus({ preventScroll: true });
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    this.autosize();
  }

  private async prepareAttachment(file: File, token: number): Promise<void> {
    if (!file.size) return;
    if (file.size > MAX_ATTACHMENT_BYTES) {
      toastError('Файл слишком большой. Максимальный размер — 10 ГБ.');
      return;
    }
    const kind: AttachmentKind = file.type.startsWith('image/')
      ? 'image'
      : file.type.startsWith('video/')
        ? 'video'
        : file.type.startsWith('audio/')
          ? 'voice'
          : 'file';
    let thumb: string | undefined;
    let width: number | undefined;
    let height: number | undefined;
    let duration: number | undefined;
    if (kind === 'image' && file.size <= 64 * 1024 * 1024) {
      try {
        const bitmap = await createImageBitmap(file);
        width = bitmap.width;
        height = bitmap.height;
        const scale = Math.min(1, 240 / Math.max(bitmap.width, bitmap.height));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(bitmap.width * scale));
        canvas.height = Math.max(1, Math.round(bitmap.height * scale));
        const context = canvas.getContext('2d');
        if (context) {
          context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
          thumb = canvas.toDataURL('image/jpeg', 0.66);
        }
        bitmap.close();
      } catch {
        /* preview without thumbnail */
      }
    } else if (kind === 'video' || kind === 'voice') {
      duration = await this.mediaDuration(file, kind);
    }
    if (token !== this.attachmentPrepareToken) return;
    this.clearPendingAttachment();
    this.pendingAttachment = {
      file,
      kind,
      thumb,
      width,
      height,
      duration,
      previewUrl: URL.createObjectURL(file),
    };
    this.renderAttachmentPreview();
    this.updateSendState();
    this.focusComposer();
  }

  private mediaDuration(file: File, kind: 'video' | 'voice'): Promise<number | undefined> {
    return new Promise((resolve) => {
      const media = document.createElement(kind === 'video' ? 'video' : 'audio');
      const url = URL.createObjectURL(file);
      let settled = false;
      const finish = (value: number | undefined): void => {
        if (settled) return;
        settled = true;
        media.removeAttribute('src');
        URL.revokeObjectURL(url);
        resolve(value);
      };
      media.preload = 'metadata';
      media.onloadedmetadata = () =>
        finish(Number.isFinite(media.duration) ? Math.round(media.duration) : undefined);
      media.onerror = () => finish(undefined);
      window.setTimeout(() => finish(undefined), 2500);
      media.src = url;
    });
  }

  private clearPendingAttachment(): void {
    this.attachmentPrepareToken++;
    if (this.pendingAttachment) URL.revokeObjectURL(this.pendingAttachment.previewUrl);
    this.pendingAttachment = null;
    this.renderAttachmentPreview();
    this.updateSendState();
  }

  private renderAttachmentPreview(): void {
    const preview = this.attachmentPreviewEl;
    if (!preview) return;
    if (this.recorder) {
      const seconds = Math.max(0, Math.floor((Date.now() - this.recordingStartedAt) / 1000));
      preview.hidden = false;
      preview.replaceChildren(
        h('span', { class: 'attachment-preview__record-dot' }),
        h('span', { class: 'attachment-preview__name', text: 'Запись голосового' }),
        h('span', {
          class: 'attachment-preview__meta',
          text: `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`,
        }),
        h(
          'button',
          {
            class: 'btn btn--secondary btn--sm',
            type: 'button',
            onclick: () => this.stopVoiceRecording(false),
          },
          'Отправить',
        ),
        h(
          'button',
          {
            class: 'icon-btn icon-btn--tiny',
            type: 'button',
            'aria-label': 'Отменить запись',
            onclick: () => this.stopVoiceRecording(true),
          },
          h('span', { html: icon('close', 14) }),
        ),
      );
      return;
    }
    const pending = this.pendingAttachment;
    if (!pending) {
      preview.hidden = true;
      preview.replaceChildren();
      return;
    }
    preview.hidden = false;
    const iconName =
      pending.kind === 'image'
        ? 'image'
        : pending.kind === 'video'
          ? 'video'
          : pending.kind === 'voice'
            ? 'mic'
            : 'file';
    preview.replaceChildren(
      pending.kind === 'image'
        ? h('img', { class: 'attachment-preview__thumb', src: pending.previewUrl, alt: '' })
        : h('span', { class: 'attachment-preview__icon', html: icon(iconName, 20) }),
      h(
        'div',
        { class: 'attachment-preview__text' },
        h('span', { class: 'attachment-preview__name', text: pending.file.name || 'Файл' }),
        h('span', {
          class: 'attachment-preview__meta',
          text:
            pending.kind === 'voice'
              ? `Голосовое · ${pending.duration ? `${pending.duration} с` : formatBytes(pending.file.size)}`
              : `${formatBytes(pending.file.size)} · ${pending.file.type || 'файл'}`,
        }),
      ),
      h(
        'button',
        {
          class: 'icon-btn icon-btn--tiny',
          type: 'button',
          'aria-label': 'Убрать вложение',
          onclick: () => this.clearPendingAttachment(),
        },
        h('span', { html: icon('close', 14) }),
      ),
    );
  }

  private async sendAttachmentMessage(): Promise<void> {
    const pending = this.pendingAttachment;
    const chatId = this.activeChat;
    const messenger = this.messenger;
    const textarea = this.textarea;
    if (!pending || !chatId || !messenger || !textarea) return;
    const caption = textarea.value;
    this.clearPendingAttachment();
    textarea.value = '';
    this.store.setDraft(chatId, '');
    this.store.saveDrafts();
    this.replyTo = null;
    this.renderReplyBar();
    this.updateSendState();
    this.autosize();
    if (this.store.settings.sound) playSound('send');
    this.stickToBottom = true;
    const direct = pending.file.size >= DIRECT_TRANSFER_BYTES;
    const blossom = pending.file.size > RELAY_ATTACHMENT_BYTES && !direct;
    if (direct) {
      toast('Файл будет передан напрямую. Получатель должен быть онлайн и принять передачу.', {
        iconName: 'upload',
        duration: 6000,
      });
    }
    const progress = blossom ? progressToast('Загрузка файла на Blossom…') : null;
    try {
      const message = await messenger.sendAttachment(chatId, pending.file, pending.kind, {
        name: pending.kind === 'voice' ? 'Голосовое сообщение' : pending.file.name,
        thumb: pending.thumb,
        width: pending.width,
        height: pending.height,
        duration: pending.duration,
        caption,
        onProgress: (done, total) => {
          const percent = Math.round((done / Math.max(1, total)) * 100);
          progress?.update(`Загрузка файла: ${percent}% (${done}/${total})`);
        },
      });
      if (!message) {
        this.stickToBottom = false;
        progress?.close();
        toastError('Не удалось отправить вложение. Проверьте Blossom-сервер в настройках.');
      } else {
        progress?.close('Файл загружен');
      }
    } catch {
      this.stickToBottom = false;
      progress?.close();
      toastError('Не удалось отправить вложение.');
    }
    requestAnimationFrame(() => this.scrollToBottom(false));
  }

  private async toggleVoiceRecording(button: HTMLButtonElement): Promise<void> {
    if (this.recorder) {
      this.stopVoiceRecording(false);
      return;
    }
    if (this.recordingStarting) return;
    if (!this.activeChat) return;
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      toastError(
        'Микрофон недоступен. Откройте Plexus.exe или HTTPS-версию: локальный HTML-файл блокирует запись.',
      );
      return;
    }
    const startingChatId = this.activeChat;
    this.recordingStarting = true;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (
        !this.recordingStarting ||
        !this.activeChat ||
        this.activeChat !== startingChatId
      ) {
        stream.getTracks().forEach((track) => track.stop());
        this.recordingStarting = false;
        return;
      }
      const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
        ? 'audio/webm;codecs=opus'
        : '';
      const recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
      const chunks: BlobPart[] = [];
      const startedAt = Date.now();
      const chatId = startingChatId;
      this.recordingCancelled = false;
      this.recordingChatId = chatId;
      this.recordingStartedAt = startedAt;
      this.recordingStream = stream;
      this.recorder = recorder;
      this.recordingStarting = false;
      recorder.ondataavailable = (event) => {
        if (event.data.size) chunks.push(event.data);
      };
      recorder.onstop = () => {
        const duration = Math.max(0, (Date.now() - startedAt) / 1000);
        const cancelled = this.recordingCancelled || this.recordingChatId !== chatId;
        if (this.recorder === recorder) this.recorder = null;
        if (this.recordingTimer) clearInterval(this.recordingTimer);
        this.recordingTimer = null;
        stream.getTracks().forEach((track) => track.stop());
        if (this.recordingStream === stream) this.recordingStream = null;
        button.classList.remove('is-recording');
        this.renderAttachmentPreview();
        if (cancelled) return;
        if (duration < 0.6) {
          toast('Слишком короткая запись');
          return;
        }
        const blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
        if (!this.messenger) return;
        this.stickToBottom = true;
        void this.messenger
          .sendAttachment(chatId, blob, 'voice', {
            name: 'Голосовое сообщение',
            duration: Math.round(duration),
          })
          .then((message) => {
            if (!message) {
              this.stickToBottom = false;
              toastError('Не удалось отправить голосовое.');
            } else {
              requestAnimationFrame(() => this.scrollToBottom(false));
            }
          })
          .catch(() => {
            this.stickToBottom = false;
            toastError('Не удалось отправить голосовое.');
          });
      };
      recorder.start(250);
      button.classList.add('is-recording');
      this.recordingTimer = setInterval(() => this.renderAttachmentPreview(), 300);
      this.renderAttachmentPreview();
    } catch (error) {
      this.recordingStarting = false;
      const name = error instanceof DOMException ? error.name : '';
      if (name === 'NotFoundError') {
        toastError('Микрофон не найден. Подключите микрофон и попробуйте снова.');
      } else if (name === 'NotAllowedError' || name === 'SecurityError') {
        toastError(
          'Микрофон запрещён. Разрешите доступ для Plexus в параметрах Windows или браузера.',
        );
      } else {
        toastError('Не удалось начать запись. Проверьте микрофон и разрешения.');
      }
    }
  }

  private stopVoiceRecording(cancel: boolean): void {
    this.recordingCancelled = cancel;
    if (this.recorder && this.recorder.state !== 'inactive') {
      this.recorder.stop();
    } else {
      this.abortVoiceRecording();
    }
  }

  private abortVoiceRecording(): void {
    this.recordingStarting = false;
    this.recordingCancelled = true;
    const recorder = this.recorder;
    this.recorder = null;
    this.recordingChatId = null;
    try {
      if (recorder && recorder.state !== 'inactive') recorder.stop();
    } catch {
      /* already stopped */
    }
    this.recordingStream?.getTracks().forEach((track) => track.stop());
    this.recordingStream = null;
    if (this.recordingTimer) clearInterval(this.recordingTimer);
    this.recordingTimer = null;
    document.querySelectorAll('.composer__mic.is-recording').forEach((node) => {
      node.classList.remove('is-recording');
    });
    this.renderAttachmentPreview();
  }

  private updateSendState(): void {
    if (!this.sendBtn || !this.textarea) return;
    const hasText = this.textarea.value.trim().length > 0;
    const enabled = hasText || Boolean(this.pendingAttachment);
    this.sendBtn.disabled = !enabled;
    this.sendBtn.classList.toggle('is-active', enabled);
  }

  private autosize(): void {
    if (!this.textarea) return;
    this.textarea.style.height = 'auto';
    this.textarea.style.height = `${Math.min(this.textarea.scrollHeight, 148)}px`;
  }

  private handleMediaReady = (event?: Event): void => {
    if (!this.activeChat || !this.messagesEl) return;
    const id =
      event instanceof CustomEvent && event.detail && typeof event.detail.id === 'string'
        ? event.detail.id
        : '';
    if (id) {
      const node = this.messagesEl.querySelector<HTMLElement>(
        `.attachment[data-attachment-id="${escapeSelector(id)}"]`,
      );
      const message = this.store
        .getMessages(this.activeChat)
        .find((item) => item.attachment?.id === id);
      if (node && message?.attachment) {
        // Patch only the waiting attachment. Replacing the whole message list
        // would restart every video/audio element and cause visible flicker.
        const media = node.querySelector('video, audio') as HTMLMediaElement | null;
        if (media && !media.paused && !media.ended) return;
        node.replaceWith(this.attachmentNode(message.attachment, message.dir === 'out'));
        return;
      }
    }
    this.renderMessages({ animate: false });
  };

  getUpdateStatus(): UpdateStatus | null {
    return this.updateStatus;
  }

  applyUpdateStatus(status: UpdateStatus): void {
    this.updateStatus = status;
    window.dispatchEvent(new CustomEvent('plexus-update-status', { detail: status }));
    if (
      status.state === 'available' &&
      status.version &&
      status.version !== this.updateNotifiedVersion
    ) {
      this.updateNotifiedVersion = status.version;
      toast(`Доступно обновление Plexus ${status.version}`, {
        iconName: 'download',
        duration: 5000,
      });
    }
    if (status.state === 'error' && status.manual) {
      toastError(`Обновление: ${status.error || 'не удалось проверить'}`);
    }
  }

  checkUpdates(): void {
    void this.desktop?.updates.check().then((status) => this.applyUpdateStatus(status));
  }

  downloadUpdate(): void {
    void this.desktop?.updates.download().then((status) => this.applyUpdateStatus(status));
  }

  installUpdate(): void {
    void this.desktop?.updates.install();
  }

  openUpdatePage(): void {
    void this.desktop?.updates.openPage();
  }

  private sendCurrent(): void {
    if (!this.activeChat || !this.textarea || !this.messenger) return;
    if (this.pendingAttachment) {
      void this.sendAttachmentMessage();
      return;
    }
    const text = this.textarea.value;
    if (!text.trim()) return;
    if (text.length > 4096) {
      toastError('Сообщение слишком длинное — максимум 4096 символов.');
      return;
    }
    this.stickToBottom = true;
    const message = this.messenger.sendText(this.activeChat, text, this.replyTo ?? undefined);
    if (!message) {
      this.stickToBottom = false;
      toastError('Не удалось отправить сообщение.');
      return;
    }
    this.textarea.value = '';
    this.store.setDraft(this.activeChat, '');
    this.store.saveDrafts();
    this.replyTo = null;
    this.renderReplyBar();
    this.updateSendState();
    this.autosize();
    if (this.store.settings.sound) playSound('send');
    requestAnimationFrame(() => this.scrollToBottom(false));
    this.focusComposer();
  }

  private saveDraftNow(): void {
    if (!this.activeChat || !this.textarea) return;
    this.store.setDraft(this.activeChat, this.textarea.value);
    this.store.saveDrafts();
  }

  private focusComposer(): void {
    if (!this.textarea) return;
    this.textarea.focus({ preventScroll: true });
    const length = this.textarea.value.length;
    this.textarea.setSelectionRange(length, length);
  }

  private toggleEmoji(): void {
    if (this.emojiEl) {
      this.closeEmoji();
      return;
    }
    if (!this.composerArea) return;
    const panel = buildEmojiPicker((emoji) => this.insertEmoji(emoji));
    this.emojiEl = panel;
    this.composerArea.append(panel);
    requestAnimationFrame(() => panel.classList.add('is-open'));
    window.setTimeout(() => document.addEventListener('pointerdown', this.handleEmojiOutside, true), 0);
  }

  private closeEmoji(): void {
    if (!this.emojiEl) return;
    document.removeEventListener('pointerdown', this.handleEmojiOutside, true);
    this.emojiEl.remove();
    this.emojiEl = null;
  }

  private handleEmojiOutside = (event: PointerEvent): void => {
    const target = event.target as Node;
    if (this.emojiEl?.contains(target)) return;
    if ((target as HTMLElement).closest('.composer__emoji')) return;
    this.closeEmoji();
  };

  private insertEmoji(emoji: string): void {
    if (!this.textarea) return;
    const textarea = this.textarea;
    const start = textarea.selectionStart ?? textarea.value.length;
    const end = textarea.selectionEnd ?? textarea.value.length;
    textarea.value = textarea.value.slice(0, start) + emoji + textarea.value.slice(end);
    const cursor = start + emoji.length;
    textarea.setSelectionRange(cursor, cursor);
    textarea.focus({ preventScroll: true });
    this.updateSendState();
    this.autosize();
    this.persistDraft();
  }

  // ----------------------------------------------------------------- panels

  private renderEmptyPane(): void {
    if (!this.els) return;
    this.messagesEl = null;
    this.chatEl = null;
    this.textarea = null;
    this.sendBtn = null;
    this.replyBar = null;
    this.composerArea = null;
    this.scrollBtn = null;
    this.headerName = null;
    this.headerStatus = null;
    this.headerAvatar = null;

    const identity = this.store.identity;
    const hasContacts = this.store.contacts.size > 0;
    const welcome = h(
      'div',
      { class: 'welcome' },
      h('div', { class: 'welcome__halo' }),
      brandMark(92, 'welcome__logo'),
      h('h1', { class: 'welcome__title', text: hasContacts ? 'Выберите чат' : `Привет, ${identity?.name ?? 'друг'}!` }),
      h(
        'p',
        { class: 'welcome__text' },
        hasContacts
          ? 'Слева — ваши разговоры. Или найдите кого-то нового по @username: Plexus работает без регистрации и серверов.'
          : 'Здесь пока тихо. Найдите друга по @username — и начните разговор, который останется только между вами.',
      ),
      h(
        'div',
        { class: 'welcome__actions' },
        h(
          'button',
          { class: 'btn btn--primary', type: 'button', onclick: () => openAddContactDialog(this) },
          h('span', { class: 'btn__icon', html: icon('search', 18) }),
          'Найти по @username',
        ),
      ),
      h(
        'div',
        { class: 'welcome__features' },
        h('span', { class: 'welcome__feature', html: icon('lock', 15) + '<span>Сквозное шифрование</span>' }),
        h('span', { class: 'welcome__feature', html: icon('users', 15) + '<span>Без аккаунтов</span>' }),
        h('span', { class: 'welcome__feature', html: icon('download', 15) + '<span>Без установки</span>' }),
      ),
    );
    this.els.chatPane.replaceChildren(welcome);
  }

  private openCreateGroupDialog(): void {
    const contacts = Array.from(this.store.contacts.values()).filter((item) => !item.group);
    const nameInput = h('input', {
      class: 'field__input',
      type: 'text',
      maxlength: 64,
      placeholder: 'Например, «Друзья»',
      'data-testid': 'group-name',
    });
    const selected = new Set<string>();
    const memberList = h('div', { class: 'group-picker' });
    if (!contacts.length) {
      memberList.append(
        h('p', { class: 'settings__note', text: 'Сначала добавьте хотя бы одного друга.' }),
      );
    } else {
      for (const contact of contacts) {
        const checkbox = h('input', {
          type: 'checkbox',
          class: 'group-picker__check',
          value: contact.pk,
          'data-testid': 'group-member',
        });
        checkbox.addEventListener('change', () => {
          if (checkbox.checked) selected.add(contact.pk);
          else selected.delete(contact.pk);
          submit.disabled = selected.size === 0 || !nameInput.value.trim();
        });
        memberList.append(
          h(
            'label',
            { class: 'group-picker__row' },
            checkbox,
            avatarEl(contact.name, contact.color, 'sm', false, contact.avatar),
            h(
              'span',
              { class: 'group-picker__text' },
              h('span', { class: 'group-picker__name', text: contact.name }),
              h('span', {
                class: 'group-picker__key',
                text: contact.username ? `@${contact.username}` : 'без @username',
              }),
            ),
          ),
        );
      }
    }
    const content = h(
      'div',
      { class: 'group-create' },
      h('span', { class: 'field__label', text: 'Название группы' }),
      h('div', { class: 'field' }, nameInput),
      h('span', { class: 'field__label', text: 'Участники' }),
      memberList,
    );
    const submit = h(
      'button',
      {
        class: 'btn btn--primary',
        type: 'button',
        disabled: true,
        'data-testid': 'group-submit',
        text: 'Создать группу',
      },
    );
    const dialog = openModal({
      title: 'Новая группа',
      subtitle: 'Выберите друзей — они получат приглашение.',
      content,
      footer: submit,
      wide: true,
    });
    nameInput.addEventListener('input', () => {
      submit.disabled = selected.size === 0 || !nameInput.value.trim();
    });
    submit.addEventListener('click', () => {
      const name = nameInput.value.trim();
      if (!name || !selected.size) return;
      const contact = this.messenger?.createGroup(name, Array.from(selected), 'violet');
      if (!contact) {
        toastError('Не удалось создать группу.');
        return;
      }
      dialog.close();
      this.openChat(contact.pk);
      toast('Группа создана');
      if (!this.coarsePointer) nameInput.blur();
    });
    nameInput.focus();
  }

  private openGroupDialog(contact: Contact): void {
    contact = this.store.getContact(contact.pk) ?? contact;
    const group = contact.group;
    if (!group) return;
    const members = group.members.map((pk) => {
      const known = this.store.getContact(pk);
      const profile = group.memberProfiles?.[pk];
      return {
        pk,
        name:
          profile?.name ||
          known?.name ||
          (pk === this.store.identity?.pk ? 'Вы' : 'Участник'),
        color: profile?.color || known?.color || 'blue',
        avatar: profile?.avatar || known?.avatar,
      };
    });
    const list = h('div', { class: 'group-info__members' });
    for (const member of members) {
      list.append(
        h(
          'div',
          { class: 'group-info__member' },
          avatarEl(member.name, member.color, 'sm', false, member.avatar),
          h('span', { class: 'group-info__name', text: member.name }),
        ),
      );
    }
    const isCreator = this.store.identity?.pk === group.createdBy;
    const content = h(
      'div',
      { class: 'group-info' },
      avatarEl(contact.name, contact.color, 'lg', false, contact.avatar),
      h('h3', { class: 'group-info__title', text: contact.name }),
      h('p', {
        class: 'group-info__meta',
        text: `${members.length} участников · сквозное шифрование группы`,
      }),
      group.description
        ? h('p', { class: 'group-info__description', text: group.description })
        : null,
      h('span', { class: 'field__label', text: 'Участники' }),
      list,
    );
    const leave = h(
      'button',
      {
        class: 'btn btn--danger',
        type: 'button',
        'data-testid': 'group-leave',
        text: 'Покинуть группу',
      },
    );
    const settings = isCreator
      ? h(
          'button',
          {
            class: 'btn btn--primary',
            type: 'button',
            'data-testid': 'group-settings',
            text: 'Настройки группы',
          },
          h('span', { class: 'btn__icon', html: icon('settings', 17) }),
        )
      : null;
    settings?.addEventListener('click', () => {
      dialog.close();
      this.openGroupSettingsDialog(contact);
    });
    const dialog = openModal({
      title: 'Группа',
      content,
      footer: h('div', { class: 'modal__foot-row' }, leave, settings),
    });
    leave.addEventListener('click', async () => {
      const confirmed = await confirmDialog({
        title: 'Покинуть группу?',
        message: `Вы выйдете из «${contact.name}». История останется только на этом устройстве.`,
        confirmLabel: 'Покинуть',
      });
      if (!confirmed) return;
      this.messenger?.leaveGroup(contact.pk);
      this.afterContactRemoved(contact.pk);
      dialog.close();
      toast('Вы покинули группу');
    });
  }

  private openGroupSettingsDialog(contact: Contact): void {
    contact = this.store.getContact(contact.pk) ?? contact;
    const group = contact.group;
    const self = this.store.identity;
    if (!group || !self || group.createdBy !== self.pk) return;
    const nameInput = h('input', {
      class: 'field__input',
      type: 'text',
      maxlength: 64,
      value: group.name,
      'aria-label': 'Название группы',
      'data-testid': 'group-settings-name',
    });
    const description = h('textarea', {
      class: 'field__input field__input--area',
      rows: 3,
      maxlength: 300,
      placeholder: 'Описание группы',
      'aria-label': 'Описание группы',
      'data-testid': 'group-settings-description',
      value: group.description || '',
    });
    let avatar = group.avatar || '';
    const preview = h('div', { class: 'settings__avatar-preview' });
    const renderPreview = (): void => {
      preview.replaceChildren(
        avatarEl(nameInput.value || group.name, group.color, 'lg', false, avatar || undefined),
      );
    };
    renderPreview();
    nameInput.addEventListener('input', renderPreview);
    const avatarInput = h('input', {
      type: 'file',
      accept: 'image/*',
      class: 'settings__avatar-input',
      tabindex: -1,
      'aria-hidden': 'true',
      'data-testid': 'group-settings-avatar-input',
    });
    const avatarPick = h(
      'button',
      { class: 'btn btn--secondary btn--sm', type: 'button' },
      'Фото',
    );
    avatarPick.addEventListener('click', () => avatarInput.click());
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
          avatar = canvas.toDataURL('image/jpeg', 0.7);
          renderPreview();
        } catch {
          if (token === avatarToken) toastError('Не удалось прочитать изображение.');
        } finally {
          bitmap?.close();
        }
      })();
    });

    const memberSet = new Set(group.members.filter((pk) => pk !== self.pk));
    const memberBox = h('div', { class: 'group-settings__members' });
    const renderMembers = (): void => {
      memberBox.replaceChildren();
      for (const pk of Array.from(memberSet)) {
        const known = this.store.getContact(pk);
        const profile = group.memberProfiles?.[pk];
        const memberName = profile?.name || known?.name || 'Участник';
        memberBox.append(
          h(
            'div',
            { class: 'group-settings__member' },
            avatarEl(
              memberName,
              profile?.color || known?.color || 'blue',
              'sm',
              false,
              profile?.avatar || known?.avatar,
            ),
            h('span', { class: 'group-settings__member-name', text: memberName }),
            h(
              'button',
              {
                class: 'icon-btn icon-btn--tiny',
                type: 'button',
                'aria-label': 'Убрать участника',
                onclick: () => {
                  memberSet.delete(pk);
                  renderMembers();
                },
              },
              h('span', { html: icon('close', 14) }),
            ),
          ),
        );
      }
      const addable = Array.from(this.store.contacts.values()).filter(
        (item) => !item.group && item.pk !== self.pk && !memberSet.has(item.pk),
      );
      if (addable.length && memberSet.size < 49) {
        memberBox.append(
          h('p', { class: 'field__label', text: 'Добавить участников' }),
          ...addable.map((item) =>
            h(
              'button',
              {
                class: 'group-settings__add',
                type: 'button',
                onclick: () => {
                  memberSet.add(item.pk);
                  renderMembers();
                },
              },
              avatarEl(item.name, item.color, 'sm', false, item.avatar),
              h('span', { text: item.name }),
              h('span', { class: 'group-settings__plus', html: icon('plus', 16) }),
            ),
          ),
        );
      }
    };
    renderMembers();

    const content = h(
      'div',
      { class: 'group-settings' },
      h(
        'div',
        { class: 'settings__profile' },
        h(
          'div',
          { class: 'settings__avatar-column' },
          preview,
          h('div', { class: 'settings__avatar-actions' }, avatarPick),
          avatarInput,
        ),
        h(
          'div',
          { class: 'settings__profile-fields' },
          h('label', { class: 'field__label', text: 'Название' }),
          h('div', { class: 'field' }, nameInput),
          h('label', { class: 'field__label', text: 'Описание' }),
          h('div', { class: 'field' }, description),
        ),
      ),
      h('span', { class: 'field__label', text: 'Участники' }),
      memberBox,
      h(
        'p',
        { class: 'settings__note' },
        'При добавлении или удалении участников ключ группы меняется: новые сообщения смогут читать только оставшиеся участники.',
      ),
    );
    const save = h(
      'button',
      {
        class: 'btn btn--primary',
        type: 'button',
        'data-testid': 'group-settings-save',
        text: 'Сохранить',
      },
    );
    const dialog = openModal({
      title: 'Настройки группы',
      content,
      footer: save,
      wide: true,
    });
    save.addEventListener('click', () => {
      const name = nameInput.value.trim();
      if (!name) {
        toastError('Введите название группы.');
        return;
      }
      const ok = this.messenger?.updateGroup(contact, {
        name,
        description: description.value,
        avatar,
        memberPks: Array.from(memberSet),
      });
      if (!ok) {
        toastError('Не удалось обновить группу.');
        return;
      }
      dialog.close();
      this.renderChatList();
      if (this.activeChat === contact.pk) this.updateChatHeader();
      toast('Группа обновлена', { tone: 'success', iconName: 'check' });
    });
  }

  private startCall(contact: Contact, media: 'audio' | 'video' = 'audio'): void {
    if (!this.messenger) return;
    if (!navigator.mediaDevices?.getUserMedia || typeof RTCPeerConnection === 'undefined') {
      toastError(
        'Звонки работают в Plexus.exe или по HTTPS. Локальный HTML-файл блокирует камеру и микрофон.',
      );
      return;
    }
    if (this.messenger.getCall()) {
      toast('Уже идёт звонок');
      return;
    }
    void this.messenger.startCall(contact.pk, media).then((started) => {
      if (!started && !this.messenger?.getCall()) {
        toastError('Не удалось начать звонок.');
      }
    });
  }

  private handleCallUpdate(snapshot: CallSnapshot | null): void {
    this.call = snapshot;
    if (!snapshot || snapshot.phase === 'ended') {
      const message = snapshot?.error;
      this.teardownCall();
      if (message && message !== 'Звонок завершён') {
        const hint = message.includes('Нет доступа')
          ? ' Проверьте разрешение камеры и микрофона для Plexus.'
          : '';
        toast(`${message}${hint}`, { tone: 'error' });
      }
      return;
    }
    const incoming = snapshot.phase === 'incoming';
    if (incoming && snapshot.id !== this.lastRungCallId) {
      this.lastRungCallId = snapshot.id;
      if (this.store.settings.sound) playSound('receive');
      if (document.hidden && this.store.settings.notifications) {
        const caller = this.store.getContact(snapshot.peer)?.name ?? 'Собеседник';
        this.showNotification(
          `Звонок от ${caller}`,
          snapshot.video ? 'Входящий видеозвонок' : 'Входящий аудиозвонок',
        );
      }
    }
    const currentIncoming = this.callEl?.dataset.layout === 'incoming';
    if (!this.callEl || this.callEl.dataset.callId !== snapshot.id || incoming !== currentIncoming) {
      this.buildCallOverlay(snapshot);
    } else {
      this.updateCallOverlay(snapshot);
    }
  }

  private buildCallOverlay(snapshot: CallSnapshot): void {
    this.teardownCall();
    this.call = snapshot;
    const contact = this.store.getContact(snapshot.peer);
    const name = contact?.name || 'Собеседник';
    const incoming = snapshot.phase === 'incoming';
    const overlay = h('div', {
      class: `call-overlay${incoming ? ' call-overlay--incoming' : ''}`,
      'data-testid': 'call-overlay',
      dataset: {
        callId: snapshot.id,
        phase: snapshot.phase,
        layout: incoming ? 'incoming' : 'active',
      },
    });
    if (incoming) {
      const accept = h(
        'button',
        {
          class: 'call-action call-action--accept',
          type: 'button',
          'aria-label': 'Принять',
          'data-testid': 'call-accept',
          onclick: () => void this.messenger?.acceptCall(),
        },
        h('span', { html: icon('phone', 24) }),
      );
      const reject = h(
        'button',
        {
          class: 'call-action call-action--reject',
          type: 'button',
          'aria-label': 'Отклонить',
          'data-testid': 'call-reject',
          onclick: () => this.messenger?.rejectCall(),
        },
        h('span', { html: icon('phone', 24) }),
      );
      overlay.append(
        h(
          'div',
          { class: 'call-incoming' },
          avatarEl(name, contact?.color || 'violet', 'lg', false, contact?.avatar),
          h('h2', { class: 'call-incoming__name', text: name }),
          h('p', {
            class: 'call-incoming__label',
            text: snapshot.video ? 'Входящий видеозвонок' : 'Входящий аудиозвонок',
          }),
          h('div', { class: 'call-incoming__actions' }, reject, accept),
        ),
      );
      document.body.append(overlay);
      this.callEl = overlay;
      return;
    }

    const remote = h('video', {
      class: 'call__remote',
      autoplay: true,
      playsinline: true,
      'data-testid': 'call-remote',
    });
    remote.muted = false;
    const local = h('video', {
      class: 'call__local',
      autoplay: true,
      playsinline: true,
      muted: true,
      'data-testid': 'call-local',
    });
    local.muted = true;
    const avatar = h('div', { class: 'call__avatar' }, avatarEl(name, contact?.color || 'violet', 'lg', false, contact?.avatar));
    const status = h('p', {
      class: 'call__status',
      'data-testid': 'call-status',
      text: snapshot.phase === 'outgoing' ? 'Вызываем…' : 'Соединяем…',
    });
    const timer = h('span', { class: 'call__timer', 'data-testid': 'call-timer' });
    const mute = h(
      'button',
      {
        class: `call-control${snapshot.muted ? ' is-active' : ''}`,
        type: 'button',
        'aria-label': 'Микрофон',
        'data-testid': 'call-mute',
        onclick: () => this.messenger?.toggleCallMute(),
      },
      h('span', { html: icon(snapshot.muted ? 'micoff' : 'mic', 22) }),
    );
    const camera = h(
      'button',
      {
        class: `call-control${snapshot.cameraOff ? ' is-active' : ''}`,
        type: 'button',
        'aria-label': 'Камера',
        'data-testid': 'call-camera',
        onclick: () => void this.messenger?.toggleCallCamera(),
      },
      h('span', { html: icon(snapshot.cameraOff ? 'videooff' : 'video', 22) }),
    );
    const screen = h(
      'button',
      {
        class: `call-control${snapshot.screenSharing ? ' is-active' : ''}`,
        type: 'button',
        'aria-label': 'Демонстрация экрана',
        'data-testid': 'call-screen',
        onclick: () => void this.messenger?.toggleScreenShare(),
      },
      h('span', { html: icon('screen', 22) }),
    );
    const end = h(
      'button',
      {
        class: 'call-control call-control--end',
        type: 'button',
        'aria-label': 'Завершить звонок',
        'data-testid': 'call-end',
        onclick: () => this.messenger?.endCall(),
      },
      h('span', { html: icon('phone', 22) }),
    );
    const mediaLabel = h('span', {
      class: 'call__kind',
      text: snapshot.video ? 'Видеозвонок' : 'Аудиозвонок',
    });
    overlay.append(
      h(
        'div',
        { class: 'call-stage' },
        remote,
        avatar,
        h(
          'div',
          { class: 'call-top' },
          h('span', { class: 'call-top__name', text: name }),
          h('span', { class: 'call-top__meta' }, mediaLabel, timer),
        ),
        h('div', { class: 'call-statusbox' }, status),
        local,
        h('div', { class: 'call-controls' }, mute, camera, screen, end),
      ),
    );
    document.body.append(overlay);
    this.callEl = overlay;
    this.updateCallOverlay(snapshot);
    this.callTimer = setInterval(() => this.updateCallClock(), 1000);
  }

  private updateCallOverlay(snapshot: CallSnapshot): void {
    const overlay = this.callEl;
    if (!overlay) return;
    this.call = snapshot;
    overlay.dataset.phase = snapshot.phase;
    overlay.dataset.video = snapshot.video ? '1' : '0';
    const remote = overlay.querySelector<HTMLVideoElement>('[data-testid="call-remote"]');
    const local = overlay.querySelector<HTMLVideoElement>('[data-testid="call-local"]');
    if (remote && remote.srcObject !== snapshot.remoteStream) {
      remote.srcObject = snapshot.remoteStream;
      this.playVideo(remote, false);
    }
    if (local && local.srcObject !== snapshot.localStream) {
      local.srcObject = snapshot.localStream;
      this.playVideo(local, true);
    }
    if (remote) {
      remote.classList.toggle('is-audio', !snapshot.video);
    }
    overlay.dataset.remoteVideo =
      snapshot.remoteStream && snapshot.remoteStream.getVideoTracks().length > 0 ? '1' : '0';
    if (local) {
      local.classList.toggle('is-hidden', !snapshot.video);
    }
    const status = overlay.querySelector('[data-testid="call-status"]');
    if (status) {
      status.textContent =
        snapshot.phase === 'active'
          ? 'В звонке'
          : snapshot.phase === 'outgoing'
            ? 'Вызываем…'
            : 'Соединяем…';
    }
    const mute = overlay.querySelector<HTMLElement>('[data-testid="call-mute"]');
    mute?.classList.toggle('is-active', snapshot.muted);
    const muteIcon = mute?.querySelector('span');
    if (muteIcon) muteIcon.innerHTML = icon(snapshot.muted ? 'micoff' : 'mic', 22);
    const camera = overlay.querySelector<HTMLElement>('[data-testid="call-camera"]');
    camera?.classList.toggle('is-active', snapshot.cameraOff);
    const cameraIcon = camera?.querySelector('span');
    if (cameraIcon) cameraIcon.innerHTML = icon(snapshot.cameraOff ? 'videooff' : 'video', 22);
    const screen = overlay.querySelector('[data-testid="call-screen"]');
    screen?.classList.toggle('is-active', snapshot.screenSharing);
    this.updateCallClock();
  }

  private playVideo(video: HTMLVideoElement, muted: boolean): void {
    video.autoplay = true;
    video.playsInline = true;
    video.muted = muted;
    const attempt = (): void => {
      void video.play().catch(() => {
        video.controls = true;
        const resume = (): void => {
          video.removeEventListener('click', resume);
          void video.play().catch(() => {});
        };
        video.addEventListener('click', resume);
      });
    };
    attempt();
    video.addEventListener('loadeddata', attempt, { once: true });
  }

  private updateCallClock(): void {
    const timer = this.callEl?.querySelector('[data-testid="call-timer"]');
    if (!timer || !this.call) return;
    if (this.call.phase === 'active' && this.call.startedAt) {
      const seconds = Math.max(0, Math.floor((Date.now() - this.call.startedAt) / 1000));
      timer.textContent = `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
    } else {
      timer.textContent = '';
    }
  }

  private teardownCall(): void {
    if (this.callTimer) clearInterval(this.callTimer);
    this.callTimer = null;
    this.callEl?.remove();
    this.callEl = null;
    this.call = null;
  }

  private startGroupCall(contact: Contact, media: 'audio' | 'video'): void {
    if (!this.messenger || !contact.group) return;
    if (!navigator.mediaDevices?.getUserMedia || typeof RTCPeerConnection === 'undefined') {
      toastError(
        'Групповые звонки работают в Plexus.exe или по HTTPS. Локальный HTML-файл блокирует микрофон.',
      );
      return;
    }
    if (contact.group.members.length > 6) {
      toastError('Групповой звонок — до 6 участников.');
      return;
    }
    if (this.messenger.getCall() || this.messenger.getGroupCall()) {
      toast('Уже идёт звонок');
      return;
    }
    void this.messenger.startGroupCall(contact, media).then((started) => {
      if (!started && !this.messenger?.getGroupCall()) {
        toastError('Не удалось начать групповой звонок.');
      }
    });
  }

  private handleGroupCallUpdate(snapshot: GroupCallSnapshot | null): void {
    this.groupCall = snapshot;
    if (!snapshot || snapshot.phase === 'ended') {
      const message = snapshot?.error;
      this.teardownGroupCall();
      if (message && message !== 'Звонок завершён' && message !== 'Вы вышли из звонка') {
        toast(message, { tone: 'error' });
      }
      return;
    }
    if (snapshot.phase === 'incoming' && snapshot.id !== this.lastRungGroupCallId) {
      this.lastRungGroupCallId = snapshot.id;
      if (this.store.settings.sound) playSound('receive');
      if (document.hidden && this.store.settings.notifications) {
        this.showNotification(
          `Групповой звонок: ${snapshot.groupName}`,
          snapshot.video ? 'Входящий видеозвонок' : 'Входящий аудиозвонок',
        );
      }
    }
    const incoming = snapshot.phase === 'incoming';
    const signature = snapshot.participants
      .map((participant) => `${participant.pk}:${participant.state}`)
      .join('|');
    if (
      !this.groupCallEl ||
      this.groupCallEl.dataset.callId !== snapshot.id ||
      this.groupCallEl.dataset.layout !== (incoming ? 'incoming' : 'active') ||
      this.groupCallEl.dataset.signature !== signature
    ) {
      this.buildGroupCallOverlay(snapshot);
    } else {
      this.updateGroupCallOverlay(snapshot);
    }
  }

  private buildGroupCallOverlay(snapshot: GroupCallSnapshot): void {
    if (this.groupCallTimer) clearInterval(this.groupCallTimer);
    this.groupCallTimer = null;
    this.groupCallEl?.remove();
    this.groupCall = snapshot;
    const incoming = snapshot.phase === 'incoming';
    const visibleCount =
      snapshot.participants.filter(
        (participant) => participant.state !== 'left' && participant.state !== 'declined',
      ).length + 1;
    const overlay = h('div', {
      class: `call-overlay${incoming ? ' call-overlay--incoming' : ''} group-call`,
      'data-testid': 'group-call-overlay',
      dataset: {
        callId: snapshot.id,
        phase: snapshot.phase,
        layout: incoming ? 'incoming' : 'active',
        signature: snapshot.participants.map((participant) => `${participant.pk}:${participant.state}`).join('|'),
      },
    });
    if (incoming) {
      const accept = h(
        'button',
        {
          class: 'call-action call-action--accept',
          type: 'button',
          'aria-label': 'Принять',
          'data-testid': 'group-call-accept',
          onclick: () => void this.messenger?.acceptGroupCall(),
        },
        h('span', { html: icon('phone', 24) }),
      );
      const reject = h(
        'button',
        {
          class: 'call-action call-action--reject',
          type: 'button',
          'aria-label': 'Отклонить',
          'data-testid': 'group-call-reject',
          onclick: () => this.messenger?.rejectGroupCall(),
        },
        h('span', { html: icon('phone', 24) }),
      );
      overlay.append(
        h(
          'div',
          { class: 'call-incoming' },
          avatarEl(snapshot.groupName, 'violet', 'lg'),
          h('h2', { class: 'call-incoming__name', text: snapshot.groupName }),
          h('p', {
            class: 'call-incoming__label',
            text: `${visibleCount} участника · ${snapshot.video ? 'видеозвонок' : 'аудиозвонок'}`,
          }),
          h('div', { class: 'call-incoming__actions' }, reject, accept),
        ),
      );
      document.body.append(overlay);
      this.groupCallEl = overlay;
      return;
    }

    const timer = h('span', { class: 'call__timer', 'data-testid': 'gcall-timer' });
    const top = h(
      'div',
      { class: 'group-call__top' },
      h('span', { class: 'call-top__name', text: snapshot.groupName }),
      h(
        'span',
        { class: 'call-top__meta' },
        h('span', {
          class: 'call__kind',
          text: `${visibleCount} участника · ${snapshot.video ? 'видео' : 'аудио'}`,
        }),
        timer,
      ),
    );
    const grid = h('div', { class: 'group-call__grid' });
    const localTile = h('div', { class: 'group-tile group-tile--local', 'data-testid': 'gcall-local' });
    for (const participant of snapshot.participants) {
      if (participant.state === 'left' || participant.state === 'declined') continue;
      const tile = h('div', {
        class: 'group-tile',
        'data-testid': 'gcall-participant',
        dataset: { peer: participant.pk },
      });
      tile.append(
        h('video', { class: 'group-tile__video', autoplay: true, playsinline: true }),
        h('div', { class: 'group-tile__avatar' }, avatarEl(participant.name, 'blue', 'lg')),
        h('div', { class: 'group-tile__meta' },
          h('span', { class: 'group-tile__name', text: participant.name }),
          h('span', {
            class: 'group-tile__state',
            text:
              participant.state === 'ringing'
                ? 'Звоним…'
                : participant.state === 'connecting'
                  ? 'Подключается…'
                  : participant.state === 'failed'
                    ? 'Нет связи'
                    : '',
          }),
        ),
      );
      grid.append(tile);
    }
    const mute = h(
      'button',
      {
        class: `call-control${snapshot.muted ? ' is-active' : ''}`,
        type: 'button',
        'aria-label': 'Микрофон',
        'data-testid': 'gcall-mute',
        onclick: () => this.messenger?.toggleGroupCallMute(),
      },
      h('span', { html: icon(snapshot.muted ? 'micoff' : 'mic', 22) }),
    );
    const camera = h(
      'button',
      {
        class: `call-control${snapshot.cameraOff ? ' is-active' : ''}`,
        type: 'button',
        'aria-label': 'Камера',
        'data-testid': 'gcall-camera',
        onclick: () => void this.messenger?.toggleGroupCallCamera(),
      },
      h('span', { html: icon(snapshot.cameraOff ? 'videooff' : 'video', 22) }),
    );
    const screen = h(
      'button',
      {
        class: `call-control${snapshot.screenSharing ? ' is-active' : ''}`,
        type: 'button',
        'aria-label': 'Демонстрация экрана',
        'data-testid': 'gcall-screen',
        onclick: () => void this.messenger?.toggleGroupCallScreenShare(),
      },
      h('span', { html: icon('screen', 22) }),
    );
    const end = h(
      'button',
      {
        class: 'call-control call-control--end',
        type: 'button',
        'aria-label': 'Покинуть звонок',
        'data-testid': 'gcall-end',
        onclick: () => this.messenger?.leaveGroupCall(),
      },
      h('span', { html: icon('phone', 22) }),
    );
    const status = h('p', {
      class: 'call__status group-call__status',
      'data-testid': 'group-call-status',
      text: snapshot.phase === 'outgoing' ? 'Собираем участников…' : 'Соединяем…',
    });
    overlay.append(
      top,
      status,
      grid,
      localTile,
      h('div', { class: 'call-controls' }, mute, camera, screen, end),
    );
    document.body.append(overlay);
    this.groupCallEl = overlay;
    this.updateGroupCallOverlay(snapshot);
    this.groupCallTimer = setInterval(() => this.updateGroupCallClock(), 1000);
  }

  private updateGroupCallOverlay(snapshot: GroupCallSnapshot): void {
    const overlay = this.groupCallEl;
    if (!overlay) return;
    this.groupCall = snapshot;
    overlay.dataset.phase = snapshot.phase;
    const localTile = overlay.querySelector<HTMLElement>('[data-testid="gcall-local"]');
    if (localTile) {
      let video = localTile.querySelector<HTMLVideoElement>('video');
      if (!video) {
        video = h('video', { class: 'group-tile__video', autoplay: true, playsinline: true, muted: true });
        localTile.append(
          video,
          h(
            'div',
            { class: 'group-tile__avatar' },
            avatarEl(
              this.store.identity?.name || 'Вы',
              this.store.identity?.color || 'violet',
              'lg',
              false,
              this.store.identity?.avatar,
            ),
          ),
          h('div', { class: 'group-tile__meta' }, h('span', { class: 'group-tile__name', text: 'Вы' })),
        );
        video.muted = true;
      }
      if (video.srcObject !== snapshot.localStream) {
        video.srcObject = snapshot.localStream;
        this.playVideo(video, true);
      }
      localTile.classList.toggle(
        'group-tile--video',
        Boolean(snapshot.localStream?.getVideoTracks().length),
      );
    }
    for (const participant of snapshot.participants) {
      const tile = overlay.querySelector<HTMLElement>(
        `[data-peer="${participant.pk}"]`,
      );
      if (!tile) continue;
      const video = tile.querySelector<HTMLVideoElement>('video');
      if (video && participant.stream) {
        if (video.srcObject !== participant.stream) {
          video.srcObject = participant.stream;
          this.playVideo(video, false);
        }
      }
      const hasVideo = Boolean(participant.stream?.getVideoTracks().length);
      tile.classList.toggle('group-tile--video', hasVideo);
      const state = tile.querySelector('.group-tile__state');
      if (state && participant.state === 'connected') state.textContent = '';
    }
    const status = overlay.querySelector('[data-testid="group-call-status"]');
    if (status) {
      if (snapshot.phase === 'active') status.textContent = '';
      else if (snapshot.phase === 'outgoing') status.textContent = 'Собираем участников…';
      else status.textContent = 'Соединяем…';
    }
    const mute = overlay.querySelector<HTMLElement>('[data-testid="gcall-mute"]');
    mute?.classList.toggle('is-active', snapshot.muted);
    const muteIcon = mute?.querySelector('span');
    if (muteIcon) muteIcon.innerHTML = icon(snapshot.muted ? 'micoff' : 'mic', 22);
    const camera = overlay.querySelector<HTMLElement>('[data-testid="gcall-camera"]');
    camera?.classList.toggle('is-active', snapshot.cameraOff);
    const cameraIcon = camera?.querySelector('span');
    if (cameraIcon) cameraIcon.innerHTML = icon(snapshot.cameraOff ? 'videooff' : 'video', 22);
    const screen = overlay.querySelector('[data-testid="gcall-screen"]');
    screen?.classList.toggle('is-active', snapshot.screenSharing);
    this.updateGroupCallClock();
  }

  private updateGroupCallClock(): void {
    const timer = this.groupCallEl?.querySelector('[data-testid="gcall-timer"]');
    if (!timer || !this.groupCall) return;
    if (this.groupCall.phase === 'active' && this.groupCall.startedAt) {
      const seconds = Math.max(0, Math.floor((Date.now() - this.groupCall.startedAt) / 1000));
      timer.textContent = `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
    } else {
      timer.textContent = '';
    }
  }

  private teardownGroupCall(): void {
    if (this.groupCallTimer) clearInterval(this.groupCallTimer);
    this.groupCallTimer = null;
    this.groupCallEl?.remove();
    this.groupCallEl = null;
    this.groupCall = null;
  }

  private openBurgerMenu(anchor: HTMLElement): void {
    const rect = anchor.getBoundingClientRect();
    const identity = this.store.identity;
    const header = identity
      ? h(
          'button',
          {
            class: 'popover__profile',
            type: 'button',
            onclick: () => {
              this.closePopover();
              openSettingsDialog(this);
            },
          },
          avatarEl(identity.name, identity.color, 'sm', false, identity.avatar),
          h(
            'span',
            { class: 'popover__profile-text' },
            h('span', { class: 'popover__profile-name', text: identity.name }),
            h('span', {
              class: 'popover__profile-key',
              text: identity.username ? `@${identity.username}` : 'Задать @username',
            }),
          ),
        )
      : null;

    const dark = document.documentElement.dataset.theme === 'dark';
    this.openMenu(
      [
        { label: 'Новая группа', iconName: 'users', onClick: () => this.openCreateGroupDialog() },
        { label: 'Найти по @username', iconName: 'search', onClick: () => openAddContactDialog(this) },
        { label: 'Настройки', iconName: 'settings', onClick: () => openSettingsDialog(this) },
        { separator: true },
        {
          label: dark ? 'Светлая тема' : 'Тёмная тема',
          iconName: dark ? 'sun' : 'moon',
          onClick: () => {
            const next: ThemeMode = dark ? 'light' : 'dark';
            this.store.setSettings({ theme: next });
            this.applyTheme();
          },
        },
        { separator: true },
        { label: 'О Plexus', iconName: 'info', onClick: () => openAboutDialog() },
      ],
      rect.left,
      rect.bottom + 8,
      header,
    );
  }

  private openChatMenu(anchor: HTMLElement, contact: Contact): void {
    const rect = anchor.getBoundingClientRect();
    const menuWidth = 220;
    if (contact.group) {
      this.openMenu(
        [
          {
            label: 'Участники',
            iconName: 'users',
            onClick: () => this.openGroupDialog(contact),
          },
          {
            label: 'Очистить историю',
            iconName: 'trash',
            onClick: async () => {
              const confirmed = await confirmDialog({
                title: 'Очистить историю?',
                message: `Все сообщения в группе «${contact.name}» будут удалены на этом устройстве.`,
                confirmLabel: 'Очистить',
              });
              if (confirmed) {
                this.messenger?.clearChat(contact.pk);
                toast('История очищена');
              }
            },
          },
          { separator: true },
          {
            label: 'Покинуть группу',
            iconName: 'trash',
            danger: true,
            onClick: async () => {
              const confirmed = await confirmDialog({
                title: 'Покинуть группу?',
                message: `Вы выйдете из «${contact.name}».`,
                confirmLabel: 'Покинуть',
              });
              if (!confirmed) return;
              this.messenger?.leaveGroup(contact.pk);
              this.afterContactRemoved(contact.pk);
              toast('Вы покинули группу');
            },
          },
        ],
        rect.right - menuWidth,
        rect.bottom + 8,
      );
      return;
    }
    this.openMenu(
      [
        { label: 'Профиль', iconName: 'users', onClick: () => openProfileDialog(this, contact) },
        {
          label: 'Очистить историю',
          iconName: 'trash',
          onClick: async () => {
            const confirmed = await confirmDialog({
              title: 'Очистить историю?',
              message: `Все сообщения в чате с «${contact.name}» будут удалены на этом устройстве.`,
              confirmLabel: 'Очистить',
            });
            if (confirmed) {
              this.messenger?.clearChat(contact.pk);
              toast('История очищена');
            }
          },
        },
        { separator: true },
        {
          label: 'Удалить чат',
          iconName: 'trash',
          danger: true,
          onClick: async () => {
            const confirmed = await confirmDialog({
              title: 'Удалить чат?',
              message: `Чат с «${contact.name}» и его история будут удалены на этом устройстве.`,
              confirmLabel: 'Удалить',
            });
            if (confirmed) {
              this.messenger?.removeContact(contact.pk);
              this.afterContactRemoved(contact.pk);
              toast('Чат удалён');
            }
          },
        },
      ],
      rect.right - menuWidth,
      rect.bottom + 8,
    );
  }

  private openMessageMenu(message: Message, x: number, y: number): void {
    if (!this.activeChat) return;
    const chatId = this.activeChat;
    const items: MenuItem[] = [
      { label: 'Ответить', iconName: 'reply', onClick: () => this.setReply(message) },
      {
        label: 'Копировать текст',
        iconName: 'copy',
        onClick: async () => {
          const ok = await copyText(message.text);
          if (ok) toast('Текст скопирован', { tone: 'success', iconName: 'check' });
          else toastError('Не удалось скопировать');
        },
      },
      { separator: true },
    ];
    const isGroup = Boolean(this.store.getContact(chatId)?.group);
    if (message.dir === 'out' && !isGroup) {
      items.push({
        label: 'Удалить у всех',
        iconName: 'trash',
        danger: true,
        onClick: async () => {
          const confirmed = await confirmDialog({
            title: 'Удалить у всех?',
            message: 'Сообщение исчезнет у вас и у собеседника.',
            confirmLabel: 'Удалить',
          });
          if (confirmed) {
            const last = this.store.getLastMessage(chatId)?.id === message.id;
            if (last || this.isNearBottom()) this.stickToBottom = true;
            this.messenger?.deleteForEveryone(chatId, [message.id]);
          }
        },
      });
    }
    items.push({
      label: 'Удалить у себя',
      iconName: 'trash',
      danger: true,
      onClick: () => {
        const last = this.store.getLastMessage(chatId)?.id === message.id;
        if (last || this.isNearBottom()) this.stickToBottom = true;
        this.messenger?.deleteLocal(chatId, [message.id]);
      },
    });
    this.openMenu(items, x, y);
  }

  private openMenu(items: MenuItem[], x: number, y: number, header?: Node | null): HTMLElement {
    this.closePopover();
    const menu = h('div', { class: 'popover', role: 'menu' });
    if (header) menu.append(header, h('div', { class: 'popover__sep' }));
    for (const item of items) {
      if (item.separator) {
        menu.append(h('div', { class: 'popover__sep' }));
        continue;
      }
      const button = h(
        'button',
        {
          class: `popover__item${item.danger ? ' is-danger' : ''}`,
          type: 'button',
          role: 'menuitem',
        },
        item.iconName ? h('span', { class: 'popover__icon', html: icon(item.iconName, 18) }) : null,
        h('span', { class: 'popover__label', text: item.label ?? '' }),
      );
      button.addEventListener('click', () => {
        this.closePopover();
        item.onClick?.();
      });
      menu.append(button);
    }
    document.body.append(menu);
    // Make the element measurable/visible before clamping it. The menu may
    // otherwise be laid out at the document's default static position.
    menu.classList.add('is-open');
    const anchorX = Number.isFinite(x) ? x : window.innerWidth / 2;
    const anchorY = Number.isFinite(y) ? y : window.innerHeight / 2;
    const position = (): void => {
      if (!menu.isConnected) return;
      const rect = menu.getBoundingClientRect();
      const left = Math.max(8, Math.min(anchorX, window.innerWidth - rect.width - 8));
      const top = Math.max(8, Math.min(anchorY, window.innerHeight - rect.height - 8));
      menu.style.left = `${left}px`;
      menu.style.top = `${top}px`;
    };
    position();
    requestAnimationFrame(position);
    this.popover = menu;
    window.setTimeout(() => document.addEventListener('pointerdown', this.handlePopoverOutside, true), 0);
    document.addEventListener('keydown', this.handlePopoverKey, true);
    return menu;
  }

  private closePopover(): void {
    if (!this.popover) return;
    document.removeEventListener('pointerdown', this.handlePopoverOutside, true);
    document.removeEventListener('keydown', this.handlePopoverKey, true);
    this.popover.remove();
    this.popover = null;
  }

  private handlePopoverOutside = (event: PointerEvent): void => {
    if (this.popover && !this.popover.contains(event.target as Node)) this.closePopover();
  };

  private handlePopoverKey = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') this.closePopover();
  };

  // ------------------------------------------------------------- networking

  private updateNetwork(): void {
    if (!this.els) return;
    const snapshot = this.messenger?.getConnection() ?? this.connection;
    this.connection = snapshot;
    const connected = snapshot.connected;
    const connecting = snapshot.connecting;
    this.els.netDot.className = `net-dot ${connected > 0 ? 'is-online' : connecting > 0 ? 'is-connecting' : 'is-offline'}`;
    this.els.netStatusText.textContent =
      connected > 0 ? `${pluralNodes(connected)} сети` : connecting > 0 ? 'Подключение к сети…' : 'Нет связи';
    this.els.netBar.hidden = connected > 0;
    if (connected === 0) {
      this.els.netBarText.textContent =
        connecting > 0
          ? 'Подключение к сети Plexus…'
          : 'Нет связи. Сообщения сохранятся и отправятся позже.';
      this.els.netBar.classList.toggle('is-connecting', connecting > 0);
      this.els.netBarSpinner.hidden = connecting === 0;
    }
  }

  private handleUpdate(update: AppUpdate): void {
    switch (update.type) {
      case 'messages': {
        if (this.activeChat === update.chatId && this.renderedChat === update.chatId) {
          const all = this.store.getMessages(update.chatId);
          const visible = all.slice(Math.max(0, all.length - this.visibleLimit));
          const structural =
            update.refresh === true ||
            visible.length !== this.renderedIds.size ||
            visible.some((message) => !this.renderedIds.has(message.id));
          if (structural) {
            this.renderMessages({ animate: true, rebuild: update.refresh === true });
          } else {
            // Status-only changes must not recreate video/audio elements:
            // replacing the DOM while a video is playing looks like flicker.
            this.refreshMessageStatuses(update.chatId);
          }
          this.updateChatHeader();
          this.renderReplyBar();
        }
        this.refreshChatListForMessage(update.chatId);
        this.updateTitle();
        break;
      }
      case 'contacts': {
        this.renderChatList();
        this.renderProfileChip();
        if (this.activeChat) this.updateChatHeader();
        break;
      }
      case 'unread': {
        if (update.chatId) this.refreshChatListForMessage(update.chatId);
        else this.renderChatList();
        this.updateTitle();
        break;
      }
      case 'connection': {
        this.updateNetwork();
        break;
      }
      case 'network': {
        this.updateNetwork();
        break;
      }
      case 'typing':
      case 'presence':
      case 'settings': {
        if (update.type === 'settings') this.applyTheme();
        this.renderChatList();
        if (this.activeChat) this.updateChatHeader();
        break;
      }
    }
  }

  private handleIncoming(notice: IncomingNotice): void {
    const isActive = this.activeChat === notice.chatId && !document.hidden;
    if (this.store.settings.sound) playSound('receive');
    if (isActive) return;
    this.updateTitle();
    if (document.hidden && this.store.settings.notifications) {
      this.showNotification(
        notice.contact.name,
        this.store.settings.messagePreviews ? notice.message.text : 'Новое сообщение',
      );
    }
  }

  private showNotification(title: string, body: string): void {
    if (this.desktop) {
      void this.desktop.notify(title, clampText(body, 160));
      return;
    }
    try {
      if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
      const notification = new Notification(title, {
        body: clampText(body, 140),
        silent: true,
        tag: `plexus-${title}`,
      });
      notification.onclick = () => {
        window.focus();
        notification.close();
      };
    } catch {
      /* notifications are not always available from file:// */
    }
  }

  async requestNotifications(): Promise<boolean> {
    if (this.desktop) return true;
    if (typeof Notification === 'undefined') return false;
    if (Notification.permission === 'granted') return true;
    if (Notification.permission === 'denied') return false;
    try {
      const permission = await Notification.requestPermission();
      return permission === 'granted';
    } catch {
      return false;
    }
  }

  private updateTitle(): void {
    const unread = this.store.getTotalUnread();
    document.title = unread > 0 ? `(${unread}) Plexus` : 'Plexus';
  }

  // ------------------------------------------------------------- appearance

  private mountWindowControls(): void {
    if (!this.desktop || document.querySelector('.window-controls')) return;
    const desktop = this.desktop;
    const maximize = h('button', {
      class: 'window-controls__btn',
      type: 'button',
      'aria-label': 'Развернуть',
      title: 'Развернуть',
    });
    const renderMaximize = (maximized: boolean): void => {
      maximize.innerHTML = icon(maximized ? 'winrestore' : 'winmax', 13);
      const label = maximized ? 'Восстановить' : 'Развернуть';
      maximize.title = label;
      maximize.setAttribute('aria-label', label);
    };
    maximize.addEventListener('click', () => {
      void desktop.window.toggleMaximize().then((value) => renderMaximize(Boolean(value)));
    });
    desktop.window.onMaximized(renderMaximize);
    void desktop.window.isMaximized().then(renderMaximize);

    const minimize = h(
      'button',
      {
        class: 'window-controls__btn',
        type: 'button',
        'aria-label': 'Свернуть',
        title: 'Свернуть',
        onclick: () => void desktop.window.minimize(),
      },
      h('span', { html: icon('winmin', 13) }),
    );
    const close = h(
      'button',
      {
        class: 'window-controls__btn window-controls__btn--close',
        type: 'button',
        'aria-label': 'Закрыть',
        title: 'Закрыть',
        onclick: () => void desktop.window.close(),
      },
      h('span', { html: icon('winclose', 13) }),
    );
    maximize.append(h('span', { html: icon('winmax', 13) }));
    document.body.append(h('div', { class: 'window-controls' }, minimize, maximize, close));
  }

  applyTheme(): void {
    const mode = this.store.settings.theme;
    const resolved: 'light' | 'dark' =
      mode === 'system' ? (this.mediaDark.matches ? 'dark' : 'light') : mode;
    const root = document.documentElement;
    root.dataset.theme = resolved;
    root.style.colorScheme = resolved;
    this.applyAppearance(resolved);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', resolved === 'dark' ? '#0f1120' : '#fffdf8');
  }

  private applyAppearance(resolved: 'light' | 'dark'): void {
    const settings = this.store.settings;
    const palette = ACCENT_PALETTES[settings.accent] ?? ACCENT_PALETTES.indigo;
    const rootStyle = document.documentElement.style;
    const accent = resolved === 'dark' ? palette.to : palette.from;
    const secondary = resolved === 'dark' ? palette.from : palette.to;
    rootStyle.setProperty('--accent', accent);
    rootStyle.setProperty('--accent-2', secondary);
    rootStyle.setProperty(
      '--accent-soft',
      hexToRgba(accent, resolved === 'dark' ? 0.18 : 0.12),
    );
    rootStyle.setProperty('--out-gradient', `linear-gradient(135deg, ${palette.from}, ${palette.to})`);
    const sizes = { small: '13.5px', normal: '14.5px', large: '15.5px' } as const;
    rootStyle.setProperty('--msg-size', sizes[settings.fontSize]);
    document.documentElement.dataset.density = settings.density;
    document.documentElement.dataset.wallpaper = settings.wallpaper;
    this.messenger?.scheduleSync();
  }

  // ------------------------------------------------------------------ misc

  private handleFocus = (): void => {
    this.messenger?.setVisible(true);
    if (this.activeChat) this.messenger?.markChatRead(this.activeChat);
  };

  private handleVisibility = (): void => {
    if (!document.hidden) {
      this.messenger?.setVisible(true);
      if (this.activeChat) this.messenger?.markChatRead(this.activeChat);
    } else {
      this.messenger?.setVisible(false);
    }
  };

  private handleGlobalKey = (event: KeyboardEvent): void => {
    if (hasOpenModal()) return;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      this.els.search.focus();
      this.els.search.select();
      return;
    }
    if (event.key === 'Escape') {
      if (this.emojiEl) {
        this.closeEmoji();
        return;
      }
      if (this.popover) {
        this.closePopover();
        return;
      }
      if (this.replyTo) {
        this.replyTo = null;
        this.renderReplyBar();
      }
    }
  };

  is2FAEnabled(): boolean {
    return Boolean(this.account?.protected);
  }

  async enable2FA(password: string, totpSecret: string, recoveryCode: string): Promise<void> {
    if (!this.store.identity?.sk) throw new Error('Нет активного ключа');
    const account = await enableProtection(this.store.identity, password, totpSecret, recoveryCode);
    this.store.persistSecret = false;
    if (!this.store.saveIdentity()) {
      // Keep the old plaintext key and explicitly roll the 2FA flag back
      // rather than claiming protection that is not actually active.
      resetProtection(account);
      this.store.persistSecret = true;
      this.account = loadAccount();
      throw new Error('Не удалось сохранить защищённый ключ');
    }
    this.account = account;
  }

  async disable2FA(password: string): Promise<void> {
    const account = this.account ?? loadAccount();
    if (!account) throw new Error('Аккаунт не найден');
    const sk = await disableProtection(account, password);
    if (!this.store.identity) throw new Error('Профиль не загружен');
    this.store.identity.sk = sk;
    this.store.persistSecret = true;
    if (!this.store.saveIdentity()) throw new Error('Не удалось сохранить ключ');
    this.account = loadAccount();
    this.store.persistSecret = !(this.account?.protected ?? false);
  }

  async logout(): Promise<void> {
    this.abortVoiceRecording();
    const account = this.account ?? loadAccount();
    this.store.saveDrafts();
    if (account?.protected) {
      this.store.persistSecret = false;
      if (!this.store.saveIdentity()) {
        this.store.persistSecret = true;
        throw new Error('Не удалось безопасно заблокировать ключ');
      }
      if (this.store.identity) this.store.identity.sk = '';
    }
    this.messenger?.shutdown();
    this.messenger = null;
    this.started = false;
    this.activeChat = null;
    this.renderedChat = null;
    wipeConversationKeys();
    closeAllModals();
    setLocked(true);
    this.account = loadAccount() ?? account;
    document.title = 'Plexus';
    this.renderAuth();
  }

  afterContactRemoved(pk: string): void {
    if (this.activeChat === pk) {
      this.abortVoiceRecording();
      this.activeChat = null;
      this.renderedChat = null;
      this.renderedIds.clear();
      this.els.shell.classList.remove('is-chat-open');
      removeStored('lastChat');
      this.renderEmptyPane();
    }
    this.renderChatList();
    this.updateTitle();
  }

  async resetAll(): Promise<void> {
    this.abortVoiceRecording();
    this.messenger?.shutdown();
    this.messenger = null;
    wipeConversationKeys();
    await clearMediaStore();
    this.store.resetAll();
    window.location.reload();
  }
}

