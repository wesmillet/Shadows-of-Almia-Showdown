/**
 * Online progression, shared by the server (which awards it) and the browser (which shows it):
 * trainer XP and levels, achievements, titles, and the trainer looks they unlock.
 *
 * Every public match a signed-in player finishes (private matches keep nothing) earns
 * XP for playing, for how far they got, and for what they did. Levels unlock Ranger looks;
 * achievements unlock titles (shown on profiles and in battles) and the two named looks.
 */

// ---------------------------------------------------------------- XP and levels

export const MAX_LEVEL = 100;

/** XP from one level to the next. */
export function xpToNext(level: number): number {
  return 200 + 60 * (level - 1);
}

/** Level and progress for a lifetime XP total. */
export function levelOf(xp: number): { level: number; into: number; next: number } {
  let level = 1;
  let left = Math.max(0, Math.floor(xp));
  while (level < MAX_LEVEL && left >= xpToNext(level)) {
    left -= xpToNext(level);
    level++;
  }
  return { level, into: left, next: level >= MAX_LEVEL ? 0 : xpToNext(level) };
}

export interface MatchFacts {
  /** Public matches are casual ('ranked' is a retired mode, kept only so old records read). */
  mode: 'casual' | 'ranked' | 'private';
  place: number;
  /** Trainers in the match (humans and computer trainers). */
  field: number;
  outcome: 'win' | 'loss';
  /** Won as part of a squad. */
  squad: boolean;
  stats: { catches: number; knockouts: number; eliminations?: number; damage: number; timeSurvived: number };
  /** The party at the end. */
  party: Array<{ dex: string; level: number; shiny: boolean; alpha: boolean; legend: boolean; shadow: boolean }>;
}

/** XP for a match, line by line (the end screen lists them). */
export function matchXp(f: MatchFacts): Array<{ what: string; xp: number }> {
  if (f.mode === 'private') return [];
  const out: Array<{ what: string; xp: number }> = [{ what: 'Played a match', xp: 40 }];
  const beaten = Math.max(0, f.field - f.place);
  if (beaten) out.push({ what: `Outlasted ${beaten} trainer${beaten === 1 ? '' : 's'}`, xp: beaten * 12 });
  if (f.outcome === 'win') out.push({ what: f.squad ? 'Squad victory' : 'Victory', xp: 150 });
  if (f.stats.eliminations) out.push({ what: `${f.stats.eliminations} elimination${f.stats.eliminations === 1 ? '' : 's'}`, xp: f.stats.eliminations * 25 });
  if (f.stats.knockouts) out.push({ what: `${f.stats.knockouts} knockout${f.stats.knockouts === 1 ? '' : 's'}`, xp: f.stats.knockouts * 10 });
  if (f.stats.catches) out.push({ what: `${f.stats.catches} catch${f.stats.catches === 1 ? '' : 'es'}`, xp: f.stats.catches * 15 });
  const dmg = Math.floor(f.stats.damage / 60);
  if (dmg) out.push({ what: 'Damage dealt', xp: Math.min(150, dmg) });
  const minutes = Math.floor(f.stats.timeSurvived / 60);
  if (minutes) out.push({ what: `Survived ${minutes} min`, xp: Math.min(120, minutes * 10) });
  return out;
}

// ---------------------------------------------------------------- achievements

/**
 * Achievements are hidden from players for now: no list on profiles (in the game or at /u/<name>),
 * no "achievement earned" lines after a match, none in the match result sent to the browser. The
 * server still records them as before (and the titles they give still unlock), so turning this
 * back on shows everything players earned in the meantime.
 */
export const ACHIEVEMENTS_ON = false;

/** What an achievement can look at: this match, and the player's totals after it. */
export interface AchievementContext {
  match: MatchFacts | null;
  life: { matches: number; wins: number; catches: number; knockouts: number; eliminations?: number; damage: number };
  level: number;
  pc: number;
  /** Shiny Pokémon this trainer has extracted into their PC themselves (not traded in). */
  shinyExtracted?: number;
}

export interface Achievement {
  id: string;
  name: string;
  desc: string;
  /** A title it unlocks (to wear on your profile and in battles). */
  title?: string;
  /** A trainer look it unlocks. */
  look?: string;
  check: (c: AchievementContext) => boolean;
}

