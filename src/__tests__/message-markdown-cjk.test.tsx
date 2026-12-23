import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MessageMarkdown } from '../components/MessageMarkdown';
import { MathMessageMarkdown } from '../components/markdown/MathMessageMarkdown';

describe.each([
  ['plain', MessageMarkdown],
  ['math', MathMessageMarkdown],
] as const)('CJK emphasis in %s messages', (kind, Markdown) => {
  const render = (content: string) => renderToStaticMarkup(<Markdown content={content} />);

  it('keeps the entire URL and four ordered steps together', () => {
    const html = render('### 操作步骤\n\n1. [控制台](https://example.org/v2/#/console)。\n2. [名称](#section)。\n3. 检查。\n4. 保存。' +
      (kind === 'math' ? '\n\n$x^2$' : ''));
    expect(html).toContain('href="https://example.org/v2/#/console"');
    expect(html).toContain('href="#section"');
    expect(html.match(/<ol\b/g)).toHaveLength(1);
    expect(html.match(/<li\b/g)).toHaveLength(4);
    expect(render('正文。## 标题')).toContain('<h2');
  });

  it.each([
    ['请看**重点。**然后继续', '重点。'],
    ['这是**「重要」**内容', '「重要」'],
    ['前**テスト。**後', 'テスト。'],
    ['이**단어(예)**는', '단어(예)'],
  ])('recognizes punctuation without adding spaces to %s', (source, label) => {
    const html = render(source);
    expect(html).toMatch(/<strong[^>]*>/);
    expect(html).toContain(label + '</strong>');
    expect(html.replace(/<[^>]*>/g, '')).toBe(source.replaceAll('**', ''));
  });

  it('reparses a streaming prefix and preserves GFM and math', () => {
    const prefix = '读*重点。';
    expect(render(prefix)).not.toContain('<em>');
    const html = render(prefix + '*后\n\n|列|计算|\n|---|---|\n|见**重点。**后|$x^2$|');
    expect(html).toContain('<em>重点。</em>后');
    expect(html).toContain('<table');
    expect(html).toContain('重点。</strong>后');
    if (kind === 'math') expect(html).toContain('class="katex"');
  });

  it('keeps escaped literals, code and an encoded download URL intact', () => {
    const url = 'https://example.invalid/files/a.txt?name=%41%2F&value=%2B';
    const html = render('\\*\\*文本。\\*\\*后 `请看**重点。**然后` [下载](' + url + ')');
    expect(html).not.toContain('<strong');
    expect(html).toContain('**文本。**后');
    expect(html).toContain('请看**重点。**然后</code>');
    expect(html).toContain('href="' + url.replace('&', '&amp;') + '"');
    expect(html).not.toContain('[object Object]');
  });
});
