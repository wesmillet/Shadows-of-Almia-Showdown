/**
 * Visitors who roam the island alongside the battle royale:
 *   - the Wandering Merchant, whose stall (Space beside him) sells rare items;
 *   - Ace Trainer Celeste, who takes on anyone who asks (a one-on-one battle with
 *     a strong team); beat her and she hands over a random Pokémon (shiny 1 in 50);
 *   - Hoopa, who floats about until the player talks to it, then opens a ring
 *     portal: a legendary comes through as a boss, and when it is worn down to
 *     its last HP it joins whoever beat it;
 *   - Lugia, asleep under Tide Lake: a Super Rod cast into the lake can hook it (a small
 *     chance, src/sim/fishing.ts); it bursts out and lands on the shore as a legendary. Once the
 *     darkness swallows the lake it is Shadow Lugia instead (level 100, snagged, never caught).
 * Each happens once per match (the merchant and Celeste stay all match).
 */
import { isDev } from '../dev';
import { dirFromVector } from '../core/math';
import { CONFIG, SPECIES } from './data';
import type { BattleEvent } from './battle';
import type { Mon, Trainer } from './entities';
import { activeParty, partySize } from './entities';
import type { Match } from './match';
import { joinBehavior } from './party';
import { canStand, tryMove } from './movement';
import { drawTeam, rewardTms, type Shop, type ShopEntry } from './town';
import { TM_LIST } from './items';
import { TownsfolkCrew } from './townsfolk';
import { formAtLevel } from './evolution';
import type { Rng } from '../core/rng';
import { SpriteRegistry } from '../sprites/pokemonSprite';

/** The merchant's stock: rare things the town stalls do not carry (evolution stones are the towns' to sell; the Lucky Egg is only his). */
const MERCHANT_STOCK: Array<[string, number]> = [
  ['rare-candy', 1200], ['super-rod', 4000], ['master-ball', 25000], ['extraction-voucher', 6000],
  ['leftovers', 2200], ['life-orb', 2600], ['max-revive', 8000], ['lucky-egg', 2500],
];

/** Celeste's team. */
// Celeste's team: six drawn from these, three ranged and three melee, so no two bouts are the same.
const ACE_RANGED = ['0282', '0196', '0350', '0407', '0818', '0936'];
const ACE_MELEE = ['0212', '0373', '0461', '0475', '0784', '0998'];
const ACE_TEAM = [...ACE_RANGED, ...ACE_MELEE];
/** How many random TMs beating Celeste also gives [min, max]. */
/** TMs Celeste gives when beaten: none (set [min, max] to give some). */
const ACE_TMS: [number, number] | undefined = undefined;

/**
 * Every species Celeste may give: the game's ordinary species, all of them. Left out: legendary and
 * Mythical species (species.json class), Mega forms, the hand-fetched variant folders (shiny sets,
 * shadows, Hoopa Unbound: any dex with a "-" that is not a regional form) and
 * species with no shiny colours (the prize is always shiny). Regional forms (Alolan, Galarian) count.
 */
export function celestePrizePool(): string[] {
  return [...SPECIES.values()].filter((sp) => celesteEligible(sp.dex)).map((sp) => sp.dex);
}

/**
 * Whether Celeste may hand over `dex`: an ordinary species (species.json class, from PokeAPI's
 * is_legendary and is_mythical, is empty), not a Mega, not a variant folder, with shiny colours.
 * Checked on the pick and again on the form it is given in, so an evolution can never turn a
 * prize into something she must not give.
 */
export function celesteEligible(dex: string): boolean {
  const sp = SPECIES.get(dex);
  if (!sp || sp.class || sp.megaOf || sp.exclusive) return false;
  if (dex.includes('-') && !/-(alola|galar|hisui|paldea)$/.test(dex)) return false;
  return SpriteRegistry.hasShiny(dex);
}

/** Celeste's prize for a team whose best level is `top`: a random eligible species, at the form that level reaches when that form is eligible too. */
export function celestePrize(rng: Rng, top: number): string {
  const pool = celestePrizePool();
  const picked = pool[rng.int(0, pool.length - 1)] as string;
  const grown = formAtLevel(picked, top, rng);
  return celesteEligible(grown) ? grown : picked;
}
/** What can come through Hoopa's portal. */
// Rotated Nov 20 (was Ho-Oh, Suicune, Latios, Rayquaza, Raikou, Koraidon, Miraidon, Zacian, Zamazenta):
// Articuno, Zapdos, Moltres, Entei, Kyogre, Groudon, Dialga, Palkia.
const PORTAL_LEGENDS = ['0144', '0145', '0146', '0244', '0382', '0383', '0483', '0484'];
/** Legendaries with a shiny set of their own (a separate folder) instead of shiny colours. */
const SHINY_SETS: Record<string, string> = { '0384': '0384-shiny' };
const LUGIA = '0249';
/** Shadow Lugia: SpriteCollab's own Shadow form of Lugia (sprite/0249/0001). */
const SHADOW_LUGIA = '0249-shadow';
/** Hoopa's true form, if a Pokémon you steer hits it. */
const HOOPA_UNBOUND = '0720-unbound';
/** What Hoopa calls out of the storm when you talk to it inside the darkness. */
const SHADOW_MEWTWO = '0150-shadow';

