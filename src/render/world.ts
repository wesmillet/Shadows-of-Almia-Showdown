/**
 * Draws one frame of the match: ground, soft shadows, then every sprite and
 * decor item sorted by its ground point so things overlap correctly.
 */
import { DIR_VECTORS, lerp, dir8To4 } from '../core/math';
import type { Match } from '../sim/match';
import { CONFIG, MOVES, SPECIES, bodyRadius, drawScale, monScale, typeColor } from '../sim/data';
import { ORBIT_THROW_SECONDS } from '../sim/battle';
import { EVOLVE_SECONDS, EVOLVE_SWAP, FORM_SECONDS, FORM_SWAP } from '../sim/evolution';
import type { Mon, Trainer } from '../sim/entities';
import type { RangerSprites } from '../sprites/rangerSprite';
import type { FrameRect } from '../sprites/pokemonSprite';
import type { View } from './view';
import { uiFont } from '../ui/screens';
import type { DecorItem, GroundRenderer } from '../ground/types';

interface Drawable {
  y: number;
  draw: () => void;
}

export interface WorldRenderOptions {
  alpha: number;
  rangers: RangerSprites;
  /** Extra ground-layer drawing (telegraphs, items) between the ground and the sprites. */
  groundOverlay?: (view: View) => void;
  /** Extra depth-sorted drawables (VFX, balls). */
  extra?: Drawable[];
}

export function monPos(m: Mon, alpha: number): { x: number; y: number } {
  return { x: lerp(m.px, m.x, alpha), y: lerp(m.py, m.y, alpha) };
}

export function trainerPos(t: Trainer, alpha: number): { x: number; y: number } {
  return { x: lerp(t.px, t.x, alpha), y: lerp(t.py, t.y, alpha) };
}

/** Pokémon built into the ground they stand on cast no shadow: Sandygast and Palossand (sand
 * castles), Diglett and Dugtrio (only their heads out of the earth). */
const GROUNDED = new Set(['0769', '0770', '0050', '0051']);

/** Flat oval drop shadow on the pixel grid (no gradient). */
export function drawSoftShadow(view: View, sx: number, sy: number, radiusTiles: number, alpha = 0.28): void {
  const ctx = view.ctx;
  const s = view.spriteScale;
  const rx = Math.max(s, Math.round((radiusTiles * view.pxPerTile) / s) * s);
  const ry = Math.max(s, Math.round(rx * 0.45 / s) * s);
  const cx = Math.round(sx / s) * s;
  const cy = Math.round(sy / s) * s;
  ctx.save();
  ctx.fillStyle = `rgba(10,6,20,${alpha})`;
  // Stepped ellipse: rows of whole pixels.
  for (let yy = -ry; yy < ry; yy += s) {
    const k = Math.sqrt(Math.max(0, 1 - ((yy + s / 2) / ry) ** 2));
    const half = Math.round((rx * k) / s) * s;
    if (half <= 0) continue;
    ctx.fillRect(cx - half, cy + yy, half * 2, s);
  }
  ctx.restore();
}

