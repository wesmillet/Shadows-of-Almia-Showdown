/**
 * Steven: the Hoenn Champion, battled in the stadium (src/sim/stadium.ts) after a match is won.
 *
 * When the match comes down to one human playing alone, with an S.S. Anne Ticket in their bag
 * (CONFIG.steven.ticket), Steven may come for them (CONFIG.steven.chance, only where the server allows
 * it: Match.stevenEnabled). The ticket is used up when they accept. The winner's result waits while he does: he
 * flies in on his Skarmory and lands beside them (arrive), then asks (invite). Accepting, he takes off
 * again (depart) and they are brought to the stadium's south tunnel, their team restored; Steven waits
 * at the north end. Declining, he flies off (leave). He sends out six Hoenn Pokémon at a fixed level (CONFIG.steven.level), his ace last and higher
 * (aceLevel). Worn down to
 * half its HP the ace heals to full and changes into its limited form: new types, stronger, bigger
 * (Match.stepChampionMon, Match.stepEvolutions). Now and then (allFormsChance) all six start in their
 * limited forms. Beating him sends the ace's limited form to the winner's PC. Losing is friendly: the
 * team is patched up and the win stands. Either way the match then ends with the win.
 *
 * On every server unless switched off (STEVEN=0); offline, in tester mode or with ?steven=1.
 */
import { CONFIG, SPECIES } from './data';
import { canStand } from './movement';
import { dirFromVector } from '../core/math';
import type { Mon, Trainer } from './entities';
import type { Duel, Match } from './match';
import type { Seat } from './seat';

/** His team, as in Pokémon Omega Ruby and Alpha Sapphire. */
export const STEVEN_TEAM = ['0227', '0344', '0306', '0346', '0348', '0376'] as const;

/** Each one's limited form (assets/pokemon/<dex>, made for this game). */
export const LIMITED_FORM: Record<string, string> = {
  '0227': '0227-glacier', // Glacier Skarmory, Ice/Flying
  '0344': '0344-moon', // Moonstone Claydol, Dark/Psychic
  '0306': '0306-moss', // Mossback Aggron, Steel/Grass
  '0346': '0346-abyss', // Abyssal Cradily, Water/Rock
  '0348': '0348-amber', // Amber Armaldo, Ground/Rock
  '0376': '0376-molten', // Molten Metagross, Steel/Fire
};

export type StevenState = 'none' | 'arrive' | 'invite' | 'depart' | 'leave' | 'intro' | 'battle' | 'outro' | 'done';

/** Seconds past its introduction the battle waits for a challenger's screen still loading (Steven.ready). */
const READY_WAIT = 10;

/** The states in which his scene on the island plays (the winner is held, the screen goes cinematic). */
export const STEVEN_SCENE: ReadonlySet<StevenState> = new Set(['arrive', 'invite', 'depart', 'leave']);

/**
 * His battle AI (Match.stepStevenMon): smarter, not stronger. His Pokémon play by the player's rules
 * (the same dodge and its cooldown, no extra healing, no hidden boosts) and win by reading the fight.
 */
export interface StevenAi {
  /** Seconds a telegraph must have been showing before it reacts to it (a person's reaction time). */
  react: number;
  /** Seconds after its own strike before it can dodge (no attacking and dodging at once). */
  recover: number;
  /** Seconds between moves, [min, max]. */
  busy: number[];
  /** Seconds a foe just sent out is left alone (other trainers wait duel.sendOutGrace). */
  grace: number;
  /** How far ahead (seconds, at most) he aims at a moving foe. */
  lead: number;
  /** He switches out of a losing matchup (no more often than every this many seconds). */
  switchCooldown: number;
  /** Full Restores in his bag, used on a Pokémon (not his ace) below restoreAt of its HP. */
  fullRestores: number;
  restoreAt: number;
}