type Walker = { npc: Trainer; goal: { x: number; y: number } | null; wait: number };

export interface Portal {
  x: number;
  y: number;
  /** Seconds since it opened; the legend steps out at 1.6 s, the ring closes at 4 s. */
  t: number;
  dex: string;
  out: Mon | null;
  /** The player who asked Hoopa (the legendary battles them). */
  by?: Trainer | null;
  /** Opened inside the storm: a shadow legendary comes through (Shadow Mewtwo). */
  shadow?: boolean;
}

export class Visitors {
  merchant: Walker | null = null;
  ace: Walker | null = null;
  aceState: 'idle' | 'battle' | 'won' = 'idle';
  aceFoe: Trainer | null = null;
  aceReadyAt = 0;
  hoopa: Mon | null = null;
  hoopaGoal: { x: number; y: number } | null = null;
  hoopaUsed = false;
  portal: Portal | null = null;
  lugiaDone = false;
  /** Lugia's entrance in progress: the lake churns, Lugia bursts out (Guardian Signs' Lugia sheet), then leaps ashore. */
  lugiaIntro: { t: number; L: Mon; from: { x: number; y: number }; to: { x: number; y: number }; stage: number; shadow?: boolean; by?: Trainer | null } | null = null;
  /** The player battling Celeste. */
  aceHuman: Trainer | null = null;
  /** The wandering townsfolk and, some matches, the Breeder (townsfolk.ts). */
  folk: TownsfolkCrew | null = null;

  constructor(private readonly m: Match) {
    if (m.mirror) return;
    const rng = m.rng;
    const spot = (minFromPlayer = 30) => {
      for (let i = 0; i < 200; i++) {
        const x = rng.int(10, m.ground.cols - 10) + 0.5;
        const y = rng.int(10, m.ground.rows - 10) + 0.5;
        if (!m.ground.reachable(Math.floor(x), Math.floor(y))) continue;
        if (Math.hypot(x - m.player.x, y - m.player.y) < minFromPlayer) continue;
        return { x, y };
      }
      return { x: m.centerX + 6, y: m.centerY + 6 };
    };
    // The merchant: a stall that walks.
    const ms = spot();
    const merchant = m.makeTrainer('Wandering Merchant', 'merchant', false, ms.x, ms.y);
    const stock: ShopEntry[] = MERCHANT_STOCK.map(([id, price]) => ({ id, price }));
    // Now and then (stormMaskChance; every match in tester mode) a Storm Mask: the one way to last in
    // the storm. Ultra Ball loot can hold one too (1%: loot.json).
    const dk = CONFIG.darkness as { stormMaskChance?: number; stormMaskPrice?: number };
    if (isDev() || rng.chance(dk.stormMaskChance ?? 0.05)) stock.unshift({ id: 'storm-mask', price: dk.stormMaskPrice ?? 20000, left: 1 });  // one per match
    m.npcs.push(merchant);
    m.shops.push({ npc: merchant, town: 'Wandering', name: 'Wandering Merchant', stock } as Shop);
    this.merchant = { npc: merchant, goal: null, wait: 0 };
    // Celeste.
    const as = spot();
    const ace = m.makeTrainer('Ace Trainer Celeste', 'ace', false, as.x, as.y);
    m.npcs.push(ace);
    this.ace = { npc: ace, goal: null, wait: 0 };
    // Hoopa, floating somewhere away from the start, in only some matches (hoopaChance;
    // ?hoopa=1 in the address, or tester mode, src/dev.ts, brings it every match).
    const forced = isDev() || (typeof location !== 'undefined' && new URLSearchParams(location.search).get('hoopa') === '1');
    if (forced || rng.chance(CONFIG.visitors.hoopaChance)) {
      const hs = spot(45);
      const h = m.makeMon('0720', 50, null, hs.x, hs.y);
      h.npc = 'hoopa';
      h.calm = 1e9;
      h.busy = 1e9;
      // Never worn down: the third hit from a Pokémon you steer unbinds it instead (hoopaStruck).
      h.maxHp = h.hp = 99999;
      m.wilds.push(h);
      this.hoopa = h;
    }
    this.folk = new TownsfolkCrew(m);
  }

  // ---------------------------------------------------------------- stepping

  /** Visitors the player has already been told about (once each, the first time they come near). */
  private announced = new Set<string>();

  private announce(key: string, x: number, y: number, text: string): void {
    // Once for each player, the first time they come near.
    for (const seat of this.m.seats) {
      const p = seat.trainer;
      const k = `${key}:${p.id}`;
      if (this.announced.has(k) || !p.alive || Math.hypot(x - p.x, y - p.y) > 14) continue;
      this.announced.add(k);
      this.m.noticeFor(p, text, 3.2);
    }
  }