export const ACHIEVEMENTS: Achievement[] = [
  { id: 'first_match', name: 'First Steps', desc: 'Finish an online match', check: (c) => c.life.matches >= 1 },
  { id: 'first_win', name: 'Last One Standing', desc: 'Win a match', title: 'Champion', check: (c) => c.life.wins >= 1 },
  { id: 'wins_10', name: 'Seasoned', desc: 'Win 10 matches', title: 'Veteran', check: (c) => c.life.wins >= 10 },
  { id: 'wins_25', name: 'Field Researcher', desc: 'Win 25 matches', look: 'union_05', check: (c) => c.life.wins >= 25 },
  { id: 'wins_50', name: 'Island Legend', desc: 'Win 50 matches', title: 'Legend of Almia', look: 'civ_09', check: (c) => c.life.wins >= 50 },
  { id: 'squad_win', name: 'Stronger Together', desc: 'Win as a squad', title: 'Squad Leader', check: (c) => !!c.match && c.match.outcome === 'win' && c.match.squad },
  { id: 'top3', name: 'Podium', desc: 'Finish in the top three', check: (c) => !!c.match && c.match.place <= 3 && c.match.field >= 4 },
  { id: 'ko_10', name: 'Unstoppable', desc: '10 knockouts in one match', title: 'Unstoppable', check: (c) => (c.match?.stats.knockouts ?? 0) >= 10 },
  { id: 'catch_5', name: 'Gotta Catch Them', desc: 'Catch 5 Pokémon in one match', check: (c) => (c.match?.stats.catches ?? 0) >= 5 },
  { id: 'catches_100', name: 'Collector', desc: 'Catch 100 Pokémon', title: 'Collector', check: (c) => c.life.catches >= 100 },
  { id: 'damage_5000', name: 'Heavy Hitter', desc: 'Deal 5,000 damage in one match', title: 'Heavy Hitter', check: (c) => (c.match?.stats.damage ?? 0) >= 5000 },
  { id: 'survivor', name: 'Storm Chaser', desc: 'Survive 10 minutes in one match', check: (c) => (c.match?.stats.timeSurvived ?? 0) >= 600 },
  { id: 'full_party', name: 'Full House', desc: 'Finish a match with six Pokémon', check: (c) => (c.match?.party.length ?? 0) >= 6 },
  { id: 'shiny', name: 'Something Sparkly', desc: 'Finish a match with a shiny Pokémon', title: 'Shiny Hunter', check: (c) => !!c.match?.party.some((m) => m.shiny) },
  { id: 'alpha', name: 'Alpha Wrangler', desc: 'Finish a match with an alpha Pokémon', check: (c) => !!c.match?.party.some((m) => m.alpha) },
  { id: 'matches_100', name: 'Swift Ranger', desc: 'Complete 100 matches', look: 'union_08', check: (c) => c.life.matches >= 100 },
  { id: 'shiny_extract_5', name: 'Explorer', desc: 'Extract 5 shiny Pokémon', look: 'civ_07', check: (c) => (c.shinyExtracted ?? 0) >= 5 },
  { id: 'legend', name: 'Legend Tamer', desc: 'Finish a match with a legendary Pokémon', title: 'Legend Tamer', check: (c) => !!c.match?.party.some((m) => m.legend) },
  { id: 'level_50_mon', name: 'Raised Right', desc: 'Finish a match with a Pokémon at level 50 or higher', check: (c) => !!c.match?.party.some((m) => m.level >= 50) },
  // (The ranked achievements, Ranked Victor, Gold Standard, Diamond Hands and Master Ranger, left with
  // ranked play; any that were earned stay in the database but are no longer shown or worn.)
  { id: 'pc_10', name: 'Starting a Collection', desc: 'Keep 10 Pokémon in your PC', check: (c) => c.pc >= 10 },
  { id: 'pc_50', name: 'Professor', desc: 'Keep 50 Pokémon in your PC', title: 'Professor', look: 'union_06', check: (c) => c.pc >= 50 },
  { id: 'level_10', name: 'Ace Trainer', desc: 'Reach trainer level 10', title: 'Ace Trainer', check: (c) => c.level >= 10 },
  { id: 'level_25', name: 'Elite', desc: 'Reach trainer level 25', title: 'Elite', check: (c) => c.level >= 25 },
  { id: 'level_50', name: "Almia's Finest", desc: 'Reach trainer level 50', title: "Almia's Finest", check: (c) => c.level >= 50 },
];

export function achievement(id: string): Achievement | undefined {
  return ACHIEVEMENTS.find((a) => a.id === id);
}

/** Titles a player can wear, from what they have earned. */
export function titlesFor(earned: Iterable<string>): string[] {
  const have = new Set(earned);
  return ACHIEVEMENTS.filter((a) => a.title && have.has(a.id)).map((a) => a.title as string);
}