export interface StevenConfig {
  chance: number;
  /** His team's level, the same for every challenger. */
  level: number;
  /** His ace's level. */
  aceLevel: number;
  maxLevel: number;
  allFormsChance: number;
  transformAt: number;
  transformStats: number;
  transformScale: number;
  prizeLevel: number;
  healBefore: boolean;
  inviteSeconds: number;
  introSeconds: number;
  outroSeconds: number;
  /** His arrival on the island (flight, landing, first words), leaving after an answer. */
  arriveSeconds?: number;
  departSeconds?: number;
  /** The stadium intro opens with the camera sweeping down to the field for this long. */
  sweepSeconds?: number;
  look: string;
  aceItem: string;
  /** The item the winner must have in their bag for him to come (used up when they accept); empty: none. */
  ticket?: string;
  ai?: Partial<StevenAi>;
}

const AI_DEFAULTS: StevenAi = {
  react: 0.28,
  recover: 0.35,
  busy: [0.35, 0.55],
  grace: 1.0,
  lead: 0.35,
  switchCooldown: 12,
  fullRestores: 0,
  restoreAt: 0.25,
};

export function stevenAi(): StevenAi {
  return { ...AI_DEFAULTS, ...(stevenConfig().ai ?? {}) };
}

/** Seconds of his arrival and of his leaving (config, with defaults). */
export function sceneSeconds(): { arrive: number; depart: number; sweep: number } {
  const c = stevenConfig();
  return { arrive: c.arriveSeconds ?? 7, depart: c.departSeconds ?? 2.4, sweep: c.sweepSeconds ?? 2.2 };
}

/** The arrival's beats (seconds into 'arrive'). */
/** His Skarmory's size on the island (it carries him); back to normal in the stadium. */
const SKARMORY_SIZE = 1.5;

export const ARRIVE = { flyFrom: 0.4, flyTo: 3.0, land: 3.4, walkTo: 4.0, talk: 4.1 } as const;

export function stevenConfig(): StevenConfig {
  return (CONFIG as typeof CONFIG & { steven: StevenConfig }).steven;
}

export class StevenChallenge {
  state: StevenState = 'none';
  /** Seconds in the current state. */
  t = 0;
  /** The winner he challenged. */
  who: Trainer | null = null;
  /** Steven himself (a trainer standing at the stadium's north end). */
  host: Trainer | null = null;
  /** The Pokémon he sends out last, and what it becomes. */
  ace: Mon | null = null;
  aceBase = '';
  /** All six in their limited forms from the start (the rare version). */
  allForms = false;
  result: 'won' | 'lost' | 'declined' | null = null;
  /** What the winner takes home (beating him). */
  prize: { dex: string; name: string; level: number } | null = null;
  /** Where he lands on the island, beside the winner (the screen's camera frames the two). */
  meet: { x: number; y: number } | null = null;
  /** Full Restores left in his bag (Match.stepStevenMon). */
  restoresLeft = 0;
  private duel: Duel | null = null;
  /** The winner stands here while he talks. */
  private hold: { x: number; y: number } | null = null;
  /** His flight in: from (sx, sy), from the side `side` (-1 west, 1 east). */
  private from: { x: number; y: number; side: number } | null = null;
  private landed = false;
  /** Where his Skarmory stands beside him once he is off it. */
  private perch: { x: number; y: number } | null = null;

  constructor(private readonly m: Match) {}

  /** Seconds left to answer the invitation (for the screen). */
  get inviteLeft(): number {
    return this.state === 'invite' ? Math.max(0, stevenConfig().inviteSeconds - this.t) : 0;
  }

  /**
   * The match is won by `seat` (Match.settleOutcome asks before giving them the win). True while the
   * win has to wait for Steven: an invitation is open, or the battle and its outro are under way.
   */
  holds(seat: Seat): boolean {
    if (this.state === 'done') return false;
    if (this.state !== 'none') return seat.trainer === this.who;
    const m = this.m;
    const t = seat.trainer;
    if (!m.stevenEnabled || !t.alive || t.team !== undefined || !t.party.some((x) => !x.captured) || !this.hasTicket(t) || (m.stevenAllowed && !m.stevenAllowed(t))) {
      this.state = 'done';
      return false;
    }
    // Still in a battle (a wild legendary, the last rival's battle winding down) or knocked down: the
    // win waits and he comes once that is over (this is asked again every step). He used to land
    // in the middle of it.
    if (t.duelId !== undefined || t.downUntil != null) return true;
    if (!m.rng.chance(stevenConfig().chance)) {
      this.state = 'done';
      return false;
    }
    this.who = t;
    this.arrive(t);
    return true;
  }