  /** The human nearest a point (any player online; you offline). */
  private nearestHuman(x: number, y: number): Trainer {
    let best = this.m.player;
    let bd = Infinity;
    for (const seat of this.m.seats) {
      const t = seat.trainer;
      if (!t.alive) continue;
      const d = Math.hypot(t.x - x, t.y - y);
      if (d < bd) {
        bd = d;
        best = t;
      }
    }
    return best;
  }

  step(dt: number): void {
    const m = this.m;
    if (this.merchant) this.announce('merchant', this.merchant.npc.x, this.merchant.npc.y, 'A Wandering Merchant is nearby: rare items for sale (Space to shop)');
    if (this.ace && this.aceState === 'idle') this.announce('ace', this.ace.npc.x, this.ace.npc.y, 'Ace Trainer Celeste is looking for a challenge (Space to battle)');
    if (this.hoopa && !this.hoopaUsed) this.announce('hoopa', this.hoopa.x, this.hoopa.y, 'Hoopa is floating nearby, giggling... (Space to talk)');
    if (this.merchant) this.walk(this.merchant, dt, 2.0);
    if (this.ace && this.aceState === 'idle') this.walk(this.ace, dt, 2.4);
    if (this.folk) {
      if (this.folk.breeder) {
        this.announce('breeder', this.folk.breeder.npc.x, this.folk.breeder.npc.y, 'A Pokémon Breeder is wandering nearby, hoping to trade an Egg... (Space to talk)');
        this.walk(this.folk.breeder, dt, 1.6);
      }
      for (const w of this.folk.walkers) this.walk(w, dt, 1.4);
      // The stranger keeps to the forest.
      if (this.folk.disguise) this.walk(this.folk.disguise, dt, 1.3, (x, y) => this.m.ground.biomeAt(Math.floor(x), Math.floor(y)) === 'forest');
      this.folk.step(dt);
    }
    if (this.aceFoe) {
      // Her battle team holds its ground, facing the player she battles.
      const f = this.aceFoe;
      const h = this.aceHuman ?? m.player;
      f.moving = false;
      f.dir = dirFromVector(h.x - f.x, h.y - f.y, f.dir);
    }
    this.stepHoopa(dt);
    // The portal's legendary and Lugia's entrance belong to the player who brought them.
    m.withSeat(this.portal?.by ?? null, () => this.stepPortal(dt));
    m.withSeat(this.lugiaIntro?.by ?? null, () => this.stepLugia(dt));
  }

  /** Walks a visitor between far-apart points on the island; they stop for anyone standing close. */
  private walk(w: Walker, dt: number, speed: number, keep: (x: number, y: number) => boolean = () => true): void {
    const m = this.m;
    const n = w.npc;
    const h = this.nearestHuman(n.x, n.y);
    if (Math.hypot(h.x - n.x, h.y - n.y) < 3) {
      n.moving = false;
      n.dir = dirFromVector(h.x - n.x, h.y - n.y, n.dir);
      return;
    }
    if (w.wait > 0) {
      w.wait -= dt;
      n.moving = false;
      return;
    }
    if (!w.goal) {
      for (let i = 0; i < 30 && !w.goal; i++) {
        const a = m.rng.range(0, Math.PI * 2);
        const r = m.rng.range(18, 40);
        const x = n.x + Math.cos(a) * r;
        const y = n.y + Math.sin(a) * r;
        if (m.ground.reachable(Math.floor(x), Math.floor(y)) && keep(x, y)) w.goal = { x, y };
      }
      if (!w.goal) return;
    }
    const d = m.nav.dir(n.x, n.y, w.goal.x, w.goal.y);
    if (!d) {
      w.goal = null;
      w.wait = m.rng.range(5, 12);
      n.moving = false;
      return;
    }
    const moved = tryMove(m.ground, n, d.x * speed * dt, d.y * speed * dt, 0.2);
    n.dir = dirFromVector(d.x, d.y, n.dir);
    m.afterTrainerMove(n, moved);
    if (moved < speed * dt * 0.1) {
      w.goal = null;
      w.wait = 1;
    }
  }

  private stepHoopa(dt: number): void {
    const h = this.hoopa;
    if (!h) return;
    h.calm = 1e9;
    if (this.hoopaUsed) {
      // Its work done, Hoopa fades away.
      h.visual.alpha = Math.max(0, h.visual.alpha - dt * 0.5);
      if (h.visual.alpha <= 0) {
        this.m.wilds = this.m.wilds.filter((w) => w !== h);
        this.hoopa = null;
      }
      return;
    }
    // Drifts about slowly, never far from where it started.
    if (!this.hoopaGoal || Math.hypot(this.hoopaGoal.x - h.x, this.hoopaGoal.y - h.y) < 0.3) {
      const a = this.m.rng.range(0, Math.PI * 2);
      const x = h.homeX + Math.cos(a) * this.m.rng.range(1, 6);
      const y = h.homeY + Math.sin(a) * this.m.rng.range(1, 4);
      this.hoopaGoal = canStand(this.m.ground, x, y, 0.2) ? { x, y } : { x: h.homeX, y: h.homeY };
    }
    const dx = this.hoopaGoal.x - h.x;
    const dy = this.hoopaGoal.y - h.y;
    const d = Math.hypot(dx, dy) || 1;
    const step = Math.min(d, 0.9 * dt);
    h.x += (dx / d) * step;
    h.y += (dy / d) * step;
    h.dir = dirFromVector(dx, dy, h.dir);
    if (h.anim.action !== 'Walk') h.anim.play('Walk');
  }

