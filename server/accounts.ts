/**
 * Accounts, profiles and saves, in one SQLite file (DATA_DIR/almia.db).
 *
 * Sign-in: a username and password (stored only as a salted scrypt hash), or Google (OpenID
 * Connect with PKCE; only Google's account id and first name are kept, never an email). A signed
 * in browser holds a random session token in an HttpOnly cookie; the database keeps only its
 * SHA-256, so a leaked database can not be used to sign in.
 *
 * Saves are written here and only here: the PC box (Pokémon extracted from matches), the storage
 * chest, the trainer look and the stats. Browsers read them through /api and change them only by
 * playing (the match decides) or through the few profile actions below, each checked.
 */
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, randomInt, scryptSync, timingSafeEqual } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { InventorySlot, Mon } from '../src/sim/entities';
import { ITEMS } from '../src/sim/items';
import { DEV_CHEST } from '../src/dev';
import { CONFIG, SPECIES, movesAt } from '../src/sim/data';
import { firstForm, legendKey, nominationBase, rollEgg, STARTER_TIERS } from '../src/sim/starters';
import { Rng } from '../src/core/rng';
import { SpriteRegistry } from '../src/sprites/pokemonSprite';
import { cleanName, isClean } from './moderation';
import { pcFields } from './pcFields';
import { Gifts } from './gifts';
import { VoteEggs } from './voteEgg';
import { Dms } from './dms';
import type { ServerMsg } from '../src/net/protocol';
import { Feedback } from './feedback';
import { STARTER_SQL, StarterUnlocks } from './starterUnlocks';
import { COLLECTION_LOG_SQL } from './collectionLog';
import { emailProblem, mailBody, maskEmail, messagePage, resendMailer, resetPage, type Mailer } from './mailer';
import { ACHIEVEMENTS, ACHIEVEMENTS_ON, canWear, DEFAULT_LOOK, isFreeLook, isShownLook, levelOf, ownsPersonalLook, PERSONAL_LOOKS, matchXp, titlesFor, type Achievement, type MatchFacts } from '../src/net/progression';
import type { RoomResult } from './room';

const COOKIE = 'almia_session';
const SESSION_DAYS = 30;
const USERNAME = /^[A-Za-z0-9_]{3,16}$/;
const RESERVED = new Set(['admin', 'administrator', 'moderator', 'mod', 'system', 'server', 'celeste', 'hoopa', 'darkrai', 'support', 'staff', 'guest']);

export interface Identity {
  key: string;
  name: string;
  accountId: number | null;
  look?: unknown;
  title?: string;
  /** This device or address is banned (the connection is refused, with this reason). */
  banned?: string;
}

/** What a finished match did for a player's progress (sent to them for the end screen). */
export interface Progress {
  xp: Array<{ what: string; xp: number }>;
  before: { level: number; into: number; next: number };
  after: { level: number; into: number; next: number };
  achievements: Array<Pick<Achievement, 'id' | 'name' | 'desc' | 'title' | 'look'>>;
}

export interface UserRow {
  id: number;
  username: string;
  pass_hash: string | null;
  /** For password resets only (optional, kept once confirmed): never shown in full anywhere. */
  email?: string | null;
  email_verified?: number;
  google_sub: string | null;
  created_at: number;
  banned: number;
  muted_until: number;
  role: string;
}