  /** The winner carries the ticket his challenge needs (or none is needed). */
  hasTicket(t: Trainer): boolean {
    const id = stevenConfig().ticket;
    return !id || [...t.items, ...t.held].some((e) => e?.id === id && e.count > 0);
  }

  /** Accepted: the ticket is used up. */
  private useTicket(t: Trainer): void {
    const id = stevenConfig().ticket;
    if (!id) return;
    for (const tab of ['items', 'held'] as const) {
      const i = t[tab].findIndex((e) => e?.id === id && e.count > 0);
      if (i >= 0) {
        this.m.takeItem(t, i, tab);
        return;
      }
    }
  }

  /** His Skarmory (his mount on the island). */
  private skarmory(): Mon | null {
    return this.host?.party.find((x) => x.dex.startsWith('0227')) ?? null;
  }

  /**
   * He comes for the winner: the field goes quiet (their team back in its balls), and Steven, riding
   * his Skarmory, sets off from off-screen toward a spot beside them (meet).
   */
  private arrive(p: Trainer): void {
    const m = this.m;
    if (m.controlled) m.releaseControl();
    if (p.mount && canStand(m.ground, p.x, p.y, 0.3)) m.dismount(p, true);
    p.stormT = 0;
    this.hold = { x: p.x, y: p.y };
    this.quietParty(p);
    this.meet = this.findMeet(p);
    const side = this.meet.x >= p.x ? 1 : -1;
    // From off-screen on the meeting spot's side, gliding in level with it (coming down from high
    // above, he was off the top of the frame: only Skarmory's feet showed under the bar).
    this.from = { x: this.meet.x + side * 16, y: this.meet.y - 1, side };
    const host = m.makeTrainer('Steven', 'steven', false, this.from.x, this.from.y);
    host.visitor = true;
    host.champion = true;
    this.host = host;
    this.buildTeam(host, p);
    for (const mon of host.party) {
      mon.stowed = true;
      mon.x = mon.px = host.x;
      mon.y = mon.py = host.y;
    }
    // Big enough to carry him, the same size on and off (the screen draws a mount no bigger).
    const sk = this.skarmory();
    if (sk) sk.grown = SKARMORY_SIZE;
    this.mountUp(7);
    m.trainers.push(host);
    this.landed = false;
    this.perch = null;
    this.setState('arrive');
    m.withSeat(p, () => m.battle.events.push({ type: 'steven', stage: 'arrive' }));
  }

  /** The winner's team goes back in its balls (nothing fights while he talks). */
  private quietParty(p: Trainer): void {
    for (const mon of p.party) {
      if (mon.captured || mon.stowed) continue;
      this.m.battle.interrupt(mon);
      mon.stowed = true;
      mon.target = null;
      mon.moving = false;
    }
  }

  /**
   * A spot about three tiles from the winner where he and his Skarmory can stand, beside them
   * rather than above (he glides in from the side), with open ground around and above it: a tree
   * or wall there hid half of the Skarmory.
   */
  private findMeet(p: Trainer): { x: number; y: number } {
    const g = this.m.ground;
    const open = (x: number, y: number) => canStand(g, x, y, 0.3);
    const ok = (x: number, y: number) =>
      [[0, 0], [1.7, 0.1], [-1.7, 0.1], [0, -1], [1.7, -1], [-1.7, -1], [0, -2], [1.7, -2], [-1.7, -2], [0.9, 1], [-0.9, 1]].every(([dx, dy]) => open(x + (dx as number), y + (dy as number)));
    for (const r of [3.0, 3.6, 2.6, 4.2, 5.0]) {
      for (const a of [0, 180, -25, -155, 25, 155, -50, -130, 50, 130, -90, 90]) {
        const x = p.x + Math.cos((a * Math.PI) / 180) * r;
        const y = p.y + Math.sin((a * Math.PI) / 180) * r;
        if (ok(x, y)) return { x, y };
      }
    }
    // Nowhere to land (over the sea): he hovers just above them.
    return { x: p.x, y: p.y - 3 };
  }