  // ---------------------------------------------------------------- talking

  /** The visitor the player can talk to, if one is in reach. */
  near(reach = 1.8): 'ace' | 'hoopa' | null {
    const p = this.m.player;
    if (this.ace && this.aceState === 'idle' && Math.hypot(this.ace.npc.x - p.x, this.ace.npc.y - p.y) <= reach) return 'ace';
    if (this.hoopa && !this.hoopaUsed && Math.hypot(this.hoopa.x - p.x, this.hoopa.y - p.y) <= reach + 0.6) return 'hoopa';
    return null;
  }

  /** Space beside Celeste: a one-on-one battle with her strong team. */
  challengeAce(): string {
    const m = this.m;
    const a = this.ace;
    if (!a || this.aceState !== 'idle') return '';
    if (m.time < this.aceReadyAt) return `Celeste: "Catch your breath first. ${Math.ceil(this.aceReadyAt - m.time)}s."`;
    if (m.player.duelId) return '';
    if (!activeParty(m.player).length) return 'Celeste: "Come back with a Pokémon that can fight."';
    const lvl = Math.min(100, Math.max(15, Math.max(...m.player.party.map((x) => x.level)) + 3));
    const foe = m.makeTrainer('Ace Trainer Celeste', 'ace', false, a.npc.x, a.npc.y);
    foe.visitor = true;
    for (const dex of drawTeam(m.rng, ACE_RANGED, ACE_MELEE, 6, (d) => SPECIES.has(d))) {
      const mon = m.makeMon(dex, lvl, foe, foe.x, foe.y + 1);
      mon.behavior = 'aggressive';
      foe.party.push(mon);
    }
    m.placeParty(foe);
    m.trainers.push(foe);
    m.npcs = m.npcs.filter((n) => n !== a.npc);
    this.aceFoe = foe;
    this.aceHuman = m.player;
    this.aceState = 'battle';
    m.startDuel(m.player, foe);
    return `Celeste: "Let's see if you're worth my best!" (Lv ${lvl})`;
  }

  /** Space beside Hoopa: it opens a portal and something legendary comes through. */
  askHoopa(): string {
    const m = this.m;
    const h = this.hoopa;
    if (!h || this.hoopaUsed) return '';
    this.hoopaUsed = true;
    // The ring opens a few tiles from the player, on open ground.
    const p = m.player;
    let at = { x: p.x + 3, y: p.y };
    for (let i = 0; i < 24; i++) {
      const a = (i / 24) * Math.PI * 2;
      const x = p.x + Math.cos(a) * 3.5;
      const y = p.y + Math.sin(a) * 3.5;
      if (canStand(m.ground, x, y, 0.4) && m.ground.reachable(Math.floor(x), Math.floor(y))) {
        at = { x, y };
        break;
      }
    }
    // Asked inside the storm, Hoopa reaches into the darkness instead: Shadow Mewtwo comes through.
    const storm = m.isDark(p.x, p.y) && SPECIES.has(SHADOW_MEWTWO);
    const pool = PORTAL_LEGENDS.filter((d) => SPECIES.has(d));
    const dex = storm ? SHADOW_MEWTWO : (pool[m.rng.int(0, pool.length - 1)] as string);
    this.portal = { x: at.x, y: at.y, t: 0, dex, out: null, shadow: storm, by: p };
    h.anim.play('Charge', { restart: true });
    m.battle.events.push({ type: 'scene-fx', id: 'fx_190', x: at.x, y: at.y, scale: 3, ground: true, tint: storm ? '#5a1f8f' : '#5b8cff', shake: storm ? 0.5 : 0, epic: storm });
    if (storm) return 'Hoopa: "Out here in the storm? Let\'s see what the dark is hiding!" A black ring tears open...';
    return 'Hoopa: "Ta-da! Want to see something AMAZING?" A ring portal opens!';
  }

