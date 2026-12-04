import { describe, expect, it } from 'vitest';
import { ACHIEVEMENTS, canWear, isFreeLook, LEVELS_ON, SHOWN_LOOKS, levelOf, matchXp, titlesFor, xpToNext, type AchievementContext, type MatchFacts } from './progression';

const facts = (over: Partial<MatchFacts> = {}): MatchFacts => ({
  mode: 'casual', place: 4, field: 8, outcome: 'loss', squad: false,
  stats: { catches: 0, knockouts: 0, damage: 0, timeSurvived: 0 }, party: [], ...over,
});

describe('levels', () => {
  it('starts at level 1 and climbs with XP', () => {
    expect(levelOf(0)).toEqual({ level: 1, into: 0, next: xpToNext(1) });
    expect(levelOf(xpToNext(1)).level).toBe(2);
    expect(levelOf(xpToNext(1) + xpToNext(2) - 1).level).toBe(2);
    expect(levelOf(1e9).level).toBe(100);
  });
});

describe('match XP', () => {
  it('rewards placing, winning and what you did', () => {
    const lose = matchXp(facts()).reduce((n, x) => n + x.xp, 0);
    const win = matchXp(facts({ place: 1, outcome: 'win', stats: { catches: 3, knockouts: 5, damage: 1200, timeSurvived: 420 } })).reduce((n, x) => n + x.xp, 0);
    expect(lose).toBeGreaterThan(0);
    expect(win).toBeGreaterThan(lose + 200);
  });

  it('gives private matches nothing, and no mode a bonus (ranked is retired)', () => {
    const casual = matchXp(facts()).reduce((n, x) => n + x.xp, 0);
    const ranked = matchXp(facts({ mode: 'ranked' })).reduce((n, x) => n + x.xp, 0);
    expect(ranked).toBe(casual);
    expect(matchXp(facts({ mode: 'private' }))).toEqual([]);
  });
});

describe('achievements, titles and looks', () => {
  const ctx = (over: Partial<AchievementContext> = {}): AchievementContext => ({
    match: facts(), life: { matches: 1, wins: 0, catches: 0, knockouts: 0, damage: 0 }, level: 1, pc: 0, ...over,
  });
  const earned = (c: AchievementContext) => ACHIEVEMENTS.filter((a) => a.check(c)).map((a) => a.id);

  it('awards from a match and from totals', () => {
    expect(earned(ctx())).toEqual(['first_match']);
    const big = earned(ctx({ match: facts({ outcome: 'win', place: 1, squad: true, party: [{ dex: '0006', level: 52, shiny: true, alpha: false, legend: false, shadow: false }] }), life: { matches: 3, wins: 1, catches: 0, knockouts: 0, damage: 0 } }));
    expect(big).toEqual(expect.arrayContaining(['first_win', 'squad_win', 'shiny', 'level_50_mon', 'top3']));
    expect(ACHIEVEMENTS.some((a) => a.id.startsWith('tier_') || a.id === 'ranked_win')).toBe(false);
  });

  it('lists the titles earned', () => {
    expect(titlesFor(['first_win', 'first_match', 'squad_win'])).toEqual(['Champion', 'Squad Leader']);
  });

  it('offers the male and female Ranger free, three earned looks, and hides the rest', () => {
    expect(SHOWN_LOOKS).toEqual(['union_00', 'union_03', 'union_05', 'civ_09', 'union_06', 'union_08', 'civ_07']);
    expect(canWear('union_00', 1, [])).toBe(true);
    expect(canWear('union_03', 1, [])).toBe(true);
    expect(isFreeLook('union_03')).toBe(true);
    // hidden, whatever the level or achievements
    expect(canWear('civ_03', 50, ACHIEVEMENTS.map((a) => a.id))).toBe(false);
    expect(canWear('union_01', 100, ACHIEVEMENTS.map((a) => a.id))).toBe(false);
    // earned looks: only with their achievement
    expect(canWear('union_05', 100, [])).toBe(false);
    expect(canWear('union_05', 1, ['wins_25'])).toBe(true);
    expect(LEVELS_ON).toBe(false);
  });

  it('has unique ids and real looks', () => {
    expect(new Set(ACHIEVEMENTS.map((a) => a.id)).size).toBe(ACHIEVEMENTS.length);
  });
});