  /** Steven on his Skarmory, `lift` tiles up. */
  private mountUp(lift: number): void {
    const host = this.host;
    const sk = this.skarmory();
    if (!host || !sk) return;
    sk.stowed = true;
    sk.target = null;
    sk.visual = { scale: 1, alpha: 1, flash: 0 };
    host.mount = { mon: sk, fly: true, lift };
    sk.anim.play('Walk');
  }

  /** Moves him (and the Skarmory under him) to (x, y), facing the way he goes. */
  private glide(x: number, y: number, lift: number | null): void {
    const host = this.host;
    if (!host) return;
    const dx = x - host.x;
    const dy = y - host.y;
    if (Math.hypot(dx, dy) > 0.002) host.dir = dirFromVector(dx, dy, host.dir);
    host.x = x;
    host.y = y;
    host.moving = Math.hypot(dx, dy) > 0.002;
    const mt = host.mount;
    if (mt) {
      if (lift !== null) mt.lift = lift;
      mt.mon.x = mt.mon.px = x;
      mt.mon.y = mt.mon.py = y;
    }
  }

  /**
   * His Skarmory while he rides it: the two face front and it flaps (the match only does this for
   * the player's own mount; a stowed Pokémon is not stepped).
   */
  private stepMount(dt: number): void {
    const mt = this.host?.mount;
    if (!mt) return;
    // Riding, the two are one sprite: Steven on his Skarmory, always facing front (it looked wrong
    // turned through the other directions).
    (this.host as Trainer).dir = 0;
    mt.mon.dir = 0;
    mt.mon.anim.dir = mt.mon.dir;
    if (mt.mon.anim.action !== 'Walk') mt.mon.anim.play('Walk');
    mt.mon.anim.update(dt);
  }

  /** Off it, his Skarmory stands still beside him, facing the winner (not wandering like a party Pokémon). */
  private holdPerch(): void {
    const sk = this.skarmory();
    const at = this.perch;
    const p = this.who;
    if (!sk || !at || !p || this.host?.mount || sk.stowed) return;
    sk.x = sk.px = at.x;
    sk.y = sk.py = at.y;
    sk.target = null;
    sk.moving = false;
    sk.dir = dirFromVector(p.x - sk.x, p.y - sk.y, sk.dir);
    sk.anim.dir = sk.dir;
    if (sk.anim.action !== 'Idle') sk.anim.play('Idle');
  }

  /** The winner stays where they were, facing him. */
  private holdWinner(): void {
    const p = this.who;
    const h = this.hold;
    if (!p || !h) return;
    p.x = p.px = h.x;
    p.y = p.py = h.y;
    p.moving = false;
    const host = this.host;
    if (host) p.dir = dirFromVector(host.x - p.x, host.y - p.y, p.dir);
  }