/** `at`: draw it at this screen point instead of its own (a mount under its rider). */
export function drawMon(view: View, m: Mon, alpha: number, lift = 0, scaleMul = 1, at: { x: number; y: number } | null = null): void {
  const ctx = view.ctx;
  const p = at ? null : monPos(m, alpha);
  const sx = at ? Math.round(at.x) : Math.round(view.toScreenX((p as { x: number }).x));
  const sy = at ? Math.round(at.y) : Math.round(view.toScreenY((p as { y: number }).y));
  const vis = m.visual;
  if (vis.alpha <= 0.01 || vis.scale <= 0.01) return;
  // It is the meteor for now (a move's fromUser sky drop): the fireball is drawn in its place.
  if ((hiddenUntil.get(m.id) ?? 0) > worldTime) return;
  // Drawn at canonical size against the trainers (see drawScale): screen pixels per sprite pixel.
  const s = view.spriteScale * vis.scale * monScale(m) * scaleMul;
  // Alphas shed red embers: half rise behind the body, half in front (drawn after the sprite).
  const embers = m.alpha && !m.fainted && vis.alpha > 0.5;
  if (embers) drawEmbers(ctx, m, sx, sy, s, 0);
  // Sprites shrunk below one screen pixel per art pixel are filtered rather than decimated.
  ctx.imageSmoothingEnabled = s < 1;
  ctx.imageSmoothingQuality = 'high';
  // Mid-dodge the sprite goes see-through, so the dash reads at a glance.
  const ghost = !!m.dodge && m.dodge.safe > 0;
  const tween = vis.scale < 1 || vis.alpha < 1 || vis.flash > 0 || ghost;
  if (tween) {
    ctx.save();
    ctx.globalAlpha = vis.alpha * (ghost ? 0.55 : 1);
  }
  const f = m.anim.current();
  const dx = sx - (f.w * s) / 2;
  // Shrink toward the ground point so the Pokémon is pulled into the ball from its feet; a leap lifts it on an arc.
  const leapLift = m.leap ? m.leap.h * Math.sin(Math.PI * Math.min(1, m.leap.t / m.leap.dur)) * view.pxPerTile : 0;
  const dy = sy - (f.h * s) / 2 - (1 - vis.scale) * f.h * view.spriteScale * monScale(m) * scaleMul * 0.15 - leapLift - lift * view.pxPerTile;
  const orbit = !!m.species.orbit && !m.fainted;
  if (orbit) drawOrbit(view, m, sx, sy, s, 0);
  // Afterimages: a phantom's always, and a dashing move's (MoveDef.afterimage) while it dashes.
  const dashing = (!!m.lunge && !!m.casting && !!MOVES.get(m.casting.moveId)?.afterimage) || !!m.dashOn;
  if ((m.species.phantom || dashing) && !at && !m.fainted) drawPhantom(view, m, p as { x: number; y: number }, f, s, sy - dy);
  if (m.shadow) {
    // Shadow Lugia (its own Shadow sprites): a pulsing black aura with a violet rim.
    const pulse = 0.75 + 0.25 * Math.sin(m.anim.time * 3 + m.id);
    ctx.save();
    ctx.shadowColor = 'rgba(150,60,255,0.9)';
    ctx.shadowBlur = 26 * view.baseScale * pulse;
    ctx.drawImage(f.image, f.sx, f.sy, f.w, f.h, dx, dy, f.w * s, f.h * s);
    ctx.shadowColor = 'rgba(0,0,0,1)';
    ctx.shadowBlur = 16 * view.baseScale * pulse;
    ctx.drawImage(f.image, f.sx, f.sy, f.w, f.h, dx, dy, f.w * s, f.h * s);
    ctx.restore();
    ctx.drawImage(f.image, f.sx, f.sy, f.w, f.h, dx, dy, f.w * s, f.h * s);
  } else {
    if (m.aura || m.alpha) {
      // A purple glow for Pokémon under the darkness, a red one for Alphas.
      ctx.save();
      ctx.shadowColor = m.alpha && !m.aura ? 'rgba(255,60,70,0.9)' : 'rgba(150,60,255,0.95)';
      ctx.shadowBlur = 14 * view.baseScale;
      ctx.drawImage(f.image, f.sx, f.sy, f.w, f.h, dx, dy, f.w * s, f.h * s);
      ctx.restore();
    }
    ctx.drawImage(f.image, f.sx, f.sy, f.w, f.h, dx, dy, f.w * s, f.h * s);
  }
  if (embers) drawEmbers(ctx, m, sx, sy, s, 1);
  if (orbit) drawOrbit(view, m, sx, sy, s, 1);
  if (m.shiny && !m.fainted) drawSparkle(ctx, m.id, dx, dy, f.w * s, f.h * s, view.baseScale);
  if (m.flash > 0 && !m.fainted) {
    // Two-frame white flash: draw the frame again through a white tint.
    ctx.save();
    ctx.globalCompositeOperation = 'source-atop';
    ctx.globalAlpha = 0.0;
    ctx.restore();
    const c = flashCanvas(f.image, f.sx, f.sy, f.w, f.h);
    ctx.drawImage(c, dx, dy, f.w * s, f.h * s);
  }
  if (m.status === 'freeze') {
    // Frozen: an icy glaze over the held pose.
    const c = flashCanvas(f.image, f.sx, f.sy, f.w, f.h);
    ctx.save();
    ctx.globalAlpha = 0.5 * vis.alpha;
    ctx.drawImage(tint(c, '#9fe6ff'), dx, dy, f.w * s, f.h * s);
    ctx.restore();
  }
  if (vis.flash > 0) {
    const c = flashCanvas(f.image, f.sx, f.sy, f.w, f.h);
    ctx.save();
    ctx.globalAlpha = vis.alpha * vis.flash;
    ctx.drawImage(tint(c, '#ff3b3b'), dx, dy, f.w * s, f.h * s);
    ctx.restore();
  }
  if (m.evolving) {
    // Evolution: the body glows white, brighter and faster toward the swap, then fades.
    const e = m.evolving;
    const swap = e.form ? FORM_SWAP : EVOLVE_SWAP;
    const end = e.form ? FORM_SECONDS : EVOLVE_SECONDS;
    const k = e.t < swap ? (e.t / swap) * (0.65 + 0.35 * Math.sin(e.t * (8 + 14 * (e.t / swap))))
      : Math.max(0, 1 - (e.t - swap) / (end - swap));
    const c = flashCanvas(f.image, f.sx, f.sy, f.w, f.h);
    ctx.save();
    ctx.globalAlpha = Math.max(0, Math.min(1, k));
    // A limited form change glows in its new types' colours, sweeping from one to the other.
    if (e.form) ctx.drawImage(tint(c, formGlow(e.to, e.t)), dx, dy, f.w * s, f.h * s);
    else ctx.drawImage(c, dx, dy, f.w * s, f.h * s);
    ctx.restore();
  }
  if (tween) ctx.restore();
  ctx.imageSmoothingEnabled = false;
  if (m.status === 'sleep' && !tween) drawZzz(view, sx, sy - m.species.body[1] * s, m.anim.time);
}

