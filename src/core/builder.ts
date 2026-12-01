import { Op, Align, Font, BarcodeType, BarcodeOptions, QrOptions, StyleFlags } from './ops';
import { Profile } from '../profiles/types';
import { Bitmap, qrBitmap } from './bitmap';

export type EscposAlign = 'lt' | 'ct' | 'rt' | Align;
export type EscposStyle = 'normal' | 'b' | 'i' | 'u' | 'u2' | 'bi' | 'biu' | 'biu2' | 'bu' | 'bu2' | 'iu' | 'iu2';

export interface TableCell {
  text: string;
  align?: 'LEFT' | 'CENTER' | 'RIGHT';
  /** Fraction of the line (0..1) or an absolute column count when > 1. */
  width?: number;
  style?: EscposStyle;
  size?: [number, number];
}

export interface TableOptions {
  /** Line width in columns; defaults to the profile's columns for the current font. */
  width?: number;
  /** When false, long cells are cut instead of wrapped. Default true. */
  wrap?: boolean;
}

const ALIGN: Record<string, Align> = { lt: 'left', ct: 'center', rt: 'right', left: 'left', center: 'center', right: 'right' };

/**
 * Records print operations. Method names match the `escpos` package so a host can swap the
 * device without rewriting its receipt code. Nothing is sent from here; see `Printer`.
 */
export class OpBuilder {
  protected ops: Op[] = [];
  protected font: Font;

  constructor(public readonly profile: Profile) {
    this.font = profile.defaultFont ?? 'a';
  }

  /** A copy of the recorded ops. */
  get operations(): Op[] {
    return this.ops.slice();
  }

  append(ops: Op[]): this {
    for (const op of ops) this.ops.push(op);
    return this;
  }

  get columns(): number {
    return this.profile.columns[this.font];
  }

  push(op: Op): this {
    this.ops.push(op);
    return this;
  }

  raw(bytes: Uint8Array | number[]): this {
    return this.push({ kind: 'raw', bytes: Uint8Array.from(bytes) });
  }

  text(content: string): this {
    return this.push({ kind: 'text', text: `${content}\n` });
  }

  /** Text without a trailing line break. */
  print(content: string): this {
    return this.push({ kind: 'text', text: content });
  }

  newLine(count = 1): this {
    return this.push({ kind: 'newline', count });
  }

  feed(lines = 1): this {
    return this.push({ kind: 'feed', lines });
  }

  /** Sets horizontal alignment via ESC a: 'left' (0), 'center' (1), 'right' (2). */
  align(align: EscposAlign): this {
    const a = ALIGN[align];
    if (!a) throw new Error(`retail-print-kit: unknown align "${align}"`);
    return this.push({ kind: 'align', align: a });
  }

  /** Sets the horizontal print area (GS L / GS W). Called before text/barcode/image output. */
  setPrintArea({ leftMargin, width }: { leftMargin: number; width: number }): this {
    if (leftMargin < 0) throw new Error(`retail-print-kit: leftMargin must be >= 0, got ${leftMargin}`);
    if (width <= 0) throw new Error(`retail-print-kit: width must be > 0, got ${width}`);
    if (leftMargin + width > this.profile.dots) throw new Error(`retail-print-kit: leftMargin + width (${leftMargin + width}) exceeds printable dots (${this.profile.dots})`);
    return this.push({ kind: 'printArea', leftMargin, width });
  }

  setFont(font: Font): this {
    this.font = font;
    return this.push({ kind: 'font', font });
  }

  size(width: number, height: number): this {
    return this.push({ kind: 'size', width, height });
  }

  style(style: EscposStyle | StyleFlags): this {
    const flags = typeof style === 'string' ? parseStyle(style) : style;
    return this.push({ kind: 'style', style: flags });
  }

  lineSpace(dots: number | null = null): this {
    return this.push({ kind: 'lineSpacing', dots });
  }

  cut(partial = false, feed = 3): this {
    return this.push({ kind: 'cut', partial, feed });
  }

  cashdraw(pin: 2 | 5 = 2): this {
    return this.push({ kind: 'drawer', pin });
  }

  beep(times = 1, duration = 1): this {
    return this.push({ kind: 'beep', times, duration });
  }

  barcode(data: string, type: BarcodeType = 'CODE128', options: BarcodeOptions = {}): this {
    return this.push({ kind: 'barcode', data, type, options });
  }

