const test = require('node:test');
const assert = require('node:assert/strict');
const { encodeEscPos, epsonTmT88, epsonTmT20, render, Printer, opsToHtml, CanvasRasterizer } = require('../dist');

class MemoryTransport {
  constructor() { this.chunks = []; }
  async open() { this.opened = true; }
  async write(b) { this.chunks.push(Buffer.from(b)); }
  async close() { this.closed = true; }
  get bytes() { return Buffer.concat(this.chunks); }
}

const hex = (b) => Buffer.from(b).toString('hex');
const GS = 0x1d, ESC = 0x1b;

test('setPrintArea emits GS L and GS W with split low/high bytes', () => {
  const ops = [
    { kind: 'init' },
    { kind: 'printArea', leftMargin: 40, width: 432 },
    { kind: 'text', text: 'hello\n' },
  ];
  const h = hex(encodeEscPos(ops, epsonTmT88));
  // GS L nL nH : 40 = 0x28 low, 0 high
  assert.ok(h.includes('1d4c2800'), 'GS L low byte 40');
  // GS W nL nH : 432 = 0x01b0, low 0xb0, high 0x01
  assert.ok(h.includes('1d57b001'), 'GS W low byte 0xb0 high 0x01');
});

test('font emits ESC M 0 / 1 and align emits ESC a', () => {
  const ops = [
    { kind: 'font', font: 'a' },
    { kind: 'font', font: 'b' },
    { kind: 'align', align: 'left' },
    { kind: 'align', align: 'center' },
    { kind: 'align', align: 'right' },
  ];
  const h = hex(encodeEscPos(ops, epsonTmT88));
  assert.ok(h.includes('1b4d00'), 'ESC M 0 font a');
  assert.ok(h.includes('1b4d01'), 'ESC M 1 font b');
  assert.ok(h.includes('1b6100'), 'ESC a 0 left');
  assert.ok(h.includes('1b6101'), 'ESC a 1 center');
  assert.ok(h.includes('1b6102'), 'ESC a 2 right');
});

test('validation: negative leftMargin throws', () => {
  const p = new Printer(new MemoryTransport(), epsonTmT88, { initOnOpen: false });
  assert.throws(() => p.setPrintArea({ leftMargin: -1, width: 100 }), /leftMargin/);
});

test('validation: zero width throws', () => {
  const p = new Printer(new MemoryTransport(), epsonTmT88, { initOnOpen: false });
  assert.throws(() => p.setPrintArea({ leftMargin: 0, width: 0 }), /width/);
});

test('validation: width beyond dots throws', () => {
  const p = new Printer(new MemoryTransport(), epsonTmT88, { initOnOpen: false });
  assert.throws(() => p.setPrintArea({ leftMargin: 100, width: 500 }), /exceeds/);
  assert.throws(() => p.setPrintArea({ leftMargin: 500, width: 100 }), /exceeds/);
});

test('validation allows full-width area equal to dots', () => {
  const p = new Printer(new MemoryTransport(), epsonTmT88, { initOnOpen: false });
  p.setPrintArea({ leftMargin: 0, width: 576 });
  const h = hex(p.toBuffer());
  assert.ok(h.includes('1d574002'), 'width 576 = 0x0240');
});

test('existing templates emit no GS L / GS W when setPrintArea is unused', () => {
  const tpl = {
    name: 'r', version: 1,
    blocks: [
      { type: 'text', value: 'Hello', align: 'center', style: 'b' },
      { type: 'line' },
      { type: 'cut' },
    ],
  };
  const ops = render(tpl, {}, epsonTmT88);
  const h = hex(encodeEscPos(ops, epsonTmT88));
  assert.ok(!h.includes('1d4c'), 'no GS L');
  assert.ok(!h.includes('1d57'), 'no GS W');
});

test('profile defaultFont applies to text blocks without explicit font', () => {
  const profileB = { ...epsonTmT88, id: 'tm-t88-font-b', defaultFont: 'b' };
  const tpl = {
    name: 'r', version: 1,
    blocks: [
      { type: 'text', value: 'no explicit font' },
      { type: 'text', value: 'explicit a', font: 'a' },
      { type: 'text', value: 'explicit b', font: 'b' },
    ],
  };
  const ops = render(tpl, {}, profileB);
  const h = hex(encodeEscPos(ops, profileB));
  // block without font -> ESC M 1 (defaultFont b)
  const firstM = h.indexOf('1b4d');
  assert.equal(h.slice(firstM, firstM + 6), '1b4d01', 'first block uses defaultFont b -> ESC M 1');
  // explicit a -> ESC M 0
  assert.ok(h.includes('1b4d00'), 'explicit font a -> ESC M 0');
  // explicit b -> ESC M 1
  assert.ok(h.includes('1b4d01'), 'explicit font b -> ESC M 1');
});

