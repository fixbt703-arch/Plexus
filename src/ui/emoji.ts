import { h, loadJSON, saveJSON } from '../core/utils';

interface EmojiGroup {
  title: string;
  emojis: string[];
}

const group = (title: string, emojis: string): EmojiGroup => ({ title, emojis: emojis.trim().split(/\s+/) });

export const EMOJI_GROUPS: EmojiGroup[] = [
  group(
    'Смайлы',
    '😀 😃 😄 😁 😆 😅 😂 🤣 🙂 🙃 😉 😊 😇 🥰 😍 🤩 😘 😗 😚 😙 🥲 😋 😛 😜 🤪 😝 🤑 🤗 🤭 🤫 🤔 🤐 🤨 😐 😑 😶 😏 😒 🙄 😬 🤥 😌 😔 😪 🤤 😴 😷 🤒 🤕 🤢 🤮 🥵 🥶 🥴 😵 🤯 🤠 🥳 🥸 😎 🤓 🧐 😕 😟 🙁 ☹️ 😮 😯 😲 😳 🥺 😦 😧 😨 😰 😥 😢 😭 😱 😖 😣 😞 😓 😩 😫 🥱 😤 😡 😠 🤬 😈 👿 💀 💩 🤡 👹 👺 👻 👽 🤖',
  ),
  group(
    'Жесты',
    '👍 👎 👌 🤌 🤏 ✌️ 🤞 🤟 🤘 🤙 👈 👉 👆 👇 ☝️ ✋ 🤚 🖐️ 🖖 👋 🤝 🙏 ✍️ 💅 🤳 💪 🦾 🫶 👏 🙌 👐 🤲 🫡',
  ),
  group('Сердца', '❤️ 🧡 💛 💚 💙 💜 🖤 🤍 🤎 💔 ❣️ 💕 💞 💓 💗 💖 💘 💝 💟'),
  group(
    'Животные',
    '🐶 🐱 🐭 🐹 🐰 🦊 🐻 🐼 🐨 🐯 🦁 🐮 🐷 🐸 🐵 🙈 🙉 🙊 🐒 🐔 🐧 🐦 🐤 🦆 🦅 🦉 🦇 🐺 🐗 🐴 🦄 🐝 🦋 🐌 🐞 🐢 🐍 🦎 🐙 🦑 🦐 🦞 🦀 🐡 🐠 🐟 🐬 🐳 🐋 🦈',
  ),
  group(
    'Еда',
    '🍏 🍎 🍐 🍊 🍋 🍌 🍉 🍇 🍓 🫐 🍈 🍒 🍑 🥭 🍍 🥥 🥝 🍅 🥑 🥦 🥕 🌽 🌶️ 🫑 🥒 🥬 🥔 🍠 🥐 🍞 🥖 🥨 🧀 🥚 🍳 🥞 🧇 🥓 🍔 🍟 🍕 🌭 🥪 🌮 🌯 🥙 🧆 🥘 🍝 🍜 🍲 🍣 🍱 🍤 🍙 🍚 🍛 🍦 🍧 🍨 🍩 🍪 🎂 🍰 🧁 🍫 🍬 🍭 🍮 🍯 ☕️ 🍵 🧃 🥤 🍺 🍻 🥂 🍷 🥃',
  ),
  group(
    'Символы',
    '✨ ⭐️ 🌟 💫 ⚡️ 🔥 🎉 🎊 🎈 🎁 🏆 🥇 🎯 🚀 🛸 🌈 ☀️ 🌤️ ⛅️ 🌧️ ⛈️ ❄️ ☃️ 🌊 🍀 🌿 🌱 🌳 🌴 🌵 🌷 🌹 🌸 💐 🌻 🌼',
  ),
  group(
    'Предметы',
    '📱 💻 ⌨️ 🖥️ 🖨️ 📷 🎧 🎮 🕹️ 📚 ✏️ 📝 💡 🔑 🔒 🔓 📦 📮 ✉️ 💌 📅 ⏰ ⌛️ 🧭 🗺️',
  ),
];

const RECENT_KEY = 'emoji-recent';

export function recentEmojis(): string[] {
  const list = loadJSON<string[]>(RECENT_KEY, []);
  if (!Array.isArray(list)) return [];
  return list.filter((item) => typeof item === 'string').slice(0, 16);
}

export function rememberEmoji(emoji: string): void {
  const list = [emoji, ...recentEmojis().filter((item) => item !== emoji)].slice(0, 16);
  saveJSON(RECENT_KEY, list);
}

export function buildEmojiPicker(onPick: (emoji: string) => void): HTMLElement {
  const panel = h('div', { class: 'emoji-panel', role: 'dialog', 'aria-label': 'Эмодзи' });
  const scroll = h('div', { class: 'emoji-panel__scroll' });
  const recent = recentEmojis();

  const addGroup = (title: string, emojis: string[]): void => {
    if (!emojis.length) return;
    scroll.append(h('div', { class: 'emoji-group__title', text: title }));
    const grid = h('div', { class: 'emoji-grid' });
    for (const emoji of emojis) {
      grid.append(
        h(
          'button',
          {
            class: 'emoji',
            type: 'button',
            title: emoji,
            'aria-label': emoji,
            onclick: () => {
              rememberEmoji(emoji);
              onPick(emoji);
            },
          },
          emoji,
        ),
      );
    }
    scroll.append(grid);
  };

  addGroup('Недавние', recent);
  for (const groupItem of EMOJI_GROUPS) addGroup(groupItem.title, groupItem.emojis);
  panel.append(scroll);
  return panel;
}
