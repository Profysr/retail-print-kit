const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const { CanvasRasterizer, OpBuilder, epsonTmT88, opsToPng, emptyBitmap, setPixel } = require('../dist');

const dots = epsonTmT88.dots;

test('grey PNG is 8-bit greyscale at scale pixels per dot', () => {
  const b = new OpBuilder(epsonTmT88).text('hello');
  const png = opsToPng(b.operations, epsonTmT88, undefined, { scale: 2 });
  assert.equal(png.readUInt32BE(16), dots * 2, 'width in pixels');
  assert.equal(png.readUInt32BE(20), 24 * 2, 'height in pixels');
  assert.equal(png[24], 8, 'bit depth');
  assert.equal(png[25], 0, 'colour type: greyscale');
});

test('default scale keeps the 1-bit PNG', () => {
  const b = new OpBuilder(epsonTmT88).text('hello');
  const png = opsToPng(b.operations, epsonTmT88);
  assert.equal(png.readUInt32BE(16), dots);
  assert.equal(png[24], 1, 'bit depth');
  assert.equal(png[25], 0, 'colour type');
});

test('grey pixels are ink 0, paper 255, with anti-aliased edges', () => {
  const gray = new CanvasRasterizer().renderGray([{ kind: 'text', text: 'X' }], epsonTmT88, 2);
  assert.equal(gray.width, dots * 2);
  assert.equal(gray.height, 24 * 2);
  assert.ok(gray.data.some((v) => v === 0), 'has ink');
  assert.ok(gray.data.some((v) => v === 255), 'has paper');
  assert.ok(gray.data.some((v) => v > 0 && v < 255), 'has anti-aliased edges');
});

test('scaling does not move the dot grid', () => {
  const r = new CanvasRasterizer();
  const ops = [{ kind: 'align', align: 'right' }, { kind: 'text', text: 'X' }];
  const one = r.render(ops, epsonTmT88);
  const two = r.renderGray(ops, epsonTmT88, 2);
  assert.equal(two.width, one.width * 2);
  assert.equal(two.height, one.height * 2);
  // Right-aligned text still ends at the page's right edge, not at a shrunken print area.
  const lastInk = (data, width, height) => {
    for (let y = 0; y < height; y++) {
      for (let x = width - 1; x >= 0; x--) {
        if (data[y * width + x] < 128) return { x, y };
      }
    }
    return null;
  };
  const ink = lastInk(two.data, two.width, two.height);
  assert.ok(ink, 'has ink');
  assert.ok(two.width - ink.x <= 2 * 12, `ink ends near the page edge, got x=${ink.x}`);
});

test('grey PNG round-trips the rendered pixels', () => {
  const gray = new CanvasRasterizer().renderGray([{ kind: 'text', text: 'hello' }], epsonTmT88, 2);
  const png = opsToPng([{ kind: 'text', text: 'hello' }], epsonTmT88, undefined, { scale: 2 });
  // Pull the IDAT payload back out and inflate it.
  let off = 8;
  const idat = [];
  let ihdr = null;
  while (off < png.length) {
    const len = png.readUInt32BE(off);
    const type = png.toString('ascii', off + 4, off + 8);
    const body = png.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') ihdr = body;
    if (type === 'IDAT') idat.push(body);
    off += 12 + len;
  }
  assert.equal(ihdr[8], 8, 'bit depth');
  assert.equal(ihdr[9], 0, 'colour type');
  const raw = zlib.inflateSync(Buffer.concat(idat));
  assert.equal(raw.length, (gray.width + 1) * gray.height, 'scanline bytes');
  for (let y = 0; y < gray.height; y++) {
    assert.equal(raw[y * (gray.width + 1)], 0, `filter byte on row ${y}`);
    for (let x = 0; x < gray.width; x++) {
      assert.equal(raw[y * (gray.width + 1) + 1 + x], gray.data[y * gray.width + x], `pixel ${x},${y}`);
    }
  }
});

test('bitmaps are drawn as solid ink', () => {
  const bm = emptyBitmap(4, 4);
  setPixel(bm, 0, 0, true);
  const gray = new CanvasRasterizer().renderGray([
    { kind: 'raster', width: 4, height: 4, bits: bm.bits },
  ], epsonTmT88, 2);
  assert.equal(gray.data[0], 0, 'top-left bitmap dot is ink');
  assert.equal(gray.data[1], 0, 'scaled block is ink');
  assert.equal(gray.data[gray.width], 0, 'second row of the scaled block is ink');
});
