/**
 * The online screens: the hub (your account, friends and party, private lobbies,
 * watching and replays), a private lobby, the lobby while a match fills up, and the end of a match
 * (the result, and for a win the Pokémon to keep; the server checks every
 * pick and keeps the PC).
 */
import type { Input } from '../core/input';
import type { Connection } from '../net/connection';
import type { PrivateRules, QueueMode, ServerMsg } from '../net/protocol';
import { accountDialog, ChatPanel, el, overlayRoot } from './overlay';
import { recoverDialog, recoveryCodesDialog, friendsDialog } from './socialPanel';
import { dmStore } from './dmDialog';
import { openOptions } from './optionsMenu';
import { showInbox } from './giftDialog';
import { openStarters } from './startersPanel';
import { changelogUnseen, openChangelog } from './changelog';
import { ACHIEVEMENTS_ON, LEVELS_ON } from '../net/progression';
import { incomingTrades, openTrades, openTrainerCard } from './tradeMenu';
import { ASSET_ROOT } from '../sprites/assets';
import { backdrop, button, fitSize, heading, hit, INK, panel, text, uiFont, wrapText, type GameContext, type Screen } from './screens';

type Rect = { x: number; y: number; w: number; h: number };

/** What the hub's buttons lead to (main.ts wires them up). */
export interface HubActions {
  find: (mode: QueueMode) => void;
  back: () => void;
  createPrivate: () => void;
  joinPrivate: () => void;
  watchFeatured: () => void;
  replays: () => void;
  leaderboards: () => void;
  watchFriend: (name: string) => void;
  profile: (name: string) => void;
}

type HubButton = 'find' | 'signin' | 'register' | 'signout' | 'trade' | 'friends' | 'starters' | 'board' | 'options' | 'back' | 'me' | 'privacy' | 'admin' | 'news';

/** The game logo, shared by every hub screen once loaded. */
let hubLogo: HTMLImageElement | null = null;
function loadHubLogo(): void {
  if (hubLogo) return;
  const im = new Image();
  im.src = `${ASSET_ROOT}ui/logo.png`;
  im.onload = () => (hubLogo = im);
}

/**
 * A Pokémon's idle animation (facing the viewer), for the live-event panel: the sheet and its frame
 * size and timing from AnimData.xml. Loaded once per dex.
 */
type IdleSprite = { img: HTMLImageElement | null; w: number; h: number; durations: number[]; top: number; bottom: number };
const idleSprites = new Map<string, IdleSprite>();
function idleSprite(dex: string): IdleSprite {
  let s = idleSprites.get(dex);
  if (s) return s;
  const entry: IdleSprite = { img: null, w: 0, h: 0, durations: [], top: 0, bottom: 1 };
  s = entry;
  idleSprites.set(dex, entry);
  void fetch(`${ASSET_ROOT}pokemon/${dex}/AnimData.xml`).then((r) => r.text()).then((xml) => {
    const doc = new DOMParser().parseFromString(xml, 'text/xml');
    const anim = [...doc.querySelectorAll('Anim')].find((a) => a.querySelector('Name')?.textContent === 'Idle');
    if (!anim) return;
    entry.w = Number(anim.querySelector('FrameWidth')?.textContent);
    entry.h = Number(anim.querySelector('FrameHeight')?.textContent);
    entry.durations = [...anim.querySelectorAll('Duration')].map((d) => Number(d.textContent) || 1);
    const im = new Image();
    im.src = `${ASSET_ROOT}pokemon/${dex}/Idle-Anim.png`;
    im.onload = () => {
      // How high and low the body goes over every frame (fractions of a frame's height; an idle
      // that hops rises above its first frame), to keep it inside a panel.
      try {
        const n = Math.max(1, entry.durations.length);
        const c = document.createElement('canvas');
        c.width = entry.w * n;
        c.height = entry.h;
        const g = c.getContext('2d') as CanvasRenderingContext2D;
        g.drawImage(im, 0, 0, entry.w * n, entry.h, 0, 0, entry.w * n, entry.h);
        const px = g.getImageData(0, 0, entry.w * n, entry.h).data;
        let top = entry.h;
        let bottom = 0;
        for (let y = 0; y < entry.h; y++) for (let x = 0; x < entry.w * n; x++) if ((px[(y * entry.w * n + x) * 4 + 3] as number) > 0) {
          top = Math.min(top, y);
          bottom = Math.max(bottom, y + 1);
        }
        if (bottom > top) {
          entry.top = top / entry.h;
          entry.bottom = bottom / entry.h;
        }
      } catch {
        // drawn by the frame's middle instead
      }
      entry.img = im;
    };
  }).catch(() => {});
  return entry;
}

/** How live events look on the hub: 'spot' (chosen), the prize in a spotlight; 'card' and 'banner' were the other mockups. */
const EVENT_STYLE: 'card' | 'banner' | 'spot' = 'spot';

/** The prize Pokémon a kind of live event shows on its panel (the most-wins contest: Pikachu Libre). */
const EVENT_SPRITE: Record<string, string> = { wins: '0025-libre' };

/** What a live event does, in a line for its panel. */
function eventLine(e: { kind: string; value: number }): string {
  if (e.kind === 'xp') return `${e.value}x XP from every match`;
  if (e.kind === 'shiny') return `Shinies are ${e.value}x as likely`;
  if (e.kind === 'storm') return e.value >= 1 ? `The storm closes ${e.value}x as fast` : 'The storm closes slower';
  if (e.kind === 'wins') return 'Most wins in 3 days: top 5 win a Pikachu Libre, a shiny one for 1st';
  return '';
}

/**
 * The Steven teaser on the hub (where live events show): Steven in a spotlight while his six take
 * turns changing, like an evolution, into their limited forms. No challenge yet; this only teases.
 * Assets: assets/ui/teaser (teaser.json and one strip per Pokemon, regular and limited form).
 */
const STEVEN_TEASER = true;
/** true: the six fully covered by their moving colour gradient; false: veiled dark shapes with a gradient outline. */
const TEASER_SOLID = true;
/** How fast the six move and their colours drift (1 = game speed). */
const TEASER_SPEED = 0.5;
interface TeaserMon { base: string; baseName: string; form: string; w: number; h: number; ground: number; baseDurations: number[]; formDurations: number[]; from: number[]; to: number[] }
/**
 * How the panel looks once Steven is live (the server's hello says so): 'spot' (Steven in the middle,
 * his six veiled round him), 'arrival' (Steven flying in on his Skarmory at dusk) or 'ticket' (the
 * S.S. Anne Ticket you need, with Steven beside it). All three say how to meet him.
 */
const LIVE_LOOK: 'spot' | 'arrival' | 'ticket' = 'arrival';
const teaser: { team: TeaserMon[]; img: Map<string, HTMLImageElement>; steven: HTMLImageElement | null; ticket: HTMLImageElement | null; asked: boolean } = { team: [], img: new Map(), steven: null, ticket: null, asked: false };
function loadTeaser(): void {
  if (teaser.asked) return;
  teaser.asked = true;
  void fetch(`${ASSET_ROOT}ui/teaser/teaser.json`).then((r) => r.json()).then((j: { team: TeaserMon[] }) => {
    for (const m of j.team) for (const d of [m.base, m.form]) {
      const im = new Image();
      im.src = `${ASSET_ROOT}ui/teaser/${d}.png`;
      im.onload = () => teaser.img.set(d, im);
    }
    teaser.team = j.team;
  }).catch(() => undefined);
  const st = new Image();
  st.src = `${ASSET_ROOT}ui/teaser/trainer.png`;
  st.onload = () => (teaser.steven = st);
  const tk = new Image();
  tk.src = `${ASSET_ROOT}items/ss-ticket.png`;
  tk.onload = () => (teaser.ticket = tk);
}
const teaseCanvas = typeof document !== 'undefined' ? document.createElement('canvas') : null;

/** A piece of the island (the castle and the forest lake, assets/ui/hub_bg.png) behind the hub. */
let hubBg: HTMLImageElement | null = null;
let hubBgAsked = false;
function hubBackdrop(v: GameContext['view'], t: number): void {
  if (!hubBgAsked) {
    hubBgAsked = true;
    const im = new Image();
    im.src = `${ASSET_ROOT}ui/hub_bg.png`;
    im.onload = () => (hubBg = im);
  }
  const h = v.hud;
  if (!hubBg) return backdrop(v);
  // Cover the screen at a whole-number scale (crisp pixels), drifting slowly side to side.
  const k = Math.max(1, Math.ceil(Math.max(v.width / hubBg.width, v.height / hubBg.height) * 1.15));
  const w = hubBg.width * k;
  const hh = hubBg.height * k;
  const spare = Math.max(0, w - v.width);
  const x = -spare / 2 - Math.sin(t * 0.05) * spare * 0.4;
  const y = -(hh - v.height) / 2;
  h.save();
  h.imageSmoothingEnabled = false;
  h.drawImage(hubBg, Math.round(x), Math.round(y), w, hh);
  // dusk over it, darker toward the edges, so the cream panel reads
  h.fillStyle = 'rgba(20,12,40,0.38)';
  h.fillRect(0, 0, v.width, v.height);
  const g = h.createRadialGradient(v.width / 2, v.height * 0.45, Math.min(v.width, v.height) * 0.25, v.width / 2, v.height * 0.5, Math.max(v.width, v.height) * 0.75);
  g.addColorStop(0, 'rgba(8,4,18,0)');
  g.addColorStop(1, 'rgba(8,4,18,0.6)');
  h.fillStyle = g;
  h.fillRect(0, 0, v.width, v.height);
  h.restore();
}

