import { Op, Align, Font } from './ops';
import { Profile } from '../profiles/types';
import { Bitmap, blit, emptyBitmap, fitWidth, fromRgba, getPixel, qrBitmap } from './bitmap';
import { barcodeBitmap } from './barcode1d';

/** Turns text ops into a page image for printers that only accept bitmaps (Star TSP100). */
export interface Rasterizer {
  render(ops: Op[], profile: Profile): Bitmap;
}

/** An anti-aliased page image: one byte per pixel, 0 = black (ink), 255 = white. */
export interface GrayImage {
  data: Uint8Array;
  width: number;
  height: number;
}

/** A rasterizer that can also render the same layout as grey pixels. */
export interface GrayRasterizer {
  /** Renders the layout at `scale` pixels per printer dot; the dot grid is unchanged. */
  renderGray(ops: Op[], profile: Profile, scale?: number): GrayImage;
}

interface Canvas2D {
  width: number;
  height: number;
  getContext(kind: '2d'): any;
}

export interface CanvasFactory {
  (width: number, height: number): Canvas2D;
}

const LINE_DOTS = 24;

interface State {
  align: Align;
  font: Font;
  w: number;
  h: number;
  bold: boolean;
  underline: 0 | 1 | 2;
  invert: boolean;
}

type Item =
  | { type: 'line'; text: string; state: State; y: number; height: number }
  | { type: 'bitmap'; bitmap: Bitmap; align: Align; y: number; height: number }
  | { type: 'gap'; y: number; height: number };

/**
 * Lays text out the way a line printer would (hard wrap at the column count, character cells of
 * dots/columns width, 24-dot lines, size multipliers), then paints it with a monospace font on a
 * canvas and thresholds to 1 bit. The canvas comes from `@napi-rs/canvas` or `canvas` unless a
 * factory is given; Electron hosts can pass a factory that wraps `document.createElement('canvas')`.
 */
export class CanvasRasterizer implements Rasterizer, GrayRasterizer {
  constructor(private readonly factory: CanvasFactory = loadCanvasFactory(), private readonly fontFamily = 'monospace') {}

  render(ops: Op[], profile: Profile): Bitmap {
    const width = profile.dots;
    const items = layout(ops, profile);
    const height = items.reduce((h, it) => Math.max(h, it.y + it.height), 0);
    if (height === 0) return emptyBitmap(width, 0);
    const canvas = this.factory(width, height);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = '#000';
    ctx.textBaseline = 'top';
    const page = emptyBitmap(width, height);
    for (const it of items) {
      if (it.type === 'gap') continue;
      if (it.type === 'bitmap') {
        blit(page, it.bitmap, bitmapX(it.align, width, it.bitmap.width), it.y);
        continue;
      }
      this.drawLine(ctx, it, profile, width, 1);
    }
    const img = ctx.getImageData(0, 0, width, height);
    const text = fromRgba(img.data, width, height, 170);
    for (let i = 0; i < page.bits.length; i++) page.bits[i] |= text.bits[i];
    return page;
  }

