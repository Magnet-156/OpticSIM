import type {BeamCamera, BeamDrawGroup} from './beam-drawing.ts';
type Context = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
type CompiledGroup = BeamDrawGroup & {
  paths: {path: Path2D; width: number; dash: boolean}[];
  bounds: number[];
};
export function compileBeamDrawing(groups: BeamDrawGroup[]): CompiledGroup[] {
  return groups.map(g => {
    const paths = new Map<string, {path: Path2D; width: number; dash: boolean}>(),
      bounds = [Infinity, Infinity, -Infinity, -Infinity];
    for (const line of g.lines) {
      const key = `${line.width}:${line.dash}`;
      if (!paths.has(key)) paths.set(key, {path: new Path2D(), width: line.width, dash: line.dash});
      const p = paths.get(key)!.path;
      line.points.forEach(([x, y], i) => {
        if (i) p.lineTo(x, y);
        else p.moveTo(x, y);
        bounds[0] = Math.min(bounds[0], x);
        bounds[1] = Math.min(bounds[1], y);
        bounds[2] = Math.max(bounds[2], x);
        bounds[3] = Math.max(bounds[3], y);
      });
    }
    return {...g, paths: [...paths.values()], bounds};
  });
}
export function paintBeam(ctx: Context, scratch: Context, groups: CompiledGroup[], camera: BeamCamera) {
  const {width, height, dpr, matrix: m, clip} = camera,
    w = Math.max(1, Math.round(width * dpr)),
    h = Math.max(1, Math.round(height * dpr));
  if (ctx.canvas.width !== w || ctx.canvas.height !== h) {
    ctx.canvas.width = w;
    ctx.canvas.height = h;
  }
  const visible = groups.flatMap(g => {
    const b = g.bounds,
      left = Math.max(0, Math.floor((b[0] * m[0] + m[4] - 3) * dpr)),
      top = Math.max(0, Math.floor((b[3] * m[3] + m[5] - 3) * dpr)),
      right = Math.min(w, Math.ceil((b[2] * m[0] + m[4] + 3) * dpr)),
      bottom = Math.min(h, Math.ceil((b[1] * m[3] + m[5] + 3) * dpr));
    return right > left && bottom > top ? [{g, left, top, width: right - left, height: bottom - top}] : [];
  });
  // Safari flushes a source canvas before each copy. Keep the reusable source
  // only as large as the largest visible translucent group, not the viewport.
  let sw = 1,
    sh = 1;
  for (const v of visible)
    if (v.g.paths.length > 1 && v.g.alpha !== 1) {
      sw = Math.max(sw, v.width);
      sh = Math.max(sh, v.height);
    }
  if (scratch.canvas.width !== sw || scratch.canvas.height !== sh) {
    scratch.canvas.width = sw;
    scratch.canvas.height = sh;
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);
  ctx.save();
  ctx.beginPath();
  ctx.rect(...(clip as [number, number, number, number]));
  ctx.clip();
  const scale = Math.abs(m[0]);
  const stroke = (c: Context, g: CompiledGroup, left = 0, top = 0) => {
    c.setTransform(m[0] * dpr, 0, 0, m[3] * dpr, m[4] * dpr - left, m[5] * dpr - top);
    c.strokeStyle = g.color;
    c.lineCap = 'butt';
    c.lineJoin = 'round';
    for (const p of g.paths) {
      c.lineWidth = p.width / scale;
      c.setLineDash(p.dash ? [2 / scale, 2 / scale] : []);
      c.stroke(p.path);
    }
  };
  for (const {g, left, top, width: gw, height: gh} of visible) {
    ctx.globalAlpha = g.alpha;
    if (g.paths.length === 1 || g.alpha === 1) stroke(ctx, g);
    else {
      scratch.setTransform(1, 0, 0, 1, 0, 0);
      scratch.clearRect(0, 0, gw, gh);
      scratch.globalAlpha = 1;
      stroke(scratch, g, left, top);
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.drawImage(scratch.canvas, 0, 0, gw, gh, left, top, gw, gh);
    }
  }
  ctx.restore();
  ctx.globalAlpha = 1;
}