/**
 * The hub: the game's logo over a night sky, your trainer card, one big Find a
 * Match, private matches with friends, and the leaderboard. Chat sits bottom left.
 */
export class OnlineScreen implements Screen {
  private chat: ChatPanel | null = null;
  private busy = false;
  private t = 0;
  private message = '';
  /** When a dialog or text box last had the keyboard. */
  private dialogAt = -1;

  constructor(
    private readonly ctx: GameContext,
    private readonly net: Connection,
    private readonly actions: HubActions,
    message = '',
  ) {
    this.message = message;
  }

  enter(): void {
    loadHubLogo();
    this.chat = new ChatPanel(this.net, { side: true, collapsed: window.innerWidth < 900, onName: (n) => void openTrainerCard(this.net, n).then(() => this.checkTrades()) });
    void this.net.refreshMe().then(() => {
      void this.checkTrades();
      // Gifts and messages from the game's makers.
      if (this.net.me.inbox?.length) void showInbox(this.net);
    });
    this.unsubTrades = this.net.on((m) => {
      if (m.t === 'trades') void this.checkTrades();
    });
    const q = new URLSearchParams(location.search).get('signin');
    if (q && !this.message) this.message = q;
  }

  exit(): void {
    this.chat?.dispose();
    this.chat = null;
    this.unsubTrades?.();
  }

  /** One live event's panel (see EVENT_STYLE). */
  private drawEvent(e: { name: string; kind: string; value: number }, px: number, py: number, pw: number, ph: number, style: 'card' | 'banner' | 'spot', hot: boolean, timeLeft: string): void {
    const v = this.ctx.view;
    const s = v.baseScale;
    const h = v.hud;
    const dex = EVENT_SPRITE[e.kind];
    const dark = style !== 'card';
    if (style === 'card') {
      panel(v, px, py, pw, ph, 14);
    } else {
      h.save();
      h.fillStyle = style === 'banner' ? (hot ? 'rgba(58,36,96,0.96)' : 'rgba(40,24,70,0.94)') : 'rgba(22,16,40,0.94)';
      h.fillRect(px, py, pw, ph);
      h.strokeStyle = '#f2c24a';
      h.lineWidth = Math.max(2, Math.round(3 * s));
      h.strokeRect(px + 1.5 * s, py + 1.5 * s, pw - 3 * s, ph - 3 * s);
      h.strokeStyle = 'rgba(242,194,74,0.35)';
      h.lineWidth = Math.max(1, Math.round(s));
      h.strokeRect(px + 6 * s, py + 6 * s, pw - 12 * s, ph - 12 * s);
      h.restore();
    }
    const ink = dark ? { tag: '#ff9a6a', name: '#f2c24a', body: '#ece4f8', foot: hot ? '#ffe9a8' : '#b9add9' } : { tag: '#c2611a', name: INK.text, body: INK.dim, foot: hot ? '#c2611a' : INK.dim };
    const sp = dex ? idleSprite(dex) : null;
    /** The prize, its body centred on (cx, cy). */
    const drawMon = (cx: number, cy: number, scale: number): void => {
      if (!sp?.img || !sp.w) return;
      const total = sp.durations.reduce((a, b) => a + b, 0) || 1;
      let tick = Math.floor(this.t * 60) % total;
      let f = 0;
      while (f < sp.durations.length - 1 && tick >= (sp.durations[f] as number)) tick -= sp.durations[f++] as number;
      const dw = sp.w * scale;
      const dh = sp.h * scale;
      h.save();
      h.imageSmoothingEnabled = false;
      h.drawImage(sp.img, f * sp.w, 0, sp.w, sp.h, Math.round(cx - dw / 2), Math.round(cy - dh * ((sp.top + sp.bottom) / 2)), dw, dh);
      h.restore();
    };
    const k = Math.max(2, Math.round(2 * s));
    if (style === 'spot') {
      // The prize big in the middle on a gold spotlight, the name over it, time under it.
      const cx = px + pw / 2;
      text(v, '★ LIVE EVENT ★', cx, py + 18 * s, 10, { align: 'center', color: ink.tag, shadow: false });
      text(v, e.name, cx, py + 36 * s, 14, { align: 'center', color: ink.name, shadow: false, maxWidth: pw - 24 * s });
      if (sp) {
        h.save();
        const g = h.createRadialGradient(cx, py + 100 * s, 2 * s, cx, py + 100 * s, 50 * s);
        g.addColorStop(0, 'rgba(242,194,74,0.55)');
        g.addColorStop(1, 'rgba(242,194,74,0)');
        h.fillStyle = g;
        h.fillRect(px + 8 * s, py + 50 * s, pw - 16 * s, 96 * s);
        h.fillStyle = 'rgba(0,0,0,0.35)';
        h.beginPath();
        h.ellipse(cx, py + 100 * s + ((sp.bottom - sp.top) / 2) * sp.h * (k + 1) - 2 * s, 22 * s, 6 * s, 0, 0, Math.PI * 2);
        h.fill();
        h.restore();
        drawMon(cx, py + 100 * s, k + 1);
        text(v, e.kind === 'wins' ? 'See standings' : eventLine(e), px + 14 * s, py + ph - 14 * s, 10, { color: e.kind === 'wins' ? ink.foot : ink.body, shadow: false, maxWidth: pw * 0.62 });
        text(v, timeLeft, px + pw - 14 * s, py + ph - 14 * s, 10, { align: 'right', color: ink.foot, shadow: false });
      } else {
        text(v, eventLine(e), cx, py + 72 * s, 11, { align: 'center', color: ink.body, shadow: false, maxWidth: pw - 24 * s });
        text(v, timeLeft, cx, py + ph - 14 * s, 10, { align: 'center', color: ink.foot, shadow: false });
      }
      return;
    }
    // card / banner: the prize idling on the left, the words on the right.
    let tx = px + 18 * s;
    if (sp) {
      const box = 76 * s;
      if (dark) {
        h.save();
        h.fillStyle = 'rgba(242,194,74,0.14)';
        h.fillRect(px + 12 * s, py + 12 * s, box, ph - 24 * s);
        h.restore();
      }
      drawMon(px + 12 * s + box / 2, py + ph / 2, k + 1);
      tx = px + 12 * s + box + 12 * s;
    }
    const tw = px + pw - 14 * s - tx;
    text(v, 'LIVE EVENT', tx, py + 24 * s, 10, { color: ink.tag, shadow: false });
    text(v, e.name, tx, py + 44 * s, 13, { color: ink.name, shadow: false, maxWidth: tw });
    const line = e.kind === 'wins' ? 'Most wins: top 5 win a Pikachu Libre' : eventLine(e);
    text(v, line, tx, py + 64 * s, 10, { color: ink.body, shadow: false, maxWidth: tw });
    text(v, `${timeLeft}${e.kind === 'wins' ? ' · see standings' : ''}`, tx, py + ph - 16 * s, 10, { color: ink.foot, shadow: false, maxWidth: tw });
  }