/** The glow colour of a limited form change at `t` seconds: its two types' colours (and white) in turn. */
function formGlow(dex: string, t: number): string {
  const types = SPECIES.get(dex)?.types ?? [];
  const cols = [...types.map((x) => typeColor(x)), '#ffffff'];
  const p = (t * 2.2) % cols.length;
  const i = Math.floor(p);
  const a = hexRgb(cols[i] as string);
  const b = hexRgb(cols[(i + 1) % cols.length] as string);
  const f = p - i;
  return `rgb(${Math.round(a[0] + (b[0] - a[0]) * f)},${Math.round(a[1] + (b[1] - a[1]) * f)},${Math.round(a[2] + (b[2] - a[2]) * f)})`;
}

function hexRgb(h: string): [number, number, number] {
  const n = parseInt(h.replace('#', '').slice(0, 6), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

const tintCache = document.createElement('canvas');
export function tint(src: HTMLCanvasElement, color: string): HTMLCanvasElement {
  tintCache.width = src.width;
  tintCache.height = src.height;
  const g = tintCache.getContext('2d')!;
  g.clearRect(0, 0, src.width, src.height);
  g.drawImage(src, 0, 0);
  g.globalCompositeOperation = 'source-in';
  g.fillStyle = color;
  g.fillRect(0, 0, src.width, src.height);
  g.globalCompositeOperation = 'source-over';
  return tintCache;
}

const flashCache = document.createElement('canvas');
export function flashCanvas(img: CanvasImageSource, sx: number, sy: number, w: number, h: number): HTMLCanvasElement {
  flashCache.width = w;
  flashCache.height = h;
  const g = flashCache.getContext('2d')!;
  g.clearRect(0, 0, w, h);
  g.drawImage(img, sx, sy, w, h, 0, 0, w, h);
  g.globalCompositeOperation = 'source-in';
  g.fillStyle = '#ffffff';
  g.fillRect(0, 0, w, h);
  g.globalCompositeOperation = 'source-over';
  return flashCache;
}

function drawZzz(view: View, sx: number, top: number, t: number): void {
  const ctx = view.ctx;
  ctx.save();
  ctx.font = uiFont(14 * view.baseScale);
  ctx.textAlign = 'center';
  for (let i = 0; i < 3; i++) {
    const ph = (t * 0.8 + i * 0.33) % 1;
    ctx.globalAlpha = 1 - ph;
    ctx.fillStyle = '#dfe7ff';
    ctx.fillText('z', sx + (8 + ph * 18) * view.baseScale, top - (ph * 26 + 4) * view.baseScale);
  }
  ctx.restore();
}

export function drawTrainer(view: View, t: Trainer, rangers: RangerSprites, alpha: number, ground?: GroundRenderer): void {
  const ctx = view.ctx;
  const p = trainerPos(t, alpha);
  const sx = Math.round(view.toScreenX(p.x));
  const sy = Math.round(view.toScreenY(p.y));
  const s = view.rangerScale;
  const sheet = rangers.get(t.role);
  // On a ladder trainers climb facing the cliff, up or down, with the back-view walk cycle.
  const climbing = ground?.onLadder?.(Math.floor(p.x), Math.floor(p.y)) ?? false;
  const f = climbing ? sheet.frame('up', t.walkPhase, t.moving) : sheet.frameDir(t.dir, t.walkPhase, t.moving);
  if (t.mount) return drawRider(view, t, f, sx, sy, s, alpha);
  if (t.grabbed != null) {
    // In Darkrai's grip: after a moment the trainer is pulled down into the shadow pool, darkening.
    const k = Math.max(0, Math.min(1, (t.grabbed - 1.1) / 1.5));
    ctx.save();
    ctx.beginPath();
    ctx.rect(sx - f.w * s, sy - f.h * s * 2, f.w * s * 2, f.h * s * 2);
    ctx.clip();
    ctx.filter = `brightness(${1 - 0.65 * Math.min(1, t.grabbed / 1.2)})`;
    drawSheetFrame(ctx, f, sx, sy + Math.round(k * f.footY * s), s);
    ctx.restore();
    return;
  }
  drawSheetFrame(ctx, f, sx, sy, s);
}

/**
 * A trainer on a mount: the mount's own walk (or flight) animation, then the trainer from the hips
 * up, sat at the mount's seat point (data/config.json riding). Flyers ride flyLift tiles up with a
 * gentle bob over a shadow on the ground.
 */
function drawRider(view: View, t: Trainer, f: { image: CanvasImageSource; sx: number; sy: number; w: number; h: number; footY: number; flip: boolean }, sx: number, sy: number, s: number, alpha: number): void {
  const ctx = view.ctx;
  const mt = t.mount as { mon: Mon; fly: boolean; lift?: number };
  const mon = mt.mon;
  const mounts = CONFIG.riding.mounts as Record<string, { seat: number; seatDown?: number; seatUp?: number; back: number; scale?: number; seats?: number[][]; behind?: number[] }>;
  // A form rides like its base Pokémon (Steven's Glacier Skarmory, the rare all-forms version).
  const rules = mounts[mon.dex.replace(/-shiny$/, '')] ?? mounts[mon.dex.split('-')[0] as string] ?? { seat: 0.55, back: 0.1 };
  const mul = rules.scale ?? 1;
  const ms = view.spriteScale * monScale(mon) * mul;
  const lift = mt.fly ? (mt.lift ?? CONFIG.riding.flyLift) + Math.sin(performance.now() / 380) * 0.08 : 0;
  // Shadow on the ground under the mount (wider than a trainer's).
  drawSoftShadow(view, sx, sy, Math.max(0.45, bodyRadius(mon.species) * (mt.fly ? 1.1 : 1.3)), mt.fly ? 0.22 : 0.3);
  // Drawn under the rider's own point: the mount's position (online, synced on its own) used to
  // trail the trainer, so the two drifted apart while moving. Facing the camera with its head up
  // in front (Skarmory: rules.behind), the rider is drawn first, behind the head.
  const behind = rules.behind?.includes(t.dir) ?? false;
  if (!behind) drawMon(view, mon, alpha, lift, mul, { x: sx, y: sy });
  // The seat: up the body, and back toward the tail when seen side on.
  const [bw, bh] = mon.species.body;
  const dirv = DIR_VECTORS[t.dir] as { x: number; y: number };
  // The saddle sits elsewhere seen from the front or behind (a maned back, a tree on the shell).
  const facing = dir8To4(t.dir);
  // A mount whose body changes shape with the view (Flygon's coils) has a seat per direction:
  // seats[dir] = [height, back].
  const own = rules.seats?.[t.dir];
  const seat = own ? (own[0] as number) : facing === 'down' ? rules.seatDown ?? rules.seat : facing === 'up' ? rules.seatUp ?? rules.seat : rules.seat;
  const back = own ? (own[1] as number) : rules.back;
  const seatX = sx - Math.sign(dirv.x) * back * bw * ms;
  const seatY = sy - lift * view.pxPerTile - seat * bh * ms;
  // Hips at the seat: draw the top 62% of the trainer frame, from its very top row (Steven's hair
  // reaches it; it was trimmed by 3%).
  const crop = Math.round(f.footY * 0.62);
  const top = 0;
  const dw = f.w * s;
  const dh = (crop - top) * s;
  const dx = Math.round(seatX - dw / 2);
  const dy = Math.round(seatY - dh);
  ctx.imageSmoothingEnabled = false;
  if (f.flip) {
    ctx.save();
    ctx.translate(dx + dw, dy);
    ctx.scale(-1, 1);
    ctx.drawImage(f.image, f.sx, f.sy + top, f.w, crop - top, 0, 0, dw, dh);
    ctx.restore();
  } else ctx.drawImage(f.image, f.sx, f.sy + top, f.w, crop - top, dx, dy, dw, dh);
  if (behind) drawMon(view, mon, alpha, lift, mul, { x: sx, y: sy });
}

/** Draws an overworld frame with its feet at (sx, sy), mirrored when the manifest says so. */
export function drawSheetFrame(ctx: CanvasRenderingContext2D, f: { image: CanvasImageSource; sx: number; sy: number; w: number; h: number; footY: number; flip: boolean }, sx: number, sy: number, s: number): void {
  ctx.imageSmoothingEnabled = false;
  const dw = f.w * s;
  const dh = f.h * s;
  const dx = sx - Math.round(dw / 2);
  const dy = sy - f.footY * s;
  if (f.flip) {
    ctx.save();
    ctx.translate(dx + dw, dy);
    ctx.scale(-1, 1);
    ctx.drawImage(f.image, f.sx, f.sy, f.w, f.h, 0, 0, dw, dh);
    ctx.restore();
  } else {
    ctx.drawImage(f.image, f.sx, f.sy, f.w, f.h, dx, dy, dw, dh);
  }
}

let worldTime = 0;

/** One map object (tree, building, prop) at its place; shared by the match and the title screen. */
export function drawDecorItem(view: View, d: DecorItem, tileSize: number, time: number): void {
  const ctx = view.ctx;
  const k = view.pxPerTile / tileSize;
  ctx.imageSmoothingEnabled = false;
  if (d.kind === 'tree' && !d.extent) drawSoftShadow(view, view.toScreenX(d.x), view.toScreenY(d.y), 0.5, 0.22);
  const f = d.frames > 1 ? (Math.floor(time * d.fps) + (d.phase ?? 0)) % d.frames : 0;
  const sx = Math.round(view.toScreenX(d.x));
  const sy = Math.round(view.toScreenY(d.y) - d.anchorY * k);
  if (d.flip) {
    ctx.save();
    ctx.translate(sx, sy);
    ctx.scale(-1, 1);
    ctx.drawImage(d.image, (d.srcX ?? 0) + f * d.frameW, d.srcY ?? 0, d.frameW, d.frameH, Math.round(-(d.frameW - d.anchorX) * k), 0, d.frameW * k, d.frameH * k);
    ctx.restore();
  } else {
    ctx.drawImage(d.image, (d.srcX ?? 0) + f * d.frameW, d.srcY ?? 0, d.frameW, d.frameH, Math.round(sx - d.anchorX * k), sy, d.frameW * k, d.frameH * k);
  }
}

/** The bottom of a market stand picture (its counter), redrawn over the vendor standing behind it. */
const COUNTER_FRACTION = 0.38;
function drawCounterFront(view: View, d: DecorItem, tileSize: number): void {
  const k = view.pxPerTile / tileSize;
  const rows = Math.round(d.frameH * COUNTER_FRACTION);
  const sx = Math.round(view.toScreenX(d.x));
  const sy = Math.round(view.toScreenY(d.y) - d.anchorY * k);
  view.ctx.imageSmoothingEnabled = false;
  view.ctx.drawImage(d.image, d.srcX ?? 0, (d.srcY ?? 0) + d.frameH - rows, d.frameW, rows, Math.round(sx - d.anchorX * k), sy + (d.frameH - rows) * k, d.frameW * k, rows * k);
}

/** Every map object in view, in depth order (no characters): the title screen's backdrop. */
export function drawDecor(view: View, ground: GroundRenderer, time: number): void {
  const vis = view.visibleTiles();
  for (const d of ground.decor) {
    const pad = Math.max(3, d.extent ?? 0);
    if (d.x < vis.x0 - pad || d.x > vis.x1 + pad || d.y < vis.y0 - pad || d.y > vis.y1 + pad) continue;
    drawDecorItem(view, d, ground.tileSize, time);
  }
}

export function renderWorld(view: View, match: Match, opts: WorldRenderOptions): void {
  const { alpha } = opts;
  const ctx = view.ctx;
  worldTime = match.time;
  match.ground.drawGround(view);
  opts.groundOverlay?.(view);

  const vis = view.visibleTiles();
  const inView = (x: number, y: number, pad = 2) => x > vis.x0 - pad && x < vis.x1 + pad && y > vis.y0 - pad && y < vis.y1 + pad;

  // Soft shadows under everyone (but those that are part of the ground they stand in).
  for (const m of match.renderMons()) {
    const p = monPos(m, alpha);
    if (!inView(p.x, p.y) || m.visual.alpha <= 0.05 || GROUNDED.has(m.dex)) continue;
    // Sized to the body: a Jirachi gets a small pool of shade, a Steelix a wide one.
    const r = Math.max(0.1, Math.min(2.6, bodyRadius(m.species) * 0.8)) * Math.min(1, m.visual.scale);
    // One shadow per Pokémon, under the frame's ground point (the sprite sheet's own shadow is not drawn too).
    const [gx, gy] = m.anim.ground();
    const k = view.spriteScale * m.visual.scale * monScale(m);
    drawSoftShadow(view, view.toScreenX(p.x) + gx * k, view.toScreenY(p.y) + gy * k, r, 0.28 * m.visual.alpha);
  }
  for (const t of [match.player, ...match.trainers, ...match.npcs]) {
    if (!t.alive || t.downUntil != null || t.hidden) continue;
    const p = trainerPos(t, alpha);
    // Wider than the stance and centred just above the soles, so the feet stand in the shade.
    if (inView(p.x, p.y)) drawSoftShadow(view, view.toScreenX(p.x), view.toScreenY(p.y) - view.spriteScale, 0.5, 0.3);
  }

  const list: Drawable[] = [];
  for (const d of match.ground.decor) {
    if (!inView(d.x, d.y, Math.max(3, d.extent ?? 0))) continue;
    list.push({
      y: d.sortY ?? d.y,
      draw: () => drawDecorItem(view, d, match.ground.tileSize, worldTime),
    });
  }
  for (const m of match.renderMons()) {
    const p = monPos(m, alpha);
    if (!inView(p.x, p.y)) continue;
    list.push({ y: p.y, draw: () => drawMon(view, m, alpha) });
  }
  for (const t of [match.player, ...match.trainers, ...match.npcs]) {
    if (!t.alive || t.downUntil != null || t.hidden) continue;
    const p = trainerPos(t, alpha);
    if (!inView(p.x, p.y)) continue;
    const c = t.counter;
    if (c) {
      // A vendor behind the counter: drawn just after the stand, then the counter's front over the legs.
      list.push({ y: (c.sortY ?? c.y) + 0.001, draw: () => {
        drawTrainer(view, t, opts.rangers, alpha, match.ground);
        drawCounterFront(view, c, match.ground.tileSize);
      } });
    } else list.push({ y: p.y, draw: () => drawTrainer(view, t, opts.rangers, alpha, match.ground) });
  }
  if (opts.extra) list.push(...opts.extra);
  list.sort((a, b) => a.y - b.y);
  for (const d of list) d.draw();

  // Forest canopy above everything; anyone standing under it shows through faded.
  match.ground.drawCanopy(view);
  ctx.save();
  ctx.globalAlpha = 0.45;
  for (const m of match.renderMons()) {
    const p = monPos(m, alpha);
    if (inView(p.x, p.y) && match.ground.underCanopy(p.x, p.y)) drawMon(view, m, alpha);
  }
  for (const t of [match.player, ...match.trainers, ...match.npcs]) {
    if (!t.alive || t.downUntil != null || t.hidden) continue;
    const p = trainerPos(t, alpha);
    if (inView(p.x, p.y) && match.ground.underCanopy(p.x, p.y)) drawTrainer(view, t, opts.rangers, alpha, match.ground);
  }
  ctx.restore();
}

/** A shiny's glint: a four-point star that twinkles somewhere on the body every couple of seconds. */
function drawSparkle(ctx: CanvasRenderingContext2D, id: number, x: number, y: number, w: number, h: number, scale: number): void {
  const t = performance.now() / 1000 + id * 0.73;
  const cycle = Math.floor(t / 1.8);
  const ph = (t / 1.8) % 1;
  if (ph > 0.3) return;
  const k = Math.sin((ph / 0.3) * Math.PI);
  // A different spot each glint, from the cycle number.
  const rx = ((cycle * 7919 + id * 104729) % 1000) / 1000;
  const ry = ((cycle * 3571 + id * 7727) % 1000) / 1000;
  const cx = x + w * (0.25 + rx * 0.5);
  const cy = y + h * (0.2 + ry * 0.45);
  const r = (5 + 4 * k) * scale;
  ctx.save();
  ctx.globalAlpha = 0.9 * k;
  ctx.fillStyle = '#ffffff';
  ctx.beginPath();
  ctx.moveTo(cx, cy - r);
  ctx.lineTo(cx + r * 0.22, cy - r * 0.22);
  ctx.lineTo(cx + r, cy);
  ctx.lineTo(cx + r * 0.22, cy + r * 0.22);
  ctx.lineTo(cx, cy + r);
  ctx.lineTo(cx - r * 0.22, cy + r * 0.22);
  ctx.lineTo(cx - r, cy);
  ctx.lineTo(cx - r * 0.22, cy - r * 0.22);
  ctx.closePath();
  ctx.fill();
  ctx.globalAlpha = 0.5 * k;
  ctx.fillStyle = '#bff6ff';
  ctx.beginPath();
  ctx.arc(cx, cy, r * 0.35, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

const EMBER_LIFE = 1.6;
const EMBERS_PER_LAYER = 9;

/** Phantom trail: how long a trace lasts, how many show, and the colour of the outline. */
const PHANTOM_SECONDS = 0.4;
const PHANTOM_STEPS = 3;
const PHANTOM_COLOUR = '#60ecec';
const trails = new Map<number, { seen: number; marks: Array<{ x: number; y: number; t: number; f: FrameRect; s: number; up: number }> }>();
const outlines = new WeakMap<CanvasImageSource, Map<string, HTMLCanvasElement>>();

/** A frame's outline: one art pixel just outside its silhouette (cached per frame). */
function outlineOf(f: FrameRect): HTMLCanvasElement {
  let byImage = outlines.get(f.image);
  if (!byImage) { byImage = new Map(); outlines.set(f.image, byImage); }
  const key = `${f.sx},${f.sy},${f.w},${f.h}`;
  let c = byImage.get(key);
  if (!c) {
    c = document.createElement('canvas');
    c.width = f.w + 2;
    c.height = f.h + 2;
    const g = c.getContext('2d') as CanvasRenderingContext2D;
    for (const [ox, oy] of [[0, 1], [2, 1], [1, 0], [1, 2]] as const) g.drawImage(f.image, f.sx, f.sy, f.w, f.h, ox, oy, f.w, f.h);
    g.globalCompositeOperation = 'source-in';
    g.fillStyle = PHANTOM_COLOUR;
    g.fillRect(0, 0, c.width, c.height);
    g.globalCompositeOperation = 'destination-out';
    g.drawImage(f.image, f.sx, f.sy, f.w, f.h, 1, 1, f.w, f.h);
    g.globalCompositeOperation = 'source-over';
    byImage.set(key, c);
  }
  return c;
}

/**
 * A phantom form's trail (its species' `phantom`): outlines of the frames it showed a moment ago,
 * where it was then (world position, so the camera moving does not drag them), fading out. Only
 * while it is moving: standing still, the traces sit under it and are not drawn.
 */
function drawPhantom(view: View, m: Mon, p: { x: number; y: number }, f: FrameRect, s: number, up: number): void {
  const now = performance.now() / 1000;
  let tr = trails.get(m.id);
  if (!tr) { tr = { seen: now, marks: [] }; trails.set(m.id, tr); }
  tr.seen = now;
  tr.marks = tr.marks.filter((k) => now - k.t <= PHANTOM_SECONDS);
  const ctx = view.ctx;
  ctx.save();
  ctx.imageSmoothingEnabled = false;
  for (let i = PHANTOM_STEPS; i >= 1; i--) {
    const want = now - (i * PHANTOM_SECONDS) / (PHANTOM_STEPS + 1);
    let best: (typeof tr.marks)[number] | null = null;
    for (const k of tr.marks) if (!best || Math.abs(k.t - want) < Math.abs(best.t - want)) best = k;
    if (!best || Math.hypot(best.x - p.x, best.y - p.y) < 0.12) continue;
    const o = outlineOf(best.f);
    const bx = Math.round(view.toScreenX(best.x)) - (best.f.w * best.s) / 2 - best.s;
    const by = Math.round(view.toScreenY(best.y)) - best.up - best.s;
    ctx.globalAlpha = m.visual.alpha * 0.75 * (1 - i / (PHANTOM_STEPS + 1));
    ctx.drawImage(o, bx, by, o.width * best.s, o.height * best.s);
  }
  ctx.restore();
  const last = tr.marks[tr.marks.length - 1];
  if (!last || now - last.t >= 1 / 30) tr.marks.push({ x: p.x, y: p.y, t: now, f, s, up });
  if (trails.size > 256) for (const [id, t] of trails) if (now - t.seen > 2) trails.delete(id);
}

/** Moonstone crescents, as pixel art: o rim, a shadow, b body, c light (centre at cx, cy). */
const MOON_ART: Record<number, { rows: string[]; cx: number; cy: number }> = {
  2: { cx: 3, cy: 3, rows: ['...o..', '..oao.', '.obaao', 'obcao.', '.obaao', '..oao.', '...o..'] },
  3: { cx: 4, cy: 4, rows: ['....o..', '..ooao.', '.obbaao', '.obbao.', 'obcbo..', '.obbao.', '.obbaao', '..ooao.', '....o..'] },
};
const MOON_COL: Record<string, string> = { o: '#221646', a: '#58409e', b: '#9674e2', c: '#ece2ff' };
const moonSprites = new Map<number, HTMLCanvasElement>();
function moonSprite(r: number): HTMLCanvasElement {
  let c = moonSprites.get(r);
  if (!c) {
    const art = MOON_ART[r] as { rows: string[] };
    c = document.createElement('canvas');
    c.width = art.rows[0]?.length ?? 1;
    c.height = art.rows.length;
    const g = c.getContext('2d') as CanvasRenderingContext2D;
    art.rows.forEach((row, y) => [...row].forEach((ch, x) => {
      const col = MOON_COL[ch];
      if (col) { g.fillStyle = col; g.fillRect(x, y, 1, 1); }
    }));
    moonSprites.set(r, c);
  }
  return c;
}

/** One trip round, seconds. */
const ORBIT_SECONDS = 1.8;

/** Pokémon hidden until a time (the match's clock): one that has become its own move. */
const hiddenUntil = new Map<number, number>();
export function hideMon(id: number, seconds: number): void {
  hiddenUntil.set(id, worldTime + seconds);
  if (hiddenUntil.size > 64) for (const [k, t] of hiddenUntil) if (t < worldTime) hiddenUntil.delete(k);
}

/** Each orbit's turn so far (it spins faster while its owner winds up a throw), and how far it has widened. */
const orbitTurn = new Map<number, { phase: number; last: number; widen: number }>();
/** Stones thrown from an orbit (MoveDef.orbitThrow): when each leaves and where it flies (world points). */
const orbitThrows = new Map<number, { t0: number; targets: Array<{ x: number; y: number }> }>();
/** Stone k leaves this long after the throw starts; each lands ORBIT_THROW_SECONDS after it leaves. */
const THROW_GAP = 0.12;
/** Seconds a stone takes to fly back to its place in the orbit, after a moment out of sight at the target. */
const THROW_BACK = 0.7;

/** Its circling stones fly at these points, one after another, and come back (Steven's Claydol's Eclipse Gyre). */
export function throwOrbit(m: Mon, targets: Array<{ x: number; y: number }>): void {
  if (!targets.length) return;
  orbitThrows.set(m.id, { t0: worldTime, targets });
}

/**
 * Stones circling a Pokémon (its species' `orbit`): on the game's clock rather than the sprite's,
 * so the orbit never restarts when it turns, stops, starts or attacks, and is the same size facing
 * any way. Layer 0 is the far side (drawn before the sprite, so the body hides it), layer 1 the near.
 */
function drawOrbit(view: View, m: Mon, sx: number, sy: number, s: number, layer: 0 | 1): void {
  const n = m.species.orbit?.count ?? 0;
  if (n <= 0) return;
  const ctx = view.ctx;
  const now = worldTime;
  // The orbit's own turn, kept per Pokémon so a spin-up never makes the stones jump.
  let st = orbitTurn.get(m.id);
  if (!st) {
    st = { phase: (2 * Math.PI * now) / ORBIT_SECONDS, last: now, widen: 0 };
    orbitTurn.set(m.id, st);
    if (orbitTurn.size > 128) for (const [k, v] of orbitTurn) if (now - v.last > 5) orbitTurn.delete(k);
  }
  if (layer === 0) {
    const dt = Math.min(0.1, Math.max(0, now - st.last));
    // Winding up a throw: the stones speed up and swing wider.
    const winding = !!m.casting && !!MOVES.get(m.casting.moveId)?.orbitThrow;
    st.widen += ((winding ? 1 : 0) - st.widen) * Math.min(1, dt * 4);
    st.phase += ((2 * Math.PI) / ORBIT_SECONDS) * (1 + 2.2 * st.widen) * dt;
    st.last = now;
  }
  const [bw, bh] = m.species.body;
  const rx = bw / 2 + 6 + 8 * st.widen;
  const cy = sy - (bh / 2 + 2) * s;
  const px = Math.max(1, s);
  const thr = orbitThrows.get(m.id);
  if (thr && now - thr.t0 > (n - 1) * THROW_GAP + ORBIT_THROW_SECONDS + 0.08 + THROW_BACK) orbitThrows.delete(m.id);
  ctx.save();
  ctx.imageSmoothingEnabled = false;
  for (let i = 0; i < n; i++) {
    const a = st.phase + (i * 2 * Math.PI) / n + m.id;
    const r = n > 1 && i >= 2 ? 2 : n > 1 ? 3 : 2;
    const art = MOON_ART[r] as { cx: number; cy: number };
    const img = moonSprite(r);
    const ox = sx + rx * Math.cos(a) * s;
    const oy = cy + (5 * Math.sin(a) + 2 * Math.sin(a * 2 + i)) * s;
    let x = ox;
    let y = oy;
    let big = 1 + 0.25 * st.widen;
    const live = thr ? orbitThrows.get(m.id) : undefined;
    if (live) {
      // Thrown: out to its target, a moment out of sight there (the hit), then back in an arc.
      const tgt = live.targets[i % live.targets.length] as { x: number; y: number };
      const tx = view.toScreenX(tgt.x);
      const ty = view.toScreenY(tgt.y) - 0.6 * view.pxPerTile;
      const k = now - live.t0 - i * THROW_GAP;
      if (k >= 0 && k < ORBIT_THROW_SECONDS) {
        const u = k / ORBIT_THROW_SECONDS;
        x = ox + (tx - ox) * u * u;
        y = oy + (ty - oy) * u * u;
        big = 1.5;
      } else if (k >= ORBIT_THROW_SECONDS && k < ORBIT_THROW_SECONDS + 0.08) continue;
      else if (k >= ORBIT_THROW_SECONDS + 0.08 && k < ORBIT_THROW_SECONDS + 0.08 + THROW_BACK) {
        const u = (k - ORBIT_THROW_SECONDS - 0.08) / THROW_BACK;
        const e = 1 - (1 - u) ** 3;
        x = tx + (ox - tx) * e;
        y = ty + (oy - ty) * e - Math.sin(u * Math.PI) * 26 * s;
        big = u < 0.6 ? 1.5 : 1 + 0.25 * st.widen;
      }
      // In flight it is in front of everything; in the orbit, the far side goes behind the body.
      if (k >= 0 && k < ORBIT_THROW_SECONDS + 0.08 + THROW_BACK) {
        if (layer === 0) continue;
      } else if ((Math.sin(a) < 0) !== (layer === 0)) continue;
    } else if ((Math.sin(a) < 0) !== (layer === 0)) continue;
    const sz = s * big;
    ctx.drawImage(img, Math.round((x - art.cx * sz) / px) * px, Math.round((y - art.cy * sz) / px) * px, img.width * sz, img.height * sz);
  }
  ctx.restore();
}

/**
 * An Alpha's embers: art-pixel squares that leave the body, drift up and sway, cooling from
 * yellow through orange and red to a dark ember as they fade. Stateless: each ember's spot and
 * phase come from its index and the Pokémon's id. `layer` 0 draws the ones behind the body.
 */
function drawEmbers(ctx: CanvasRenderingContext2D, m: Mon, sx: number, sy: number, s: number, layer: 0 | 1): void {
  const now = performance.now() / 1000;
  const bw = m.species.body[0] * s;
  const bh = m.species.body[1] * s;
  const px = Math.max(2, Math.round(s));
  ctx.save();
  for (let i = 0; i < EMBERS_PER_LAYER; i++) {
    const k = i * 2 + layer;
    const h1 = hash01(m.id * 131 + k * 17);
    const h2 = hash01(m.id * 71 + k * 29 + 5);
    const h3 = hash01(m.id * 13 + k * 53 + 9);
    const t = now + h1 * EMBER_LIFE;
    const cycle = Math.floor(t / EMBER_LIFE);
    const a = (t % EMBER_LIFE) / EMBER_LIFE;
    // A fresh spot on the body each time round.
    const rx = hash01(cycle * 977 + k * 31 + m.id) - 0.5;
    const ry = 0.25 + 0.65 * hash01(cycle * 389 + k * 7 + m.id * 3);
    const sway = Math.sin(t * 3 + k) * 2.2 * a * s;
    const x = sx + rx * bw * 0.8 + sway;
    const y = sy - bh * ry - (26 * a + h3 * 2) * s;
    const col = a < 0.25 ? '255,228,120' : a < 0.55 ? '255,120,40' : a < 0.8 ? '220,40,40' : '120,20,30';
    const alpha = Math.pow(1 - a, 0.6);
    const size = (h2 < 0.25 && a < 0.5 ? 2 : 1) * px;
    const gx = Math.round(x / px) * px;
    const gy = Math.round(y / px) * px;
    ctx.fillStyle = `rgba(255,60,30,${alpha * 0.2})`;
    ctx.fillRect(gx - px, gy - px, size + px * 2, size + px * 2);
    ctx.fillStyle = `rgba(${col},${alpha})`;
    ctx.fillRect(gx, gy, size, size);
  }
  ctx.restore();
}

function hash01(n: number): number {
  const x = Math.sin(n * 12.9898) * 43758.5453;
  return x - Math.floor(x);
}