const MAX_FRIENDS = 200;
/** A daily Egg comes back this long after the last one hatched. */
export const EGG_RECHARGE_MS = 24 * 3600_000;
/** "5h 12m" for a wait in ms (at least a minute). */
function eggWait(ms: number): string {
  const m = Math.max(1, Math.ceil(ms / 60000));
  return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`;
}
const RECOVERY_CODES = 8;
/** Recovery codes are typed by hand: case, spaces and dashes do not matter. */
const normCode = (c: string) => c.toUpperCase().replace(/[^A-Z0-9]/g, '');

export interface PublicProfile {
  name: string;
  joined: number;
  look: unknown;
  stats: Stats;
  recent: Array<{ match: string; place: number; outcome: string; mode: string; at: number; xp: number | null; replay: boolean }>;
  pc: number;
  online: boolean;
  progress: { xp: number; level: number; into: number; next: number };
  title: string | null;
  achievements: Array<{ id: string; at: number }>;
}

export interface FriendEntry {
  name: string;
  relation: 'friend' | 'incoming' | 'outgoing';
  online: boolean;
  activity: Presence['status'];
  matchId?: string;
}

export interface Presence {
  online: boolean;
  status: 'offline' | 'menu' | 'queue' | 'match' | 'watching' | 'private';
  matchId?: string;
}

interface Stats {
  matches: number;
  wins: number;
  catches: number;
  knockouts: number;
  eliminations: number;
  damage: number;
  bestPlace: number | null;
}

const EMPTY_STATS: Stats = { matches: 0, wins: 0, catches: 0, knockouts: 0, eliminations: 0, damage: 0, bestPlace: null };

/** One finished match for the admin's history (Accounts.logMatch). */
export interface MatchLogEntry {
  id: string;
  mode: string;
  startedAt: number;
  endedAt: number;
  seconds: number;
  winner: string | null;
  aborted: string | null;
  trainers: Array<{
    name: string; human: boolean; guest: boolean; accountId: number | null; place: number; outcome: 'win' | 'loss';
    stats: { catches: number; knockouts: number; eliminations?: number; damage: number; timeSurvived: number } | null;
    team?: Array<{ dex: string; name: string; level: number; shiny?: boolean; item?: string; moves?: string[] }>;
  }>;
}

export class Accounts {
  readonly db: DatabaseSync;
  /** Mystery Gift codes (server/gifts.ts). */
  readonly gifts: Gifts;
  readonly voteEggs: VoteEggs;
  /** Direct messages between friends (server/dms.ts). */
  readonly dms: Dms;
  /** Players' bug reports and suggestions (server/feedback.ts). */
  readonly feedback: Feedback;
  /** The running wins contest's board for /api/leaderboard (set by server/main.ts), or null. */
  contestBoard: (() => { name: string; endsAt: number; prize: string; places: Array<{ name: string; wins: number }> } | null) | null = null;
  /** Failed sign-ins per IP and per username: [count, window start]. */
  private failures = new Map<string, [number, number]>();
  private readonly google: { id: string; secret: string } | null;
  private readonly publicUrl: string | null;
  /** Starter achievements and third-slot nominations (server/starterUnlocks.ts). */
  readonly starters: StarterUnlocks;
  /** Who is online and doing what (main.ts fills this in), for the friends list. */
  presence: (userId: number) => Presence = () => ({ online: false, status: 'offline' });
  /** An API request failed (main.ts records it with the other errors). */
  onError: (e: unknown, context: Record<string, unknown>) => void = () => {};
  /** Friends lists changed for these players (main.ts pushes the new lists to them). */
  onFriendsChanged: (userIds: number[]) => void = () => {};

  constructor(dataDir: string, private readonly kind: 'live' | 'demo' | 'dev') {
    mkdirSync(dataDir, { recursive: true });
    this.db = new DatabaseSync(join(dataDir, 'almia.db'));
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE, pass_hash TEXT, google_sub TEXT UNIQUE,
        created_at INTEGER NOT NULL, banned INTEGER NOT NULL DEFAULT 0, muted_until INTEGER NOT NULL DEFAULT 0, role TEXT NOT NULL DEFAULT 'player'
      );
      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS profiles (
        user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        look TEXT, chest TEXT NOT NULL DEFAULT '[]', stats TEXT NOT NULL DEFAULT '{}'
      );
      CREATE TABLE IF NOT EXISTS pc (
        id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        entry TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS pc_user ON pc(user_id);
      CREATE TABLE IF NOT EXISTS trades (
        id INTEGER PRIMARY KEY, from_user INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        to_user INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        give_pc INTEGER NOT NULL, want_pc INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'open', created_at INTEGER NOT NULL, closed_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS trades_to ON trades(to_user, status);
      CREATE INDEX IF NOT EXISTS trades_from ON trades(from_user, status);
      CREATE TABLE IF NOT EXISTS wonder (
        id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        pc_id INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'waiting', got_pc INTEGER, partner TEXT,
        seen INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, closed_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS wonder_wait ON wonder(status, created_at);
      CREATE INDEX IF NOT EXISTS wonder_user ON wonder(user_id, status);
      CREATE TABLE IF NOT EXISTS matches (id TEXT PRIMARY KEY, ended_at INTEGER NOT NULL, summary TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS match_players (
        match_id TEXT NOT NULL, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, place INTEGER NOT NULL,
        outcome TEXT NOT NULL, stats TEXT NOT NULL, party TEXT NOT NULL, picks_left INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (match_id, user_id)
      );
      CREATE TABLE IF NOT EXISTS chat (id INTEGER PRIMARY KEY, user_id INTEGER, name TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS ratings (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, season INTEGER NOT NULL,
        rating REAL NOT NULL, rd REAL NOT NULL, vol REAL NOT NULL, games INTEGER NOT NULL DEFAULT 0, wins INTEGER NOT NULL DEFAULT 0,
        peak REAL NOT NULL, last_at INTEGER NOT NULL, PRIMARY KEY (user_id, season)
      );
      CREATE INDEX IF NOT EXISTS ratings_board ON ratings(season, rating DESC);
      CREATE TABLE IF NOT EXISTS friends (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, friend_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        status TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (user_id, friend_id)
      );
      CREATE INDEX IF NOT EXISTS friends_of ON friends(friend_id);
      CREATE TABLE IF NOT EXISTS replays (
        id TEXT PRIMARY KEY, mode TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER NOT NULL, seconds REAL NOT NULL,
        players TEXT NOT NULL, winner TEXT, bytes INTEGER NOT NULL, humans INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS replay_players (replay_id TEXT NOT NULL REFERENCES replays(id) ON DELETE CASCADE, user_id INTEGER NOT NULL, PRIMARY KEY (replay_id, user_id));
      CREATE INDEX IF NOT EXISTS replay_players_user ON replay_players(user_id);
      ${STARTER_SQL}
      CREATE TABLE IF NOT EXISTS achievements (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (user_id, id)
      );
      CREATE TABLE IF NOT EXISTS reset_tokens (
        token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, kind TEXT NOT NULL,
        created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER, email TEXT
      );
      CREATE TABLE IF NOT EXISTS recovery (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, code_hash TEXT NOT NULL, used_at INTEGER, PRIMARY KEY (user_id, code_hash)
      );
      CREATE TABLE IF NOT EXISTS devices (
        device_id TEXT NOT NULL, user_id INTEGER NOT NULL DEFAULT 0, ip TEXT NOT NULL, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL,
        PRIMARY KEY (device_id, user_id)
      );
      CREATE INDEX IF NOT EXISTS devices_user ON devices(user_id);
      CREATE TABLE IF NOT EXISTS bans (kind TEXT NOT NULL, value TEXT NOT NULL, reason TEXT NOT NULL, at INTEGER NOT NULL, until INTEGER, by_user INTEGER, PRIMARY KEY (kind, value));
      CREATE TABLE IF NOT EXISTS flags (
        id INTEGER PRIMARY KEY, user_id INTEGER, player_key TEXT NOT NULL, name TEXT NOT NULL, match_id TEXT NOT NULL, kind TEXT NOT NULL, count INTEGER NOT NULL, detail TEXT, at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS flags_at ON flags(at);
      CREATE TABLE IF NOT EXISTS mod_actions (id INTEGER PRIMARY KEY, by_user INTEGER, by_name TEXT NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL, detail TEXT, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS reports (
        id INTEGER PRIMARY KEY, reporter_id INTEGER, reporter_key TEXT NOT NULL, target TEXT NOT NULL, reason TEXT NOT NULL,
        chat_id INTEGER, at INTEGER NOT NULL, resolved INTEGER NOT NULL DEFAULT 0
      );
    `);
    this.db.exec(COLLECTION_LOG_SQL);
    // The admin dashboard's match history (server/adminApi.ts): every match that ends, with every
    // trainer in it (bots marked), from the release that added it. Older matches only have the
    // signed-in players' rows in match_players. meta.history_since says when this log began.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS match_log (
        id TEXT PRIMARY KEY, mode TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER NOT NULL, seconds REAL NOT NULL,
        winner TEXT, trainers_n INTEGER NOT NULL, humans INTEGER NOT NULL, bots INTEGER NOT NULL, aborted TEXT, trainers TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS match_log_ended ON match_log(ended_at);
      CREATE TABLE IF NOT EXISTS match_log_players (
        match_id TEXT NOT NULL REFERENCES match_log(id) ON DELETE CASCADE, user_id INTEGER NOT NULL, place INTEGER NOT NULL, outcome TEXT NOT NULL,
        PRIMARY KEY (match_id, user_id)
      );
      CREATE INDEX IF NOT EXISTS match_log_players_user ON match_log_players(user_id);
      CREATE TABLE IF NOT EXISTS daily_eggs (
        user_id INTEGER NOT NULL, day TEXT NOT NULL, dex TEXT NOT NULL, shiny INTEGER NOT NULL, tier TEXT NOT NULL, pc_id INTEGER, at INTEGER NOT NULL,
        PRIMARY KEY (user_id, day)
      );
    `);
    this.db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('history_since', ?)").run(String(Date.now()));
    // Columns added after the first release (older databases get them here).
    for (const [table, col, def] of [['match_players', 'rating_delta', 'REAL'], ['match_players', 'team_place', 'INTEGER'], ['matches', 'mode', "TEXT NOT NULL DEFAULT 'casual'"], ['profiles', 'xp', 'INTEGER NOT NULL DEFAULT 0'], ['profiles', 'title', 'TEXT'], ['match_players', 'xp', 'INTEGER'], ['users', 'last_seen', 'INTEGER'], ['daily_eggs', 'hatched_at', 'INTEGER'], ['users', 'email', 'TEXT'], ['users', 'email_verified', 'INTEGER NOT NULL DEFAULT 0']] as const) {
      const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === col)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
    }
    // Eggs hatched before hatched_at existed: the hatch time is when their PC entry was made (or,
    // if that entry is gone, when the Egg was rolled, which is earlier, so never a longer wait).
    this.db.exec(`UPDATE daily_eggs SET hatched_at = COALESCE((SELECT created_at FROM pc WHERE pc.id = daily_eggs.pc_id), at)
      WHERE pc_id IS NOT NULL AND hatched_at IS NULL`);
    this.firstFormsOnce();
    this.plainNamesOnce();
    this.glitchCopiesOnce();
    // v1: the rare-item chest was on for everyone until now and was saved into every account's
    // chest, so those items come out once (what players stored themselves stays), and chests are
    // cut to their ten slots.
    if ((this.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version < 1) {
      const rare = new Set(DEV_CHEST.map(([id]) => id));
      const rows = this.db.prepare('SELECT user_id, chest FROM profiles').all() as Array<{ user_id: number; chest: string }>;
      for (const r of rows) {
        const list = (JSON.parse(r.chest || '[]') as Array<{ id: string; count: number }>).filter((e) => e && !rare.has(e.id)).slice(0, 10);
        this.db.prepare('UPDATE profiles SET chest = ? WHERE user_id = ?').run(JSON.stringify(list), r.user_id);
      }
      this.db.exec('PRAGMA user_version = 1');
    }
    const gid = process.env.GOOGLE_CLIENT_ID;
    const gsecret = process.env.GOOGLE_CLIENT_SECRET;
    this.google = gid && gsecret ? { id: gid, secret: gsecret } : null;
    this.publicUrl = process.env.PUBLIC_URL?.replace(/\/$/, '') ?? null;
    this.starters = new StarterUnlocks(this.db, (id) => this.profile(id).stats, (id) => this.pcDexes(id), (id, dex, shiny) => this.giveReward(id, dex, shiny));
    this.gifts = new Gifts(this);
    this.voteEggs = new VoteEggs(this);
    this.dms = new Dms({
      db: this.db,
      user: (id) => this.user(id) ?? undefined,
      userByName: (name) => (this.db.prepare('SELECT * FROM users WHERE username = ? COLLATE NOCASE').get(name) as UserRow | undefined) ?? undefined,
      areFriends: (a, b) => this.areFriends(a, b),
    });
    this.feedback = new Feedback(this);
    // Expired sessions go once an hour.
    setInterval(() => this.db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now()), 3600_000).unref();
  }

  // ---------------------------------------------------------------- trading

  /**
   * Trading between accounts (guests can not trade): an offer is "my Pokémon for yours", picked
   * from both PCs. The other player accepts or declines whenever they next look; accepting swaps
   * the two PC rows in one transaction, after checking both trainers still own them. Offers that
   * involved either Pokémon are closed when it changes hands.
   */
  private async tradeApi(req: IncomingMessage, path: string, me: UserRow, send: (status: number, body: unknown) => void): Promise<void> {
    const card = (id: number): Record<string, unknown> | null => {
      const r = this.db.prepare('SELECT id, user_id, entry FROM pc WHERE id = ?').get(id) as { id: number; user_id: number; entry: string } | undefined;
      if (!r) return null;
      const e = JSON.parse(r.entry) as Record<string, unknown>;
      return { pcId: r.id, owner: r.user_id, dex: e.dex, name: e.name, level: e.level, shiny: !!e.shiny, alpha: !!e.alpha, shadow: !!e.shadow };
    };
    const nameOf = (id: number): string => (this.db.prepare('SELECT username FROM users WHERE id = ?').get(id) as { username: string } | undefined)?.username ?? '?';
    if (req.method === 'GET' && path.startsWith('/api/trade/pc/')) {
      // Someone's PC, to pick what to ask them for.
      const name = decodeURIComponent(path.slice('/api/trade/pc/'.length));
      const u = this.db.prepare('SELECT * FROM users WHERE username = ? COLLATE NOCASE').get(name) as UserRow | undefined;
      if (!u || u.banned) return send(404, { error: 'No player with that name' });
      if (u.id === me.id) return send(400, { error: "That's you!" });
      const pooled = this.pooledIds(u.id);
      const rows = (this.db.prepare('SELECT id FROM pc WHERE user_id = ? ORDER BY id').all(u.id) as Array<{ id: number }>).filter((r) => !pooled.has(r.id));
      return send(200, { name: u.username, pc: rows.map((r) => card(r.id)) });
    }
    if (req.method === 'GET' && path === '/api/trades') {
      const rows = this.db.prepare("SELECT * FROM trades WHERE status = 'open' AND (from_user = ? OR to_user = ?) ORDER BY id DESC").all(me.id, me.id) as Array<{ id: number; from_user: number; to_user: number; give_pc: number; want_pc: number; created_at: number }>;
      const offers = rows.map((t) => ({ id: t.id, from: nameOf(t.from_user), to: nameOf(t.to_user), incoming: t.to_user === me.id, give: card(t.give_pc), want: card(t.want_pc), at: t.created_at }));
      const waiting = this.db.prepare("SELECT pc_id FROM wonder WHERE user_id = ? AND status = 'waiting'").get(me.id) as { pc_id: number } | undefined;
      const news = (this.db.prepare("SELECT id, got_pc, partner, pc_id FROM wonder WHERE user_id = ? AND status = 'done' AND seen = 0 ORDER BY id").all(me.id) as Array<{ id: number; got_pc: number; partner: string; pc_id: number }>)
        .map((w) => ({ id: w.id, got: card(w.got_pc), gave: card(w.pc_id), partner: w.partner }));
      return send(200, { offers, wonder: { waiting: waiting ? card(waiting.pc_id) : null, news } });
    }
    if (req.method === 'POST' && path === '/api/wonder') return await this.wonderSend(req, me, send, card, nameOf);
    if (req.method === 'POST' && path === '/api/wonder/cancel') {
      const r = this.db.prepare("UPDATE wonder SET status = 'cancelled', closed_at = ? WHERE user_id = ? AND status = 'waiting'").run(Date.now(), me.id);
      return send(200, r.changes ? { ok: true, text: 'Taken back. It is in your PC as before' } : { error: 'Nothing is out on Wonder Trade' });
    }
    if (req.method === 'POST' && path === '/api/wonder/seen') {
      this.db.prepare("UPDATE wonder SET seen = 1 WHERE user_id = ? AND status = 'done'").run(me.id);
      return send(200, { ok: true });
    }
    if (req.method !== 'POST') return send(404, { error: 'Not found' });
    const b = await readJson(req);
    if (path === '/api/trades/offer') {
      if (this.limited(`trade:${me.id}`, 20, 3600_000)) return send(429, { error: 'Too many trade offers. Try again later' });
      const give = card(Number(b.give));
      const want = card(Number(b.want));
      if (!give || give.owner !== me.id) return send(400, { error: 'Pick one of your own Pokémon to give' });
      if (!want || want.owner === me.id) return send(400, { error: "Pick one of the other trainer's Pokémon" });
      if (this.isPooled(give.pcId as number) || this.isPooled(want.pcId as number)) return send(400, { error: 'That Pokémon is out on Wonder Trade' });
      const other = want.owner as number;
      const target = this.db.prepare('SELECT banned FROM users WHERE id = ?').get(other) as { banned: number } | undefined;
      if (!target || target.banned) return send(400, { error: 'That trainer can not trade' });
      const open = (this.db.prepare("SELECT COUNT(*) AS n FROM trades WHERE from_user = ? AND status = 'open'").get(me.id) as { n: number }).n;
      if (open >= 10) return send(400, { error: 'You have 10 offers waiting already. Cancel one first' });
      const dup = this.db.prepare("SELECT id FROM trades WHERE status = 'open' AND from_user = ? AND give_pc = ? AND want_pc = ?").get(me.id, give.pcId as number, want.pcId as number);
      if (dup) return send(400, { error: 'You already offered that trade' });
      this.fail(`trade:${me.id}`);
      this.db.prepare('INSERT INTO trades (from_user, to_user, give_pc, want_pc, created_at) VALUES (?, ?, ?, ?, ?)').run(me.id, other, give.pcId as number, want.pcId as number, Date.now());
      this.onTradesChanged([other]);
      return send(200, { ok: true, text: `Offer sent to ${nameOf(other)}: your ${give.name} for their ${want.name}` });
    }
    const t = this.db.prepare("SELECT * FROM trades WHERE id = ? AND status = 'open'").get(Number(b.id)) as { id: number; from_user: number; to_user: number; give_pc: number; want_pc: number } | undefined;
    if (!t) return send(400, { error: 'That offer is gone' });
    if (path === '/api/trades/cancel') {
      if (t.from_user !== me.id) return send(403, { error: 'Not your offer' });
      this.db.prepare("UPDATE trades SET status = 'cancelled', closed_at = ? WHERE id = ?").run(Date.now(), t.id);
      this.onTradesChanged([t.to_user]);
      return send(200, { ok: true });
    }
    if (path === '/api/trades/respond') {
      if (t.to_user !== me.id) return send(403, { error: 'Not your offer' });
      if (b.accept !== true) {
        this.db.prepare("UPDATE trades SET status = 'declined', closed_at = ? WHERE id = ?").run(Date.now(), t.id);
        this.onTradesChanged([t.from_user]);
        return send(200, { ok: true, text: 'Declined' });
      }
      // The swap: both Pokémon must still be where the offer found them.
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const g = this.db.prepare('SELECT user_id, entry FROM pc WHERE id = ?').get(t.give_pc) as { user_id: number; entry: string } | undefined;
        const w = this.db.prepare('SELECT user_id, entry FROM pc WHERE id = ?').get(t.want_pc) as { user_id: number; entry: string } | undefined;
        if (!g || !w || g.user_id !== t.from_user || w.user_id !== t.to_user || this.isPooled(t.give_pc) || this.isPooled(t.want_pc)) {
          this.db.prepare("UPDATE trades SET status = 'cancelled', closed_at = ? WHERE id = ?").run(Date.now(), t.id);
          this.db.exec('COMMIT');
          return send(400, { error: 'One of those Pokémon is not there any more, so the offer was closed' });
        }
        // One of each legendary: neither side may end up with a second.
        const dexOf = (entry: string): string => String((JSON.parse(entry) as { dex?: string }).dex ?? '');
        const dup = this.legendProblem(t.to_user, dexOf(g.entry), [t.want_pc]) ?? (this.legendProblem(t.from_user, dexOf(w.entry), [t.give_pc]) ? `${nameOf(t.from_user)} already has that legendary: one of each` : null);
        if (dup) {
          this.db.exec('ROLLBACK');
          return send(400, { error: dup });
        }
        const stamp = (entry: string, from: number): string => JSON.stringify({ ...JSON.parse(entry), fav: undefined, tradedFrom: nameOf(from), tradedAt: new Date().toISOString() });
        this.db.prepare('UPDATE pc SET user_id = ?, entry = ? WHERE id = ?').run(t.to_user, stamp(g.entry, t.from_user), t.give_pc);
        this.db.prepare('UPDATE pc SET user_id = ?, entry = ? WHERE id = ?').run(t.from_user, stamp(w.entry, t.to_user), t.want_pc);
        this.logCollection(t.from_user, 'trade:out', { pcId: t.give_pc, other: t.to_user, ref: `trade:${t.id}`, detail: JSON.parse(g.entry) });
        this.logCollection(t.to_user, 'trade:in', { pcId: t.give_pc, other: t.from_user, ref: `trade:${t.id}`, detail: JSON.parse(g.entry) });
        this.logCollection(t.to_user, 'trade:out', { pcId: t.want_pc, other: t.from_user, ref: `trade:${t.id}`, detail: JSON.parse(w.entry) });
        this.logCollection(t.from_user, 'trade:in', { pcId: t.want_pc, other: t.to_user, ref: `trade:${t.id}`, detail: JSON.parse(w.entry) });
        this.db.prepare("UPDATE trades SET status = 'done', closed_at = ? WHERE id = ?").run(Date.now(), t.id);
        // Any other open offer that involved either Pokémon is now stale.
        this.db.prepare("UPDATE trades SET status = 'cancelled', closed_at = ? WHERE status = 'open' AND (give_pc IN (?, ?) OR want_pc IN (?, ?))").run(Date.now(), t.give_pc, t.want_pc, t.give_pc, t.want_pc);
        this.db.exec('COMMIT');
      } catch (e) {
        this.db.exec('ROLLBACK');
        throw e;
      }
      this.onTradesChanged([t.from_user, t.to_user]);
      const gName = (JSON.parse((this.db.prepare('SELECT entry FROM pc WHERE id = ?').get(t.give_pc) as { entry: string }).entry) as { name: string }).name;
      return send(200, { ok: true, text: `Trade complete! ${gName} is in your PC` });
    }
    return send(404, { error: 'Not found' });
  }

  private pooledIds(userId: number): Set<number> {
    return new Set((this.db.prepare("SELECT pc_id FROM wonder WHERE user_id = ? AND status = 'waiting'").all(userId) as Array<{ pc_id: number }>).map((r) => r.pc_id));
  }

  private isPooled(pcId: number): boolean {
    return !!this.db.prepare("SELECT 1 FROM wonder WHERE pc_id = ? AND status = 'waiting'").get(pcId);
  }

  /**
   * Wonder Trade: send one Pokémon off without choosing who gets it. If another trainer has one
   * waiting, the two swap at once (oldest waiting first); otherwise it waits (still in your PC,
   * marked, and you can take it back) until the next trainer sends one. One out at a time each.
   */
  private async wonderSend(
    req: IncomingMessage,
    me: UserRow,
    send: (status: number, body: unknown) => void,
    card: (id: number) => Record<string, unknown> | null,
    nameOf: (id: number) => string,
  ): Promise<void> {
    const b = await readJson(req);
    if (this.limited(`wonder:${me.id}`, 30, 3600_000)) return send(429, { error: 'Too many Wonder Trades. Try again later' });
    const give = card(Number(b.give));
    if (!give || give.owner !== me.id) return send(400, { error: 'Pick one of your own Pokémon' });
    if (this.db.prepare("SELECT 1 FROM wonder WHERE user_id = ? AND status = 'waiting'").get(me.id)) return send(400, { error: 'You already have one out on Wonder Trade' });
    this.fail(`wonder:${me.id}`);
    const now = Date.now();
    let partnerId = 0;
    let got: Record<string, unknown> | null = null;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      // The oldest waiting that leaves neither trainer with a second of a legendary (one of each).
      const myDex = String((JSON.parse((this.db.prepare('SELECT entry FROM pc WHERE id = ?').get(give.pcId as number) as { entry: string }).entry) as { dex?: string }).dex ?? '');
      const candidates = this.db.prepare("SELECT w.id, w.user_id, w.pc_id, p.entry FROM wonder w JOIN pc p ON p.id = w.pc_id AND p.user_id = w.user_id JOIN users u ON u.id = w.user_id WHERE w.status = 'waiting' AND w.user_id != ? AND u.banned = 0 ORDER BY w.created_at LIMIT 50").all(me.id) as Array<{ id: number; user_id: number; pc_id: number; entry: string }>;
      const waiting = candidates.find((c) => {
        const theirDex = String((JSON.parse(c.entry) as { dex?: string }).dex ?? '');
        return !this.legendProblem(me.id, theirDex, [give.pcId as number]) && !this.legendProblem(c.user_id, myDex, [c.pc_id]);
      });
      if (!waiting) {
        this.db.prepare('INSERT INTO wonder (user_id, pc_id, created_at) VALUES (?, ?, ?)').run(me.id, give.pcId as number, now);
      } else {
        partnerId = waiting.user_id;
        const stamp = (id: number, from: number): string => {
          const e = (this.db.prepare('SELECT entry FROM pc WHERE id = ?').get(id) as { entry: string }).entry;
          return JSON.stringify({ ...JSON.parse(e), fav: undefined, tradedFrom: nameOf(from), tradedAt: new Date().toISOString(), wonderTrade: true });
        };
        const mine = give.pcId as number;
        const theirs = waiting.pc_id;
        const a = stamp(mine, me.id);
        const c = stamp(theirs, partnerId);
        this.db.prepare('UPDATE pc SET user_id = ?, entry = ? WHERE id = ?').run(partnerId, a, mine);
        this.db.prepare('UPDATE pc SET user_id = ?, entry = ? WHERE id = ?').run(me.id, c, theirs);
        this.logCollection(me.id, 'wonder:out', { pcId: mine, other: partnerId, ref: `wonder:${waiting.id}`, detail: JSON.parse(a) });
        this.logCollection(partnerId, 'wonder:in', { pcId: mine, other: me.id, ref: `wonder:${waiting.id}`, detail: JSON.parse(a) });
        this.logCollection(partnerId, 'wonder:out', { pcId: theirs, other: me.id, ref: `wonder:${waiting.id}`, detail: JSON.parse(c) });
        this.logCollection(me.id, 'wonder:in', { pcId: theirs, other: partnerId, ref: `wonder:${waiting.id}`, detail: JSON.parse(c) });
        this.db.prepare("UPDATE wonder SET status = 'done', got_pc = ?, partner = ?, closed_at = ? WHERE id = ?").run(mine, me.username, now, waiting.id);
        this.db.prepare("INSERT INTO wonder (user_id, pc_id, status, got_pc, partner, seen, created_at, closed_at) VALUES (?, ?, 'done', ?, ?, 1, ?, ?)").run(me.id, mine, theirs, nameOf(partnerId), now, now);
        this.db.prepare("UPDATE trades SET status = 'cancelled', closed_at = ? WHERE status = 'open' AND (give_pc IN (?, ?) OR want_pc IN (?, ?))").run(now, mine, theirs, mine, theirs);
        got = card(theirs);
      }
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    if (!got) return send(200, { ok: true, waiting: true, text: `${give.name} is out on Wonder Trade. It swaps with the next trainer who sends one` });
    this.onTradesChanged([partnerId]);
    return send(200, { ok: true, got, partner: nameOf(partnerId), text: `Wonder Trade! ${nameOf(partnerId)} sent you ${got.name}` });
  }

  /** Set by main.ts: tell these accounts (when online) their trade offers changed. */
  onTradesChanged: (userIds: number[]) => void = () => {};
  /** A direct message to hand to a player who is online (set by server/hub.ts). */
  deliverDm: (userId: number, msg: ServerMsg) => void = () => {};
  /** An account's password was changed or recovered: its game connections close (they sign in again). */
  onSignedOut: (userId: number, reason: string) => void = () => {};
  /** Email for password resets (server/mailer.ts): null when the server has no RESEND_API_KEY. */
  mailer: Mailer | null = resendMailer();

  // ---------------------------------------------------------------- identity

  /** Who a connecting browser is: their account from the session cookie, else a guest (by the key the browser keeps). */
  async identify(req: IncomingMessage): Promise<Identity> {
    const url0 = new URL(req.url ?? '/', 'http://x');
    const device = cleanDevice(url0.searchParams.get('device'));
    const ip = clientIp(req);
    const ban = this.banFor(device, ip);
    const user = this.userFromRequest(req);
    if (user) this.seeDevice(device, user.id, ip);
    else if (device) this.seeDevice(device, 0, ip);
    if (ban) return { key: `x${randomBytes(6).toString('base64url')}`, name: 'Banned', accountId: null, banned: ban };
    if (user && !user.banned) {
      const prof = this.profile(user.id);
      const look = this.wornLook(user.id, prof.look) ?? undefined;
      return { key: `u${user.id}`, name: user.username, accountId: user.id, look, title: this.title(user.id) ?? undefined };
    }
    const url = new URL(req.url ?? '/', 'http://x');
    const g = url.searchParams.get('guest') ?? '';
    const key = /^[A-Za-z0-9_-]{16,64}$/.test(g) ? g : randomBytes(12).toString('base64url');
    const n = parseInt(createHash('sha256').update(key).digest('hex').slice(0, 6), 16) % 10000;
    const look = url.searchParams.get('look');
    // Guests wear the free looks only (the rest are unlocked by playing signed in).
    return { key: `g${key}`, name: `Guest${String(n).padStart(4, '0')}`, accountId: null, look: look && /^[A-Za-z0-9_-]{1,48}$/.test(look) && isFreeLook(look) ? look : undefined };
  }

  userFromRequest(req: IncomingMessage): UserRow | null {
    const token = parseCookies(req.headers.cookie)[COOKIE];
    if (!token) return null;
    const row = this.db.prepare('SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?').get(sha256(token), Date.now()) as UserRow | undefined;
    return row ?? null;
  }

  user(id: number): UserRow | null {
    return (this.db.prepare('SELECT * FROM users WHERE id = ?').get(id) as UserRow | undefined) ?? null;
  }

  // ---------------------------------------------------------------- saves

  profile(userId: number): { look: unknown; chest: InventorySlot[]; stats: Stats } {
    const row = this.db.prepare('SELECT look, chest, stats FROM profiles WHERE user_id = ?').get(userId) as { look: string | null; chest: string; stats: string } | undefined;
    return {
      look: row?.look ? JSON.parse(row.look) : null,
      chest: row ? (JSON.parse(row.chest) as InventorySlot[]) : [],
      stats: { ...EMPTY_STATS, ...(row ? (JSON.parse(row.stats) as Partial<Stats>) : {}) },
    };
  }

  /** The chest a player's account keeps between matches (only real items, sensible counts). */
  loadChest(userId: number): InventorySlot[] {
    return this.profile(userId).chest.filter((e) => e && ITEMS[e.id] && Number.isInteger(e.count) && e.count > 0 && e.count < 10000);
  }

  saveChest(userId: number, box: Array<InventorySlot | null>, ref: string | null = null): void {
    const list = box.filter((e): e is InventorySlot => !!e).map((e) => ({ id: e.id, count: Math.min(e.count, 9999) })).slice(0, 10);
    const before = (this.db.prepare('SELECT chest FROM profiles WHERE user_id = ?').get(userId) as { chest: string } | undefined)?.chest ?? '[]';
    const after = JSON.stringify(list);
    if (before === after) return;
    this.atomically(() => {
      this.db.prepare('UPDATE profiles SET chest = ? WHERE user_id = ?').run(after, userId);
      this.logCollection(userId, 'chest', { ref, detail: { before: JSON.parse(before), after: list } });
    });
  }

  /**
   * The collection log: one row per change to a player's PC or storage chest (added from a match,
   * traded, Wonder Traded, chest changes, deleted with the account), kept for good, with a snapshot of
   * the Pokémon, so a "my Pokémon is missing" report can be traced. No foreign keys: rows outlive
   * their accounts on purpose. Call it inside the same transaction as the change.
   */
  logCollection(userId: number, action: string, o: { pcId?: number | null; other?: number | null; ref?: string | null; detail?: unknown } = {}): void {
    const name = (id: number | null | undefined) => (id ? ((this.db.prepare('SELECT username FROM users WHERE id = ?').get(id) as { username: string } | undefined)?.username ?? null) : null);
    this.db.prepare('INSERT INTO collection_log (user_id, username, action, pc_id, other_user, other_name, ref, detail, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(userId, name(userId), action, o.pcId ?? null, o.other ?? null, name(o.other), o.ref ?? null, o.detail === undefined ? null : JSON.stringify(o.detail), Date.now());
  }

  /** A player's collection history, newest first (moderators: missing-Pokémon reports). */
  collectionLog(userId: number, limit = 200): Array<Record<string, unknown>> {
    return this.db.prepare('SELECT * FROM collection_log WHERE user_id = ? OR other_user = ? ORDER BY at DESC, id DESC LIMIT ?').all(userId, userId, limit) as Array<Record<string, unknown>>;
  }

  // ---------------------------------------------------------------- the daily Egg

  /**
   * A player's current Egg: their newest daily_eggs row, unless that one hatched at least
   * EGG_RECHARGE_MS ago, in which case a new one is rolled (so its colour, the tier, shows before
   * it hatches; the Pokémon stays secret until then). An Egg comes back exactly 24 hours after the
   * last one hatched, not at a fixed time of day. The `day` column is the Egg's key: older rows
   * hold a UTC date (one Egg a calendar day, before this rule), newer ones the ISO time it became
   * ready. Rows hatched before the hatched_at column existed take their PC entry's time.
   */
  private currentEgg(userId: number, now: number): { key: string; dex: string; shiny: number; tier: string; pc_id: number | null; hatched_at: number | null } {
    type Row = { key: string; dex: string; shiny: number; tier: string; pc_id: number | null; hatched_at: number | null };
    const newest = () => this.db.prepare('SELECT day AS key, dex, shiny, tier, pc_id, hatched_at FROM daily_eggs WHERE user_id = ? ORDER BY at DESC, rowid DESC LIMIT 1').get(userId) as Row | undefined;
    const last = newest();
    if (last && (last.pc_id === null || now < (last.hatched_at ?? 0) + EGG_RECHARGE_MS)) return last;
    // The roll: a tier by the starter tiers' weights, a Pokémon in it, shiny at the wild odds.
    const readyAt = last ? (last.hatched_at ?? 0) + EGG_RECHARGE_MS : now;
    const key = new Date(readyAt).toISOString();
    const rng = new Rng(randomInt(1, 2 ** 31));
    const { tier, dex } = rollEgg(rng);
    const shiny = SpriteRegistry.hasShiny(dex) && rng.chance(CONFIG.wild.shinyChance);
    this.db.prepare('INSERT OR IGNORE INTO daily_eggs (user_id, day, dex, shiny, tier, at) VALUES (?, ?, ?, ?, ?, ?)').run(userId, key, dex, shiny ? 1 : 0, tier.id, now);
    return newest() as Row;
  }

  /**
   * The player's Egg: whether it is ready, its tier, and (once hatched) what came out and when
   * the next one is ready (`nextAt`, 24 hours after the hatch; `now` is the server's clock so the
   * page can count down without trusting its own).
   */
  eggState(userId: number, now = Date.now()): { ready: boolean; nextAt: number; now: number; tier: string; tierName: string; color: string; today: { dex: string; name: string; shiny: boolean } | null } {
    const row = this.currentEgg(userId, now);
    const t = STARTER_TIERS.find((x) => x.id === row.tier);
    const hatched = row.pc_id !== null;
    return {
      ready: !hatched, nextAt: hatched ? (row.hatched_at ?? 0) + EGG_RECHARGE_MS : now, now, tier: row.tier, tierName: t?.name ?? row.tier, color: t?.color ?? '#b8b8c8',
      today: hatched ? { dex: row.dex, name: SPECIES.get(row.dex)?.name ?? row.dex, shiny: !!row.shiny } : null,
    };
  }

  /**
   * Hatches the player's Egg into the PC (level 5). The row is marked hatched (with the time) in
   * the same unit as the PC insert, and only if it was not already, so two requests at once give
   * one Pokémon. The next Egg is ready 24 hours later.
   */
  hatchEgg(userId: number, now = Date.now()): { dex: string; name: string; shiny: boolean; tier: string; tierName: string; color: string; pcId: number; nextAt: number; now: number } | { error: string; nextAt: number; now: number } {
    const row = this.currentEgg(userId, now);
    const st = this.eggState(userId, now);
    const later = () => {
      const s2 = this.eggState(userId, now);
      return { error: `Your Egg has hatched. The next one is ready in ${eggWait(s2.nextAt - now)}`, nextAt: s2.nextAt, now };
    };
    if (!st.ready) return later();
    // One of each legendary: one they already own hatches as another.
    const dex = this.eggDex(userId, row.dex, row.tier);
    if (dex !== row.dex) {
      this.db.prepare('UPDATE daily_eggs SET dex = ? WHERE user_id = ? AND day = ? AND pc_id IS NULL').run(dex, userId, row.key);
      row.dex = dex;
    }
    const sp = SPECIES.get(row.dex);
    if (!sp) return { error: 'The Egg would not hatch, try again', nextAt: st.nextAt, now };
    try {
      const pcId = this.atomically(() => {
        const id = this.addToPc(userId, { dex: row.dex, name: sp.name, level: 5, shiny: !!row.shiny, moves: movesAt(sp, 5) }, 'egg', `egg:${row.key}`);
        const r = this.db.prepare('UPDATE daily_eggs SET pc_id = ?, hatched_at = ? WHERE user_id = ? AND day = ? AND pc_id IS NULL').run(id, now, userId, row.key);
        if (Number(r.changes) !== 1) throw new Error('already hatched');
        return id;
      });
      return { dex: row.dex, name: sp.name, shiny: !!row.shiny, tier: st.tier, tierName: st.tierName, color: st.color, pcId, nextAt: now + EGG_RECHARGE_MS, now };
    } catch {
      return later();
    }
  }

  /** Whether a player's PC holds a shiny of this species (their starter comes out shiny then). */
  /** Whether a player's PC has a shiny of this starter's line (any stage: a shiny Gengar counts for Gastly). */
  ownsShiny(userId: number, dex: string): boolean {
    return this.shinyLines(userId).includes(dex);
  }

  /**
   * Computer trainers' records over every finished public match logged (match_log): matches, wins,
   * eliminations, knockouts and catches per name, and when the log starts.
   */
  botRecords(): { since: number | null; matches: number; bots: Array<{ name: string; matches: number; wins: number; eliminations: number; knockouts: number; catches: number }> } {
    const rows = this.db.prepare("SELECT ended_at, trainers FROM match_log WHERE aborted IS NULL AND mode != 'private'").all() as Array<{ ended_at: number; trainers: string }>;
    const by = new Map<string, { name: string; matches: number; wins: number; eliminations: number; knockouts: number; catches: number }>();
    let since: number | null = null;
    for (const r of rows) {
      since = since === null ? Number(r.ended_at) : Math.min(since, Number(r.ended_at));
      let list: MatchLogEntry['trainers'];
      try {
        list = JSON.parse(r.trainers) as MatchLogEntry['trainers'];
      } catch {
        continue;
      }
      for (const t of list) {
        if (t.human) continue;
        const b = by.get(t.name) ?? { name: t.name, matches: 0, wins: 0, eliminations: 0, knockouts: 0, catches: 0 };
        b.matches++;
        if (t.outcome === 'win') b.wins++;
        b.eliminations += t.stats?.eliminations ?? 0;
        b.knockouts += t.stats?.knockouts ?? 0;
        b.catches += t.stats?.catches ?? 0;
        by.set(t.name, b);
      }
    }
    return { since, matches: rows.length, bots: [...by.values()] };
  }

  /**
   * Copies of legendaries and Mythicals: for each player, every line they hold more than one of.
   * The oldest is the original. A later one that came in by a win or an Extraction Voucher while an
   * older one was already in the PC is `suspect`: most likely their own PC starter kept again (the
   * bug fixed with the '!' starter mark). Eggs, gifts and rewards are never suspect.
   */
  duplicateLegends(): Array<{ userId: number; who: string; line: string; name: string; copies: Array<{ pcId: number; name: string; level: number; shiny: boolean; legendCatch: boolean; via: string; match: string | null; at: number; suspect: boolean; wonder: boolean }> }> {
    const rows = this.db.prepare('SELECT p.id, p.user_id, p.entry, p.created_at, u.username FROM pc p JOIN users u ON u.id = p.user_id ORDER BY p.created_at, p.id').all() as Array<{ id: number; user_id: number; entry: string; created_at: number; username: string }>;
    const groups = new Map<string, Array<{ id: number; userId: number; who: string; e: Record<string, unknown>; at: number }>>();
    for (const r of rows) {
      let e: Record<string, unknown>;
      try {
        e = JSON.parse(r.entry) as Record<string, unknown>;
      } catch {
        continue;
      }
      const dex = String(e.evolvedFrom ?? e.dex ?? '');
      const sp = SPECIES.get(dex) ?? SPECIES.get(String(e.dex ?? ''));
      if (!sp || (sp.class !== 'legendary' && sp.class !== 'mythical')) continue;
      const line = nominationBase(String(e.dex)) ?? String(e.dex);
      const k = `${r.user_id}:${line}`;
      const g = groups.get(k) ?? [];
      g.push({ id: Number(r.id), userId: Number(r.user_id), who: r.username, e, at: Number(r.created_at) });
      groups.set(k, g);
    }
    const out: ReturnType<Accounts['duplicateLegends']> = [];
    for (const [k, g] of groups) {
      if (g.length < 2) continue;
      const line = k.split(':')[1] as string;
      out.push({
        userId: g[0]!.userId, who: g[0]!.who, line, name: SPECIES.get(line)?.name ?? String(g[0]!.e.name),
        copies: g.map((c, i) => ({
          pcId: c.id, name: String(c.e.name ?? ''), level: Number(c.e.level ?? 0), shiny: !!c.e.shiny, legendCatch: !!c.e.legend,
          via: String(c.e.via ?? ''), match: typeof c.e.match === 'string' ? c.e.match : null, at: c.at,
          suspect: i > 0 && (c.e.via === 'win' || c.e.via === 'voucher') && !c.e.legend, wonder: this.isPooled(c.id),
        })),
      });
    }
    return out.sort((a, b) => b.copies.length - a.copies.length);
  }

  /** An administrator removes one copy found by duplicateLegends (never the oldest, never the last of its line). */
  removeDuplicateLegend(pcId: number, by: { id: number; name: string }): string | null {
    const g = this.duplicateLegends().find((d) => d.copies.some((c) => c.pcId === pcId));
    if (!g) return 'Not a duplicate legendary (any more)';
    const idx = g.copies.findIndex((c) => c.pcId === pcId);
    if (idx === 0) return 'That one is the original: keep it';
    if (g.copies[idx]?.wonder) return 'That one is out on Wonder Trade';
    const row = this.db.prepare('SELECT entry FROM pc WHERE id = ? AND user_id = ?').get(pcId, g.userId) as { entry: string } | undefined;
    if (!row) return 'Already gone';
    this.atomically(() => {
      this.db.prepare("UPDATE trades SET status = 'cancelled', closed_at = ? WHERE status = 'open' AND (give_pc = ? OR want_pc = ?)").run(Date.now(), pcId, pcId);
      this.logCollection(g.userId, 'remove:duplicate', { pcId, ref: `admin:${by.name}`, detail: JSON.parse(row.entry) });
      this.db.prepare('DELETE FROM pc WHERE id = ? AND user_id = ?').run(pcId, g.userId);
    });
    this.logMod(by, 'remove-duplicate', g.who, JSON.stringify({ pcId, name: g.name }));
    return null;
  }

  /** Every line a player has in their PC (each entry's species, what it evolved from, and first forms). */
  pcLines(userId: number): string[] {
    const rows = this.db.prepare("SELECT json_extract(entry, '$.dex') AS dex, json_extract(entry, '$.evolvedFrom') AS evo FROM pc WHERE user_id = ?").all(userId) as Array<{ dex: string; evo: string | null }>;
    const out = new Set<string>();
    for (const r of rows) {
      for (const d of [r.dex, r.evo]) {
        if (typeof d !== 'string') continue;
        out.add(d);
        const b = nominationBase(d);
        if (b) out.add(b);
      }
    }
    return [...out];
  }

  /** The starters a player starts as Alphas: each line they have an Alpha of in their PC (first form included). */
  alphaLines(userId: number): string[] {
    const rows = this.db.prepare("SELECT json_extract(entry, '$.dex') AS dex, json_extract(entry, '$.evolvedFrom') AS evo FROM pc WHERE user_id = ? AND json_extract(entry, '$.alpha') IN (1, 'true')").all(userId) as Array<{ dex: string; evo: string | null }>;
    const out = new Set<string>();
    for (const r of rows) {
      for (const d of [r.dex, r.evo]) {
        if (typeof d !== 'string') continue;
        out.add(d);
        const b = nominationBase(d);
        if (b) out.add(b);
      }
    }
    return [...out];
  }

  /** The starters a player starts shiny: each species they have a shiny of, and its line's first form. */
  shinyLines(userId: number): string[] {
    const rows = this.db.prepare("SELECT json_extract(entry, '$.dex') AS dex FROM pc WHERE user_id = ? AND json_extract(entry, '$.shiny') IN (1, 'true')").all(userId) as Array<{ dex: string }>;
    const out = new Set<string>();
    for (const r of rows) {
      if (typeof r.dex !== 'string') continue;
      out.add(r.dex);
      const b = nominationBase(r.dex);
      if (b) out.add(b);
    }
    return [...out];
  }

  /** The species in a player's PC (for their starter pool). */
  pcDexes(userId: number): string[] {
    const rows = this.db.prepare("SELECT json_extract(entry, '$.dex') AS dex FROM pc WHERE user_id = ?").all(userId) as Array<{ dex: string }>;
    return rows.map((r) => r.dex).filter((d) => typeof d === 'string');
  }

  /**
   * Once per database: every Pokémon already in a PC goes back to the first stage of its line, as
   * new ones do (what it was is kept in the entry as evolvedFrom, and the change is in the
   * collection log). Nothing is removed.
   */
  private firstFormsOnce(): void {
    // Versioned: run again when new first stages join the game (v2: Slakoth, Vigoroth, Scyther,
    // Tinkatink, Tinkatuff, Munna, Yamask), so older Slaking and the like go back too.
    if (this.db.prepare("SELECT 1 FROM meta WHERE key = 'pc_first_forms_v2'").get()) return;
    const rows = this.db.prepare('SELECT id, user_id, entry FROM pc').all() as Array<{ id: number; user_id: number; entry: string }>;
    let changed = 0;
    this.atomically(() => {
      for (const r of rows) {
        let e: { dex: string; name: string; level: number; moves: string[]; evolvedFrom?: string };
        try {
          e = JSON.parse(r.entry);
        } catch {
          continue;
        }
        if (typeof e.dex !== 'string') continue;
        const b = firstForm({ dex: e.dex, name: e.name, level: e.level ?? 5, moves: e.moves ?? [] });
        if (b.dex === e.dex) continue;
        const next = { ...e, dex: b.dex, name: b.name, moves: b.moves, evolvedFrom: e.evolvedFrom ?? b.from };
        this.db.prepare('UPDATE pc SET entry = ? WHERE id = ?').run(JSON.stringify(next), r.id);
        this.logCollection(r.user_id, 'first-form', { pcId: r.id, ref: 'migration', detail: { from: e.dex, to: b.dex } });
        changed++;
      }
      this.db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('pc_first_forms_v2', ?)").run(String(Date.now()));
    });
    if (changed) console.log(`PC: ${changed} Pokémon put back to their first form`);
  }

  /** PC names never carry 'Shiny', 'Alolan', 'Galarian' and the like: older entries lose the word, once. */
  /**
   * Once: takes out the shiny copies one player kept through the PC-starter glitch (8 to 12
   * November: a shiny starter from a line they owned could be won and kept again). The list was
   * checked against the collection log and approved by the game's owner on 13 November. Each entry
   * must still be in that player's PC, be the same species and shiny, and not be out on Wonder
   * Trade, or it is skipped. Every removal goes in the collection log with the full entry.
   */
  private glitchCopiesOnce(): void {
    // 13 November: Offdwight's 28 (approved first), then the sweep of every account (18 more).
    this.removeGlitchCopies('glitch_copies_offdwight_v1', [
      ['offdwight', 2650, '0007'], ['offdwight', 2672, '0007'], ['offdwight', 2676, '0007'], ['offdwight', 2777, '0007'], ['offdwight', 2488, '0246'],
      ['offdwight', 2523, '0246'], ['offdwight', 2738, '0246'], ['offdwight', 2524, '0813'], ['offdwight', 2736, '0813'], ['offdwight', 2621, '0704'],
      ['offdwight', 2740, '0704'], ['offdwight', 2556, '0129'], ['offdwight', 2678, '0129'], ['offdwight', 2630, '0374'], ['offdwight', 2703, '0374'],
      ['offdwight', 2446, '0650'], ['offdwight', 2500, '0004'], ['offdwight', 2447, '0147'], ['offdwight', 2470, '0633'], ['offdwight', 2739, '0393'],
      ['offdwight', 2704, '0158'], ['offdwight', 2749, '0258'], ['offdwight', 2727, '0885'], ['offdwight', 2705, '0728'], ['offdwight', 2668, '0968'],
      ['offdwight', 2655, '0968'], ['offdwight', 2486, '0131'], ['offdwight', 2731, '0736'],
    ]);
    this.removeGlitchCopies('glitch_copies_sweep_v1', [
      ['shanharvey', 2494, '0236'], ['shanharvey', 1971, '0401'], ['shanharvey', 2430, '0246'], ['shanharvey', 2577, '0246'], ['shanharvey', 2688, '0147'],
      ['qzarny', 2172, '0004'], ['qzarny', 2442, '0215'], ['qzarny', 2539, '0885'], ['qzarny', 2769, '0129'], ['clein', 2702, '0004'],
      ['camdoogs', 1569, '0004'], ['wizardbro', 523, '0004'], ['saiduk', 1739, '0258'], ['pochonew', 1384, '0129'], ['remsouye', 2152, '0782'],
      ['iris', 2767, '0498'], ['ander02', 2378, '0393'], ['ogoat', 2381, '0816'],
    ]);
    // 16 November: shiny release-and-recatch copies (13 to 16 November), approved by the game's
    // owner (non-shiny repeats are left alone). clein's shiny Deino has a same-level twin (3338);
    // Offdwight's shiny Dreepy is a voucher pick of a line he already had shiny. Level-checked.
    this.removeGlitchCopies('release_dupes_shiny_v1', [
      ['clein', 4052, '0633', 81], ['offdwight', 4482, '0885', 54],
    ], { shinyOnly: true, ref: 'admin:release-dupe' });
    // 16 November: copies kept by snagging another player's PC starter (13 to 16 November), approved
    // by the game's owner. Jirachi only hatches from eggs, so a kept Jirachi from a match is a copy;
    // each Rayquaza here came from a match with clein, whose own (4279) is the original. Level-checked.
    this.removeGlitchCopies('snag_copies_v1', [
      ['camdoogs', 4350, '0384', 51], ['drac', 4513, '0384', 94], ['panda9', 3878, '0385', 88], ['denjiii', 4000, '0385', 61],
      ['denjiii', 4149, '0385', 64], ['poliwhirl_guy', 4167, '0385', 47], ['clein', 4349, '0385', 10],
    ], { shinyOnly: false, ref: 'admin:snag-copy' });
  }

  /**
   * Once per key: takes out shiny copies kept through the PC-starter glitch (8 to 12 November: a
   * shiny starter from a line the player owned could be won and kept again). Each list was checked
   * against the collection log and approved by the game's owner. An entry must still belong to that
   * player, be the same species and shiny, and not be out on Wonder Trade, or it is skipped. Every
   * removal goes in the collection log with the full entry.
   */
  private removeGlitchCopies(
    key: string,
    copies: Array<[string, number, string, number?]>,
    opts: { shinyOnly: boolean; ref: string } = { shinyOnly: true, ref: 'admin:pc-starter-glitch' },
  ): void {
    if (this.db.prepare('SELECT 1 FROM meta WHERE key = ?').get(key)) return;
    let removed = 0;
    const skipped: number[] = [];
    const players = new Set<string>();
    this.atomically(() => {
      for (const [username, pcId, dex, level] of copies) {
        const owner = this.db.prepare('SELECT id FROM users WHERE lower(username) = ?').get(username) as { id: number } | undefined;
        const row = owner ? (this.db.prepare('SELECT entry FROM pc WHERE id = ? AND user_id = ?').get(pcId, owner.id) as { entry: string } | undefined) : undefined;
        let e: { dex?: string; shiny?: unknown; level?: unknown } | null = null;
        try {
          e = row ? JSON.parse(row.entry) : null;
        } catch {
          e = null;
        }
        if (!owner || !e || e.dex !== dex || (opts.shinyOnly && !e.shiny) || (level !== undefined && Number(e.level) !== level) || this.isPooled(pcId)) {
          skipped.push(pcId);
          continue;
        }
        this.db.prepare("UPDATE trades SET status = 'cancelled', closed_at = ? WHERE status = 'open' AND (give_pc = ? OR want_pc = ?)").run(Date.now(), pcId, pcId);
        this.logCollection(owner.id, 'remove:glitch-copy', { pcId, ref: opts.ref, detail: e });
        this.db.prepare('DELETE FROM pc WHERE id = ? AND user_id = ?').run(pcId, owner.id);
        players.add(username);
        removed++;
      }
      this.db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(key, JSON.stringify({ at: Date.now(), removed, skipped }));
    });
    if (removed || skipped.length) {
      console.log(`PC (${key}): removed ${removed} glitch copies${skipped.length ? `, skipped ${skipped.length} (${skipped.join(', ')})` : ''}`);
      this.logMod({ id: null, name: 'cleanup' }, 'remove-glitch-copies', [...players].join(', '), JSON.stringify({ key, removed, skipped }));
    }
  }

  private plainNamesOnce(): void {
    if (this.db.prepare("SELECT 1 FROM meta WHERE key = 'pc_plain_names_v1'").get()) return;
    const rows = this.db.prepare("SELECT id, entry FROM pc WHERE json_extract(entry, '$.name') LIKE 'Shiny %' OR json_extract(entry, '$.name') LIKE 'Alolan %' OR json_extract(entry, '$.name') LIKE 'Galarian %' OR json_extract(entry, '$.name') LIKE 'Hisuian %' OR json_extract(entry, '$.name') LIKE 'Paldean %'").all() as Array<{ id: number; entry: string }>;
    let changed = 0;
    this.atomically(() => {
      for (const r of rows) {
        let e: Record<string, unknown>;
        try {
          e = JSON.parse(r.entry) as Record<string, unknown>;
        } catch {
          continue;
        }
        const name = String(e.name ?? '').replace(/^(?:(?:Shiny|Alolan|Galarian|Hisuian|Paldean) )+/, '');
        if (!name || name === e.name) continue;
        this.db.prepare('UPDATE pc SET entry = ? WHERE id = ?').run(JSON.stringify({ ...e, name }), r.id);
        changed++;
      }
      this.db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('pc_plain_names_v1', ?)").run(String(Date.now()));
    });
    if (changed) console.log(`PC: ${changed} names made plain`);
  }

  /** A starter achievement's Pokémon into the PC (level 5, the moves it knows there). */
  private giveReward(userId: number, dex: string, shiny = false): number {
    const sp = SPECIES.get(dex);
    return this.addToPc(userId, { dex, name: sp?.name ?? dex, level: CONFIG.player.level, shiny, moves: sp ? movesAt(sp, CONFIG.player.level) : [] }, 'reward', 'starter-achievement');
  }

  /** A Pokémon into the player's PC (an extraction: a win's pick, or an Extraction Voucher). */
  addToPc(userId: number, m: { dex: string; name: string; level: number; shiny?: boolean; alpha?: boolean; legend?: boolean; shadow?: boolean; moves: string[]; heldItem?: string | null }, via: 'win' | 'voucher' | 'egg' | 'gift' | 'reward' | 'vote' | 'steven', matchId: string): number {
    // Kept at the first stage of its line (pcBase): an evolved Pokémon goes back to its first form.
    const base = firstForm(m);
    const entry = {
      uid: randomBytes(6).toString('base64url'), dex: base.dex, name: base.name, level: m.level, shiny: m.shiny || undefined, alpha: m.alpha || undefined,
      legend: m.legend || undefined, shadow: m.shadow || undefined, moves: base.moves, heldItem: m.heldItem ?? null, via, at: new Date().toISOString(), match: matchId,
      evolvedFrom: base.from,
    };
    return this.atomically(() => {
      const r = this.db.prepare('INSERT INTO pc (user_id, entry, created_at) VALUES (?, ?, ?)').run(userId, JSON.stringify(entry), Date.now());
      const pcId = Number(r.lastInsertRowid);
      this.logCollection(userId, `add:${via}`, { pcId, ref: matchId, detail: entry });
      return pcId;
    });
  }

  /**
   * The legendaries in a player's PC (legendKey: one of each, forms counted apart), leaving out
   * `except` (a PC entry on its way out, as in a trade).
   */
  ownedLegends(userId: number, except: number[] = []): string[] {
    const rows = this.db.prepare('SELECT id, entry FROM pc WHERE user_id = ?').all(userId) as Array<{ id: number; entry: string }>;
    const out = new Set<string>();
    for (const r of rows) {
      if (except.includes(Number(r.id))) continue;
      try {
        const k = legendKey(String((JSON.parse(r.entry) as { dex?: string }).dex ?? ''));
        if (k) out.add(k);
      } catch {
        /* a broken row */
      }
    }
    return [...out];
  }

  /** Why a player can't take `dex` into their PC (they already own that legendary), or null. */
  legendProblem(userId: number, dex: string, except: number[] = []): string | null {
    const k = legendKey(dex);
    if (!k || !this.ownedLegends(userId, except).includes(k)) return null;
    return `You already have ${SPECIES.get(k)?.name ?? k}: you can own one of each legendary`;
  }

  /**
   * An Egg's Pokémon made one the player may own: a legendary they already have becomes another
   * of the same tier they don't (or an Epic when they own every one).
   */
  eggDex(userId: number, dex: string, tierId: string): string {
    if (!this.legendProblem(userId, dex)) return dex;
    const owned = new Set(this.ownedLegends(userId));
    const tier = STARTER_TIERS.find((t) => t.id === tierId);
    const free = (tier?.dex ?? []).filter((d) => !owned.has(legendKey(d) ?? ''));
    const pool = free.length ? free : (STARTER_TIERS.find((t) => t.id === 'epic')?.dex ?? [dex]);
    return pool[randomInt(0, pool.length)] as string;
  }

  /** Runs `fn` as one unit (for other server modules: Mystery Gift). */
  unit<T>(fn: () => T): T {
    return this.atomically(fn);
  }

  /** Runs `fn` as one unit (a savepoint: works inside a transaction already open, or on its own). */
  private atomically<T>(fn: () => T): T {
    this.db.exec('SAVEPOINT unit');
    try {
      const out = fn();
      this.db.exec('RELEASE unit');
      return out;
    } catch (e) {
      this.db.exec('ROLLBACK TO unit');
      this.db.exec('RELEASE unit');
      throw e;
    }
  }

  /** What a Pokémon in a match goes home as (server/pcFields.ts). */
  static pcFields = pcFields;

  /**
   * A finished match: stats for every signed-in player, and extraction picks for winners (and
   * vouchers). Private matches (custom rules, friends only) keep nothing: they would be too easy to
   * farm. (`ratingDeltas` was for ranked matches, which are retired: it is always empty now.)
   */
  recordMatch(matchId: string, results: RoomResult[], mode: 'casual' | 'ranked' | 'private' = 'casual', ratingDeltas: Map<string, number> = new Map(), field = 8, xpBoost = 1): Map<string, Progress> {
    // All of a match's records, or none of them.
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = this.recordMatchNow(matchId, results, mode, ratingDeltas, field, xpBoost);
      this.db.exec('COMMIT');
      return out;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  private recordMatchNow(matchId: string, results: RoomResult[], mode: 'casual' | 'ranked' | 'private', ratingDeltas: Map<string, number>, field: number, xpBoost: number): Map<string, Progress> {
    const progress = new Map<string, Progress>();
    this.db.prepare('INSERT OR IGNORE INTO matches (id, ended_at, summary, mode) VALUES (?, ?, ?, ?)').run(matchId, Date.now(), JSON.stringify(results.map((r) => ({ name: r.name, place: r.place, outcome: r.outcome, team: r.team }))), mode);
    if (mode === 'private') return progress;
    for (const r of results) {
      if (!r.key.startsWith('u')) continue;
      const userId = Number(r.key.slice(1));
      // No more picks than Pokémon they could go to (one from a trainer's PC can't be kept).
      const picks = Math.min((r.outcome === 'win' ? 1 : 0) + r.vouchers, (r.party as Array<{ fromPc?: boolean }>).filter((m) => m && !m.fromPc).length);
      this.db.prepare('INSERT OR REPLACE INTO match_players (match_id, user_id, place, outcome, stats, party, picks_left, rating_delta) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(matchId, userId, r.place, r.outcome, JSON.stringify(r.stats), JSON.stringify(r.party), picks, ratingDeltas.get(r.key) ?? null);
      const p = this.profile(userId);
      const s = p.stats;
      s.matches++;
      if (r.outcome === 'win') s.wins++;
      s.catches += r.stats.catches;
      s.knockouts += r.stats.knockouts;
      s.eliminations += r.stats.eliminations ?? 0;
      s.damage += Math.round(r.stats.damage);
      s.bestPlace = s.bestPlace === null ? r.place : Math.min(s.bestPlace, r.place);
      this.db.prepare('UPDATE profiles SET stats = ? WHERE user_id = ?').run(JSON.stringify(s), userId);
      // XP, levels and achievements.
      const facts: MatchFacts = {
        mode, place: r.place, field, outcome: r.outcome, squad: r.team !== undefined && r.outcome === 'win', stats: r.stats,
        party: r.party.map((m) => ({ dex: m.dex, level: m.level, shiny: m.shiny, alpha: m.alpha, legend: m.legend, shadow: m.shadow })),
      };
      const lines = matchXp(facts);
      // An XP event (server/events.ts): the bonus on its own line.
      if (xpBoost > 1 && lines.length) lines.push({ what: `${xpBoost}x XP event`, xp: Math.round(lines.reduce((n, x) => n + x.xp, 0) * (xpBoost - 1)) });
      const gained = lines.reduce((n, x) => n + x.xp, 0);
      const xpBefore = this.xp(userId);
      this.db.prepare('UPDATE profiles SET xp = xp + ? WHERE user_id = ?').run(gained, userId);
      this.db.prepare('UPDATE match_players SET xp = ? WHERE match_id = ? AND user_id = ?').run(gained, matchId, userId);
      // Achievements are still recorded while hidden (ACHIEVEMENTS_ON), just not announced.
      const earnedNow = this.checkAchievements(userId, facts);
      this.starters.update(userId);
      progress.set(r.key, { xp: lines, before: levelOf(xpBefore), after: levelOf(xpBefore + gained), achievements: ACHIEVEMENTS_ON ? earnedNow : [] });
    }
    return progress;
  }

  /** When the full match log (match_log) began recording on this database. */
  historySince(): number | null {
    const r = this.db.prepare("SELECT value FROM meta WHERE key = 'history_since'").get() as { value: string } | undefined;
    return r ? Number(r.value) : null;
  }

  /** Level from XP (the same rule the game uses). */
  level(xp: number): ReturnType<typeof levelOf> {
    return levelOf(xp);
  }

  /** An account connected or disconnected just now (one write each way, never per message). */
  touchSeen(userId: number): void {
    this.db.prepare('UPDATE users SET last_seen = ? WHERE id = ?').run(Date.now(), userId);
  }

  /** A match that ended (or was called off): one row, with every trainer, for the admin's history. */
  logMatch(m: MatchLogEntry): void {
    const humans = m.trainers.filter((t) => t.human).length;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('INSERT OR IGNORE INTO match_log (id, mode, started_at, ended_at, seconds, winner, trainers_n, humans, bots, aborted, trainers) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(m.id, m.mode, m.startedAt, m.endedAt, m.seconds, m.winner, m.trainers.length, humans, m.trainers.length - humans, m.aborted, JSON.stringify(m.trainers));
      for (const t of m.trainers) {
        if (t.accountId !== null && t.human) this.db.prepare('INSERT OR IGNORE INTO match_log_players (match_id, user_id, place, outcome) VALUES (?, ?, ?, ?)').run(m.id, t.accountId, t.place, t.outcome);
      }
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  xp(userId: number): number {
    return (this.db.prepare('SELECT xp FROM profiles WHERE user_id = ?').get(userId) as { xp: number } | undefined)?.xp ?? 0;
  }

  earned(userId: number): string[] {
    return (this.db.prepare('SELECT id FROM achievements WHERE user_id = ?').all(userId) as Array<{ id: string }>).map((r) => r.id);
  }

  title(userId: number): string | null {
    const t = (this.db.prepare('SELECT title FROM profiles WHERE user_id = ?').get(userId) as { title: string | null } | undefined)?.title ?? null;
    return t && titlesFor(this.earned(userId)).includes(t) ? t : null;
  }

  /**
   * The look a player shows as: their saved one when they can wear it, else the default Ranger
   * (a saved look that is hidden now stays saved, untouched, for when it comes back). Null when
   * they never picked one.
   */
  wornLook(userId: number, look: unknown): string | null {
    if (typeof look !== 'string') return null;
    return this.canWear(userId, look) ? look : DEFAULT_LOOK;
  }

  canWear(userId: number, look: string): boolean {
    // A personal look (src/net/progression.ts PERSONAL_LOOKS): only its own account wears it.
    if (PERSONAL_LOOKS[look]) return ownsPersonalLook(look, userId);
    // Hidden looks (src/net/progression.ts SHOWN_LOOKS) can not be worn, however they were earned.
    if (!isShownLook(look)) return false;
    // A look given by a Mystery Gift code is theirs to wear.
    if (this.gifts.ownedLooks(userId).includes(look)) return true;
    return canWear(look, levelOf(this.xp(userId)).level, this.earned(userId));
  }

  /**
   * Shiny Pokémon this trainer extracted themselves (a win's pick, a voucher, Steven's prize): the
   * extractions logged since the collection log began, or, for older ones, the shinies of theirs still in
   * their PC that they did not trade for, whichever is more.
   */
  shinyExtracted(userId: number): number {
    const logged = (this.db.prepare("SELECT COUNT(*) AS n FROM collection_log WHERE user_id = ? AND action IN ('add:win', 'add:voucher', 'add:steven') AND json_extract(detail, '$.shiny') = 1").get(userId) as { n: number }).n;
    const kept = (this.db.prepare(`SELECT COUNT(*) AS n FROM pc WHERE user_id = ? AND json_extract(entry, '$.shiny') = 1 AND json_extract(entry, '$.via') IN ('win', 'voucher', 'steven')
      AND id NOT IN (SELECT pc_id FROM collection_log WHERE user_id = ? AND action IN ('trade:in', 'wonder:in') AND pc_id IS NOT NULL)`).get(userId, userId) as { n: number }).n;
    return Math.max(logged, kept);
  }

  /** Awards any achievements newly earned (after a match, or `match` null after an extraction). */
  checkAchievements(userId: number, match: MatchFacts | null): Progress['achievements'] {
    const have = new Set(this.earned(userId));
    const st = this.profile(userId).stats;
    const ctx = {
      match, life: { matches: st.matches, wins: st.wins, catches: st.catches, knockouts: st.knockouts, eliminations: st.eliminations, damage: st.damage },
      level: levelOf(this.xp(userId)).level,
      pc: (this.db.prepare('SELECT COUNT(*) AS n FROM pc WHERE user_id = ?').get(userId) as { n: number }).n,
      shinyExtracted: this.shinyExtracted(userId),
    };
    const out: Progress['achievements'] = [];
    for (const a of ACHIEVEMENTS) {
      if (have.has(a.id) || !a.check(ctx)) continue;
      this.db.prepare('INSERT OR IGNORE INTO achievements (user_id, id, at) VALUES (?, ?, ?)').run(userId, a.id, Date.now());
      out.push({ id: a.id, name: a.name, desc: a.desc, title: a.title, look: a.look });
    }
    return out;
  }

  /** Everything a trainer's profile shows anyone (in the game and at /u/<name>). */
  publicProfile(u: UserRow, prof = this.profile(u.id)): PublicProfile {
    const recent = (this.db.prepare(`SELECT m.match_id, m.place, m.outcome, m.xp, x.ended_at, x.mode, (SELECT 1 FROM replays r WHERE r.id = m.match_id) AS replay
      FROM match_players m JOIN matches x ON x.id = m.match_id WHERE m.user_id = ? ORDER BY x.ended_at DESC LIMIT 12`).all(u.id) as Array<Record<string, unknown>>)
      .map((r) => ({ match: String(r.match_id), place: Number(r.place), outcome: String(r.outcome), mode: String(r.mode), at: Number(r.ended_at), xp: r.xp === null ? null : Number(r.xp), replay: !!r.replay }));
    const pcCount = (this.db.prepare('SELECT COUNT(*) AS n FROM pc WHERE user_id = ?').get(u.id) as { n: number }).n;
    const ach = this.db.prepare('SELECT id, at FROM achievements WHERE user_id = ? ORDER BY at').all(u.id) as Array<{ id: string; at: number }>;
    const xp = this.xp(u.id);
    return {
      name: u.username, joined: u.created_at, look: this.wornLook(u.id, prof.look), stats: prof.stats, recent, pc: pcCount, online: this.presence(u.id).online,
      progress: { xp, ...levelOf(xp) }, title: this.title(u.id), achievements: ACHIEVEMENTS_ON ? ach : [],
    };
  }

  // ---------------------------------------------------------------- recovery codes

  /** Fresh recovery codes (the old ones stop working). Shown once; only their hashes are kept. */
  newRecoveryCodes(userId: number): string[] {
    const codes = Array.from({ length: RECOVERY_CODES }, () => {
      const b = randomBytes(5).toString('hex').toUpperCase();
      return `${b.slice(0, 5)}-${b.slice(5)}`;
    });
    this.db.prepare('DELETE FROM recovery WHERE user_id = ?').run(userId);
    for (const c of codes) this.db.prepare('INSERT INTO recovery (user_id, code_hash) VALUES (?, ?)').run(userId, sha256(normCode(c)));
    return codes;
  }

  /** Uses one recovery code to set a new password. */
  private useRecoveryCode(userId: number, code: string): boolean {
    const r = this.db.prepare('UPDATE recovery SET used_at = ? WHERE user_id = ? AND code_hash = ? AND used_at IS NULL').run(Date.now(), userId, sha256(normCode(code)));
    return Number(r.changes) === 1;
  }

  // ---------------------------------------------------------------- devices, bans, flags, the moderators' log

  /** Remembers which device (a random id the browser keeps) and address an account uses. */
  seeDevice(device: string | null, userId: number, ip: string): void {
    if (!device) return;
    const now = Date.now();
    this.db.prepare(`INSERT INTO devices (device_id, user_id, ip, first_seen, last_seen) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(device_id, user_id) DO UPDATE SET ip = excluded.ip, last_seen = excluded.last_seen`).run(device, userId, ip, now, now);
  }

  /** Why this device or address is banned (null: it is not). Expired bans are lifted on the way. */
  banFor(device: string | null, ip: string): string | null {
    const now = Date.now();
    this.db.prepare('DELETE FROM bans WHERE until IS NOT NULL AND until < ?').run(now);
    const row = this.db.prepare("SELECT reason FROM bans WHERE (kind = 'device' AND value = ?) OR (kind = 'ip' AND value = ?) LIMIT 1").get(device ?? '', ip) as { reason: string } | undefined;
    return row ? row.reason : null;
  }

  /** Bans an account, and with `devices` every device it used and its recent addresses (for a week). */
  ban(userId: number, reason: string, by: number | null, devices: boolean): { devices: number; ips: number } {
    const now = Date.now();
    this.db.prepare('UPDATE users SET banned = 1 WHERE id = ?').run(userId);
    this.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
    let nd = 0;
    let ni = 0;
    if (devices) {
      const rows = this.db.prepare('SELECT device_id, ip, last_seen FROM devices WHERE user_id = ?').all(userId) as Array<{ device_id: string; ip: string; last_seen: number }>;
      for (const r of rows) {
        nd += Number(this.db.prepare("INSERT OR IGNORE INTO bans (kind, value, reason, at, until, by_user) VALUES ('device', ?, ?, ?, NULL, ?)").run(r.device_id, reason, now, by).changes);
        // Addresses are shared (homes, schools): only recent ones, only for a week.
        if (now - r.last_seen < 14 * 86400_000) ni += Number(this.db.prepare("INSERT OR IGNORE INTO bans (kind, value, reason, at, until, by_user) VALUES ('ip', ?, ?, ?, ?, ?)").run(r.ip, reason, now, now + 7 * 86400_000, by).changes);
      }
    }
    return { devices: nd, ips: ni };
  }

  unban(userId: number): void {
    this.db.prepare('UPDATE users SET banned = 0 WHERE id = ?').run(userId);
    const rows = this.db.prepare('SELECT device_id, ip FROM devices WHERE user_id = ?').all(userId) as Array<{ device_id: string; ip: string }>;
    for (const r of rows) {
      this.db.prepare("DELETE FROM bans WHERE kind = 'device' AND value = ?").run(r.device_id);
      this.db.prepare("DELETE FROM bans WHERE kind = 'ip' AND value = ?").run(r.ip);
    }
  }

  /** A match's flags for one player (impossible actions the server refused). */
  addFlags(key: string, name: string, matchId: string, counts: Map<string, { n: number; detail: string }>): void {
    const userId = key.startsWith('u') ? Number(key.slice(1)) : null;
    for (const [kind, f] of counts) this.db.prepare('INSERT INTO flags (user_id, player_key, name, match_id, kind, count, detail, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(userId, key, name, matchId, kind, f.n, f.detail.slice(0, 200), Date.now());
  }

  /** A report the server files itself (cheating flags, chat strikes). */
  autoReport(target: string, reason: string): void {
    const open = this.db.prepare("SELECT 1 FROM reports WHERE target = ? AND reporter_key = 'system' AND resolved = 0 AND reason = ?").get(target, reason);
    if (!open) this.db.prepare("INSERT INTO reports (reporter_id, reporter_key, target, reason, chat_id, at) VALUES (NULL, 'system', ?, ?, NULL, ?)").run(target, reason.slice(0, 300), Date.now());
  }

  logMod(by: { id: number | null; name: string }, action: string, target: string, detail = ''): void {
    this.db.prepare('INSERT INTO mod_actions (by_user, by_name, action, target, detail, at) VALUES (?, ?, ?, ?, ?, ?)').run(by.id, by.name, action, target, detail.slice(0, 300), Date.now());
  }

  /** Mutes from chat for `minutes` (0 lifts it). */
  mute(userId: number, minutes: number): void {
    this.db.prepare('UPDATE users SET muted_until = ? WHERE id = ?').run(minutes > 0 ? Date.now() + minutes * 60_000 : 0, userId);
  }

  // ---------------------------------------------------------------- friends

  /** Friends, and requests both ways. */
  friends(userId: number): Array<{ id: number; name: string; status: 'friend' | 'incoming' | 'outgoing' }> {
    const out = this.db.prepare(`SELECT f.friend_id AS id, u.username AS name, f.status FROM friends f JOIN users u ON u.id = f.friend_id WHERE f.user_id = ? AND u.banned = 0`).all(userId) as Array<{ id: number; name: string; status: string }>;
    const inc = this.db.prepare(`SELECT f.user_id AS id, u.username AS name FROM friends f JOIN users u ON u.id = f.user_id WHERE f.friend_id = ? AND f.status = 'pending' AND u.banned = 0`).all(userId) as Array<{ id: number; name: string }>;
    return [
      ...out.map((r) => ({ id: r.id, name: r.name, status: (r.status === 'accepted' ? 'friend' : 'outgoing') as 'friend' | 'outgoing' })),
      ...inc.map((r) => ({ id: r.id, name: r.name, status: 'incoming' as const })),
    ].sort((a, b) => a.name.localeCompare(b.name));
  }

  /** The friends list as a browser shows it: each friend's relation, and for friends what they are up to. */
  friendList(userId: number): FriendEntry[] {
    return this.friends(userId).map((f) => {
      const p = f.status === 'friend' ? this.presence(f.id) : { online: false, status: 'offline' as const };
      return { name: f.name, relation: f.status, online: p.online, activity: p.status, matchId: p.matchId };
    });
  }

  areFriends(a: number, b: number): boolean {
    return !!this.db.prepare("SELECT 1 FROM friends WHERE user_id = ? AND friend_id = ? AND status = 'accepted'").get(a, b);
  }

  /** Sends a request (or accepts theirs, if they already asked). Returns what happened, for the reply. */
  addFriend(userId: number, name: string): { ok: boolean; text: string; other?: number } {
    const u = this.db.prepare('SELECT * FROM users WHERE username = ?').get(name) as UserRow | undefined;
    if (!u || u.banned) return { ok: false, text: 'No trainer by that name' };
    if (u.id === userId) return { ok: false, text: "That's you!" };
    if (this.areFriends(userId, u.id)) return { ok: false, text: `${u.username} is already your friend` };
    const count = (this.db.prepare('SELECT COUNT(*) AS n FROM friends WHERE user_id = ?').get(userId) as { n: number }).n;
    if (count >= MAX_FRIENDS) return { ok: false, text: `You can have up to ${MAX_FRIENDS} friends and requests` };
    const theirs = this.db.prepare("SELECT 1 FROM friends WHERE user_id = ? AND friend_id = ? AND status = 'pending'").get(u.id, userId);
    const now = Date.now();
    if (theirs) {
      this.db.prepare("UPDATE friends SET status = 'accepted' WHERE user_id = ? AND friend_id = ?").run(u.id, userId);
      this.db.prepare("INSERT OR REPLACE INTO friends (user_id, friend_id, status, created_at) VALUES (?, ?, 'accepted', ?)").run(userId, u.id, now);
      return { ok: true, text: `You and ${u.username} are now friends`, other: u.id };
    }
    this.db.prepare("INSERT OR IGNORE INTO friends (user_id, friend_id, status, created_at) VALUES (?, ?, 'pending', ?)").run(userId, u.id, now);
    return { ok: true, text: `Friend request sent to ${u.username}`, other: u.id };
  }

  /** Unfriends, cancels a request, or declines one. */
  removeFriend(userId: number, name: string): { ok: boolean; other?: number } {
    const u = this.db.prepare('SELECT id FROM users WHERE username = ?').get(name) as { id: number } | undefined;
    if (!u) return { ok: false };
    this.db.prepare('DELETE FROM friends WHERE (user_id = ? AND friend_id = ?) OR (user_id = ? AND friend_id = ?)').run(userId, u.id, u.id, userId);
    return { ok: true, other: u.id };
  }

  // ---------------------------------------------------------------- replays

  addReplay(r: { id: string; mode: string; startedAt: number; seconds: number; players: Array<{ name: string; place: number; human: boolean; key?: string }>; winner: string | null; bytes: number }): void {
    this.db.prepare('INSERT OR REPLACE INTO replays (id, mode, started_at, ended_at, seconds, players, winner, bytes, humans) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(r.id, r.mode, r.startedAt, Date.now(), r.seconds, JSON.stringify(r.players.map((p) => ({ name: p.name, place: p.place, human: p.human }))), r.winner, r.bytes, r.players.filter((p) => p.human).length);
    for (const p of r.players) if (p.key?.startsWith('u')) this.db.prepare('INSERT OR IGNORE INTO replay_players (replay_id, user_id) VALUES (?, ?)').run(r.id, Number(p.key.slice(1)));
  }

  /** Replays to delete so the kept ones fit in `maxBytes` (oldest first). */
  replaysOver(maxBytes: number): string[] {
    const rows = this.db.prepare('SELECT id, bytes FROM replays ORDER BY ended_at DESC').all() as Array<{ id: string; bytes: number }>;
    let total = 0;
    const out: string[] = [];
    for (const r of rows) {
      total += r.bytes;
      if (total > maxBytes) out.push(r.id);
    }
    return out;
  }

  dropReplay(id: string): void {
    this.db.prepare('DELETE FROM replays WHERE id = ?').run(id);
  }

  replayList(userId: number | null, limit = 30): unknown[] {
    const rows = (userId === null
      ? this.db.prepare("SELECT * FROM replays WHERE mode != 'private' ORDER BY humans DESC, ended_at DESC LIMIT ?").all(limit)
      : this.db.prepare('SELECT r.* FROM replays r JOIN replay_players p ON p.replay_id = r.id WHERE p.user_id = ? ORDER BY r.ended_at DESC LIMIT ?').all(userId, limit)) as Array<Record<string, unknown>>;
    return rows.map((r) => ({ id: r.id, mode: r.mode, endedAt: r.ended_at, seconds: r.seconds, players: JSON.parse(String(r.players)), winner: r.winner, humans: r.humans }));
  }

  /** Replays kept, in bytes. */
  replayBytes(): number {
    return (this.db.prepare('SELECT COALESCE(SUM(bytes), 0) AS n FROM replays').get() as { n: number }).n;
  }

  hasReplay(id: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM replays WHERE id = ?').get(id);
  }

  /** A simple per-key budget: at most `n` uses per `ms` (in memory; a restart forgives). */
  private budgets = new Map<string, number[]>();
  allow(key: string, n: number, ms: number): boolean {
    const now = Date.now();
    const list = (this.budgets.get(key) ?? []).filter((t) => now - t < ms);
    if (list.length >= n) {
      this.budgets.set(key, list);
      return false;
    }
    list.push(now);
    this.budgets.set(key, list);
    if (this.budgets.size > 50_000) this.budgets.clear();
    return true;
  }

  /** Whether this viewer may watch a replay: anyone for a public match, only its own players for a private one. */
  canWatchReplay(id: string, userId: number | null): boolean {
    const r = this.db.prepare('SELECT mode FROM replays WHERE id = ?').get(id) as { mode: string } | undefined;
    if (!r) return false;
    if (r.mode !== 'private') return true;
    return userId !== null && !!this.db.prepare('SELECT 1 FROM replay_players WHERE replay_id = ? AND user_id = ?').get(id, userId);
  }

  // ---------------------------------------------------------------- HTTP API

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://x');
    const path = url.pathname;
    const send = (status: number, body: unknown, headers: Record<string, string | string[]> = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers }).end(JSON.stringify(body));
    };
    try {
      // VibeTopList's vote callback (server/voteEgg.ts): a server, not a browser, so before the header
      // guard. The secret it carries is never logged.
      if (path === '/api/vote-callback' && (req.method === 'GET' || req.method === 'POST')) {
        const body = req.method === 'POST' ? await readForm(req).catch(() => ({})) : {};
        const r = this.voteEggs.record({ ...Object.fromEntries(url.searchParams), ...body });
        if (r.outcome && r.outcome !== 'duplicate') console.info(`[vote] ${r.outcome}`);
        return send(r.status, { ok: r.status === 200 });
      }
      if (req.method === 'POST') {
        // Cross-site forms can not set this header: a simple guard against request forgery.
        if (req.headers['x-almia'] !== '1') return send(403, { error: 'Missing header' });
      }
      const me = this.userFromRequest(req);
      if (req.method === 'GET' && path === '/api/me') {
        if (!me) return send(200, { signedIn: false, google: !!this.google, email: { on: !!this.mailer, address: null, confirmed: false } });
        const prof = this.profile(me.id);
        const earned = this.earned(me.id);
        return send(200, {
          signedIn: true, google: !!this.google, user: { id: me.id, username: me.username, role: me.role, google: !!me.google_sub, password: !!me.pass_hash }, look: this.wornLook(me.id, prof.look), stats: prof.stats,
          progress: { xp: this.xp(me.id), ...levelOf(this.xp(me.id)) }, title: this.title(me.id), titles: titlesFor(earned), achievements: earned,
          looks: this.gifts.ownedLooks(me.id),
          inbox: me.banned ? [] : this.gifts.inbox(me.id),
          email: { on: !!this.mailer, address: me.email ? maskEmail(me.email) : null, confirmed: !!me.email_verified },
        });
      }
      if (req.method === 'POST' && path === '/api/gift/redeem') {
        if (!me) return send(401, { error: 'Sign in to redeem a Mystery Gift' });
        if (me.banned) return send(403, { error: 'This account is banned' });
        const b = (await readJson(req).catch(() => ({}))) as Record<string, unknown>;
        const r = this.gifts.redeem(me.id, b.code);
        return 'error' in r ? send(400, r) : send(200, r);
      }
      // A gift (or message) from the game's makers, waiting on the online menu.
      if (req.method === 'POST' && path === '/api/inbox/claim') {
        if (!me) return send(401, { error: 'Sign in first' });
        if (me.banned) return send(403, { error: 'This account is banned' });
        const b = (await readJson(req).catch(() => ({}))) as Record<string, unknown>;
        const r = this.gifts.claim(me.id, Number(b.id));
        return 'error' in r ? send(409, r) : send(200, r);
      }
      // Feedback, suggestions and bug reports (guests too), for the admin dashboard.
      if (req.method === 'POST' && path === '/api/feedback') {
        if (me?.banned) return send(403, { error: 'This account is banned' });
        const b = (await readJson(req).catch(() => ({}))) as Record<string, unknown>;
        const r = this.feedback.submit(me ? { id: me.id, username: me.username } : null, clientIp(req), b);
        return 'error' in r ? send(400, r) : send(200, r);
      }
      if (req.method === 'GET' && path === '/api/egg') {
        if (!me) return send(401, { error: 'Sign in for a daily Egg' });
        return send(200, this.eggState(me.id));
      }
      if (req.method === 'POST' && path === '/api/egg/hatch') {
        if (!me) return send(401, { error: 'Sign in for a daily Egg' });
        if (me.banned) return send(403, { error: 'This account is banned' });
        const r = this.hatchEgg(me.id);
        return 'error' in r ? send(409, r) : send(200, r);
      }
      if (req.method === 'GET' && path === '/api/egg/vote') {
        if (!me) return send(401, { error: 'Sign in for a Vote Egg' });
        return send(200, this.voteEggs.state(me.id, me.username));
      }
      if (req.method === 'POST' && path === '/api/egg/vote/hatch') {
        if (!me) return send(401, { error: 'Sign in for a Vote Egg' });
        if (me.banned) return send(403, { error: 'This account is banned' });
        const r = this.voteEggs.hatch(me.id);
        return 'error' in r ? send(409, r) : send(200, r);
      }
      if (req.method === 'POST' && path === '/api/register') return await this.register(req, res, send);
      if (req.method === 'POST' && path === '/api/login') return await this.login(req, res, send);
      if (req.method === 'POST' && path === '/api/recover') return await this.recover(req, send);
      if (req.method === 'POST' && path === '/api/forgot') return await this.forgot(req, send);
      if (req.method === 'POST' && path === '/api/reset') return await this.resetWithLink(req, send);
      if (req.method === 'POST' && path === '/api/logout') {
        const token = parseCookies(req.headers.cookie)[COOKIE];
        if (token) this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
        return send(200, { ok: true }, { 'Set-Cookie': this.cookie(req, '', 0) });
      }
      if (req.method === 'GET' && path === '/api/auth/google') return this.googleStart(req, res);
      if (req.method === 'GET' && path === '/api/auth/google/callback') return this.googleCallback(req, res, url);
      // (Ranked play is retired: /api/season, /api/ranked and the ranked leaderboard are gone. The
      // ratings table stays in the database untouched.)
      if (req.method === 'GET' && path === '/api/replays' && !url.searchParams.get('mine')) return send(200, { replays: this.replayList(null) });
      if (req.method === 'GET' && path === '/api/leaderboard') {
        const rows = this.db.prepare("SELECT u.username, p.stats FROM profiles p JOIN users u ON u.id = p.user_id WHERE u.banned = 0 AND json_extract(p.stats, '$.wins') > 0 ORDER BY json_extract(p.stats, '$.wins') DESC, json_extract(p.stats, '$.matches') ASC LIMIT 10").all() as Array<{ username: string; stats: string }>;
        return send(200, { players: rows.map((r) => ({ name: r.username, ...JSON.parse(r.stats) })), contest: this.contestBoard?.() ?? null });
      }
      if (req.method === 'GET' && path.startsWith('/api/profile/')) {
        const name = decodeURIComponent(path.slice('/api/profile/'.length));
        const u = this.db.prepare('SELECT * FROM users WHERE username = ?').get(name) as UserRow | undefined;
        if (!u || u.banned) return send(404, { error: 'No such player' });
        const prof = this.profile(u.id);
        return send(200, this.publicProfile(u, prof));
      }
      if (!me) return send(401, { error: 'Sign in first' });
      if (me.banned) return send(403, { error: 'This account is banned' });
      if (req.method === 'GET' && path === '/api/replays') return send(200, { replays: this.replayList(me.id) });
      if (req.method === 'GET' && path === '/api/friends') {
        return send(200, { friends: this.friendList(me.id) });
      }
      if (req.method === 'POST' && (path === '/api/friends/add' || path === '/api/friends/remove')) {
        const b = await readJson(req);
        const name = String(b.name ?? '').slice(0, 32);
        if (path === '/api/friends/add') {
          if (this.limited(`friend:${me.id}`, 30, 3600_000)) return send(429, { error: 'Too many friend requests. Try again later' });
          this.fail(`friend:${me.id}`);
          const r = this.addFriend(me.id, name);
          if (r.other !== undefined) this.onFriendsChanged([me.id, r.other]);
          return send(r.ok ? 200 : 400, r.ok ? { ok: true, text: r.text } : { error: r.text });
        }
        const r = this.removeFriend(me.id, name);
        if (r.other !== undefined) this.onFriendsChanged([me.id, r.other]);
        return send(200, { ok: r.ok });
      }
      // Direct messages (server/dms.ts): a conversation, unread counts, sending, marking read.
      if (req.method === 'GET' && path === '/api/dms') {
        const r = this.dms.history(me.id, String(url.searchParams.get('with') ?? ''));
        return send('error' in r ? 404 : 200, r);
      }
      if (req.method === 'GET' && path === '/api/dms/unread') return send(200, { unread: this.dms.unread(me.id) });
      if (req.method === 'POST' && path === '/api/dms/read') {
        const b = await readJson(req);
        const other = this.db.prepare('SELECT id FROM users WHERE username = ? COLLATE NOCASE').get(String(b.with ?? '').slice(0, 32)) as { id: number } | undefined;
        if (other) this.dms.markRead(me.id, Number(other.id));
        return send(200, { ok: true });
      }
      if (req.method === 'POST' && path === '/api/dms/send') {
        const b = await readJson(req);
        const r = this.dms.send(me.id, b.to, b.text);
        if ('error' in r) return send(400, r);
        this.deliverDm(r.toId, { t: 'dm', ...r.msg });
        this.deliverDm(me.id, { t: 'dm', ...r.msg });
        return send(200, { ok: true, msg: r.msg });
      }
      if (req.method === 'GET' && path === '/api/pc') {
        const rows = this.db.prepare('SELECT id, entry FROM pc WHERE user_id = ? ORDER BY id').all(me.id) as Array<{ id: number; entry: string }>;
        const pooled = this.pooledIds(me.id);
        return send(200, { pc: rows.map((r) => ({ ...JSON.parse(r.entry), pcId: r.id, ...(pooled.has(r.id) ? { wonder: true } : {}) })) });
      }
      if (req.method === 'POST' && path === '/api/pc/release') {
        // Releasing a Pokémon: gone from this PC for good (the collection log keeps what it was).
        const b = await readJson(req);
        const id = Number(b.pcId);
        const row = Number.isInteger(id) ? (this.db.prepare('SELECT entry FROM pc WHERE id = ? AND user_id = ?').get(id, me.id) as { entry: string } | undefined) : undefined;
        if (!row) return send(404, { error: 'Not in your PC' });
        if (this.isPooled(id)) return send(400, { error: 'That Pokémon is out on Wonder Trade' });
        const count = (this.db.prepare('SELECT COUNT(*) AS n FROM pc WHERE user_id = ?').get(me.id) as { n: number }).n;
        if (count <= 1) return send(400, { error: 'Keep at least one Pokémon in your PC' });
        this.db.prepare("UPDATE trades SET status = 'cancelled', closed_at = ? WHERE status = 'open' AND (give_pc = ? OR want_pc = ?)").run(Date.now(), id, id);
        this.logCollection(me.id, 'release', { pcId: id, detail: JSON.parse(row.entry) });
        this.db.prepare('DELETE FROM pc WHERE id = ? AND user_id = ?').run(id, me.id);
        return send(200, { ok: true });
      }
      if (req.method === 'POST' && path === '/api/pc/fav') {
        // A star on a Pokémon in this account's PC (sorting only; nothing else reads it).
        const b = await readJson(req);
        const id = Number(b.pcId);
        const row = Number.isInteger(id) ? (this.db.prepare('SELECT entry FROM pc WHERE id = ? AND user_id = ?').get(id, me.id) as { entry: string } | undefined) : undefined;
        if (!row) return send(404, { error: 'Not in your PC' });
        const e = JSON.parse(row.entry) as Record<string, unknown>;
        if (b.on) e.fav = true;
        else delete e.fav;
        this.db.prepare('UPDATE pc SET entry = ? WHERE id = ? AND user_id = ?').run(JSON.stringify(e), id, me.id);
        return send(200, { ok: true });
      }
      if (path.startsWith('/api/trade') || path.startsWith('/api/wonder')) return await this.tradeApi(req, path, me, send);
      if (req.method === 'GET' && path === '/api/starters') return send(200, this.starters.info(me.id));
      if (req.method === 'POST' && path === '/api/starters/choose') {
        const b = await readJson(req);
        const err = this.starters.choose(me.id, String(b.id ?? ''), String(b.dex ?? ''));
        return err ? send(400, { error: err }) : send(200, this.starters.info(me.id));
      }
      if (req.method === 'POST' && path === '/api/starters/nominate') {
        const b = await readJson(req);
        const err = this.starters.nominate(me.id, b.dexes);
        return err ? send(400, { error: err }) : send(200, this.starters.info(me.id));
      }
      if (req.method === 'GET' && path === '/api/extract') {
        // The latest match with a pick left and a Pokémon it can still go to. One whose party has none left
        // to keep (all kept already, or from a trainer's PC) is closed, so its keep menu stops coming back.
        const rows = this.db.prepare('SELECT match_id, party, picks_left, outcome FROM match_players WHERE user_id = ? AND picks_left > 0 ORDER BY rowid DESC LIMIT 5').all(me.id) as Array<{ match_id: string; party: string; picks_left: number; outcome: string }>;
        for (const row of rows) {
          const party = JSON.parse(row.party) as Array<{ dex?: string; taken?: boolean; fromPc?: boolean; owned?: boolean }>;
          // A legendary they already have can't be kept (one of each): marked for the menu.
          const owned = new Set(this.ownedLegends(me.id));
          for (const m of party) if (m && !m.taken && owned.has(legendKey(String(m.dex ?? '')) ?? '')) m.owned = true;
          const open = party.filter((m) => m && !m.taken && !m.fromPc && !m.owned).length;
          if (open === 0) {
            this.db.prepare('UPDATE match_players SET picks_left = 0 WHERE user_id = ? AND match_id = ?').run(me.id, row.match_id);
            continue;
          }
          return send(200, { match: row.match_id, party, picks: Math.min(row.picks_left, open), outcome: row.outcome });
        }
        return send(200, { match: null });
      }
      if (req.method === 'POST' && path === '/api/extract') {
        const b = await readJson(req);
        const row = this.db.prepare('SELECT party, picks_left, outcome FROM match_players WHERE user_id = ? AND match_id = ?').get(me.id, String(b.match ?? '')) as { party: string; picks_left: number; outcome: string } | undefined;
        if (!row || row.picks_left <= 0) return send(400, { error: 'Nothing to extract from that match' });
        const party = JSON.parse(row.party) as Array<{ dex: string; name: string; level: number; shiny: boolean; moves: string[]; taken?: boolean; fromPc?: boolean }>;
        const i = Number(b.index);
        const pick = Number.isInteger(i) ? party[i] : undefined;
        if (!pick || pick.taken) return send(400, { error: 'Pick one of your Pokémon from that match' });
        if (pick.fromPc) return send(400, { error: `${pick.name} came from a trainer's PC, so it can't be kept` });
        const dup = this.legendProblem(me.id, pick.dex);
        if (dup) return send(400, { error: dup });
        pick.taken = true;
        // The PC entry and the spent pick together, or neither (a crash between them can not leave a pick to spend twice).
        this.db.exec('BEGIN IMMEDIATE');
        try {
          const left = this.db.prepare('SELECT picks_left FROM match_players WHERE user_id = ? AND match_id = ?').get(me.id, String(b.match)) as { picks_left: number } | undefined;
          if (!left || left.picks_left <= 0) {
            this.db.exec('ROLLBACK');
            return send(400, { error: 'Nothing to extract from that match' });
          }
          const pcId = this.addToPc(me.id, pick, row.outcome === 'win' ? 'win' : 'voucher', String(b.match));
          (pick as { pcId?: number }).pcId = pcId;
          // Nothing left it could go to: the rest of the picks lapse.
          const owned = new Set(this.ownedLegends(me.id));
          const open = party.filter((m) => m && !m.taken && !m.fromPc && !owned.has(legendKey(m.dex) ?? '')).length;
          this.db.prepare('UPDATE match_players SET picks_left = CASE WHEN ? = 0 THEN 0 ELSE picks_left - 1 END, party = ? WHERE user_id = ? AND match_id = ?').run(open, JSON.stringify(party), me.id, String(b.match));
          this.db.exec('COMMIT');
        } catch (e) {
          this.db.exec('ROLLBACK');
          throw e;
        }
        const earnedNow = this.checkAchievements(me.id, null);
        return send(200, { ok: true, name: pick.name, achievements: ACHIEVEMENTS_ON ? earnedNow : [] });
      }
      if (req.method === 'POST' && path === '/api/title') {
        const b = await readJson(req);
        const t = typeof b.title === 'string' ? b.title : '';
        if (t && !titlesFor(this.earned(me.id)).includes(t)) return send(400, { error: 'Earn that title first' });
        this.db.prepare('UPDATE profiles SET title = ? WHERE user_id = ?').run(t || null, me.id);
        return send(200, { ok: true, title: t || null });
      }
      if (req.method === 'POST' && path === '/api/email') return await this.setEmail(req, me, send);
      if (req.method === 'POST' && path === '/api/email/remove') {
        this.db.prepare('UPDATE users SET email = NULL, email_verified = 0 WHERE id = ?').run(me.id);
        this.db.prepare("DELETE FROM reset_tokens WHERE user_id = ? AND kind IN ('verify', 'email')").run(me.id);
        return send(200, { ok: true });
      }
      if (req.method === 'POST' && path === '/api/recovery/new') {
        if (!me.pass_hash) return send(400, { error: 'Your account signs in with Google: Google handles its recovery' });
        return send(200, { ok: true, recovery: this.newRecoveryCodes(me.id) });
      }
      if (req.method === 'POST' && path === '/api/password') {
        const b = await readJson(req);
        const cur = String(b.current ?? '');
        const next = String(b.password ?? '');
        if (!me.pass_hash) return send(400, { error: 'Your account signs in with Google' });
        if (this.limited(`pw:${me.id}`, 8, 900_000)) return send(429, { error: 'Too many tries. Wait 15 minutes' });
        if (!checkPassword(cur, me.pass_hash)) {
          this.fail(`pw:${me.id}`);
          return send(401, { error: 'Your current password is not right' });
        }
        const err = passwordProblem(next, me.username);
        if (err) return send(400, { error: err });
        this.db.prepare('UPDATE users SET pass_hash = ? WHERE id = ?').run(hashPassword(next), me.id);
        // Every other browser signed in to this account is signed out.
        const token = parseCookies(req.headers.cookie)[COOKIE] ?? '';
        this.db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?').run(me.id, sha256(token));
        this.onSignedOut(me.id, 'Your password was changed, so please sign in again');
        return send(200, { ok: true });
      }
      if (req.method === 'POST' && path === '/api/look') {
        const b = await readJson(req);
        const look = typeof b.look === 'string' && /^[A-Za-z0-9_-]{1,48}$/.test(b.look) ? b.look : null;
        if (!look) return send(400, { error: 'Pick a look' });
        if (!this.canWear(me.id, look)) return send(403, { error: isShownLook(look) ? 'That look is not unlocked yet' : 'That look is not available' });
        this.db.prepare('UPDATE profiles SET look = ? WHERE user_id = ?').run(JSON.stringify(look), me.id);
        return send(200, { ok: true });
      }
      if (req.method === 'POST' && path === '/api/rename') {
        if (!this.allow(`rename:${me.id}`, 3, 24 * 3600_000)) return send(429, { error: 'You can change your name three times a day' });
        const b = await readJson(req);
        const name = String(b.username ?? '');
        const err = this.checkUsername(name);
        if (err) return send(400, { error: err });
        try {
          this.db.prepare('UPDATE users SET username = ? WHERE id = ?').run(name, me.id);
        } catch {
          return send(409, { error: 'That name is taken' });
        }
        // Kept, so reports and trades made under the old name can still be traced.
        this.logMod({ id: me.id, name }, 'rename', name, `was ${me.username}`);
        this.logCollection(me.id, 'rename', { detail: { from: me.username, to: name } });
        return send(200, { ok: true, username: name });
      }
      if (req.method === 'POST' && path === '/api/report') {
        if (!this.allow(`report:${me.id}`, 10, 3600_000)) return send(429, { error: 'That is a lot of reports. Try again later' });
        const b = await readJson(req);
        let target = String(b.name ?? '').slice(0, 32);
        const reason = String(b.reason ?? '').slice(0, 300);
        // A direct message: only one the reporter sent or got, and its writer is who is reported.
        const dm = typeof b.dmId === 'number' ? this.dms.forReport(me.id, b.dmId) : null;
        if (typeof b.dmId === 'number' && !dm) return send(404, { error: 'No such message' });
        if (dm) target = dm.author;
        if (!target) return send(400, { error: 'Who are you reporting?' });
        this.db.prepare('INSERT INTO reports (reporter_id, reporter_key, target, reason, chat_id, dm_id, at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(me.id, `u${me.id}`, target, reason, typeof b.chatId === 'number' ? b.chatId : null, dm ? dm.id : null, Date.now());
        return send(200, { ok: true });
      }
      return send(404, { error: 'Not found' });
    } catch (e) {
      if (e instanceof BodyTooLarge) return send(413, { error: 'Too much data' });
      console.error('api error', e);
      this.onError(e, { path, method: req.method });
      if (res.headersSent) return;
      return send(500, { error: 'Something went wrong' });
    }
  }

  private checkUsername(name: string): string | null {
    if (!USERNAME.test(name)) return 'Names are 3-16 letters, numbers or _';
    if (RESERVED.has(name.toLowerCase()) || !isClean(name)) return 'Pick a different name';
    return null;
  }

  private async register(req: IncomingMessage, res: ServerResponse, send: (s: number, b: unknown, h?: Record<string, string | string[]>) => void): Promise<void> {
    const ip = clientIp(req);
    if (this.banFor(cleanDevice(String(req.headers['x-device'] ?? '')), ip)) return send(403, { error: 'New accounts can not be made from here' });
    if (this.limited(`reg:${ip}`, this.kind === 'dev' ? 100 : 5, 3600_000)) return send(429, { error: 'Too many new accounts from here. Try again later' });
    const b = await readJson(req);
    const username = String(b.username ?? '');
    const password = String(b.password ?? '');
    const err = this.checkUsername(username);
    if (err) return send(400, { error: err });
    const perr = passwordProblem(password, username);
    if (perr) return send(400, { error: perr });
    let id: number;
    try {
      id = Number(this.db.prepare('INSERT INTO users (username, pass_hash, created_at) VALUES (?, ?, ?)').run(username, hashPassword(password), Date.now()).lastInsertRowid);
    } catch {
      return send(409, { error: 'That name is taken' });
    }
    this.fail(`reg:${ip}`);
    this.db.prepare('INSERT INTO profiles (user_id) VALUES (?)').run(id);
    // No email is kept, so these codes are how a forgotten password is reset: shown once, now.
    const recovery = this.newRecoveryCodes(id);
    return send(200, { ok: true, username, recovery }, { 'Set-Cookie': this.cookie(req, this.newSession(id), SESSION_DAYS * 86400) });
  }

  private async login(req: IncomingMessage, res: ServerResponse, send: (s: number, b: unknown, h?: Record<string, string | string[]>) => void): Promise<void> {
    const ip = clientIp(req);
    const b = await readJson(req);
    const username = String(b.username ?? '');
    const password = String(b.password ?? '');
    if (this.limited(`ip:${ip}`, 20, 900_000) || this.limited(`user:${username.toLowerCase()}`, 8, 900_000)) {
      return send(429, { error: 'Too many tries. Wait 15 minutes and try again' });
    }
    const u = this.db.prepare('SELECT * FROM users WHERE username = ?').get(username) as UserRow | undefined;
    if (!u || !u.pass_hash || !checkPassword(password, u.pass_hash)) {
      this.fail(`ip:${ip}`);
      this.fail(`user:${username.toLowerCase()}`);
      return send(401, { error: 'Wrong name or password' });
    }
    if (u.banned) return send(403, { error: 'This account is banned' });
    if (this.banFor(cleanDevice(String(req.headers['x-device'] ?? '')), ip)) return send(403, { error: 'Signing in from here is blocked' });
    return send(200, { ok: true, username: u.username }, { 'Set-Cookie': this.cookie(req, this.newSession(u.id), SESSION_DAYS * 86400) });
  }

  /** A forgotten password: a recovery code sets a new one (and signs out everywhere else). */
  private async recover(req: IncomingMessage, send: (s: number, b: unknown, h?: Record<string, string | string[]>) => void): Promise<void> {
    const ip = clientIp(req);
    const b = await readJson(req);
    const username = String(b.username ?? '');
    const code = String(b.code ?? '');
    const password = String(b.password ?? '');
    if (this.limited(`rec:${ip}`, 10, 3600_000) || this.limited(`recuser:${username.toLowerCase()}`, 5, 3600_000)) return send(429, { error: 'Too many tries. Try again in an hour' });
    const u = this.db.prepare('SELECT * FROM users WHERE username = ?').get(username) as UserRow | undefined;
    // A recovery code, or a one-time reset code an administrator made for this account.
    let via: 'recovery' | 'reset' | null = null;
    if (u && u.pass_hash && !u.banned) {
      if (this.useRecoveryCode(u.id, code)) via = 'recovery';
      else if (this.useToken('admin', resetCodeHash(code), u.id) !== null) via = 'reset';
    }
    if (!u || !via) {
      this.fail(`rec:${ip}`);
      this.fail(`recuser:${username.toLowerCase()}`);
      return send(401, { error: 'That name and code do not match' });
    }
    const err = passwordProblem(password, u.username);
    if (err) {
      // The code was good: give it back so they can try a better password.
      if (via === 'reset') this.db.prepare('UPDATE reset_tokens SET used_at = NULL WHERE token_hash = ?').run(resetCodeHash(code));
      else this.db.prepare('UPDATE recovery SET used_at = NULL WHERE user_id = ? AND code_hash = ?').run(u.id, sha256(normCode(code)));
      return send(400, { error: err });
    }
    this.db.prepare('UPDATE users SET pass_hash = ? WHERE id = ?').run(hashPassword(password), u.id);
    this.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(u.id);
    this.onSignedOut(u.id, `This account was recovered with a ${via} code, so this connection was closed`);
    const left = (this.db.prepare('SELECT COUNT(*) AS n FROM recovery WHERE user_id = ? AND used_at IS NULL').get(u.id) as { n: number }).n;
    return send(200, { ok: true, username: u.username, codesLeft: left }, { 'Set-Cookie': this.cookie(req, this.newSession(u.id), SESSION_DAYS * 86400) });
  }

  // ---------------------------------------------------------------- reset codes and email

  /**
   * A one-time token for an account: 'admin' (a reset code an administrator made, typed in the
   * Forgot password box), 'email' (a reset link) or 'verify' (confirming an email address). Only
   * its hash is kept. Older unused ones of the same kind for the account stop working.
   */
  private makeToken(userId: number, kind: 'admin' | 'email' | 'verify', hash: string, ms: number, email: string | null = null): void {
    const now = Date.now();
    this.db.prepare('DELETE FROM reset_tokens WHERE (user_id = ? AND kind = ? AND used_at IS NULL) OR expires_at < ?').run(userId, kind, now - 86400_000);
    this.db.prepare('INSERT INTO reset_tokens (token_hash, user_id, kind, created_at, expires_at, email) VALUES (?, ?, ?, ?, ?, ?)').run(hash, userId, kind, now, now + ms, email);
  }

  /** Uses a token (once, before it expires): the account it is for, or null. */
  private useToken(kind: 'admin' | 'email' | 'verify', hash: string, userId?: number): { userId: number; email: string | null } | null {
    const row = this.db.prepare('SELECT user_id, email FROM reset_tokens WHERE token_hash = ? AND kind = ? AND used_at IS NULL AND expires_at > ?').get(hash, kind, Date.now()) as { user_id: number; email: string | null } | undefined;
    if (!row || (userId !== undefined && row.user_id !== userId)) return null;
    const r = this.db.prepare('UPDATE reset_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL').run(Date.now(), hash);
    return Number(r.changes) === 1 ? { userId: row.user_id, email: row.email } : null;
  }

  /**
   * For the admin dashboard: a one-time reset code for an account (24 hours). The player types it
   * in Forgot password like a recovery code. Nothing changes until it is used; making another
   * cancels the last. The code is shown to the administrator once and only its hash is kept.
   */
  adminResetCode(userId: number, by: { id: number; name: string }): { code: string; username: string; expiresAt: number } | null {
    const u = this.db.prepare('SELECT username, pass_hash FROM users WHERE id = ?').get(userId) as { username: string; pass_hash: string | null } | undefined;
    if (!u || !u.pass_hash) return null;
    const b = randomBytes(5).toString('hex').toUpperCase();
    const code = `${b.slice(0, 5)}-${b.slice(5)}`;
    this.makeToken(userId, 'admin', resetCodeHash(code), 24 * 3600_000);
    this.logMod(by, 'reset-code', u.username, 'a one-time password reset code (24 hours)');
    return { code, username: u.username, expiresAt: Date.now() + 24 * 3600_000 };
  }

  private baseUrl(req: IncomingMessage): string {
    return this.publicUrl ?? `${isHttps(req) ? 'https' : 'http'}://${req.headers.host}`;
  }

  /** Adds or changes the account's email: kept unconfirmed until the link sent to it is opened. */
  private async setEmail(req: IncomingMessage, me: UserRow, send: (s: number, b: unknown) => void): Promise<void> {
    if (!this.mailer) return send(503, { error: "Email isn't set up on this server yet" });
    if (!me.pass_hash) return send(400, { error: 'Your account signs in with Google: Google handles its recovery' });
    if (this.limited(`email:${me.id}`, 5, 3600_000)) return send(429, { error: 'Too many tries. Try again in an hour' });
    const b = await readJson(req);
    const email = String(b.email ?? '').trim().toLowerCase();
    const err = emailProblem(email);
    if (err) return send(400, { error: err });
    const token = randomBytes(24).toString('base64url');
    this.makeToken(me.id, 'verify', sha256(token), 48 * 3600_000, email);
    this.db.prepare('UPDATE users SET email = ?, email_verified = 0 WHERE id = ?').run(email, me.id);
    const m = mailBody('Confirm your email', [`This confirms the email for ${me.username} on Shadows of Almia Showdown, so you can reset your password if you forget it.`, 'If you did not ask for this, ignore this email.'], { href: `${this.baseUrl(req)}/verify-email?t=${token}`, label: 'Confirm my email' });
    const ok = await this.mailer.send({ to: email, subject: 'Confirm your email', ...m });
    if (!ok) return send(502, { error: 'The email could not be sent. Check the address and try again' });
    return send(200, { ok: true, address: maskEmail(email), confirmed: false });
  }

  /** Forgot password, by email: a reset link if the account has a confirmed email (the reply never says). */
  private async forgot(req: IncomingMessage, send: (s: number, b: unknown) => void): Promise<void> {
    const ip = clientIp(req);
    const b = await readJson(req);
    const username = String(b.username ?? '').trim().slice(0, 32);
    const reply = { ok: true, text: 'If that account has a confirmed email, a reset link is on its way. It works for one hour.' };
    if (!this.mailer) return send(503, { error: "Email isn't set up on this server yet" });
    if (this.limited(`forgot:${ip}`, 10, 3600_000) || this.limited(`forgotuser:${username.toLowerCase()}`, 3, 3600_000)) return send(429, { error: 'Too many tries. Try again in an hour' });
    const u = this.db.prepare('SELECT * FROM users WHERE username = ?').get(username) as UserRow | undefined;
    if (!u || !u.pass_hash || u.banned || !u.email || !u.email_verified) return send(200, reply);
    const token = randomBytes(24).toString('base64url');
    this.makeToken(u.id, 'email', sha256(token), 3600_000);
    const m = mailBody('Reset your password', [`Someone asked to reset the password for ${u.username}. The link works once, for one hour.`, 'If it was not you, ignore this email: your password stays the same.'], { href: `${this.baseUrl(req)}/reset-password?t=${token}`, label: 'Choose a new password' });
    void this.mailer.send({ to: u.email, subject: 'Reset your password', ...m });
    return send(200, reply);
  }

  /** The reset link's form: a new password (signs out everywhere). */
  private async resetWithLink(req: IncomingMessage, send: (s: number, b: unknown) => void): Promise<void> {
    const ip = clientIp(req);
    if (this.limited(`reset:${ip}`, 20, 3600_000)) return send(429, { error: 'Too many tries. Try again in an hour' });
    const b = await readJson(req);
    const token = String(b.token ?? '');
    const password = String(b.password ?? '');
    const hash = sha256(token);
    const t = this.useToken('email', hash);
    const u = t ? (this.db.prepare('SELECT * FROM users WHERE id = ?').get(t.userId) as UserRow | undefined) : undefined;
    if (!t || !u || u.banned) return send(400, { error: 'This link has expired or was already used. Ask for a new one in the game' });
    const err = passwordProblem(password, u.username);
    if (err) {
      this.db.prepare('UPDATE reset_tokens SET used_at = NULL WHERE token_hash = ?').run(hash);
      return send(400, { error: err });
    }
    this.db.prepare('UPDATE users SET pass_hash = ? WHERE id = ?').run(hashPassword(password), u.id);
    this.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(u.id);
    this.onSignedOut(u.id, 'Your password was reset, so please sign in again');
    return send(200, { ok: true, username: u.username });
  }

  /** The pages the emails link to: /verify-email and /reset-password (HTML, not the API). */
  handlePage(req: IncomingMessage, res: ServerResponse): void {
    const url = new URL(req.url ?? '/', 'http://x');
    const page = (status: number, html: string): void => {
      res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY' }).end(html);
    };
    const token = String(url.searchParams.get('t') ?? '');
    if (url.pathname === '/verify-email') {
      const t = /^[A-Za-z0-9_-]{20,64}$/.test(token) ? this.useToken('verify', sha256(token)) : null;
      // Confirmed only if the account still has that address (it may have been changed since).
      const r = t ? this.db.prepare('UPDATE users SET email_verified = 1 WHERE id = ? AND email = ?').run(t.userId, t.email) : null;
      return r && Number(r.changes) === 1
        ? page(200, messagePage('Email confirmed', 'If you ever forget your password, choose "Forgot your password?" when signing in and we will email you a link.', true))
        : page(400, messagePage('Link expired', 'This link has expired or was already used. You can send a new one from your profile in the game.', false));
    }
    if (url.pathname === '/reset-password') {
      if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) return page(400, messagePage('Link expired', 'This link is not complete. Ask for a new one in the game.', false));
      return page(200, resetPage(token));
    }
    page(404, messagePage('Not found', 'There is nothing here.', false));
  }

  // ---------------------------------------------------------------- Google

  private googleRedirect(req: IncomingMessage): string {
    const base = this.publicUrl ?? `${isHttps(req) ? 'https' : 'http'}://${req.headers.host}`;
    return `${base}/api/auth/google/callback`;
  }

  private googleStart(req: IncomingMessage, res: ServerResponse): void {
    if (!this.google) {
      res.writeHead(404).end('Google sign-in is not set up on this server');
      return;
    }
    const state = randomBytes(16).toString('base64url');
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const q = new URLSearchParams({
      client_id: this.google.id, redirect_uri: this.googleRedirect(req), response_type: 'code', scope: 'openid profile',
      state, code_challenge: challenge, code_challenge_method: 'S256', prompt: 'select_account',
    });
    res.writeHead(302, {
      Location: `https://accounts.google.com/o/oauth2/v2/auth?${q}`,
      'Set-Cookie': [this.cookie(req, `${state}.${verifier}`, 600, 'almia_google')],
    }).end();
  }

  private async googleCallback(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const back = (msg?: string): void => {
      res.writeHead(302, { Location: msg ? `/?signin=${encodeURIComponent(msg)}` : '/', 'Set-Cookie': [this.cookie(req, '', 0, 'almia_google')] }).end();
    };
    if (!this.google) return back('Google sign-in is not set up');
    const [state, verifier] = (parseCookies(req.headers.cookie).almia_google ?? '').split('.');
    if (!state || state !== url.searchParams.get('state') || !verifier) return back('Sign-in expired, try again');
    const code = url.searchParams.get('code');
    if (!code) return back('Sign-in was cancelled');
    const r = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code, client_id: this.google.id, client_secret: this.google.secret, redirect_uri: this.googleRedirect(req), grant_type: 'authorization_code', code_verifier: verifier }),
    });
    if (!r.ok) return back('Google sign-in failed');
    const tok = (await r.json()) as { id_token?: string };
    // Straight from Google's token endpoint over TLS with our secret: its claims can be trusted as is.
    const claims = JSON.parse(Buffer.from((tok.id_token ?? '').split('.')[1] ?? '', 'base64url').toString('utf8') || '{}') as { sub?: string; aud?: string; iss?: string; exp?: number; given_name?: string };
    if (!claims.sub || claims.aud !== this.google.id || !['https://accounts.google.com', 'accounts.google.com'].includes(claims.iss ?? '') || (claims.exp ?? 0) * 1000 < Date.now()) {
      return back('Google sign-in failed');
    }
    let u = this.db.prepare('SELECT * FROM users WHERE google_sub = ?').get(claims.sub) as UserRow | undefined;
    if (!u) {
      const base = (cleanName(claims.given_name ?? '') || 'Trainer').replace(/[^A-Za-z0-9_]/g, '').slice(0, 10) || 'Trainer';
      let name = base;
      for (let i = 0; i < 50 && (this.db.prepare('SELECT 1 FROM users WHERE username = ?').get(name) || this.checkUsername(name)); i++) name = `${base}${Math.floor(Math.random() * 9000 + 1000)}`;
      const id = Number(this.db.prepare('INSERT INTO users (username, google_sub, created_at) VALUES (?, ?, ?)').run(name, claims.sub, Date.now()).lastInsertRowid);
      this.db.prepare('INSERT INTO profiles (user_id) VALUES (?)').run(id);
      u = this.user(id) as UserRow;
    }
    if (u.banned) return back('This account is banned');
    res.writeHead(302, { Location: '/', 'Set-Cookie': [this.cookie(req, this.newSession(u.id), SESSION_DAYS * 86400), this.cookie(req, '', 0, 'almia_google')] }).end();
    return;
  }

  // ---------------------------------------------------------------- sessions and limits

  private newSession(userId: number): string {
    const token = randomBytes(32).toString('base64url');
    const now = Date.now();
    this.db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)').run(sha256(token), userId, now, now + SESSION_DAYS * 86400_000);
    return token;
  }

  private cookie(req: IncomingMessage, value: string, maxAge: number, name = COOKIE): string {
    const secure = isHttps(req) ? '; Secure' : '';
    return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
  }

  private limited(key: string, max: number, windowMs: number): boolean {
    const f = this.failures.get(key);
    if (!f) return false;
    if (Date.now() - f[1] > windowMs) {
      this.failures.delete(key);
      return false;
    }
    return f[0] >= max;
  }

  private fail(key: string): void {
    const f = this.failures.get(key);
    if (!f || Date.now() - f[1] > 3600_000) this.failures.set(key, [1, Date.now()]);
    else f[0]++;
  }
}