  /** The Steven teaser panel (STEVEN_TEASER), in the live-event style. */
  private drawTeaser(px: number, py: number, pw: number, ph: number): void {
    loadTeaser();
    const v = this.ctx.view;
    const s = v.baseScale;
    const h = v.hud;
    h.save();
    h.fillStyle = 'rgba(16,18,34,0.95)';
    h.fillRect(px, py, pw, ph);
    h.strokeStyle = '#9aa6c8';
    h.lineWidth = Math.max(2, Math.round(3 * s));
    h.strokeRect(px + 1.5 * s, py + 1.5 * s, pw - 3 * s, ph - 3 * s);
    h.strokeStyle = 'rgba(154,166,200,0.35)';
    h.lineWidth = Math.max(1, Math.round(s));
    h.strokeRect(px + 6 * s, py + 6 * s, pw - 12 * s, ph - 12 * s);
    h.restore();
    const cx = px + pw / 2;
    // Live (the server's hello says Steven is on): he is revealed by name and in full; his team stays veiled.
    const live = !!this.net.hello?.steven;
    if (live && LIVE_LOOK === 'arrival') return this.drawArrival(px, py, pw, ph);
    if (live && LIVE_LOOK === 'ticket') return this.drawTicketLook(px, py, pw, ph);
    text(v, live ? '★ NOW LIVE ★' : '★ A NEW CHALLENGE ★', cx, py + 18 * s, 10, { align: 'center', color: live ? '#ffd34a' : '#8fd0ff', shadow: false });
    text(v, live ? 'Champion Steven awaits' : "Hoenn's finest enters the battle", cx, py + 36 * s, 14, { align: 'center', color: '#e8ecf8', shadow: false, maxWidth: pw - 24 * s });
    const team = teaser.team;
    const gy = py + ph - 40 * s;
    const scale = Math.max(2, Math.round(2 * s));
    h.save();
    h.beginPath();
    h.rect(px + 6 * s, py + 46 * s, pw - 12 * s, ph - 52 * s);
    h.clip();
    // The six stand round Steven, veiled: dark shapes outlined in their own moving colours.
    // by team order: Metagross, Aggron, Skarmory, Claydol, Cradily, Armaldo
    const spots: Array<[number, number]> = [[40, -52], [-40, -52], [-104, -44], [104, -44], [-72, 0], [72, 0]];
    // farthest back first, so the nearer ones (Metagross before Aggron) are drawn over them
    const order = team.slice(0, 6).map((m, i) => ({ m, i })).sort((a, b) => (spots[a.i]?.[1] ?? 0) - (spots[b.i]?.[1] ?? 0));
    order.forEach(({ m, i }) => {
      const img = teaser.img.get(m.form);
      const [ox, oy] = spots[i] as [number, number];
      if (!img || !teaseCanvas) return;
      const durs = m.formDurations;
      const total = durs.reduce((x, y) => x + y, 0) || 1;
      let tick = Math.floor((this.t * TEASER_SPEED + i * 0.37) * 60) % total;
      let f = 0;
      while (f < durs.length - 1 && tick >= (durs[f] as number)) tick -= durs[f++] as number;
      const W = m.w + 2;
      const H = m.h + 2;
      teaseCanvas.width = W;
      teaseCanvas.height = H;
      const c = teaseCanvas.getContext('2d') as CanvasRenderingContext2D;
      c.clearRect(0, 0, W, H);
      for (const [dx, dy] of [[0, 1], [2, 1], [1, 0], [1, 2]] as const) c.drawImage(img, f * m.w, 0, m.w, m.h, dx, dy, m.w, m.h);
      c.globalCompositeOperation = 'source-in';
      const lg = c.createLinearGradient(0, 0, W * 0.35, H);
      for (let k = 0; k <= 8; k++) {
        const u = k / 8;
        const q = 0.5 + 0.5 * Math.sin(2 * Math.PI * (u * 1.4 - this.t * 0.9 * TEASER_SPEED - i * 0.15));
        lg.addColorStop(u, `rgb(${m.from.map((x, j) => Math.round(x + ((m.to[j] as number) - x) * q)).join(',')})`);
      }
      c.fillStyle = TEASER_SOLID ? '#0d1022' : lg;
      c.fillRect(0, 0, W, H);
      c.globalCompositeOperation = 'source-over';
      // the body inside the outline: veiled (dark, the colour only faint) or solid moving colour
      c.save();
      c.drawImage(img, f * m.w, 0, m.w, m.h, 1, 1, m.w, m.h);
      c.globalCompositeOperation = 'source-atop';
      c.fillStyle = TEASER_SOLID ? lg : 'rgba(13,16,34,0.82)';
      // solid: 95% colour, the Pokemon just showing through
      if (TEASER_SOLID) c.globalAlpha = 0.95;
      c.fillRect(1, 1, m.w, m.h);
      c.restore();
      const gx = px + pw / 2 + ox * s;
      const ground = gy + oy * s;
      h.save();
      h.imageSmoothingEnabled = false;
      h.fillStyle = 'rgba(0,0,0,0.3)';
      h.beginPath();
      h.ellipse(gx, ground, 14 * s, 4 * s, 0, 0, Math.PI * 2);
      h.fill();
      h.drawImage(teaseCanvas, Math.round(gx - (W * scale) / 2), Math.round(ground - (m.ground + 1) * scale), W * scale, H * scale);
      // a soft glow of its colours round it, so the outline reads on the dark panel
      h.globalCompositeOperation = 'lighter';
      h.globalAlpha = TEASER_SOLID ? 0.12 : 0.35 + 0.15 * Math.sin(this.t * 2 + i);
      h.drawImage(teaseCanvas, Math.round(gx - (W * scale) / 2), Math.round(ground - (m.ground + 1) * scale), W * scale, H * scale);
      h.restore();
    });
    // Steven in the middle: standing, now and then crossing his arms.
    if (teaser.steven) {
      const r = this.t % 7;
      const fr = r < 3.5 ? 0 : r < 3.75 ? 1 : r < 6 ? 2 : 3;
      const ss = Math.max(2, Math.round(2 * s));
      h.save();
      h.imageSmoothingEnabled = false;
      const g = h.createRadialGradient(cx, gy - 30 * s, 2 * s, cx, gy - 30 * s, 50 * s);
      g.addColorStop(0, 'rgba(160,190,255,0.30)');
      g.addColorStop(1, 'rgba(160,190,255,0)');
      h.fillStyle = g;
      h.fillRect(cx - 60 * s, gy - 90 * s, 120 * s, 100 * s);
      h.fillStyle = 'rgba(0,0,0,0.35)';
      h.beginPath();
      h.ellipse(cx, gy + 4 * s, 10 * s, 3 * s, 0, 0, Math.PI * 2);
      h.fill();
      // Steven himself, shown in full (his team stays veiled), with a shine.
      if (teaseCanvas) {
        teaseCanvas.width = 18;
        teaseCanvas.height = 34;
        const c = teaseCanvas.getContext('2d') as CanvasRenderingContext2D;
        c.clearRect(0, 0, 18, 34);
        c.drawImage(teaser.steven, fr * 18, 0, 18, 34, 0, 0, 18, 34);
        // a white shine sweeping across him every few seconds
        const sweep = (this.t % 3.2) / 0.8;
        if (sweep < 1) {
          const band = -14 + sweep * 46;
          const lg = c.createLinearGradient(band - 3, band - 6, band + 3, band + 6);
          lg.addColorStop(0, 'rgba(255,255,255,0)');
          lg.addColorStop(0.5, 'rgba(255,255,255,0.55)');
          lg.addColorStop(1, 'rgba(255,255,255,0)');
          c.globalCompositeOperation = 'source-atop';
          c.fillStyle = lg;
          c.fillRect(0, 0, 18, 34);
        }
        c.globalCompositeOperation = 'source-over';
        h.drawImage(teaseCanvas, Math.round(cx - 10.5 * ss), Math.round(gy + 4 * s - 33 * ss), 18 * ss, 34 * ss);
      }
      h.restore();
    }
    h.restore();
    // Once he is live on this server (the server's hello says so): how to meet him.
    if (live) this.ticketFooter(cx, py + ph - 14 * s, pw - 20 * s);
  }

  /** The panel's frame (the live-event style), shared by the live looks. */
  private teaserFrame(px: number, py: number, pw: number, ph: number, fill: string | CanvasGradient): void {
    const s = this.ctx.view.baseScale;
    const h = this.ctx.view.hud;
    h.save();
    h.fillStyle = fill;
    h.fillRect(px, py, pw, ph);
    h.strokeStyle = '#9aa6c8';
    h.lineWidth = Math.max(2, Math.round(3 * s));
    h.strokeRect(px + 1.5 * s, py + 1.5 * s, pw - 3 * s, ph - 3 * s);
    h.strokeStyle = 'rgba(154,166,200,0.35)';
    h.lineWidth = Math.max(1, Math.round(s));
    h.strokeRect(px + 6 * s, py + 6 * s, pw - 12 * s, ph - 12 * s);
    h.restore();
  }

  /** How to meet him, with the ticket: "[ticket] HOLD AN S.S. ANNE TICKET AND WIN". */
  private ticketFooter(cx: number, y: number, maxW: number): void {
    const v = this.ctx.view;
    const s = v.baseScale;
    const h = v.hud;
    const label = 'HOLD AN S.S. ANNE TICKET AND WIN';
    const icon = Math.round(16 * s);
    const gap = 4 * s;
    const size = fitSize(v, label, 11, maxW - icon - gap);
    h.save();
    h.font = uiFont(size * s);
    const tw = h.measureText(label).width;
    h.restore();
    const x0 = cx - (tw + icon + gap) / 2;
    if (teaser.ticket) {
      h.save();
      h.imageSmoothingEnabled = false;
      h.drawImage(teaser.ticket, Math.round(x0), Math.round(y - icon / 2 - 1 * s), icon, icon);
      h.restore();
    }
    text(v, label, x0 + icon + gap, y, size, { color: '#8fd0ff', shadow: false });
  }

  /** Steven himself (frame fr of trainer.png) at scale ss, his feet at (x, y), with the passing shine. */
  private teaserSteven(x: number, y: number, ss: number, fr: number): void {
    if (!teaser.steven || !teaseCanvas) return;
    const h = this.ctx.view.hud;
    teaseCanvas.width = 18;
    teaseCanvas.height = 34;
    const c = teaseCanvas.getContext('2d') as CanvasRenderingContext2D;
    c.clearRect(0, 0, 18, 34);
    c.drawImage(teaser.steven, fr * 18, 0, 18, 34, 0, 0, 18, 34);
    const sweep = (this.t % 3.2) / 0.8;
    if (sweep < 1) {
      const band = -14 + sweep * 46;
      const lg = c.createLinearGradient(band - 3, band - 6, band + 3, band + 6);
      lg.addColorStop(0, 'rgba(255,255,255,0)');
      lg.addColorStop(0.5, 'rgba(255,255,255,0.55)');
      lg.addColorStop(1, 'rgba(255,255,255,0)');
      c.globalCompositeOperation = 'source-atop';
      c.fillStyle = lg;
      c.fillRect(0, 0, 18, 34);
      c.globalCompositeOperation = 'source-over';
    }
    h.save();
    h.imageSmoothingEnabled = false;
    // his body is centred 10.5 px into the 18 px frame (columns 3 to 17), not at 9
    h.drawImage(teaseCanvas, Math.round(x - 10.5 * ss), Math.round(y - 33 * ss), 18 * ss, 34 * ss);
    h.restore();
  }

  /** LIVE_LOOK 'arrival': Steven rides his Skarmory in over the island at dusk. */
  /** Per frame of a sheet: how far its body's top (the middle columns) sits below frame 0's, in art pixels. */
  private bobCache = new Map<CanvasImageSource, number[]>();
  private bodyBob(img: CanvasImageSource, m: { w: number; h: number; baseDurations: number[] }): number[] {
    const hit = this.bobCache.get(img);
    if (hit) return hit;
    const out: number[] = [];
    try {
      const n = m.baseDurations.length;
      const c = document.createElement('canvas');
      c.width = m.w * n;
      c.height = m.h;
      const g = c.getContext('2d', { willReadFrequently: true });
      if (!g) throw new Error('no canvas');
      g.drawImage(img, 0, 0, m.w * n, m.h, 0, 0, m.w * n, m.h);
      const data = g.getImageData(0, 0, m.w * n, m.h).data;
      const top = (f: number): number => {
        for (let y = 0; y < m.h; y++) for (let x = Math.floor(m.w / 2) - 3; x <= Math.floor(m.w / 2) + 3; x++) if ((data[(y * m.w * n + f * m.w + x) * 4 + 3] ?? 0) > 40) return y;
        return 0;
      };
      const t0 = top(0);
      for (let f = 0; f < n; f++) out.push(top(f) - t0);
    } catch {
      /* drawn without the bob */
    }
    this.bobCache.set(img, out);
    return out;
  }