  /**
   * Renders the same layout as `render`, but at `scale` pixels per printer dot and as
   * anti-aliased 8-bit greyscale. The dot grid is unchanged, so the image is the same receipt
   * at a higher resolution - not a different layout.
   */
  renderGray(ops: Op[], profile: Profile, scale = 1): GrayImage {
    const width = profile.dots;
    const items = layout(ops, profile);
    const height = items.reduce((h, it) => Math.max(h, it.y + it.height), 0);
    const pixelWidth = width * scale;
    const pixelHeight = height * scale;
    if (height === 0) return { data: new Uint8Array(0), width: pixelWidth, height: 0 };
    const canvas = this.factory(pixelWidth, pixelHeight);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, pixelWidth, pixelHeight);
    ctx.fillStyle = '#000';
    ctx.textBaseline = 'top';
    for (const it of items) {
      if (it.type !== 'line') continue;
      this.drawLine(ctx, it, profile, width, scale);
    }
    const img = ctx.getImageData(0, 0, pixelWidth, pixelHeight);
    const data = new Uint8Array(pixelWidth * pixelHeight);
    for (let i = 0; i < data.length; i++) {
      const o = i * 4;
      data[i] = Math.round(0.299 * img.data[o] + 0.587 * img.data[o + 1] + 0.114 * img.data[o + 2]);
    }
    // Bitmaps go on last so black wins over text, matching render()'s `page.bits |= text.bits`.
    for (const it of items) {
      if (it.type !== 'bitmap') continue;
      const x = bitmapX(it.align, width, it.bitmap.width);
      for (let sy = 0; sy < it.bitmap.height; sy++) {
        const py = (it.y + sy) * scale;
        for (let sx = 0; sx < it.bitmap.width; sx++) {
          if (!getPixel(it.bitmap, sx, sy)) continue;
          const px = (x + sx) * scale;
          const x0 = px < 0 ? 0 : px;
          const x1 = px + scale > pixelWidth ? pixelWidth : px + scale;
          if (x1 <= x0) continue;
          for (let dy = 0; dy < scale; dy++) {
            const row = (py + dy) * pixelWidth;
            data.fill(0, row + x0, row + x1);
          }
        }
      }
    }
    return { data, width: pixelWidth, height: pixelHeight };
  }

  /**
   * Paints one laid-out text line. The layout maths stays in dot space; only the values handed to
   * the canvas are multiplied by `scale` (pixels per dot), so the dot grid never moves.
   */
  private drawLine(ctx: any, it: Extract<Item, { type: 'line' }>, profile: Profile, width: number, scale: number): void {
    const s = it.state;
    const cell = Math.floor(width / profile.columns[s.font]);
    const cwDots = cell * s.w;
    const chDots = LINE_DOTS * s.h;
    const textWidthDots = it.text.length * cwDots;
    const x0Dots = s.align === 'left' ? 0 : s.align === 'right' ? width - textWidthDots : Math.floor((width - textWidthDots) / 2);
    const cw = cwDots * scale;
    const ch = chDots * scale;
    const textWidth = textWidthDots * scale;
    const x0 = x0Dots * scale;
    if (s.invert) {
      ctx.fillStyle = '#000';
      ctx.fillRect(x0, it.y * scale, textWidth, ch);
      ctx.fillStyle = '#fff';
    } else {
      ctx.fillStyle = '#000';
    }
    const weight = s.bold ? 'bold ' : '';
    ctx.font = `${weight}100px ${this.fontFamily}`;
    const advance = (ctx.measureText('M').width || 60) / 100;
    const fontSizeDots = Math.floor(Math.min(cwDots / advance, chDots * 0.92));
    ctx.font = `${weight}${fontSizeDots * scale}px ${this.fontFamily}`;
    const glyphWidth = ctx.measureText('M').width;
    const scaleY = Math.max(1, (chDots * 0.92) / fontSizeDots);
    const baseline = (it.y + Math.floor((chDots - fontSizeDots * scaleY) / 2)) * scale;
    for (let i = 0; i < it.text.length; i++) {
      const chr = it.text[i];
      if (chr === ' ') continue;
      ctx.save();
      ctx.translate(x0 + i * cw + Math.floor((cw - glyphWidth) / 2), baseline);
      ctx.scale(1, scaleY);
      ctx.fillText(chr, 0, 0);
      ctx.restore();
    }
    if (s.underline) {
      const t = s.underline === 2 ? 2 : 1;
      ctx.fillRect(x0, it.y * scale + (chDots - t - 1) * scale, textWidth, t * scale);
    }
  }
}

/** Horizontal offset of a bitmap inside the page, honouring alignment. */
function bitmapX(align: Align, width: number, bitmapWidth: number): number {
  return align === 'left' ? 0 : align === 'right' ? width - bitmapWidth : Math.floor((width - bitmapWidth) / 2);
}