// ---------------------------------------------------------------- helpers

/** Why a password will not do (null: it will). */
export function passwordProblem(password: string, username: string): string | null {
  if (password.length < 8 || password.length > 200) return 'Passwords need at least 8 characters';
  if (password.toLowerCase().includes(username.toLowerCase()) || /^(password|12345678|qwertyui|11111111)/i.test(password)) return 'Pick a harder password';
  return null;
}

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$8$1$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export function checkPassword(password: string, stored: string): boolean {
  const [alg, n, r, p, salt, hash] = stored.split('$');
  if (alg !== 'scrypt' || !salt || !hash) return false;
  const want = Buffer.from(hash, 'base64');
  const got = scryptSync(password, Buffer.from(salt, 'base64'), want.length, { N: Number(n), r: Number(r), p: Number(p) });
  return got.length === want.length && timingSafeEqual(got, want);
}

/** A browser's device id (random, kept in its storage): letters, digits, - and _ only. */
export function cleanDevice(d: string | null | undefined): string | null {
  return d && /^[A-Za-z0-9_-]{16,64}$/.test(d) ? d : null;
}

/** Reset codes are typed by hand like recovery codes (case, spaces, dashes ignored), and hashed apart from them. */
function resetCodeHash(code: string): string {
  return sha256(`reset:${normCode(code)}`);
}

function sha256(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

function isHttps(req: IncomingMessage): boolean {
  return req.headers['x-forwarded-proto'] === 'https' || !!(req.socket as { encrypted?: boolean }).encrypted;
}

export function clientIp(req: IncomingMessage): string {
  // Behind Fly's proxy the real address is in Fly-Client-IP.
  return String(req.headers['fly-client-ip'] ?? req.socket.remoteAddress ?? '?');
}

/** A request body over the limit (answered 413, not treated as a server error). */
class BodyTooLarge extends Error {
  constructor() {
    super('body too large');
  }
}

/** A small request body as fields: JSON, or a form (application/x-www-form-urlencoded). */
async function readForm(req: IncomingMessage): Promise<Record<string, unknown>> {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 8192) throw new BodyTooLarge();
  }
  const t = body.trim();
  if (t.startsWith('{')) {
    try {
      const v = JSON.parse(t) as unknown;
      return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  return Object.fromEntries(new URLSearchParams(t));
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 8192) throw new BodyTooLarge();
  }
  try {
    const v = JSON.parse(body || '{}') as unknown;
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