  private drawArrival(px: number, py: number, pw: number, ph: number): void {
    const v = this.ctx.view;
    const s = v.baseScale;
    const h = v.hud;
    const sky = h.createLinearGradient(0, py, 0, py + ph);
    sky.addColorStop(0, '#141a3a');
    sky.addColorStop(0.55, '#5a3a6e');
    sky.addColorStop(0.8, '#e0815a');
    sky.addColorStop(1, '#f2b46a');
    this.teaserFrame(px, py, pw, ph, sky);
    const cx = px + pw / 2;
    h.save();
    h.beginPath();
    h.rect(px + 6 * s, py + 6 * s, pw - 12 * s, ph - 12 * s);
    h.clip();
    // stars fading toward the horizon, the setting sun and the island's outline
    for (let k = 0; k < 18; k++) {
      const sx = px + (((k * 61 + 17) % 100) / 100) * pw;
      const sy = py + 10 * s + ((k * 37 + 11) % 60) / 100 * ph * 0.45;
      h.globalAlpha = 0.35 + 0.35 * Math.sin(this.t * 2 + k * 1.7);
      h.fillStyle = '#e8ecf8';
      h.fillRect(Math.round(sx), Math.round(sy), Math.max(1, Math.round(s)), Math.max(1, Math.round(s)));
    }
    h.globalAlpha = 1;
    const hy = py + ph - 42 * s;
    const sun = h.createRadialGradient(cx + 40 * s, hy, 4 * s, cx + 40 * s, hy, 46 * s);
    sun.addColorStop(0, 'rgba(255,226,150,0.95)');
    sun.addColorStop(0.35, 'rgba(255,170,100,0.55)');
    sun.addColorStop(1, 'rgba(255,140,90,0)');
    h.fillStyle = sun;
    h.fillRect(px, hy - 50 * s, pw, 60 * s);
    h.fillStyle = '#1a1430';
    h.beginPath();
    h.moveTo(px, hy + 4 * s);
    const hill = [[0, 2], [0.12, -6], [0.22, -3], [0.3, -14], [0.36, -10], [0.42, -18], [0.47, -12], [0.55, -4], [0.7, -8], [0.82, 0], [1, 3]];
    for (const [u, dy] of hill) h.lineTo(px + (u as number) * pw, hy + (dy as number) * s);
    h.lineTo(px + pw, py + ph);
    h.lineTo(px, py + ph);
    h.closePath();
    h.fill();
    // the castle's towers on the ridge
    for (const [u, tw, th] of [[0.4, 5, 16], [0.44, 4, 12], [0.37, 3, 9]] as const) h.fillRect(Math.round(px + u * pw), Math.round(hy - (th + 10) * s), Math.round(tw * s), Math.round((th + 6) * s));
    // Skarmory gliding in, Steven on its back (drawn behind its body, as in the match)
    const sk = teaser.img.get('0227');
    const m = teaser.team.find((x) => x.base === '0227');
    const ss = Math.max(3, Math.round(3 * s));
    const bob = Math.sin(this.t * 2.2) * 3 * s;
    const fx = cx - 36 * s + Math.sin(this.t * 0.5) * 10 * s;
    const fy = py + ph * 0.76 + bob;
    h.fillStyle = 'rgba(0,0,0,0.25)';
    h.beginPath();
    h.ellipse(fx, hy + 10 * s, 16 * s, 3 * s, 0, 0, Math.PI * 2);
    h.fill();
    if (sk && m) {
      const durs = m.baseDurations;
      const total = durs.reduce((x, y) => x + y, 0) || 1;
      let tick = Math.floor(this.t * 60) % total;
      let f = 0;
      while (f < durs.length - 1 && tick >= (durs[f] as number)) tick -= durs[f++] as number;
      // the seat: his feet hidden behind its body, his top half above its back; he rises and dips with
      // its body as it flaps (the frame's own bob, measured from the art), not only with the glide
      const rise = this.bodyBob(sk, m)[f] ?? 0;
      this.teaserSteven(fx, fy - 7 * ss + rise * ss, Math.max(2, Math.round(2 * s)), 0);
      h.save();
      h.imageSmoothingEnabled = false;
      h.drawImage(sk, f * m.w, 0, m.w, m.h, Math.round(fx - (m.w * ss) / 2), Math.round(fy - m.ground * ss), m.w * ss, m.h * ss);
      h.restore();
    } else this.teaserSteven(fx, fy, Math.max(2, Math.round(2 * s)), 0);
    h.restore();
    text(v, '★ NOW LIVE ★', cx, py + 18 * s, 10, { align: 'center', color: '#ffd34a', shadow: false });
    text(v, 'Champion Steven has landed', cx, py + 36 * s, 14, { align: 'center', color: '#ffffff', shadow: true, maxWidth: pw - 24 * s });
    h.save();
    h.fillStyle = 'rgba(10,12,28,0.72)';
    h.fillRect(px + 6 * s, py + ph - 24 * s, pw - 12 * s, 18 * s);
    h.restore();
    this.ticketFooter(cx, py + ph - 14 * s, pw - 20 * s);
  }

  /** LIVE_LOOK 'ticket': the S.S. Anne Ticket, big and shining, with Steven beside it. */
  private drawTicketLook(px: number, py: number, pw: number, ph: number): void {
    const v = this.ctx.view;
    const s = v.baseScale;
    const h = v.hud;
    this.teaserFrame(px, py, pw, ph, 'rgba(16,18,34,0.95)');
    const cx = px + pw / 2;
    const my = py + ph / 2 + 6 * s;
    h.save();
    h.beginPath();
    h.rect(px + 6 * s, py + 6 * s, pw - 12 * s, ph - 12 * s);
    h.clip();
    // light rays turning slowly behind the ticket
    const tx = cx - 34 * s;
    h.translate(tx, my);
    h.rotate(this.t * 0.25);
    for (let k = 0; k < 10; k++) {
      h.rotate(Math.PI / 5);
      h.fillStyle = k % 2 ? 'rgba(143,208,255,0.10)' : 'rgba(255,211,74,0.10)';
      h.beginPath();
      h.moveTo(0, 0);
      h.lineTo(120 * s, -14 * s);
      h.lineTo(120 * s, 14 * s);
      h.closePath();
      h.fill();
    }
    h.setTransform(1, 0, 0, 1, 0, 0);
    h.restore();
    h.save();
    h.beginPath();
    h.rect(px + 6 * s, py + 6 * s, pw - 12 * s, ph - 12 * s);
    h.clip();
    if (teaser.ticket) {
      const k = Math.max(3, Math.round(3.5 * s));
      const bob = Math.sin(this.t * 2) * 3 * s;
      h.imageSmoothingEnabled = false;
      h.translate(Math.round(tx), Math.round(my + bob));
      h.rotate(-0.12 + Math.sin(this.t * 1.3) * 0.04);
      h.drawImage(teaser.ticket, -16 * k, -16 * k, 32 * k, 32 * k);
      // a glint crossing it every few seconds
      const g = (this.t % 2.6) / 0.6;
      if (g < 1) {
        h.globalCompositeOperation = 'lighter';
        h.globalAlpha = 0.5 * Math.sin(g * Math.PI);
        h.fillStyle = '#ffffff';
        h.beginPath();
        const gx = -16 * k + g * 32 * k;
        h.moveTo(gx - 3 * k, -10 * k);
        h.lineTo(gx + 1 * k, -10 * k);
        h.lineTo(gx - 1 * k, 10 * k);
        h.lineTo(gx - 5 * k, 10 * k);
        h.closePath();
        h.fill();
      }
    }
    h.restore();
    const r = this.t % 7;
    const fr = r < 3.5 ? 0 : r < 3.75 ? 1 : r < 6 ? 2 : 3;
    const gy = py + ph - 30 * s;
    h.save();
    h.fillStyle = 'rgba(0,0,0,0.35)';
    h.beginPath();
    h.ellipse(cx + 54 * s, gy + 4 * s, 10 * s, 3 * s, 0, 0, Math.PI * 2);
    h.fill();
    h.restore();
    this.teaserSteven(cx + 54 * s, gy + 4 * s, Math.max(2, Math.round(2 * s)), fr);
    text(v, '★ NOW LIVE ★', cx, py + 18 * s, 10, { align: 'center', color: '#ffd34a', shadow: false });
    text(v, 'The Champion is waiting', cx, py + 36 * s, 14, { align: 'center', color: '#e8ecf8', shadow: false, maxWidth: pw - 24 * s });
    this.ticketFooter(cx, py + ph - 14 * s, pw - 20 * s);
  }

  /** The live-event panels drawn last frame (a contest's opens the leaderboard). */
  private eventRects: Array<{ x: number; y: number; w: number; h: number; kind: string }> = [];

  private unsubTrades: (() => void) | null = null;
  /** Trade offers waiting for this player (the Trade button's badge). */
  private tradesWaiting = 0;