  /** The arrival, beat by beat (ARRIVE). */
  private stepArrive(): void {
    const host = this.host;
    const meet = this.meet;
    const from = this.from;
    const p = this.who;
    if (!host || !meet || !from || !p) return;
    const t = this.t;
    const ease = (u: number) => 1 - (1 - Math.min(1, Math.max(0, u))) ** 3;
    const fly = CONFIG.riding.flyLift;
    if (t < ARRIVE.flyTo) {
      // Swooping in: eased toward the spot, curving a little, coming down from high up.
      const u = (t - ARRIVE.flyFrom) / (ARRIVE.flyTo - ARRIVE.flyFrom);
      const e = ease(u);
      const bend = Math.sin(Math.PI * Math.min(1, Math.max(0, u))) * 0.8;
      this.glide(from.x + (meet.x - from.x) * e, from.y + (meet.y - from.y) * e + bend, 3.2 + (fly - 3.2) * e);
      // Facing the way it flies (not the curve's wobble), turning to the winner for the last stretch.
      host.dir = u < 0.75 ? dirFromVector(meet.x - from.x, meet.y - from.y, host.dir) : dirFromVector(p.x - host.x, p.y - host.y, host.dir);
    } else if (t < ARRIVE.land) {
      // Settling: down to the ground, facing the winner.
      const u = (t - ARRIVE.flyTo) / (ARRIVE.land - ARRIVE.flyTo);
      this.glide(meet.x, meet.y, fly * (1 - ease(u)));
      host.dir = dirFromVector(p.x - host.x, p.y - host.y, host.dir);
    } else if (!this.landed) {
      this.landed = true;
      this.touchDown();
    } else if (t < ARRIVE.walkTo && host.mount === null) {
      // A step toward the winner.
      const u = (t - ARRIVE.land) / (ARRIVE.walkTo - ARRIVE.land);
      const dx = p.x - meet.x;
      const dy = p.y - meet.y;
      const d = Math.hypot(dx, dy) || 1;
      const step = Math.min(0.9, Math.max(0, d - 1.6));
      this.glide(meet.x + (dx / d) * step * ease(u), meet.y + (dy / d) * step * ease(u), null);
    } else {
      host.moving = false;
      host.dir = dirFromVector(p.x - host.x, p.y - host.y, host.dir);
    }
    if (t >= sceneSeconds().arrive) this.setState('invite');
  }

  /** He lands: off the Skarmory in a cloud of dust, the Skarmory beside him. */
  private touchDown(): void {
    const m = this.m;
    const host = this.host as Trainer;
    const meet = this.meet as { x: number; y: number };
    const sk = this.skarmory();
    m.battle.events.push({ type: 'scene-fx', id: 'fx_067', x: meet.x, y: meet.y + 0.2, scale: 2.6, ground: true, fps: 12, shake: 0.35 });
    if (!canStand(m.ground, meet.x, meet.y, 0.3)) return; // over the sea: he stays up
    host.mount = null;
    host.x = host.px = meet.x;
    host.y = host.py = meet.y;
    if (sk) {
      const side = (this.from?.side ?? 1) as number;
      sk.stowed = false;
      sk.x = sk.px = meet.x + side * 1.7;
      sk.y = sk.py = meet.y + 0.1;
      this.perch = { x: sk.x, y: sk.y };
      sk.moving = false;
      sk.target = null;
      sk.behavior = 'passive';
      const p = this.who as Trainer;
      sk.dir = dirFromVector(p.x - sk.x, p.y - sk.y, sk.dir);
      sk.anim.play('Idle', { restart: true });
    }
  }

  /** Taking off again (accepted: off to the stadium; declined: away for good). */
  private stepTakeOff(): void {
    const host = this.host;
    if (!host) return;
    const start = 0.5;
    const t = this.t;
    if (t >= start && !host.mount) this.mountUp(0);
    if (t < start) {
      host.moving = false;
      return;
    }
    const u = Math.min(1, (t - start) / 1.6);
    const side = this.from?.side ?? 1;
    const e = u * u;
    // Away across the screen, climbing a little (straight up, he left through the top bar).
    const sx = (this.meet?.x ?? host.x) + side * 17 * e;
    const sy = (this.meet?.y ?? host.y) - 1.2 * e;
    this.glide(sx, sy, CONFIG.riding.flyLift + 2.2 * e);
  }

  /**
   * The challenger's screen has the stadium up and its introduction played: the battle can start. Until
   * it says so (a slow connection still loading), the fight waits, up to READY_WAIT seconds more, so
   * nobody's first Pokémon is beaten while their screen is still white.
   */
  ready(): void {
    if (this.state === 'intro') this.challengerReady = true;
  }
  private challengerReady = false;