  /** Native QR where the printer has one, otherwise a bitmap QR. */
  qr(data: string, options: QrOptions = {}): this {
    if (this.profile.features.nativeQr || this.profile.set === 'star-graphic') return this.push({ kind: 'qr', data, options });
    return this.image(qrBitmap(data, options));
  }

  image(bitmap: Bitmap): this {
    return this.push({ kind: 'raster', width: bitmap.width, height: bitmap.height, bits: bitmap.bits });
  }


  /** `escpos` name for a QR code; prints a native QR when the profile has one. */
  qrimage(data: string, options: QrOptions = {}): this {
    return this.qr(data, options);
  }

  drawLine(char = '-'): this {
    return this.text(char.repeat(this.columns));
  }

  tableCustom(cells: TableCell[], options: TableOptions = {}): this {
    const total = options.width ?? this.columns;
    const widths = cellWidths(cells, total);
    const wrap = options.wrap !== false;
    const lines = cells.map((c, i) => (wrap ? wrapText(c.text ?? '', widths[i]) : [String(c.text ?? '').slice(0, widths[i])]));
    const rows = Math.max(1, ...lines.map((l) => l.length));
    const styled = cells.some((c) => c.style && c.style !== 'normal');
    for (let r = 0; r < rows; r++) {
      const segs = cells.map((c, i) => pad(lines[i][r] ?? '', widths[i], c.align ?? 'LEFT'));
      if (!styled) {
        // Original single-op path: unstyled rows are byte- and op-identical to before.
        this.text(segs.join('').replace(/\s+$/, ''));
        continue;
      }
      // Trim only what the printer would drop: the row's trailing spaces.
      const end = segs.join('').replace(/\s+$/, '').length;
      let pos = 0;
      for (let i = 0; i < segs.length && pos < end; i++) {
        const seg = segs[i].slice(0, Math.max(0, end - pos));
        pos += segs[i].length;
        const s = cells[i].style;
        if (s && s !== 'normal') this.style(s);
        this.print(seg);
        if (s && s !== 'normal') this.style('normal');
      }
      this.text(''); // row terminator (text() appends "\n")
    }
    return this;
  }
}

/** `escpos` style letters: b bold, i italic, u underline, u2 double underline. */
export function parseStyle(style: EscposStyle): StyleFlags {
  if (style === 'normal') return { bold: false, underline: 0, italic: false, invert: false };
  const s = style.toLowerCase();
  return {
    bold: s.includes('b'),
    italic: s.includes('i'),
    underline: s.includes('u2') ? 2 : s.includes('u') ? 1 : 0,
    invert: false,
  };
}

function cellWidths(cells: TableCell[], total: number): number[] {
  const fixed = cells.map((c) => (c.width === undefined ? null : c.width > 1 ? Math.floor(c.width) : Math.floor(c.width * total)));
  const used = fixed.reduce<number>((n, w) => n + (w ?? 0), 0);
  const free = fixed.filter((w) => w === null).length;
  const each = free ? Math.floor(Math.max(0, total - used) / free) : 0;
  const widths = fixed.map((w) => (w === null ? each : w));
  const sum = widths.reduce((a, b) => a + b, 0);
  if (sum < total) widths[widths.length - 1] += total - sum;
  return widths;
}

function wrapText(text: string, width: number): string[] {
  if (width <= 0) return [''];
  const out: string[] = [];
  for (const para of String(text).split('\n')) {
    let line = '';
    for (const word of para.split(/\s+/)) {
      if (!word) continue;
      if (word.length > width) {
        if (line) out.push(line);
        line = '';
        for (let i = 0; i < word.length; i += width) out.push(word.slice(i, i + width));
        continue;
      }
      const next = line ? `${line} ${word}` : word;
      if (next.length > width) {
        out.push(line);
        line = word;
      } else {
        line = next;
      }
    }
    out.push(line);
  }
  return out.length ? out : [''];
}

function pad(text: string, width: number, align: 'LEFT' | 'CENTER' | 'RIGHT'): string {
  const t = text.slice(0, width);
  const gap = width - t.length;
  if (align === 'RIGHT') return ' '.repeat(gap) + t;
  if (align === 'CENTER') {
    const left = Math.floor(gap / 2);
    return ' '.repeat(left) + t + ' '.repeat(gap - left);
  }
  return t + ' '.repeat(gap);
}