  private async checkTrades(): Promise<void> {
    if (!this.net.me.signedIn) {
      this.tradesWaiting = 0;
      return;
    }
    const n = await incomingTrades(this.net);
    if (n > this.tradesWaiting) this.message = `You have ${n} trade update${n === 1 ? '' : 's'} waiting`;
    else if (!n && this.message.includes('trade update')) this.message = '';
    this.tradesWaiting = n;
  }

  /** The column everything sits in. */
  private layout(): { cx: number; w: number; logoY: number; logoH: number; cardY: number; cardH: number } {
    const v = this.ctx.view;
    const s = v.baseScale;
    const w = Math.min(520 * s, v.width - 32 * s);
    const logoH = Math.min(v.height * 0.22, 160 * s);
    const logoY = 24 * s;
    const cardY = logoY + logoH + 16 * s;
    const cardH = 150 * s;
    return { cx: v.width / 2, w, logoY, logoH, cardY, cardH };
  }

  private rects(): Record<HubButton, Rect> {
    const v = this.ctx.view;
    const s = v.baseScale;
    const L = this.layout();
    const y = L.cardY;
    const signedIn = this.net.me.signedIn;
    return {
      // Your stats, recent matches, title, password and recovery codes (your profile).
      me: signedIn ? { x: L.cx - 196 * s, y: y + 98 * s, w: 220 * s, h: 36 * s } : { x: -999, y: -999, w: 0, h: 0 },
      signin: signedIn ? { x: -999, y: -999, w: 0, h: 0 } : { x: L.cx - 228 * s, y: y + 92 * s, w: 220 * s, h: 42 * s },
      register: signedIn ? { x: -999, y: -999, w: 0, h: 0 } : { x: L.cx + 8 * s, y: y + 92 * s, w: 220 * s, h: 42 * s },
      signout: signedIn ? { x: L.cx + 36 * s, y: y + 98 * s, w: 160 * s, h: 36 * s } : { x: -999, y: -999, w: 0, h: 0 },
      find: { x: L.cx - 170 * s, y: y + L.cardH + 26 * s, w: 340 * s, h: 66 * s },
      // Signed in: Trade, Starters (achievements and third-slot nominations), Leaderboard and Options
      // in a row; signed out, Leaderboard and Options.
      // Signed in, a row of five: Trade, Friends, Starters, Leaderboard, Options.
      trade: signedIn ? { x: L.cx - 290 * s, y: y + L.cardH + 132 * s, w: 108 * s, h: 44 * s } : { x: -999, y: -999, w: 0, h: 0 },
      friends: signedIn ? { x: L.cx - 174 * s, y: y + L.cardH + 132 * s, w: 108 * s, h: 44 * s } : { x: -999, y: -999, w: 0, h: 0 },
      starters: signedIn ? { x: L.cx - 58 * s, y: y + L.cardH + 132 * s, w: 108 * s, h: 44 * s } : { x: -999, y: -999, w: 0, h: 0 },
      board: signedIn ? { x: L.cx + 58 * s, y: y + L.cardH + 132 * s, w: 116 * s, h: 44 * s } : { x: L.cx - 174 * s, y: y + L.cardH + 132 * s, w: 168 * s, h: 44 * s },
      options: signedIn ? { x: L.cx + 182 * s, y: y + L.cardH + 132 * s, w: 108 * s, h: 44 * s } : { x: L.cx + 6 * s, y: y + L.cardH + 132 * s, w: 168 * s, h: 44 * s },
      back: { x: 24 * s, y: 24 * s, w: 140 * s, h: 44 * s },
      privacy: { x: L.cx - 40 * s, y: v.height - 30 * s, w: 80 * s, h: 22 * s },
      // The admin dashboard (only for an account the server made an administrator; the server checks again).
      admin: this.net.me.user?.role === 'admin' ? { x: 24 * s, y: 80 * s, w: 180 * s, h: 44 * s } : { x: -999, y: -999, w: 0, h: 0 },
      // What's new (the changelog), under Back (and the admin button).
      news: { x: 24 * s, y: (this.net.me.user?.role === 'admin' ? 136 : 80) * s, w: 180 * s, h: 44 * s },
    };
  }

  /** What Find a Match does right now, and why it can not. */
  private findState(): { label: string; ok: boolean; why?: string } {
    const net = this.net;
    if (!net.connected) return { label: 'Connecting...', ok: false };
    return { label: 'Find a Match (Space)', ok: true };
  }

  private find(): void {
    const f = this.findState();
    if (!f.ok) return;
    // One queue for everyone for now, so every player fills the same matches.
    this.actions.find('casual');
  }

  step(dt: number, input: Input): void {
    this.t += dt;
    if (this.chat?.focused() || this.busy || document.querySelector('.almia-modal-wrap')) {
      input.takeClicks();
      this.dialogAt = this.t;
      return;
    }
    // The Esc that just closed a dialog is not also for this screen.
    if (this.t - this.dialogAt < 0.25) {
      input.takeClicks();
      return;
    }
    const r = this.rects();
    const signedIn = this.net.me.signedIn;
    const on = (c: { x: number; y: number }, k: HubButton) => hit(c.x, c.y, r[k].x, r[k].y, r[k].w, r[k].h);
    for (const c of input.takeClicks()) {
      if (on(c, 'find')) return this.find();
      if (this.eventRects.some((e) => e.kind === 'wins' && hit(c.x, c.y, e.x, e.y, e.w, e.h))) return this.actions.leaderboards();
      if (on(c, 'back')) return this.actions.back();
      if (on(c, 'board')) return this.actions.leaderboards();
      if (on(c, 'news')) {
        this.busy = true;
        void openChangelog().then(() => (this.busy = false));
        return;
      }
      if (signedIn && on(c, 'trade')) {
        this.busy = true;
        void openTrades(this.net).then(() => {
          this.busy = false;
          void this.checkTrades();
        });
        return;
      }
      if (signedIn && on(c, 'friends')) {
        this.busy = true;
        void friendsDialog(this.net, { watch: (n) => this.actions.watchFriend(n), profile: (n) => this.actions.profile(n) }).then(() => (this.busy = false));
        return;
      }
      if (signedIn && on(c, 'starters')) {
        this.busy = true;
        void openStarters(this.net).then(() => (this.busy = false));
        return;
      }
      if (on(c, 'options')) {
        this.busy = true;
        void openOptions().then(() => (this.busy = false));
        return;
      }
      if (on(c, 'privacy')) window.open(`${this.net.base}/privacy`, '_blank', 'noopener');
      else if (this.net.me.user?.role === 'admin' && on(c, 'admin')) window.open(`${this.net.base}/admin`, '_blank', 'noopener');
      else if (!signedIn && on(c, 'signin')) void this.account('signin');
      else if (!signedIn && on(c, 'register')) void this.account('register');
      else if (signedIn && on(c, 'signout')) void this.signOut();
      else if (signedIn && on(c, 'me') && this.net.me.user) this.actions.profile(this.net.me.user.username);
    }
    if (input.pressed('Escape')) this.actions.back();
    if (input.pressed('Space') && this.net.connected && !this.chat?.typedRecently()) this.find();
  }

  private async account(mode: 'signin' | 'register'): Promise<void> {
    this.busy = true;
    const ok = await accountDialog(this.net, mode, { recovery: (codes) => recoveryCodesDialog(codes), forgot: () => recoverDialog(this.net) });
    this.busy = false;
    if (ok) {
      this.message = `Welcome, ${this.net.me.user?.username}!`;
      this.chat?.dispose();
      this.chat = new ChatPanel(this.net, { side: true, onName: (n) => void openTrainerCard(this.net, n) });
      void this.checkTrades();
    }
  }

  private async signOut(): Promise<void> {
    this.busy = true;
    await this.net.api('/api/logout', {});
    await this.net.refreshMe();
    await this.net.reconnect();
    this.busy = false;
    this.message = 'Signed out';
    this.chat?.dispose();
    this.chat = new ChatPanel(this.net, { side: true, onName: (n) => void openTrainerCard(this.net, n) });
    this.tradesWaiting = 0;
  }