  private stepPortal(dt: number): void {
    const po = this.portal;
    if (!po) return;
    po.t += dt;
    if (!po.out && po.t >= 1.6) {
      const m = this.m;
      const top = Math.max(1, ...m.player.party.map((x) => x.level));
      // Well above your team: your best level + portalLevelOver, never below portalLevelMin.
      const v = CONFIG.visitors as { portalLevelOver?: number; portalLevelMin?: number };
      const lvl = Math.min(100, Math.max(v.portalLevelMin ?? 60, top + (v.portalLevelOver ?? 20)));
      const sl = CONFIG.shadowLugia;
      const sh = po.shadow ? { dex: po.dex, shiny: false } : this.legendShiny(po.dex);
      const L = m.makeMon(sh.dex, po.shadow ? sl.level : lvl, null, po.x, po.y, sh.shiny);
      this.makeLegend(L);
      if (po.shadow) this.makeShadow(L);
      L.visual.scale = 0.15;
      L.visual.flash = 1;
      m.wilds.push(L);
      po.out = L;
      // It challenges the player to a one-on-one bout (a trainer-style battle); if they can't fight
      // right now it stays out as a wild boss anyone can wear down.
      const bout = m.startLegendBout(L);
      if (po.shadow) {
        m.battle.events.push({ type: 'scene-fx', id: 'fx_114', x: L.x, y: L.y, scale: 3.6, ground: true, fps: 12, tint: '#3a1458', shake: 0.6, epic: true });
        m.battle.events.push({ type: 'notice', text: bout ? `${L.name} tears out of the dark portal and attacks!` : `${L.name} tears out of the dark portal!`, seconds: 3.5 });
      } else m.battle.events.push({ type: 'notice', text: bout ? `${L.name} came through the portal and challenges you! Wear it down, then catch it with a ball` : `${L.name} came through the portal! Wear it down, then catch it with a ball`, seconds: 3.5 });
    }
    if (po.out && po.out.visual.scale < 1) po.out.visual.scale = Math.min(1, po.out.visual.scale + dt * 1.5);
    if (po.out && po.out.visual.flash > 0) po.out.visual.flash = Math.max(0, po.out.visual.flash - dt * 1.5);
    if (po.t >= 4) {
      if (po.out) po.out.visual.flash = 0;
      this.portal = null;
    }
  }

  /**
   * A shadow legendary (Shadow Lugia, Shadow Mewtwo): config shadowLugia's HP multiplier, Shadow
   * Storm on a timer, balls bounce off, and only a Snag Machine under snagBelow HP takes it.
   */
  private makeShadow(L: Mon): void {
    const sl = CONFIG.shadowLugia;
    L.shadow = true;
    L.maxHp = L.hp = Math.round(L.stats.hp * sl.hpMult);
    L.shadowStormT = (sl.stormEvery[0] as number) * 0.6;
  }

  /** Hits Hoopa has taken (see hoopaStruck), and when the last one counted. */
  private hoopaHits = 0;
  private hoopaHitAt = -Infinity;

  /**
   * A Pokémon the player steers hit Hoopa (match.ts calls this with the step's battle events; only
   * a steered Pokémon can hit it, battle.ts isEnemy). It shrugs off the first two hits with a
   * warning; the third unbinds it into Hoopa Unbound at level 100, which battles that player
   * one-on-one. Hits under half a second apart (one multi-hit move, a beam) count once. Once a
   * match, and Hoopa is gone afterwards.
   */
  hoopaStruck(events: readonly BattleEvent[]): void {
    const h = this.hoopa;
    if (!h || this.hoopaUsed || !SPECIES.has(HOOPA_UNBOUND)) return;
    const hit = events.find((e) => e.type === 'hit' && e.target === h);
    if (!hit || hit.type !== 'hit') return;
    const m = this.m;
    h.hp = h.maxHp;
    if (m.time - this.hoopaHitAt < 0.5) return;
    this.hoopaHitAt = m.time;
    this.hoopaHits++;
    if (this.hoopaHits < 3) {
      h.visual.flash = 1;
      const text = this.hoopaHits === 1 ? 'Hoopa: "Hey! Quit it!"' : 'Hoopa: "One more and you\'ll be sorry!"';
      m.withSeat(hit.attacker.owner, () => m.noticeFor(m.player, text, 2.5));
      return;
    }
    m.withSeat(hit.attacker.owner, () => this.unbind(h));
  }

  private unbind(h: Mon): void {
    const m = this.m;
    this.hoopaUsed = true;
    this.portal = null;
    m.wilds = m.wilds.filter((w) => w !== h);
    this.hoopa = null;
    const L = m.makeMon(HOOPA_UNBOUND, 100, null, h.x, h.y);
    this.makeLegend(L);
    L.dir = h.dir;
    L.visual.scale = 0.3;
    L.visual.flash = 1;
    m.wilds.push(L);
    m.battle.events.push({ type: 'scene-fx', id: 'fx_190', x: L.x, y: L.y, scale: 4.2, ground: true, tint: '#c03a2b', shake: 0.8 });
    m.battle.events.push({ type: 'scene-fx', id: 'fx_114', x: L.x, y: L.y, scale: 3.4, ground: true, fps: 12, tint: '#5a1f8f' });
    m.battle.events.push({ type: 'notice', text: 'Hoopa: "That HURT! Fine... no more holding back!" Hoopa is unbound!', seconds: 3.5 });
    const bout = m.startLegendBout(L);
    if (!bout) L.visual.scale = 1;
    m.battle.events.push({ type: 'notice', text: bout ? 'Hoopa Unbound (Lv 100) battles you! Wear it down or catch it' : 'Hoopa Unbound (Lv 100) is loose!', seconds: 3.5 });
  }

  /** A legendary boss: triple HP, angry at anyone near, and it yields instead of fainting. */
  /** A legendary is shiny 1 in 100 (catch.legendShinyChance): its shiny set when it has one, else shiny colours. */
  private legendShiny(dex: string): { dex: string; shiny: boolean } {
    const chance = (CONFIG.catch as typeof CONFIG.catch & { legendShinyChance?: number }).legendShinyChance ?? 0.01;
    if (!this.m.rng.chance(chance)) return { dex, shiny: false };
    const set = SHINY_SETS[dex];
    if (set && SPECIES.has(set)) return { dex: set, shiny: false };
    return { dex, shiny: SpriteRegistry.hasShiny(dex) };
  }

