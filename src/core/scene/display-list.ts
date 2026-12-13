// The portability seam (§8.2): a flat, struct-of-arrays stream of drawing commands.
// The core writes it; any 2D backend replays it (Canvas 2D here, Flutter CustomPainter later).
// Buffers are reused every frame and grow by doubling; nothing in here knows about the DOM.

export const OP = {
  FILL: 1,        // [strIdx color]
  STROKE: 2,      // [strIdx color, lineWidth]
  DASH: 3,        // [on, off]  (0,0 = solid)
  ALPHA: 4,       // [alpha]
  FONT: 5,        // [strIdx font]
  RECT: 6,        // [x, y, w, h]          fill rect
  SRECT: 7,       // [x, y, w, h]          stroke rect
  RRECT: 8,       // [x, y, w, h, radius]  fill rounded rect
  BEGIN: 9,       // []
  MOVE: 10,       // [x, y]
  LINE: 11,       // [x, y]
  CLOSE: 12,      // []
  FILLP: 13,      // []  fill current path
  STROKEP: 14,    // []  stroke current path
  TEXT: 15,       // [strIdx text, x, y, align(0 left,1 center,2 right), baseline(0 top,1 middle,2 bottom)]
  CLIP: 16,       // [x, y, w, h]
  UNCLIP: 17,     // []
  SRRECT: 18,     // [x, y, w, h, radius]  stroke rounded rect
} as const;

export type Op = (typeof OP)[keyof typeof OP];

export class DisplayList {
  ops = new Uint8Array(1024);
  args = new Float32Array(4096);
  strs: string[] = [];
  nOps = 0;
  nArgs = 0;
  #strIdx = new Map<string, number>();

  reset(): void { this.nOps = 0; this.nArgs = 0; this.strs.length = 0; this.#strIdx.clear(); }

  #op(op: number, argc: number): void {
    if (this.nOps + 1 > this.ops.length) { const a = new Uint8Array(this.ops.length * 2); a.set(this.ops); this.ops = a; }
    if (this.nArgs + argc > this.args.length) { const a = new Float32Array(Math.max(this.args.length * 2, this.nArgs + argc)); a.set(this.args); this.args = a; }
    this.ops[this.nOps++] = op;
  }
  #a(v: number): void { this.args[this.nArgs++] = v; }
  #s(str: string): number {
    let i = this.#strIdx.get(str);
    if (i === undefined) { i = this.strs.length; this.strs.push(str); this.#strIdx.set(str, i); }
    return i;
  }

  fill(color: string): void { this.#op(OP.FILL, 1); this.#a(this.#s(color)); }
  stroke(color: string, width: number): void { this.#op(OP.STROKE, 2); this.#a(this.#s(color)); this.#a(width); }
  dash(on: number, off: number): void { this.#op(OP.DASH, 2); this.#a(on); this.#a(off); }
  alpha(a: number): void { this.#op(OP.ALPHA, 1); this.#a(a); }
  font(f: string): void { this.#op(OP.FONT, 1); this.#a(this.#s(f)); }
  rect(x: number, y: number, w: number, h: number): void { this.#op(OP.RECT, 4); this.#a(x); this.#a(y); this.#a(w); this.#a(h); }
  srect(x: number, y: number, w: number, h: number): void { this.#op(OP.SRECT, 4); this.#a(x); this.#a(y); this.#a(w); this.#a(h); }
  rrect(x: number, y: number, w: number, h: number, r: number): void { this.#op(OP.RRECT, 5); this.#a(x); this.#a(y); this.#a(w); this.#a(h); this.#a(r); }
  srrect(x: number, y: number, w: number, h: number, r: number): void { this.#op(OP.SRRECT, 5); this.#a(x); this.#a(y); this.#a(w); this.#a(h); this.#a(r); }
  begin(): void { this.#op(OP.BEGIN, 0); }
  move(x: number, y: number): void { this.#op(OP.MOVE, 2); this.#a(x); this.#a(y); }
  line(x: number, y: number): void { this.#op(OP.LINE, 2); this.#a(x); this.#a(y); }
  close(): void { this.#op(OP.CLOSE, 0); }
  fillPath(): void { this.#op(OP.FILLP, 0); }
  strokePath(): void { this.#op(OP.STROKEP, 0); }
  text(str: string, x: number, y: number, align: 0 | 1 | 2, baseline: 0 | 1 | 2): void {
    this.#op(OP.TEXT, 5); this.#a(this.#s(str)); this.#a(x); this.#a(y); this.#a(align); this.#a(baseline);
  }
  clip(x: number, y: number, w: number, h: number): void { this.#op(OP.CLIP, 4); this.#a(x); this.#a(y); this.#a(w); this.#a(h); }
  unclip(): void { this.#op(OP.UNCLIP, 0); }

  /** Plain-data snapshot for golden tests and for shipping to another runtime. */
  toJSON(): { ops: number[]; args: number[]; strs: string[] } {
    return { ops: Array.from(this.ops.subarray(0, this.nOps)), args: Array.from(this.args.subarray(0, this.nArgs)), strs: [...this.strs] };
  }
}