  render(): void {
    const v = this.ctx.view;
    const s = v.baseScale;
    const h = v.hud;
    hubBackdrop(v, this.t);
    const L = this.layout();
    const mx = this.ctx.input.mouseX;
    const my = this.ctx.input.mouseY;
    const r = this.rects();
    const over = (k: HubButton) => hit(mx, my, r[k].x, r[k].y, r[k].w, r[k].h);
    // The game's logo, as on the title.
    if (hubLogo) {
      const k = Math.min((L.w * 1.15) / hubLogo.width, L.logoH / hubLogo.height);
      const lw = hubLogo.width * k;
      const lh = hubLogo.height * k;
      h.save();
      h.imageSmoothingEnabled = true;
      h.imageSmoothingQuality = 'high';
      h.drawImage(hubLogo, L.cx - lw / 2, L.logoY + (L.logoH - lh) / 2, lw, lh);
      h.restore();
    } else heading(v, 'Play Online', null, L.logoY + L.logoH / 2);
    const ev = this.net.events;
    this.eventRects = [];
    if (ev.length || STEVEN_TEASER) {
      const left = (t: number) => {
        const m = Math.max(0, Math.round((t - Date.now()) / 60000));
        return m >= 2880 ? `${Math.round(m / 1440)} days left` : m >= 120 ? `${Math.round(m / 60)} h left` : `${m} min left`;
      };
      // Live events: panels in the open space left of Find a Match, the first level with it and any
      // more below (clear of the button row); on a screen too narrow for them, one line above the
      // trainer card as before.
      const rf = r.find;
      const rowX = this.net.me.signedIn ? r.trade.x : r.board.x;
      const right = Math.min(rf.x, rowX) - 22 * s;
      const pw = Math.min(290 * s, right - 20 * s);
      if (pw >= 210 * s) {
        const style = EVENT_STYLE;
        const ph = (style === 'spot' ? 172 : 104) * s;
        const gap = 12 * s;
        let py = rf.y + rf.h / 2 - ph / 2;
        const px = right - pw;
        for (const e of ev) {
          const hot = e.kind === 'wins' && hit(this.ctx.input.mouseX, this.ctx.input.mouseY, px, py, pw, ph);
          this.drawEvent(e, px, py, pw, ph, style, hot, left(e.endsAt));
          this.eventRects.push({ x: px, y: py, w: pw, h: ph, kind: e.kind });
          py += ph + gap;
        }
        // clear of the trainer card above it
        if (STEVEN_TEASER && style === 'spot') this.drawTeaser(px, Math.max(py, L.cardY + L.cardH + 10 * s), pw, 204 * s);
      } else {
        const bits = ev.map((e) => `${e.name} · ${left(e.endsAt)}`);
        if (STEVEN_TEASER) bits.push(this.net.hello?.steven ? 'A new challenge · win a match to face him' : 'A new challenge');
        text(v, `★ ${bits.join('   ★ ')}`, L.cx, L.cardY - 6 * s, 14, { align: 'center', color: '#f2c24a', maxWidth: v.width - 80 * s });
      }
    }
    // Your trainer card.
    const me = this.net.me;
    const card = { x: L.cx - L.w / 2, y: L.cardY, w: L.w, h: L.cardH };
    panel(v, card.x, card.y, card.w, card.h, 18, 'rgba(18,14,34,0.9)');
    const cx = L.cx;
    if (me.signedIn && me.user) {
      const pr = me.progress;
      text(v, `${me.user.username}${pr && LEVELS_ON ? `  ·  Lv ${pr.level}` : ''}`, cx, card.y + 36 * s, 22, { align: 'center', color: INK.text, shadow: false });
      if (me.title) text(v, me.title, cx, card.y + 16 * s, 11, { align: 'center', color: INK.accent, shadow: false });
      // The trainer-level bar only while trainer levels are shown (they are hidden for now).
      if (pr && pr.next && LEVELS_ON) {
        const bw = 220 * s;
        h.fillStyle = 'rgba(74,52,36,0.25)';
        h.fillRect(cx - bw / 2, card.y + 46 * s, bw, 4 * s);
        h.fillStyle = '#f2c24a';
        h.fillRect(cx - bw / 2, card.y + 46 * s, (bw * pr.into) / pr.next, 4 * s);
      }
      const st = me.stats;
      text(v, st ? `${st.wins} wins · ${st.eliminations ?? 0} eliminations · ${st.matches} matches · ${st.catches} catches` : '', cx, card.y + 74 * s, 13, { align: 'center', color: INK.dim, shadow: false });
      button(v, 'Stats & account', r.me.x, r.me.y, r.me.w, r.me.h, over('me'), '#f4e6c8');
      button(v, 'Sign out', r.signout.x, r.signout.y, r.signout.w, r.signout.h, over('signout'), '#f4e6c8');
    } else {
      text(v, this.net.hello?.name ?? 'Guest', cx, card.y + 38 * s, 22, { align: 'center', color: INK.text, shadow: false });
      wrapText(v, 'Playing as a guest: sign in to keep the Pokémon you win.', cx, card.y + 64 * s, 12, card.w - 40 * s, 16 * s, 2, { align: 'center', color: INK.dim, shadow: false });
      button(v, 'Sign in', r.signin.x, r.signin.y, r.signin.w, r.signin.h, over('signin'), '#f4e6c8');
      button(v, 'Create account', r.register.x, r.register.y, r.register.w, r.register.h, over('register'), '#f4e6c8');
    }
    // One way in: everyone fills the same matches.
    const f = this.findState();
    button(v, f.label, r.find.x, r.find.y, r.find.w, r.find.h, f.ok && over('find'), f.ok ? undefined : '#44405a');
    text(v, 'Ten trainers, one island, one winner.', cx, r.find.y + r.find.h + 22 * s, 12, { align: 'center', color: '#cfc6ea', maxWidth: v.width - 60 * s });
    if (me.signedIn) button(v, this.tradesWaiting ? `Trade (${this.tradesWaiting})` : 'Trade', r.trade.x, r.trade.y, r.trade.w, r.trade.h, over('trade'), this.tradesWaiting ? undefined : '#f4e6c8');
    if (me.signedIn) {
      // Friends: with friend requests and unread messages waiting.
      const waiting = (dmStore()?.total ?? 0) + this.net.social.friends.filter((f) => f.relation === 'incoming').length;
      button(v, waiting ? `Friends (${waiting})` : 'Friends', r.friends.x, r.friends.y, r.friends.w, r.friends.h, over('friends'), waiting ? undefined : '#f4e6c8');
    }
    if (me.signedIn) button(v, 'Starters', r.starters.x, r.starters.y, r.starters.w, r.starters.h, over('starters'), '#f4e6c8');
    button(v, 'Leaderboard', r.board.x, r.board.y, r.board.w, r.board.h, over('board'), '#f4e6c8');
    button(v, 'Options', r.options.x, r.options.y, r.options.w, r.options.h, over('options'), '#f4e6c8');
    const sy = r.options.y + r.options.h + 34 * s;
    text(v, this.net.connected ? `Connected${this.net.ping ? ` · ${this.net.ping} ms` : ''}` : 'Connecting...', cx, sy, 12, { align: 'center', color: this.net.connected ? '#9fe8b8' : '#ffe2a0' });
    if (this.message) text(v, this.message, cx, sy + 22 * s, 13, { align: 'center', color: '#f4ecdc', maxWidth: v.width - 60 * s });
    if (this.net.hello?.server === 'demo') text(v, 'DEMO SERVER: progress here is separate', cx, sy + 42 * s, 11, { align: 'center', color: '#ff9a9a' });
    button(v, 'Back (Esc)', r.back.x, r.back.y, r.back.w, r.back.h, over('back'), '#f4e6c8');
    if (me.user?.role === 'admin') button(v, 'Admin dashboard', r.admin.x, r.admin.y, r.admin.w, r.admin.h, over('admin'), '#f4e6c8');
    button(v, "What's new", r.news.x, r.news.y, r.news.w, r.news.h, over('news'), '#f4e6c8');
    if (changelogUnseen()) {
      // a dot until this browser opens the newest update
      const h = v.hud;
      h.save();
      h.fillStyle = '#e8483a';
      h.beginPath();
      h.arc(r.news.x + r.news.w - 6 * s, r.news.y + 6 * s, 6 * s, 0, Math.PI * 2);
      h.fill();
      h.restore();
    }
    text(v, 'Privacy', cx, r.privacy.y + 15 * s, 11, { align: 'center', color: over('privacy') ? '#f4ecdc' : '#9f97bb' });
  }
}

const TEAM_LABEL: Record<PrivateRules['teams'], string> = { solo: 'Everyone for themselves', duos: 'Teams of two', squads: 'Teams of four', pick: 'Players pick a team' };

/**
 * A private lobby: the code to share, who is in, and the rules (the host changes them; everyone
 * sees). The host starts it; then everyone rolls a starter and the match begins.
 */
export class PrivateLobbyScreen implements Screen {
  private chat: ChatPanel | null = null;
  private box: HTMLDivElement | null = null;
  private unsub: (() => void) | null = null;
  private t = 0;

  constructor(
    private readonly ctx: GameContext,
    private readonly net: Connection,
    private readonly onLeave: () => void,
  ) {}

  enter(): void {
    this.chat = new ChatPanel(this.net);
    this.box = el('div', 'almia-panel almia-center beside-chat');
    overlayRoot().appendChild(this.box);
    this.unsub = this.net.on((m) => {
      if (m.t !== 'private') return;
      if (!m.lobby) return this.onLeave();
      this.draw();
    });
    this.draw();
  }

  exit(): void {
    this.unsub?.();
    this.chat?.dispose();
    this.box?.remove();
  }