function layout(ops: Op[], profile: Profile): Item[] {
  const items: Item[] = [];
  let y = 0;
  const state: State = { align: 'left', font: 'a', w: 1, h: 1, bold: false, underline: 0, invert: false };
  let pending = '';
  const flushLine = (force: boolean) => {
    if (!pending && !force) return;
    // Cell width is fixed by the font; the print area is a printer concept and never narrows the PNG.
    const cell = Math.max(1, Math.floor(profile.dots / profile.columns[state.font]));
    const cols = Math.max(1, Math.floor(profile.dots / cell / state.w));
    const text = pending;
    pending = '';
    const parts: string[] = [];
    for (let i = 0; i < text.length; i += cols) parts.push(text.slice(i, i + cols));
    if (!parts.length) parts.push('');
    for (const p of parts) {
      const height = LINE_DOTS * state.h;
      items.push({ type: 'line', text: p, state: { ...state }, y, height });
      y += height;
    }
  };
  for (const op of ops) {
    switch (op.kind) {
      case 'text': {
        const lines = op.text.split('\n');
        for (let i = 0; i < lines.length; i++) {
          pending += lines[i];
          if (i < lines.length - 1) flushLine(true);
        }
        break;
      }
      case 'newline':
        for (let i = 0; i < op.count; i++) flushLine(true);
        break;
      case 'feed':
        flushLine(false);
        items.push({ type: 'gap', y, height: LINE_DOTS * op.lines });
        y += LINE_DOTS * op.lines;
        break;
      case 'align':
        flushLine(false);
        state.align = op.align;
        break;
      case 'font':
        flushLine(false);
        state.font = op.font;
        break;
      case 'printArea':
        // GS L / GS W move the printer's margins; the PNG always uses the full page width.
        flushLine(false);
        break;
      case 'size':
        flushLine(false);
        state.w = Math.max(1, Math.min(8, Math.floor(op.width)));
        state.h = Math.max(1, Math.min(8, Math.floor(op.height)));
        break;
      case 'style':
        flushLine(false);
        state.bold = !!op.style.bold;
        state.underline = op.style.underline ?? 0;
        state.invert = !!op.style.invert;
        break;
      case 'qr': {
        flushLine(false);
        const bm = qrBitmap(op.data, op.options);
        items.push({ type: 'bitmap', bitmap: bm, align: state.align, y, height: bm.height });
        y += bm.height;
        break;
      }
      case 'raster': {
        flushLine(false);
        const bm = fitWidth({ width: op.width, height: op.height, bits: op.bits }, Math.min(op.width, profile.dots), 'left');
        items.push({ type: 'bitmap', bitmap: bm, align: state.align, y, height: bm.height });
        y += bm.height;
        break;
      }
      case 'barcode': {
        flushLine(false);
        const bm = barcodeBitmap(op.type, op.data, op.options.width ?? 2, op.options.height ?? 80);
        items.push({ type: 'bitmap', bitmap: bm, align: state.align, y, height: bm.height });
        y += bm.height;
        const pos = op.options.position ?? 'below';
        if (pos === 'below' || pos === 'both') {
          pending = op.data;
          flushLine(true);
        }
        break;
      }
      case 'cut':
        flushLine(false);
        if (op.feed > 0) {
          items.push({ type: 'gap', y, height: LINE_DOTS * op.feed });
          y += LINE_DOTS * op.feed;
        }
        break;
      default:
        break;
    }
  }
  flushLine(false);
  return items;
}

export function loadCanvasFactory(): CanvasFactory {
  for (const name of ['@napi-rs/canvas', 'canvas']) {
    try {
      const mod = require(name);
      return (w, h) => mod.createCanvas(w, h);
    } catch {
      /* try the next */
    }
  }
  return () => {
    throw new Error('retail-print-kit: bitmap printers need a canvas; install @napi-rs/canvas or pass a CanvasFactory');
  };
}
