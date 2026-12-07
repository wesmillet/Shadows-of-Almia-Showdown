/** Steven: the winner's invitation, the stadium, his ace's form change, the prize, and a friendly loss. */
import { describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { loadWorld } from './world';
import { Match } from '../src/sim/match';
import { Rng } from '../src/core/rng';
import { LIMITED_FORM, STEVEN_TEAM, sceneSeconds, stevenConfig } from '../src/sim/steven';
import type { Mon } from '../src/sim/entities';
import type { BattleEvent } from '../src/sim/battle';
import { CONFIG, SPECIES } from '../src/sim/data';
import { lineBase, tierOf } from '../src/sim/starters';

/** Each limited form's own move. */
const SIGNATURE: Record<string, string> = { '0227-glacier': 'frostquill-volley', '0344-moon': 'eclipse-gyre', '0306-moss': 'bramble-rampart', '0346-abyss': 'undertow-snare', '0348-amber': 'faultline-rend', '0376-molten': 'meteor-forge' };

describe('Steven', async () => {
  const world = await loadWorld(join(import.meta.dirname, '..', 'assets'));
  const won = (seed = 5, enabled = true, ticket = true) => {
    const m = new Match({ ground: world.ground(), rng: new Rng(seed), sprites: world.sprites }, [], { humans: [{ name: 'P', starters: ['0006'] }], rivals: 1 });
    m.stevenEnabled = enabled;
    const p = m.player;
    p.party.push(m.makeMon('0448', 50, p, p.x, p.y), m.makeMon('0094', 48, p, p.x, p.y));
    if (ticket) m.giveItem(p, 'ss-ticket', 1);
    for (const r of m.trainers.filter((t) => !t.visitor && !t.challenger)) m.eliminate(r);
    const events: BattleEvent[] = [];
    const step = (n: number, dt = 0.05) => {
      for (let i = 0; i < n; i++) {
        m.step(dt);
        events.push(...m.battle.events);
      }
    };
    step(2);
    /** Through his arrival to the question. */
    const arrive = () => step(Math.ceil(sceneSeconds().arrive / 0.05) + 2);
    /** Accept, and on through his take-off to the stadium. */
    const accept = () => {
      arrive();
      m.stevenAnswer(true);
      step(Math.ceil(sceneSeconds().depart / 0.05) + 2);
    };
    /** Accept and on into the battle. */
    const battle = () => {
      accept();
      step(Math.ceil((stevenConfig().introSeconds + sceneSeconds().sweep) / 0.05) + 2);
      // the challenger's screen has the stadium up and its introduction shown
      m.stevenReady();
      step(2);
    };
    return { m, p, step, events, arrive, accept, battle };
  };

  it('flies in on his Skarmory, lands beside the winner, then asks; the win waits', () => {
    const { m, p, step, arrive } = won();
    expect(m.steven.state).toBe('arrive');
    const host = m.steven.host!;
    // Riding high, coming in from off-screen; the winner's team back in its balls.
    expect(host.mount?.fly).toBe(true);
    expect(host.mount?.mon.dex.startsWith('0227')).toBe(true);
    expect(Math.hypot(host.x - p.x, host.y - p.y)).toBeGreaterThan(10);
    expect(p.party.every((x) => x.stowed)).toBe(true);
    const hold = { x: p.x, y: p.y };
    arrive();
    expect(m.steven.state).toBe('invite');
    // Landed near the winner, off the Skarmory, which stands beside him.
    const meet = m.steven.meet!;
    expect(Math.hypot(meet.x - p.x, meet.y - p.y)).toBeLessThan(6);
    expect(host.mount ?? null).toBeNull();
    expect(Math.hypot(host.x - p.x, host.y - p.y)).toBeLessThan(5);
    expect(host.party.find((x) => x.dex.startsWith('0227'))!.stowed).toBe(false);
    // The winner stayed put the whole time.
    expect(p.x).toBeCloseTo(hold.x, 5);
    expect(p.y).toBeCloseTo(hold.y, 5);
    expect(m.seats[0]!.outcome).toBeFalsy();
    expect(m.over).toBe(false);
    step(10);
    expect(m.over).toBe(false);
  });

  it('he only comes to a winner with an S.S. Anne Ticket, used up on accepting (kept on declining)', () => {
    const none = won(5, true, false);
    expect(none.m.steven.state).toBe('done');
    expect(none.m.seats[0]!.outcome).toBe('win');
    const has = (m: Match) => [...m.player.items, ...m.player.held].some((e) => e?.id === 'ss-ticket');
    const a = won(5);
    a.arrive();
    a.m.stevenAnswer(false);
    expect(has(a.m)).toBe(true);
    const b = won(6);
    b.accept();
    expect(has(b.m)).toBe(false);
    expect(b.m.steven.state).toBe('intro');
  });

  it('declining: he flies off and the win comes; switched off, there is no invitation', () => {
    const a = won();
    a.arrive();
    a.m.stevenAnswer(false);
    expect(a.m.steven.state).toBe('leave');
    a.step(Math.ceil(sceneSeconds().depart / 0.05) + 4);
    expect(a.m.steven.host?.alive).toBe(false);
    expect(a.m.trainers.some((t) => t.champion)).toBe(false);
    expect(a.m.player.party.some((x) => !x.stowed)).toBe(true);
    expect(a.m.seats[0]!.outcome).toBe('win');
    expect(a.m.over).toBe(true);
    const b = won(5, false);
    expect(b.m.steven.state).toBe('done');
    expect(b.m.seats[0]!.outcome).toBe('win');
  });

  it('accepting brings the winner to the stadium against six, the ace last and higher', () => {
    const { m, p, step, accept } = won();
    accept();
    const st = m.stadium!;
    expect(m.steven.state).toBe('intro');
    expect(st.contains(p.x, p.y)).toBe(true);
    expect(m.isDark(p.x, p.y)).toBe(false);
    const host = m.steven.host!;
    expect(host.party).toHaveLength(6);
    const bases = host.party.map((x) => x.dex.split('-')[0]);
    expect(new Set(bases)).toEqual(new Set(STEVEN_TEAM));
    const ace = host.party[5]!;
    expect(ace).toBe(m.steven.ace);
    // Fixed levels, whatever the challenger's.
    expect(host.party.slice(0, 5).every((x) => x.level === stevenConfig().level)).toBe(true);
    expect(ace.level).toBe(stevenConfig().aceLevel);
    expect(ace.aceForm?.to).toBe(LIMITED_FORM[m.steven.aceBase]);
    // Everyone restored for the battle.
    expect(p.party.every((x) => x.hp === x.maxHp && !x.fainted)).toBe(true);
    expect(host.mount ?? null).toBeNull();
    expect(st.contains(host.x, host.y)).toBe(true);
    step(Math.ceil((stevenConfig().introSeconds + sceneSeconds().sweep) / 0.05) + 2);
    // The fight waits for the challenger's screen (a slow load costs no Pokémon)...
    expect(m.steven.state).toBe('intro');
    m.stevenReady();
    step(2);
    expect(m.steven.state).toBe('battle');
    const d = m.playerDuel!;
    expect(d.stadium).toBe(true);
    expect(d.bounds).toEqual(st.field);
  });

  it("his forms are called Steven's Pokémon and roll as Mythic", () => {
    for (const form of Object.values(LIMITED_FORM)) {
      expect(SPECIES.get(form)?.name.startsWith("Steven's ")).toBe(true);
      expect(tierOf(lineBase(form) as string)).toBe('mythic');
    }
  });

  it('the stadium: walkable floor, walls, never reachable on foot from the island', () => {
    const { m } = won();
    const st = m.stadium!;
    const fx = Math.floor((st.field.x0 + st.field.x1) / 2);
    const fy = Math.floor((st.field.y0 + st.field.y1) / 2);
    expect(m.ground.walkable(fx, fy)).toBe(true);
    expect(m.ground.walkable(st.field.x0 - 1, fy)).toBe(false);
    expect(m.ground.reachable(fx, fy)).toBe(false);
    expect(st.ox).toBeGreaterThanOrEqual(m.ground.cols);
  });

  it('a screen that never says it is ready only delays the battle a little', () => {
    const { m, step, accept } = won(5);
    accept();
    step(Math.ceil((stevenConfig().introSeconds + sceneSeconds().sweep + 9) / 0.05));
    expect(m.steven.state).toBe('intro');
    step(Math.ceil(1.5 / 0.05));
    expect(m.steven.state).toBe('battle');
  });

  it('his ace, worn down to half, changes form and grows, keeping its share of HP (no free heal)', () => {
    const { m, step, battle } = won(7);
    battle();
    const host = m.steven.host!;
    const ace = host.party[5] as Mon;
    const before = { ...ace.stats };
    const form = ace.aceForm!.to;
    ace.hp = Math.floor(ace.maxHp * 0.45);
    (m as unknown as { stepChampionMon(a: Mon, f: Mon | null, dt: number): void }).stepChampionMon(ace, null, 0.05);
    expect(ace.evolving?.form).toBe(true);
    // stepEvolutions runs for trainers in the match.
    for (let i = 0; i < 90; i++) (m as unknown as { stepEvolutions(dt: number): void }).stepEvolutions(0.05);
    expect(ace.dex).toBe(form);
    expect(ace.hp / ace.maxHp).toBeCloseTo(0.45, 1);
    expect(ace.grown).toBeCloseTo(stevenConfig().transformScale, 1);
    expect(ace.stats.atk).toBeGreaterThanOrEqual(before.atk);
    expect(ace.aceForm!.done).toBe(true);
    // in its form it knows its signature move
    expect(ace.moves[0]).toBe(SIGNATURE[form]);
  });

  it('beating him sends the ace form home and then the match ends with the win', () => {
    const { m, p, step, events, battle } = won(9);
    battle();
    for (const x of m.steven.host!.party) {
      x.hp = 0;
      x.fainted = true;
    }
    step(40);
    expect(m.steven.result).toBe('won');
    const home = events.find((e) => e.type === 'extracted' && e.via === 'steven');
    expect(home && home.type === 'extracted' ? home.mon.dex : '').toBe(LIMITED_FORM[m.steven.aceBase]);
    // the prize knows its signature move too
    expect(home && home.type === 'extracted' ? home.mon.moves : []).toContain(SIGNATURE[LIMITED_FORM[m.steven.aceBase] as string]);
    step(Math.ceil(stevenConfig().outroSeconds / 0.05) + 4);
    expect(m.seats[0]!.outcome).toBe('win');
    expect(m.over).toBe(true);
    expect(p.alive).toBe(true);
  });

  it('losing to him is friendly: patched up, and the win stands', () => {
    const { m, p, step, battle } = won(11);
    battle();
    for (const x of p.party) {
      x.hp = 0;
      x.fainted = true;
    }
    step(40);
    expect(m.steven.result).toBe('lost');
    expect(p.alive).toBe(true);
    expect(p.party.some((x) => !x.fainted && x.hp > 0)).toBe(true);
    step(Math.ceil(stevenConfig().outroSeconds / 0.05) + 4);
    expect(m.seats[0]!.outcome).toBe('win');
    expect(m.over).toBe(true);
  });
  it('his AI plays fair: no Full Restores, and the dodge (with its cooldown) a player has', () => {
    const { m, step, battle } = won(13);
    battle();
    const host = m.steven.host!;
    const d = m.playerDuel!;
    const side = d.a.trainer === host ? d.a : d.b;
    step(30);
    const out = side.mon!;
    expect(out).toBeTruthy();
    expect(m.steven.restoresLeft).toBe(0);
    out.hp = Math.floor(out.maxHp * 0.1);
    step(2);
    expect(out.hp).toBeLessThan(out.maxHp * 0.5);
    // standing in a strong telegraph: no dodge before a reaction time, then one, then none till the cooldown is up
    const foe = (side === d.a ? d.b : d.a).mon!;
    const ai = m as unknown as { stevenDodge(x: Mon, f: Mon, a: unknown): boolean; casters: Mon[]; time: number };
    out.hp = out.maxHp;
    out.dodge = null;
    out.dodgeCd = 0;
    out.x = foe.x + 1.5;
    out.y = foe.y;
    foe.casting = { moveId: 'flamethrower', t: 1, targetX: out.x, targetY: out.y, targetId: out.id };
    (m as unknown as { stevenStruckAt: Map<number, number> }).stevenStruckAt.clear();
    out.casting = null;
    ai.casters.length = 0;
    ai.casters.push(foe);
    const cfg = { react: 0.28, recover: 0.35, busy: [0.35, 0.55], grace: 1, lead: 0.35, switchCooldown: 9, fullRestores: 0, restoreAt: 0.25 };
    expect(ai.stevenDodge(out, foe, cfg)).toBe(false);
    expect(out.dodge).toBeFalsy();
    (m as unknown as { time: number }).time += 0.3;
    expect(ai.stevenDodge(out, foe, cfg)).toBe(true);
    expect(out.dodgeCd).toBe(CONFIG.dodge.cooldown);
  });

  it('his AI switches out of a losing matchup (never into his ace)', () => {
    const { m, step, battle } = won(15);
    battle();
    step(30);
    const host = m.steven.host!;
    const d = m.playerDuel!;
    const side = d.a.trainer === host ? d.a : d.b;
    const foe = (side === d.a ? d.b : d.a).mon!;
    // His Skarmory (Steel/Flying) out with only a resisted move, against a Fire-type's Flamethrower.
    const sk = host.party.find((x) => x.dex.startsWith('0227'))!;
    if (side.mon && side.mon !== sk) side.mon.stowed = true;
    side.mon = sk;
    sk.stowed = false;
    sk.moves = ['steel-wing'];
    foe.moves = ['flamethrower'];
    side.switchReadyAt = 0;
    d.state = 'fight';
    const ai = m as unknown as { stevenSwitch(a: Mon, f: Mon, d: unknown, s: unknown): boolean };
    expect(foe.species.types).toContain('fire');
    expect(ai.stevenSwitch(sk, foe, d, side)).toBe(true);
    expect(side.mon).toBeNull();
    const next = host.party[0]!;
    expect(next).not.toBe(sk);
    expect(next).not.toBe(m.steven.ace);
    // Not again until the cooldown is up.
    expect(side.switchReadyAt).toBeGreaterThan(m.time);
  });

  it('standing in the darkness through his scene, the winner never passes out (they were dragged off)', () => {
    const { m, p, step, arrive } = won(17);
    const mm = m as unknown as { isDark(x: number, y: number): boolean };
    mm.isDark = () => true;
    arrive();
    step(Math.ceil(stevenConfig().inviteSeconds / 0.05) - 10);
    expect(m.steven.state).toBe('invite');
    expect(p.alive).toBe(true);
    expect(p.grabbed ?? null).toBeNull();
    // His perched Skarmory is not lulled to sleep either.
    const sk = m.steven.host!.party.find((x) => x.dex.startsWith('0227'))!;
    expect(sk.status).not.toBe('sleep');
  });

  it('he waits until the winner is out of a battle before flying in', () => {
    const m = new Match({ ground: world.ground(), rng: new Rng(5), sprites: world.sprites }, [], { humans: [{ name: 'P', starters: ['0006'] }], rivals: 1 });
    m.stevenEnabled = true;
    const p = m.player;
    m.giveItem(p, 'ss-ticket', 1);
    p.duelId = 9999;
    for (const r of m.trainers.filter((t) => !t.visitor && !t.challenger && !t.isPlayer)) m.eliminate(r);
    for (let i = 0; i < 10; i++) m.step(0.05);
    expect(m.steven.state).toBe('none');
    expect(m.seats[0]!.outcome).toBeFalsy();
    p.duelId = undefined;
    m.step(0.05);
    expect(m.steven.state).toBe('arrive');
  });

  it('wild Pokémon leave his Pokémon alone outside his battle', () => {
    const { m, arrive } = won(19);
    arrive();
    const sk = m.steven.host!.party.find((x) => x.dex.startsWith('0227'))!;
    const wild = m.wilds.find((w) => !w.fainted)!;
    expect(m.battle.isEnemy(wild, sk)).toBe(false);
    expect(m.battle.isEnemy(sk, wild)).toBe(false);
  });

  it('flying still works on the island with the stadium in the world', () => {
    const m = new Match({ ground: world.ground(), rng: new Rng(4), sprites: world.sprites }, [], { humans: [{ name: 'P', starters: ['0330'] }], rivals: 0 });
    const p = m.player;
    expect(m.toggleRide()).toContain('take off');
    const x0 = p.x;
    for (let i = 0; i < 10; i++) m.walkTrainer(p, 1, 0, 0.05);
    expect(p.x).not.toBe(x0);
    // Flying east over the sea stops at the island's edge: the stadium pocket is not reachable.
    for (let i = 0; i < 4000; i++) m.walkTrainer(p, 1, 0, 0.05);
    expect(p.x).toBeLessThanOrEqual(m.ground.cols);
    expect(m.stadium!.contains(p.x, p.y)).toBe(false);
  });

  it('a prize from the PC works as a starter and evolves along its own line', () => {
    const m = new Match({ ground: world.ground(), rng: new Rng(3), sprites: world.sprites }, [], { humans: [{ name: 'P', starters: ['0374-molten'] }], rivals: 0 });
    const mon = m.player.party[0]!;
    expect(mon.dex).toBe('0374-molten');
    expect(mon.species.types).toEqual(['steel', 'fire']);
    expect(mon.moves.length).toBeGreaterThan(0);
    const next = mon.species.evolves?.[0];
    expect(next?.to).toBe('0375-molten');
  });
});