  private draw(): void {
    const box = this.box;
    const l = this.net.privateLobby;
    if (!box || !l) return;
    const host = l.host === l.you;
    const send = (rules: Partial<PrivateRules>) => this.net.send({ t: 'private', a: 'rules', rules });
    box.replaceChildren();
    const head = el('div');
    head.style.display = 'flex';
    head.style.justifyContent = 'space-between';
    head.style.alignItems = 'center';
    const title = el('div');
    title.append(el('h2', '', 'Private lobby'), el('div', 'almia-note', host ? 'You host: share the code, set the rules, start when ready.' : `${l.host} hosts this lobby.`));
    const codeBox = el('div');
    codeBox.style.textAlign = 'right';
    const code = el('div', 'almia-code', l.code);
    const copy = el('button', 'almia-small alt', 'Copy code');
    copy.onclick = () => {
      void navigator.clipboard?.writeText(l.code).then(() => (copy.textContent = 'Copied'));
    };
    codeBox.append(code, copy);
    head.append(title, codeBox);
    box.append(head);
    // Who is in.
    box.append(el('h3', '', `Trainers · ${l.members.length}/${l.rules.size}${l.rules.bots && l.members.length < l.rules.size ? ' (the rest of the seats fill up)' : ''}`));
    for (const m of l.members) {
      const row = el('div', 'almia-row');
      const nm = el('span', 'nm', `${m.name === l.host ? '♛ ' : ''}${m.name}${m.name === l.you ? ' (you)' : ''}`);
      if (m.picked !== undefined) nm.append(el('span', 'sub', m.picked ? 'Starter picked' : 'Picking a starter...'));
      row.append(nm);
      if (l.rules.teams === 'pick') {
        const sel = el('select');
        for (let t = 1; t <= 4; t++) {
          const o = el('option', '', `Team ${t}`);
          o.value = String(t);
          if (m.team === t) o.selected = true;
          sel.append(o);
        }
        sel.disabled = m.name !== l.you || l.state !== 'open';
        sel.onchange = () => this.net.send({ t: 'private', a: 'team', team: Number(sel.value) });
        row.append(sel);
      }
      if (host && m.name !== l.you && l.state === 'open') {
        const kick = el('button', 'almia-small alt', 'Remove');
        kick.onclick = () => this.net.send({ t: 'private', a: 'kick', name: m.name });
        row.append(kick);
      }
      box.append(row);
    }
    // The rules.
    box.append(el('h3', '', 'Rules'));
    const grid = el('div', 'almia-rules');
    const locked = !host || l.state !== 'open';
    const select = (label: string, value: string, options: Array<[string, string]>, on: (v: string) => void) => {
      const s = el('select');
      for (const [v, t] of options) {
        const o = el('option', '', t);
        o.value = v;
        if (v === value) o.selected = true;
        s.append(o);
      }
      s.disabled = locked;
      s.onchange = () => on(s.value);
      grid.append(el('label', '', label), s);
    };
    const check = (label: string, value: boolean, on: (v: boolean) => void) => {
      const c = el('input');
      c.type = 'checkbox';
      c.checked = value;
      c.disabled = locked;
      c.onchange = () => on(c.checked);
      const wrap = el('div');
      wrap.append(c);
      grid.append(el('label', '', label), wrap);
    };
    select('Trainers', String(l.rules.size), [2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => [String(n), String(n)]), (v) => send({ size: Number(v) }));
    check('Fill empty seats', l.rules.bots, (v) => send({ bots: v }));
    select('Teams', l.rules.teams, Object.entries(TEAM_LABEL) as Array<[string, string]>, (v) => send({ teams: v as PrivateRules['teams'] }));
    select('Starter level', String(l.rules.level), [5, 10, 15, 20, 30, 40, 50].map((n) => [String(n), `Level ${n}`]), (v) => send({ level: Number(v) }));
    select('Storm', String(l.rules.storm), [['0.5', 'Slow (half speed)'], ['0.75', 'Slower'], ['1', 'Normal'], ['1.5', 'Fast'], ['2', 'Very fast (double)']], (v) => send({ storm: Number(v) }));
    check('Rare-item chest', l.rules.rareChest, (v) => send({ rareChest: v }));
    box.append(grid, el('div', 'almia-note', 'Private matches are for fun: wins, stats and Pokémon from them are not kept.'));
    const actions = el('div', 'almia-actions');
    const leave = el('button', 'almia-btn alt', 'Leave');
    leave.onclick = () => this.net.send({ t: 'private', a: 'leave' });
    actions.append(leave);
    if (host) {
      const start = el('button', 'almia-btn', l.state === 'picking' ? 'Starting...' : 'Start the match');
      start.disabled = l.state !== 'open';
      start.onclick = () => this.net.send({ t: 'private', a: 'start' });
      actions.append(start);
    }
    box.append(actions);
  }

  step(dt: number, input: Input): void {
    this.t += dt;
    input.takeClicks();
  }

  render(): void {
    const v = this.ctx.view;
    backdrop(v);
  }
}

/**
 * Waiting for the match to fill: who is in, and how long until it starts (empty seats get computer
 * trainers). A party waits here first for everyone to pick. The match itself starts from main.ts,
 * whatever screen is up when the server says so.
 */