  private makeLegend(L: Mon): void {
    L.legend = true;
    L.landBoss = true;
    L.maxHp = L.hp = L.maxHp * 3;
    L.behavior = 'aggressive';
  }

  // ---------------------------------------------------------------- Lugia

  private stepLugia(dt: number): void {
    const m = this.m;
    const lake = m.ground.features?.lake;
    // A leap in progress: along an arc from the water to the shore.
    for (const w of m.wilds) {
      const lp = w.leap;
      if (!lp) continue;
      lp.t += dt;
      const k = Math.min(1, lp.t / lp.dur);
      w.x = w.px = lp.fx + (lp.tx - lp.fx) * k;
      w.y = w.py = lp.fy + (lp.ty - lp.fy) * k;
      if (k >= 1) {
        w.leap = null;
        w.anim.play('Idle', { restart: true });
        // A big landing ring for Lugia, a small one for a fish leaping ashore.
        m.battle.events.push({ type: 'scene-fx', id: 'fx_070', x: w.x, y: w.y, scale: lp.h >= 3 ? 2.4 : 0.9, ground: true });
      }
    }
    this.stepLugiaIntro(dt);
    void lake;
  }

  /** True while Lugia can still be hooked this match (a Super Rod in Tide Lake, src/sim/fishing.ts). */
  lugiaAvailable(): boolean {
    return !this.lugiaDone && !!this.m.ground.features?.lake && SPECIES.has(LUGIA);
  }

  /** True when a point is in Tide Lake (its ellipse, a tile of margin). */
  inTideLake(x: number, y: number): boolean {
    const lake = this.m.ground.features?.lake;
    return !!lake && ((x - lake.x) / (lake.rx + 1)) ** 2 + ((y - lake.y) / (lake.ry + 1)) ** 2 < 1;
  }

  /** True when a Super Rod cast to this point would draw Shadow Lugia: Tide Lake, swallowed by the darkness, Lugia still below. */
  shadowLugiaWaits(x: number, y: number): boolean {
    return this.lugiaAvailable() && SPECIES.has(SHADOW_LUGIA) && this.inTideLake(x, y) && this.m.isDark(x, y);
  }

  /**
   * Shadow Lugia takes the bait (fishing.ts, a Super Rod in the darkened lake): the same entrance
   * as Lugia (SpriteCollab's Shadow Lugia sprites) in a black aura, at config shadowLugia.level. See Match.stepLegendMon for how it
   * fights and Match.snagShadow for the only way to take it.
   */
  summonShadowLugia(from: { x: number; y: number }): boolean {
    return this.summonLugia(from, true);
  }

  /** Lugia takes the bait: it bursts out of the water at `from` (the bobber) and leaps ashore by the player. */
  summonLugia(from: { x: number; y: number }, shadow = false): boolean {
    if (!this.lugiaAvailable()) return false;
    const m = this.m;
    const lake = m.ground.features?.lake as { x: number; y: number };
    const p = m.player;
    this.lugiaDone = true;
    let to = { x: p.x + 2.5, y: p.y };
    for (let i = 0; i < 24; i++) {
      const a = Math.atan2(lake.y - p.y, lake.x - p.x) + ((i % 2 ? 1 : -1) * Math.ceil(i / 2) * Math.PI) / 12;
      const x = p.x + Math.cos(a) * 4.5;
      const y = p.y + Math.sin(a) * 4.5;
      if (canStand(m.ground, x, y, 0.4)) {
        to = { x, y };
        break;
      }
    }
    const top = Math.max(1, ...p.party.map((x) => x.level));
    const sl = CONFIG.shadowLugia;
    const sh = shadow ? { dex: SHADOW_LUGIA, shiny: false } : this.legendShiny(LUGIA);
    const L = m.makeMon(sh.dex, shadow ? sl.level : Math.min(100, Math.max(70, top + 15)), null, from.x, from.y, sh.shiny);
    this.makeLegend(L);
    if (shadow) {
      L.shadow = true;
      L.maxHp = L.hp = Math.round(L.stats.hp * sl.hpMult);
      L.shadowStormT = (sl.stormEvery[0] as number) * 0.6;
      // Its kit: the beam it sweeps, a dark pulse, a shadow ball, and Psychic.
      L.moves = ['aeroblast', 'dark-pulse', 'shadow-ball', 'psychic'];
      L.cooldowns = L.moves.map(() => 0);
    }
    // Hidden under the water until it bursts out (and nobody's enemy until it lands).
    L.visual.alpha = 0;
    L.calm = 1e9;
    L.busy = 5;
    L.leap = { t: 0, dur: 99, h: 0, fx: from.x, fy: from.y, tx: from.x, ty: from.y };
    m.wilds.push(L);
    this.lugiaIntro = { t: 0, L, from, to, stage: 0, shadow, by: p };
    m.battle.events.push({ type: 'notice', text: shadow ? 'You hooked it... the black lake heaves!' : 'Something huge took the bait... Tide Lake churns!', seconds: 2.5 });
    return true;
  }

