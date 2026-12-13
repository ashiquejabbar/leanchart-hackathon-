// Canvas 2D backend: replays a DisplayList. The only file that talks to CanvasRenderingContext2D.
import type { DisplayList } from '../core/scene/display-list.ts';
import { OP } from '../core/scene/display-list.ts';

const ALIGN: CanvasTextAlign[] = ['left', 'center', 'right'];
const BASE: CanvasTextBaseline[] = ['top', 'middle', 'bottom'];

function rr(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  r = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

export function drawDisplayList(ctx: CanvasRenderingContext2D, dl: DisplayList): void {
  const { ops, args, strs } = dl;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = 1;
  ctx.setLineDash([]);
  ctx.lineCap = 'butt';
  ctx.lineJoin = 'miter';
  let a = 0;
  for (let k = 0; k < dl.nOps; k++) {
    switch (ops[k]) {
      case OP.FILL: ctx.fillStyle = strs[args[a++]]; break;
      case OP.STROKE: ctx.strokeStyle = strs[args[a++]]; ctx.lineWidth = args[a++]; break;
      case OP.DASH: { const on = args[a++], off = args[a++]; ctx.setLineDash(on > 0 ? [on, off] : []); break; }
      case OP.ALPHA: ctx.globalAlpha = args[a++]; break;
      case OP.FONT: ctx.font = strs[args[a++]]; break;
      case OP.RECT: ctx.fillRect(args[a], args[a + 1], args[a + 2], args[a + 3]); a += 4; break;
      case OP.SRECT: ctx.strokeRect(args[a], args[a + 1], args[a + 2], args[a + 3]); a += 4; break;
      case OP.RRECT: rr(ctx, args[a], args[a + 1], args[a + 2], args[a + 3], args[a + 4]); ctx.fill(); a += 5; break;
      case OP.SRRECT: rr(ctx, args[a], args[a + 1], args[a + 2], args[a + 3], args[a + 4]); ctx.stroke(); a += 5; break;
      case OP.BEGIN: ctx.beginPath(); break;
      case OP.MOVE: ctx.moveTo(args[a], args[a + 1]); a += 2; break;
      case OP.LINE: ctx.lineTo(args[a], args[a + 1]); a += 2; break;
      case OP.CLOSE: ctx.closePath(); break;
      case OP.FILLP: ctx.fill(); break;
      case OP.STROKEP: ctx.stroke(); break;
      case OP.TEXT:
        ctx.textAlign = ALIGN[args[a + 3]]; ctx.textBaseline = BASE[args[a + 4]];
        ctx.fillText(strs[args[a]], args[a + 1], args[a + 2]); a += 5; break;
      case OP.CLIP: ctx.save(); ctx.beginPath(); ctx.rect(args[a], args[a + 1], args[a + 2], args[a + 3]); ctx.clip(); a += 4; break;
      case OP.UNCLIP: ctx.restore(); break;
      default: throw new Error('Unknown DisplayList op ' + ops[k]);
    }
  }
}
