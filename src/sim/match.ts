/**
 * Match state and the fixed-step simulation: the player and their party,
 * wild Pokémon by biome, AI trainers, items, the Ranger outpost, the
 * darkness and the battle system. Pure: no canvas access.
 */
import { DIR_VECTORS, dirFromVector, type Dir8 } from '../core/math';
import type { Input } from '../core/input';
import { Rng } from '../core/rng';
import type { GroundRenderer, Biome } from '../ground/types';
import { AnimPlayer, SpriteRegistry } from '../sprites/pokemonSprite';
import { decide, partyHpFraction, type AiWorld } from './ai';
import { botStarter, botState, botTick, duelBegins, duelHands, pilotLead, setCatchTarget, shopAt, shopFor, spares, THROW_ONLY_BALLS, throwOnlyTarget, wantsCatch } from './bot';
import { BattleSystem, type BattleEvent } from './battle';
import { ballBelow, ballModifier, newThrow, rollCatch, stepThrow, targetVisual, tooStrongForBalls, type Throw } from './catching';
import { legendKey } from './starters';
import { type MoveDef, CONFIG, MOVES, MOVE_SLOTS, SPAWNS, SPECIES, bodyRadius, canLearnTm, effectiveness, hitPad, move, movesAt, pickMoves, movesLearnedBetween, moveSpeed, SIGNATURE_LEVEL, signatureMoves, starterMoves, species, statLevel, statsAtLevel, tmRefusal } from './data';
import { inDarkness, newDarkness, stepDarkness, type DarknessState } from './darkness';
import type { GroundItem, InventorySlot, Mon, Trainer } from './entities';
import { activeParty, incapable, lead, partySize } from './entities';
import { ballOfTier, isGear, ITEMS, rollLoot, rollTier, TM_LIST, type BallKind, type LootTier } from './items';
import { canStand, moveAround, setWalking, tryMove } from './movement';
import { DEV_CHEST, rareChest } from '../dev';
import { loadChest, saveChest } from '../chest';
import { Nav } from './nav';
import { areaContains, makeArea, moveReach, type Area } from './battle';
import { withStadium, type Stadium, type StadiumGround } from './stadium';
import { STEVEN_SCENE, StevenChallenge, stevenAi, stevenConfig } from './steven';
import { isDev } from '../dev';
import { SHOPS, challengerLevel, drawTeam, inArena, koMoney, rewardTms, stallStock, type Challenge, type MapNpc, type Shop } from './town';
import { Visitors } from './visitors';
import { applyEvolution, EVOLVE_SECONDS, EVOLVE_SWAP, FORM_SECONDS, FORM_SWAP, finalForm, formAtLevel, pickEvolution, stoneEvolution } from './evolution';
import { baseDex, canMega, megaFormOf, stoneFor } from './mega';
import { startFishing, stepFishing, type FishingState } from './fishing';
import { newSeat, type MatchOutcome, type Seat } from './seat';
import { gainXp, isRoaming, joinBehavior, nextBehavior, type Behavior, shareKnockoutXp, stepParty, xpForKnockout, xpToNext, type PartyWorld } from './party';
import { pickStrong, rarePlacements, weightedPicks, type RareConfig, type SpawnRow, type StrongConfig, type StrongPool } from './spawning';

const AI_NAMES: Array<[string, string]> = [
  ['Rook', 'trainer_a'],
  ['Marlo', 'trainer_b'],
  ['Wynne', 'trainer_c'],
  ['Brigg', 'trainer_d'],
  ['Tamsin', 'trainer_e'],
  ['Dale', 'trainer_f'],
  ['Juniper', 'trainer_g'],
  ['Corin', 'trainer_a'],
  ['Petra', 'trainer_b'],
  ['Ansel', 'trainer_c'],
  ['Lark', 'trainer_d'],
  ['Odette', 'trainer_e'],
  ['Fenwick', 'trainer_f'],
  ['Sable', 'trainer_g'],
];

export interface MatchDeps {
  ground: GroundRenderer;
  rng: Rng;
  sprites: SpriteRegistry;
}

export type { MatchOutcome } from './seat';

/** The most of one item a storage chest stack holds. */
export const CHEST_STACK_MAX = 9999;
/** How many slots chests had before they kept just one: saved chests are never cut below this. */
export const CHEST_OLD_SLOTS = 10;

/**
 * A chest from its saved list: CONFIG.items.storageSlots slots (one now), each stacking one item.
 * Chests saved when they held ten keep those stacks (up to CHEST_OLD_SLOTS) until they are taken out.
 */
export function chestBox(saved: Array<{ id: string; count: number }> | null): Array<InventorySlot | null> {
  const kept = (saved ?? []).filter((e) => e && ITEMS[e.id] && e.count > 0).slice(0, CHEST_OLD_SLOTS);
  const box = new Array<InventorySlot | null>(Math.max(CONFIG.items.storageSlots, kept.length)).fill(null);
  kept.forEach((e, i) => (box[i] = { id: e.id, count: e.count }));
  return box;
}

/** The most of one item a chest stack takes (rare items are capped, config items.chestCaps). */
export function chestCap(id: string): number {
  const caps = (CONFIG.items as { chestCaps?: Record<string, number> }).chestCaps ?? {};
  const c = caps[id] ?? (ITEMS[id]?.effect === 'mega' ? caps.megaStone : undefined);
  return c === undefined ? CHEST_STACK_MAX : c;
}

/** The Wandering Merchant's mask: one to a trainer (bag and chest stack), one sold a match, never handed on. */
const STORM_MASK = 'storm-mask';

/** The most of an item a trainer can carry (config items.carryCaps; Infinity when uncapped). */
export function carryCap(id: string): number {
  const caps = (CONFIG.items as { carryCaps?: Record<string, number> }).carryCaps ?? {};
  return caps[id] ?? Infinity;
}

let nextId = 1;

/** One side of a one-on-one trainer battle. */
/** What the Castle Champion can hand over as a shiny prize. */
const CHAMPION_SHINIES = ['0448', '0445', '0130', '0149', '0373', '0376', '0248', '0635', '0887', '0706', '0143'];

export interface DuelSide {
  trainer: Trainer;
  /** The Pokémon out on the field, or null between Pokémon. */
  mon: Mon | null;
  /** Where the trainer stands for the battle. */
  spotX: number;
  spotY: number;
  /** Match time the next Pokémon comes out (a rival's automatic pick). */
  nextAt: number;
  /** The player has to choose the next Pokémon. */
  awaitingPick: boolean;
  /** Match time the trainer can switch Pokémon again mid-battle (duel.switchCooldown). */
  switchReadyAt?: number;
  /** Where the player chose to throw their next Pokémon (duel.throwRadius from them), or none: random. */
  aimAt?: { x: number; y: number } | null;
  /** A send-out ball is in the air: its Pokémon comes out where it lands. */
  throwing?: boolean;
  /** Which way the opponent is (unit vector). */
  fx: number;
  fy: number;
}

/**
 * A one-on-one trainer battle: both parties go back into their balls, each
 * trainer sends out one Pokémon, and they fight until one side has nobody left.
 */
export interface Duel {
  id: number;
  a: DuelSide;
  b: DuelSide;
  cx: number;
  cy: number;
  state: 'intro' | 'fight' | 'over';
  /** Seconds in the current state. */
  t: number;
  winner: Trainer | null;
  /** The final battle: the crystal's field is the battle area (a rectangle) instead of the usual ring. */
  bounds?: { x0: number; y0: number; x1: number; y1: number };
  /** Fought in the stadium (Steven): the camera follows the Pokémon instead of fixing on the field's middle. */
  stadium?: boolean;
  /** Stalemate watch (stalemate()): the active pair's HP when it last changed, and seconds since. */
  quietHp?: number;
  quietT?: number;
}

/** A town's storage chest: its bottom-centre (tiles) and the town. */
export interface StorageChest {
  x: number;
  y: number;
  town: string;
}

/** Something the player can use with Space when standing by it. */
export type Service = { kind: 'shop'; shop: Shop } | { kind: 'challenge' } | { kind: 'healer'; index: number } | { kind: 'chest'; index: number };

/** Chest spots per island (the ground is shared by every match played on it). */
const CHEST_SPOTS = new WeakMap<object, StorageChest[]>();

/** "2 min" or "90s" for the Storm Mask's messages. */
function maskTime(secs: number): string {
  return secs % 60 ? `${secs}s` : `${secs / 60} min`;
}

/** Ordinary wild spawns of one species keep at least this far apart (tiles) when the land's table allows. */
const SAME_SPECIES_GAP = 7;

export class Match {
  readonly ground: GroundRenderer;
  readonly rng: Rng;
  readonly sprites: SpriteRegistry;
  readonly battle: BattleSystem;
  time = 0;
  /** Every human in the match (one offline); `seat` is the one being stepped or acting now. */
  seats: Seat[] = [];
  seat!: Seat;
  /** The current seat's trainer (offline: you). */
  get player(): Trainer {
    return this.seat.trainer;
  }
  /**
   * Online: every trainer still in the match, as dots for the minimap and the trainers-left count
   * (the mirror only has the trainers near you). Empty offline, where match.trainers is everyone.
   */
  radar: Array<{ id: number; x: number; y: number; alive: boolean; human: boolean; name: string }> = [];
  /** Online: trainers still in the match (the server's count; their positions are not sent). */
  trainersLeft: number | null = null;
  /** True once the match is over for everyone (the last trainer standing, or no humans left). */
  over = false;
  trainers: Trainer[] = [];
  wilds: Mon[] = [];
  items: GroundItem[] = [];
  /** Healing spots. `cost`: the paid one by the Shadow Crystal charges this much per heal. */
  outposts: Array<{ x: number; y: number; users: Trainer[]; cost?: number }> = [];
  /** Market stall vendors (maps with towns). */
  shops: Shop[] = [];
  /** The castle challenger and his battlefield (maps with one). */
  challenge: Challenge | null = null;
  /** Patrolling Rangers: decorative trainers with routes and no party. */
  npcs: Trainer[] = [];
  routes = new Map<number, { points: Array<{ x: number; y: number }>; index: number; wait: number }>();
  throws: Throw[] = [];
  /** Moves the player's Pokémon want to learn with four moves already known (answered with 1-4 or Esc). */
  get pendingLearn(): Array<{ mon: Mon; moveId: string }> {
    return this.seat.pendingLearn;
  }
  set pendingLearn(v: Array<{ mon: Mon; moveId: string }>) {
    this.seat.pendingLearn = v;
  }
  /** One-on-one trainer battles in progress (and just finished ones for endSeconds). */
  duels: Duel[] = [];
  darkrai: Mon | null = null;
  get outcome(): MatchOutcome {
    return this.seat.outcome;
  }
  set outcome(v: MatchOutcome) {
    this.seat.outcome = v;
  }
  readonly darkness: DarknessState = newDarkness();
  /** Safe radius of the darkness in tiles (Infinity until the first pulse). */
  get darkRadius(): number {
    return this.darkness.radius;
  }
  /** Drifting motes in the dark, in world tiles (render-only state kept here so it is deterministic). */
  motes: Array<{ x: number; y: number; vx: number; vy: number; life: number; size: number }> = [];
  /** Centre of the map, where the Shadow Crystal stands. */
  readonly centerX: number;
  readonly centerY: number;
  /** Movement intent the screen feeds in each step (player only). */
  get moveX(): number {
    return this.seat.moveX;
  }
  set moveX(v: number) {
    this.seat.moveX = v;
  }
  get moveY(): number {
    return this.seat.moveY;
  }
  set moveY(v: number) {
    this.seat.moveY = v;
  }

  /** Player party size limit (demo teams may start above the normal cap). */
  readonly partyCap: number;
  /** Routes around cliffs, water and buildings (ladders and bridges are the only crossings). */
  readonly nav: Nav;

  /**
   * `humans`: the players in seats (default: one, "You", with `starterDexes`); `rivals`: how many
   * computer trainers fill the rest (default config trainers.count). The game server passes both.
   */
  /** An online match's copy in the browser (src/net/mirror.ts): filled from the server, never stepped. */
  readonly mirror: boolean;
  /** Run by the game server (no hit-stop; set by server/room.ts). */
  online = false;
  /**
   * Whether anything from this match is kept: Extraction Vouchers and storage-chest changes. Off in
   * private matches (server/room.ts): a private match is a sandbox, so nothing it hands out (its
   * rules, its rare-item chest) reaches a permanent PC or chest.
   */
  keepsResults = true;
  /**
   * Steven may challenge the winner (src/sim/steven.ts). The server decides online (STEVEN, on everywhere
   * but the live server); offline it is on in tester mode or with ?steven=1 in the address.
   */
  stevenEnabled = isDev() || (typeof location !== 'undefined' && new URLSearchParams(location.search).get('steven') === '1');
  /** Who may be challenged (online: signed-in players only, server/room.ts); unset, anyone. */
  stevenAllowed: ((t: Trainer) => boolean) | null = null;
  readonly steven: StevenChallenge = new StevenChallenge(this);
  /** The stadium past the island's east edge. */
  get stadium(): Stadium | null {
    return (this.ground as Partial<StadiumGround>).stadium ?? null;
  }

  /** The winner's answer to Steven's invitation. */
  stevenAnswer(accept: boolean): string {
    return this.steven.answer(accept);
  }

  /** The challenger's screen is ready for Steven's battle to start (Steven.ready). */
  stevenReady(): void {
    this.steven.ready();
  }
  /** Net items each trainer has taken out of their chest this match (by id), refunded if the match is called off. */
  private chestOut = new Map<Trainer, Map<string, number>>();

  constructor(deps: MatchDeps, starterDexes: string[], opts: { level?: number; partyCap?: number; humans?: Array<{ name: string; starters: string[]; team?: number }>; rivals?: number; mirror?: boolean; stormSpeed?: number; shinyBoost?: number } = {}) {
    this.partyCap = Math.max(CONFIG.player.partyCap, opts.partyCap ?? 0);
    // The island, with the stadium past its east edge (src/sim/stadium.ts).
    this.ground = withStadium(deps.ground);
    this.nav = new Nav(this.ground);
    this.rng = deps.rng;
    this.sprites = deps.sprites;
    this.battle = new BattleSystem(this.rng);
    // Shots and blasts stop at walls, rocks, trees and buildings (water and the user's own footing don't count).
    this.battle.shotLine = (ax, ay, bx, by) => shotClear(this.ground, ax, ay, bx, by);
    this.battle.onResolve = (a, mv, area, scale) => this.strikeCrystal(a, mv, area, scale);
    // The crystal stands in the middle of its tile (the map says where); older grounds use the map's middle.
    const centre = (this.ground as { center?: { x: number; y: number } }).center;
    this.centerX = centre?.x ?? this.ground.cols / 2;
    this.centerY = centre?.y ?? this.ground.rows / 2;
    // Everyone starts somewhere new each match, spread round the coast.
    this.mirror = !!opts.mirror;
    this.stormSpeed = opts.stormSpeed ?? 1;
    this.shinyBoost = opts.shinyBoost ?? 1;
    if (this.mirror) {
      // Nothing is spawned: everything arrives from the server.
      this.seats.push(newSeat(this.makeTrainer('You', 'player', true, this.centerX, this.centerY)));
      this.seat = this.seats[0] as Seat;
      this.visitors = new Visitors(this);
      return;
    }
    const humans = opts.humans ?? [{ name: 'You', starters: starterDexes }];
    const rivals = opts.rivals ?? CONFIG.trainers.count;
    this.startSpots = this.pickStartSpots(humans.length + rivals);
    for (const [i, h] of humans.entries()) {
      const spawn = this.startSpots[i] ?? this.edgeSpawn(this.startSpots);
      const t = this.makeTrainer(h.name, 'player', true, spawn.x, spawn.y);
      if (h.team !== undefined) t.team = h.team;
      this.giveStartingKit(t);
      for (const dex of h.starters) t.party.push(this.makeStarter(dex, opts.level ?? CONFIG.player.level, t, spawn.x, spawn.y));
      this.placeParty(t);
      this.seats.push(newSeat(t));
    }
    this.seat = this.seats[0] as Seat;
    this.spawnWilds();
    this.spawnTrainers(humans.length, rivals, opts.level);
    this.placeOutposts();
    this.scatterItems();
    this.visitors = new Visitors(this);
  }

  /** The merchant, Ace Trainer Celeste, Hoopa and Lugia (visitors.ts). */
  visitors!: Visitors;

  private spawnTrainers(humans: number, count: number, level?: number): void {
    for (let i = 0; i < count; i++) {
      const [name, role] = AI_NAMES[i % AI_NAMES.length] as [string, string];
      const spot = this.startSpots[i + humans] ?? this.edgeSpawn(this.startSpots);
      const t = this.makeTrainer(name, role, false, spot.x, spot.y);
      // A new player's start: one starter of three rolled from the new-player pool, at the players'
      // level, the same bag and money (botStarter; makeTrainer, giveStartingKit).
      t.party.push(this.makeStarter(botStarter(this.rng), level ?? CONFIG.player.level, t, spot.x, spot.y));
      this.giveStartingKit(t);
      botState(t).bold = this.rng.next();
      t.aiTimer = this.rng.range(0.5, 2);
      this.placeParty(t);
      this.trainers.push(t);
    }
  }

  /** Healers, vendors and the challenger the map file places (maps without them get patrolled outposts). */
  private placeServices(npcs: MapNpc[]): void {
    let v = 0;
    for (const n of npcs) {
      if (n.role === 'healer') {
        this.outposts.push({ x: n.x, y: n.y, users: [] });
        const nurse = this.makeTrainer('Healer', 'healer', false, n.x, n.y - 0.6);
        // The nurse faces the trainers who come to her (down), like the vendors.
        nurse.dir = 0;
        this.npcs.push(nurse);
      } else if (n.role === 'vendor') {
        const npc = this.makeTrainer('Vendor', ['vendor_a', 'vendor_b', 'vendor_c'][v++ % 3] as string, false, n.x, n.y);
        npc.dir = 0;
        if (n.standX !== undefined && n.standY !== undefined) {
          npc.counter = this.ground.decor.find((d) => Math.abs(d.x - (n.standX as number)) < 0.1 && Math.abs(d.y - (n.standY as number)) < 0.1) ?? null;
        }
        this.npcs.push(npc);
        const st = stallStock(n.town, n.stand ?? 0);
        this.shops.push({ npc, town: n.town, name: `${n.town} ${st.name}`, stock: st.stock });
      } else if (n.role === 'challenger' && this.ground.features?.arena) {
        const npc = this.makeTrainer(SHOPS.challenger.name, 'challenger', false, n.x, n.y);
        this.npcs.push(npc);
        this.challenge = { npc, arena: this.ground.features.arena, state: 'idle', foe: null, readyAt: 0 };
      }
    }
    this.placeCrystalHealer();
    this.placeChests(npcs);
  }

  /**
   * A paid healer just south of the Shadow Crystal arena (the island's centre), for teams fighting
   * far from the towns: CONFIG.outpost.centerCost Poké Dollars a heal. The spot is the open,
   * reachable tile closest below the arena's south edge.
   */
  private placeCrystalHealer(): void {
    const a = this.ground.features?.finalArena;
    const cost = (CONFIG.outpost as { centerCost?: number }).centerCost ?? 0;
    if (!a || cost <= 0) return;
    const g = this.ground;
    // beside the south road (which runs down the arena's axis), not on it
    const cx = Math.floor((a.x0 + a.x1) / 2) + 6;
    let best: { x: number; y: number; d: number } | null = null;
    for (let y = a.y1 + 8; y <= a.y1 + 15; y++) {
      for (let x = cx - 8; x <= cx + 8; x++) {
        if (!g.reachable(x, y) || !g.walkable(x, y) || !g.walkable(x, y - 1)) continue;
        const d = Math.hypot(x - cx, (y - a.y1) * 1.5);
        if (!best || d < best.d) best = { x: x + 0.5, y: y + 0.5, d };
      }
    }
    if (!best) return;
    this.outposts.push({ x: best.x, y: best.y, users: [], cost });
    const nurse = this.makeTrainer('Crystal Healer', 'healer', false, best.x, best.y - 0.6);
    nurse.dir = 0;
    this.npcs.push(nurse);
  }

  /**
   * The storage chests, one beside every town healer (the chest's bottom-centre, in tiles). Spots are
   * picked once per island and its two tiles blocked, so later matches on the same island reuse them.
   */
  chests: StorageChest[] = [];

  private placeChests(npcs: MapNpc[]): void {
    const g = this.ground;
    const known = CHEST_SPOTS.get(g);
    if (known) {
      this.chests = known.map((c) => ({ ...c }));
      return;
    }
    const people = npcs.map((n) => ({ x: n.x, y: n.y }));
    const offsets: Array<[number, number]> = [[-3, 0], [-3, -1], [-4, 0], [-4, -1], [2, -1], [2, 0], [-3, 1], [2, 1], [-1, -2], [-1, 2]];
    for (const n of npcs) {
      if (n.role !== 'healer') continue;
      const hx = Math.floor(n.x);
      const hy = Math.floor(n.y);
      for (const [dx, dy] of offsets) {
        const tx = hx + dx;
        const ty = hy + dy;
        // Two tiles for the chest, open ground in front of it to stand on, nobody in the way.
        const free = [tx, tx + 1].every((x) => g.walkable(x, ty) && g.walkable(x, ty + 1) && g.walkable(x, ty - 1));
        if (!free) continue;
        const cx = tx + 1;
        const cy = ty + 1;
        if (people.some((p) => Math.hypot(p.x - cx, p.y - (cy - 0.5)) < 2)) continue;
        g.block?.(tx, ty);
        g.block?.(tx + 1, ty);
        this.chests.push({ x: cx, y: cy, town: n.town });
        break;
      }
    }
    CHEST_SPOTS.set(g, this.chests.map((c) => ({ ...c })));
  }

  /**
   * Where players' chests are kept between games: this browser offline (src/chest.ts); the game
   * server swaps in the player's account.
   */
  chestStore: { load(t: Trainer): InventorySlot[] | null; save(t: Trainer, box: Array<InventorySlot | null>): void } = {
    load: (t) => (t.isPlayer ? loadChest() : null),
    save: (t, box) => {
      if (t.isPlayer) saveChest(box);
    },
  };
  /** The rare-item chest (src/dev.ts) for players this match; the game server decides it per server. */
  rareChest = rareChest();

  /** A trainer's chest store (created empty on first use). */
  storageOf(t: Trainer): Array<InventorySlot | null> {
    if (t.storage) return t.storage;
    // The player's chest is kept between games (chestStore).
    const box = chestBox(this.chestStore.load(t));
    // Only these first slots are saved; the extra ones (config items.matchSlots) last this match.
    t.storageKeep = box.length;
    for (let i = 0; i < ((CONFIG.items as { matchSlots?: number }).matchSlots ?? 0); i++) box.push(null);
    // The rare-item chest (src/dev.ts): every rare thing is there, topped back up at the start of
    // each match, beside whatever the player stored themselves.
    if (t.isPlayer && this.rareChest) {
      for (const [id, count] of DEV_CHEST) {
        if (!ITEMS[id]) continue;
        const have = box.find((e) => e?.id === id);
        if (have) have.count = Math.max(have.count, count);
        else {
          const free = box.indexOf(null);
          if (free >= 0) box[free] = { id, count };
          else box.push({ id, count });
        }
      }
      // (the tester chest may run past ten slots; it is never saved, see below)
    }
    t.storage = box;
    // The tester chest's extra items are not kept: only a normal chest is saved.
    this.saveChest(t, box);
    return box;
  }

  /**
   * Saves a trainer's chest, unless this match keeps nothing (private) or the rare-item chest is
   * open (its tester items must never reach a saved chest: they would be kept for good).
   */
  private saveChest(t: Trainer, box: Array<InventorySlot | null>): void {
    if (!this.keepsResults || (t.isPlayer && this.rareChest)) return;
    this.chestStore.save(t, box.slice(0, t.storageKeep ?? box.length));
  }

  /** Whether chest changes this match are saved (not in private matches or with the rare-item chest). */
  chestKept(t: Trainer): boolean {
    return this.keepsResults && !(t.isPlayer && this.rareChest);
  }

  /**
   * The match was called off before it ended (a server restart): whatever the players took out of
   * their chests this match goes back in, since the match it was taken out for never counted.
   */
  refundChests(): void {
    for (const [t, out] of this.chestOut) {
      if (!this.chestKept(t)) continue;
      // The chest as it is saved now (the player may have changed it in a later match since),
      // with only what is still unspent in the bag added back: a voucher used to extract a
      // Pokemon, or a ball thrown, is not refunded.
      const saved = this.chestStore.load(t);
      const box = saved ? chestBox(saved) : this.storageOf(t).slice(0, t.storageKeep);
      const held = (id: string) => [...t.items, ...t.held].reduce((k, e) => k + (e?.id === id ? e.count : 0), 0);
      for (const [id, taken] of out) {
        const n = Math.min(taken, held(id));
        if (n <= 0 || !ITEMS[id]) continue;
        const same = box.find((s) => s?.id === id);
        if (same) same.count = Math.min(CHEST_STACK_MAX, same.count + n);
        else {
          const free = box.indexOf(null);
          // A refund never gets lost for want of room: it takes an extra slot, emptied like an old one.
          if (free < 0) box.push({ id, count: Math.min(CHEST_STACK_MAX, n) });
          else box[free] = { id, count: Math.min(CHEST_STACK_MAX, n) };
        }
      }
      this.chestStore.save(t, box);
    }
    this.chestOut.clear();
  }

  private noteChest(t: Trainer, id: string, n: number): void {
    let m = this.chestOut.get(t);
    if (!m) this.chestOut.set(t, (m = new Map()));
    m.set(id, (m.get(id) ?? 0) + n);
  }

  /** Puts a bag (or gear) stack in the chest: all of it, or `count` of it (splitting the stack). */
  deposit(t: Trainer, tab: 'items' | 'held', slot: number, count?: number): string {
    const list = t[tab];
    const entry = list[slot];
    if (!entry) return '';
    const want = count === undefined ? entry.count : Math.max(1, Math.min(entry.count, Math.floor(count)));
    const box = this.storageOf(t);
    const keep = t.storageKeep ?? box.length;
    // Chests used to keep ten slots: those old extra slots can only be emptied now (the match slots
    // still take things).
    const legacy = keep > CONFIG.items.storageSlots;
    const off = (i: number): boolean => legacy && i < keep;
    const sameAt = box.findIndex((s, i) => s?.id === entry.id && !off(i));
    const same = sameAt >= 0 ? box[sameAt] : undefined;
    const name = ITEMS[entry.id]?.name ?? entry.id;
    // A stack holds at most CHEST_STACK_MAX (the server refuses bigger ones when it loads a chest),
    // and rare items less (config items.chestCaps): what does not fit stays in the bag.
    const cap = chestCap(entry.id);
    const room = Math.min(CHEST_STACK_MAX, cap) - (same?.count ?? 0);
    if (room <= 0) return cap < CHEST_STACK_MAX ? `The chest holds at most ${cap} ${name}` : 'That stack in the chest is full';
    const n = Math.min(want, room);
    if (n < want && cap >= CHEST_STACK_MAX) return 'That stack in the chest is full';
    let at = sameAt;
    if (same) same.count += n;
    else {
      at = box.findIndex((s, i) => s === null && !off(i));
      if (at < 0) return legacy ? `Your chest now keeps ${CONFIG.items.storageSlots === 1 ? 'one slot' : `${CONFIG.items.storageSlots} slots`}: take out your old items first` : 'The chest is full';
      box[at] = { id: entry.id, count: n };
    }
    entry.count -= n;
    if (entry.count <= 0) list[slot] = null;
    const kept = at < keep;
    if (kept) this.noteChest(t, entry.id, -n);
    this.saveChest(t, box);
    const left = n < want ? ` (the chest holds at most ${cap}; ${entry.count} stay in your bag)` : '';
    return `Stored ${name}${n > 1 ? ` x${n}` : ''}${left}${kept && this.chestKept(t) ? ' (kept between games)' : ' (for this match only)'}`;
  }

  /** Takes a chest stack back into the bag (or gear): all of it, or `count` of it (splitting the stack). */
  withdraw(t: Trainer, slot: number, count?: number): string {
    const box = this.storageOf(t);
    const entry = box[slot];
    if (!entry) return '';
    const asked = count === undefined ? entry.count : Math.max(1, Math.min(entry.count, Math.floor(count)));
    const room = this.carryRoom(t, entry.id);
    if (room <= 0) return `You can carry at most ${carryCap(entry.id)} ${ITEMS[entry.id]?.name ?? entry.id}`;
    const n = Math.min(asked, room);
    if (!this.giveItem(t, entry.id, n)) return isGear(entry.id) ? 'No room in your Held & TMs tab' : 'No room in your bag';
    entry.count -= n;
    const keep = t.storageKeep ?? box.length;
    if (entry.count <= 0) {
      box[slot] = null;
      // An old extra slot (from when chests kept ten) goes away once it is emptied.
      if (slot < keep && keep > CONFIG.items.storageSlots) {
        box.splice(slot, 1);
        t.storageKeep = keep - 1;
      }
    }
    if (slot < keep) this.noteChest(t, entry.id, n);
    this.saveChest(t, box);
    const name = ITEMS[entry.id]?.name ?? entry.id;
    return `Took ${name}${n > 1 ? ` x${n}` : ''}${entry.count > 0 ? ` (${entry.count} left in the chest)` : ''}`;
  }

  /** The vendor, challenger or healer within reach of the player, nearest first. */
  nearService(reach = 1.8): Service | null {
    const p = this.player;
    let best: { d: number; s: Service } | null = null;
    const consider = (x: number, y: number, s: Service, extra = 0) => {
      const d = Math.hypot(x - p.x, y - p.y);
      if (d <= reach + extra && (!best || d < best.d)) best = { d, s };
    };
    // Vendors stand behind their counters, so the stall answers from a little further away.
    for (const sh of this.shops) consider(sh.npc.x, sh.npc.y, { kind: 'shop', shop: sh }, sh.npc.counter ? 0.8 : 0);
    if (this.challenge?.state === 'idle') consider(this.challenge.npc.x, this.challenge.npc.y, { kind: 'challenge' });
    this.outposts.forEach((o, i) => consider(o.x, o.y, { kind: 'healer', index: i }));
    this.chests.forEach((c, i) => consider(c.x, c.y - 0.3, { kind: 'chest', index: i }, 0.3));
    return best ? (best as { s: Service }).s : null;
  }

  /** Buys entry `i` of a shop for the player. Returns what happened. */
  /**
   * What a shop pays for one of an item: half the lowest price any shop in this match asks for it,
   * or half a typical price for its kind when no shop sells it (TMs, Mega Stones, vouchers...).
   */
  sellPrice(id: string): number {
    let buy = Infinity;
    for (const s of this.shops) for (const e of s.stock) if (e.id === id) buy = Math.min(buy, e.price);
    if (!Number.isFinite(buy)) {
      const def = ITEMS[id];
      const byKind: Record<string, number> = {
        ball: 300, heal: 300, revive: 1200, cure: 300, boost: 350, hold: 2000, tm: def?.rare ? 3000 : 1500, styler: 3000,
        candy: 1200, stone: 1800, voucher: 6000, rod: 1500,
      };
      buy = def?.effect === 'mega' ? 4000 : byKind[def?.kind ?? ''] ?? 200;
    }
    return Math.max(10, Math.floor(buy / 2));
  }

  /** Sells one of the item in a bag slot (`tab` 'items' or 'held') at any shop: half its price. */
  sell(t: Trainer, tab: 'items' | 'held', slot: number): string {
    const entry = t[tab][slot];
    if (!entry) return '';
    const name = ITEMS[entry.id]?.name ?? entry.id;
    const price = this.sellPrice(entry.id);
    this.takeItem(t, slot, tab);
    t.money += price;
    return `Sold ${name} for ₽${price.toLocaleString()}`;
  }

  buy(shop: Shop, i: number, p: Trainer = this.player): string {
    const e = shop.stock[i];
    if (!e) return '';
    const name = ITEMS[e.id]?.name ?? e.id;
    if (e.left !== undefined && e.left <= 0) return `${name}: sold out`;
    if (p.money < e.price) return `Not enough money for ${name} (₽${e.price})`;
    if (this.carryRoom(p, e.id) <= 0) return `You can carry at most ${carryCap(e.id)} ${name}`;
    if (!this.giveItem(p, e.id, 1)) return 'Your bag is full';
    p.money -= e.price;
    if (e.left !== undefined) e.left -= 1;
    return `Bought ${name} for ₽${e.price}`;
  }

  /** The challenger sends out a team a few levels above the player's best (once per match). */
  startChallenge(): string {
    const c = this.challenge;
    if (!c || c.state !== 'idle') return '';
    if (this.time < c.readyAt) return `${SHOPS.challenger.name}: "Rest up first. Come back in ${Math.ceil(c.readyAt - this.time)}s."`;
    const lvl = challengerLevel(this.player);
    const foe = this.makeTrainer(SHOPS.challenger.name, 'challenger', false, c.npc.x, c.npc.y);
    foe.challenger = true;
    const ch = SHOPS.challenger;
    const team = ch.ranged && ch.melee ? drawTeam(this.rng, ch.ranged, ch.melee, ch.teamSize ?? 6, (d) => SPECIES.has(d)) : ch.party;
    for (const dex of team) {
      const m = this.makeMon(dex, lvl, foe, foe.x, foe.y + 1);
      m.behavior = 'aggressive';
      foe.party.push(m);
    }
    this.placeParty(foe);
    this.trainers.push(foe);
    this.npcs = this.npcs.filter((n) => n !== c.npc);
    c.foe = foe;
    c.human = this.player;
    c.state = 'battle';
    // A one-on-one bout across the battlefield: the champion at the north end, the player at the south end.
    const midX = (c.arena.x0 + c.arena.x1) / 2;
    this.startDuel(this.player, foe, { x: midX, y: c.arena.y1 - 1 }, { x: midX, y: c.arena.y0 + 1 });
    return `${SHOPS.challenger.name}: "Show me what you've got!" (Lv ${lvl})`;
  }

  /** The challenger holds his ground at the battlefield's north end, facing the action. */
  private stepChallenger(t: Trainer): void {
    const c = this.challenge;
    if (!c) return;
    t.x = t.px = (c.arena.x0 + c.arena.x1) / 2;
    t.y = t.py = c.arena.y0 + 1;
    t.moving = false;
    const h = c.human ?? this.player;
    t.dir = dirFromVector(h.x - t.x, h.y - t.y, t.dir);
  }