  /** The entrance, beat by beat: ripples, the burst out of the water, the leap ashore. */
  private stepLugiaIntro(dt: number): void {
    const s = this.lugiaIntro;
    if (!s) return;
    const m = this.m;
    s.t += dt;
    const { from, to, L } = s;
    if (s.stage === 0) {
      // Rings spreading on the water.
      const ring = s.shadow ? '#8a3dff' : undefined;
      for (const [i, r] of [1.6, 2.6, 3.6].entries()) m.battle.events.push({ type: 'scene-fx', id: ['fx_225', 'fx_226', 'fx_229'][i] as string, x: from.x, y: from.y, scale: r, ground: true, fps: 9, tint: ring });
      s.stage = 1;
    } else if (s.stage === 1 && s.t >= 1.1) {
      // Lugia bursts out of the lake (Guardian Signs' own Lugia sheet), in a column of spray. The sheet
      // is Lugia diving head first, so it is turned over: head up, out of the water.
      const ink = s.shadow ? '#5a1f8f' : undefined;
      m.battle.events.push({ type: 'scene-fx', id: 'fx_135', x: from.x, y: from.y, scale: 2.6, lift: 2.2, fps: 7, rotation: Math.PI, shake: 0.7, tint: ink, epic: true });
      m.battle.events.push({ type: 'scene-fx', id: 'fx_081', x: from.x, y: from.y, scale: 3.2, tint: ink });
      m.battle.events.push({ type: 'scene-fx', id: 'fx_070', x: from.x, y: from.y, scale: 3.6, ground: true, tint: ink });
      m.battle.events.push({ type: 'notice', text: s.shadow ? 'SHADOW LUGIA rises from the storm-black lake!' : 'Lugia bursts out of the lake!', seconds: 3 });
      s.stage = 2;
    } else if (s.stage === 2 && s.t >= 2.0) {
      // Then it leaps ashore beside the player and turns to fight.
      L.visual.alpha = 1;
      L.leap = { t: 0, dur: 1.2, h: 3.5, fx: from.x, fy: from.y, tx: to.x, ty: to.y };
      L.anim.play('Hop', { restart: true, loop: false });
      L.busy = 1.6;
      s.stage = 3;
    } else if (s.stage === 3 && !L.leap) {
      L.calm = 0;
      const bout = m.startLegendBout(L);
      if (s.shadow && !bout) {
        // The player is busy (another battle, say): Shadow Lugia circles, untouchable, and waits.
        L.calm = 1e9;
        s.stage = 4;
        s.t = 0;
        m.battle.events.push({ type: 'notice', text: 'Shadow Lugia circles over the shore, waiting for you...', seconds: 3 });
        return;
      }
      m.battle.events.push({ type: 'scene-fx', id: 'fx_067', x: L.x, y: L.y, scale: 2.4, ground: true, shake: 0.5, epic: true });
      this.lugiaIntro = null;
    } else if (s.stage === 4) {
      // Waiting on the player: the bout starts the moment they are free; gone if they fall or take too long.
      if (!m.player.alive || m.finalStarted || s.t > 30 || L.fainted || L.captured) {
        m.wilds = m.wilds.filter((w) => w !== L);
        m.battle.events.push({ type: 'scene-fx', id: 'fx_114', x: L.x, y: L.y, scale: 3.4, ground: true, fps: 12, tint: '#3a1458' });
        m.battle.events.push({ type: 'notice', text: 'Shadow Lugia sank back into the black water...', seconds: 3 });
        this.lugiaIntro = null;
        return;
      }
      if (m.startLegendBout(L)) {
        m.battle.events.push({ type: 'scene-fx', id: 'fx_067', x: L.x, y: L.y, scale: 2.4, ground: true, shake: 0.5, epic: true });
        this.lugiaIntro = null;
      } else L.calm = 1e9;
    }
  }


  // ---------------------------------------------------------------- outcomes

  /** A legendary was knocked out or left without being caught: Lugia is gone for the match. */
  legendGone(L: Mon): void {
    if (L.dex === LUGIA) this.lugiaDone = true;
  }