// ---------------------------------------------------------------- looks

/**
 * The trainer looks on offer for now: the Ranger, male (the game's own player Ranger) and female,
 * both free for everyone from the start, and three earned ones: the lab coat (union_05) for 25 wins,
 * the old man (civ_09) for 50 wins, the orange Ranger (union_06) for 50 Pokémon in the PC, the
 * Swift Ranger (union_08) for 100 matches and the Explorer (civ_07) for extracting 5 shiny Pokémon
 * (their achievements, below). Every other look is hidden: its art and players' saved
 * picks stay, but it can not be picked or worn (a player saved in one wears DEFAULT_LOOK). Add a
 * look here to bring it back under its old unlock (LOOK_LEVELS, an achievement, a Mystery Gift).
 */
export const SHOWN_LOOKS: readonly string[] = ['union_00', 'union_03', 'union_05', 'civ_09', 'union_06', 'union_08', 'civ_07'];

/**
 * Personal looks: worn only by the accounts listed (by account id), shown to everyone who sees them.
 * wes_00: the game's creator, Local 9 in a black jacket and a white ski mask.
 * red_00: Red (the creator's), from the Pokémon Ranger NPC sheet with PixelLab-made walks.
 */
export const PERSONAL_LOOKS: Readonly<Record<string, readonly number[]>> = { wes_00: [1], red_00: [1] };

/** What each look is called on the Trainer screen and in gifts (the rest: "Ranger 3", "Local 7"). */
export const LOOK_NAMES: Readonly<Record<string, string>> = {
  union_00: 'Patrol Ranger', union_03: 'Trail Ranger', union_05: 'Field Researcher', civ_09: 'Island Elder', union_06: 'Blaze Ranger',
  union_08: 'Swift Ranger', civ_07: 'Explorer',
  wes_00: 'Shadow Local (yours)', red_00: 'Red (yours)',
};

export function lookName(look: string): string {
  const named = LOOK_NAMES[look];
  if (named) return named;
  const [kind, n] = look.split('_');
  return `${kind === 'union' ? 'Ranger' : 'Local'} ${Number(n) + 1}`;
}

/** Can this account wear this personal look? (false for any look that is not personal) */
export function ownsPersonalLook(look: string, accountId: number | null | undefined): boolean {
  return accountId !== null && accountId !== undefined && !!PERSONAL_LOOKS[look]?.includes(accountId);
}

/** Can this look be drawn on a trainer (a shown look, or someone's personal one)? */
export function isDrawableLook(look: string): boolean {
  return isShownLook(look) || !!PERSONAL_LOOKS[look];
}

/** The look a trainer wears when theirs is missing or hidden: the male Ranger. */
export const DEFAULT_LOOK = 'union_00';

/** Can this look be seen and picked at all right now? */
export function isShownLook(look: string): boolean {
  return SHOWN_LOOKS.includes(look);
}

/** The looks every trainer has from the start: the male and female Ranger. */
export const FREE_LOOKS: readonly string[] = ['union_00', 'union_03'];

export function isFreeLook(look: string): boolean {
  return FREE_LOOKS.includes(look);
}

/** The other Ranger looks unlock with trainer levels. */
export const LOOK_LEVELS: Record<string, number> = {
  union_01: 2, union_02: 3, union_03: 5, union_04: 7,
  union_07: 16, union_09: 25,
};

/** What it takes to wear a look (null: free). */
export function lookRequirement(look: string): { level?: number; achievement?: Achievement; soon?: boolean } | null {
  if (isFreeLook(look)) return null;
  const level = LOOK_LEVELS[look];
  if (level !== undefined) return { level };
  const a = ACHIEVEMENTS.find((x) => x.look === look);
  if (a) return { achievement: a };
  // Everything else (the townsfolk) is locked until it gets an unlock of its own.
  return { soon: true };
}

/** Can a trainer at this level with these achievements wear this look? */
/** Trainer levels and XP: off for now (nothing shows them, and no look waits on a level). */
export const LEVELS_ON = false;

export function canWear(look: string, level: number, earned: Iterable<string>): boolean {
  if (!isShownLook(look)) return false;
  const req = lookRequirement(look);
  if (!req) return true;
  // Trainer levels are switched off for now (LEVELS_ON): looks that needed a level are free.
  if (req.level !== undefined) return !LEVELS_ON || level >= req.level;
  return !!req.achievement && new Set(earned).has(req.achievement.id);
}