  /** The outposts the island generator laid trails to, each with a member of staff on patrol. */
  private placeOutposts(): void {
    const npcs = this.ground.features?.npcs;
    if (npcs?.length) {
      this.placeServices(npcs);
      return;
    }
    for (let i = 0; i < 2; i++) {
      const planned = this.ground.outposts[i];
      if (!planned) continue;
      const best = { x: planned.x + 0.5, y: planned.y + 0.5 };
      this.outposts.push({ ...best, users: [] });
      const npc = this.makeTrainer(i === 0 ? 'Outpost staff' : 'Outpost staff', i === 0 ? 'staff_a' : 'staff_b', false, best.x + 1.5, best.y + 1.2);
      const pts = [
        { x: best.x + 1.5, y: best.y + 1.2 },
        { x: best.x - 1.5, y: best.y + 1.2 },
        { x: best.x - 1.5, y: best.y - 1.4 },
        { x: best.x + 1.5, y: best.y - 1.4 },
      ].filter((p) => this.ground.reachable(Math.floor(p.x), Math.floor(p.y)));
      this.npcs.push(npc);
      this.routes.set(npc.id, { points: pts.length ? pts : [{ x: best.x, y: best.y }], index: 0, wait: 1 });
    }
  }

  private scatterItems(): void {
    const starts = this.allTrainers.map((t) => ({ x: t.x, y: t.y }));
    const spots: Array<{ x: number; y: number }> = [];
    for (let ty = 1; ty < this.ground.rows - 1; ty++) {
      for (let tx = 1; tx < this.ground.cols - 1; tx++) {
        if (!this.ground.reachable(tx, ty)) continue;
        if (starts.some((p) => Math.hypot(tx + 0.5 - p.x, ty + 0.5 - p.y) < 2.5)) continue;
        spots.push({ x: tx + 0.5, y: ty + 0.5 });
      }
    }
    this.rng.shuffle(spots);
    // Every trainer finds the same near their start: a few Poké Balls. (Only the first player's start
    // used to get them.)
    const taken = new Set<{ x: number; y: number }>();
    let id = 0;
    for (const p0 of starts) {
      const near = spots.filter((p) => !taken.has(p) && Math.hypot(p.x - p0.x, p.y - p0.y) < 9).slice(0, 3);
      for (const p of near) {
        taken.add(p);
        this.items.push({ id: nextId++, ball: 'poke', tier: null, contents: [{ id: 'poke-ball', count: 1 }], x: p.x, y: p.y, bob: id++ });
      }
    }
    // Quick Balls (best thrown before the first pulse): as many as there are trainers, anywhere on
    // the island, never by a start (they used to wait by every start).
    const away = spots.filter((p) => !taken.has(p) && starts.every((p0) => Math.hypot(p.x - p0.x, p.y - p0.y) >= 14));
    for (let i = 0; i < starts.length && i < away.length; i++) {
      const q = away[i] as { x: number; y: number };
      taken.add(q);
      this.items.push({ id: nextId++, ball: 'quick', tier: null, contents: [{ id: 'quick-ball', count: 1 }], x: q.x, y: q.y, bob: id++ });
    }
    for (let i = 0; i < CONFIG.items.groundItems && i < spots.length; i++) {
      const p = spots[i] as { x: number; y: number };
      if (taken.has(p)) continue;
      this.dropLoot(p.x, p.y);
    }
  }

  /** An unopened item ball of a rolled tier at a point. */
  dropLoot(x: number, y: number): void {
    const tier = rollTier(this.rng);
    this.items.push({ id: nextId++, ball: ballOfTier(tier), tier, contents: null, x, y, bob: this.rng.next() * 6 });
  }

  /**
   * The guaranteed Alpha prize, dropped when one is knocked out or caught: a
   * rare TM, three Rare Candies or a rare-tier roll, plus a small chance at an
   * Extraction Voucher on top. It lands as a rare-tier ball with known contents.
   */
  alphaReward(x: number, y: number, by: Trainer | null, alpha: Mon | null = null): void {
    const contents: InventorySlot[] = [];
    const r = this.rng.next();
    const rareTms = TM_LIST.filter((t) => t.rare);
    // Usually one its winner's team can use.
    const usable = rareTms.filter((t) => !!t.move && (by?.party ?? []).some((m) => canLearnTm(m.species, t.move as string)));
    const tmPool = usable.length && this.rng.chance(0.65) ? usable : rareTms;
    if (r < 0.4 && tmPool.length) contents.push({ id: this.rng.pick(tmPool).id, count: 1 });
    else if (r < 0.75) contents.push({ id: 'rare-candy', count: 3 });
    else contents.push(rollLoot(this.rng, 'rare'));
    const voucher = this.rng.chance(0.06);
    if (voucher) contents.push({ id: 'extraction-voucher', count: 1 });
    // An Alpha of a line that can Mega Evolve sometimes carries its Mega Stone (alphaMegaStoneChance).
    const stoneChance = (CONFIG.items as { alphaMegaStoneChance?: number }).alphaMegaStoneChance ?? 0.3;
    const stone = alpha && this.rng.chance(stoneChance) ? stoneFor(alpha.dex) : null;
    if (stone) contents.push({ id: stone, count: 1 });
    this.placeBall(ballOfTier('rare'), contents, x, y);
    if (by?.isPlayer) {
      const names = contents.map((c) => `${ITEMS[c.id]?.name ?? c.id}${c.count > 1 ? ` x${c.count}` : ''}`).join(' + ');
      this.battle.events.push({ type: 'notice', text: `Alpha prize dropped: ${names}`, seconds: voucher ? 3.2 : 2.4 });
    }
  }

  /** A ball with known contents at a point (Master, Premier, Cherish and dropped bags). */
  placeBall(ball: BallKind, contents: InventorySlot[], x: number, y: number, heal = false): void {
    this.items.push({ id: nextId++, ball, tier: null, contents, heal, x, y, bob: this.rng.next() * 6 });
  }

  /** How many more of an item a trainer may carry (healing items have a cap, config items.carryCaps). */
  carryRoom(t: Trainer, itemId: string): number {
    const cap = carryCap(itemId);
    if (cap === Infinity) return Infinity;
    const tab = isGear(itemId) ? t.held : t.items;
    const have = tab.reduce((n, s) => n + (s?.id === itemId ? s.count : 0), 0);
    return Math.max(0, cap - have);
  }

  /**
   * Adds an item to the right tab (bag, or gear for held items and TMs); returns false when it is full
   * or the trainer already carries the most of it allowed (all or nothing: see giveUpTo for a part).
   */
  giveItem(t: Trainer, itemId: string, count = 1): boolean {
    if (count > this.carryRoom(t, itemId)) return false;
    const tab = isGear(itemId) ? t.held : t.items;
    // Every item stacks: more of one you already carry joins its slot.
    const slot = tab.find((s) => s?.id === itemId);
    if (slot) {
      slot.count += count;
      return true;
    }
    const free = tab.indexOf(null);
    if (free < 0) return false;
    tab[free] = { id: itemId, count };
    return true;
  }

  /** Gives as many of `count` as fit (room in the bag and under the carry cap); returns how many it gave. */
  giveUpTo(t: Trainer, itemId: string, count: number): number {
    const n = Math.min(count, this.carryRoom(t, itemId));
    return n > 0 && this.giveItem(t, itemId, n) ? n : 0;
  }

  takeItem(t: Trainer, slot: number, tab: 'items' | 'held' = 'items'): InventorySlot | null {
    const list = t[tab];
    const s = list[slot];
    if (!s) return null;
    s.count--;
    if (s.count <= 0) list[slot] = null;
    return s;
  }

  /**
   * Mega Evolution (src/sim/mega.ts): the Pokémon holding its own Mega Stone glows and becomes
   * its Mega form for the rest of the match. Once a match per trainer.
   */
  megaEvolve(t: Trainer, m: Mon | null = t.isPlayer ? this.actingMon : lead(t)): string {
    if (t.megaUsed) return 'You already Mega Evolved this match';
    if (!m) return 'No Pokémon out';
    const form = megaFormOf(m.dex);
    if (!form) return `${m.name} can't Mega Evolve`;
    if (m.heldItem !== form.stone) return `${m.name} needs to hold its ${ITEMS[form.stone ?? '']?.name ?? 'Mega Stone'}`;
    if (!canMega(t, m)) return `${m.name} can't Mega Evolve right now`;
    t.megaUsed = true;
    // Its Mega form's walk and attack sheets load during the glow, so it never slides along in its idle pose.
    const megaSprites = this.sprites.get(form.dex, !!m.shiny);
    void megaSprites.ready.then(() => Promise.all(['Walk', 'Attack', 'Shoot'].map((a) => megaSprites.ensureSheet(a, true))));
    m.evolving = { to: form.dex, t: 0, swapped: false, mega: true };
    m.busy = Math.max(m.busy, 1.2);
    this.battle.events.push({ type: 'mega-start', mon: m });
    return '';
  }

  /** Party member `index`'s next behaviour (Attack, Catch, Passive); returns the new one, or null. */
  cycleBehavior(index: number): Behavior | null {
    const m = this.player.party[index];
    if (!m || m.fainted || m.captured || isRoaming(m)) return null;
    m.behavior = nextBehavior(m.behavior);
    m.recall = false;
    return m.behavior;
  }

  /**
   * The Pokémon an item is used on: party member `target` when one was picked (an item dragged onto
   * its card), else the lead.
   */
  itemTarget(t: Trainer, target?: number | null): Mon | null {
    if (target !== undefined && target !== null && target >= 0) {
      const m = t.party[target];
      return m && !m.captured ? m : null;
    }
    return lead(t);
  }

  /** Equips a held item from the gear tab on the lead (or party member `target`); the previous item returns to the tab. */
  equip(t: Trainer, slot: number, target?: number | null): string {
    const entry = t.held[slot];
    const def = entry ? ITEMS[entry.id] : undefined;
    const m = this.itemTarget(t, target);
    if (!entry || !def || def.kind !== 'hold') return '';
    if (!m) return 'No Pokémon to hold it';
    const previous = m.heldItem;
    // A Mega Evolved Pokémon (or one glowing on its way there) keeps its Mega Stone.
    if (previous && ITEMS[previous]?.effect === 'mega' && (m.mega || m.evolving?.mega)) return `${m.name} needs its ${ITEMS[previous]?.name ?? 'Mega Stone'} while Mega Evolved`;
    m.heldItem = def.id;
    this.takeItem(t, slot, 'held');
    // Holding its Mega Stone: start loading the Mega's sprites now so the change is instant.
    const form = def.effect === 'mega' ? megaFormOf(m.dex) : null;
    if (form && form.stone === def.id) this.sprites.get(form.dex, !!m.shiny);
    // The item it held goes back to the tab; with no room for it, nothing changes (it used to be lost).
    if (previous && !this.giveItem(t, previous)) {
      m.heldItem = previous;
      this.giveItem(t, def.id);
      return `No room in your Held & TMs tab for its ${ITEMS[previous]?.name ?? 'item'}`;
    }
    return `${m.name} holds the ${def.name}`;
  }

  /** Takes party member `index`'s held item back into the Held & TMs tab. */
  unequip(t: Trainer, index: number): string {
    const m = t.party[index];
    const id = m?.heldItem;
    if (!m || !id) return '';
    const def = ITEMS[id];
    if (m.mega && def?.effect === 'mega') return `${m.name} needs its ${def.name} while Mega Evolved`;
    if (!this.giveItem(t, id)) return 'No room in your Held & TMs tab';
    m.heldItem = null;
    return `Took the ${def?.name ?? 'item'} from ${m.name}`;
  }

  /** Teaches a TM's move to the lead in move slot `replace` (0 or 1: MOVE_SLOTS is 2). */
  teach(t: Trainer, slot: number, replace: number, target?: number | null): string {
    const entry = t.held[slot];
    const def = entry ? ITEMS[entry.id] : undefined;
    const m = this.itemTarget(t, target);
    if (!entry || !def || def.kind !== 'tm' || !def.move) return '';
    if (!m) return 'No Pokémon to teach';
    if (!canLearnTm(m.species, def.move)) return tmRefusal(m, def.move);
    if (m.moves.includes(def.move)) return `${m.name} already knows ${move(def.move).name}`;
    if (m.moves.length < MOVE_SLOTS) {
      m.moves.push(def.move);
      m.cooldowns.push(0);
      this.takeItem(t, slot, 'held');
      return `${m.name} learned ${move(def.move).name}!`;
    }
    if (replace < 0 || replace >= MOVE_SLOTS) return '';
    const old = m.moves[replace];
    m.moves[replace] = def.move;
    m.cooldowns[replace] = 0;
    this.takeItem(t, slot, 'held');
    return `${m.name} forgot ${old ? move(old).name : '?'} and learned ${move(def.move).name}!`;
  }

  /**
   * New moves on levelling up. A free slot takes the move at once. With both slots full, your own
   * Pokémon ask (the learn card: forget one, or keep both); everyone else's swap a stronger move in
   * for their weaker one by themselves.
   */
  learnOnLevelUp(m: Mon, fromLevel: number): void {
    // A human's Pokémon asks its own trainer (their seat's move-learn card).
    this.withSeat(m.owner, () => this.learnMoves(m, fromLevel));
  }

  private learnMoves(m: Mon, fromLevel: number): void {
    const asked: string[] = [];
    // Tackle is only ever a starting move: never offered on levelling up (nobody wants to learn it).
    const learned = movesLearnedBetween(m.species, fromLevel, m.level).filter((id) => id !== 'tackle');
    // A legendary that started without its signature move (a starter) gets it back here.
    if (fromLevel < SIGNATURE_LEVEL && m.level >= SIGNATURE_LEVEL) for (const id of signatureMoves(m.species)) if (!learned.includes(id)) learned.push(id);
    for (const id of learned) {
      if (m.moves.includes(id) || !MOVES.has(id)) continue;
      if (m.moves.length < MOVE_SLOTS) {
        m.moves.push(id);
        m.cooldowns.push(0);
        this.battle.events.push({ type: 'learned', mon: m, moveId: id, forgot: null });
        continue;
      }
      if (m.owner?.isPlayer) {
        // Only if it could forget something for it (a pair of signature moves stays put).
        if (m.moves.some((mid) => !move(mid).signature) && !this.pendingLearn.some((p) => p.mon === m && p.moveId === id)) {
          this.pendingLearn.push({ mon: m, moveId: id });
          asked.push(move(id).name);
        }
        continue;
      }
      // Everyone else's keep the best pair (data.ts pickMoves: its best attack for how it fights, and
      // the best of another type), never dropping a signature move.
      const keep = pickMoves(m.species, [...m.moves, id]);
      if (!keep.includes(id)) continue;
      const old = m.moves.find((mid) => !keep.includes(mid));
      const slot = old ? m.moves.indexOf(old) : -1;
      if (slot < 0) continue;
      m.moves[slot] = id;
      m.cooldowns[slot] = 0;
      if (m.owner?.isPlayer) this.battle.events.push({ type: 'learned', mon: m, moveId: id, forgot: move(old as string).name });
    }
    // One line for the lot; the card on the right asks about each in turn.
    if (asked.length) this.battle.events.push({ type: 'notice', text: asked.length === 1 ? `${m.name} wants to learn ${asked[0]}` : `${m.name} wants to learn ${asked.length} new moves`, seconds: 2.6 });
  }

  /**
   * The move offer to show now: the first one still worth asking about (the Pokémon still yours,
   * still without that move, both slots still full). Stale ones are dropped on the way.
   */
  get learnOffer(): { mon: Mon; moveId: string } | null {
    while (this.pendingLearn.length) {
      const p = this.pendingLearn[0] as { mon: Mon; moveId: string };
      const ok = this.player.party.includes(p.mon) && !p.mon.moves.includes(p.moveId) && p.mon.moves.length >= MOVE_SLOTS;
      if (ok) return p;
      this.pendingLearn.shift();
      // A slot came free in the meantime: it simply learns it.
      if (this.player.party.includes(p.mon) && !p.mon.moves.includes(p.moveId) && p.mon.moves.length < MOVE_SLOTS) {
        p.mon.moves.push(p.moveId);
        p.mon.cooldowns.push(0);
        this.battle.events.push({ type: 'learned', mon: p.mon, moveId: p.moveId, forgot: null });
      }
    }
    return null;
  }

  /** Answers the move offer: forget slot `slot` (0-1) for the new move, or -1 to keep the current moves. */
  answerLearn(slot: number): string {
    if (!this.learnOffer) return '';
    const p = this.pendingLearn.shift() as { mon: Mon; moveId: string };
    const name = move(p.moveId).name;
    if (slot < 0 || slot >= p.mon.moves.length) return `${p.mon.name} did not learn ${name}`;
    if (move(p.mon.moves[slot] as string).signature) {
      this.pendingLearn.unshift(p);
      return `${p.mon.name} will not forget its signature move`;
    }
    const old = move(p.mon.moves[slot] as string).name;
    // A move mid-cast or mid-beam in that slot is cut off cleanly.
    if (p.mon.casting?.moveId === p.mon.moves[slot] || p.mon.channel?.moveId === p.mon.moves[slot]) this.battle.interrupt(p.mon);
    p.mon.moves[slot] = p.moveId;
    p.mon.cooldowns[slot] = 0;
    this.battle.events.push({ type: 'learned', mon: p.mon, moveId: p.moveId, forgot: old });
    return `${p.mon.name} forgot ${old} and learned ${name}!`;
  }

  /** Uses a non-ball item from a bag slot. Returns a message for the HUD. */
  useItem(t: Trainer, slot: number, target?: number | null): string {
    const entry = t.items[slot];
    if (!entry) return '';
    const def = ITEMS[entry.id];
    if (!def) return '';
    const picked = target !== undefined && target !== null && target >= 0;
    const m = this.itemTarget(t, target);
    // Dropped on a fainted Pokémon: only a Revive does anything for it.
    if (picked && m?.fainted && def.kind !== 'revive') return `${m.name} has fainted`;
    // In a battle (a trainer battle or a legendary's bout) healing items have a cooldown.
    const healing = def.kind === 'heal' || def.kind === 'revive';
    if (healing && t.duelId !== undefined && this.time < (t.healReadyAt ?? 0)) return `Wait ${Math.ceil((t.healReadyAt ?? 0) - this.time)} s before another healing item`;
    const healed = (): void => {
      if (t.duelId !== undefined) t.healReadyAt = this.time + ((CONFIG.items as { healCooldown?: number }).healCooldown ?? 20);
    };
    switch (def.kind) {
      case 'ball':
        return 'Hold F to aim, release to throw';
      case 'heal': {
        if (!m) return 'No Pokémon to heal';
        if (m.hp >= m.maxHp) return `${m.name} is at full HP`;
        m.hp = Math.min(m.maxHp, m.hp + (def.amount ?? 20));
        this.takeItem(t, slot);
        healed();
        this.battle.events.push({ type: 'text', mon: m, text: `+${def.amount}` });
        return `${m.name} recovered HP`;
      }
      case 'revive': {
        const down = picked ? (m?.fainted ? m : null) : t.party.find((p) => p.fainted);
        if (!down) return picked && m ? `${m.name} has not fainted` : 'Nobody has fainted';
        down.fainted = false;
        down.hp = Math.max(1, Math.floor(down.maxHp * (def.fraction ?? 0.5)));
        down.x = t.x;
        down.y = t.y;
        down.behavior = joinBehavior(t);
        down.anim.play('Idle', { restart: true });
        // In a trainer battle it waits in its ball for its turn: standing beside the trainer outside the
        // battle, wild Pokémon could hit it and the darkness could lull it to sleep and finish it off.
        if (t.duelId) {
          down.stowed = true;
          down.target = null;
          down.inDark = false;
          down.drowsy = 0;
        }
        this.takeItem(t, slot);
        healed();
        return `${down.name} was revived!`;
      }
      case 'cure': {
        const who = picked ? m : t.party.find((p) => !p.fainted && p.status) ?? m;
        if (!who || !who.status) return picked && who ? `${who.name} has no status to cure` : 'No status to cure';
        this.battle.cureStatus(who);
        who.drowsy = 0;
        this.takeItem(t, slot);
        return `${who.name} is cured`;
      }
      case 'boost': {
        if (!m) return 'No Pokémon';
        this.battle.changeStage(m, def.stat ?? 'atk', def.stages ?? 2);
        this.takeItem(t, slot);
        const label = def.stat === 'def' ? 'Defense' : def.stat === 'spe' ? 'Speed' : 'Attack';
        return `${m.name}'s ${label} rose sharply!`;
      }
      case 'hold':
        return this.equip(t, slot, target);
      case 'candy': {
        if (!m) return 'No Pokémon to use it on';
        if (m.level >= 100) return `${m.name} can't level up any more`;
        const before = m.level;
        gainXp(m, Math.max(1, xpToNext(m.level) - m.xp), true);
        this.takeItem(t, slot);
        this.battle.events.push({ type: 'xp', mon: m, xp: 0, levels: m.level - before });
        this.learnOnLevelUp(m, before);
        return `${m.name} grew to Lv ${m.level}!`;
      }
      case 'stone': {
        if (!m) return 'No Pokémon to use it on';
        const to = stoneEvolution(m.species, def.id);
        if (!to || m.evolving) return `The ${def.name} had no effect on ${m.name}`;
        this.takeItem(t, slot);
        m.evolving = { to, t: 0, swapped: false };
        this.battle.events.push({ type: 'evolve-start', mon: m });
        return '';
      }
      case 'tm':
        return 'Pick a move slot to replace';
      case 'voucher':
        return 'Pick a Pokémon to extract';
      case 'rod':
        return t.isPlayer ? startFishing(this, def.id) : '';
      case 'charm': {
        if (def.id === 'styler') return 'The Capture Styler works from your bag: hold C and draw loops round a wild Pokémon';
        if (def.id === 'ss-ticket') return 'Keep the S.S. Anne Ticket in your bag and win the match: Champion Steven will come to challenge you';
        const secs = (CONFIG.darkness as { stormMaskSeconds?: number }).stormMaskSeconds ?? 120;
        return `The ${def.name} works from your bag: your Pokémon last ${maskTime(secs)} in the storm before falling asleep`;
      }
      case 'styler': {
        if (t.isPlayer && this.shadowBoutFoe()) return this.snagShadow(slot);
        if (partySize(t) >= this.partyCap) return `Your party is full (${this.partyCap}). Release one from its card to make room`;
        let best: Mon | null = null;
        let bd = 3.5;
        for (const o of this.allTrainers) {
          if (o === t) continue;
          for (const p of o.party) {
            if (!p.fainted) continue;
            const d = Math.hypot(p.x - t.x, p.y - t.y);
            if (d < bd) {
              bd = d;
              best = p;
            }
          }
        }
        if (!best) return 'No fainted enemy Pokémon nearby to claim';
        const owner = best.owner as Trainer;
        owner.party.splice(owner.party.indexOf(best), 1);
        best.owner = t;
        best.wild = false;
        best.fainted = false;
        // A Pokémon from a PC stays marked whoever holds it: the original is still in that PC, so
        // keeping this one would make a copy.
        best.hp = Math.max(1, Math.floor(best.maxHp * 0.5));
        best.status = null;
        best.anim.play('Idle', { restart: true });
        t.party.push(best);
        noteCatch(t, best);
        this.takeItem(t, slot);
        this.battle.events.push({ type: 'caught', mon: best, by: t });
        return `Captured ${best.name} with the Styler!`;
      }
    }
  }

  /** After beating a trainer with a Snag Machine in the bag: whose Pokémon the player may take one of. */
  get snagOffer(): { from: Trainer } | null {
    return this.seat.snagOffer;
  }
  set snagOffer(v: { from: Trainer } | null) {
    this.seat.snagOffer = v;
  }

  /** The bag slot of a Snag Machine, or -1. */
  snagSlot(t: Trainer): number {
    return t.items.findIndex((e) => ITEMS[e?.id ?? '']?.kind === 'styler');
  }

  /** Turns the Snag Machine offer down: the machine is kept. */
  declineSnag(): void {
    this.snagOffer = null;
  }

  /**
   * Takes Pokémon `index` of the beaten trainer's party with the Snag Machine (spent). It joins
   * the player's party at half HP. Returns what happened.
   */
  snag(index: number): string {
    const offer = this.snagOffer;
    const p = this.player;
    if (!offer) return '';
    const from = offer.from;
    const m = from.party.filter((x) => !x.captured)[index];
    if (!m) return '';
    if (partySize(p) >= this.partyCap) return `Your party is full (${this.partyCap}): hover a party card and click its X to release one, then pick again`;
    const slot = this.snagSlot(p);
    if (slot < 0) {
      this.snagOffer = null;
      return '';
    }
    from.party.splice(from.party.indexOf(m), 1);
    m.owner = p;
    m.wild = false;
    m.fainted = false;
    // Snagged: a Pokémon from a PC stays marked (its original is still in that trainer's PC).
    m.duelId = undefined;
    m.hp = Math.max(1, Math.floor(m.maxHp * 0.5));
    m.status = null;
    m.target = null;
    m.behavior = joinBehavior(p);
    m.x = m.px = p.x + 0.8;
    m.y = m.py = p.y + 0.4;
    m.anim.play('Idle', { restart: true });
    p.party.push(m);
    noteCatch(p, m);
    this.takeItem(p, slot);
    this.snagOffer = null;
    this.fieldParty(p);
    this.battle.events.push({ type: 'caught', mon: m, by: p });
    return `Snagged ${from.name}'s ${m.name}!`;
  }

  /** First bag slot holding a ball, preferring the given slot. */
  ballSlot(t: Trainer, preferred = -1): number {
    const isBall = (i: number) => ITEMS[t.items[i]?.id ?? '']?.kind === 'ball';
    if (preferred >= 0 && isBall(preferred)) return preferred;
    for (let i = 0; i < t.items.length; i++) if (isBall(i)) return i;
    return -1;
  }

  /** A Pokémon too healthy for balls (Lugia above 10%) that a ball aimed at `to` (or homing on `follow`) would reach. */
  private tooStrongNear(to: { x: number; y: number }, follow: Mon | null): Mon | null {
    if (follow && tooStrongForBalls(follow)) return follow;
    const bout = this.legendBoutFoe();
    for (const w of bout ? [...this.wilds, bout] : this.wilds) {
      if (!BattleSystem.active(w) || !tooStrongForBalls(w)) continue;
      if (Math.hypot(w.x - to.x, w.y - to.y) < 2.5) return w;
    }
    return null;
  }

  /** Throws the ball in `slot` toward a point; the ball is spent either way. */
  /** `follow`: a Pokémon the ball homes in on while it flies (a legendary in its bout dodges about). */
  throwBall(t: Trainer, slot: number, to: { x: number; y: number }, follow: Mon | null = null): boolean {
    const entry = t.items[slot];
    const def = entry ? ITEMS[entry.id] : undefined;
    if (!entry || !def || def.kind !== 'ball') return false;
    // Balls still in the air count: each one may yet add a Pokémon (two quick throws at five used to make seven).
    if (partySize(t) + this.ballsInFlight(t) >= this.partyCap) {
      this.battle.events.push({ type: 'notice', text: partySize(t) >= this.partyCap ? `Your party is full (${this.partyCap}). Release one from its card to make room` : 'Wait for your last ball: your party only has room for one more', seconds: 2.4 });
      return false;
    }
    // A Pokémon that must be worn down first (Lugia below 10%): no ball leaves the hand.
    const strong = this.tooStrongNear(to, follow);
    if (strong) {
      this.battle.events.push({ type: 'notice', text: `${strong.name} is too strong to catch. Weaken it below ${Math.round((ballBelow(strong) ?? 0) * 100)}% HP first`, seconds: 2.4 });
      return false;
    }
    this.takeItem(t, slot);
    const th = newThrow(t, { x: t.x, y: t.y }, to, def.id);
    th.homing = follow;
    this.throws.push(th);
    return true;
  }

  /** This trainer's balls that are still flying or rocking (each could become a catch). */
  ballsInFlight(t: Trainer): number {
    return this.throws.filter((th) => th.thrower === t && th.phase !== 'done' && !th.sendOut).length;
  }

  private stepThrows(dt: number): void {
    // Each ball is judged as its thrower's (their legendary bout, their notices).
    const home = this.seat;
    for (const th of this.throws) {
      this.seat = this.seatOf(th.thrower) ?? home;
      const from = this.battle.events.length;
      try {
        this.stepOneThrow(th, dt);
      } finally {
        if (this.seats.length > 1 && th.thrower.isPlayer) {
          for (let i = from; i < this.battle.events.length; i++) {
            const e = this.battle.events[i] as { type: string; to?: number };
            if (e.type === 'notice' && e.to === undefined) e.to = th.thrower.id;
          }
        }
      }
    }
    this.seat = home;
    this.throws = this.throws.filter((th) => th.phase !== 'done');
  }

  private stepOneThrow(th: Throw, dt: number): void {
    {
      const ev = stepThrow(th, dt);
      if (th.target) th.target.visual = targetVisual(th);
      if (th.sendOut) {
        // A trainer battle send-out: no catching, the Pokémon pops out where it lands.
        if (ev === 'landed') {
          th.phase = 'done';
          this.landSendOut(th);
        }
        return;
      }
      if (ev === 'landed') {
        const sh = this.shadowBoutFoe() ?? this.wilds.find((w) => w.shadow && w.legend && !w.captured) ?? null;
        if (sh && Math.hypot(sh.x - th.x, sh.y - th.y) < 2) {
          th.phase = 'done';
          this.battle.events.push({ type: 'scene-fx', id: 'fx_187', x: sh.x, y: sh.y, scale: 1.4, fps: 16, tint: '#8a3dff' });
          // Only that it bounced: how a Shadow Pokémon is caught is for players to find out.
          this.battle.events.push({ type: 'text', mon: sh, text: 'The Poké Ball bounced off!' });
          return;
        }
        let best: Mon | null = null;
        let bd = 1.4;
        // A legendary in its bout with the player (Hoopa's, Lugia) can be caught like a wild one.
        const boutLegend = this.legendBoutFoe();
        for (const w of boutLegend ? [...this.wilds, boutLegend] : this.wilds) {
          if (!BattleSystem.active(w)) continue;
          const d = Math.hypot(w.x - th.x, w.y - th.y);
          if (d < bd) {
            bd = d;
            best = w;
          }
        }
        if (!best) {
          th.phase = 'done';
          this.battle.events.push({ type: 'notice', text: 'The ball missed', seconds: 1 });
          return;
        }
        if (best.aura) {
          th.phase = 'done';
          this.battle.events.push({ type: 'text', mon: best, text: 'The darkness repels the ball!' });
          return;
        }
        // Still too strong (it healed, or moved under a ball thrown at something else): the ball bounces and is given back.
        if (tooStrongForBalls(best)) {
          th.phase = 'done';
          this.battle.events.push({ type: 'text', mon: best, text: 'The Poké Ball bounced off! Weaken it first' });
          this.giveItem(th.thrower, th.ballId, 1);
          return;
        }
        // Hit: the target reels, then gets pulled into the ball. The ball's rule is judged where it lands.
        th.target = best;
        th.modifier = ballModifier(th.ballId, {
          target: best, thrower: th.thrower, matchTime: this.time,
          inWater: this.ground.inWater(Math.floor(best.x), Math.floor(best.y)),
          inDark: this.isDark(best.x, best.y),
        });
        // Calmed by the Capture Styler: much easier to catch.
        if ((best.calm ?? 0) > 0) th.modifier *= CONFIG.styler.catchMultiplier;
        // A legendary is harder to hold than an ordinary Pokémon (wear it down first).
        if (best.legend) th.modifier *= CONFIG.visitors.legendCatchScale ?? 0.5;
        th.roll = rollCatch(this.rng, best, th.modifier);
        th.phase = 'hit';
        th.phaseT = 0;
        th.x = best.x;
        th.y = best.y + 0.05;
        best.flash = 0.06;
        best.anim.play('Hurt', { restart: true, loop: false });
        this.battle.interrupt(best);
        best.moving = false;
        best.target = null;
        // From the hit until the ball closes nothing can strike it (a teammate's attack used to knock
        // out a 1 HP Pokémon in that moment, wasting the ball).
        best.ballHit = true;
        this.battle.events.push({ type: 'ball-hit', mon: best, x: th.x, y: th.y });
        return;
      }
      if (!th.target) return;
      const w = th.target;
      // Knocked out between the hit and the ball closing (a teammate's attack still landing): a
      // fainted Pokémon can't be caught. Catching it anyway put a fainted, 0 HP Pokémon on the team
      // that the faint animation still held, which jammed swapping, healing and items.
      if (ev === 'absorb' || ev === 'done') w.ballHit = false;
      if (w.fainted) {
        w.ballHit = false;
        w.captured = false;
        w.visual = { scale: 1, alpha: 1, flash: 0 };
        th.target = null;
        th.phase = 'done';
        this.battle.events.push({ type: 'notice', text: `${w.name} fainted before the ball could catch it`, seconds: 2 });
        return;
      }
      if (ev === 'absorb') {
        w.captured = true; // inside the ball: no acting, no targeting, AI suspended
        this.battle.events.push({ type: 'ball-absorb', mon: w, x: th.x, y: th.y });
      } else if (ev === 'click') {
        this.battle.events.push({ type: 'ball-click', mon: w, x: th.x, y: th.y });
      } else if (ev === 'burst') {
        this.battle.events.push({ type: 'ball-burst', mon: w, x: th.x, y: th.y });
      } else if (ev === 'done') {
        w.visual = { scale: 1, alpha: 1, flash: 0 };
        if (th.roll?.caught && w.owner?.legendBout) {
          this.catchBoutLegend(w, w.owner, th.thrower);
          return;
        }
        if (th.roll?.caught && partySize(th.thrower) >= this.partyCap) {
          // No room after all (the party filled while this ball rocked): it breaks free.
          w.captured = false;
          w.anim.play('Idle', { restart: true });
          this.battle.events.push({ type: 'broke-free', mon: w });
          this.battle.events.push({ type: 'notice', text: `Your party is full (${this.partyCap}), so ${w.name} got away`, seconds: 2.4 });
          return;
        }
        if (th.roll?.caught) {
          if (this.wilds.includes(w)) this.wilds.splice(this.wilds.indexOf(w), 1);
          // Darkrai caught: no longer the storm's boss, a team member at the caught-legend level.
          if (w === this.darkrai) {
            this.darkrai = null;
            w.boss = false;
            w.casting = null;
            w.legend = true;
          }
          w.captured = false;
          w.owner = th.thrower;
          w.wild = false;
          w.aura = false;
          // Calm (Capture Styler, or just released) and styler loops are for wild Pokémon only.
          w.calm = 0;
          w.styler = 0;
          // A strong wild keeps no boss traits once it's yours (its patch, temper and boss XP for
          // whoever knocks it out).
          w.landBoss = false;
          w.behavior = joinBehavior(th.thrower);
          w.target = null;
          if (ITEMS[th.ballId]?.special === 'heal') {
            w.hp = w.maxHp;
            this.battle.cureStatus(w);
          }
          // A legendary caught out in the open: an ordinary team member at level 60 from now on.
          if (w.legend) this.tameLegend(w);
          th.thrower.party.push(w);
          noteCatch(th.thrower, w);
          this.battle.events.push({ type: 'caught', mon: w, by: th.thrower });
          if (w.alpha) this.alphaReward(th.thrower.x, th.thrower.y, th.thrower, w);
          // The lead that wore it down learns from the catch too: only when something did wear it down
          // (a catch at full HP, a Quick Ball's first throw, teaches nothing), and at most one level.
          const leadMon = lead(th.thrower);
          const share = (CONFIG.party as typeof CONFIG.party & { catchXpShare?: number }).catchXpShare ?? 0;
          if (leadMon && leadMon !== w && share > 0 && w.everHit) {
            const cap = Math.max(0, xpToNext(leadMon.level) - leadMon.xp);
            const xp = Math.min(cap, Math.round(xpForKnockout(w, leadMon.level) * share * (leadMon.heldItem === 'lucky-egg' ? 1.5 : 1)));
            const levels = gainXp(leadMon, xp);
            this.battle.events.push({ type: 'xp', mon: leadMon, xp, levels });
            if (levels > 0) this.learnOnLevelUp(leadMon, leadMon.level - levels);
          }
        } else {
          w.captured = false;
          w.anim.play('Idle', { restart: true });
          w.target = lead(th.thrower);
          this.battle.events.push({ type: 'broke-free', mon: w });
        }
      }
    }
  }

