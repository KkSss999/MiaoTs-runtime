/**
 * Pixel theme: the 16-color PICO-8 palette, block glyphs and reverse-video label chips.
 * Colors degrade to 256 colors without truecolor, and to plain text when NO_COLOR is set.
 */
import { getTerminalColorMode, rgbColor, styleText, type TextStyle } from '@earendil-works/pi-tui';

const mode = getTerminalColorMode();
export const noColor = Boolean(process.env.NO_COLOR);

const hex = (value: string) => {
  const n = Number.parseInt(value.slice(1), 16);
  return rgbColor((n >> 16) & 255, (n >> 8) & 255, n & 255);
};

/** PICO-8. */
const palette = {
  ink: hex('#000000'),
  navy: hex('#1d2b53'),
  plum: hex('#7e2553'),
  moss: hex('#008751'),
  rust: hex('#ab5236'),
  slate: hex('#5f574f'),
  silver: hex('#c2c3c7'),
  paper: hex('#fff1e8'),
  red: hex('#ff004d'),
  orange: hex('#ffa300'),
  yellow: hex('#ffec27'),
  green: hex('#00e436'),
  sky: hex('#29adff'),
  lavender: hex('#83769c'),
  pink: hex('#ff77a8'),
  peach: hex('#ffccaa'),
};
export type ColorName = keyof typeof palette;

const paint =
  (style: TextStyle) =>
  (text: string): string =>
    noColor ? text : styleText(text, style, mode);

export const fg = (name: ColorName) => paint({ fg: palette[name] });
export const bg = (name: ColorName) => paint({ bg: palette[name] });
export const bold = paint({ bold: true });
export const italic = paint({ italic: true });

/** A solid label, e.g. ` YOU `. Under NO_COLOR it falls back to brackets. */
export const chip = (text: string, back: ColorName, front: ColorName = 'ink') =>
  noColor ? `[${text}]` : paint({ bg: palette[back], fg: palette[front], bold: true })(` ${text} `);

export const c = {
  text: fg('paper'),
  muted: fg('silver'),
  dim: fg('lavender'),
  faint: fg('slate'),
  pink: fg('pink'),
  yellow: fg('yellow'),
  sky: fg('sky'),
  peach: fg('peach'),
  success: fg('green'),
  error: fg('red'),
  warning: fg('orange'),
};
export const accentBold = paint({ fg: palette.pink, bold: true });

/** Pixel spinner: one lit cell walking around a 2x2 block. */
export const spinnerFrames = ['▘', '▝', '▗', '▖'];

export const selectTheme = {
  selectedPrefix: (s: string) => c.yellow(s.replace('→', '▶')),
  selectedText: paint({ fg: palette.yellow, bold: true }),
  description: c.dim,
  scrollInfo: c.dim,
  noMatch: c.dim,
};

export const markdownTheme = {
  heading: paint({ fg: palette.yellow, bold: true }),
  link: c.sky,
  linkUrl: c.dim,
  code: c.peach,
  codeBlock: c.peach,
  codeBlockBorder: c.faint,
  quote: (s: string) => italic(c.muted(s)),
  quoteBorder: c.pink,
  hr: (s: string) => c.faint(s.replace(/─/g, '▪')),
  listBullet: c.pink,
  bold,
  italic,
  strikethrough: paint({ strikethrough: true }),
  underline: paint({ underline: true }),
};

/** The editor draws `─` rules; render them as a dotted pixel line. */
export const editorBorder = (color: ColorName) => (s: string) => fg(color)(s.replace(/─/g, '▪'));