  /** The winner's answer (Space or the button: yes; Esc: no). Unanswered, the invitation is accepted. */
  answer(accept: boolean): string {
    if (this.state !== 'invite') return '';
    if (!accept) {
      this.result = 'declined';
      this.setState('leave');
      return '';
    }
    this.depart();
    return '';
  }

  /** Accepted (or unanswered): the ticket is used up and he takes off. */
  private depart(): void {
    if (this.who) this.useTicket(this.who);
    this.setState('depart');
  }

  private setState(s: StevenState): void {
    this.state = s;
    this.t = 0;
  }

  step(dt: number): void {
    if (this.state === 'none' || this.state === 'done') return;
    this.t += dt;
    this.stepScene(dt);
    // After he has moved and turned: his Skarmory faces where he faces (or, off it, stands by).
    this.stepMount(dt);
    if (STEVEN_SCENE.has(this.state)) this.holdPerch();
  }

  private stepScene(_dt: number): void {
    const c = stevenConfig();
    const m = this.m;
    const p = this.who;
    if (!p) return;
    if (this.state === 'arrive') {
      this.holdWinner();
      this.stepArrive();
    } else if (this.state === 'invite') {
      this.holdWinner();
      if (this.t >= c.inviteSeconds) this.depart();
    } else if (this.state === 'depart' || this.state === 'leave') {
      this.holdWinner();
      this.stepTakeOff();
      if (this.t >= sceneSeconds().depart) {
        if (this.state === 'depart') this.begin();
        else this.goAway();
      }
    } else if (this.state === 'intro') {
      // Both walk to their ends of the field while the screen introduces him.
      this.holdSpots();
      const due = c.introSeconds + sceneSeconds().sweep;
      if (this.t >= due && (this.challengerReady || this.t >= due + READY_WAIT)) this.startBattle();
    } else if (this.state === 'battle') {
      const d = this.duel;
      if (!d || d.state === 'over') this.onDuelEnd(d?.winner ?? null);
    } else if (this.state === 'outro' && this.t >= c.outroSeconds) {
      if (this.host) {
        this.host.alive = false;
        m.trainers = m.trainers.filter((x) => x !== this.host);
      }
      this.setState('done');
    }
  }

  /** Declined: he has flown off; the winner's team comes back out and the win is theirs. */
  private goAway(): void {
    const m = this.m;
    if (this.host) {
      this.host.alive = false;
      this.host.mount = null;
      m.trainers = m.trainers.filter((x) => x !== this.host);
    }
    this.setState('done');
    if (this.who) m.fieldParty(this.who);
  }

  /** In the stadium: Steven and the challenger keep to their spots until the battle starts. */
  private holdSpots(): void {
    const st = this.m.stadium;
    const p = this.who;
    if (!st || !p) return;
    p.x = p.px = st.playerSpot.x;
    p.y = p.py = st.playerSpot.y;
    p.dir = 4;
    p.moving = false;
    // The team waits in its balls for the battle.
    for (const mon of p.party) {
      if (mon.captured || mon.stowed) continue;
      mon.stowed = true;
      mon.target = null;
      mon.moving = false;
    }
    if (this.host) {
      this.host.x = this.host.px = st.stevenSpot.x;
      this.host.y = this.host.py = st.stevenSpot.y;
      this.host.dir = 0;
      this.host.moving = false;
    }
  }