  /** The ground ball nearest the player within reach, if any. */
  nearestItem(reach = CONFIG.items.playerReach): GroundItem | null {
    let best: GroundItem | null = null;
    let bd = reach;
    for (const it of this.items) {
      const d = Math.hypot(it.x - this.player.x, it.y - this.player.y);
      if (d <= bd) {
        bd = d;
        best = it;
      }
    }
    return best;
  }

  /** Space: the player picks up the nearest ball in reach. Returns false when there is none. */
  pickUp(): boolean {
    const it = this.nearestItem();
    if (!it) return false;
    if (!this.openBall(this.player, this.items.indexOf(it))) {
      // Held items and TMs go to their own tab, so say which one is out of room.
      const gear = (it.contents ?? []).every((c) => isGear(c.id));
      this.battle.events.push({ type: 'notice', text: gear ? 'The Held & TMs tab is full (G to look, the red X throws one away)' : 'The bag is full (the red X on a slot throws it away)', seconds: 2.2 });
    } else if (it.contents?.length && this.items.includes(it)) {
      this.battle.events.push({ type: 'notice', text: 'Some of it did not fit; the rest is still in the ball', seconds: 1.8 });
    }
    return true;
  }

  /** Opens ground ball `i` for a trainer: whatever fits goes in the bag, the rest stays in the ball. */
  private openBall(t: Trainer, i: number): boolean {
    const it = this.items[i] as GroundItem | undefined;
    if (!it) return false;
    if (!it.contents) it.contents = [rollLoot(this.rng, it.tier ?? 'common', t.party.map((m) => baseDex(m.megaFrom?.dex ?? m.dex)))];
    const got: InventorySlot[] = [];
    it.contents = it.contents.filter((c) => {
      // What fits under the carry cap is taken; the rest stays in the ball.
      const n = this.giveUpTo(t, c.id, c.count);
      if (n <= 0) return true;
      got.push({ id: c.id, count: n });
      c.count -= n;
      return c.count > 0;
    });
    if (!got.length) return false;
    const healed = !!it.heal;
    if (healed) for (const m of t.party) if (!m.fainted) {
      m.hp = m.maxHp;
      this.battle.cureStatus(m);
    }
    it.heal = false;
    if (it.contents.length === 0) this.items.splice(i, 1);
    this.battle.events.push({ type: 'pickup', trainer: t, items: got, ball: it.ball, healed });
    return true;
  }

  /** Space beside a healer: the whole party is restored (once every 20 s; the Crystal Healer charges). */
  healAtHealer(): string {
    const s = this.nearService();
    return this.healAt(this.player, s?.kind === 'healer' ? this.outposts[s.index] : undefined);
  }

  /**
   * A trainer asks the healer beside them for a heal (a player's Space, a computer trainer arriving):
   * the same rules for both. Returns what the healer says.
   */
  healAt(t: Trainer, o: { x: number; y: number; cost?: number } | undefined): string {
    const cost = o?.cost ?? 0;
    if (t.duelId) return "The healer can't help mid-battle";
    if (this.time < t.outpostReady) return `The healer needs a moment (${Math.ceil(t.outpostReady - this.time)}s)`;
    const needs = t.party.some((m) => !isRoaming(m) && (m.fainted || m.hp < m.maxHp || m.status));
    if (!needs) return 'Your party is already in top shape';
    if (cost > 0 && this.finalStarted) return 'Crystal Healer: "Not during the final battle!"';
    if (cost > 0 && t.money < cost) return `Crystal Healer: "A full heal is ₽${cost}." You have ₽${t.money}`;
    t.money -= cost;
    t.outpostReady = this.time + 20;
    for (const m of t.party) {
      if (isRoaming(m) || m.captured) continue;
      m.fainted = false;
      m.hp = m.maxHp;
      m.status = null;
      m.drowsy = 0;
      m.anim.play('Idle', { restart: true });
      m.x = t.x;
      m.y = t.y;
    }
    return cost > 0 ? `Paid ₽${cost}. Your Pokémon are fully healed!` : 'Your Pokémon are fully healed!';
  }

  private stepItems(dt: number): void {
    for (const it of this.items) it.bob += dt;
    for (const t of this.allTrainers) {
      if (!t.alive) continue;
      // Rivals scoop balls up as they pass; the player picks them up with Space (pickUp).
      if (!t.isPlayer) {
        for (let i = this.items.length - 1; i >= 0; i--) {
          const it = this.items[i] as GroundItem;
          if (Math.hypot(it.x - t.x, it.y - t.y) > CONFIG.items.pickupRadius) continue;
          this.openBall(t, i);
        }
      }
      // Leftovers regenerate the holder.
      for (const m of t.party) {
        if (m.fainted || m.heldItem !== 'leftovers' || m.hp >= m.maxHp) continue;
        // Its own timer: `busy` is the Pokémon's attack pacing, which this used to reset and stall.
        m.leftoversT = (m.leftoversT ?? 0) + dt;
        if (m.owner && m.leftoversT >= 3) {
          m.leftoversT = 0;
          m.hp = Math.min(m.maxHp, m.hp + Math.max(1, Math.floor(m.maxHp / 16)));
          this.battle.events.push({ type: 'text', mon: m, text: '+Leftovers' });
        }
      }
    }
  }

  private stepOutposts(dt: number): void {
    for (const o of this.outposts) {
      // Emptied in place: online, a new list every step would travel as a new object every time.
      o.users.length = 0;
      for (const t of this.allTrainers) {
        if (!t.alive || this.time < t.outpostReady) continue;
        // No healing in the middle of a battle, even standing right by the healer.
        if (t.duelId) {
          t.healing = 0;
          continue;
        }
        // Maps with healers: a heal is asked for (a player's Space, a computer trainer in stepAi).
        if (this.ground.features?.npcs?.length) continue;
        if (Math.hypot(t.x - o.x, t.y - o.y) > CONFIG.outpost.radius) {
          if (t.healing > 0 && !this.outposts.some((p) => p !== o && Math.hypot(t.x - p.x, t.y - p.y) <= CONFIG.outpost.radius)) t.healing = 0;
          continue;
        }
        // A computer trainer passing by stops only for real damage (not every scratch).
        const needs = t.isPlayer
          ? t.party.some((m) => !isRoaming(m) && (m.fainted || m.hp < m.maxHp || m.status))
          : t.ai === 'heal' || t.party.some((m) => !isRoaming(m) && m.fainted && !m.captured) || partyHpFraction(t) < 0.75;
        if (!needs) continue;
        // Rivals pay at the Crystal Healer too (and pass it by when they can't).
        if ((o.cost ?? 0) > t.money || (o.cost && this.finalStarted)) continue;
        o.users.push(t);
        t.healing += dt;
        if (t.healing >= CONFIG.outpost.healSeconds) {
          t.healing = 0;
          t.money -= o.cost ?? 0;
          t.outpostReady = this.time + 20;
          for (const m of t.party) {
            if (isRoaming(m)) continue;
            m.fainted = false;
            m.hp = m.maxHp;
            m.status = null;
            m.drowsy = 0;
            m.anim.play('Idle', { restart: true });
            m.x = t.x;
            m.y = t.y;
          }
          // Only the trainer who healed hears of it (nobody is told when someone else heals).
          if (t.isPlayer) this.noticeFor(t, 'Party fully healed!', 1.5);
        }
      }
    }
  }

  private stepNpcs(dt: number): void {
    for (const n of this.npcs) {
      const r = this.routes.get(n.id);
      if (!r) continue;
      const p = r.points[r.index] as { x: number; y: number };
      const dx = p.x - n.x;
      const dy = p.y - n.y;
      const d = Math.hypot(dx, dy);
      if (d < 0.08) {
        n.moving = false;
        r.wait -= dt;
        if (r.wait <= 0) {
          r.index = (r.index + 1) % r.points.length;
          r.wait = this.rng.range(0.8, 2);
        }
        continue;
      }
      const step = Math.min(d, 1.6 * dt);
      const moved = tryMove(this.ground, n, (dx / d) * step, (dy / d) * step, 0.2);
      n.dir = dirFromVector(dx, dy, n.dir);
      this.afterTrainerMove(n, moved);
      if (moved < step * 0.2) {
        r.index = (r.index + 1) % r.points.length;
      }
    }
  }

  private aiWorld(): AiWorld {
    return {
      ground: this.ground,
      rng: this.rng,
      items: this.items,
      outposts: this.outposts,
      rivals: [],
      darkRadius: this.darkRadius,
      centerX: this.centerX,
      centerY: this.centerY,
      wilds: this.wilds,
      comfortRadius: (level: number) => this.comfortRadius(level),
      clearLine: (ax, ay, bx, by) => this.nav.clearLine(ax, ay, bx, by),
    };
  }

  /**
   * Gives up on a target the trainer is not getting any closer to (behind a cliff, across water,
   * inside a building): after `stuckSeconds` without a tile of progress it is banned for a while.
   */
  private watchAiProgress(t: Trainer): void {
    // Backing off and getting nowhere (a wall that way): back off another way.
    if (t.ai === 'flee' && !t.aiKey && t.aiTarget) {
      const d = Math.hypot(t.aiTarget.x - t.x, t.aiTarget.y - t.y);
      const p = t.aiProgress;
      if (!p || d < p.best - 0.5) t.aiProgress = { best: d, since: this.time };
      else if (d > 1 && this.time - p.since > 2) {
        const a = (this.rng.chance(0.5) ? 1 : -1) * (Math.PI / 2);
        const vx = t.aiTarget.x - t.x;
        const vy = t.aiTarget.y - t.y;
        t.aiTarget = { x: t.x + vx * Math.cos(a) - vy * Math.sin(a), y: t.y + vx * Math.sin(a) + vy * Math.cos(a) };
        t.aiProgress = undefined;
        t.aiTimer = Math.max(t.aiTimer, 1.5);
      }
      return;
    }
    if (!t.aiKey || !t.aiTarget) {
      t.aiProgress = undefined;
      return;
    }
    // Progress is kept per errand, not per spell of walking to it: a trainer that flips between two
    // errands every second (an item just behind a cliff and the shop past it: each step toward one
    // makes the other look better) used to restart the clock with every flip and walk back and
    // forth for minutes. Only the time it actually spends on an errand counts toward giving up on
    // it, and an errand left alone for 20 s starts afresh.
    const d = Math.hypot(t.aiTarget.x - t.x, t.aiTarget.y - t.y);
    const book = (t.aiErrands ??= {});
    let p = book[t.aiKey];
    if (p && this.time - p.seen > 20) p = undefined;
    if (!p || d < p.best - 1) {
      book[t.aiKey] = { best: d, stuck: 0, seen: this.time };
      return;
    }
    p.stuck += Math.min(0.1, this.time - p.seen);
    p.seen = this.time;
    const near = t.ai === 'hunt' ? 4 : t.ai === 'heal' ? CONFIG.outpost.radius : t.ai === 'shop' ? 0.6 : 1;
    if (d > near && p.stuck > 6) {
      (t.aiBans ??= {})[t.aiKey] = this.time + 40;
      delete book[t.aiKey];
      t.aiKey = null;
      t.aiProgress = undefined;
      t.aiTimer = 0;
    }
    // Forget errands long left behind.
    for (const k of Object.keys(book)) if (this.time - book[k]!.seen > 60) delete book[k];
  }

  /**
   * How close to the crystal a team of `level` can wander before the wild
   * Pokémon outclass it (wilds up to about three levels above it).
   */
  comfortRadius(level: number): number {
    const w = CONFIG.wild as typeof CONFIG.wild & { centerLevelCurve?: number };
    const allowed = level + 3 - 5;
    if (allowed >= w.centerLevelBonus) return 0;
    if (allowed <= 0) return w.centerLevelRadius;
    return w.centerLevelRadius * (1 - (allowed / w.centerLevelBonus) ** (1 / (w.centerLevelCurve ?? 1.2)));
  }

  private stepAi(t: Trainer, dt: number): void {
    const world = this.aiWorld();
    world.rivals = this.allTrainers.filter((o) => o !== t && o.alive && !o.challenger && !o.visitor && !sameTeam(o, t));
    const st = botState(t);
    t.aiTimer -= dt;
    if (t.aiTimer <= 0) {
      t.aiTimer = this.rng.range(0.4, 0.9);
      const bans = t.aiBans ?? {};
      world.banned = (key) => (bans[key] ?? 0) > this.time;
      world.time = this.time;
      world.fieldLimit = (CONFIG.party as typeof CONFIG.party & { fieldLimit?: number }).fieldLimit ?? 2;
      world.wantsCatch = (w) => wantsCatch(this, t, w);
      st.avoid = (st.avoid ?? []).filter((a) => a.until > this.time);
      world.avoid = st.avoid;
      world.idle = st.idleT ?? 0;
      world.sinceHunt = st.sinceHunt ?? 0;
      // A wild fighting its team, or the one it was hunting, already hurt: a fight it is in the middle of.
      // (One inside a ball it threw counts: it waits to see the ball click or burst.)
      const inBall = (w: Mon) => w.captured && this.throws.some((th) => th.thrower === t && th.target === w);
      world.fighting = this.wilds.find((w) => !w.fainted && (BattleSystem.active(w) || inBall(w)) && Math.hypot(w.x - t.x, w.y - t.y) < 9 && (inBall(w) || w.target?.owner === t || (t.aiKey === `m${w.id}` && w.hp < w.maxHp))) ?? null;
      world.exploring = st.exploring ?? null;
      const shop = shopFor(this, t);
      const spot = shop ? this.shopSpot(shop) : null;
      // (Not one the storm has already swallowed.)
      world.shop = spot && Math.hypot(spot.x - this.centerX, spot.y - this.centerY) < this.darkRadius - 3 ? spot : null;
      world.throwAt = throwOnlyTarget(this, t, world.banned);
      world.bold = st.bold;
      const left = this.allTrainers.filter((o) => o.alive && !o.challenger && !o.visitor);
      world.lastFoe = left.length === 2 && left.includes(t) ? (left.find((o) => o !== t) ?? null) : null;
      const d = decide(t, world);
      t.ai = d.ai;
      st.why = d.why;
      // Time with nothing to do (wandering): long enough, and it sets off exploring.
      // (Backing off from something counts as nothing to do: it is not getting anywhere either.)
      st.idleT = (d.ai === 'roam' && d.key !== 'explore') || d.ai === 'flee' ? (st.idleT ?? 0) + t.aiTimer : d.ai === 'roam' ? (st.idleT ?? 0) : 0;
      st.sinceHunt = d.ai === 'hunt' ? 0 : (st.sinceHunt ?? 0) + t.aiTimer;
      st.exploring = d.key === 'explore' ? d.target : null;
      if (d.key === 'explore' && !world.exploring) st.idleT = 0;
      // Turned back by a wild (or a rival) that would beat it on the way to something: leave that errand for a
      // while (a different one, or a way round, rather than straight back into it).
      if ((d.why === 'wild' || d.why === 'rival') && t.aiKey && t.aiKey !== 'explore' && !t.aiKey.startsWith('r')) (t.aiBans ??= {})[t.aiKey] = this.time + 25;
      // Backing off from a wild that would beat it: keep clear of that spot for a while.
      if (d.why === 'wild' && d.target) st.avoid?.push({ x: 2 * t.x - d.target.x, y: 2 * t.y - d.target.y, until: this.time + 25 });
      t.aiTarget = d.target;
      if ((d.key ?? null) !== (t.aiKey ?? null)) t.aiProgress = undefined;
      t.aiKey = d.key ?? null;
      // Hunting to catch: keep at it (a ball may be in the air); hunting anything else ends a catch.
      if (d.ai === 'hunt') setCatchTarget(t, d.catchTarget ?? (st.catchTarget && d.key === `m${st.catchTarget.id}` ? st.catchTarget : null), !!d.throwOnly);
      else if (d.ai !== 'flee' || !st.catchTarget) setCatchTarget(t, null);
    }
    // A hunt going nowhere (its target out of the team's reach across a cliff or water, or never
    // landing a hit): after 20 s with the target's HP no lower, give up on it for three minutes.
    if (t.ai === 'hunt' && t.aiKey) {
      const prey = this.wilds.find((w) => `m${w.id}` === t.aiKey);
      if (st.hunt?.key !== t.aiKey || (prey && prey.hp < st.hunt.hp - 0.5)) st.hunt = { key: t.aiKey, since: this.time, hp: prey?.hp ?? 0 };
      else if (this.time - st.hunt.since > 20) {
        (t.aiBans ??= {})[t.aiKey] = this.time + 180;
        st.hunt = undefined;
        t.aiTimer = 0;
      }
    }
    // A ball-only try that used up its balls (or the wild noticed it): leave that one be.
    if (st.throwOnly && st.catchTarget && ((st.balls >= THROW_ONLY_BALLS && !this.throws.some((th) => th.thrower === t && th.phase !== 'done')) || st.catchTarget.target?.owner === t)) {
      (t.aiBans ??= {})[`m${st.catchTarget.id}`] = this.time + 120;
      setCatchTarget(t, null);
      t.aiTimer = 0;
    }
    // A catch target that a ball is holding, or that the team is wearing down, stays the target.
    const ct = st.catchTarget;
    if (ct && !ct.fainted && ct.wild && t.ai === 'hunt') t.aiTarget = { x: ct.x, y: ct.y };
    // Movement toward the target, at a player's walking pace.
    let moved = 0;
    const target = t.aiTarget;
    if (target) {
      let dx = target.x - t.x;
      let dy = target.y - t.y;
      const d = Math.hypot(dx, dy);
      let stop = 0.35;
      if (t.ai === 'engage') stop = 2.4;
      if (t.ai === 'heal') stop = 0.5;
      if (t.ai === 'shop') stop = 0.3;
      // Hunting: close enough for the team to reach it; catching: inside throwing range too.
      if (t.ai === 'hunt') stop = ct ? Math.min(3, CONFIG.catch.throwRange - 2) : 3;
      // A ball-only try: just outside the wild's notice, inside throwing range.
      if (t.ai === 'hunt' && st.throwOnly) stop = Math.max(CONFIG.wild.aggroRange + 0.6, CONFIG.catch.throwRange - 0.9);
      // Close but across a cliff, a river or a wall: not there yet (the team can't get at it from here).
      if ((t.ai === 'hunt' || t.ai === 'engage') && d <= stop && !this.nav.clearLine(t.x, t.y, target.x, target.y)) stop = 0.5;
      if (d > stop) {
        dx /= d;
        dy /= d;
        if (!this.nav.clearLine(t.x, t.y, target.x, target.y)) {
          const step = this.nav.dir(t.x, t.y, target.x, target.y);
          if (step) {
            dx = step.x;
            dy = step.y;
          }
        }
        const speed = this.trainerSpeed(t);
        // Stuck: in the last 1.2 s it got less than 0.6 tiles from where it was, though it means to go
        // somewhere (pressed into a staircase cliff's notch, a corner of a building, a chest, a fence
        // end, and stepping round it only rocks it back and forth). It then walks the grid for a moment,
        // as a player would pick their way out: to the middle of its tile, then tile middle to tile
        // middle along the route (from a tile's middle the next tile's middle is always a clear step).
        const w = (t.wedge ??= { x: t.x, y: t.y, at: this.time, until: 0 });
        if (this.time >= w.until && this.time - w.at > 1.2) {
          if (Math.hypot(t.x - w.x, t.y - w.y) < 0.6) w.until = this.time + 1.5;
          w.x = t.x;
          w.y = t.y;
          w.at = this.time;
        }
        if (this.time < w.until) moved = this.walkTiles(t, target, speed * dt);
        else {
          w.wp = undefined;
          moved = moveAround(this.ground, t, dx * speed * dt, dy * speed * dt, CONFIG.player.radius, dt);
        }
        t.dir = dirFromVector(dx, dy, t.dir);
        if (moved < speed * dt * 0.2) t.aiTimer = Math.min(t.aiTimer, 0.1);
      } else if (t.wedge) {
        // Standing where it means to: not wedged.
        t.wedge.x = t.x;
        t.wedge.y = t.y;
        t.wedge.at = this.time;
      }
    }
    this.watchAiProgress(t);
    this.separate(t);
    this.afterTrainerMove(t, moved);
    // At the healer: ask for a heal, by a player's rules (healAt).
    if (this.ground.features?.npcs?.length && this.time >= t.outpostReady) {
      const o = this.outposts.find((p) => Math.hypot(p.x - t.x, p.y - t.y) <= CONFIG.outpost.radius);
      const needs = t.ai === 'heal' || t.party.some((m) => !m.captured && m.fainted) || partyHpFraction(t) < 0.75;
      if (o && needs) this.healAt(t, o);
    }
    // At an item ball it could not take (no room for what is in it): leave it be for a while.
    if (t.ai === 'seekItem' && t.aiKey && t.aiTarget && Math.hypot(t.aiTarget.x - t.x, t.aiTarget.y - t.y) < CONFIG.items.pickupRadius * 0.8) {
      const key = t.aiKey;
      if (this.items.some((it) => `i${it.id}` === key)) {
        (t.aiBans ??= {})[key] = this.time + 120;
        t.aiTimer = 0;
      }
    }
    // At the stall: restock.
    if (t.ai === 'shop') {
      const shop = this.shops.find((s) => Math.hypot(s.npc.x - t.x, s.npc.y - t.y) <= 1.8 + (s.npc.counter ? 0.8 : 0) + 0.3);
      if (shop) {
        shopAt(this, t, shop);
        (t.aiBans ??= {}).shop = this.time + 90;
        t.aiTimer = 0;
      }
    }
    botTick(this, t, dt);
    pilotLead(this, t);
  }

  /**
   * One step of a trainer picking its way along the walking grid: to the middle of its tile first,
   * then straight to the middle of the next tile on the route to `to` (the movement rules are the
   * usual ones: tryMove, the trainer's radius). Returns the distance moved.
   */
  private walkTiles(t: Trainer, to: { x: number; y: number }, step: number): number {
    const w = t.wedge as NonNullable<Trainer['wedge']>;
    // The tile middle it is walking to: its own tile's first, then the next one on the route.
    let wp = w.wp;
    if (!wp) wp = w.wp = { x: Math.floor(t.x) + 0.5, y: Math.floor(t.y) + 0.5 };
    if (Math.hypot(wp.x - t.x, wp.y - t.y) < 0.06) {
      const way = this.nav.dir(wp.x, wp.y, to.x, to.y);
      if (!way) {
        // Its own tile holds the goal (or there is no way): straight at it.
        w.wp = undefined;
        const d = Math.hypot(to.x - t.x, to.y - t.y);
        return d > 0.05 ? tryMove(this.ground, t, ((to.x - t.x) / d) * Math.min(d, step), ((to.y - t.y) / d) * Math.min(d, step), CONFIG.player.radius) : 0;
      }
      wp = w.wp = { x: Math.floor(wp.x + way.x * 1.2) + 0.5, y: Math.floor(wp.y + way.y * 1.2) + 0.5 };
    }
    const d = Math.hypot(wp.x - t.x, wp.y - t.y);
    const moved = tryMove(this.ground, t, ((wp.x - t.x) / d) * Math.min(d, step), ((wp.y - t.y) / d) * Math.min(d, step), CONFIG.player.radius);
    // Pushed off its line (a Pokémon in the way): start again from the tile it is on.
    if (moved < 1e-4) w.wp = undefined;
    return moved;
  }

  /** Where a trainer stands to be served at a stall: open, reachable ground within a player's reach of its vendor. */
  private shopSpots = new Map<Shop, { x: number; y: number } | null>();
  shopSpot(shop: Shop): { x: number; y: number } | null {
    if (this.shopSpots.has(shop)) return this.shopSpots.get(shop) ?? null;
    const reach = 1.8 + (shop.npc.counter ? 0.8 : 0) - 0.2;
    let best: { x: number; y: number; d: number } | null = null;
    const nx = Math.floor(shop.npc.x);
    const ny = Math.floor(shop.npc.y);
    for (let y = ny - 3; y <= ny + 3; y++) {
      for (let x = nx - 3; x <= nx + 3; x++) {
        const cx = x + 0.5;
        const cy = y + 0.5;
        const d = Math.hypot(cx - shop.npc.x, cy - shop.npc.y);
        if (d > reach || !this.ground.reachable(x, y) || !canStand(this.ground, cx, cy, CONFIG.player.radius)) continue;
        // In front of the stall (south of the vendor) first.
        const score = d + (cy < shop.npc.y ? 1 : 0);
        if (!best || score < best.d) best = { x: cx, y: cy, d: score };
      }
    }
    const spot = best ? { x: best.x, y: best.y } : null;
    this.shopSpots.set(shop, spot);
    return spot;
  }

  /** A reachable, open tile as far from the centre as possible: the map edge. */
  /** Where the player (first) and the rival trainers start this match. */
  startSpots: Array<{ x: number; y: number }> = [];

