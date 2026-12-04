import { describe, expect, it } from 'vitest';
import { parseMarkdown } from '../../src/ui/markdown';

describe('Telegram-style markdown', () => {
  it('parses bold, italic, underline, strike and spoiler', () => {
    expect(parseMarkdown('**жирный** *тоже* __подчёркнутый__ _курсив_ ~~зачёркнутый~~ ||секрет||')).toEqual([
      { type: 'bold', children: [{ type: 'text', text: 'жирный' }] },
      { type: 'text', text: ' ' },
      { type: 'bold', children: [{ type: 'text', text: 'тоже' }] },
      { type: 'text', text: ' ' },
      { type: 'underline', children: [{ type: 'text', text: 'подчёркнутый' }] },
      { type: 'text', text: ' ' },
      { type: 'italic', children: [{ type: 'text', text: 'курсив' }] },
      { type: 'text', text: ' ' },
      { type: 'strike', children: [{ type: 'text', text: 'зачёркнутый' }] },
      { type: 'text', text: ' ' },
      { type: 'spoiler', children: [{ type: 'text', text: 'секрет' }] },
    ]);
  });

  it('parses inline code and code blocks without formatting inside', () => {
    const nodes = parseMarkdown('`**не жирный**`\n```ts\nconst x = 1;\n```');
    expect(nodes[0]).toEqual({ type: 'code', text: '**не жирный**' });
    expect(nodes).toContainEqual({ type: 'codeblock', text: 'const x = 1;', lang: 'ts' });
  });

  it('parses safe links and rejects unsafe schemes', () => {
    const nodes = parseMarkdown('[Plexus](https://github.com/fixbt703-arch/Plexus)');
    expect(nodes[0]).toMatchObject({
      type: 'link',
      href: 'https://github.com/fixbt703-arch/Plexus',
    });
    expect(parseMarkdown('[опасно](javascript:alert(1))')[0]).toMatchObject({ type: 'text' });
  });

  it('supports nesting and keeps unclosed markers as text', () => {
    expect(parseMarkdown('**жирный _курсив_**')).toEqual([
      {
        type: 'bold',
        children: [
          { type: 'text', text: 'жирный ' },
          { type: 'italic', children: [{ type: 'text', text: 'курсив' }] },
        ],
      },
    ]);
    expect(parseMarkdown('**не закрыт')).toEqual([{ type: 'text', text: '**не закрыт' }]);
  });

  it('supports backslash escaping', () => {
    expect(parseMarkdown('\\*не жирный\\*')).toEqual([{ type: 'text', text: '*не жирный*' }]);
  });
});