/** m:ss */
const clockOf = (sec: number): string => `${Math.floor(Math.ceil(sec) / 60)}:${String(Math.ceil(sec) % 60).padStart(2, '0')}`;
/** A start time as the player reads a clock ("6:06 PM"), to the minute. */
export const timeOfDay = (ms: number): string => new Date(Math.round(ms / 60000) * 60000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

export class LobbyScreen implements Screen {
  private chat: ChatPanel | null = null;
  private players: string[] = [];
  private startsIn: number | null = null;
  private need = 0;
  /** Real players a match needs before computer trainers fill the rest (the server says). */
  private min = 5;
  private size = 10;
  /** An administrator's lobby: they may start it now, alone or with whoever is here (the server checks). */
  private admin = false;
  private mode: QueueMode | undefined;
  /** Short of players: seconds until computer trainers fill in (a countdown then starts). */
  private botsIn: number | null = null;
  private bots = false;
  /** 8 or more real players: no computer trainers join. */
  private humansOnly = false;
  /** Scheduled matches: this one's start on this device's clock. */
  private at: number | null = null;
  private unsub: (() => void) | null = null;
  private t = 0;

  constructor(
    private readonly ctx: GameContext,
    private readonly net: Connection,
    private readonly onLeave: (why?: string) => void,
    /** Stay queued and use the menus (the queue's mini window shows the countdown). */
    private readonly onBrowse?: () => void,
  ) {}

  enter(): void {
    this.chat = new ChatPanel(this.net, { side: true, onName: (n) => void openTrainerCard(this.net, n) });
    this.unsub = this.net.on((m) => {
      if (m.t === 'lobby') {
        this.players = m.players;
        this.startsIn = m.startsIn;
        this.need = m.need ?? 0;
        this.size = m.size;
        this.min = m.min ?? Math.ceil(m.size / 2);
        this.admin = !!m.admin;
        this.mode = m.mode;
        this.botsIn = m.botsIn ?? null;
        this.bots = !!m.bots;
        this.humansOnly = !!m.humansOnly;
        // From the countdown, not the server's clock (the two clocks can disagree).
        this.at = m.at !== undefined && m.startsIn !== null ? Date.now() + m.startsIn * 1000 : null;
      } else if (m.t === 'unqueued') this.onLeave(m.text);
    });
  }

  exit(): void {
    this.unsub?.();
    this.chat?.dispose();
  }

  private leaveRect(): Rect {
    const v = this.ctx.view;
    const s = v.baseScale;
    if (!this.onBrowse) return { x: v.width / 2 - 110 * s, y: v.height / 2 + 232 * s, w: 220 * s, h: 50 * s };
    return { x: v.width / 2 + 8 * s, y: v.height / 2 + 232 * s, w: 220 * s, h: 50 * s };
  }

  /** Keep browsing: the menus, still queued. */
  private browseRect(): Rect | null {
    if (!this.onBrowse) return null;
    const v = this.ctx.view;
    const s = v.baseScale;
    return { x: v.width / 2 - 228 * s, y: v.height / 2 + 232 * s, w: 220 * s, h: 50 * s };
  }

  /** Administrators only (for testing): start now, with computer trainers filling the rest. Players
   *  wait for the lobby to fill or its countdown to run out. */
  private startNowRect(): Rect | null {
    if (!this.admin) return null;
    if (this.startsIn !== null && this.startsIn < 4) return null;
    const v = this.ctx.view;
    const s = v.baseScale;
    return { x: v.width / 2 - 110 * s, y: v.height / 2 + 176 * s, w: 220 * s, h: 50 * s };
  }

  step(dt: number, input: Input): void {
    this.t += dt;
    if (this.startsIn !== null) this.startsIn = Math.max(0, this.startsIn - dt);
    if (this.botsIn !== null) this.botsIn = Math.max(0, this.botsIn - dt);
    const b = this.leaveRect();
    const sn = this.startNowRect();
    const br = this.browseRect();
    if (this.onBrowse && input.pressed('Escape')) return this.onBrowse();
    for (const c of input.takeClicks()) {
      if (br && this.onBrowse && hit(c.x, c.y, br.x, br.y, br.w, br.h)) return this.onBrowse();
      if (sn && hit(c.x, c.y, sn.x, sn.y, sn.w, sn.h)) {
        this.net.send({ t: 'startNow' });
        this.startsIn = Math.min(this.startsIn ?? 2, 2);
      } else if (hit(c.x, c.y, b.x, b.y, b.w, b.h)) {
        this.net.send({ t: 'leaveQueue' });
        return this.onLeave(party(this.net) ? 'You left the queue (your party too)' : undefined);
      }
    }
  }

  render(): void {
    const v = this.ctx.view;
    const s = v.baseScale;
    hubBackdrop(v, this.t);
    const dots = '.'.repeat(1 + (Math.floor(this.t * 2) % 3));
    const party = this.net.social.party;
    const waitingParty = this.startsIn === null && party && party.members.length > 1;
    const picked = party?.members.filter((m) => m.picked).length ?? 0;
    const sub = waitingParty
      ? `Your party is picking starters (${picked}/${party.members.length})`
      : this.need > 0
        ? this.botsIn !== null
          ? `Waiting for players · starting in ${Math.ceil(this.botsIn)}s`
          : `Waiting for ${this.need} more player${this.need === 1 ? '' : 's'}`
        : this.startsIn === null
          ? 'Joining the queue'
          : this.at !== null
            ? `Starts in ${clockOf(this.startsIn)} · browse the menus meanwhile`
            : `Starting in ${Math.ceil(this.startsIn)}s`;
    heading(v, this.at !== null && !waitingParty ? `Your match: ${timeOfDay(this.at)}` : `Finding trainers${dots}`, sub, 80 * s);
    const pw = 460 * s;
    const px = v.width / 2 - pw / 2;
    const py = v.height / 2 - 170 * s;
    panel(v, px, py, pw, 340 * s, 18, 'rgba(18,14,34,0.9)');
    text(v, `${this.players.length} / ${this.size} trainers`, v.width / 2, py + 34 * s, 18, { align: 'center', color: INK.accent, shadow: false });
    const row = this.size > 10 ? 22 : 27;
    for (let i = 0; i < this.size; i++) {
      const y = py + 66 * s + i * row * s;
      const name = this.players[i];
      text(v, name ?? (i < this.players.length ? '' : 'waiting...'), v.width / 2, y, 15, { align: 'center', color: name ? INK.text : INK.dim, shadow: false });
    }
    const b = this.leaveRect();
    const sn = this.startNowRect();
    if (sn) button(v, 'Start now (admin)', sn.x, sn.y, sn.w, sn.h, hit(this.ctx.input.mouseX, this.ctx.input.mouseY, sn.x, sn.y, sn.w, sn.h));
    button(v, 'Leave queue', b.x, b.y, b.w, b.h, hit(this.ctx.input.mouseX, this.ctx.input.mouseY, b.x, b.y, b.w, b.h), '#f4e6c8');
    const br = this.browseRect();
    if (br) button(v, 'Browse menus (Esc)', br.x, br.y, br.w, br.h, hit(this.ctx.input.mouseX, this.ctx.input.mouseY, br.x, br.y, br.w, br.h));
  }
}

const party = (net: Connection) => (net.social.party?.members.length ?? 0) > 1;

interface ExtractInfo {
  match: string | null;
  party?: Array<{ name: string; level: number; shiny: boolean; taken?: boolean; fromPc?: boolean; owned?: boolean }>;
  picks?: number;
  outcome?: string;
}

/** The result, drawn over the last of the match; a winner (or a voucher carrier) picks Pokémon to keep. */
export class OnlineEndScreen implements Screen {
  private t = 0;
  private info: ExtractInfo | null = null;
  private note = '';
  private sending = false;

  constructor(
    private readonly ctx: GameContext,
    private readonly net: Connection,
    private readonly behind: Screen,
    private readonly outcome: 'win' | 'loss',
    private readonly place: number,
    private readonly onDone: () => void,
    /** Knocked out while the match goes on: watch the rest of it (your squad first). */
    private readonly onWatch: (() => void) | null = null,
  ) {}

  enter(): void {
    if (this.net.me.signedIn) {
      // The server writes the match result as it closes; ask a moment later.
      window.setTimeout(() => void this.load(), 600);
    }
  }

  private async load(): Promise<void> {
    const r = await this.net.api<ExtractInfo>('/api/extract');
    this.info = r.match ? r : null;
  }

  private pickRects(): Rect[] {
    const v = this.ctx.view;
    const s = v.baseScale;
    const pw = 520 * s;
    const px = v.width / 2 - pw / 2;
    const y0 = v.height / 2 + 30 * s;
    const bw = (pw - 80 * s - 12 * s) / 2;
    return (this.info?.party ?? []).map((_, i) => ({ x: px + 40 * s + (i % 2) * (bw + 12 * s), y: y0 + Math.floor(i / 2) * 44 * s, w: bw, h: 38 * s }));
  }

  /**
   * The panel's box and where its buttons sit. With Pokémon to keep it is the full panel; otherwise
   * it is only as tall as what it says (title, placing, the guest note), with no empty space.
   */
  private layout(): { py: number; ph: number; btnY: number } {
    const v = this.ctx.view;
    const s = v.baseScale;
    if (this.net.me.signedIn && this.info?.picks) {
      const ph = 420 * s;
      return { py: v.height / 2 - ph / 2 - 20 * s, ph, btnY: v.height / 2 + 196 * s };
    }
    let body = 104;                                  // title and placing
    if (!this.net.me.signedIn) body = 200;           // the guest note under them (up to three lines)
    else if (this.net.progress && LEVELS_ON) body = 222;
    const ph = (body + 52 + 24) * s;
    const py = v.height / 2 - ph / 2;
    return { py, ph, btnY: py + body * s };
  }

  private doneRect(): Rect {
    const v = this.ctx.view;
    const s = v.baseScale;
    const y = this.layout().btnY;
    if (this.onWatch) return { x: v.width / 2 + 6 * s, y, w: 220 * s, h: 52 * s };
    return { x: v.width / 2 - 110 * s, y, w: 220 * s, h: 52 * s };
  }

  private watchRect(): Rect {
    const v = this.ctx.view;
    const s = v.baseScale;
    return { x: v.width / 2 - 226 * s, y: this.layout().btnY, w: 220 * s, h: 52 * s };
  }

  step(dt: number, input: Input): void {
    this.t += dt;
    const d = this.doneRect();
    for (const c of input.takeClicks()) {
      if (hit(c.x, c.y, d.x, d.y, d.w, d.h)) return this.onDone();
      const w = this.watchRect();
      if (this.onWatch && hit(c.x, c.y, w.x, w.y, w.w, w.h)) return this.onWatch();
      const info = this.info;
      if (!info || !info.picks || this.sending) continue;
      this.pickRects().forEach((r, i) => {
        const m = info.party?.[i];
        if (m && !m.taken && !m.fromPc && !m.owned && hit(c.x, c.y, r.x, r.y, r.w, r.h)) void this.extract(i);
      });
    }
    if (this.t > 1 && input.pressed('Escape')) this.onDone();
  }

  private async extract(i: number): Promise<void> {
    if (!this.info?.match) return;
    this.sending = true;
    const r = await this.net.api<{ ok?: boolean; name?: string }>('/api/extract', { match: this.info.match, index: i });
    this.sending = false;
    this.note = r.ok ? `${r.name} was sent to your PC` : (r.error ?? 'Could not extract');
    await this.load();
  }

  render(alpha: number, frameDt: number): void {
    const v = this.ctx.view;
    const s = v.baseScale;
    this.behind.render(alpha, frameDt);
    const h = v.hud;
    h.fillStyle = `rgba(6,3,14,${0.72 * Math.min(1, this.t / 0.8)})`;
    h.fillRect(0, 0, v.width, v.height);
    const pw = 520 * s;
    const { py, ph } = this.layout();
    const px = v.width / 2 - pw / 2;
    panel(v, px, py, pw, ph, 22, 'rgba(18,14,34,0.92)');
    const win = this.outcome === 'win';
    text(v, win ? 'VICTORY' : 'ELIMINATED', v.width / 2, py + 50 * s, 40, { align: 'center', color: win ? INK.accent : INK.bad, shadow: false });
    text(v, win ? (this.place === 1 && this.net.social.party ? 'Your squad is the last standing!' : 'Last trainer standing!') : `You placed #${this.place}`, v.width / 2, py + 86 * s, 16, { align: 'center', color: INK.dim, shadow: false });
    const prog = this.net.progress;
    if (prog && this.net.me.signedIn && LEVELS_ON) {
      const total = prog.xp.reduce((n, x) => n + x.xp, 0);
      const up = prog.after.level > prog.before.level;
      text(v, `+${total} XP${up ? `  ·  Level ${prog.after.level}!` : `  ·  Level ${prog.after.level}`}`, v.width / 2, py + 134 * s, 15, { align: 'center', color: up ? INK.accent : INK.text, shadow: false });
      const lines = prog.xp.map((x) => `${x.what} +${x.xp}`).join('  ·  ');
      wrapText(v, lines, v.width / 2, py + 152 * s, 11, pw - 60 * s, 14 * s, 2, { align: 'center', color: INK.dim, shadow: false });
      if (ACHIEVEMENTS_ON) prog.achievements.slice(0, 2).forEach((a, i) => {
        text(v, `★ ${a.name}${a.title ? ` · new title: ${a.title}` : ''}${a.look ? ' · new look' : ''}`, v.width / 2, py + 186 * s + i * 18 * s, 13, { align: 'center', color: '#c2611a', shadow: false, maxWidth: pw - 40 * s });
      });
    }
    const mx = this.ctx.input.mouseX;
    const my = this.ctx.input.mouseY;
    if (!this.net.me.signedIn) {
      wrapText(v, win ? 'You won as a guest, so nothing could be kept. Sign in next time to keep a Pokémon from every win.' : 'Sign in to keep your stats and the Pokémon you win.', v.width / 2, py + 140 * s, 14, pw - 80 * s, 20 * s, 3, { align: 'center', color: INK.text, shadow: false });
    } else if (this.info?.picks) {
      text(v, `Keep ${this.info.picks > 1 ? `up to ${this.info.picks} Pokémon` : 'one Pokémon'}: it goes to your PC on the server`, v.width / 2, py + 232 * s, 14, { align: 'center', color: INK.blue, shadow: false, maxWidth: pw - 60 * s });
      this.pickRects().forEach((r, i) => {
        const m = this.info?.party?.[i];
        if (!m) return;
        button(v, `${m.shiny ? '★ ' : ''}${m.name} Lv ${m.level}${m.taken ? '  ✓' : m.fromPc ? ' · from your PC' : m.owned ? ' · you have one' : ''}`, r.x, r.y, r.w, r.h, !m.taken && !m.fromPc && !m.owned && hit(mx, my, r.x, r.y, r.w, r.h), m.taken || m.fromPc || m.owned ? '#44405a' : '#f4e6c8');
      });
    }
    if (this.note) text(v, this.note, v.width / 2, py + ph - 110 * s, 14, { align: 'center', color: INK.good, shadow: false });
    const d = this.doneRect();
    button(v, this.net.privateLobby ? 'Back to the lobby' : 'Back', d.x, d.y, d.w, d.h, hit(mx, my, d.x, d.y, d.w, d.h));
    if (this.onWatch) {
      const w = this.watchRect();
      button(v, 'Watch the rest', w.x, w.y, w.w, w.h, hit(mx, my, w.x, w.y, w.w, w.h), '#f4e6c8');
    }
  }
}