  /**
   * Random starting points near the coast: open, reachable ground a few tiles
   * from the sea and far from the crystal, clear of towns and the arena. The
   * player's is any of them; each rival takes the one farthest from those
   * already taken (from a random handful), so nobody starts on top of anyone.
   */
  pickStartSpots(n: number): Array<{ x: number; y: number }> {
    const g = this.ground;
    const W = g.cols;
    const H = g.rows;
    // Distance (in steps) from every tile to the nearest sea or map edge.
    const sea = new Int32Array(W * H).fill(-1);
    let q: number[] = [];
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        if (g.biomeAt(x, y) === 'water' || x === 0 || y === 0 || x === W - 1 || y === H - 1) {
          sea[y * W + x] = 0;
          q.push(y * W + x);
        }
      }
    }
    while (q.length) {
      const next: number[] = [];
      for (const i of q) {
        const x = i % W;
        const y = (i - x) / W;
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
          const j = ny * W + nx;
          if (sea[j] !== -1) continue;
          sea[j] = (sea[i] ?? 0) + 1;
          next.push(j);
        }
      }
      q = next;
    }
    const services = this.mapServices();
    const maxD = Math.hypot(W, H) / 2;
    const pool: Array<{ x: number; y: number }> = [];
    for (let ty = 4; ty < H - 4; ty += 2) {
      for (let tx = 4; tx < W - 4; tx += 2) {
        const d = sea[ty * W + tx] ?? 0;
        if (d < 3 || d > 9 || !g.reachable(tx, ty)) continue;
        const x = tx + 0.5;
        const y = ty + 0.5;
        if (Math.hypot(x - this.centerX, y - this.centerY) < maxD * 0.45) continue;
        let open = 0;
        for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) if (g.reachable(tx + dx, ty + dy)) open++;
        if (open < 22) continue;
        if (services.some((s) => Math.hypot(s.x - x, s.y - y) < 14)) continue;
        if (g.features?.arena && inArena(g.features.arena, x, y, 6)) continue;
        pool.push({ x, y });
      }
    }
    if (!pool.length) {
      const out: Array<{ x: number; y: number }> = [];
      for (let i = 0; i < n; i++) out.push(this.edgeSpawn(out));
      return out;
    }
    const out: Array<{ x: number; y: number }> = [this.rng.pick(pool)];
    while (out.length < n) {
      let best = pool[0] as { x: number; y: number };
      let bd = -1;
      for (let k = 0; k < 40; k++) {
        const c = this.rng.pick(pool);
        const d = Math.min(...out.map((o) => Math.hypot(o.x - c.x, o.y - c.y)));
        if (d > bd) {
          bd = d;
          best = c;
        }
      }
      out.push(best);
    }
    return out;
  }

  /**
   * Seconds in the darkness before a Pokémon falls asleep. A trainer carrying the Storm Mask
   * (bought from the Wandering Merchant) keeps their Pokémon awake stormMaskSeconds (2 minutes) in the darkness.
   */
  drowsySeconds(m: Mon): number {
    const base = CONFIG.darkness.drowsySeconds;
    const owner = m.owner;
    const masked = !!owner && (owner.items.some((e) => e?.id === 'storm-mask') || owner.held.some((e) => e?.id === 'storm-mask'));
    return masked ? ((CONFIG.darkness as { stormMaskSeconds?: number }).stormMaskSeconds ?? 120) : base;
  }

  /** How long a trainer lasts in the storm: trainerToleranceScale times their Pokémon (a Storm Mask stretches both). */
  trainerStormSeconds(t: Trainer): number {
    const c = CONFIG.darkness as { stormMaskSeconds?: number; trainerToleranceScale?: number };
    const masked = t.items.some((e) => e?.id === 'storm-mask') || t.held.some((e) => e?.id === 'storm-mask');
    return (masked ? (c.stormMaskSeconds ?? 120) : CONFIG.darkness.drowsySeconds) * (c.trainerToleranceScale ?? 2);
  }

  /**
   * Trainers in the storm: exposure builds while they stand in it and drains twice as fast out of
   * it. Full, the trainer collapses: wiped out (back at an outpost, bag dropped, their Pokémon back
   * in their balls), or out of the match once the final showdown has begun.
   */
  private stepTrainerStorm(dt: number): void {
    for (const t of this.allTrainers) {
      // In Darkrai's grip: dragged down into the shadows, then out of the match.
      if (t.alive && t.grabbed != null) {
        t.grabbed += dt;
        t.moving = false;
        if (t.grabbed >= GRAB_SECONDS) this.eliminate(t);
        continue;
      }
      if (!t.alive || t.downUntil != null || t.visitor || t.hidden || t.challenger) continue;
      if (t.duelId) continue;
      if (this.steven.protects(t)) {
        t.stormT = 0;
        continue;
      }
      if (this.isDark(t.x, t.y)) {
        t.stormT = (t.stormT ?? 0) + dt;
        if (t.stormT >= this.trainerStormSeconds(t)) this.collapseInStorm(t);
      } else if (t.stormT) t.stormT = Math.max(0, t.stormT - dt * 2);
    }
  }

  private collapseInStorm(t: Trainer): void {
    this.withSeat(t, () => this.collapse(t));
  }

  private collapse(t: Trainer): void {
    t.stormT = 0;
    if (t.isPlayer && this.controlled) this.releaseControl();
    for (const m of t.party) {
      if (m.captured) continue;
      this.battle.interrupt(m);
      m.target = null;
      m.stowed = true;
    }
    // Passing out in the storm loses the match: Darkrai rises behind the trainer, takes hold and
    // drags them down into the shadows (the screen plays it: the 'darkrai-grab' event), then they are out.
    this.battle.events.push({ type: 'notice', text: t.isPlayer ? 'You pass out in the storm... Darkrai takes you into the shadows' : `${t.name} passed out in the storm and was dragged into the shadows`, seconds: 3.5 });
    this.battle.events.push({ type: 'darkrai-grab', trainer: t, x: t.x, y: t.y });
    t.grabbed = 0;
    t.moving = false;
  }

  /** The species each land's wild Pokémon were drawn from this match (for checks and tests). */
  spawnRotation: Record<string, string[]> = {};

  /** Towns' healers, vendors and challenger from the map file, for keeping starts away from them. */
  private mapServices(): Array<{ x: number; y: number }> {
    const npcs = this.ground.features?.npcs ?? [];
    return npcs.map((n) => ({ x: n.x, y: n.y }));
  }

  edgeSpawn(exclude: Array<{ x: number; y: number }> = []): { x: number; y: number } {
    let best = { x: this.centerX, y: this.centerY };
    let bestScore = -Infinity;
    for (let ty = 0; ty < this.ground.rows; ty++) {
      for (let tx = 0; tx < this.ground.cols; tx++) {
        if (!this.ground.reachable(tx, ty)) continue;
        let open = 0;
        for (let dy = -3; dy <= 3; dy++) for (let dx = -3; dx <= 3; dx++) if (this.ground.reachable(tx + dx, ty + dy)) open++;
        if (open < 30) continue;
        const dc = Math.hypot(tx + 0.5 - this.centerX, ty + 0.5 - this.centerY);
        let score = dc + this.rng.next() * 2;
        for (const e of exclude) score -= Math.max(0, 30 - Math.hypot(tx + 0.5 - e.x, ty + 0.5 - e.y));
        if (score > bestScore) {
          bestScore = score;
          best = { x: tx + 0.5, y: ty + 0.5 };
        }
      }
    }
    return best;
  }

  /** Drops party members onto their formation spots (or the trainer's tile when blocked). */
  placeParty(t: Trainer): void {
    t.party.forEach((m, i) => {
      const ang = (i / Math.max(1, t.party.length)) * Math.PI * 2;
      const r = 0.9 + i * 0.3;
      const x = t.x + Math.cos(ang) * r;
      const y = t.y + Math.sin(ang) * r;
      const ok = canStand(this.ground, x, y, 0.22);
      m.x = m.px = ok ? x : t.x;
      m.y = m.py = ok ? y : t.y;
      m.dir = t.dir;
    });
  }

  /** The bag every trainer starts a match with (config items.startingKit: three Poké Balls and a Potion). */
  private giveStartingKit(t: Trainer): void {
    const kit = ((CONFIG.items as unknown as { startingKit?: Array<[string, number]> }).startingKit ?? []);
    for (const [id, count] of kit) if (ITEMS[id]) this.giveItem(t, id, count);
  }

  makeTrainer(name: string, role: string, isPlayer: boolean, x: number, y: number): Trainer {
    return {
      id: nextId++, name, role, isPlayer, x, y, px: x, py: y, dir: 4 as Dir8, moving: false, walkPhase: 0,
      party: [], items: new Array<InventorySlot | null>(CONFIG.items.inventorySize).fill(null),
      held: new Array<InventorySlot | null>(CONFIG.items.inventorySize).fill(null), alive: true,
      stats: { catches: 0, knockouts: 0, eliminations: 0, damage: 0, timeSurvived: 0 },
      ai: 'roam', aiTimer: 0, aiTarget: null, healing: 0, outpostReady: 0, attackTimer: 1, roamTimer: 0, money: SHOPS.startMoney,
    };
  }

  /**
   * A trainer's starting Pokémon, the same for everyone who starts with that species: the match's
   * starting level, the moves its species knows there (a legendary's signature move held back,
   * data.ts starterMoves), no held item. Not shiny, unless the dex ends in '*' (online: a player
   * starting with a Pokémon they own as a shiny).
   */
  makeStarter(dex: string, level: number, owner: Trainer, x: number, y: number): Mon {
    // Marks after the dex: '!' from their PC (never kept again), '^' an Alpha, '*' a shiny (online: a line they own as one).
    const shiny = dex.endsWith('*');
    let base = shiny ? dex.slice(0, -1) : dex;
    const alpha = base.endsWith('^');
    if (alpha) base = base.slice(0, -1);
    const fromPc = base.endsWith('!');
    if (fromPc) base = base.slice(0, -1);
    const m = this.makeMon(base, level, owner, x, y, shiny);
    if (alpha) m.alpha = true;
    if (fromPc) m.fromPc = true;
    m.moves = starterMoves(m.species, level);
    m.cooldowns = m.moves.map(() => 0);
    return m;
  }

  makeMon(dex: string, level: number, owner: Trainer | null, x: number, y: number, shiny = false): Mon {
    const sp = species(dex);
    const stats = statsAtLevel(sp.stats, statLevel(sp, level));
    const sprites = this.sprites.get(dex, shiny);
    const moves = movesAt(sp, level);
    return {
      id: nextId++, dex, species: sp, name: sp.name, level, hp: stats.hp, maxHp: stats.hp, stats,
      stages: { atk: 0, def: 0, spe: 0 }, types: [...sp.types], moves, cooldowns: moves.map(() => 0),
      x, y, px: x, py: y, dir: 0, anim: new AnimPlayer(sprites), sprites, owner, wild: owner === null, boss: false,
      fainted: false, status: null, statusTimer: 0, flash: 0, homeX: x, homeY: y, targetX: x, targetY: y,
      idleTimer: this.rng.range(0.5, 3), moving: false, inDark: false, drowsy: 0, outsideDark: 0, aura: false,
      heldItem: null, busy: 0, casting: null, target: null, captured: false,
      behavior: owner ? (owner.party.length === 0 ? 'aggressive' : joinBehavior(owner)) : 'guard', xp: 0, wander: null, wanderPause: 0,
      roamTarget: null, recall: false, sinceHit: 999, visual: { scale: 1, alpha: 1, flash: 0 }, evolving: null,
      shiny: shiny && SpriteRegistry.hasShiny(dex),
    };
  }

  private spawnWilds(): void {
    const g = this.ground;
    const byBiome: Record<Biome, Array<{ x: number; y: number }>> = { meadow: [], forest: [], shore: [], water: [], snow: [], desert: [], autumn: [], castle: [] };
    const clear = CONFIG.wild.spawnClearance;
    for (let ty = 0; ty < g.rows; ty++) {
      for (let tx = 0; tx < g.cols; tx++) {
        if (!g.reachable(tx, ty)) continue;
        if (Math.hypot(tx + 0.5 - this.centerX, ty + 0.5 - this.centerY) < 2) continue;
        // none right beside a trainer's starting point (the planned starts, or the player)
        if (Math.hypot(tx + 0.5 - this.player.x, ty + 0.5 - this.player.y) < clear) continue;
        if (this.startSpots.some((s) => Math.hypot(tx + 0.5 - s.x, ty + 0.5 - s.y) < clear)) continue;
        if (this.ground.features?.arena && inArena(this.ground.features.arena, tx + 0.5, ty + 0.5, 3)) continue;
        if (this.inTown(tx + 0.5, ty + 0.5)) continue;
        if (this.ground.features?.finalArena && inArena(this.ground.features.finalArena, tx + 0.5, ty + 0.5, 3)) continue;
        const b = g.biomeAt(tx, ty);
        byBiome[b].push({ x: tx + 0.5, y: ty + 0.5 });
        if (b !== 'water') {
          for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
            if (g.biomeAt(tx + dx, ty + dy) === 'water') {
              byBiome.water.push({ x: tx + 0.5, y: ty + 0.5 });
              break;
            }
          }
        }
      }
    }
    type Row = SpawnRow;
    type Table = { count: number; levels?: number[]; table?: Row[]; use?: string; habitatSlots?: Record<string, [number, number]> };
    // Every match differs: each land keeps its own table (weights jittered) plus a few species drawn
    // from its rotation pool for this match; starters and pseudo-legendaries are placed by their own
    // rule (rare), so each of them is equally available whatever its land.
    const extra = SPAWNS as unknown as {
      rotation?: Record<string, Row[]>; rotationPicks?: number; rotationPicksByLand?: Record<string, number>;
      tableJitter?: [number, number];
      rare?: RareConfig;
      habitats?: Record<string, { zones?: Array<[number, number, number, number]>; biome?: Biome }>;
    };
    const tables = {} as Record<Biome, Table>;
    for (const [b, t] of Object.entries(SPAWNS.biomes as unknown as Record<Biome, Table>) as Array<[Biome, Table]>) {
      if (!t.table) {
        tables[b] = t;
        continue;
      }
      const [j0, j1] = extra.tableJitter ?? [1, 1];
      const rows: Row[] = t.table.map((r) => ({ ...r, weight: r.weight * this.rng.range(j0, j1) }));
      const lv = t.levels ?? [3, 6];
      // The rotation picks: by weight, without repeats, never a species already in the table (a pick
      // that duplicated the table used to be a wasted pick).
      const pool = (extra.rotation?.[b] ?? []).filter((r) => !rows.some((x) => x.dex === r.dex));
      for (const r of weightedPicks(this.rng, pool, extra.rotationPicksByLand?.[b] ?? extra.rotationPicks ?? 0)) {
        // Rare picks (starters, pseudo-legendaries) come a little stronger, like a table's rare entries.
        rows.push(r.weight <= 1.5 ? { ...r, levels: [(lv[0] ?? 3) + 3, (lv[1] ?? 6) + 2] } : { ...r });
      }
      tables[b] = { ...t, table: rows };
    }
    this.spawnRotation = Object.fromEntries(Object.entries(tables).map(([b, t]) => [b, (t.table ?? []).map((r) => r.dex)]));
    const nearest = (tables.meadow?.use || tables.shore?.use) ? this.nearestLand(tables) : null;
    const landAt = (spot: { x: number; y: number }, biome: Biome): Biome | null =>
      tables[biome]?.use && nearest ? nearest[Math.floor(spot.y) * g.cols + Math.floor(spot.x)] ?? null : biome;
    const inHabitat = (h: string, spot: { x: number; y: number }, biome: Biome): boolean => {
      const def = extra.habitats?.[h];
      if (!def) return false;
      if (def.biome && biome !== def.biome) return false;
      if (def.zones && !def.zones.some(([cx, cy, rx, ry]) => ((spot.x - cx) / rx) ** 2 + ((spot.y - cy) / ry) ** 2 <= 1)) return false;
      return !!(def.biome || def.zones);
    };
    const used = new Set<string>();
    const key = (p: { x: number; y: number }) => `${Math.floor(p.x)},${Math.floor(p.y)}`;
    const placed: Record<string, number> = {};
    // Habitat slots first: each land puts a few of its spawns where its habitat entries live (the
    // desert ruins, its mesas, its beaches), rolling only among those entries there.
    for (const [land, table] of Object.entries(tables) as Array<[Biome, Table]>) {
      if (table.use || !table.table?.length || !table.habitatSlots) continue;
      for (const [h, range] of Object.entries(table.habitatSlots)) {
        const rows = table.table.filter((r) => r.habitat === h);
        if (!rows.length) continue;
        const cands: Array<{ x: number; y: number; biome: Biome }> = [];
        for (const [bb, list] of Object.entries(byBiome) as Array<[Biome, Array<{ x: number; y: number }>]>) {
          if (bb === 'water') continue;
          for (const p of list) if (landAt(p, bb) === land && inHabitat(h, p, bb)) cands.push({ ...p, biome: bb });
        }
        const n = Math.min(this.rng.int(range[0] ?? 1, range[1] ?? range[0] ?? 1), cands.length);
        for (const spot of this.rng.shuffle(cands)) {
          if ((placed[`${land}:${h}`] ?? 0) >= n) break;
          if (used.has(key(spot))) continue;
          // Spread out: not right beside another habitat spawn.
          if ([...used].some((k) => { const [ux, uy] = k.split(',').map(Number) as [number, number]; return Math.abs(ux - spot.x) < 3 && Math.abs(uy - spot.y) < 3; })) continue;
          used.add(key(spot));
          placed[`${land}:${h}`] = (placed[`${land}:${h}`] ?? 0) + 1;
          placed[land] = (placed[land] ?? 0) + 1;
          this.spawnWild(this.rng.weighted(rows, (r) => r.weight), table, spot);
        }
      }
    }
    // The ordinary spots: each rolls on its land's table (meadows and beaches borrow the table of
    // the land they border). Collected first so the rare placements can take some of them.
    const plan: Array<{ row: Row; t: Table; spot: { x: number; y: number }; land: Biome; rare?: boolean }> = [];
    for (const [biome, table] of Object.entries(tables) as Array<[Biome, Table]>) {
      const spots = this.rng.shuffle([...byBiome[biome]]).filter((p) => !used.has(key(p)));
      // A land's habitat spawns count toward its total.
      const n = Math.min(Math.max(0, table.count - (placed[biome] ?? 0)), spots.length);
      for (let i = 0; i < n; i++) {
        const spot = spots[i] as { x: number; y: number };
        const land = landAt(spot, biome);
        const t = land ? tables[land] : undefined;
        if (!land || !t?.table?.length) continue;
        // Habitat entries spawn in their habitat slots only.
        const open = t.table.filter((r) => !r.habitat);
        if (!open.length) continue;
        // Spread each species out: a roll that repeats a species already planned close by (three
        // Drapion in a row by the crystal) rolls again among the others.
        const close = new Set(plan.filter((q) => Math.hypot(q.spot.x - spot.x, q.spot.y - spot.y) < SAME_SPECIES_GAP).map((q) => q.row.dex));
        const fresh = open.filter((r) => !close.has(r.dex));
        plan.push({ row: this.rng.weighted(fresh.length ? fresh : open, (r) => r.weight), t, spot, land });
      }
    }
    // Starters and pseudo-legendaries (spawns.json rare): each one is in a match with the same
    // probability wherever it lives, at a random ordinary spot of its land.
    for (const r of rarePlacements(this.rng, extra.rare)) {
      const free = plan.filter((p) => p.land === r.land && !p.rare);
      if (!free.length) continue;
      const p = this.rng.pick(free);
      const lv = p.t.levels ?? [3, 6];
      const [o0, o1] = extra.rare?.levelsOver ?? [3, 2];
      p.row = { dex: r.dex, weight: 1, levels: [(lv[0] ?? 3) + o0, (lv[1] ?? 6) + o1] };
      p.rare = true;
    }
    for (const p of plan) this.spawnWild(p.row, p.t, p.spot);
    // No empty start: a start with too few wilds within a screen or so (a quiet stretch of beach,
    // say) gets a few from its own land's ordinary table, in the ring outside the spawn clearance.
    const near = (CONFIG.wild as { startNear?: { radius: number; min: number } }).startNear;
    if (near) {
      for (const s of this.startSpots) {
        const have = this.wilds.filter((w) => Math.hypot(w.x - s.x, w.y - s.y) <= near.radius).length;
        if (have >= near.min) continue;
        const ring: Array<{ x: number; y: number; land: Biome }> = [];
        for (const [b, list] of Object.entries(byBiome) as Array<[Biome, Array<{ x: number; y: number }>]>) {
          if (b === 'water') continue;
          for (const p of list) {
            const d = Math.hypot(p.x - s.x, p.y - s.y);
            if (d < clear || d > near.radius || used.has(key(p))) continue;
            const land = landAt(p, b);
            if (land) ring.push({ ...p, land });
          }
        }
        let added = 0;
        for (const p of this.rng.shuffle(ring)) {
          if (have + added >= near.min) break;
          if (this.wilds.some((w) => Math.hypot(w.x - p.x, w.y - p.y) < 3)) continue;
          const t = tables[p.land];
          const rows = (t?.table ?? []).filter((r) => !r.habitat && r.weight > 1.5);
          if (!t || !rows.length) continue;
          used.add(key(p));
          this.spawnWild(this.rng.weighted(rows, (r) => r.weight), t, p);
          added++;
        }
      }
    }
    this.spawnStrong(byBiome);
  }

  /** One wild Pokémon of `row` (from land table `t`) at `spot`: its level, Elite or Alpha, form and shininess. */
  private spawnWild(row0: SpawnRow, t: { levels?: number[]; table?: SpawnRow[] }, spot: { x: number; y: number }): void {
    let row = row0;
    const lv = row.levels ?? t.levels ?? [3, 6];
    // Stronger the closer to the Shadow Crystal: up to centerLevelBonus extra levels at the centre,
    // easing to none at the coast, so the outer lands stay gentle for fresh teams.
    // Round every starting point the land stays at its base levels, so a fresh team can train there.
    const nearStart = Math.min(...this.startSpots.map((s) => Math.hypot(s.x - spot.x, s.y - spot.y)));
    // (No bonus within calmTiles[0] of a start, the full bonus from calmTiles[1]: a gentle ramp, so a
    // start that happens to sit nearer the crystal is not ringed by much stronger wilds.)
    const [c0 = 25, c1 = 70] = (CONFIG.wild as { calmTiles?: number[] }).calmTiles ?? [];
    const calm = Math.min(1, Math.max(0, (nearStart - c0) / (c1 - c0)));
    // Round the crystal the bonus is spread a little, so the middle holds levels from the 30s to about 60.
    const w = CONFIG.wild;
    const spread = this.rng.range(w.centerLevelSpread[0] ?? 0.75, w.centerLevelSpread[1] ?? 1.1);
    let level = this.rng.int(lv[0] ?? 3, lv[1] ?? 6) + Math.round(this.centerBonus(spot.x, spot.y) * calm * spread);
    // Close to the crystal, now and then an Alpha: huge, fully evolved, level 75.
    const toCenter = Math.hypot(spot.x - this.centerX, spot.y - this.centerY);
    // At most alphaPerMatch Alphas a match (one): rare enough to be an event.
    const cap = (w as typeof w & { alphaPerMatch?: number }).alphaPerMatch ?? 1;
    const alpha = this.alphasSpawned < cap && nearStart > 30 && toCenter <= w.alphaRadius && this.rng.chance(w.alphaChance);
    if (alpha) this.alphasSpawned++;
    // Now and then an elite: a few levels higher (often evolved), worth more XP. None right by the starts.
    const elite = !alpha && nearStart > 35 && this.rng.chance(w.eliteChance ?? 0);
    if (elite) level += this.rng.int(w.eliteLevels?.[0] ?? 5, w.eliteLevels?.[1] ?? 9);
    if (alpha) {
      // A cut above the wilds around it: alphaLevelBonus over the local level, at most alphaLevelMax.
      level = Math.min(w.alphaLevelMax, level + w.alphaLevelBonus + this.rng.int(-2, 2));
      // An Alpha is a line's last form: prefer a row that actually evolves (of the same habitat).
      const same = (t.table ?? []).filter((r) => r.habitat === row0.habitat);
      for (let k = 0; k < 8 && same.length && finalForm(row.dex, this.rng) === row.dex; k++) row = this.rng.weighted(same, (r) => r.weight);
    }
    level = Math.min(100, level);
    // Past an evolution level a wild Pokémon is met already evolved (Luxio, Gyarados...); an Alpha always is.
    const dex = alpha ? finalForm(row.dex, this.rng) : formAtLevel(row.dex, level, this.rng, true);
    // Now and then a shiny (Alphas alphaShinyMultiplier times as often); the match's boost applies once.
    const shiny = this.rng.chance(w.shinyChance * (alpha ? w.alphaShinyMultiplier : 1) * this.shinyBoost);
    const mon = this.makeMon(dex, level, null, spot.x, spot.y, shiny);
    if (elite) mon.elite = true;
    if (alpha) mon.alpha = true;
    mon.dir = this.rng.int(0, 7) as Dir8;
    this.wilds.push(mon);
  }

  /** Extra wild levels at a spot: centerLevelBonus at the Shadow Crystal, none past centerLevelRadius. */
  centerBonus(x: number, y: number): number {
    const w = CONFIG.wild as typeof CONFIG.wild & { centerLevelCurve?: number };
    const far = Math.min(1, Math.hypot(x - this.centerX, y - this.centerY) / w.centerLevelRadius);
    return Math.round(w.centerLevelBonus * (1 - far) ** (w.centerLevelCurve ?? 1.2));
  }

  /** For every tile, the nearest of the lands that have their own table (one breadth-first sweep). */
  private nearestLand(tables: Record<Biome, { table?: unknown[]; use?: string }>): Array<Biome | null> {
    const g = this.ground;
    const own = (b: Biome) => !tables[b]?.use && (tables[b]?.table?.length ?? 0) > 0;
    const out: Array<Biome | null> = new Array(g.cols * g.rows).fill(null);
    let queue: number[] = [];
    for (let ty = 0; ty < g.rows; ty++) {
      for (let tx = 0; tx < g.cols; tx++) {
        const b = g.biomeAt(tx, ty);
        if (own(b)) {
          out[ty * g.cols + tx] = b;
          queue.push(ty * g.cols + tx);
        }
      }
    }
    while (queue.length) {
      const next: number[] = [];
      for (const i of queue) {
        const x = i % g.cols;
        const y = (i - x) / g.cols;
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= g.cols || ny >= g.rows) continue;
          const j = ny * g.cols + nx;
          if (out[j] !== null) continue;
          out[j] = out[i] ?? null;
          next.push(j);
        }
      }
      queue = next;
    }
    return out;
  }

  /**
   * The stronger encounters (spawns.json strong): one to three per land each match, new species every
   * match, each somewhere new: a random open spot inside that land (a few tiles clear of its edges,
   * so it is not on a border or a shoreline), apart from the others and far from every start. They
   * carry no mark: only their level and their habits (a small patch, slow to anger) set them apart.
   */
  private spawnStrong(byBiome: Record<Biome, Array<{ x: number; y: number }>>): void {
    const cfg = (SPAWNS as unknown as { strong?: StrongConfig }).strong;
    if (!cfg) return;
    const placed: Array<{ x: number; y: number }> = [];
    const counts = Object.entries(cfg.count).map(([k, p]) => ({ n: Number(k), p }));
    for (const [biome, pool] of Object.entries(cfg.pools) as Array<[Biome, StrongPool]>) {
      const spots = byBiome[biome];
      if (!spots?.length) continue;
      const n = counts.length ? this.rng.weighted(counts, (c) => c.p).n : 1;
      const picks = pickStrong(this.rng, pool, n, cfg.pseudoChance);
      const inLand = new Set(spots.map((p) => `${Math.floor(p.x)},${Math.floor(p.y)}`));
      const inside = (p: { x: number; y: number }, r: number) => {
        const tx = Math.floor(p.x);
        const ty = Math.floor(p.y);
        for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) if (!inLand.has(`${tx + dx},${ty + dy}`)) return false;
        return true;
      };
      // Well apart from each other, and never near where a trainer starts.
      const starts = [...this.startSpots, { x: this.player.x, y: this.player.y }];
      for (const row of picks) {
        const apart = (p: { x: number; y: number }) =>
          placed.every((q) => Math.hypot(p.x - q.x, p.y - q.y) >= 12) && starts.every((s) => Math.hypot(p.x - s.x, p.y - s.y) >= 45);
        // The deepest ring that still leaves room to choose from, then any spot in the land.
        let cands: Array<{ x: number; y: number }> = [];
        for (const r of [3, 2, 1, 0]) {
          cands = spots.filter((p) => inside(p, r) && apart(p));
          if (cands.length >= 8) break;
        }
        // Nowhere that far from every start: the spot farthest from them (and the others).
        if (!cands.length) {
          const far = (p: { x: number; y: number }) => Math.min(...starts.map((s) => Math.hypot(p.x - s.x, p.y - s.y)), ...placed.map((q) => Math.hypot(p.x - q.x, p.y - q.y)));
          cands = [spots.reduce((a, b) => (far(b) > far(a) ? b : a))];
        }
        const best = this.rng.pick(cands);
        placed.push(best);
        const lv = row.levels ?? [20, 24];
        // Shiny at the ordinary wild rate, like any other wild Pokémon (being shiny is its only look apart).
        const shiny = this.rng.chance(CONFIG.wild.shinyChance * this.shinyBoost);
        const mon = this.makeMon(row.dex, this.rng.int(lv[0] ?? 20, lv[1] ?? lv[0] ?? 20), null, best.x, best.y, shiny);
        // Internally still a "land boss": the patch it keeps, its slow temper, Styler loops, XP.
        mon.landBoss = true;
        mon.dir = this.rng.int(0, 7) as Dir8;
        this.wilds.push(mon);
      }
    }
  }

  get allTrainers(): Trainer[] {
    return [...this.seats.map((s) => s.trainer), ...this.trainers];
  }

  /** The seat of a human trainer (null for computer trainers). */
  seatOf(t: Trainer | null | undefined): Seat | null {
    return t ? this.seats.find((s) => s.trainer === t) ?? null : null;
  }

  /**
   * Runs `fn` as `t`'s seat (match.player, controlled, aim... are theirs while it runs) and tags
   * any notice it raises for that player alone. A computer trainer just runs `fn`.
   */
  withSeat<T>(t: Trainer | Seat | null | undefined, fn: () => T): T {
    const seat = t && 'trainer' in t ? t : this.seatOf(t as Trainer | null);
    if (!seat || seat === this.seat) return this.tagNotices(seat, fn);
    const prev = this.seat;
    this.seat = seat;
    try {
      return this.tagNotices(seat, fn);
    } finally {
      this.seat = prev;
    }
  }

  /** A notice about trainer `t`: theirs alone when they are a human online, everyone's otherwise. */
  noticeFor(t: Trainer, text: string, seconds: number): void {
    const to = t.isPlayer && this.seats.length > 1 ? t.id : undefined;
    this.battle.events.push({ type: 'notice', text, seconds, ...(to !== undefined ? { to } : {}) } as BattleEvent);
  }

  /** Notices raised while `fn` runs go to `seat`'s player only (the server routes them; offline it makes no difference). */
  private tagNotices<T>(seat: Seat | null, fn: () => T): T {
    const from = this.battle.events.length;
    const r = fn();
    if (seat && this.seats.length > 1) {
      for (let i = from; i < this.battle.events.length; i++) {
        const ev = this.battle.events[i] as { type: string; to?: number };
        if (ev.type === 'notice' && ev.to === undefined) ev.to = seat.trainer.id;
      }
    }
    return r;
  }

  /** Every active Pokémon on the field. */
  *mons(): Generator<Mon> {
    for (const t of this.allTrainers) if (t.alive) for (const m of t.party) if (!m.fainted && !m.stowed) yield m;
    for (const w of this.wilds) if (!w.fainted) yield w;
    if (this.darkrai && !this.darkrai.fainted) yield this.darkrai;
  }

  /** Pokémon to draw: active ones plus those still playing Faint. */
  *renderMons(): Generator<Mon> {
    yield* this.mons();
    for (const f of this.battle.fainting) yield f.mon;
  }

  /** Nearest enemy Pokémon of a trainer within `range` tiles of a point. */
  nearestEnemyMon(t: Trainer, x: number, y: number, range: number): Mon | null {
    let best: Mon | null = null;
    let bd = range;
    for (const m of this.mons()) {
      if (m.owner === t) continue;
      const d = Math.hypot(m.x - x, m.y - y);
      if (d < bd) {
        bd = d;
        best = m;
      }
    }
    return best;
  }

  /** Where the player is aiming (the cursor on the field, in tiles), or null to fire the way the trainer faces. */
  get aim(): { x: number; y: number } | null {
    return this.seat.aim;
  }
  set aim(v: { x: number; y: number } | null) {
    this.seat.aim = v;
  }
  /** Auto-battle: the lead picks its own moves and targets while the player steers (R toggles). */
  get auto(): boolean {
    return this.seat.auto;
  }
  set auto(v: boolean) {
    this.seat.auto = v;
  }
  private get autoTimer(): number {
    return this.seat.autoTimer;
  }
  private set autoTimer(v: number) {
    this.seat.autoTimer = v;
  }

  /**
   * Aim assist: the enemy nearest the cursor, if one is within 1.6 tiles of it. Moves then go
   * where that Pokémon stands when they are cast; they still land on that spot, so it can step out.
   */
  aimSnap(): Mon | null {
    const m = lead(this.player);
    const a = this.aim;
    if (!m || !a) return null;
    let best: Mon | null = null;
    let bd = 1.6;
    for (const c of this.mons()) {
      if (c === m || !BattleSystem.active(c) || !this.battle.isEnemy(m, c)) continue;
      const d = Math.hypot(c.x - a.x, c.y - a.y);
      if (d < bd) {
        bd = d;
        best = c;
      }
    }
    return best;
  }

  /**
   * Ball lock-on: the wild Pokémon a thrown ball goes at. It is the nearest catchable wild (one
   * already fighting your team counts as closer) until the player picks another with Tab or by
   * pointing at it; a pick (a click works on any wild on screen) holds until that Pokémon faints, is caught, or
   * gets about a screen away; the marker is green when a throw can reach it and red when not.
   */
  get lockTarget(): Mon | null {
    return this.seat.lockTarget;
  }
  set lockTarget(v: Mon | null) {
    this.seat.lockTarget = v;
  }
  private get lockPicked(): boolean {
    return this.seat.lockPicked;
  }
  private set lockPicked(v: boolean) {
    this.seat.lockPicked = v;
  }
  static readonly LOCK_RANGE = 9;
  /** A wild picked by hand (a click) stays the target out to about a screen away. */
  static readonly PICK_RANGE = 24;

  private lockScore(c: Mon): number {
    const p = this.player;
    const d = Math.hypot(c.x - p.x, c.y - p.y);
    const engaged = !!c.target && c.target.owner === p;
    return d - (engaged ? 4 : 0);
  }

  private lockable(c: Mon, range = Match.LOCK_RANGE): boolean {
    const p = this.player;
    return !c.fainted && !c.captured && !c.npc && !c.leap && (this.wilds.includes(c) || this.darkraiCatchable(c)) && Math.hypot(c.x - p.x, c.y - p.y) <= range;
  }

  /** Darkrai can be caught (with a very low chance, CONFIG.catch.hardCatch) only below CONFIG.crystal.catchBelow of its HP. */
  darkraiCatchable(c: Mon): boolean {
    const below = (CONFIG as typeof CONFIG & { crystal?: { catchBelow: number } }).crystal?.catchBelow ?? 0.05;
    return c === this.darkrai && !c.fainted && c.hp / c.maxHp < below;
  }

  /** Catchable wilds in lock range, best first. */
  lockCandidates(): Mon[] {
    const pool = this.darkrai ? [...this.wilds, this.darkrai] : this.wilds;
    return pool.filter((c) => this.lockable(c)).sort((a, b) => this.lockScore(a) - this.lockScore(b));
  }

  private stepLock(): void {
    const t = this.lockTarget;
    const valid = !!t && this.lockable(t, this.lockPicked ? Match.PICK_RANGE : Match.LOCK_RANGE);
    if (valid && this.lockPicked) return;
    const best = this.lockCandidates()[0] ?? null;
    if (!valid) {
      this.lockTarget = best;
      this.lockPicked = false;
    } else if (best && best !== t && this.lockScore(best) < this.lockScore(t!) - 1.5) {
      // Not picked by hand: follow the nearest, with a little stickiness so it does not flicker.
      this.lockTarget = best;
    }
  }

  /** Tab: the next wild in range (nearest first), held until it is gone. */
  cycleLock(): Mon | null {
    const list = this.lockCandidates();
    if (!list.length) return null;
    const i = this.lockTarget ? list.indexOf(this.lockTarget) : -1;
    this.lockTarget = list[(i + 1) % list.length] ?? null;
    this.lockPicked = true;
    return this.lockTarget;
  }

  /** Lock onto a wild the player pointed at. */
  pickLock(c: Mon): void {
    if (!this.lockable(c, Match.PICK_RANGE)) return;
    this.lockTarget = c;
    this.lockPicked = true;
  }

  /**
   * Player input: the lead casts move `slot` toward the aim point (snapped onto an enemy near
   * the cursor). Nothing tracks the target after the cast, so a moving Pokémon can step out.
   */
  playerCast(slot: number): 'cast' | 'cooldown' | 'no-lead' | 'asleep' | 'busy' {
    const p = this.player;
    const m = this.actingMon;
    if (!m) return 'no-lead';
    if (incapable(m)) return 'asleep';
    if (m.casting || (m.flinch ?? 0) > 0) return 'busy';
    // A key for a slot it has no move in (a Pokémon knowing two moves, key 3): nothing to cast. It
    // used to look up a move with no id and throw (1,309 server errors in a week).
    if (!m.moves[slot]) return 'cooldown';
    if ((m.cooldowns[slot] ?? 0) > 0) return 'cooldown';
    let a: { x: number; y: number };
    const duel = this.playerDuel;
    if (this.controlled === m && !duel) {
      // Pokémon mode: moves go where the player aims (the reticle on the cursor).
      const f = DIR_VECTORS[m.dir] as { x: number; y: number };
      a = this.aim ?? { x: m.x + f.x * 3, y: m.y + f.y * 3 };
    } else if (duel) {
      // A battle: moves go where the player aims (the reticle on the cursor), as in Pokémon mode.
      // Aimed near the foe, it snaps onto it: a tap on a phone aims at the foe exactly, so a mouse
      // that is close gets the same (the same snap as outside battles, aimSnap).
      const f = DIR_VECTORS[m.dir] as { x: number; y: number };
      a = this.aim ?? { x: m.x + f.x * 3, y: m.y + f.y * 3 };
      const side = duel.a.trainer === p ? duel.b : duel.a;
      const foe = side.mon;
      // A single-target move aimed near the foe (or not aimed at all) is cast at the foe's spot
      // (it still misses if the foe steps out of it). Lines, cones and beams go where you aim.
      const single = move(m.moves[slot] ?? '').shape === 'single';
      if (single && foe && !foe.fainted && (!this.aim || Math.hypot(foe.x - this.aim.x, foe.y - this.aim.y) < CONFIG.duel.aimAssist)) {
        m.dir = dirFromVector(foe.x - m.x, foe.y - m.y, m.dir);
        m.anim.dir = m.dir;
        if (!this.battle.castToward(m, slot, foe.x, foe.y, undefined, foe)) return 'cooldown';
        m.manualCast = true;
        return 'cast';
      }
    } else {
      const f = DIR_VECTORS[p.dir] as { x: number; y: number };
      const snap = this.aimSnap();
      a = snap ? { x: snap.x, y: snap.y } : this.aim ?? { x: m.x + f.x * 3, y: m.y + f.y * 3 };
    }
    m.dir = dirFromVector(a.x - m.x, a.y - m.y, m.dir);
    m.anim.dir = m.dir;
    if (!this.battle.castToward(m, slot, a.x, a.y)) return 'cooldown';
    m.manualCast = true;
    return 'cast';
  }

  /** Can the player dodge right now? Only while steering a Pokémon (Pokémon mode or a one-on-one battle), not the trainer. */
  get canDodge(): boolean {
    return !!this.controlled || !!this.playerDuel;
  }

  /** Dodge: the Pokémon you are steering dashes the way you are moving (or it faces), briefly untouchable. */
  playerDodge(): 'ok' | 'cooldown' | 'none' {
    const m = this.actingMon;
    if (!this.canDodge || !m || incapable(m)) return 'none';
    if ((m.dodgeCd ?? 0) > 0 || m.dodge) return 'cooldown';
    let dx = this.moveX;
    let dy = this.moveY;
    if (!dx && !dy) {
      const f = DIR_VECTORS[m.dir] as { x: number; y: number };
      dx = f.x;
      dy = f.y;
    }
    this.startDodge(m, dx, dy);
    return 'ok';
  }

  startDodge(m: Mon, dx: number, dy: number): void {
    const c = CONFIG.dodge;
    const n = Math.hypot(dx, dy) || 1;
    const speed = c.dashTiles / c.dashSeconds;
    m.dodge = { vx: (dx / n) * speed, vy: (dy / n) * speed, dash: c.dashSeconds, safe: c.safeSeconds };
    m.dodgeCd = c.cooldown;
    this.battle.interrupt(m);
    m.dir = dirFromVector(dx, dy, m.dir);
    this.battle.events.push({ type: 'dodge-start', mon: m });
  }

  /** Dashes in progress move their Pokémon; cooldowns tick. */
  private stepDodges(dt: number): void {
    for (const m of this.mons()) {
      if ((m.dodgeCd ?? 0) > 0) m.dodgeCd = Math.max(0, (m.dodgeCd ?? 0) - dt);
      const d = m.dodge;
      if (!d) continue;
      if (d.dash > 0) {
        const step = Math.min(dt, d.dash);
        tryMove(this.ground, m, d.vx * step, d.vy * step, 0.22);
        d.dash -= step;
      }
      d.safe -= dt;
      if (d.safe <= 0 && d.dash <= 0) m.dodge = null;
    }
  }

  /** Auto-battle for the player's lead: the best ready move at the nearest enemy in reach. */
  private stepAutoLead(dt: number): void {
    // Battles are the player's to fight: auto-battle only runs out on the field. A player gone to
    // reconnect is the exception: their lead fights for them wherever they are.
    const ghost = this.player.away === true;
    if (!ghost && (!this.auto || this.playerDuel)) return;
    const m = this.actingMon;
    // A Pokémon set to Passive never picks fights, auto-battle or not (you can still fire its moves yourself).
    if (!m || m.casting || incapable(m) || m.behavior === 'passive') return;
    this.autoTimer -= dt;
    if (this.autoTimer > 0) return;
    this.autoTimer = 0.45;
    const t = this.battle.pickTarget(m, [...this.mons()].filter((c) => !this.sparing(m, c) && c.npc !== 'hoopa'), 5.5);
    if (!t) return;
    const slot = this.battle.chooseMove(m, t);
    if (slot < 0) return;
    m.dir = dirFromVector(t.x - m.x, t.y - m.y, m.dir);
    m.anim.dir = m.dir;
    // A beam from auto-battle keeps on its target (steerChannels), not the cursor.
    if (this.battle.castToward(m, slot, t.x, t.y, undefined, t)) {
      m.manualCast = false;
      m.target = t;
    }
  }

  /**
   * Points every channelled beam where its user wants it: the player's Pokémon follows the cursor,
   * anything else tracks the Pokémon it is fighting.
   */
  private steerChannels(): void {
    for (const m of this.mons()) {
      const ch = m.channel;
      if (!ch) continue;
      // A beam its player fired follows that player's own aim (every seat online, not only the first).
      const aim = ch.manual && m.owner ? this.seatOf(m.owner)?.aim : null;
      if (aim) {
        ch.aimX = aim.x;
        ch.aimY = aim.y;
      } else if (m.target && BattleSystem.active(m.target)) {
        ch.aimX = m.target.x;
        ch.aimY = m.target.y;
      }
    }
  }

  /**
   * What an ordinary wild Pokémon could ever be hostile to: trainers' Pokémon and bosses (wild
   * Pokémon leave each other alone). Built once a step, so hundreds of wilds looking for a target
   * don't each walk every Pokémon on the island.
   */
  private wildTargets(): Mon[] {
    if (this.wildTargetsAt !== this.time) {
      this.wildTargetsAt = this.time;
      this.wildTargetsList = [];
      for (const t of this.allTrainers) if (t.alive) for (const m of t.party) if (!m.fainted && !m.stowed) this.wildTargetsList.push(m);
      for (const w of this.wilds) if (w.boss && !w.fainted) this.wildTargetsList.push(w);
      if (this.darkrai && !this.darkrai.fainted) this.wildTargetsList.push(this.darkrai);
    }
    return this.wildTargetsList;
  }

  private wildTargetsAt = -1;
  private wildTargetsList: Mon[] = [];

  /** Hostile Pokémon pick their own targets: nearest enemy within `aggro`, then cast on cooldown. */
  private stepHostile(m: Mon, dt: number, aggro: number): boolean {
    if (!BattleSystem.active(m) || m.casting || incapable(m)) return false;
    if (m.target && (!BattleSystem.active(m.target) || Math.hypot(m.target.x - m.x, m.target.y - m.y) > aggro + 1.5)) m.target = null;
    // A wild Pokémon with nobody to fight looks round a few times a second, not every step (with a
    // hundred-odd wilds on the map this was a large share of each step; the delay is under a fifth
    // of a second, well inside any reaction a player sees).
    if (!m.target && m.wild && !m.owner) {
      m.scanT = (m.scanT ?? 0) - dt;
      if (m.scanT > 0) return false;
      m.scanT = 0.12 + ((m.x * 7.31 + m.y * 3.17) % 1 + 1) % 1 * 0.06; // spread out, without touching the match rng
    }
    // Only Pokémon in the squares round it can be in range (the grid, rebuilt each step).
    if (!m.target) m.target = this.battle.pickTarget(m, this.grid.size ? this.nearMons(m.x, m.y, aggro) : m.boss || m.owner ? this.mons() : this.wildTargets(), aggro);
    const t = m.target;
    if (!t) return false;
    m.dir = dirFromVector(t.x - m.x, t.y - m.y, m.dir);
    m.busy -= dt;
    if (m.busy <= 0) {
      m.busy = this.rng.range(0.7, 1.6);
      const slot = this.battle.chooseMove(m, t);
      if (slot >= 0 && Math.hypot(t.x - m.x, t.y - m.y) < 4) this.battle.castAt(m, slot, this.grid.size ? this.nearMons(m.x, m.y, 6) : this.mons(), 4);
    }
    return true;
  }

  /**
   * A slam in progress (Body Slam, Heavy Slam): the attacker travels along the ground toward its
   * landing spot while the renderer lifts it on the arc; walls stop the travel, not the jump.
   */
  private stepSlam(m: Mon, dt: number): void {
    const l = m.leap;
    if (!l?.slam) return;
    l.t += dt;
    const k = Math.min(1, l.t / l.dur);
    const e = k * k * (3 - 2 * k);
    const x = l.fx + (l.tx - l.fx) * e;
    const y = l.fy + (l.ty - l.fy) * e;
    if (canStand(this.ground, x, y, 0.22)) {
      m.x = x;
      m.y = y;
    }
    if (k >= 1 || m.fainted || incapable(m)) m.leap = null;
  }

  /**
   * A contact move's lunge (battle.startLunge): the attacker rushes along the ground toward its
   * target, following it if it moves, so that it arrives just as the cast runs out. Walls stop it.
   */
  private stepLunge(m: Mon, dt: number): void {
    const l = m.lunge;
    if (!l) return;
    if (!m.casting || m.fainted || incapable(m)) {
      m.lunge = null;
      return;
    }
    if (l.target && BattleSystem.active(l.target) && this.battle.isEnemy(m, l.target)) {
      l.tx = l.target.x;
      l.ty = l.target.y;
      // The strike lands where the target is now, not where it stood when the lunge began.
      m.casting.targetX = l.tx;
      m.casting.targetY = l.ty;
    }
    // Winding up where it stands (facing the target) before it sets off.
    if (l.wait && l.wait > 0) {
      l.wait -= dt;
      m.dir = dirFromVector(l.tx - m.x, l.ty - m.y, m.dir);
      return;
    }
    const left = Math.max(dt, l.dur - l.t);
    l.t += dt;
    const dx = l.tx - m.x;
    const dy = l.ty - m.y;
    const d = Math.hypot(dx, dy) || 1;
    const remain = d - l.stop;
    if (remain > 0.02) {
      // On pace to arrive as the cast runs out, but never faster than the lunge can carry it.
      const step = Math.min(remain, (remain * dt) / left, (l.speed ?? Infinity) * dt, l.budget ?? Infinity);
      const moved = tryMove(this.ground, m, (dx / d) * step, (dy / d) * step, 0.22);
      if (l.budget !== undefined) l.budget -= moved;
      m.dir = dirFromVector(dx, dy, m.dir);
    }
    if (l.t >= l.dur) m.lunge = null;
  }

  /** Carrying on through the target after a dashing strike (battle.ts, MoveDef.through). Walls stop it. */
  private stepDashOn(m: Mon, dt: number): void {
    const c = m.dashOn;
    if (!c) return;
    const step = Math.min(dt, c.t);
    tryMove(this.ground, m, c.vx * step, c.vy * step, 0.22);
    m.dir = dirFromVector(c.vx, c.vy, m.dir);
    c.t -= dt;
    if (c.t <= 0 || m.fainted) m.dashOn = null;
  }

  /** A shove from a contact hit (battle.shove): a short slide away from the attacker. */
  private stepKnock(m: Mon, dt: number): void {
    const k = m.knock;
    if (!k) return;
    const step = Math.min(dt, k.t);
    tryMove(this.ground, m, k.vx * step, k.vy * step, 0.22);
    k.t -= dt;
    if (k.t <= 0) m.knock = null;
  }

  /**
   * Pokémon mode: the player has taken direct control of one of their Pokémon out on the field.
   * The movement keys steer it, its moves fire the way it faces, and the trainer follows a few
   * steps behind. Null in trainer mode.
   */
  get controlled(): Mon | null {
    return this.seat.controlled;
  }
  set controlled(v: Mon | null) {
    this.seat.controlled = v;
  }
  /** The player's line in the water, if fishing (src/sim/fishing.ts). */
  get fishing(): FishingState | null {
    return this.seat.fishing;
  }
  set fishing(v: FishingState | null) {
    this.seat.fishing = v;
  }
  /** Set when the steered Pokémon faints: control passes to the next one out (until this time). */
  private get handoffUntil(): number {
    return this.seat.handoffUntil;
  }
  private set handoffUntil(v: number) {
    this.seat.handoffUntil = v;
  }

  /** Takes control of a party Pokémon out on the field (Pokémon mode). */
  takeControl(m: Mon): boolean {
    const p = this.player;
    if (p.duelId || p.mount || m.owner !== p || m.stowed || m.fainted || m.captured || isRoaming(m)) return false;
    if (this.controlled) this.controlled.steered = false;
    this.controlled = m;
    m.steered = true;
    m.target = null;
    return true;
  }

  /** The mount rules for a species (data/config.json riding.mounts), if it can be ridden or flown. */
  static mountOf(dex: string): { kind: 'ride' | 'fly'; seat: number; back: number } | null {
    const mounts = CONFIG.riding.mounts as Record<string, { kind: string; seat: number; back: number }>;
    const m = mounts[baseDex(dex)];
    return m ? { kind: m.kind === 'fly' ? 'fly' : 'ride', seat: m.seat, back: m.back } : null;
  }

  /** The nearest point a trainer can stand on, searching outward from (x, y). */
  /** Open, reachable ground beside an outpost for a trainer to stand on (null if none within a few tiles). */
  private outpostSpot(o: { x: number; y: number }): { x: number; y: number } | null {
    const ok = (x: number, y: number) => canStand(this.ground, x, y, CONFIG.player.radius) && this.ground.reachable(Math.floor(x), Math.floor(y));
    if (ok(o.x + 1.2, o.y + 1.2)) return { x: o.x + 1.2, y: o.y + 1.2 };
    for (let r = 1; r <= 5; r += 0.5) {
      for (let a = 0; a < Math.PI * 2; a += Math.PI / 8) {
        const x = o.x + Math.cos(a) * r;
        const y = o.y + Math.sin(a) * r;
        if (ok(x, y)) return { x, y };
      }
    }
    return null;
  }

  private nearestStand(x: number, y: number): { x: number; y: number } {
    for (let r = 0.5; r < 20; r += 0.5) {
      for (let a = 0; a < Math.PI * 2; a += Math.PI / 8) {
        const nx = x + Math.cos(a) * r;
        const ny = y + Math.sin(a) * r;
        if (canStand(this.ground, nx, ny, CONFIG.player.radius)) return { x: nx, y: ny };
      }
    }
    return { x: this.centerX, y: this.centerY + 3 };
  }

  /** The ground as a flyer sees it: water counts as open (cliffs, trees and buildings still block). */
  private flyGround(): GroundRenderer {
    const g = this.ground;
    const proxy = Object.create(g) as GroundRenderer;
    // Water only on the island's own map: past its edge (toward the stadium pocket) is not sea to fly over.
    proxy.walkable = (tx: number, ty: number) => g.walkable(tx, ty) || (tx >= 0 && ty >= 0 && tx < g.cols && ty < g.rows && g.biomeAt(tx, ty) === 'water');
    return proxy;
  }

  /**
   * V: ride (or fly on) the first party Pokémon that can carry the trainer, or get off. Riding is
   * faster; flying is faster still, crosses water and stays out of trainer battles. The mount sits
   * out of the fight while carrying the trainer.
   */
  toggleRide(): string {
    const p = this.player;
    if (p.mount) return this.dismount(p);
    if (p.duelId) return "You can't ride during a battle";
    if (p.downUntil != null) return '';
    const mon = p.party.find((m) => !m.fainted && !m.captured && !m.evolving && Match.mountOf(m.dex));
    if (!mon) return '';
    if (this.controlled) this.releaseControl();
    this.fishing = null;
    const fly = Match.mountOf(mon.dex)?.kind === 'fly';
    const fc = Match.flyConfig();
    if (fly && (p.flyLeft ?? fc.seconds) < fc.seconds * fc.takeOffAt) return `${mon.name} is tired: let it rest before flying again`;
    p.mount = { mon, fly };
    mon.stowed = true;
    this.battle.interrupt(mon);
    mon.target = null;
    mon.x = mon.px = p.x;
    mon.y = mon.py = p.y;
    mon.visual = { scale: 1, alpha: 1, flash: 0 };
    return fly ? `You take off on ${mon.name}! It can fly over water (V to land)` : `You ride ${mon.name}! (V to get off)`;
  }

  /**
   * Flying keeps a trainer out of battles, so it can't last: a flyer has flySeconds in the air (a
   * bar shows it), refilling over rechargeSeconds on the ground; at empty the mount lands, and it
   * takes off again only once the bar is back to takeOffAt.
   */
  static flyConfig(): { seconds: number; rechargeSeconds: number; takeOffAt: number } {
    const r = CONFIG.riding as typeof CONFIG.riding & { flySeconds?: number; flyRechargeSeconds?: number; flyTakeOffAt?: number };
    return { seconds: r.flySeconds ?? 25, rechargeSeconds: r.flyRechargeSeconds ?? 50, takeOffAt: r.flyTakeOffAt ?? 0.3 };
  }

  /** Off the mount, where the trainer can stand (not over water). */
  dismount(t: Trainer, force = false): string {
    const mt = t.mount;
    if (!mt) return '';
    if (!force && !canStand(this.ground, t.x, t.y, CONFIG.player.radius)) return "You can't land here";
    t.mount = null;
    mt.mon.stowed = true;
    this.fieldParty(t);
    return `${mt.mon.name} sets you down`;
  }

  /** Recalls a Pokémon and sends it straight back out beside its trainer (ball flash and grow). */
  private regroup(t: Trainer, m: Mon): void {
    const a = this.rng.next() * Math.PI * 2;
    const x = t.x + Math.cos(a) * 0.9;
    const y = t.y + Math.sin(a) * 0.9;
    const ok = canStand(this.ground, x, y, 0.22);
    m.x = m.px = ok ? x : t.x;
    m.y = m.py = ok ? y : t.y;
    m.target = null;
    m.moving = false;
    m.anim.play('Idle', { restart: true });
    m.visual.scale = 0.15;
    m.visual.flash = 1;
  }

  /** Back to the trainer (trainer mode). */
  releaseControl(): void {
    const m = this.controlled;
    this.controlled = null;
    if (m) m.steered = false;
    if (m && m.moving) {
      m.moving = false;
      m.anim.play('Idle');
    }
  }

  /** The Pokémon the player's move keys act for: the controlled one, else the lead. */
  get actingMon(): Mon | null {
    return this.controlled ?? lead(this.player);
  }

  /**
   * Lets a party Pokémon go. It steps out where the player stands and wanders off as a calm wild
   * Pokémon (it could be caught again). Not mid-battle, and never the last one.
   */
  release(index: number): string {
    const p = this.player;
    const m = p.party[index];
    if (!m) return '';
    if (p.duelId) return "You can't release a Pokémon during a battle";
    if (p.party.length <= 1) return "You can't release your last Pokémon";
    p.party.splice(index, 1);
    // Its held item stays with the trainer (when there is room for it).
    if (m.heldItem && this.giveItem(p, m.heldItem)) m.heldItem = null;
    m.owner = null;
    // Released, a Pokémon from a PC keeps its mark: caught again (by anyone) it is still a copy of the
    // one in that PC, so it can not be kept (release, walk off and recatch was a duplication bug).
    m.stowed = false;
    m.recall = false;
    m.target = null;
    this.battle.interrupt(m);
    if (this.lockTarget === m) this.lockTarget = null;
    if (!m.fainted) {
      m.x = m.px = p.x + 0.6;
      m.y = m.py = p.y + 0.4;
      m.homeX = m.targetX = m.x;
      m.homeY = m.targetY = m.y;
      m.calm = 20;
      this.wilds.push(m);
    }
    this.battle.events.push({ type: 'released', mon: m });
    return m.fainted ? `${m.name} was released` : `Bye, ${m.name}! It heads off into the wild`;
  }

  /**
   * Extraction Voucher: party member `index` is sent to the player's PC (the UI stores it) and
   * leaves the match for good. Not during a battle, and never the last Pokémon that can fight.
   */
  extractWithVoucher(itemSlot: number, index: number): string {
    const p = this.player;
    const entry = p.items[itemSlot];
    if (!entry || ITEMS[entry.id]?.kind !== 'voucher') return '';
    const m = p.party[index];
    if (!m) return '';
    if (!this.keepsResults) return 'Nothing leaves a private match: vouchers do nothing here';
    if (p.duelId) return "You can't extract a Pokémon during a battle";
    if (m.fromPc) return `${m.name} came from a trainer's PC, so it can't be kept`;
    const legend = legendKey(m.dex);
    if (legend && p.ownedLegends?.includes(legend)) return `You already have ${SPECIES.get(legend)?.name ?? m.name}: you can own one of each legendary`;
    if (!p.party.some((o) => o !== m && !o.fainted && !o.captured)) return "You can't extract your last Pokémon that can fight";
    this.takeItem(p, itemSlot);
    if (legend) p.ownedLegends = [...(p.ownedLegends ?? []), legend];
    p.party.splice(index, 1);
    if (this.controlled === m) this.releaseControl();
    if (this.lockTarget === m) this.lockTarget = null;
    this.battle.interrupt(m);
    m.target = null;
    this.battle.events.push({ type: 'extracted', mon: m, via: 'voucher' });
    return `${m.name} was extracted to your PC!`;
  }

  /** Makes party member `index` the lead (fainted members cannot lead). */
  swapLead(index: number): boolean {
    const p = this.player;
    if (p.duelId) return false;
    const m = p.party[index];
    if (!m || m.fainted || isRoaming(m) || m.captured) return false;
    p.party.splice(index, 1);
    p.party.unshift(m);
    return true;
  }

  /**
   * One simulation step. `input` (offline) feeds the movement keys of seat 0; the game server sets
   * each seat's moveX/moveY itself and passes nothing.
   */
  step(dt: number, input?: Input): void {
    if (this.over) return;
    if (this.battle.hitStop > 0) {
      // Hit-stop freezes the world for a beat on a heavy hit: offline only (online it would freeze
      // everyone, and swallow movement the players' browsers already showed).
      if (this.online) this.battle.hitStop = 0;
      else {
        this.battle.hitStop -= dt;
        // the white hit flash is two frames however long the freeze (it used to last the whole
        // freeze too, a body flat white for seven frames that hid the impact drawn on it)
        for (const m of this.mons()) if (m.flash > 0) m.flash = Math.max(0, m.flash - dt);
        return;
      }
    }
    this.time += dt;
    this.lastDt = dt;
    this.ground.update(dt);
    this.nav.tick(dt);
    for (const m of this.renderMons()) {
      m.px = m.x;
      m.py = m.y;
    }
    // Everyone who moves this step, townsfolk and visitors included, keeps last step's spot for drawing in between.
    for (const t of [...this.allTrainers, ...this.npcs]) {
      t.px = t.x;
      t.py = t.y;
    }
    if (input) {
      const axis = input.moveAxis();
      const s0 = this.seats[0] as Seat;
      s0.moveX = axis.x;
      s0.moveY = axis.y;
    }
    for (const seat of this.seats) {
      if (!seat.trainer.alive || seat.outcome) continue;
      this.withSeat(seat, () => {
        this.stepPlayer(dt);
        stepFishing(this, dt);
      });
    }
    this.visitors.step(dt);
    this.steven.step(dt);
    this.stepDodges(dt);
    for (const seat of this.seats) {
      if (!seat.trainer.alive || seat.outcome) continue;
      this.withSeat(seat, () => {
        this.stepLock();
        this.stepAutoLead(dt);
      });
    }
    for (const t of this.trainers) if (t.alive && !t.duelId && !t.visitor && t.downUntil == null && t.grabbed == null) (t.challenger ? this.stepChallenger(t) : this.stepAi(t, dt));
    this.stepNpcs(dt);
    this.buildGrid();
    const pw = this.partyWorld();
    for (const t of this.allTrainers) {
      if (!t.alive) continue;
      for (const m of t.party) {
        if (m.busy > 0) m.busy -= dt;
        m.sinceHit += dt;
      }
      if (!t.duelId) {
        this.fieldParty(t);
        // Freshly sent out: grow from the ball's flash to full size.
        // (The white send-out flash fades with it; left alone it kept the Pokémon tinted red.)
        for (const m of t.party) {
          if (m.stowed || m.captured || m.fainted) continue;
          // One of the player's Pokémon left far behind (off screen) pops back out beside them.
          if (t.isPlayer && !m.steered && !isRoaming(m) && !m.casting && !m.leap && Math.hypot(m.x - t.x, m.y - t.y) > 16) this.regroup(t, m);
          if (m.visual.scale < 1) m.visual.scale = Math.min(1, m.visual.scale + dt * 3.5);
          if (m.visual.flash > 0) m.visual.flash = Math.max(0, m.visual.flash - dt * 2.5);
        }
        stepParty(t, lead(t), dt, pw);
      }
      // Rivals Mega Evolve as soon as a Pokémon holding its stone is in a fight.
      if (!t.isPlayer && !t.megaUsed) {
        const fighter = t.party.find((m) => m.target && canMega(t, m));
        if (fighter) this.megaEvolve(t, fighter);
      }
    }
    this.stepDuels(dt);
    for (const w of this.wilds) {
      w.sinceHit += dt;
      const ox = w.x;
      const oy = w.y;
      this.stepWild(w, dt);
      // Wild Pokémon keep out of the towns: a step that would take one in (chasing, fleeing, wandering)
      // is taken back. One already inside (pushed in by a knockback) may walk out.
      if (this.inTown(w.x, w.y) && !this.inTown(ox, oy)) {
        w.x = ox;
        w.y = oy;
        if (w.moving && this.inTown(w.targetX, w.targetY)) {
          w.moving = false;
          w.anim.play('Idle');
        }
      }
    }
    this.stepItems(dt);
    this.stepOutposts(dt);
    this.stepThrows(dt);
    this.stepDarkness(dt);
    this.stepTrainerStorm(dt);
    this.stepDarkraiPortal(dt);
    if (this.darkrai) this.stepDarkrai(this.darkrai, dt);
    this.battle.stepFlights(dt);
    this.steerChannels();
    for (const m of this.mons()) {
      this.stepSlam(m, dt);
      this.stepLunge(m, dt);
      this.stepKnock(m, dt);
      this.stepDashOn(m, dt);
      this.battle.stepMon(m, dt, () => this.mons());
      // Pokémon on a ladder face the cliff while they climb.
      m.anim.dir = this.ground.onLadder?.(Math.floor(m.x), Math.floor(m.y)) ? 4 : m.dir;
      // Frozen solid: the pose holds until it thaws.
      // Fast Pokémon take quicker steps, slow ones plod (the walk cycle keeps pace with the ground).
      if (m.status !== 'freeze') m.anim.update(m.anim.action === 'Walk' ? dt * Math.max(0.75, Math.min(1.35, moveSpeed(m))) : dt);
    }
    for (const gone of this.battle.stepFainting(dt)) {
      const i = this.wilds.indexOf(gone);
      if (i >= 0) this.wilds.splice(i, 1);
    }
    // Each event is acted on once: a caller that steps again without emptying the event list
    // (the screens and the server empty it every step) must not pay a knockout twice.
    const fresh = this.battle.events.filter((e) => !this.handledEvents.has(e));
    for (const e of fresh) this.handledEvents.add(e);
    this.handleKnockouts(fresh);
    this.stepEvolutions(dt);
    // A steered Pokémon hit Hoopa this step: it unbinds and fights (visitors.ts).
    this.visitors.hoopaStruck(fresh);
    this.checkElimination();
    // The last two are no longer pulled to the crystal's arena: they find each other on the map.
    if (CONFIG.duel.finalShowdown) this.stepFinalShowdown(dt);
    // Once they do start battling, that battle moves to the crystal (stepFinalBattle).
    else this.stepFinalBattle();
    this.keepOutOfBattles();
  }

  /** Party Pokémon past an evolution level start evolving; evolutions in progress tick on. */
  private stepEvolutions(dt: number): void {
    for (const t of this.allTrainers) {
      if (!t.alive) continue;
      for (const m of t.party) {
        const e = m.evolving;
        if (!e) {
          if (m.fainted || m.captured || m.stowed || m.mega || m.visual.scale < 1) continue;
          const to = pickEvolution(m.species, m.level, this.rng);
          if (!to) continue;
          m.evolving = { to, t: 0, swapped: false };
          this.battle.events.push({ type: 'evolve-start', mon: m });
          continue;
        }
        e.t += dt;
        const swapAt = e.form ? FORM_SWAP : EVOLVE_SWAP;
        if (!e.swapped && e.t >= swapAt) {
          // The new form's sprites must be in before the swap (or it would vanish while they load).
          const spr = this.sprites.get(e.to, !!m.shiny);
          if (!spr.loaded && e.t < swapAt + 4) {
            e.t = swapAt - 0.2;
            continue;
          }
          e.swapped = true;
          const from = m.name;
          if (e.mega) {
            m.mega = true;
            m.megaFrom = { dex: m.dex, name: m.name };
          }
          if (e.to !== m.dex) applyEvolution(m, species(e.to), spr);
          if (e.form) this.finishFormChange(m);
          this.battle.events.push({ type: 'evolved', mon: m, from });
        }
        // A limited form grows into its new size over a moment after the change.
        if (e.form && e.swapped) m.grown = 1 + (stevenConfig().transformScale - 1) * Math.min(1, (e.t - FORM_SWAP) / 0.9);
        if (e.t >= (e.form ? FORM_SECONDS : EVOLVE_SECONDS)) m.evolving = null;
      }
    }
  }

  private stepPlayer(dt: number): void {
    const p = this.player;
    if (p.downUntil != null || p.grabbed != null) {
      p.moving = false;
      return;
    }
    // A mount that can no longer carry the trainer (fainted, released, caught by a rival) drops them.
    const mt = p.mount;
    // The fly bar: drains in the air, refills on the ground; empty, the flyer lands.
    const fc = Match.flyConfig();
    if (mt?.fly) p.flyLeft = (p.flyLeft ?? fc.seconds) - dt;
    else if ((p.flyLeft ?? fc.seconds) < fc.seconds) p.flyLeft = Math.min(fc.seconds, (p.flyLeft ?? fc.seconds) + (dt * fc.seconds) / fc.rechargeSeconds);
    if (mt?.fly && (p.flyLeft ?? 1) <= 0) {
      p.flyLeft = 0;
      p.mount = null;
      mt.mon.stowed = true;
      if (!canStand(this.ground, p.x, p.y, CONFIG.player.radius)) {
        const spot = this.nearestStand(p.x, p.y);
        p.x = p.px = spot.x;
        p.y = p.py = spot.y;
      }
      this.fieldParty(p);
      this.noticeFor(p, `${mt.mon.name} is worn out and lands`, 2);
    } else if (mt && (mt.mon.fainted || mt.mon.captured || mt.mon.owner !== p || !p.party.includes(mt.mon))) {
      p.mount = null;
      if (!canStand(this.ground, p.x, p.y, CONFIG.player.radius)) {
        const spot = this.nearestStand(p.x, p.y);
        p.x = p.px = spot.x;
        p.y = p.py = spot.y;
      }
    }
    const speed = this.trainerSpeed(p);
    let moved = 0;
    // In a one-on-one battle the trainer stands back; the movement keys steer the Pokémon instead.
    if (p.duelId) {
      if (this.controlled) this.releaseControl();
      p.stats.timeSurvived = this.time;
      return;
    }
    const c = this.controlled;
    if (c && (c.fainted || c.stowed || c.captured || c.owner !== p || !p.party.includes(c) || isRoaming(c))) {
      // A knocked-out Pokémon hands control to the next one out, beside the trainer.
      if (c.fainted) this.handoffUntil = this.time + 1.5;
      this.releaseControl();
    }
    if (!this.controlled && this.handoffUntil > this.time) {
      const next = p.party
        .filter((m) => !m.fainted && !m.captured && !m.stowed && !isRoaming(m) && m.visual.scale >= 1)
        .sort((a, b) => Math.hypot(a.x - p.x, a.y - p.y) - Math.hypot(b.x - p.x, b.y - p.y))[0];
      if (next && Math.hypot(next.x - p.x, next.y - p.y) < 10 && this.takeControl(next)) {
        this.handoffUntil = 0;
        this.battle.events.push({ type: 'notice', text: `Go, ${next.name}! You're steering it now (Esc for trainer mode)`, seconds: 2 });
      }
    }
    if (this.controlled) {
      // Pokémon mode: the keys steer the Pokémon; the trainer keeps a few steps behind it.
      const m = this.controlled;
      this.stepDuelPlayerMon(m, dt);
      const d = Math.hypot(m.x - p.x, m.y - p.y);
      if (d > 3.2) {
        const dir = this.nav.dir(p.x, p.y, m.x, m.y) ?? { x: (m.x - p.x) / d, y: (m.y - p.y) / d };
        moved = tryMove(this.ground, p, dir.x * speed * dt, dir.y * speed * dt, CONFIG.player.radius);
        p.dir = dirFromVector(dir.x, dir.y, p.dir);
      }
      this.separate(p);
      this.afterTrainerMove(p, moved);
      p.stats.timeSurvived = this.time;
      return;
    }
    if (this.moveX !== 0 || this.moveY !== 0) moved = this.walkTrainer(p, this.moveX, this.moveY, dt);
    if (p.mount) {
      // The mount walks (or flies) under the trainer.
      const mon = p.mount.mon;
      mon.px = p.px;
      mon.py = p.py;
      mon.x = p.x;
      mon.y = p.y;
      mon.dir = p.dir;
      mon.anim.dir = p.dir;
      const walking = moved > 1e-4 || p.mount.fly;
      setWalking(mon, walking);
      mon.anim.update(dt);
    }
    this.separate(p);
    this.afterTrainerMove(p, moved);
    p.stats.timeSurvived = this.time;
  }

  /** Trainers cannot walk through wild Pokémon, other trainers or Darkrai: push them apart. */
  separate(t: Trainer): void {
    const minD = 1.0;
    const push = (ox: number, oy: number) => {
      const dx = t.x - ox;
      const dy = t.y - oy;
      const d = Math.hypot(dx, dy);
      if (d >= minD || d < 1e-4) return;
      const k = (minD - d) / d;
      const nx = t.x + dx * k;
      const ny = t.y + dy * k;
      if (canStand(this.ground, nx, ny, CONFIG.player.radius)) {
        t.x = nx;
        t.y = ny;
      }
    };
    for (const w of this.wilds) if (!w.fainted) push(w.x, w.y);
    for (const o of this.allTrainers) {
      if (o === t || !o.alive) continue;
      push(o.x, o.y);
      for (const m of o.party) if (!m.fainted && !m.captured && !m.stowed) push(m.x, m.y);
    }
    if (this.darkrai && !this.darkrai.fainted) push(this.darkrai.x, this.darkrai.y);
  }

  /**
   * Walk-cycle phase for the overworld sheet. A trainer walks only while actually getting somewhere:
   * the distance covered this step (after being pushed back off Pokémon and other trainers), not
   * what it tried to walk, so one pressing into a crowd or a corner stands instead of running on the spot.
   */
  afterTrainerMove(t: Trainer, moved: number, from: { x: number; y: number } = { x: t.px, y: t.py }, dt = this.lastDt || 1 / 60): void {
    const net = Math.hypot(t.x - from.x, t.y - from.y);
    t.moving = moved > 1e-4 && net / dt > 0.9;
    // Eggs hatch by walking: the distance this step's own movement covered (never a teleport, a
    // push from someone else or a walk into a wall), at most the fastest a trainer can go.
    if (t.eggs?.length && t.alive && moved > 1e-4 && net > 1e-4) {
      const most = this.trainerSpeed(t) * dt * 1.05;
      const step = Math.min(moved, net, most);
      for (const e of t.eggs) e.steps = Math.min(e.need, e.steps + step);
    }
    // One walk cycle per 2.2 tiles: the side run has two strides in it, so feet land about five times a second at full speed.
    if (t.moving) t.walkPhase = (t.walkPhase + net / 2.2) % 1;
  }

  /** The length of the step being simulated (seconds). */
  private lastDt = 1 / 60;
  /** The length of the step being simulated (seconds), for anyone reading a speed off px/py. */
  get lastStep(): number {
    return this.lastDt || 1 / 60;
  }

  /** The world a party sees when it steers and fights. */
  private partyWorld(): PartyWorld {
    return {
      ground: this.ground,
      rng: this.rng,
      mons: () => this.mons(),
      near: (x, y, r) => this.nearMons(x, y, r),
      isEnemy: (a, b) => this.battle.isEnemy(a, b) && !this.sparing(a, b),
      active: (m) => BattleSystem.active(m),
      inHostileTelegraph: (m) => this.inHostileTelegraph(m),
      attack: (m, target, range) => this.autoAttack(m, target, range),
      nav: this.nav,
      centerX: this.centerX,
      centerY: this.centerY,
    };
  }

  /** Pokémon on the field by 8-tile square, rebuilt each step: nearby searches skip the rest of the island. */
  private grid = new Map<number, Mon[]>();
  /** Pokémon casting a move this step (the only ones whose telegraphs matter). */
  private casters: Mon[] = [];
  private static readonly CELL = 8;

  private buildGrid(): void {
    this.grid.clear();
    this.casters.length = 0;
    const C = Match.CELL;
    for (const m of this.mons()) {
      const k = Math.floor(m.y / C) * 4096 + Math.floor(m.x / C);
      let b = this.grid.get(k);
      if (!b) this.grid.set(k, (b = []));
      b.push(m);
      if (m.casting) this.casters.push(m);
    }
  }

  /** The Pokémon in the squares within `r` tiles of a point (a superset of those within r). */
  *nearMons(x: number, y: number, r: number): Generator<Mon> {
    const C = Match.CELL;
    const x0 = Math.floor((x - r - 1) / C);
    const x1 = Math.floor((x + r + 1) / C);
    const y0 = Math.floor((y - r - 1) / C);
    const y1 = Math.floor((y + r + 1) / C);
    for (let cy = y0; cy <= y1; cy++) {
      for (let cx = x0; cx <= x1; cx++) {
        const b = this.grid.get(cy * 4096 + cx);
        if (b) yield* b;
      }
    }
  }

  inHostileTelegraph(m: Mon): boolean {
    for (const o of this.casters) {
      if (!o.casting || o === m || !this.battle.isEnemy(o, m)) continue;
      const def = move(o.casting.moveId);
      if (areaContains(makeArea(def, o, o.casting.targetX, o.casting.targetY), m.x, m.y, hitPad(m.species))) return true;
    }
    return false;
  }

  /**
   * The wild the player picked to catch, once under 25% HP: their Pokémon stop attacking it on
   * their own (moves fired by hand still hit), so it is not knocked out before the ball goes.
   */
  sparing(attacker: Mon, target: Mon): boolean {
    // A computer trainer's team holds back from the wild it is catching, once it is weak.
    if (spares(attacker, target)) return true;
    const p = this.player;
    if (attacker.owner !== p || !target.wild) return false;
    // Catch mode spares every weak wild Pokémon; otherwise only the one picked as the ball's target.
    if (attacker.behavior !== 'catch' && (target !== this.lockTarget || !this.lockPicked)) return false;
    if (target.hp >= target.maxHp * 0.25) return false;
    // Say so only for one your team is actually fighting near you: this check runs for every wild
    // Pokémon on the map (target picking), so a weak one far off must not raise the alert.
    const engaged = attacker.target === target || target.target?.owner === p || (target === this.lockTarget && this.lockPicked);
    if (this.sparedNotice !== target && engaged && Math.hypot(target.x - p.x, target.y - p.y) < 10) {
      this.sparedNotice = target;
      this.battle.events.push({ type: 'notice', text: `${target.name} is weak: your team holds back. Throw a ball (F)!`, seconds: 2.4 });
    }
    return true;
  }
  private get sparedNotice(): Mon | null {
    return this.seat.sparedNotice;
  }
  private set sparedNotice(v: Mon | null) {
    this.seat.sparedNotice = v;
  }

  /** A party member attacks on its own timer (the player's 1-4 casts bypass this). */
  private autoAttack(m: Mon, target: Mon, range: number): void {
    if (m.casting || incapable(m) || this.sparing(m, target)) return;
    if (Math.hypot(target.x - m.x, target.y - m.y) > range) return;
    if (m.busy > 0) return;
    // Trainers' Pokémon don't waste a move on a target out of its reach or behind a wall.
    const slot = this.battle.chooseMove(m, target, !!m.owner);
    if (slot < 0) return;
    m.dir = dirFromVector(target.x - m.x, target.y - m.y, m.dir);
    if (this.battle.castAt(m, slot, this.mons(), range)) m.busy = this.rng.range(0.8, 1.6);
  }

  /** Whether a trainer carries a Capture Styler (a rare find: in the bag or the gear). */
  hasStyler(t: Trainer): boolean {
    return t.items.some((e) => e?.id === 'styler') || t.held.some((e) => e?.id === 'styler');
  }

  /** Loops of the Capture Styler a wild Pokémon needs before it calms down. */
  stylerLoopsNeeded(m: Mon): number {
    const c = CONFIG.styler;
    return Math.min(c.maxLoops, c.baseLoops + Math.floor(m.level / c.perLevel) + (m.elite ? c.eliteLoops : 0) + (m.landBoss || m.alpha ? c.bossLoops : 0));
  }

  /** One loop of the styler line closed round `m`. */
  stylerLoop(m: Mon): void {
    if (!m.wild || m.fainted || m.captured || (m.calm ?? 0) > 0) return;
    m.styler = (m.styler ?? 0) + 1;
    const needed = this.stylerLoopsNeeded(m);
    this.battle.events.push({ type: 'styler-loop', mon: m, loops: m.styler, needed });
    if (m.styler >= needed) {
      m.styler = 0;
      m.calm = CONFIG.styler.calmSeconds;
      m.target = null;
      this.battle.interrupt(m);
      m.aura = false;
      this.battle.events.push({ type: 'calmed', mon: m });
    }
  }

  /** The Pokémon ran through the line: it breaks and a loop is lost. */
  stylerBreak(m: Mon): void {
    m.styler = Math.max(0, (m.styler ?? 0) - 1);
    this.battle.events.push({ type: 'styler-break', mon: m });
  }

  /** Inside a town's grounds (the rectangle round it where its fence once stood, towns3.grounds). */
  inTown(x: number, y: number): boolean {
    for (const t of this.ground.features?.towns ?? []) {
      const cx = Math.floor(t.x);
      const cy = Math.floor(t.y);
      if (x >= cx - 22 && x < cx + 23 && y >= cy - 15 && y < cy + 20) return true;
    }
    return false;
  }

  private stepWild(w: Mon, dt: number): void {
    // Hoopa moves itself (visitors.ts); a leaping legend is mid-air.
    if (w.npc || w.leap) return;
    if (w.fainted || w.captured || w.casting || incapable(w)) return;
    if ((w.calm ?? 0) > 0) w.calm = Math.max(0, (w.calm ?? 0) - dt);
    // Anything hostile that wanders close gets attacked.
    if (this.stepHostile(w, dt, w.landBoss || w.alpha ? CONFIG.wild.bossAggroRange : CONFIG.wild.aggroRange)) {
      if (w.moving) {
        w.moving = false;
        w.anim.play('Idle');
      }
      return;
    }
    if (!w.moving) {
      w.idleTimer -= dt;
      if (w.idleTimer <= 0) {
        const r = w.landBoss || w.alpha ? CONFIG.wild.bossWanderRadius : CONFIG.wild.wanderRadius;
        for (let tries = 0; tries < 6; tries++) {
          const tx = w.homeX + this.rng.range(-r, r);
          const ty = w.homeY + this.rng.range(-r, r);
          // Only spots it can walk straight to, so it never stands pushing into a tree or a wall.
          if (this.ground.reachable(Math.floor(tx), Math.floor(ty)) && !this.inTown(tx, ty) && canStand(this.ground, tx, ty, 0.3) && this.nav.clearLine(w.x, w.y, tx, ty)) {
            w.targetX = tx;
            w.targetY = ty;
            w.moving = true;
            w.anim.play('Walk');
            break;
          }
        }
        w.idleTimer = this.rng.range(CONFIG.wild.idleMin, CONFIG.wild.idleMax);
      }
      return;
    }
    const dx = w.targetX - w.x;
    const dy = w.targetY - w.y;
    const d = Math.hypot(dx, dy);
    const speed = CONFIG.wild.wanderSpeed * moveSpeed(w);
    // Close enough counts as there (a spot by a wall can be a hair out of reach for its body).
    if (d < 0.3) {
      w.moving = false;
      w.anim.play('Idle');
      return;
    }
    const step = Math.min(d, speed * dt);
    const before = d;
    const moved = moveAround(this.ground, w, (dx / d) * step, (dy / d) * step, 0.25, dt);
    w.dir = dirFromVector(dx, dy, w.dir);
    // Not getting any closer (blocked, or circling the spot): stop here and pick somewhere else next time.
    const closer = before - Math.hypot(w.targetX - w.x, w.targetY - w.y);
    w.stuckT = closer < step * 0.2 ? (w.stuckT ?? 0) + dt : 0;
    if (moved < step * 0.2 || (w.stuckT ?? 0) > 0.6) {
      w.stuckT = 0;
      w.targetX = w.x;
      w.targetY = w.y;
      w.moving = false;
      w.anim.play('Idle');
    }
  }

  /** XP for knockouts and item drops from wild Pokémon (read off this step's faint events). */
  /** Battle events already acted on (handleKnockouts, Hoopa): never twice, however long they stay listed. */
  private readonly handledEvents = new WeakSet<object>();

  /** Knockouts, yields and boss defeats among this step's new events: money, XP, drops, legends. */
  private handleKnockouts(events: readonly BattleEvent[]): void {
    for (const ev of events) {
      if (ev.type === 'yield') {
        const host = ev.mon.owner?.legendBout ? ev.mon.owner : null;
        if (ev.mon.shadow) {
          // Shadow Lugia worn to nothing without a snag: it comes apart into the storm (in its bout or not).
          if (ev.mon.captured) continue;
          if (host) this.shadowVanishes(ev.mon, host);
          else {
            ev.mon.captured = true;
            this.wilds = this.wilds.filter((w) => w !== ev.mon);
            this.battle.events.push({ type: 'scene-fx', id: 'fx_114', x: ev.mon.x, y: ev.mon.y, scale: 4, ground: true, fps: 12, tint: '#3a1458', shake: 0.5, epic: true });
            this.battle.events.push({ type: 'notice', text: `${ev.mon.name} dissolved into the storm...`, seconds: 3.5 });
          }
          continue;
        }
        // (Only a shadow legendary yields; every other one can be knocked out.)
        continue;
      }
      if (ev.type === 'faint' && ev.mon.boss) {
        // Darkrai's defeat: a Cherish Ball with a Dark-type held item that also heals the finder's party.
        this.placeBall('cherish', [{ id: 'black-glasses', count: 1 }], ev.mon.x, ev.mon.y + 0.6, true);
        this.battle.events.push({ type: 'notice', text: 'Darkrai is down! It left a Cherish Ball behind', seconds: 3 });
      }
      if (ev.type === 'faint' && ev.mon.owner) {
        ev.mon.owner.lastKo = !ev.by ? 'other' : ev.by.wild && !ev.by.boss ? 'wild' : ev.by.owner ? 'trainer' : 'other';
        ev.mon.owner.lastKoBy = ev.by?.owner && ev.by.owner !== ev.mon.owner ? ev.by.owner : undefined;
      }
      if (ev.type !== 'faint' || !ev.by || ev.by.boss) continue;
      const owner = ev.by.owner;
      if (owner) {
        const cash = koMoney(ev.mon);
        owner.money += cash;
        this.battle.events.push({ type: 'money', trainer: owner, amount: cash, x: ev.mon.x, y: ev.mon.y });
        for (const r of shareKnockoutXp(ev.by, ev.mon, owner.party, CONFIG.party.xpShareRange)) {
          this.battle.events.push({ type: 'xp', mon: r.mon, xp: r.xp, levels: r.levels });
          if (r.levels > 0) this.learnOnLevelUp(r.mon, r.mon.level - r.levels);
        }
      }
      if (ev.mon.wild && ev.mon.alpha) this.alphaReward(ev.mon.x, ev.mon.y, owner ?? null, ev.mon);
      else if (ev.mon.wild && this.rng.chance(CONFIG.party.wildDropChance)) this.dropLoot(ev.mon.x, ev.mon.y);
    }
  }

  /** A lost bout with the challenger: he withdraws, the player's team is patched up at the castle. */
  private loseChallenge(c: Challenge): void {
    this.withSeat(c.human ?? null, () => this.loseChallengeAs(c));
  }

  private loseChallengeAs(c: Challenge): void {
    const foe = c.foe;
    if (foe) {
      foe.alive = false;
      for (const m of foe.party) m.captured = true;
      this.trainers = this.trainers.filter((t) => t !== foe);
    }
    c.foe = null;
    c.state = 'idle';
    c.readyAt = this.time + SHOPS.challenger.retrySeconds;
    this.npcs.push(c.npc);
    const p = this.player;
    for (const m of p.party) {
      if (m.captured) continue;
      m.fainted = false;
      m.hp = Math.max(1, Math.round(m.maxHp * 0.25));
      m.status = null;
      m.anim.play('Idle', { restart: true });
      m.x = m.px = p.x;
      m.y = m.py = p.y + 0.6;
    }
    this.battle.events.push({ type: 'notice', text: `${SHOPS.challenger.name} wins this bout. Your Pokémon were patched up.`, seconds: 3.5 });
  }

  private checkElimination(): void {
    // Celeste's bout is friendly: settled before anyone could be knocked out of the match by it.
    this.visitors.check();
    const ch = this.challenge;
    const pl = ch?.human ?? this.player;
    // A loss is settled once the last knockout has played out (its HP bar at zero, the Faint
    // animation done), not on the hit itself, so the party shows the knockout before the patch-up.
    const fallingIn = (t: Trainer) => this.battle.fainting.some((f) => t.party.includes(f.mon));
    if (ch?.state === 'battle' && pl.alive && pl.party.length > 0 && !pl.party.some((m) => !m.fainted && !m.captured) && !fallingIn(pl)) this.loseChallenge(ch);
    for (const t of this.allTrainers) {
      if (t.alive && t.downUntil != null) {
        if (this.time >= t.downUntil) this.respawn(t);
        continue;
      }
      // A legendary's host waits while a ball holds its legendary (the catch may still fail).
      if (t.legendBout && this.throws.some((th) => th.target && t.party.includes(th.target))) continue;
      // Losing a legendary bout is friendly: endDuel patches the team up on the next step. (Before
      // this, the knockout was counted here first and the player was eliminated from the match.)
      if (t.duelId !== undefined && this.duels.some((d) => d.id === t.duelId && d.state !== 'over' && (d.a.trainer.legendBout || d.b.trainer.legendBout || d.a.trainer.champion || d.b.trainer.champion))) continue;
      // Steven never leaves the match by losing, and his challenger's result is already a win (src/sim/steven.ts).
      if (t.champion || this.steven.inStadium(t)) continue;
      // Out only when nothing is left standing; members out roaming still count.
      if (t.alive && t.party.length > 0 && !t.party.some((m) => !m.fainted && !m.captured) && !fallingIn(t)) {
        if (t.lastKo === 'wild' && !t.challenger && !t.visitor && !this.finalStarted && !this.over) this.down(t);
        else this.eliminate(t);
      }
    }
    const c = this.challenge;
    if (c?.state === 'battle' && c.foe && !c.foe.alive) this.withSeat(c.human ?? null, () => this.winChallenge(c));
    this.settleOutcome();
  }

  /** The challenger is beaten: his reward goes to the player who fought him. */
  private winChallenge(c: Challenge): void {
    {
      c.state = 'won';
      const r = SHOPS.challenger.reward;
      this.player.money += r.money;
      const spill: InventorySlot[] = [];
      const tms = rewardTms(this.rng, SHOPS.challenger.rewardTms, TM_LIST.map((t) => t.id));
      for (const [id, n] of [...r.items, ...tms.map((id) => [id, 1] as [string, number])]) if (!this.giveItem(this.player, id, n)) spill.push({ id, count: n });
      const foe = c.foe as Trainer;
      if (spill.length) this.placeBall('cherish', spill, foe.x, foe.y + 1);
      // The champion's trophy: one of his Pokémon at your best level, shiny now and then.
      const pool = CHAMPION_SHINIES.filter((d) => SPECIES.has(d) && SpriteRegistry.hasShiny(d));
      let prize = '';
      if (pool.length && partySize(this.player) < this.partyCap) {
        const best = Math.max(...this.player.party.map((x) => x.level));
        const shiny = this.rng.chance(CONFIG.wild.prizeShinyChance);
        const mon = this.makeMon(pool[this.rng.int(0, pool.length - 1)] as string, best, this.player, this.player.x + 0.8, this.player.y + 0.5, shiny);
        mon.stowed = true;
        this.player.party.push(mon);
        prize = ` and ${mon.shiny ? 'a shiny' : 'his'} ${mon.name}`;
      } else if (pool.length) prize = ' (no room in your party for his Pokémon)';
      this.battle.events.push({ type: 'notice', text: `You beat the ${SHOPS.challenger.name}! +₽${r.money}, his items${tms.length ? `, ${tms.length} TMs` : ''}${prize}`, seconds: 4 });
    }
  }

  /** Each human's result, and whether the match is over for everyone. */
  private settleOutcome(): void {
    const rivals = this.trainers.filter((t) => !t.challenger && !t.visitor);
    // Each human is out the moment they are eliminated; the last trainer standing wins. Offline the
    // match ends with you; online it runs on until one trainer is left (or no humans are).
    for (const seat of this.seats) if (!seat.outcome && !seat.trainer.alive) seat.outcome = 'loss';
    const everyone = [...this.seats.map((x) => x.trainer), ...rivals];
    // Squads: the last team standing wins (a trainer with no team is a team of one).
    const teamOf = (t: Trainer) => (t.team === undefined ? `t${t.id}` : `team${t.team}`);
    const teamsLeft = new Set(everyone.filter((t) => t.alive).map(teamOf));
    if (teamsLeft.size <= 1 && new Set(everyone.map(teamOf)).size > 1) {
      // The winner may be invited to battle Steven first (src/sim/steven.ts): their win waits for that.
      for (const seat of this.seats) if (!seat.outcome && !(seat.trainer.alive && this.steven.holds(seat))) seat.outcome = seat.trainer.alive ? 'win' : 'loss';
    }
    if (this.seats.every((x) => x.outcome)) this.over = true;
  }

  private stepDarkness(dt: number): void {
    const d = this.darkness;
    // The final battle at the crystal: the darkness stands still (it still hurts outside, as before).
    if (this.darknessHeld) {
      d.pulsed = false;
      d.collapsed = false;
    }
    const mapRadius = Math.hypot(this.centerX, this.centerY) + 1;
    const wasPhase = d.phase;
    if (!this.darknessHeld) stepDarkness(d, dt * this.stormSpeed, mapRadius);
    if (d.pulsed) {
      this.battle.events.push({ type: 'notice', text: d.finale ? 'The last pulse: the light shrinks to the crystal' : `Darkness pulse ${d.phase}: the night closes in`, seconds: 3 });
    }
    if (d.collapsed) this.battle.events.push({ type: 'notice', text: "The crystal's last light is fading. Nowhere is safe now!", seconds: 4 });
    void wasPhase;
    if (!Number.isFinite(d.radius)) return;
    const c = CONFIG.darkness;
    for (const m of this.mons()) {
      // Darkrai, and Shadow Lugia (even after it joins someone), are the storm's own.
      if (m.boss || m.shadow || m.npc) continue;
      // A trainer battle the darkness closes over is fought out as it was: its Pokémon are not
      // lulled to sleep or hurt by bad dreams (one already asleep from the dark wakes for it).
      if (m.duelId || this.steven.protects(m.owner)) {
        m.inDark = false;
        m.drowsy = 0;
        if (m.status === 'sleep' && m.statusTimer > 1e8) this.battle.cureStatus(m);
        continue;
      }
      const dark = this.isDark(m.x, m.y);
      m.inDark = dark;
      if (m.wild) m.aura = dark;
      if (dark) {
        m.outsideDark = 0;
        if (m.status === null) {
          m.drowsy += dt;
          if (m.drowsy >= this.drowsySeconds(m)) {
            m.drowsy = 0;
            this.battle.applyStatus(m, 'sleep');
            m.statusTimer = 1e9; // only the light wakes a darkness sleeper
            this.battle.events.push({ type: 'text', mon: m, text: 'The darkness lulls it to sleep…' });
          }
        }
        if (m.status === 'sleep') {
          m.busy -= dt;
          if (m.busy <= 0) {
            m.busy = 1;
            const dmg = Math.max(1, Math.floor(m.maxHp * c.badDreamsFraction));
            this.battle.applyDamage(m, dmg, this.darkrai);
            this.battle.events.push({ type: 'tick', target: m, damage: dmg, source: 'dreams' });
          }
        }
      } else {
        m.drowsy = Math.max(0, m.drowsy - dt * 2);
        if (m.status === 'sleep' && m.statusTimer > 1e8) {
          m.outsideDark += dt;
          if (m.outsideDark >= c.wakeAfterSecondsOutside) this.battle.cureStatus(m);
        }
      }
    }
    // Motes drift through the dark part of the screen around the player.
    const p = this.player;
    for (let i = this.motes.length - 1; i >= 0; i--) {
      const mo = this.motes[i] as (typeof this.motes)[number];
      mo.x += mo.vx * dt;
      mo.y += mo.vy * dt;
      mo.life -= dt;
      if (mo.life <= 0 || !this.isDark(mo.x, mo.y)) this.motes.splice(i, 1);
    }
    if (this.motes.length < 90) {
      for (let k = 0; k < 3; k++) {
        const x = p.x + this.rng.range(-7, 7);
        const y = p.y + this.rng.range(-4, 4);
        if (this.isDark(x, y)) {
          this.motes.push({ x, y, vx: this.rng.range(-0.25, 0.25), vy: this.rng.range(-0.35, -0.05), life: this.rng.range(2, 5), size: this.rng.range(0.03, 0.09) });
        }
      }
    }
  }

  /** Inside the darkness. */
  isDark(x: number, y: number): boolean {
    // The stadium is a world of its own: the storm never reaches it.
    if (this.stadium?.contains(x, y)) return false;
    return inDarkness(this.darkness, x, y, this.centerX, this.centerY);
  }

  /**
   * A secret: in the last two storms (from the second-to-last pulse on) the Shadow Crystal can be
   * struck. Attacks by trainers' Pokémon that reach it wear down its hidden strength
   * (CONFIG.crystal.hp, shown to no one); when it cracks, Darkrai comes out. Not in the final battle.
   */
  crystalHp: number = (CONFIG as typeof CONFIG & { crystal?: { hp: number } }).crystal?.hp ?? 60000;
  crystalCracked = false;

  private crystalOpen(): boolean {
    const d = this.darkness;
    return !this.crystalCracked && !this.darknessHeld && !this.darkrai && !this.over && d.phase >= CONFIG.darkness.radiiTiles.length - 1;
  }

  private strikeCrystal(a: Mon, mv: MoveDef, area: Area, scale: number): void {
    if (!a.owner || a.wild || a.owner.visitor || a.owner.challenger || a.owner.legendBout || !this.crystalOpen()) return;
    const c = (CONFIG as typeof CONFIG & { crystal?: { radius: number } }).crystal;
    if (!areaContains(area, this.centerX, this.centerY, c?.radius ?? 1.1)) return;
    const atk = mv.category === 'physical' ? a.stats.atk : a.stats.spa;
    const dmg = Math.max(1, Math.round((mv.power ?? 40) * (0.4 + atk / 100) * scale));
    this.crystalHp -= dmg;
    if (this.crystalHp > 0) return;
    this.crystalCracked = true;
    this.battle.events.push({ type: 'notice', text: 'The Shadow Crystal cracks... Darkrai awakens!', seconds: 3.5 });
    this.spawnDarkrai();
  }

  private spawnDarkrai(): void {
    // When the darkness has closed on the crystal, Darkrai comes out at level 100.
    // Shiny one time in darkraiShinyOdds (500).
    const odds = (CONFIG.catch as { darkraiShinyOdds?: number }).darkraiShinyOdds ?? 500;
    const d = this.makeMon('0491', 100, null, this.centerX, this.centerY + 1.6, this.rng.chance(1 / odds));
    d.boss = true;
    d.wild = false;
    // Its boss kit: slot 0 Dark Void (sleep ring), slot 1 Dark Pulse (stepDarkrai relies on the order).
    d.moves = ['dark-void', 'dark-pulse'];
    d.cooldowns = [0, 0];
    d.maxHp = d.hp = d.stats.hp * CONFIG.battle.bossHpMultiplier;
    // It steps out of a dark portal (assets/fx/darkrai_portal.png): hidden until the portal is open.
    d.busy = 3;
    d.visual.alpha = 0;
    this.darkrai = d;
    this.darkraiPortal = { x: d.x, y: d.y, t: 0 };
  }

  /** Seconds to Darkrai's next blink (stepDarkrai). */
  private darkraiBlinkIn = 1;

  /** Darkrai's portal: opens (line, small, full) over 0.9 s, Darkrai fades out of it, then it closes. */
  darkraiPortal: { x: number; y: number; t: number } | null = null;
  static readonly PORTAL_SECONDS = 3.6;

  private stepDarkraiPortal(dt: number): void {
    const po = this.darkraiPortal;
    if (!po) return;
    po.t += dt;
    const d = this.darkrai;
    if (d && !d.fainted) d.visual.alpha = Math.max(0, Math.min(1, (po.t - 1.0) / 0.7));
    if (po.t >= Match.PORTAL_SECONDS) {
      if (d) d.visual.alpha = 1;
      this.darkraiPortal = null;
    }
  }

  /** Darkrai hovers by the crystal and punishes whoever is closest: Dark Void rings, Dark Pulse lines. */
  private stepDarkrai(d: Mon, dt: number): void {
    if (d.fainted || d.captured) return;
    let target: Mon | null = null;
    let bd = 10;
    for (const t of this.allTrainers) {
      const m = lead(t);
      if (!t.alive || !m) continue;
      const dist = Math.hypot(m.x - d.x, m.y - d.y);
      if (dist < bd) {
        bd = dist;
        target = m;
      }
    }
    if (!target) {
      d.anim.dir = d.dir;
      return;
    }
    // Drift toward the target, never far from the crystal.
    const toC = Math.hypot(d.x - this.centerX, d.y - this.centerY);
    if (bd > 2.6 && toC < 4 && !d.casting) {
      // Its base form moves by blinking (config battle.darkraiBlink): a short vanish-and-reappear
      // toward the target, slightly to one side, with a slow drift between blinks.
      const bl = CONFIG.battle.darkraiBlink;
      this.darkraiBlinkIn -= dt;
      if (this.darkraiBlinkIn <= 0) {
        this.darkraiBlinkIn = this.rng.range(bl.every[0] as number, bl.every[1] as number);
        const ux = (target.x - d.x) / bd;
        const uy = (target.y - d.y) / bd;
        const step = Math.min(bl.tiles, bd - 2.2);
        const side = this.rng.range(-bl.side, bl.side);
        let nx = d.x + ux * step - uy * side;
        let ny = d.y + uy * step + ux * side;
        const c = Math.hypot(nx - this.centerX, ny - this.centerY);
        if (c > 3.9) {
          nx = this.centerX + ((nx - this.centerX) / c) * 3.9;
          ny = this.centerY + ((ny - this.centerY) / c) * 3.9;
        }
        const fromX = d.x;
        const fromY = d.y;
        d.x = d.px = nx;
        d.y = d.py = ny;
        this.battle.events.push({ type: 'darkrai-blink', mon: d, fromX, fromY });
      }
      const k = (1.4 * bl.drift * dt) / bd;
      d.x += (target.x - d.x) * k;
      d.y += (target.y - d.y) * k;
      if (!d.moving) {
        d.moving = true;
        d.anim.play('Walk');
      }
    } else if (d.moving && !d.casting) {
      d.moving = false;
      d.anim.play('Idle');
    }
    d.dir = dirFromVector(target.x - d.x, target.y - d.y, d.dir);
    d.busy -= dt;
    if (d.busy <= 0 && !d.casting) {
      d.busy = this.rng.range(1.8, 3);
      // Dark Void (ring) when the target is close, otherwise Dark Pulse (line).
      const slot = bd < 2.3 && (d.cooldowns[0] ?? 0) <= 0 ? 0 : (d.cooldowns[1] ?? 0) <= 0 ? 1 : this.battle.chooseMove(d, target);
      if (slot >= 0) this.battle.castAt(d, slot, this.mons(), 10);
    }
  }

  /** The battle the player is in (or just finished), if any. */
  get playerDuel(): Duel | null {
    return this.duels.find((d) => d.a.trainer === this.player || d.b.trainer === this.player) ?? null;
  }

  /** Has a Pokémon able to come out. */
  /** The trainer battle a trainer is in (not over yet), if any. */
  duelOf(t: Trainer): Duel | null {
    if (t.duelId === undefined) return null;
    return this.duels.find((d) => d.id === t.duelId && d.state !== 'over') ?? null;
  }

  private canBattle(t: Trainer): boolean {
    return t.party.some((m) => !m.fainted && !m.captured);
  }

  /**
   * A computer trainer leaves a player alone beside a healer, and for a while after the player
   * respawned (config respawn.botQuiet).
   */
  private botLeavesAlone(bot: Trainer, player: Trainer): boolean {
    if (this.seatOf(bot) || !this.seatOf(player)) return false;
    const q = CONFIG.respawn.botQuiet;
    if (player.respawnedAt !== undefined && this.time - player.respawnedAt < q.afterRespawnSeconds) return true;
    return this.outposts.some((o) => Math.hypot(o.x - player.x, o.y - player.y) <= q.outpostTiles);
  }

  /**
   * Respawn shields run out after their seconds, or as soon as their trainer attacks, throws or
   * walks off (config respawn.shield).
   */
  private stepShields(): void {
    const walk = CONFIG.respawn.shield.walkTiles;
    for (const t of this.allTrainers) {
      const sh = t.shield;
      if (!sh) continue;
      const acted = t.party.some((m) => !m.stowed && !m.fainted && (m.casting || m.channel || m.lunge));
      const threw = this.throws.some((th) => th.thrower === t);
      if (this.time >= sh.until || acted || threw || Math.hypot(t.x - sh.x, t.y - sh.y) >= walk || !t.alive) t.shield = null;
    }
  }

  /** Two trainers who see each other within startRange start a one-on-one battle. */
  private findDuels(): void {
    const c = CONFIG.duel;
    const free = this.allTrainers.filter((t) => t.alive && !t.duelId && !t.challenger && !t.visitor && !t.mount?.fly && this.time >= (t.duelReadyAt ?? 0) && this.canBattle(t));
    for (let i = 0; i < free.length; i++) {
      const a = free[i] as Trainer;
      if (a.duelId) continue;
      for (let j = i + 1; j < free.length; j++) {
        const b = free[j] as Trainer;
        if (b.duelId || a.duelId || sameTeam(a, b)) continue;
        if (a.shield || b.shield) continue;
        if (Math.hypot(a.x - b.x, a.y - b.y) > c.startRange) continue;
        if (this.botLeavesAlone(a, b) || this.botLeavesAlone(b, a)) continue;
        if (!this.nav.clearLine(a.x, a.y, b.x, b.y)) continue;
        this.startDuel(a, b);
      }
    }
  }

  /** Both parties go back into their balls; the trainers step apart and each sends out one Pokémon. */
  startDuel(a: Trainer, b: Trainer, spotA?: { x: number; y: number }, spotB?: { x: number; y: number }): Duel {
    const c = CONFIG.duel;
    const id = nextId++;
    let cx = (a.x + b.x) / 2;
    let cy = (a.y + b.y) / 2;
    if (spotA && spotB) {
      cx = (spotA.x + spotB.x) / 2;
      cy = (spotA.y + spotB.y) / 2;
    }
    let ux = (spotB ?? b).x - (spotA ?? a).x;
    let uy = (spotB ?? b).y - (spotA ?? a).y;
    const n = Math.hypot(ux, uy) || 1;
    ux /= n;
    uy /= n;
    const spot = (t: Trainer, sign: number, given?: { x: number; y: number }) => {
      if (given) return given;
      const x = cx + sign * ux * (c.standGap / 2);
      const y = cy + sign * uy * (c.standGap / 2);
      return canStand(this.ground, x, y, CONFIG.player.radius) && this.nav.clearLine(t.x, t.y, x, y) ? { x, y } : { x: t.x, y: t.y };
    };
    const sa = spot(a, -1, spotA);
    const sb = spot(b, 1, spotB);
    const side = (t: Trainer, s: { x: number; y: number }, fx: number, fy: number): DuelSide => ({
      trainer: t, mon: null, spotX: s.x, spotY: s.y, nextAt: this.time + c.introSeconds * 0.6, awaitingPick: false, fx, fy,
    });
    const duel: Duel = { id, a: side(a, sa, ux, uy), b: side(b, sb, -ux, -uy), cx, cy, state: 'intro', t: 0, winner: null };
    for (const t of [a, b]) {
      if (t.mount) this.dismount(t, true);
      t.duelId = id;
      t.aiTarget = null;
      t.healing = 0;
      for (const m of t.party) {
        if (m.fainted || m.captured) continue;
        m.stowed = true;
        // Back in the ball: stat changes wear off.
        m.stages = { atk: 0, def: 0, spe: 0 };
        this.battle.interrupt(m);
        m.target = null;
        m.recall = false;
        m.moving = false;
        if (isRoaming(m)) m.behavior = 'guard';
      }
    }
    this.duels.push(duel);
    duelBegins(a);
    duelBegins(b);
    this.battle.events.push({ type: 'duel-start', duel });
    if (a.isPlayer || b.isPlayer) {
      const foe = a.isPlayer ? b : a;
      if (!foe.legendBout) {
        if (a.isPlayer) this.noticeFor(a, `${b.name} wants to battle!`, 2.2);
        if (b.isPlayer) this.noticeFor(b, `${a.name} wants to battle!`, 2.2);
      }
    }
    return duel;
  }

  /**
   * A legendary's one-on-one bout with the player (portal legends, Lugia), fought like a trainer
   * battle: the player's team goes back in its balls and fights it one at a time in the ring. The
   * legend has its own hard AI (stepLegendMon). Worn down to its last HP it joins the player; beat
   * the player's whole team and it leaves, and the team is patched up (a friendly bout).
   * Returns false (the legend stays a wild boss) when the player cannot battle right now.
   */
  startLegendBout(L: Mon): boolean {
    const p = this.player;
    if (p.duelId || !p.alive || p.downUntil != null || !this.canBattle(p) || this.finalStarted) return false;
    if (p.mount && !canStand(this.ground, p.x, p.y, CONFIG.player.radius)) return false;
    const host = this.makeTrainer(L.name, 'legend', false, L.x, L.y);
    host.visitor = true;
    host.hidden = true;
    host.legendBout = true;
    this.wilds = this.wilds.filter((w) => w !== L);
    L.owner = host;
    L.wild = false;
    L.behavior = 'aggressive';
    L.calm = 0;
    L.target = null;
    L.legendPhase = 0;
    host.party.push(L);
    this.trainers.push(host);
    if (this.controlled) this.releaseControl();
    this.fishing = null;
    const d = this.startDuel(p, host, undefined, { x: L.x, y: L.y });
    // The legend is already out: it does not come from a ball.
    this.sendOut(d, d.b, -1, true);
    L.visual.flash = 0;
    L.visual.scale = Math.max(L.visual.scale, 0.6);
    return true;
  }

  /** The legendary the player is battling one-on-one (Hoopa's, Lugia), if it can be caught with a ball (not Shadow Lugia). */
  legendBoutFoe(): Mon | null {
    const d = this.playerDuel;
    if (!d) return null;
    const side = d.a.trainer === this.player ? d.b : d.a;
    const L = side.trainer.legendBout ? side.mon : null;
    return L && !L.shadow && !L.fainted ? L : null;
  }

  /** A ball caught the legendary in its bout: it joins the thrower at its normal HP and the bout ends. */
  private catchBoutLegend(L: Mon, host: Trainer, by: Trainer): void {
    const d = this.duels.find((x) => x.a.trainer === host || x.b.trainer === host) ?? null;
    host.party = host.party.filter((x) => x !== L);
    if (d) (d.a.trainer === host ? d.a : d.b).mon = null;
    const frac = L.hp / L.maxHp;
    L.duelId = undefined;
    L.captured = false;
    L.legend = false;
    L.landBoss = false;
    L.wild = false;
    L.owner = by;
    this.tameLegend(L, frac);
    L.target = null;
    this.battle.interrupt(L);
    L.status = null;
    L.legendPhase = 0;
    L.stages = { atk: 0, def: 0, spe: 0 };
    L.behavior = joinBehavior(L.owner);
    L.anim.play('Idle', { restart: true });
    by.party.push(L);
    noteCatch(by, L);
    if (by.duelId) L.stowed = true;
    this.battle.events.push({ type: 'caught', mon: L, by });
    if (d) this.endDuel(d, by);
    this.endLegendBout(host);
    this.battle.events.push({ type: 'notice', text: `You caught ${L.name}!`, seconds: 3 });
  }

  /**
   * A caught legendary becomes an ordinary team member at CAUGHT_LEGEND_LEVEL (60): its boss HP and
   * flags go, its stats and moves are those of that level, with at least 30% of its HP (it was just
   * caught, not knocked out).
   */
  private tameLegend(L: Mon, frac = L.maxHp > 0 ? L.hp / L.maxHp : 1): void {
    const level = (CONFIG.catch as typeof CONFIG.catch & { caughtLegendLevel?: number }).caughtLegendLevel ?? 60;
    L.legend = false;
    L.landBoss = false;
    L.level = level;
    L.xp = 0;
    L.stats = statsAtLevel(L.species.stats, statLevel(L.species, level));
    L.maxHp = L.stats.hp;
    L.hp = Math.max(1, Math.round(L.maxHp * Math.max(0.3, frac)));
    L.moves = movesAt(L.species, level);
    L.cooldowns = L.moves.map(() => 0);
  }

  /** Shadow Lugia's foe in its bout (the player's Pokémon out), or null when it is not in one. */
  shadowBoutFoe(): Mon | null {
    const d = this.playerDuel;
    if (!d) return null;
    const side = d.a.trainer === this.player ? d.b : d.a;
    return side.trainer.legendBout && side.mon?.shadow ? side.mon : null;
  }

  /**
   * The Snag Machine in Shadow Lugia's bout: under config shadowLugia.snagBelow of its HP it is
   * taken (the machine is spent) and joins the party in its dark form; above that, nothing happens.
   */
  snagShadow(slot: number): string {
    const L = this.shadowBoutFoe();
    const p = this.player;
    if (!L) return '';
    const below = CONFIG.shadowLugia.snagBelow;
    if (L.hp / L.maxHp >= below) return `${L.name} resisted the Snag Machine!`;
    if (partySize(p) >= this.partyCap) return `Your party is full (${this.partyCap}). Release one from its card first`;
    const d = this.playerDuel as Duel;
    const host = L.owner as Trainer;
    this.takeItem(p, slot);
    host.party = host.party.filter((x) => x !== L);
    (d.a.trainer === host ? d.a : d.b).mon = null;
    L.duelId = undefined;
    L.legend = false;
    L.landBoss = false;
    L.wild = false;
    L.owner = p;
    L.maxHp = L.stats.hp;
    L.hp = Math.max(1, Math.round(L.maxHp * 0.5));
    L.target = null;
    this.battle.interrupt(L);
    L.channel = null;
    L.status = null;
    L.legendPhase = 0;
    L.stages = { atk: 0, def: 0, spe: 0 };
    L.behavior = joinBehavior(L.owner);
    L.anim.play('Idle', { restart: true });
    p.party.push(L);
    noteCatch(p, L);
    if (p.duelId) L.stowed = true;
    this.battle.events.push({ type: 'scene-fx', id: 'fx_114', x: L.x, y: L.y, scale: 3.4, ground: true, fps: 14, tint: '#5a1f8f', shake: 0.6, epic: true });
    this.battle.events.push({ type: 'scene-fx', id: 'fx_239', x: L.x, y: L.y, scale: 2.6, lift: 1, fps: 10, tint: '#b04dff' });
    this.battle.events.push({ type: 'caught', mon: L, by: p });
    this.endDuel(d, p);
    this.endLegendBout(host);
    return `You snagged ${L.name}! It joins your team, still wrapped in darkness`;
  }

  /** Shadow Lugia worn down to nothing (no snag in time): it dissolves and the bout ends. */
  private shadowVanishes(L: Mon, host: Trainer): void {
    const d = this.duels.find((x) => x.state !== 'over' && (x.a.trainer === host || x.b.trainer === host));
    L.captured = true;
    L.channel = null;
    this.battle.interrupt(L);
    if (d) (d.a.trainer === host ? d.a : d.b).mon = null;
    this.battle.events.push({ type: 'scene-fx', id: 'fx_114', x: L.x, y: L.y, scale: 4, ground: true, fps: 12, tint: '#3a1458', shake: 0.5, epic: true });
    this.battle.events.push({ type: 'notice', text: `${L.name} dissolved into the storm...`, seconds: 4 });
    if (d) this.endDuel(d, this.player);
    this.endLegendBout(host);
  }

  /**
   * Third-partying: with three or fewer trainers left, whoever kept out of a battle could pick off
   * its tired winner. So winning a trainer battle then heals the winner's team by half (CONFIG.duel
   * finalWin), keeps anyone from challenging them for a while, and hands them the loser's bag.
   */
  private finalWinBonus(winner: Trainer, loser: Trainer): void {
    const fw = (CONFIG.duel as typeof CONFIG.duel & { finalWin?: { remaining: number; heal: number; protectSeconds: number } }).finalWin ?? { remaining: 3, heal: 0.5, protectSeconds: 20 };
    // Every win: the winner's standing Pokémon recover winHeal of their HP; with winRevive, the
    // fainted ones are revived too (back in their balls) and the whole team is cured.
    const duelCfg = CONFIG.duel as typeof CONFIG.duel & { winHeal?: number; winRevive?: boolean };
    const winHeal = duelCfg.winHeal ?? 0.5;
    for (const m of winner.party) {
      if (m.captured) continue;
      if (m.fainted) {
        if (!duelCfg.winRevive) continue;
        m.fainted = false;
        m.hp = 0;
        m.stowed = true;
        m.target = null;
        m.anim.play('Idle', { restart: true });
      }
      m.hp = Math.min(m.maxHp, m.hp + Math.round(m.maxHp * winHeal));
      if (duelCfg.winRevive && m.status) this.battle.cureStatus(m);
    }
    const left = this.allTrainers.filter((t) => t.alive && !t.visitor && !t.legendBout && !t.challenger).length;
    if (left > fw.remaining) {
      this.withSeat(winner, () => this.battle.events.push({ type: 'notice', text: duelCfg.winRevive ? 'Victory! Your whole team is revived and healed' : 'Victory! Your team recovers', seconds: 2.5 }));
      return;
    }
    // The last few: on top of that, a while nobody can challenge you, and the loser's bag.
    for (const m of winner.party) {
      if (m.captured || m.fainted) continue;
      m.hp = Math.min(m.maxHp, m.hp + Math.round(m.maxHp * Math.max(0, fw.heal - winHeal)));
    }
    if (fw.protectSeconds > 0) winner.duelReadyAt = Math.max(winner.duelReadyAt ?? 0, this.time + fw.protectSeconds);
    // The loser's bag, when they are out of Pokémon (their run is over).
    let took = 0;
    if (!this.canBattle(loser)) {
      for (const list of [loser.items, loser.held]) {
        for (let i = 0; i < list.length; i++) {
          const it = list[i];
          if (!it || it.id === STORM_MASK) continue;  // a Storm Mask is never handed on
          const n = this.giveUpTo(winner, it.id, it.count);
          if (n > 0) {
            took += n;
            it.count -= n;
            if (it.count <= 0) list[i] = null;
          }
        }
      }
    }
    this.withSeat(winner, () => this.battle.events.push({ type: 'notice', text: `Victory! Your team recovers${fw.protectSeconds > 0 ? `, nobody can challenge you for ${fw.protectSeconds} s` : ''}${took ? `, and you take ${loser.name}'s items` : ''}`, seconds: 3.5 }));
  }

  /** A legend bout is over: the legend joined the player (won) or left (lost). The stand-in host goes. */
  private endLegendBout(host: Trainer): void {
    host.alive = false;
    this.trainers = this.trainers.filter((t) => t !== host);
  }

  /**
   * A legendary in a bout: harder than any rival. It keeps to mid range and strafes, reads the
   * player's telegraphs and dashes out of most of them, casts more often as it weakens, chains
   * casts when pressed, and at a third of its HP it is enraged (Attack and Speed up, red flash).
   */
  private stepLegendMon(m: Mon, foe: Mon | null, dt: number, dodge: readonly number[] = [0.55, 0.7, 0.85]): void {
    const phase = this.legendPhase(m, dt);
    if (m.casting || incapable(m)) return;
    if (foe && !m.dodge && (m.dodgeCd ?? 0) <= 0 && this.inHostileTelegraph(m)) {
      if (this.rng.chance(dodge[phase] ?? 0.7)) {
        const side = this.rng.chance(0.5) ? 1 : -1;
        this.startDodge(m, -(foe.y - m.y) * side, (foe.x - m.x) * side);
        m.dodgeCd = [1.4, 1.0, 0.7][phase] as number;
        return;
      }
      m.dodgeCd = 0.4;
    }
    if (!foe || foe.fainted || m.visual.scale < 1) {
      if (m.moving) {
        m.moving = false;
        m.anim.play('Idle');
      }
      return;
    }
    m.target = foe;
    // Like a rival's Pokémon (holdRange), but readier to move: it side-steps more often each phase,
    // and enraged it rushes in now and then.
    const rush = phase === 2 && Math.sin(this.time * 0.9 + m.id) > 0.75;
    const plan = this.planMove(m, foe);
    const reach = plan >= 0 ? moveReach(move(m.moves[plan] as string)) : 4;
    const speed = CONFIG.duel.monSpeed * (rush ? 1.25 : 0.9) * moveSpeed(m);
    const inReach = this.holdRange(m, foe, reach, dt, { speed, stepEvery: ([1.8, 1.4, 1.0] as const)[phase] as number, rush });
    if (m.busy <= 0 && inReach) {
      const [lo, hi] = ([[1.1, 1.6], [0.8, 1.3], [0.5, 1.0]] as const)[phase] as readonly [number, number];
      m.busy = this.rng.range(lo, hi);
      const slot = this.battle.chooseMove(m, foe);
      if (slot >= 0 && this.battle.castAt(m, slot, this.mons(), 7)) {
        // Pressed, it often follows up at once.
        if (phase >= 1 && this.rng.chance(phase === 2 ? 0.5 : 0.3)) m.busy = 0.25;
      }
    }
  }

  /**
   * A legendary's (or Steven's) phases by HP: above 2/3, above 1/3, below. Moving into one: getting
   * serious, then enraged (Attack and Speed up). It recovers its moves faster the lower it gets.
   * Returns the phase (0, 1, 2).
   */
  private legendPhase(m: Mon, dt: number): number {
    const frac = m.hp / m.maxHp;
    const phase = frac > 0.66 ? 0 : frac > 0.33 ? 1 : 2;
    if (phase > (m.legendPhase ?? 0)) {
      m.legendPhase = phase;
      if (m.shadow) {
        // Each phase Shadow Lugia shakes off its status and gets faster.
        this.battle.cureStatus(m);
        this.battle.changeStage(m, 'spe', 1);
        this.battle.events.push({ type: 'scene-fx', id: 'fx_114', x: m.x, y: m.y, scale: 3.6, ground: true, fps: 14, tint: '#5a1f8f', shake: 0.4, epic: true });
      }
      // Steven's other five firm up quietly (no banner for each of them).
      const quiet = !!m.owner?.champion && !m.aceForm;
      if (phase === 1) {
        if (!quiet) this.battle.events.push({ type: 'notice', text: m.shadow ? `${m.name}'s aura thickens: it shook off its status and moves faster!` : `${m.name} is getting serious!`, seconds: 2.2 });
      } else {
        this.battle.changeStage(m, 'atk', 1);
        this.battle.changeStage(m, 'spe', 1);
        m.flash = 0.4;
        if (!quiet) this.battle.events.push({ type: 'notice', text: `${m.name} is enraged!`, seconds: 2.4 });
        this.battle.events.push({ type: 'scene-fx', id: 'fx_175', x: m.x, y: m.y, scale: 2.4, ground: true, shake: 0.6, tint: '#ff6b6b', epic: m.dex.startsWith('0249') || m.dex.startsWith('0491') || (m.dex.startsWith('0150') && !!m.shadow) });
      }
    }
    // It recovers faster the lower it gets.
    const haste = [0, 0.35, 0.8][phase] as number;
    for (let i = 0; i < m.cooldowns.length; i++) m.cooldowns[i] = Math.max(0, (m.cooldowns[i] ?? 0) - dt * haste);
    if (m.shadow) {
      const sl = CONFIG.shadowLugia;
      // Shadow Storm: a ring of dark gusts round it every few seconds (faster each phase).
      m.shadowStormT = (m.shadowStormT ?? 0) - dt;
      if (m.shadowStormT <= 0 && !m.casting && !m.channel && !incapable(m)) {
        if (this.battle.castExtra(m, 'shadow-storm', m.x, m.y + 0.01)) m.shadowStormT = sl.stormEvery[phase] as number;
      }
    }
    return phase;
  }

  /**
   * Steven's Pokémon: the smartest AI in the game, by the player's rules (src/sim/steven.ts
   * StevenAi). No extra healing, no hidden stat boosts, and the same dodge as the player with the same
   * cooldown. It reacts to a telegraph after a person's reaction time and only dodges a hit worth
   * dodging (never in the follow-through of its own attack). It wins by reading the fight: it punishes a
   * foe that is mid-move or has just used its dodge, baits a dodge out with a lesser move before its
   * big one, aims ahead of a moving foe, keeps its range, switches out of a matchup it is losing and
   * sends out the right Pokémon for what it faces.
   */
  private stepStevenMon(m: Mon, foe: Mon | null, dt: number): void {
    const ai = stevenAi();
    if (m.casting || incapable(m)) return;
    const side = this.duelSideOf(m);
    if (side && this.stevenBag(m, side.side)) return;
    if (foe && this.stevenDodge(m, foe, ai)) return;
    if (!foe || foe.fainted || m.visual.scale < 1) {
      this.setMonWalking(m, false);
      return;
    }
    m.target = foe;
    if (side && this.stevenSwitch(m, foe, side.duel, side.side)) return;
    const plan = this.planMove(m, foe);
    const reach = plan >= 0 ? moveReach(move(m.moves[plan] as string)) : 4;
    this.holdRange(m, foe, reach, dt, { speed: CONFIG.duel.monSpeed * moveSpeed(m), stepEvery: 1.0, rush: false });
    if (foe.outAt !== undefined && this.time - foe.outAt < ai.grace) return;
    // An opening: the foe is committed to a move, or has just spent its dodge. Strike now.
    const opening = !!foe.casting || (foe.dodgeCd ?? 0) > 0.6;
    if (m.busy > (opening ? 0.2 : 0)) return;
    let slot = this.battle.chooseMove(m, foe, true);
    if (slot < 0) return;
    // Its big move (a long cooldown) is kept for an opening: while the foe can still dodge, a lesser
    // ready move goes first, to draw the dodge out.
    if (!opening && (move(m.moves[slot] as string).cooldown ?? 0) >= 4) {
      const keep = m.cooldowns[slot] ?? 0;
      m.cooldowns[slot] = 1;
      const other = this.battle.chooseMove(m, foe, true);
      m.cooldowns[slot] = keep;
      if (other >= 0) slot = other;
    }
    // Aimed where the foe is going (its last step's speed, a short way ahead).
    const vx = (foe.x - foe.px) / Math.max(dt, 1e-3);
    const vy = (foe.y - foe.py) / Math.max(dt, 1e-3);
    const dist = Math.hypot(foe.x - m.x, foe.y - m.y);
    const ahead = Math.min(ai.lead, dist * 0.07);
    const def = move(m.moves[slot] as string);
    const moving = Math.hypot(vx, vy) > 0.4 && def.shape !== 'single';
    const cast = moving
      ? this.battle.castToward(m, slot, foe.x + vx * ahead, foe.y + vy * ahead, moveReach(def) + 1, foe) || this.battle.castAt(m, slot, this.mons(), 7)
      : this.battle.castAt(m, slot, this.mons(), 7);
    if (cast) {
      const [lo, hi] = ai.busy as number[];
      m.busy = this.rng.range(lo ?? 0.35, hi ?? 0.55);
      this.stevenStruckAt.set(m.id, this.time);
    }
  }

  /** When each of Steven's Pokémon last attacked, and the telegraph each is reacting to (since when). */
  private stevenStruckAt = new Map<number, number>();
  private stevenSaw = new Map<number, { caster: number; at: number }>();

  /**
   * A dodge the way a player would: a telegraph it is standing in, seen for a reaction time, from a
   * hit worth dodging (a strong move, a super effective one, or any hit when it is low), with time
   * left to get clear. The dodge and its cooldown are the player's (startDodge, CONFIG.dodge).
   */
  private stevenDodge(m: Mon, foe: Mon, ai: ReturnType<typeof stevenAi>): boolean {
    let threat: { o: Mon; def: MoveDef; left: number } | null = null;
    for (const o of this.casters) {
      if (!o.casting || o === m || !this.battle.isEnemy(o, m)) continue;
      const def = move(o.casting.moveId);
      if (!areaContains(makeArea(def, o, o.casting.targetX, o.casting.targetY), m.x, m.y, hitPad(m.species))) continue;
      threat = { o, def, left: o.casting.t };
      break;
    }
    if (!threat) {
      this.stevenSaw.delete(m.id);
      return false;
    }
    const seen = this.stevenSaw.get(m.id);
    if (!seen || seen.caster !== threat.o.id) {
      this.stevenSaw.set(m.id, { caster: threat.o.id, at: this.time });
      return false;
    }
    if (m.dodge || (m.dodgeCd ?? 0) > 0) return false;
    if (this.time - seen.at < ai.react) return false;
    if (this.time - (this.stevenStruckAt.get(m.id) ?? -99) < ai.recover) return false;
    const eff = effectiveness(threat.def.type, m.species.types);
    const worth = threat.def.power >= 70 || eff >= 2 || m.hp < m.maxHp * 0.35;
    if (!worth || threat.def.category === 'status') return false;
    // Away from the foe's line, to whichever side keeps it on the field.
    const s = this.rng.chance(0.5) ? 1 : -1;
    this.startDodge(m, -(foe.y - m.y) * s, (foe.x - m.x) * s);
    this.stevenSaw.delete(m.id);
    return true;
  }

  /** The duel a battling Pokémon is out in, and its side. */
  private duelSideOf(m: Mon): { duel: Duel; side: DuelSide } | null {
    for (const d of this.duels) {
      if (d.state === 'over') continue;
      if (d.a.mon === m) return { duel: d, side: d.a };
      if (d.b.mon === m) return { duel: d, side: d.b };
    }
    return null;
  }

  /** How well `a`'s best damaging move hits `b` (type effectiveness, same-type bonus counted). */
  private bestHit(a: Mon, b: Mon): number {
    let best = 0;
    for (const id of a.moves) {
      const d = MOVES.get(id);
      if (!d || d.category === 'status' || d.power <= 0) continue;
      const stab = a.species.types.includes(d.type) ? 1.5 : 1;
      best = Math.max(best, effectiveness(d.type, b.types) * stab);
    }
    return best;
  }

  /**
   * Steven pulls a Pokémon out of a matchup it is losing (its best hit resisted, the foe's best
   * super effective) for one that does better, never his ace while others stand.
   */
  private stevenSwitch(m: Mon, foe: Mon, d: Duel, side: DuelSide): boolean {
    const ai = stevenAi();
    if (d.state !== 'fight' || this.time < (side.switchReadyAt ?? 0)) return false;
    const mine = this.bestHit(m, foe);
    const theirs = this.bestHit(foe, m);
    if (mine > 1 || theirs < 2) return false;
    const t = side.trainer;
    let pick = -1;
    let score = mine - theirs;
    t.party.forEach((c, i) => {
      if (c === m || c.fainted || c.captured || c.hp <= 0 || c.aceForm) return;
      const sc = this.bestHit(c, foe) - this.bestHit(foe, c);
      if (sc > score + 1) {
        score = sc;
        pick = i;
      }
    });
    if (pick < 0) return false;
    const name = t.party[pick]?.name ?? '';
    this.duelSwitch(d, side, pick);
    side.switchReadyAt = this.time + ai.switchCooldown;
    this.battle.events.push({ type: 'notice', text: `Steven: "${m.name}, come back! Go, ${name}!"`, seconds: 2 });
    return true;
  }

  /** Steven's bag: a Full Restore on a Pokémon (not his ace) low on HP. True when he used one. */
  private stevenBag(m: Mon, side: DuelSide): boolean {
    const ai = stevenAi();
    const st = this.steven;
    if (st.restoresLeft <= 0 || m.aceForm || m.hp > m.maxHp * ai.restoreAt || m.hp <= 0) return false;
    st.restoresLeft--;
    const back = m.maxHp - m.hp;
    m.hp = m.maxHp;
    this.battle.cureStatus(m);
    m.busy = Math.max(m.busy, 0.8);
    m.visual.flash = 0.8;
    this.battle.events.push({ type: 'text', mon: m, text: `+${back} HP` });
    this.battle.events.push({ type: 'notice', text: `Steven used a Full Restore on ${m.name}!`, seconds: 2 });
    void side;
    return true;
  }

  /**
   * One of Steven's Pokémon (src/sim/steven.ts). They battle like a legendary (stepLegendMon: strafing,
   * reading telegraphs, enraged when low). His ace, worn down to CONFIG.steven.transformAt of its HP,
   * changes into its limited form: it glows in its new types' colours, then heals to full, takes its
   * new form's stats (times transformStats) and grows (transformScale). Once.
   */
  private stepChampionMon(m: Mon, foe: Mon | null, dt: number): void {
    const c = stevenConfig();
    const af = m.aceForm;
    if (af && !af.done && !m.evolving && !m.fainted && m.hp > 0 && m.hp <= m.maxHp * c.transformAt) {
      af.done = true;
      this.battle.interrupt(m);
      m.target = null;
      m.moving = false;
      m.dodge = null;
      // Its new form's sheets load during the glow.
      const spr = this.sprites.get(af.to, !!m.shiny);
      void spr.ready.then(() => Promise.all(['Walk', 'Attack', 'Shoot'].map((a) => spr.ensureSheet(a, true))));
      m.evolving = { to: af.to, t: 0, swapped: false, form: true };
      m.busy = Math.max(m.busy, FORM_SECONDS);
      this.battle.events.push({ type: 'form-start', mon: m });
      return;
    }
    if (m.evolving?.form) {
      // Changing: it stands still and can not act.
      if (m.moving) this.setMonWalking(m, false);
      return;
    }
    this.stepStevenMon(m, foe, dt);
  }

  /** The limited form change lands (stepEvolutions): its new form's stats and moves, the same share of HP. */
  private finishFormChange(m: Mon): void {
    const c = stevenConfig();
    const k = c.transformStats;
    m.stats = { ...m.stats, atk: Math.round(m.stats.atk * k), def: Math.round(m.stats.def * k), spa: Math.round(m.stats.spa * k), spd: Math.round(m.stats.spd * k), spe: Math.round(m.stats.spe * k) };
    // It keeps the share of HP it had (no free heal: Steven's Pokémon play by the player's rules).
    const share = m.maxHp > 0 ? m.hp / m.maxHp : 1;
    m.maxHp = Math.round(m.stats.hp * k);
    m.hp = Math.max(1, Math.round(m.maxHp * share));
    m.stages = { atk: 0, def: 0, spe: 0 };
    m.legendPhase = 0;
    // The form's own moves, its signature move first (data/species.json: its learnset opens with it).
    const sp = SPECIES.get(m.dex);
    if (sp) m.moves = movesAt(sp, m.level);
    m.cooldowns = m.moves.map(() => 0);
  }

  /**
   * Sends out party member `index` (or the first able one) for a side of a battle: thrown in a
   * Poké Ball to where the player aimed (side.aimAt, at most duel.throwRadius tiles from them) or a
   * random spot in that range, and it comes out where the ball lands (landSendOut). Nobody can camp
   * one spot. `instant`: out at once where it stands (a legendary that is already out).
   */
  private sendOut(duel: Duel, side: DuelSide, index = -1, instant = false): boolean {
    const t = side.trainer;
    if (side.throwing) return true;
    let i = index >= 0 ? index : t.party.findIndex((m) => !m.fainted && !m.captured);
    // Steven sends out the Pokémon that does best against what he faces (never his ace while others stand).
    const foe = (duel.a === side ? duel.b : duel.a).mon;
    if (index < 0 && t.champion && foe && !foe.fainted) {
      let best = -Infinity;
      t.party.forEach((c, k) => {
        if (c.fainted || c.captured || c.hp <= 0 || c.aceForm) return;
        const sc = this.bestHit(c, foe) - this.bestHit(foe, c);
        if (sc > best) {
          best = sc;
          i = k;
        }
      });
    }
    const m = t.party[i];
    if (!m || m.fainted || m.captured) return false;
    t.party.splice(i, 1);
    t.party.unshift(m);
    const c = CONFIG.duel as typeof CONFIG.duel & { throwRadius?: number; throwSpeed?: number };
    if (instant) {
      this.popOut(duel, side, m, m.x, m.y);
      return true;
    }
    const to = this.sendOutSpot(duel, side, side.aimAt ?? null);
    side.aimAt = null;
    side.throwing = true;
    side.awaitingPick = false;
    side.nextAt = Infinity;
    const th = newThrow(t, { x: t.x, y: t.y }, to, 'poke-ball');
    th.flight = Math.max(0.3, Math.hypot(to.x - t.x, to.y - t.y) / (c.throwSpeed ?? 12));
    th.sendOut = { duelId: duel.id, mon: m };
    this.throws.push(th);
    this.battle.events.push({ type: 'duel-throw', duel, mon: m, trainer: t });
    return true;
  }

  /** The send-out ball landed: its Pokémon comes out there (unless the battle ended meanwhile). */
  private landSendOut(th: Throw): void {
    const so = th.sendOut;
    if (!so) return;
    const d = this.duels.find((x) => x.id === so.duelId);
    const side = d ? (d.a.trainer === th.thrower ? d.a : d.b.trainer === th.thrower ? d.b : null) : null;
    if (side) side.throwing = false;
    const m = so.mon;
    if (!d || !side || d.state === 'over' || side.mon || m.fainted || m.captured || !side.trainer.party.includes(m)) {
      // The one thrown can't come out after all: the next one goes (the side would otherwise wait for good).
      if (side && !side.mon) side.nextAt = this.time;
      return;
    }
    this.popOut(d, side, m, th.targetX, th.targetY);
  }

  /**
   * Where a send-out lands: the aimed point (or a random one) at most duel.throwRadius tiles from
   * the trainer, inside the battle, on ground a Pokémon can stand on (pulled back toward the
   * trainer until it is).
   */
  sendOutSpot(duel: Duel, side: DuelSide, aim: { x: number; y: number } | null): { x: number; y: number } {
    const c = CONFIG.duel as typeof CONFIG.duel & { throwRadius?: number };
    const R = c.throwRadius ?? 6;
    const t = side.trainer;
    let x: number;
    let y: number;
    if (aim) {
      x = aim.x;
      y = aim.y;
    } else {
      // A random spot, mostly toward the opponent (a ball thrown behind you looks odd).
      const a = Math.atan2(side.fy, side.fx) + this.rng.range(-1.2, 1.2);
      const r = this.rng.range(1.5, R);
      x = t.x + Math.cos(a) * r;
      y = t.y + Math.sin(a) * r;
    }
    const dx = x - t.x;
    const dy = y - t.y;
    const d = Math.hypot(dx, dy);
    if (d > R) {
      x = t.x + (dx / d) * R;
      y = t.y + (dy / d) * R;
    }
    // Inside the battle area.
    if (duel.bounds) {
      const b = duel.bounds;
      x = Math.max(b.x0 + 0.6, Math.min(b.x1 - 0.6, x));
      y = Math.max(b.y0 + 0.6, Math.min(b.y1 - 0.6, y));
    } else {
      const ar = CONFIG.duel.arenaRadius - 1;
      const ex = x - duel.cx;
      const ey = y - duel.cy;
      const e = Math.hypot(ex, ey);
      if (e > ar) {
        x = duel.cx + (ex / e) * ar;
        y = duel.cy + (ey / e) * ar;
      }
    }
    // Water or a wall: back toward the trainer until it can stand.
    for (let k = 0; k <= 10; k++) {
      const f = 1 - k / 10;
      const px = t.x + (x - t.x) * f;
      const py = t.y + (y - t.y) * f;
      if (canStand(this.ground, px, py, 0.22)) return { x: px, y: py };
    }
    return { x: side.spotX, y: side.spotY };
  }

  /** A Pokémon comes out of its ball at (x, y) for a side of a battle. */
  private popOut(duel: Duel, side: DuelSide, m: Mon, x: number, y: number): void {
    side.throwing = false;
    m.stowed = false;
    m.duelId = duel.id;
    m.behavior = 'aggressive';
    m.x = m.px = x;
    m.y = m.py = y;
    m.dir = dirFromVector(side.fx, side.fy, m.dir);
    m.anim.dir = m.dir;
    m.anim.play('Idle', { restart: true });
    this.battle.interrupt(m);
    m.busy = 0.6;
    m.visual.scale = 0.15;
    m.visual.flash = 1;
    m.outAt = this.time;
    side.mon = m;
    side.awaitingPick = false;
    side.nextAt = Infinity;
    this.battle.events.push({ type: 'duel-send', duel, mon: m, trainer: side.trainer });
  }

  /** Where the player's next send-out in this battle should land (a battle's opening; picks carry their own). */
  duelAim(at: { x: number; y: number }): void {
    const duel = this.playerDuel;
    if (!duel || duel.state === 'over' || !Number.isFinite(at.x) || !Number.isFinite(at.y)) return;
    const side = duel.a.trainer === this.player ? duel.a : duel.b;
    if (side.mon || side.throwing) return;
    side.aimAt = { x: at.x, y: at.y };
  }

  /**
   * The player chooses who goes out next after a knockout (or switches mid-battle), and where to
   * throw it (`at`, a point on the ground; clamped to duel.throwRadius from them). No point: random.
   */
  duelPick(index: number, at: { x: number; y: number } | null = null): string {
    const duel = this.playerDuel;
    if (!duel || duel.state === 'over') return '';
    const side = duel.a.trainer === this.player ? duel.a : duel.b;
    if (side.throwing) return '';
    side.aimAt = at && Number.isFinite(at.x) && Number.isFinite(at.y) ? { x: at.x, y: at.y } : null;
    if (!side.awaitingPick) return this.duelSwitch(duel, side, index);
    const m = this.player.party[index];
    if (!m || m.fainted || m.captured) return m ? `${m.name} can't battle` : '';
    this.sendOut(duel, side, index);
    return `Go, ${m.name}!`;
  }

  /**
   * Switching mid-battle, as in the games: the Pokémon out comes back, and after a short gap with
   * nobody out (duel.switchGap) the chosen one goes out. Once every duel.switchCooldown seconds.
   */
  private duelSwitch(duel: Duel, side: DuelSide, index: number): string {
    const c = CONFIG.duel as typeof CONFIG.duel & { switchCooldown?: number; switchGap?: number };
    const out = side.mon;
    const t = side.trainer;
    const m = t.party[index];
    if (!out || duel.state !== 'fight' || !m || m === out) return '';
    if (m.fainted || m.captured) return `${m.name} can't battle`;
    const ready = side.switchReadyAt ?? 0;
    if (this.time < ready) return `You can switch again in ${Math.ceil(ready - this.time)} s`;
    this.battle.interrupt(out);
    out.stowed = true;
    out.duelId = undefined;
    out.target = null;
    out.moving = false;
    side.mon = null;
    side.awaitingPick = false;
    // The chosen one first in the party: it is who comes out when the gap is up.
    t.party.splice(index, 1);
    t.party.unshift(m);
    side.nextAt = this.time + (c.switchGap ?? 1.2);
    side.switchReadyAt = this.time + (c.switchCooldown ?? 15);
    this.battle.events.push({ type: 'duel-recall', duel, mon: out, trainer: t });
    return `${out.name}, come back! Go, ${m.name}!`;
  }

  private stepDuels(dt: number): void {
    this.stepShields();
    this.findDuels();
    for (let i = this.duels.length - 1; i >= 0; i--) {
      const d = this.duels[i] as Duel;
      d.t += dt;
      if (d.state === 'over') {
        if (d.t >= CONFIG.duel.endSeconds) this.duels.splice(i, 1);
        continue;
      }
      this.stepDuel(d, dt);
    }
  }

  private stepDuel(d: Duel, dt: number): void {
    const c = CONFIG.duel;
    const sides = [d.a, d.b];
    for (const s of sides) {
      const t = s.trainer;
      // A side whose trainer left the field (the champion withdrawing) loses.
      if (!t.alive) return this.endDuel(d, (s === d.a ? d.b : d.a).trainer);
      // Trainers walk to their spots and stand facing each other.
      const dx = s.spotX - t.x;
      const dy = s.spotY - t.y;
      const dist = Math.hypot(dx, dy);
      let moved = 0;
      if (dist > 0.05) {
        const step = Math.min(dist, CONFIG.trainers.speed * dt);
        moved = tryMove(this.ground, t, (dx / dist) * step, (dy / dist) * step, CONFIG.player.radius);
        t.dir = dirFromVector(dx, dy, t.dir);
        if (moved < step * 0.2) {
          s.spotX = t.x;
          s.spotY = t.y;
        }
      } else {
        const o = s === d.a ? d.b : d.a;
        t.dir = dirFromVector(o.trainer.x - t.x, o.trainer.y - t.y, t.dir);
      }
      this.afterTrainerMove(t, moved);
      // Knocked out: the next Pokémon, or the end of the battle.
      if (s.mon && s.mon.fainted && !this.battle.fainting.some((f) => f.mon === s.mon)) {
        s.mon.duelId = undefined;
        s.mon = null;
        if (!this.canBattle(t)) {
          const o = s === d.a ? d.b : d.a;
          // Both teams out at the same moment (a trade of last knockouts): nobody wins.
          return this.endDuel(d, this.canBattle(o.trainer) || o.trainer.legendBout ? o.trainer : null);
        }
        // A player picks who comes next; a rival takes a moment. Either way, once the time is
        // up the first one able in party order comes out (a battle never waits on a pick).
        if (t.isPlayer) s.awaitingPick = true;
        s.nextAt = this.time + (t.isPlayer ? c.playerPickSeconds : c.aiPickSeconds);
      }
      if (!s.mon && this.time >= s.nextAt && !this.sendOut(d, s) && !this.canBattle(t)) {
        // Nobody left to send (the last able one was released or taken meanwhile).
        const o = s === d.a ? d.b : d.a;
        return this.endDuel(d, this.canBattle(o.trainer) || o.trainer.legendBout ? o.trainer : null);
      }
      const m = s.mon;
      if (m && m.visual.scale < 1) m.visual.scale = Math.min(1, m.visual.scale + dt * 3.5);
      if (m && m.visual.flash > 0) m.visual.flash = Math.max(0, m.visual.flash - dt * 2.5);
    }
    if (d.state === 'fight' && this.stalemate(d, dt)) return;
    if (d.state === 'intro' && d.a.mon && d.b.mon) {
      d.state = 'fight';
      d.t = 0;
    }
    for (const s of sides) {
      const m = s.mon;
      // Inside a ball (a legendary being caught): it does nothing until the ball opens or clicks.
      if (!m || m.fainted || m.captured) continue;
      const foe = (s === d.a ? d.b : d.a).mon;
      if (s.trainer.isPlayer) this.withSeat(s.trainer, () => this.stepDuelPlayerMon(m, dt));
      else if (s.trainer.legendBout) this.withSeat((s === d.a ? d.b : d.a).trainer, () => this.stepLegendMon(m, foe, dt));
      else if (s.trainer.champion) this.withSeat((s === d.a ? d.b : d.a).trainer, () => this.stepChampionMon(m, foe, dt));
      else {
        this.stepDuelAiMon(m, foe, dt);
        if (!s.trainer.challenger && !s.trainer.visitor) duelHands(this, s.trainer, m, dt);
      }
      // The battle stays in its ring (the final battle: on the crystal's field).
      if (d.bounds) {
        const b = d.bounds;
        const pad = 0.4;
        const nx = Math.min(b.x1 - pad, Math.max(b.x0 + pad, m.x));
        const ny = Math.min(b.y1 - pad, Math.max(b.y0 + pad, m.y));
        if ((nx !== m.x || ny !== m.y) && canStand(this.ground, nx, ny, 0.22)) {
          m.x = nx;
          m.y = ny;
        }
        continue;
      }
      const r = Math.hypot(m.x - d.cx, m.y - d.cy);
      if (r > c.arenaRadius) {
        const k = c.arenaRadius / r;
        const nx = d.cx + (m.x - d.cx) * k;
        const ny = d.cy + (m.y - d.cy) * k;
        if (canStand(this.ground, nx, ny, 0.22)) {
          m.x = nx;
          m.y = ny;
        }
      }
    }
  }

  /** How fast a trainer walks here (slower on a ladder, faster riding or flying). */
  trainerSpeed(p: Trainer): number {
    const climbing = this.ground.onLadder?.(Math.floor(p.x), Math.floor(p.y)) ?? false;
    const ride = p.mount ? (p.mount.fly ? CONFIG.riding.flySpeed : CONFIG.riding.rideSpeed) : 1;
    return CONFIG.player.speedTilesPerSec * (climbing ? 0.6 : 1) * ride;
  }

  /**
   * One step of a trainer walking with the movement keys (mx, my). Shared by the match and by an
   * online player's browser, which walks its own trainer ahead of the server (src/net/mirror.ts).
   */
  walkTrainer(p: Trainer, mx: number, my: number, dt: number): number {
    const speed = this.trainerSpeed(p);
    // Walking up or down at a ladder lines the player up with it, so the one-tile gap is easy to take.
    if (this.ground.onLadder && Math.abs(my) >= Math.abs(mx)) {
      const ahead = Math.floor(p.y + Math.sign(my) * 0.8);
      for (const dx of [0, -1, 1]) {
        const tx = Math.floor(p.x) + dx;
        if (this.ground.onLadder(tx, ahead) || this.ground.onLadder(tx, Math.floor(p.y))) {
          const off = tx + 0.5 - p.x;
          if (Math.abs(off) > 0.02) tryMove(this.ground, p, Math.sign(off) * Math.min(Math.abs(off), speed * dt), 0, CONFIG.player.radius);
          break;
        }
      }
    }
    const moved = tryMove(p.mount?.fly ? this.flyGround() : this.ground, p, mx * speed * dt, my * speed * dt, CONFIG.player.radius);
    p.dir = dirFromVector(mx, my, p.dir);
    return moved;
  }

  /** One step of a Pokémon the player steers (Pokémon mode or a battle). Shared with the browser like walkTrainer. */
  walkSteered(m: Mon, mx: number, my: number, dt: number): number {
    // Firing a beam: it can still walk, at battle.channel.walkSpeed, and keeps facing along the beam.
    const beam = !!m.channel;
    const speed = CONFIG.duel.monSpeed * moveSpeed(m) * (beam ? CONFIG.battle.channel.walkSpeed : 1);
    const moved = tryMove(this.ground, m, mx * speed * dt, my * speed * dt, 0.22);
    if (!beam) m.dir = dirFromVector(mx, my, m.dir);
    return moved;
  }

  /** The player's Pokémon follows the movement keys; 1-4 cast as usual. */
  private stepDuelPlayerMon(m: Mon, dt: number): void {
    if (m.channel && !incapable(m)) {
      // Mid-beam: walk (slower) without leaving the beam's pose.
      if (this.moveX !== 0 || this.moveY !== 0) this.walkSteered(m, this.moveX, this.moveY, dt);
      return;
    }
    if (m.casting || incapable(m)) {
      if (m.moving) {
        m.moving = false;
        m.anim.play('Idle');
      }
      return;
    }
    const mx = this.moveX;
    const my = this.moveY;
    if (mx === 0 && my === 0) {
      if (m.moving) {
        m.moving = false;
        m.anim.play('Idle');
      }
      return;
    }
    const moved = this.walkSteered(m, mx, my, dt);
    setWalking(m, moved > 1e-4);
  }

  /**
   * A rival's Pokémon in a trainer battle. It settles on its next move (the best one ready, or the
   * one coming off cooldown soonest), gets within that move's reach and no closer than it needs,
   * then holds its ground facing its foe with a side-step now and then (holdRange). It strikes when
   * the move is ready and the foe in reach, and dashes out of a telegraph it is standing in.
   */
  private stepDuelAiMon(m: Mon, foe: Mon | null, dt: number): void {
    if (m.casting || incapable(m)) return;
    // Standing in the player's telegraph: sometimes dash out of it sideways.
    if (foe && !m.dodge && (m.dodgeCd ?? 0) <= 0 && this.inHostileTelegraph(m)) {
      if (this.rng.chance(CONFIG.dodge.aiChance)) {
        const side = this.rng.chance(0.5) ? 1 : -1;
        this.startDodge(m, -(foe.y - m.y) * side, (foe.x - m.x) * side);
        return;
      }
      m.dodgeCd = 1;
    }
    if (!foe || foe.fainted || m.visual.scale < 1) {
      this.setMonWalking(m, false);
      return;
    }
    m.target = foe;
    const slot = this.planMove(m, foe);
    const reach = slot >= 0 ? moveReach(move(m.moves[slot] as string)) : 3.5;
    const inReach = this.holdRange(m, foe, reach, dt, { speed: CONFIG.duel.monSpeed * 0.8 * moveSpeed(m), stepEvery: 2.6 });
    // A computer trainer's Pokémon: the move fires once it would land (in reach, a clear line), after
    // a player's reaction time. The challenger and visitors keep their own pace.
    const trainer = m.owner && !m.owner.challenger && !m.owner.visitor && !m.owner.isPlayer;
    if (trainer) {
      // Not on a Pokémon that has only just come out (it gets a moment to land and move first).
      const grace = (CONFIG.duel as typeof CONFIG.duel & { sendOutGrace?: number }).sendOutGrace ?? 1.5;
      if (foe.outAt !== undefined && this.time - foe.outAt < grace) return;
      // The best ready move that lands from here, fired as soon as it is ready (it keeps closing in
      // on the move it is working towards meanwhile).
      const now = m.busy <= 0 ? this.battle.chooseMove(m, foe, true) : -1;
      if (now >= 0 && this.battle.castAt(m, now, this.mons(), 6)) m.busy = this.rng.range(0.2, 0.4);
      return;
    }
    const ready = slot >= 0 && (m.cooldowns[slot] ?? 0) <= 0;
    if (ready && m.busy <= 0 && inReach) {
      m.busy = this.rng.range(0.45, 1.0);
      this.battle.castAt(m, slot, this.mons(), 6);
    }
  }

  /** The move a battling AI Pokémon is working towards: the best one ready, else the one ready soonest. */
  private planMove(m: Mon, foe: Mon): number {
    const ready = this.battle.chooseMove(m, foe);
    if (ready >= 0) return ready;
    let best = -1;
    m.moves.forEach((id, i) => {
      if (move(id).category === 'status' && !move(id).stages) return;
      if (best < 0 || (m.cooldowns[i] ?? 0) < (m.cooldowns[best] ?? 0)) best = i;
    });
    return best;
  }

  /**
   * Keeps a battling Pokémon at a distance it can strike from with a move of `reach` tiles: it
   * closes in when out of reach, backs off when crowding its foe, and otherwise stands its ground
   * facing it, taking a short side-step every `stepEvery` seconds or so (so it isn't a statue, and
   * never runs rings round the foe). Returns whether the foe is in reach.
   */
  private holdRange(m: Mon, foe: Mon, reach: number, dt: number, o: { speed: number; stepEvery: number; rush?: boolean }): boolean {
    const dx = foe.x - m.x;
    const dy = foe.y - m.y;
    const d = Math.hypot(dx, dy) || 1;
    const bodies = bodyRadius(m.species) + bodyRadius(foe.species);
    const far = Math.max(bodies + 0.6, reach * 0.85);
    // Ring moves and lunges want to be close; anything aimed is happier with a little room.
    const near = Math.min(far - 0.5, Math.max(bodies + 0.4, reach * 0.45));
    let vx = 0;
    let vy = 0;
    let pace = 1;
    const closing = d > (o.rush ? bodies + 0.8 : far);
    let pathing = false;
    if (closing) {
      vx = dx / d;
      vy = dy / d;
      // Something in the way (a tree, a rock, a building, a pond): follow the map's path round it
      // instead of pushing straight at the foe, which left battlers wedged behind obstacles.
      if (!this.nav.clearLine(m.x, m.y, foe.x, foe.y)) {
        const step = this.nav.dir(m.x, m.y, foe.x, foe.y);
        if (step) {
          vx = step.x;
          vy = step.y;
          pathing = true;
        }
      }
      m.sidestep = null;
    } else if (d < near && !o.rush) {
      vx = -dx / d;
      vy = -dy / d;
      pace = 0.7;
      m.sidestep = null;
    } else if (m.sidestep && m.sidestep.t > 0) {
      m.sidestep.t -= dt;
      vx = (-dy / d) * m.sidestep.side;
      vy = (dx / d) * m.sidestep.side;
      pace = 0.6;
    } else {
      m.sidestep = null;
      m.sidestepIn = (m.sidestepIn ?? this.rng.range(0.5, o.stepEvery)) - dt;
      if (m.sidestepIn <= 0) {
        m.sidestep = { t: this.rng.range(0.3, 0.6), side: this.rng.chance(0.5) ? 1 : -1 };
        m.sidestepIn = this.rng.range(o.stepEvery * 0.6, o.stepEvery * 1.4);
      }
    }
    const want = o.speed * pace * dt;
    // On a path: slide along walls toward the next tile (moveAround's own step-round would fight the path).
    if (pathing) m.detourT = 0;
    const moved = !(vx || vy) ? 0 : pathing ? tryMove(this.ground, m, vx * want, vy * want, 0.22) : moveAround(this.ground, m, vx * want, vy * want, 0.22, dt);
    // Still wedged while trying to close in (a corner the path can't see at body size): after a
    // moment it hops to open ground a step toward its foe, so a battle never stalls on a rock.
    // Progress is getting nearer the foe (sliding to and fro along a wall moves it but gets nowhere).
    const after = Math.hypot(foe.x - m.x, foe.y - m.y);
    if (closing && after > d - want * 0.25) m.stuckT = (m.stuckT ?? 0) + dt;
    else m.stuckT = 0;
    if ((m.stuckT ?? 0) > 1.5) {
      m.stuckT = 0;
      m.detourT = 0;
      this.hopToward(m, foe);
    }
    this.setMonWalking(m, moved > 1e-4);
    m.dir = dirFromVector(dx, dy, m.dir);
    return d <= reach;
  }

  /**
   * Puts a wedged battler a couple of tiles further along the map's path to `to` (tile centres the
   * path itself walks through, so never through a wall, across water or off a ledge).
   */
  private hopToward(m: Mon, to: { x: number; y: number }): void {
    let at = { x: m.x, y: m.y };
    let moved = false;
    for (let k = 0; k < 2; k++) {
      const next = this.nav.nextTile(at.x, at.y, to.x, to.y);
      if (!next) break;
      const c = { x: next.x + 0.5, y: next.y + 0.5 };
      if (!canStand(this.ground, c.x, c.y, 0.25)) break;
      at = c;
      moved = true;
    }
    if (!moved) return;
    m.x = m.px = at.x;
    m.y = m.py = at.y;
  }


  /** Walk or Idle for a battling Pokémon, without restarting the animation every frame. */
  private setMonWalking(m: Mon, walking: boolean): void {
    setWalking(m, walking);
  }

  /** The battle is over: the winner's party comes back out round its trainer. */
  /** The final showdown: seconds until the last two are called to the crystal's arena (null until there are two). */
  private finalCountdown: number | null = null;
  finalStarted = false;
  /** How fast the storm closes in (private lobbies and events can change it). */
  stormSpeed = 1;
  /** Shiny odds multiplier (an online event). */
  shinyBoost = 1;

  /**
   * When only two trainers are left in the match, both are called to the battlefield round the
   * Shadow Crystal: after a short warning they are brought there, their teams restored, and they
   * battle one-on-one. The winner takes the match.
   */
  private stepFinalShowdown(dt: number): void {
    const arena = this.ground.features?.finalArena;
    if (!arena || this.finalStarted || this.over) return;
    const left = this.allTrainers.filter((t) => t.alive && !t.challenger && !t.visitor);
    if (left.length !== 2 || sameTeam(left[0] as Trainer, left[1] as Trainer)) return;
    const [a, b] = left as [Trainer, Trainer];
    if (this.finalCountdown === null) {
      this.finalCountdown = 5;
      this.battle.events.push({ type: 'notice', text: 'Final two! The Shadow Crystal calls you both to its arena', seconds: 4 });
      return;
    }
    // Let a battle between the two (or anything else) finish first.
    if (a.duelId || b.duelId) return;
    this.finalCountdown -= dt;
    if (this.finalCountdown > 0) return;
    this.finalStarted = true;
    if (this.controlled) this.releaseControl();
    const cy = (arena.y0 + arena.y1) / 2;
    const spots = [{ x: arena.x0 + 1, y: cy }, { x: arena.x1 - 1, y: cy }];
    // Everyone walks in with the levels they earned (no catch-up boost for a team that fell behind).
    for (const [i, t] of [a, b].entries()) {
      const s = spots[i] as { x: number; y: number };
      t.x = t.px = s.x;
      t.y = t.py = s.y;
      t.aiTarget = null;
      for (const m of t.party) {
        if (m.captured) continue;
        if (isRoaming(m)) m.behavior = 'guard';
        m.recall = false;
        m.fainted = false;
        m.hp = m.maxHp;
        this.battle.cureStatus(m);
        m.drowsy = 0;
        m.x = m.px = s.x;
        m.y = m.py = s.y;
      }
    }
    // No wild Pokémon in the way.
    for (const w of this.wilds) if (!w.npc && inArena(arena, w.x, w.y, 2)) {
      w.x = w.homeX = w.targetX = arena.x0 - 4;
      w.y = w.homeY = w.targetY = arena.y0 - 4;
    }
    this.startDuel(a, b, spots[0], spots[1]);
    this.battle.events.push({ type: 'notice', text: `Final showdown: ${a.name} vs ${b.name}! Both teams are restored`, seconds: 4 });
  }

  /** Alphas spawned so far this match (CONFIG.wild.alphaPerMatch caps them). */
  alphasSpawned = 0;

  /**
   * A trainer battle's ring is closed to everyone else: other trainers and their Pokémon that walk
   * into it are held at its edge (wild Pokémon still wander as they like).
   */
  private keepOutOfBattles(): void {
    const R = CONFIG.duel.arenaRadius;
    for (const d of this.duels) {
      if (d.state === 'over' || d.bounds) continue;
      const inside = (t: Trainer | null | undefined) => !!t && t.duelId === d.id;
      const push = (o: { x: number; y: number; px?: number; py?: number }, pad: number) => {
        const dx = o.x - d.cx;
        const dy = o.y - d.cy;
        const r = Math.hypot(dx, dy);
        if (r >= R + pad) return;
        const k = r > 0.001 ? (R + pad) / r : 0;
        const nx = r > 0.001 ? d.cx + dx * k : d.cx + R + pad;
        const ny = r > 0.001 ? d.cy + dy * k : d.cy;
        if (!canStand(this.ground, nx, ny, 0.22)) return;
        o.x = nx;
        o.y = ny;
      };
      for (const t of this.allTrainers) {
        if (!t.alive || inside(t) || t.visitor || t.mount?.fly) continue;
        push(t, CONFIG.player.radius);
        for (const m of t.party) if (!m.stowed && !m.fainted && !m.captured && !m.duelId) push(m, 0.3);
      }
    }
  }

  /** The darkness stands still (the last two are battling at the crystal): no pulses, no collapse, no Darkrai. */
  darknessHeld = false;

  /**
   * The last two trainers have started battling each other: the battle moves to the crystal, so
   * neither falls to the darkness mid-battle. Both are brought there with the Pokémon they have
   * (no healing), their Pokémon go back in their balls and come out again after the screen's
   * Final Battle intro. The darkness stops where it is (nothing is dark round the crystal), and
   * if the crystal had not shattered yet it never does (no Darkrai, no Master Ball); a Darkrai
   * already out fades away.
   */
  private stepFinalBattle(): void {
    if (this.finalStarted || this.over) return;
    const left = this.allTrainers.filter((t) => t.alive && !t.challenger && !t.visitor && !t.legendBout);
    if (left.length !== 2 || sameTeam(left[0] as Trainer, left[1] as Trainer)) return;
    const [a, b] = left as [Trainer, Trainer];
    if (!a.duelId || a.duelId !== b.duelId) return;
    const d = this.duels.find((x) => x.id === a.duelId);
    if (!d || d.state === 'over') return;
    this.finalStarted = true;
    this.darknessHeld = true;
    if (this.controlled) this.releaseControl();
    const fb = (CONFIG.duel as typeof CONFIG.duel & { finalBattle?: { gap: number; introSeconds: number; clearRadius: number; frontOfCrystal: number } }).finalBattle ?? { gap: 6, introSeconds: 3.5, clearRadius: 9, frontOfCrystal: 3 };
    // The trainers stand at the two ends of the crystal's field (west and east), level with its
    // middle (frontOfCrystal tiles lower or higher if set); the field is the battle area.
    const spotNear = (x: number, y: number) => (canStand(this.ground, x, y, CONFIG.player.radius) ? { x, y } : this.nearestStand(x, y));
    const field = this.ground.features?.finalArena;
    const fy = field ? (field.y0 + field.y1 + 1) / 2 + fb.frontOfCrystal : this.centerY + 2.5;
    const sa = field ? spotNear(field.x0 + 1.5, fy) : spotNear(this.centerX - fb.gap / 2, fy);
    const sb = field ? spotNear(field.x1 - 0.5, fy) : spotNear(this.centerX + fb.gap / 2, fy);
    if (field) d.bounds = { x0: field.x0, y0: field.y0, x1: field.x1 + 1, y1: field.y1 + 1 };
    for (const [side, spot, other] of [[d.a, sa, sb], [d.b, sb, sa]] as const) {
      const t = side.trainer;
      t.x = t.px = side.spotX = spot.x;
      t.y = t.py = side.spotY = spot.y;
      const n = Math.hypot(other.x - spot.x, other.y - spot.y) || 1;
      side.fx = (other.x - spot.x) / n;
      side.fy = (other.y - spot.y) / n;
      t.dir = dirFromVector(side.fx, side.fy, t.dir);
      t.aiTarget = null;
      if (t.mount) this.dismount(t, true);
      for (const m of t.party) {
        if (m.captured) continue;
        if (!m.fainted) {
          m.stowed = true;
          m.duelId = undefined;
          this.battle.interrupt(m);
          m.target = null;
          m.moving = false;
        }
        m.x = m.px = spot.x;
        m.y = m.py = spot.y;
      }
      side.mon = null;
      side.awaitingPick = false;
      side.nextAt = this.time + fb.introSeconds;
    }
    d.cx = (sa.x + sb.x) / 2;
    d.cy = (sa.y + sb.y) / 2;
    d.state = 'intro';
    d.t = 0;
    d.quietHp = undefined;
    d.quietT = 0;
    // Nothing else in the way: wild Pokémon round the crystal are moved off, and Darkrai leaves.
    for (const w of this.wilds) {
      if (w.npc || w.boss || Math.hypot(w.x - this.centerX, w.y - this.centerY) > fb.clearRadius) continue;
      const out = this.nearestStand(this.centerX + (w.x >= this.centerX ? 1 : -1) * (fb.clearRadius + 3), w.y);
      w.x = w.px = w.homeX = w.targetX = out.x;
      w.y = w.py = w.homeY = w.targetY = out.y;
      w.target = null;
    }
    if (this.darkrai && !this.darkrai.fainted) {
      const dk = this.darkrai;
      this.battle.interrupt(dk);
      dk.visual.alpha = 0;
      dk.fainted = true;
      dk.hp = 0;
      this.darkrai = null;
    }
    // The darkness holds where it is, and the crystal's surroundings are light.
    const dn = this.darkness;
    dn.radius = dn.targetRadius = Math.max(Number.isFinite(dn.radius) ? dn.radius : Infinity, fb.clearRadius + 4);
    this.battle.events.push({ type: 'final-battle', a: d.a.trainer.name, b: d.b.trainer.name, aId: d.a.trainer.id, bId: d.b.trainer.id });
    this.battle.events.push({ type: 'notice', text: `Final battle: ${a.name} vs ${b.name}! The Shadow Crystal holds back the darkness`, seconds: 4 });
  }

  /**
   * Two Pokémon that can not hurt each other (two Ghosts with only Normal moves, a Ground move
   * against a Flying type...) would battle forever: after `stalemateSeconds` with neither losing
   * HP, both trainers recall and send out their next Pokémon; a side with no one else keeps its
   * own, and if neither has anyone else the battle is called off. True when the battle ended.
   */
  private stalemate(d: Duel, dt: number): boolean {
    const a = d.a.mon;
    const b = d.b.mon;
    if (!a || !b) return false;
    const hp = a.hp + b.hp + a.maxHp * 1e-6 * a.id + b.maxHp * 1e-6 * b.id;
    if (d.quietHp === undefined || Math.abs(hp - d.quietHp) > 1e-9) {
      d.quietHp = hp;
      d.quietT = 0;
      return false;
    }
    d.quietT = (d.quietT ?? 0) + dt;
    if (d.quietT < ((CONFIG.duel as typeof CONFIG.duel & { stalemateSeconds?: number }).stalemateSeconds ?? 20)) return false;
    d.quietT = 0;
    d.quietHp = undefined;
    let swapped = false;
    for (const side of [d.a, d.b]) {
      const out = side.mon;
      const t = side.trainer;
      const next = t.party.findIndex((m) => m !== out && !m.fainted && !m.captured);
      if (!out || next < 0) continue;
      out.stowed = true;
      out.duelId = undefined;
      this.battle.interrupt(out);
      side.mon = null;
      this.sendOut(d, side, next);
      swapped = true;
    }
    const names = `${d.a.trainer.name} and ${d.b.trainer.name}`;
    for (const t of [d.a.trainer, d.b.trainer]) {
      this.withSeat(t, () => this.battle.events.push({ type: 'notice', text: swapped ? `Neither Pokémon can land a hit: ${names} send out another!` : 'Neither Pokémon can land a hit: the battle is called off', seconds: 3 }));
    }
    if (swapped) return false;
    // The final battle can't just stop: the team with more of its HP left takes it.
    if (this.darknessHeld) {
      const left = (t: Trainer) => t.party.filter((m) => !m.captured && !m.fainted).reduce((n, m) => n + m.hp / Math.max(1, m.maxHp), 0);
      const la = left(d.a.trainer);
      const lb = left(d.b.trainer);
      if (la !== lb) {
        const w = la > lb ? d.a : d.b;
        const l = w === d.a ? d.b : d.a;
        for (const m of l.trainer.party) if (!m.captured) { m.hp = 0; m.fainted = true; }
        this.endDuel(d, w.trainer);
        return true;
      }
    }
    this.endDuel(d, null);
    return true;
  }

  /** Ends a trainer battle. `winner` null: both sides ran out at once, nobody won. */
  private endDuel(d: Duel, winner: Trainer | null): void {
    if (d.state === 'over') return;
    d.state = 'over';
    d.t = 0;
    d.winner = winner;
    for (const s of [d.a, d.b]) {
      const t = s.trainer;
      t.duelId = undefined;
      t.duelReadyAt = this.time + CONFIG.duel.cooldownSeconds;
      // Out of a battle the darkness closed over: the full time to get back to the light.
      t.stormT = 0;
      for (const m of t.party) {
        m.duelId = undefined;
        m.stowed = false;
        m.visual.scale = 1;
      }
      if (t === winner) {
        // Everyone comes back out round the trainer; the one who won stays where it stood.
        const out = s.mon;
        const keep = out ? { x: out.x, y: out.y } : null;
        this.placeParty(t);
        if (out && keep) {
          out.x = out.px = keep.x;
          out.y = out.py = keep.y;
        }
      }
      s.mon = null;
      s.awaitingPick = false;
    }
    this.battle.events.push({ type: 'duel-end', duel: d, winner });
    // A legend bout the legend did not win (knocked out, or called off): the legend and its stand-in host go.
    for (const s of [d.a, d.b]) {
      const host = s.trainer;
      if (!host.legendBout || host === winner) continue;
      for (const L of host.party) {
        if (!L.fainted && !L.captured) L.captured = true;
        this.visitors.legendGone(L);
      }
      this.endLegendBout(host);
    }
    if (!winner) return;
    // Beat a trainer while carrying a Snag Machine: pick one of their Pokémon to take.
    const loser = d.a.trainer === winner ? d.b.trainer : d.a.trainer;
    if (!winner.legendBout && !loser.legendBout && !loser.visitor) this.finalWinBonus(winner, loser);
    if (winner.isPlayer && !loser.legendBout && !loser.visitor && this.snagSlot(winner) >= 0 && loser.party.some((m) => !m.captured)) {
      this.withSeat(winner, () => {
        this.snagOffer = { from: loser };
        this.battle.events.push({ type: 'notice', text: `Snag Machine ready: take one of ${loser.name}'s Pokémon (1-6), Esc to keep it`, seconds: 3 });
      });
    }
    if (winner.legendBout) this.withSeat(loser, () => this.loseLegendBout(winner));
  }

  /** Lost a legend bout: it is friendly. The legend leaves and the team is patched up. */
  private loseLegendBout(winner: Trainer): void {
    {
      const p = this.player;
      const shadow = winner.party.some((x) => x.shadow);
      for (const m of winner.party) m.captured = true;
      this.endLegendBout(winner);
      for (const m of p.party) {
        if (m.captured) continue;
        m.fainted = false;
        m.hp = Math.max(m.hp, Math.round(m.maxHp * 0.25));
        m.status = null;
        m.anim.play('Idle', { restart: true });
      }
      this.placeParty(p);
      this.battle.events.push({ type: 'notice', text: shadow ? `${winner.name} sinks back into the storm. It won't surface again this match` : `${winner.name} was too strong and vanished. Your Pokémon were patched up`, seconds: 3.5 });
    }
  }

  /**
   * At most fieldLimit Pokémon out per trainer: the first ones in party order that can fight
   * (roamers count). The rest wait in their balls; one comes out, popping up beside the trainer,
   * when an outside one faints or the order changes.
   */
  fieldParty(t: Trainer): void {
    // Walking out for Steven's battle: everyone stays in their balls until it starts.
    if ((this.steven.state === 'intro' || STEVEN_SCENE.has(this.steven.state)) && (this.steven.who === t || this.steven.host === t)) return;
    const limit = (CONFIG.party as typeof CONFIG.party & { fieldLimit?: number }).fieldLimit ?? 99;
    let out = 0;
    for (const m of t.party) {
      if (m.fainted || m.captured) continue;
      // The mount stays out of the fight while it carries its trainer.
      if (t.mount?.mon === m) {
        m.stowed = true;
        continue;
      }
      if (out < limit) {
        out++;
        if (m.stowed) {
          m.stowed = false;
          const a = this.rng.next() * Math.PI * 2;
          const x = t.x + Math.cos(a) * 0.9;
          const y = t.y + Math.sin(a) * 0.9;
          const ok = canStand(this.ground, x, y, 0.22);
          m.x = m.px = ok ? x : t.x;
          m.y = m.py = ok ? y : t.y;
          this.battle.interrupt(m);
          m.visual.scale = 0.15;
          m.visual.flash = 1;
        }
      } else if (!m.stowed) {
        m.stowed = true;
        m.stages = { atk: 0, def: 0, spe: 0 };
        this.battle.interrupt(m);
        m.target = null;
        m.moving = false;
      }
    }
  }

  /** Seconds a wild wipe-out keeps a trainer down at the current point of the match. */
  respawnSeconds(): number {
    const c = CONFIG.respawn;
    return Math.round(Math.min(c.maxSeconds, c.baseSeconds + c.perMinute * (this.time / 60)));
  }

  /**
   * Wiped out by wild Pokémon: the trainer drops everything they carry (one Premier Ball where
   * they fell) and sits out a cooldown, then comes back at an outpost (see respawn).
   */
  down(t: Trainer): void {
    const secs = this.respawnSeconds();
    if (t.mount) {
      t.mount = null;
      if (!canStand(this.ground, t.x, t.y, CONFIG.player.radius)) {
        const spot = this.nearestStand(t.x, t.y);
        t.x = t.px = spot.x;
        t.y = t.py = spot.y;
      }
    }
    t.downUntil = this.time + secs;
    const bag = [...t.items, ...t.held].filter((e): e is InventorySlot => !!e).map((e) => ({ id: e.id, count: e.count }));
    if (bag.length) this.placeBall('premier', bag, t.x + 0.8, t.y + 0.4);
    t.items.fill(null);
    t.held.fill(null);
    t.aiTarget = null;
    t.healing = 0;
    t.moving = false;
    if (t.isPlayer) {
      if (this.controlled) this.releaseControl();
      this.lockTarget = null;
    }
    this.battle.events.push({ type: 'downed', trainer: t, seconds: secs });
  }

  /** Back from a wild wipe-out: at the nearest outpost out of the dark, party fully healed. */
  private respawn(t: Trainer): void {
    t.downUntil = undefined;
    t.lastKo = undefined;
    // Every outpost out of the dark counts: you come back on open ground beside it (the spot just
    // past its corner when it is clear, else the nearest clear spot round it). Checking only that one
    // corner spot used to rule out three of the five outposts, so everyone came back at the castle
    // or Sunreach.
    // The paid healer by the Shadow Crystal (the centre) is used only when it is the one outpost left
    // out of the dark: a trainer wiped out near the middle still comes back at the edge.
    const spots = this.outposts
      .filter((o) => !this.isDark(o.x, o.y))
      .map((o) => ({ spot: this.outpostSpot(o), centre: !!o.cost }))
      .filter((s): s is { spot: { x: number; y: number }; centre: boolean } => !!s.spot && !this.isDark(s.spot.x, s.spot.y));
    spots.sort((a, b) => Number(a.centre) - Number(b.centre) || Math.hypot(a.spot.x - t.x, a.spot.y - t.y) - Math.hypot(b.spot.x - t.x, b.spot.y - t.y));
    const at = spots[0]?.spot ?? { x: t.x, y: t.y };
    t.x = t.px = at.x;
    t.y = t.py = at.y;
    for (const m of t.party) {
      if (m.captured) continue;
      m.fainted = false;
      m.hp = m.maxHp;
      this.battle.cureStatus(m);
      m.drowsy = 0;
      this.battle.interrupt(m);
      m.target = null;
      m.anim.play('Idle', { restart: true });
      m.x = m.px = t.x;
      m.y = m.py = t.y + 0.6;
      m.stowed = true;
    }
    this.fieldParty(t);
    t.respawnedAt = this.time;
    t.shield = { until: this.time + CONFIG.respawn.shield.seconds, x: t.x, y: t.y };
    this.battle.events.push({ type: 'respawned', trainer: t });
  }

  eliminate(t: Trainer): void {
    if (!t.alive) return;
    t.alive = false;
    // Credit the trainer whose Pokémon landed the last knockout.
    const by = t.lastKo === 'trainer' ? t.lastKoBy : undefined;
    if (by && by !== t) by.stats.eliminations = (by.stats.eliminations ?? 0) + 1;
    // The trainer's whole inventory drops as one Premier Ball.
    const bag = [...t.items, ...t.held].filter((e): e is InventorySlot => !!e).map((e) => ({ id: e.id, count: e.count }));
    if (bag.length) this.placeBall('premier', bag, t.x + 0.8, t.y + 0.4);
    t.items.fill(null);
    t.held.fill(null);
    this.battle.events.push({ type: 'eliminated', trainer: t });
  }
}

/** How long Darkrai's grab takes, from rising behind the trainer to gone into the shadows. */
export const GRAB_SECONDS = 2.8;

export function dirVec(d: Dir8): { x: number; y: number } {
  const v = [[0, 1], [1, 1], [1, 0], [1, -1], [0, -1], [-1, -1], [-1, 0], [-1, 1]][d] as [number, number];
  const n = Math.hypot(v[0], v[1]);
  return { x: v[0] / n, y: v[1] / n };
}

/** Two trainers on the same squad (online team play). */
export function sameTeam(a: Trainer, b: Trainer): boolean {
  return a.team !== undefined && a.team === b.team;
}

/**
 * A clear line of fire from (ax, ay) to (bx, by): sampled every 0.35 tiles, it is stopped by two
 * samples in a row on ground nobody can stand on that isn't water (a wall, a cliff face, a trunk, a
 * building). The half tile round each end is skipped (a Pokémon's own footing, a big body against a wall).
 */
export function shotClear(g: GroundRenderer, ax: number, ay: number, bx: number, by: number): boolean {
  const d = Math.hypot(bx - ax, by - ay);
  if (d < 1.2) return true;
  const steps = Math.ceil(d / 0.35);
  let run = 0;
  for (let i = 1; i < steps; i++) {
    const t = i / steps;
    if (t * d < 0.5 || (1 - t) * d < 0.5) {
      run = 0;
      continue;
    }
    const tx = Math.floor(ax + (bx - ax) * t);
    const ty = Math.floor(ay + (by - ay) * t);
    const solid = !g.walkable(tx, ty) && !g.inWater(tx, ty) && !g.onStairs?.(tx, ty) && !g.onLadder?.(tx, ty);
    run = solid ? run + 1 : 0;
    if (run >= 2) return false;
  }
  return true;
}

/** A Pokémon joined a trainer's party by a catch (or a snag): counted, and its species noted (starter achievements). */
function noteCatch(t: Trainer, m: Mon): void {
  t.stats.catches++;
  const list = (t.stats.species ??= []);
  if (!list.includes(m.dex)) list.push(m.dex);
}