  /** Accepted: off to the stadium. */
  private begin(): void {
    this.challengerReady = false;
    const m = this.m;
    const p = this.who as Trainer;
    const st = m.stadium;
    const c = stevenConfig();
    if (!st) {
      this.setState('done');
      return;
    }
    st.look = (['colosseum', 'cavern', 'league'].includes(c.look) ? c.look : 'colosseum') as typeof st.look;
    if (m.controlled) m.releaseControl();
    if (p.mount) m.dismount(p, true);
    p.x = p.px = st.playerSpot.x;
    p.y = p.py = st.playerSpot.y;
    p.aiTarget = null;
    for (const mon of p.party) {
      if (mon.captured) continue;
      m.battle.interrupt(mon);
      mon.target = null;
      mon.recall = false;
      if (c.healBefore) {
        mon.fainted = false;
        mon.hp = mon.maxHp;
        m.battle.cureStatus(mon);
        mon.drowsy = 0;
        mon.anim.play('Idle', { restart: true });
      }
      mon.stowed = true;
      mon.x = mon.px = p.x;
      mon.y = mon.py = p.y;
    }
    // He came on his Skarmory (arrive); otherwise he is made here.
    let host = this.host;
    if (!host) {
      host = m.makeTrainer('Steven', 'steven', false, st.stevenSpot.x, st.stevenSpot.y);
      host.visitor = true;
      host.champion = true;
      this.host = host;
      this.buildTeam(host, p);
      m.trainers.push(host);
    }
    host.mount = null;
    host.x = host.px = st.stevenSpot.x;
    host.y = host.py = st.stevenSpot.y;
    host.dir = 0;
    host.moving = false;
    for (const mon of host.party) {
      m.battle.interrupt(mon);
      mon.grown = 1;
      mon.stowed = true;
      mon.target = null;
      mon.moving = false;
      mon.behavior = 'aggressive';
      mon.x = mon.px = host.x;
      mon.y = mon.py = host.y;
      mon.anim.play('Idle', { restart: true });
    }
    this.restoresLeft = stevenAi().fullRestores;
    this.setState('intro');
    m.withSeat(p, () => m.battle.events.push({ type: 'steven', stage: 'intro' }));
  }

  /** Six Hoenn Pokémon at a fixed level; the ace last and higher (src/sim/steven.ts file comment). */
  private buildTeam(host: Trainer, _p: Trainer): void {
    const m = this.m;
    const c = stevenConfig();
    const team: string[] = STEVEN_TEAM.filter((d) => SPECIES.has(d));
    const aceBase = team[m.rng.int(0, team.length - 1)] as string;
    this.aceBase = aceBase;
    this.allForms = m.rng.chance(c.allFormsChance) && team.every((d) => SPECIES.has(LIMITED_FORM[d] ?? ''));
    const order = m.rng.shuffle(team.filter((d) => d !== aceBase));
    order.push(aceBase);
    host.party = [];
    for (const base of order) {
      const isAce = base === aceBase;
      const form = LIMITED_FORM[base] as string;
      const dex = this.allForms && SPECIES.has(form) ? form : base;
      const level = Math.min(c.maxLevel, isAce ? c.aceLevel : c.level);
      const mon = m.makeMon(dex, level, host, host.x, host.y);
      mon.behavior = 'aggressive';
      if (isAce) {
        this.ace = mon;
        mon.heldItem = c.aceItem || null;
        // Its true form when worn down (in the rare version it is already in it: it heals and grows).
        if (SPECIES.has(form)) mon.aceForm = { to: form, done: false };
      }
      host.party.push(mon);
    }
    // The prize: the ace's limited form.
    const prizeDex = SPECIES.has(LIMITED_FORM[aceBase] ?? '') ? (LIMITED_FORM[aceBase] as string) : aceBase;
    this.prize = { dex: prizeDex, name: SPECIES.get(prizeDex)?.name ?? prizeDex, level: c.prizeLevel };
  }

  private startBattle(): void {
    const m = this.m;
    const st = m.stadium;
    const p = this.who as Trainer;
    const host = this.host as Trainer;
    if (!st) return;
    const d = m.startDuel(p, host, st.playerSpot, st.stevenSpot);
    d.bounds = { ...st.field };
    d.stadium = true;
    this.duel = d;
    this.setState('battle');
  }

