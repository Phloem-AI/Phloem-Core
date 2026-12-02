import { Markdown, type MarkdownTheme } from '@earendil-works/pi-tui'

const markdownTheme: MarkdownTheme = {
  heading: (text) => `\u001b[1;38;5;39m${text}\u001b[0m`,
  link: (text) => `\u001b[4;38;5;39m${text}\u001b[0m`,
  linkUrl: (text) => `\u001b[2m${text}\u001b[0m`,
  code: (text) => `\u001b[33m${text}\u001b[0m`,
  codeBlock: (text) => `\u001b[33m${text}\u001b[0m`,
  codeBlockBorder: (text) => `\u001b[2m${text}\u001b[0m`,
  quote: (text) => `\u001b[2m${text}\u001b[0m`,
  quoteBorder: (text) => `\u001b[2m${text}\u001b[0m`,
  hr: (text) => `\u001b[2m${text}\u001b[0m`,
  listBullet: (text) => `\u001b[38;5;39m${text}\u001b[0m`,
  bold: (text) => `\u001b[1m${text}\u001b[0m`,
  italic: (text) => `\u001b[3m${text}\u001b[0m`,
  strikethrough: (text) => `\u001b[9m${text}\u001b[0m`,
  underline: (text) => `\u001b[4m${text}\u001b[0m`,
}

export function createMarkdownComponent(text: string): Markdown {
  return new Markdown(text, 0, 0, markdownTheme)
}

export function renderMarkdown(text: string, width = process.stdout.columns ?? 80): string {
  return createMarkdownComponent(text).render(Math.max(1, width)).join('\n')
}
