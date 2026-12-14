// Line chart on <canvas> in the style of the PVE rrd graphs: light grid,
// value labels on the left, clock labels below, filled areas.

const PALETTE = ['#115fa6', '#94ae0a', '#a61120', '#ff8809'];

function cssVar(el, name, fallback) {
  return getComputedStyle(el).getPropertyValue(name).trim() || fallback;
}

function niceStep(range, target) {
  const raw = range / target;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const n = raw / mag;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * mag;
}

function clock(t) {
  const d = new Date(t * 1000);
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}

function points(s) {
  return (s.data || []).map(p => (Array.isArray(p) ? { t: p[0], v: p[1] } : p))
    .filter(p => p.v != null && Number.isFinite(p.v));
}

/**
 * series: [{ name, color?, data: [{t, v}] | [[t, v]], fill? }]
 * opts:   { min = 0, max?, format = String, height? }
 * `max` fixes the top of the scale; otherwise it follows the data.
 */
export function drawLineChart(canvas, series, opts = {}) {
  const width = canvas.clientWidth || Number(canvas.getAttribute('width')) || 480;
  if (!canvas.dataset.height) canvas.dataset.height = String(opts.height || canvas.getAttribute('height') || 120);
  const height = Number(canvas.dataset.height);
  const dpr = window.devicePixelRatio || 1;

  const bw = Math.round(width * dpr), bh = Math.round(height * dpr);
  if (canvas.width !== bw) canvas.width = bw;
  if (canvas.height !== bh) canvas.height = bh;
  canvas.style.width = '100%';
  canvas.style.height = height + 'px';

  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);

  const fmt = opts.format || String;
  const grid = cssVar(canvas, '--x-border-light', '#dcdcdc');
  const axis = cssVar(canvas, '--x-border', '#c4c4c4');
  const text = cssVar(canvas, '--x-muted', '#7a7a7a');
  const font = cssVar(canvas, '--x-font', 'Arial, sans-serif');
  ctx.font = `10px ${font}`;

  const lines = series.map(s => ({ ...s, pts: points(s) }));
  const all = lines.flatMap(l => l.pts);

  const min = opts.min ?? 0;
  let max = opts.max;
  if (max == null) {
    max = all.length ? Math.max(...all.map(p => p.v)) : 1;
    if (max <= min) max = min + 1;
  }
  const step = niceStep(max - min, 4);
  const top = opts.max != null ? max : Math.ceil(max / step) * step;
  const ticks = [];
  for (let v = min; v <= top + step / 1000; v += step) ticks.push(v);

  const labels = ticks.map(fmt);
  const left = Math.ceil(Math.max(...labels.map(l => ctx.measureText(l).width))) + 10;
  const plot = { x: left, y: 6, w: width - left - 8, h: height - 6 - 18 };
  if (plot.w < 20 || plot.h < 20) return;

  const ys = v => plot.y + plot.h - ((v - min) / (top - min)) * plot.h;

  ctx.lineWidth = 1;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'right';
  ctx.fillStyle = text;
  ticks.forEach((v, i) => {
    const y = Math.round(ys(v)) + 0.5;
    ctx.strokeStyle = grid;
    ctx.beginPath();
    ctx.moveTo(plot.x, y);
    ctx.lineTo(plot.x + plot.w, y);
    ctx.stroke();
    ctx.fillText(labels[i], plot.x - 5, y);
  });

  ctx.strokeStyle = axis;
  ctx.beginPath();
  ctx.moveTo(plot.x + 0.5, plot.y);
  ctx.lineTo(plot.x + 0.5, plot.y + plot.h + 0.5);
  ctx.lineTo(plot.x + plot.w, plot.y + plot.h + 0.5);
  ctx.stroke();

  if (!all.length) {
    const msg = 'No data', cx = plot.x + plot.w / 2, cy = plot.y + plot.h / 2;
    ctx.textAlign = 'center';
    ctx.fillStyle = cssVar(canvas, '--x-panel-bg', '#fff');
    ctx.fillRect(cx - ctx.measureText(msg).width / 2 - 4, cy - 7, ctx.measureText(msg).width + 8, 14);
    ctx.fillStyle = text;
    ctx.fillText(msg, cx, cy);
    return;
  }

  const t0 = Math.min(...all.map(p => p.t));
  const t1 = Math.max(...all.map(p => p.t));
  const span = Math.max(t1 - t0, 1);
  const xs = t => plot.x + ((t - t0) / span) * plot.w;

  ctx.textBaseline = 'top';
  const slots = Math.max(2, Math.floor(plot.w / 70));
  for (let i = 0; i <= slots; i++) {
    const t = t0 + (span * i) / slots;
    const x = Math.round(xs(t)) + 0.5;
    if (i > 0) {
      ctx.strokeStyle = grid;
      ctx.beginPath();
      ctx.moveTo(x, plot.y);
      ctx.lineTo(x, plot.y + plot.h);
      ctx.stroke();
    }
    ctx.fillStyle = text;
    ctx.textAlign = i === 0 ? 'left' : i === slots ? 'right' : 'center';
    ctx.fillText(clock(t), x, plot.y + plot.h + 5);
  }

  ctx.save();
  ctx.beginPath();
  ctx.rect(plot.x, plot.y, plot.w, plot.h + 1);
  ctx.clip();
  lines.forEach((l, i) => {
    if (!l.pts.length) return;
    const color = l.color || PALETTE[i % PALETTE.length];
    const path = new Path2D();
    l.pts.forEach((p, j) => {
      const x = xs(p.t), y = ys(Math.min(Math.max(p.v, min), top));
      if (j) path.lineTo(x, y); else path.moveTo(x, y);
    });
    if (l.fill !== false) {
      const area = new Path2D(path);
      area.lineTo(xs(l.pts[l.pts.length - 1].t), plot.y + plot.h);
      area.lineTo(xs(l.pts[0].t), plot.y + plot.h);
      area.closePath();
      ctx.globalAlpha = lines.length > 1 ? 0.12 : 0.2;
      ctx.fillStyle = color;
      ctx.fill(area);
      ctx.globalAlpha = 1;
    }
    ctx.lineWidth = 1.25;
    ctx.lineJoin = 'round';
    ctx.strokeStyle = color;
    ctx.stroke(path);
  });
  ctx.restore();
}