  /** The battle is over: `winner` is the challenger (they beat him) or Steven or nobody. */
  onDuelEnd(winner: Trainer | null): void {
    if (this.state !== 'battle') return;
    const m = this.m;
    const p = this.who as Trainer;
    if (winner === p) {
      this.result = 'won';
      const pr = this.prize;
      if (pr) {
        const mon = m.makeMon(pr.dex, pr.level, p, p.x, p.y - 1);
        // Straight to the PC (the browser's own offline, the account's online: src/ui/matchScreen.ts, server/room.ts).
        m.withSeat(p, () => m.battle.events.push({ type: 'extracted', mon, via: 'steven' }));
      }
    } else {
      this.result = 'lost';
      // Friendly: the team is patched up.
      for (const mon of p.party) {
        if (mon.captured) continue;
        mon.fainted = false;
        mon.hp = Math.max(mon.hp, Math.round(mon.maxHp * 0.25));
        mon.status = null;
        mon.anim.play('Idle', { restart: true });
      }
      m.placeParty(p);
    }
    m.withSeat(p, () => m.battle.events.push({ type: 'steven', stage: this.result === 'won' ? 'won' : 'lost' }));
    this.setState('outro');
  }

  /**
   * The challenger left the match (or lost their connection) while he waited: the invitation or the
   * battle is off and their win stands. True when that trainer was his challenger.
   */
  abandon(t: Trainer): boolean {
    if (t !== this.who || this.state === 'none' || this.state === 'done') return false;
    const m = this.m;
    const d = this.duel;
    if (d && d.state !== 'over') {
      d.state = 'over';
      d.winner = null;
      for (const side of [d.a, d.b]) side.trainer.duelId = undefined;
    }
    if (this.host) {
      this.host.alive = false;
      m.trainers = m.trainers.filter((x) => x !== this.host);
    }
    if (!this.result) this.result = 'declined';
    this.setState('done');
    return true;
  }

  /**
   * While he is here (flying in, talking, the battle): the challenger and Steven are out of the
   * storm's reach, their Pokémon too. The winner is held still through his scene, and standing in
   * the dark they used to pass out partway through, be dragged off and knocked out of the match.
   */
  protects(t: Trainer | null | undefined): boolean {
    return !!t && this.state !== 'none' && this.state !== 'done' && (t === this.who || t === this.host);
  }

  /** The challenger is in the stadium (the screen keeps the camera there, and nothing there is dark). */
  inStadium(t: Trainer | null | undefined): boolean {
    return !!t && t === this.who && (this.state === 'intro' || this.state === 'battle' || this.state === 'outro');
  }

  /** A browser's copy (src/net/mirror.ts): the server's view of the challenge. */
  mirror(v: ReturnType<StevenChallenge['view']>, m: Match): void {
    this.state = v.state;
    this.t = v.t;
    this.aceBase = v.ace;
    this.allForms = v.allForms;
    this.result = v.result as StevenChallenge['result'];
    this.prize = v.prize;
    this.meet = v.meet;
    this.who = v.who === null ? null : m.player.id === v.who ? m.player : (m.allTrainers.find((x) => x.id === v.who) ?? null);
    const st = m.stadium;
    if (st && ['colosseum', 'cavern', 'league'].includes(v.look)) st.look = v.look as typeof st.look;
  }

  /** What every browser needs to draw it (sent with each update: server/view.ts). */
  view(): { state: StevenState; t: number; who: number | null; ace: string; aceForm: string; allForms: boolean; result: string | null; prize: { dex: string; name: string; level: number } | null; look: string; meet: { x: number; y: number } | null } {
    return {
      meet: this.meet ? { x: Math.round(this.meet.x * 100) / 100, y: Math.round(this.meet.y * 100) / 100 } : null,
      state: this.state, t: Math.round(this.t * 10) / 10, who: this.who?.id ?? null, ace: this.aceBase,
      aceForm: LIMITED_FORM[this.aceBase] ?? '', allForms: this.allForms, result: this.result, prize: this.prize, look: this.m.stadium?.look ?? 'colosseum',
    };
  }
}
