import { Op } from '../core/ops';
import { Profile } from '../profiles/types';
import { CanvasRasterizer, Rasterizer, GrayRasterizer } from '../core/rasterizer';
import { bitmapToPng, grayToPng } from './png';

export { bitmapToPng, grayToPng } from './png';
export { opsToHtml } from './html';
export type { HtmlPreviewOptions } from './html';

export interface PngOptions {
  /** Pixels per printer dot. Above 1 renders an anti-aliased 8-bit greyscale PNG instead of 1-bit. */
  scale?: number;
}

/** PNG of the ops as a bitmap printer would lay them out (needs a canvas, see CanvasRasterizer). */
export function opsToPng(
  ops: Op[],
  profile: Profile,
  rasterizer: Rasterizer = new CanvasRasterizer(),
  options: PngOptions = {},
): Uint8Array {
  const scale = options.scale ?? 1;
  const gray = (rasterizer as Partial<GrayRasterizer>).renderGray;
  if (scale > 1 && typeof gray === 'function') {
    return grayToPng(gray.call(rasterizer, ops, profile, scale));
  }
  return bitmapToPng(rasterizer.render(ops, profile));
}