  /** A legendary worn down to its last HP joins whoever's Pokémon did it (not Lugia: it escapes, and only a ball catches it). */
  legendYields(L: Mon, by: Mon | null): void {
    const m = this.m;
    const t = by?.owner;
    if (!t || !L.legend) return;
    L.legend = false;
    L.landBoss = false;
    L.wild = false;
    L.owner = t;
    L.maxHp = Math.round(L.maxHp / 3);
    L.hp = Math.max(1, Math.round(L.maxHp * 0.5));
    L.target = null;
    this.m.battle.interrupt(L);
    L.status = null;
    L.behavior = joinBehavior(t);
    m.wilds = m.wilds.filter((w) => w !== L);
    if (L.dex === LUGIA) {
      // Lugia never joins for being beaten: only a ball catches it. Worn down, it dives back into the lake.
      L.captured = true;
      this.lugiaDone = true;
      m.battle.events.push({ type: 'scene-fx', id: 'fx_175', x: L.x, y: L.y, scale: 2.4, ground: true, shake: 0.4, tint: '#9fd8ff' });
      m.noticeFor(t, t.isPlayer ? 'Lugia dives back into the lake! Only a ball can catch it' : 'Lugia dives back into the lake', 3.5);
      return;
    }
    if (partySize(t) >= m.partyCap) {
      // No room: it flies off, leaving the trainer a voucher to remember it by.
      L.captured = true;
      if (t.isPlayer) m.giveItem(t, 'extraction-voucher', 1);
      m.noticeFor(t, t.isPlayer ? `${L.name} wanted to join, but your party is full. It leaves you an Extraction Voucher` : `${L.name} flew off`, 3.5);
      return;
    }
    t.party.push(L);
    if (t.duelId) L.stowed = true;
    m.noticeFor(t, t.isPlayer ? `${L.name} acknowledges your strength and joins your team!` : `${L.name} joined ${t.name}'s team!`, 3.5);
  }

  /** After each step: Celeste's battle won or lost. */
  check(): void {
    this.m.withSeat(this.aceHuman, () => this.checkAce());
  }

  private checkAce(): void {
    const m = this.m;
    const foe = this.aceFoe;
    if (!foe || this.aceState !== 'battle') return;
    const pl = m.player;
    const lost = pl.alive && !pl.party.some((x) => !x.fainted && !x.captured);
    const won = !foe.party.some((x) => !x.fainted && !x.captured);
    if (!lost && !won) return;
    foe.alive = false;
    for (const x of foe.party) x.captured = true;
    m.trainers = m.trainers.filter((t) => t !== foe);
    this.aceFoe = null;
    if (this.ace) {
      this.ace.npc.x = this.ace.npc.px = foe.x;
      this.ace.npc.y = this.ace.npc.py = foe.y;
      m.npcs.push(this.ace.npc);
    }
    if (won) {
      this.aceState = 'won';
      // And 2 or 3 TMs (into the bag, or a ball at her feet when it is full).
      const tms = rewardTms(m.rng, ACE_TMS, TM_LIST.map((t) => t.id));
      const spill = tms.filter((id) => !m.giveItem(pl, id, 1)).map((id) => ({ id, count: 1 }));
      if (spill.length) m.placeBall('cherish', spill, pl.x, pl.y + 1);
      if (tms.length) m.battle.events.push({ type: 'notice', text: `Celeste hands you ${tms.length} TMs!`, seconds: 3 });
      // A random shiny from every eligible ordinary species (each equally likely), met at the form its
      // level reaches (a level 40 pick of Charmander is a Charizard) when that form can be shiny too.
      const top = Math.max(1, ...pl.party.map((x) => x.level));
      const dex = celestePrize(m.rng, top);
      m.battle.events.push({ type: 'scene-fx', id: 'fx_239', x: pl.x, y: pl.y, scale: 2.4, lift: 1, fps: 10 });
      m.battle.events.push({ type: 'scene-fx', id: 'fx_175', x: pl.x, y: pl.y, scale: 2.4, ground: true, fps: 10, tint: '#ffd6f0' });
      if (partySize(pl) >= m.partyCap) {
        // No room for a Pokémon: she hands over a voucher (and some money) instead.
        m.giveItem(pl, 'extraction-voucher', 1);
        pl.money += 2000;
        m.battle.events.push({ type: 'notice', text: 'Celeste: "Your team is full? Then take this." An Extraction Voucher and ₽2000!', seconds: 4 });
      } else {
        // Shiny only now and then (wild.prizeShinyChance), still far above the wild odds.
        const shiny = m.rng.chance(CONFIG.wild.prizeShinyChance);
        const prize = m.makeMon(dex, top, pl, pl.x, pl.y + 0.8, shiny);
        prize.behavior = joinBehavior(pl);
        pl.party.push(prize);
        m.battle.events.push({ type: 'notice', text: `Celeste: "You earned this." She gives you ${prize.shiny ? 'a shiny' : 'her'} ${prize.name}!`, seconds: 4 });
      }
    } else {
      // A friendly bout: she patches your team up and you may try again later.
      this.aceState = 'idle';
      this.aceReadyAt = m.time + 60;
      for (const x of pl.party) {
        if (x.captured) continue;
        x.fainted = false;
        x.hp = Math.max(1, Math.round(x.maxHp * 0.25));
        x.status = null;
        x.anim.play('Idle', { restart: true });
        x.x = x.px = pl.x;
        x.y = x.py = pl.y + 0.6;
      }
      m.battle.events.push({ type: 'notice', text: 'Celeste wins this one. She patched your Pokémon up. Try again in a minute', seconds: 3.5 });
    }
  }
}

/** Every species a visitor can bring into a match (main.ts preloads their sprites). */
export const VISITOR_DEXES = ['0720', HOOPA_UNBOUND, SHADOW_MEWTWO, LUGIA, ...PORTAL_LEGENDS, ...ACE_TEAM];