test('default profile defaultFont a emits no font op for font-less blocks', () => {
  const tpl = {
    name: 'r', version: 1,
    blocks: [{ type: 'text', value: 'plain' }],
  };
  const ops = render(tpl, {}, epsonTmT88);
  const h = hex(encodeEscPos(ops, epsonTmT88));
  // Font A is the printer power-on font, so nothing is emitted and output is byte-identical to before.
  assert.ok(!h.includes('1b4d'), 'no ESC M for a font-less block');
  assert.equal(h, '706c61696e0a', 'only the text bytes');
});

test('backward compat: epsonTmT20 still defaults to font a', () => {
  const ops = render({ name: 'r', version: 1, blocks: [{ type: 'text', value: 'x' }] }, {}, epsonTmT20);
  const h = hex(encodeEscPos(ops, epsonTmT20));
  assert.ok(!h.includes('1b4d'), 'no ESC M emitted');
  assert.ok(!h.includes('1d4c'), 'no GS L');
  assert.ok(!h.includes('1d57'), 'no GS W');
});

test('backward compat: a host setFont() before render is not overridden', () => {
  const p = new Printer(new MemoryTransport(), epsonTmT88, { initOnOpen: false });
  p.setFont('b').render({ name: 'r', version: 1, blocks: [{ type: 'text', value: 'hello' }] });
  const h = hex(p.toBuffer());
  // ESC M 1 (font b) then the text - no ESC M 0 is injected by the template render.
  assert.equal(h, '1b4d01' + Buffer.from('hello\n').toString('hex'));
});

test('defaultFont b profile resets to font b after an explicit font block', () => {
  const profileB = { ...epsonTmT88, id: 'tm-t88-font-b', defaultFont: 'b' };
  const ops = render({
    name: 'r', version: 1,
    blocks: [
      { type: 'text', value: 'font a', font: 'a' },
      { type: 'text', value: 'back to b' },
    ],
  }, {}, profileB);
  const h = hex(encodeEscPos(ops, profileB));
  // profile default (ESC M 1), explicit a (ESC M 0), text, reset to default (ESC M 1), text
  assert.equal(
    h,
    '1b4d01' + '1b4d00' + Buffer.from('font a\n').toString('hex')
      + '1b4d01' + Buffer.from('back to b\n').toString('hex'),
  );
});

test('HTML preview shows the print area: left offset and narrower width', () => {
  const ops = [
    { kind: 'printArea', leftMargin: 40, width: 432 },
    { kind: 'text', text: 'x'.repeat(48) + '\n' },
  ];
  const html = opsToHtml(ops, epsonTmT88);
  // paper is 48 columns * 8 px = 384 px for 576 dots -> 0.6667 px per dot
  assert.ok(html.includes('margin-left:26.666666666666664px'), 'left margin of 40 dots');
  assert.ok(html.includes('width:288px'), 'print area width of 432 dots');
  // The column count still comes from the font, so the line is clipped by the area, not re-wrapped.
  assert.ok(html.includes('>' + 'x'.repeat(48) + '<'), 'line keeps the font column count');
});

test('HTML preview is unchanged when no print area is set', () => {
  const ops = [{ kind: 'text', text: 'hello\n' }];
  const html = opsToHtml(ops, epsonTmT88);
  const lineStyles = (html.match(/<div class="l"[^>]*>/g) || []).join('');
  assert.ok(!lineStyles.includes('margin-left'), 'no left offset');
  assert.ok(!lineStyles.includes('width:'), 'no area width');
  assert.ok(html.includes('>hello<'));
});

test('PNG preview ignores the print area (a printer-only concept)', () => {
  const raster = new CanvasRasterizer().render([
    { kind: 'printArea', leftMargin: 40, width: 432 },
    { kind: 'text', text: 'X' },
  ], epsonTmT88);
  const firstBlackDot = (y) => {
    for (let x = 0; x < raster.width; x++) {
      const i = y * raster.width + x;
      if ((raster.bits[Math.floor(i / 8)] >> (7 - (i % 8))) & 1) return x;
    }
    return -1;
  };
  // GS L / GS W move the printer's margins only; the PNG always uses the full 576-dot page,
  // so the 12-dot character cell starts at dot 0 instead of the 40-dot left margin.
  const dot = firstBlackDot(0);
  assert.ok(dot >= 0 && dot < 12, `text starts at the page edge, got dot ${dot}`);
});
