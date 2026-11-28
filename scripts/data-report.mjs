// Read-only report on the live database (DATA_DIR/almia.db), run on the Fly machine by the
// "Data report" workflow. Opens the file read-only and prints totals as JSON. It never reads
// passwords, password hashes, session tokens, emails or other secrets.
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';

const db = new DatabaseSync(join(process.env.DATA_DIR || '/data', 'almia.db'), { readOnly: true });
const all = (sql, ...a) => db.prepare(sql).all(...a);
const one = (sql, ...a) => db.prepare(sql).get(...a);
const has = (t) => !!one("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", t);
const out = { at: new Date().toISOString() };

if (has('match_log')) {
  const rows = all('SELECT id, mode, started_at, ended_at, seconds, winner, humans, bots, aborted, trainers FROM match_log ORDER BY started_at');
  out.matches = { total: rows.length, aborted: rows.filter((r) => r.aborted).length, since: rows[0] ? new Date(Number(rows[0].ended_at)).toISOString() : null };
  // Per day: matches, average length, average humans and computer trainers.
  const days = {};
  for (const r of rows) {
    const d = new Date(Number(r.started_at)).toISOString().slice(0, 10);
    const x = (days[d] ??= { matches: 0, seconds: 0, humans: 0, bots: 0, private: 0 });
    x.matches++;
    x.seconds += Number(r.seconds) || 0;
    x.humans += Number(r.humans) || 0;
    x.bots += Number(r.bots) || 0;
    if (r.mode === 'private') x.private++;
  }
  out.byDay = Object.fromEntries(Object.entries(days).map(([d, x]) => [d, { matches: x.matches, avgMinutes: +(x.seconds / x.matches / 60).toFixed(1), avgHumans: +(x.humans / x.matches).toFixed(1), avgBots: +(x.bots / x.matches).toFixed(1), private: x.private }]));
  // How many ran at once: the peak, and per hour (UTC) of the last 3 days the most at once.
  const ev = [];
  for (const r of rows) if (r.started_at && r.ended_at) { ev.push([Number(r.started_at), 1]); ev.push([Number(r.ended_at), -1]); }
  ev.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let cur = 0, peak = 0, peakAt = 0;
  const hourly = {};
  const cutoff = Date.now() - 3 * 86400_000;
  for (const [t, d] of ev) {
    cur += d;
    if (cur > peak) { peak = cur; peakAt = t; }
    if (t >= cutoff) { const h = new Date(t).toISOString().slice(0, 13); hourly[h] = Math.max(hourly[h] ?? 0, cur); }
  }
  out.concurrent = { peak, peakAt: peakAt ? new Date(peakAt).toISOString() : null, maxPerHourLast3Days: hourly };
  // Computer trainers: wins and eliminations (finished public matches).
  const bots = {};
  for (const r of rows) {
    if (r.aborted || r.mode === 'private') continue;
    let list;
    try { list = JSON.parse(r.trainers); } catch { continue; }
    for (const t of list) {
      if (t.human) continue;
      const b = (bots[t.name] ??= { name: t.name, matches: 0, wins: 0, top3: 0, elims: 0, kos: 0 });
      b.matches++;
      if (r.winner && t.name === r.winner) b.wins++;
      if (t.outcome === 'win') b.top3++;
      b.elims += t.stats?.eliminations ?? 0;
      b.kos += t.stats?.knockouts ?? 0;
    }
  }
  const list = Object.values(bots);
  out.botsTotal = { trainers: list.length, wins: list.reduce((a, b) => a + b.wins, 0), top3: list.reduce((a, b) => a + b.top3, 0) };
  // Where humans finish, and how they are knocked out of a match.
  const places = {};
  for (const r of rows) {
    if (r.aborted || r.mode === 'private') continue;
    let l3; try { l3 = JSON.parse(r.trainers); } catch { continue; }
    for (const t of l3) if (t.human) { const k = t.place <= 3 ? `place${t.place}` : 'place4plus'; places[k] = (places[k] ?? 0) + 1; }
  }
  out.humanPlaces = places;
  out.botsByWins = list.slice().sort((a, b) => b.wins - a.wins || b.elims - a.elims).slice(0, 20);
  out.botsByElims = list.slice().sort((a, b) => b.elims - a.elims || b.wins - a.wins).slice(0, 20);
  // Who wins: humans or computer trainers (finished public matches).
  let humanWins = 0, botWins = 0;
  for (const r of rows) {
    if (r.aborted || r.mode === 'private') continue;
    let list2;
    try { list2 = JSON.parse(r.trainers); } catch { continue; }
    const w = list2.find((t) => r.winner && t.name === r.winner);
    if (w) { if (w.human) humanWins++; else botWins++; }
  }
  out.winners = { humans: humanWins, computer: botWins };
  // How public matches really ended: a player won, one computer trainer was left, or the room
  // closed with several computer trainers still standing (the last player went out first).
  const ends = { playerWon: 0, oneComputerLeft: 0, closedWithSeveralLeft: 0, other: 0 };
  const realBot = {};
  for (const r of rows) {
    if (r.aborted || r.mode === 'private') continue;
    let l4; try { l4 = JSON.parse(r.trainers); } catch { continue; }
    const humanWin = l4.some((t) => t.human && t.outcome === 'win');
    const botsFirst = l4.filter((t) => !t.human && t.place === 1);
    if (humanWin) ends.playerWon++;
    else if (botsFirst.length === 1) { ends.oneComputerLeft++; realBot[botsFirst[0].name] = (realBot[botsFirst[0].name] ?? 0) + 1; }
    else if (botsFirst.length > 1) ends.closedWithSeveralLeft++;
    else ends.other++;
  }
  out.ends = ends;
  out.realComputerWins = realBot;
}
if (has('users')) out.accounts = { total: one('SELECT COUNT(*) n FROM users').n, last7days: one('SELECT COUNT(*) n FROM users WHERE created_at > ?', Date.now() - 7 * 86400_000).n };
if (has('feedback')) out.feedback = all("SELECT kind, status, COUNT(*) n FROM feedback GROUP BY kind, status");
if (has('pc')) {
  // Duplicate legendaries/Mythicals per player (by species line as stored).
  out.pcEntries = one('SELECT COUNT(*) n FROM pc').n;
}
// One player's recent public matches (by their in-game name), for following up a bug report.
const who = (process.env.REPORT_PLAYER || '').trim().toLowerCase();
if (who && has('match_log')) {
  const since = Date.now() - 14 * 86400_000;
  const rows = all('SELECT id, mode, started_at, ended_at, seconds, winner, aborted, trainers FROM match_log WHERE ended_at > ? ORDER BY ended_at', since);
  out.player = [];
  for (const r of rows) {
    let list; try { list = JSON.parse(r.trainers); } catch { continue; }
    const me = list.find((t) => String(t.name).toLowerCase() === who);
    if (!me) continue;
    const replay = has('replays') ? !!one('SELECT 1 FROM replays WHERE id = ?', r.id) : false;
    out.player.push({ id: r.id, mode: r.mode, ended: new Date(Number(r.ended_at)).toISOString(), minutes: +(Number(r.seconds) / 60).toFixed(1), winner: r.winner, replay, place: me.place, outcome: me.outcome, stats: me.stats, team: me.team ?? null });
  }
}
// That player's PC history (collection log) and current PC, for following up a lost-Pokémon or
// lost-shiny report: what was added, traded, released or rewritten, with the stored species and
// shiny flag. Game data only.
if (who && has('users') && has('collection_log')) {
  const u = one('SELECT id FROM users WHERE lower(username) = ?', who);
  if (u) {
    const pick = (d) => { try { const e = typeof d === 'string' ? JSON.parse(d) : d; return e && typeof e === 'object' ? { dex: e.dex, name: e.name, level: e.level, shiny: !!e.shiny, evolvedFrom: e.evolvedFrom, via: e.via } : null; } catch { return null; } };
    out.collection = all('SELECT action, pc_id, other_name, ref, detail, at FROM collection_log WHERE user_id = ? ORDER BY at DESC LIMIT 200', u.id).map((r) => {
      let det = null; try { det = r.detail ? JSON.parse(r.detail) : null; } catch {}
      const d = det && (det.dex || det.name) ? pick(det) : det && det.from ? det : det && det.entry ? pick(det.entry) : null;
      return { at: new Date(Number(r.at)).toISOString(), action: r.action, pcId: r.pc_id, other: r.other_name, ref: r.ref, mon: d };
    });
    out.pcNow = all('SELECT id, entry, created_at FROM pc WHERE user_id = ? ORDER BY id', u.id).map((r) => ({ pcId: r.id, ...pick(r.entry) }));
  }
}
// Shiny sweep (player = SHINY_SWEEP): every account's duplicate shinies, each copy sorted into a
// glitch copy (a win or voucher pick in the PC-starter glitch window, of a line the player already had
// shiny) or a later duplicate. Read-only; usernames, PC ids, species and levels only.
if (who === 'shiny_sweep' && has('pc') && has('users')) {
  const START = Date.parse('2026-11-08T22:31:00Z');
  const FIX = Date.parse('2026-11-12T15:30:00Z');
  const via = new Map();
  if (has('collection_log')) for (const r of all("SELECT pc_id, action, at FROM collection_log WHERE action LIKE 'add%'")) via.set(r.pc_id, { action: r.action, at: Number(r.at) });
  const names = new Map(all('SELECT id, username FROM users').map((u) => [u.id, u.username]));
  const groups = new Map();
  for (const r of all('SELECT id, user_id, entry, created_at FROM pc')) {
    let e; try { e = JSON.parse(r.entry); } catch { continue; }
    if (!e || !e.shiny) continue;
    const k = r.user_id + '|' + e.dex;
    if (!groups.has(k)) groups.set(k, []);
    const v = via.get(r.id);
    groups.get(k).push({ pcId: r.id, dex: e.dex, name: e.name, level: e.level, at: v ? v.at : Number(r.created_at), how: v ? v.action : 'unknown' });
  }
  const players = new Map();
  for (const [k, list] of groups) {
    if (list.length < 2) continue;
    list.sort((a, b) => a.at - b.at || a.pcId - b.pcId);
    const uid = Number(k.split('|')[0]);
    const p = players.get(uid) ?? { player: names.get(uid) ?? String(uid), glitch: [], later: [] };
    for (const x of list.slice(1)) {
      const row = { pcId: x.pcId, name: x.name, dex: x.dex, level: x.level, at: new Date(x.at).toISOString().slice(0, 16), how: x.how };
      if (x.at >= START && x.at <= FIX && /add:(win|voucher)/.test(x.how)) p.glitch.push(row); else p.later.push(row);
    }
    players.set(uid, p);
  }
  // Trades and Wonder Trades that moved a shiny or a Mythical (each received side, from the log).
  const MYTHIC = new Set(['0151', '0251', '0385', '0490', '0492', '0494', '0802', '0808']);
  if (has('collection_log')) {
    out.tradeReview = all("SELECT user_id, action, other_name, ref, detail, at FROM collection_log WHERE action IN ('trade:in', 'wonder:in') ORDER BY at").map((r) => {
      let e = null; try { e = JSON.parse(r.detail); } catch {}
      return e ? { at: new Date(Number(r.at)).toISOString().slice(0, 16), kind: r.action.split(':')[0], to: names.get(r.user_id) ?? String(r.user_id), from: r.other_name, ref: r.ref, name: e.name, dex: e.dex, level: e.level, shiny: !!e.shiny, mythic: MYTHIC.has(String(e.dex).slice(0, 4)) } : null;
    }).filter((x) => x && (x.shiny || x.mythic));
  }
  // Release-and-recatch dupes (live from 13 Nov 21:09 UTC until the fix): win or voucher picks of a
  // species the player already had in their PC (same first form) when it was picked.
  if (has('collection_log')) {
    const DUPE_FROM = Date.parse('2026-11-13T21:09:00Z');
    const adds = all("SELECT user_id, pc_id, action, detail, at FROM collection_log WHERE action LIKE 'add%' ORDER BY at");
    const pcRows = all("SELECT p.id, p.user_id, json_extract(p.entry, '$.dex') AS dex, json_extract(p.entry, '$.level') AS level, json_extract(p.entry, '$.shiny') AS shiny FROM pc p").map((x) => ({ ...x, shiny: x.shiny === 1 || x.shiny === 'true' }));
    out.logActions = all("SELECT action, COUNT(*) AS n FROM collection_log GROUP BY action ORDER BY n DESC");
    const seen = new Map();
    const out2 = new Map();
    for (const r of adds) {
      let e; try { e = JSON.parse(r.detail); } catch { continue; }
      if (!e || !e.dex) continue;
      const base = String(e.dex);
      const key = r.user_id + '|' + base;
      const had = seen.get(key) ?? 0;
      if (Number(r.at) >= DUPE_FROM && /add:(win|voucher)/.test(r.action) && had > 0) {
        const p = out2.get(r.user_id) ?? { player: names.get(r.user_id) ?? String(r.user_id), repeats: [] };
        // Twins: the player's other PC entries of this species that exist now with the same level and shininess.
        const twins = pcRows.filter((x) => x.user_id === r.user_id && x.id !== r.pc_id && x.dex === base && Number(x.level) === Number(e.level) && !!x.shiny === !!e.shiny).map((x) => x.id);
        const stillHas = pcRows.some((x) => x.id === r.pc_id);
        p.repeats.push({ pcId: r.pc_id, name: e.name, dex: base, level: e.level, shiny: !!e.shiny, at: new Date(Number(r.at)).toISOString().slice(0, 16), how: r.action, alreadyHad: had, twins, stillHas });
        out2.set(r.user_id, p);
      }
      seen.set(key, had + 1);
    }
    out.repeatPicks = [...out2.values()].sort((a, b) => b.repeats.length - a.repeats.length);
  }
  // The admins' shiny lines (for a shiny-starter question).
  out.adminShinies = all("SELECT u.username AS name, json_extract(p.entry, '$.dex') AS dex FROM pc p JOIN users u ON u.id = p.user_id WHERE u.role = 'admin' AND json_extract(p.entry, '$.shiny') IN (1, 'true')");
  out.shinySweep = [...players.values()].filter((p) => p.glitch.length || p.later.length).sort((a, b) => b.glitch.length - a.glitch.length || b.later.length - a.later.length);
}
// One species (player = DEX_0384): every add of it, with who, how, when, and whether it is still in that PC,
// plus each holder's other copies; trades and Wonder Trades of it from the log.
if (who.startsWith('dex_') && has('collection_log')) {
  const want = who.slice(4);
  const names2 = new Map(all('SELECT id, username FROM users').map((u) => [u.id, u.username]));
  const pcNowIds = new Set(all("SELECT id FROM pc WHERE json_extract(entry, '$.dex') LIKE ?", want + '%').map((r) => r.id));
  out.dexAdds = all("SELECT user_id, pc_id, action, ref, detail, at FROM collection_log WHERE (action LIKE 'add%' OR action IN ('trade:in','wonder:in','release','remove:glitch-copy','remove:duplicate')) ORDER BY at").map((r) => {
    let e = null; try { e = JSON.parse(r.detail); } catch {}
    if (!e || !String(e.dex ?? '').startsWith(want)) return null;
    return { at: new Date(Number(r.at)).toISOString().slice(0, 16), player: names2.get(r.user_id) ?? String(r.user_id), action: r.action, pcId: r.pc_id, dex: e.dex, level: e.level, shiny: !!e.shiny, fromPc: !!e.fromPc, ref: r.ref, stillThere: pcNowIds.has(r.pc_id) };
  }).filter(Boolean);
  // Each win or voucher pick: who else was in that match, and which of them already had this species in their PC then.
  const holdersAt = all("SELECT p.user_id, p.created_at FROM pc p WHERE json_extract(p.entry, '$.dex') LIKE ?", want + '%');
  const loggedAt = all("SELECT user_id, at, action FROM collection_log WHERE action LIKE 'add%' OR action IN ('trade:in','wonder:in')").filter(() => true);
  out.dexPickMatches = out.dexAdds.filter((x) => /add:(win|voucher)/.test(x.action)).map((x) => {
    const t = Date.parse(x.at + ':00Z') + 60000;
    const players = has('match_players') ? all('SELECT user_id, outcome FROM match_players WHERE match_id = ?', x.ref) : [];
    return { pcId: x.pcId, by: x.player, match: x.ref, players: players.map((r) => ({ player: names2.get(r.user_id) ?? String(r.user_id), outcome: r.outcome, hadOne: holdersAt.some((h) => h.user_id === r.user_id && Number(h.created_at) < t - 60000) || out.dexAdds.some((a) => a.player === (names2.get(r.user_id) ?? '') && Date.parse(a.at + ':00Z') < t - 60000 && !/remove|release|out/.test(a.action)) })) };
  });
  out.dexHolders = all("SELECT u.username AS player, p.id AS pcId, json_extract(p.entry, '$.dex') AS dex, json_extract(p.entry, '$.level') AS level, json_extract(p.entry, '$.shiny') AS shiny, p.created_at FROM pc p JOIN users u ON u.id = p.user_id WHERE json_extract(p.entry, '$.dex') LIKE ? ORDER BY u.username, p.id", want + '%').map((r) => ({ ...r, created_at: new Date(Number(r.created_at)).toISOString().slice(0, 16) }));
}
// Name search (player = FIND_text): usernames close to it, with sign-up and last match dates. Names only.
if (who.startsWith('find_') && has('users')) {
  const q = who.slice(5).replace(/[^a-z0-9]/g, '');
  // const lev = (a, b) => { const d = Array.from({ length: a.length + 1 }, (_, i) => [i]); for (let j = 1; j <= b.length; j++) d[0][j] = j; for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); return d[a.length][b.length]; };
  let lastPlay = new Map(); try { lastPlay = new Map(all('SELECT user_id, MAX(at) AS t FROM collection_log GROUP BY user_id').map((r) => [r.user_id, r.t])); } catch {}
  // Everyone who joined in the last 3 days, names only (matching is done by whoever reads the report).
  const since = Date.now() - 3 * 86400000;
  out.nameSearch = all('SELECT id, username, created_at FROM users WHERE created_at >= ? ORDER BY created_at', since).map((u) => {
    const t = lastPlay.get(u.id);
    return { username: u.username, joined: new Date(Number(u.created_at)).toISOString().slice(0, 16), lastActive: t ? new Date(Number(t)).toISOString().slice(0, 16) : null };
  });
}
// Keeps audit (player = KEEPS_AUDIT): every win or voucher keep since the last deploy (17 Nov 02:18 UTC)
// of a line the keeper already had, with what the PC entry says (caught as a legend, shadow, item,
// moves), what the match recorded for that Pokémon, and anything of that line the keeper moved out
// (trade, Wonder Trade, release) in the 30 minutes before the match started. Read-only, game data only.
if (who === 'keeps_audit' && has('collection_log') && has('pc')) {
  const FROM = Date.parse('2026-11-17T02:18:00Z');
  const names3 = new Map(all('SELECT id, username FROM users').map((u) => [u.id, u.username]));
  const base4 = (d) => String(d ?? '').slice(0, 4);
  const log = all("SELECT user_id, pc_id, action, ref, detail, at FROM collection_log ORDER BY at");
  const lineOf = new Map();
  const det = (r) => { try { const e = JSON.parse(r.detail); return e && (e.dex ? e : e.entry ? e.entry : e.from ? e.from : null); } catch { return null; } };
  for (const r of log) { const e = det(r); if (e && e.dex && r.pc_id) lineOf.set(r.pc_id, base4(e.dex)); }
  const had = new Map();
  out.keepsAudit = [];
  for (const r of log) {
    const e = det(r);
    if (!e || !e.dex) continue;
    const k = r.user_id + '|' + base4(e.dex);
    const n = had.get(k) ?? 0;
    if (/^add/.test(r.action) || r.action === 'trade:in' || r.action === 'wonder:in') had.set(k, n + 1);
    if (/^(release|trade:out|wonder:out|remove)/.test(r.action)) had.set(k, Math.max(0, n - 1));
    if (!(Number(r.at) >= FROM && /add:(win|voucher)/.test(r.action) && n > 0)) continue;
    const ml = has('match_log') ? one('SELECT started_at, trainers FROM match_log WHERE id = ?', r.ref) : null;
    const start = ml ? Number(ml.started_at) : Number(r.at) - 900000;
    let partyMon = null;
    const mp = has('match_players') ? one('SELECT party FROM match_players WHERE match_id = ? AND user_id = ?', r.ref, r.user_id) : null;
    if (mp) { try { const party = JSON.parse(mp.party); partyMon = party.find((m) => m && m.pcId === r.pc_id) ?? party.find((m) => m && m.taken && base4(m.dex) === base4(e.dex) && m.level === e.level) ?? null; } catch {} }
    let team = null;
    if (ml) { try { const me = JSON.parse(ml.trainers).find((t) => String(t.name).toLowerCase() === String(names3.get(r.user_id) ?? '').toLowerCase()); team = me && me.team ? me.team.map((m) => (typeof m === 'string' ? m : m.name + ' ' + m.level)).join(', ') : null; } catch {} }
    const movedOut = log.filter((x) => x.user_id === r.user_id && Number(x.at) >= start - 1800000 && Number(x.at) <= Number(r.at) && /^(release|trade:out|wonder:out)/.test(x.action) && (lineOf.get(x.pc_id) === base4(e.dex) || base4((det(x) || {}).dex) === base4(e.dex))).map((x) => ({ action: x.action, at: new Date(Number(x.at)).toISOString().slice(0, 16), pcId: x.pc_id, ref: x.ref }));
    const backIn = log.filter((x) => x.user_id === r.user_id && Number(x.at) > Number(r.at) && Number(x.at) <= Number(r.at) + 6 * 3600000 && /^(trade:in|wonder:in)/.test(x.action) && base4((det(x) || {}).dex) === base4(e.dex)).map((x) => ({ action: x.action, at: new Date(Number(x.at)).toISOString().slice(0, 16), pcId: x.pc_id, ref: x.ref }));
    out.keepsAudit.push({ player: names3.get(r.user_id) ?? String(r.user_id), name: e.name, dex: e.dex, level: e.level, shiny: !!e.shiny, legend: !!e.legend, shadow: !!e.shadow, item: e.heldItem ?? null, moves: e.moves ?? null, how: r.action, at: new Date(Number(r.at)).toISOString().slice(0, 16), match: r.ref, matchStart: ml ? new Date(start).toISOString().slice(0, 16) : null, alreadyHad: n, partyMon: partyMon ? { fromPc: !!partyMon.fromPc, legend: !!partyMon.legend, level: partyMon.level } : null, team, movedOut, backIn });
  }
  out.keepsAuditSummary = { keeps: out.keepsAudit.length, withMovedOut: out.keepsAudit.filter((x) => x.movedOut.length).length, legendFlag: out.keepsAudit.filter((x) => x.legend).length };
}

// What happened while the owner was away: MONITOR_<days> (default 7). Feedback, player reports with
// the reported chat line, public chat, moderation, flags, new accounts and server errors. Never reads
// passwords, tokens, emails, IPs or private messages.
if (who.startsWith('monitor')) {
  const days = Math.min(30, Number(who.split('_')[1]) || 7);
  const since = Date.now() - days * 86400000;
  const t = (ms) => new Date(Number(ms)).toISOString().slice(0, 16);
  const nm = new Map(has('users') ? all('SELECT id, username FROM users').map((u) => [u.id, u.username]) : []);
  const m = (out.monitor = { days, since: t(since) });
  if (has('users')) {
    m.newAccounts = one('SELECT COUNT(*) n FROM users WHERE created_at >= ?', since).n;
    m.accountsByDay = all("SELECT date(created_at/1000,'unixepoch') d, COUNT(*) n FROM users WHERE created_at >= ? GROUP BY d ORDER BY d", since);
    m.bannedOrMuted = { banned: one('SELECT COUNT(*) n FROM users WHERE banned = 1').n, mutedNow: one('SELECT COUNT(*) n FROM users WHERE muted_until > ?', Date.now()).n };
  }
  if (has('match_log_players') && has('match_log')) {
    const cols = all('PRAGMA table_info(match_log)').map((c) => c.name);
    const at = cols.includes('ended_at') ? 'ended_at' : cols.includes('at') ? 'at' : null;
    if (at) m.matchesByDay = all(`SELECT date(${at}/1000,'unixepoch') d, COUNT(*) n FROM match_log WHERE ${at} >= ? GROUP BY d ORDER BY d`, since);
  }
  if (has('feedback')) m.feedback = all('SELECT id, name, kind, status, text, build, at FROM feedback WHERE at >= ? ORDER BY at', since).map((r) => ({ ...r, text: String(r.text).slice(0, 600), at: t(r.at) }));
  if (has('reports')) m.reports = all('SELECT id, reporter_id, reporter_key, target, reason, chat_id, resolved, at FROM reports WHERE at >= ? OR resolved = 0 ORDER BY at', since).map((r) => {
    const line = r.chat_id && has('chat') ? one('SELECT name, text, at FROM chat WHERE id = ?', r.chat_id) : null;
    return { id: r.id, by: r.reporter_id ? nm.get(r.reporter_id) ?? String(r.reporter_id) : r.reporter_key, target: r.target, reason: r.reason, resolved: !!r.resolved, at: t(r.at), chatLine: line ? { name: line.name, text: line.text, at: t(line.at) } : null };
  });
  if (who.includes('errors')) { delete m.chat; delete m.feedback; delete m.reports; }
  if (has('chat') && !who.includes('errors')) {
    m.chatCount = one('SELECT COUNT(*) n FROM chat WHERE at >= ?', since).n;
    m.chatters = all('SELECT name, COUNT(*) n FROM chat WHERE at >= ? GROUP BY name ORDER BY n DESC LIMIT 25', since);
    m.chat = all('SELECT name, text, at FROM chat WHERE at >= ? ORDER BY at DESC LIMIT 600', since).reverse().map((r) => ({ name: r.name, text: String(r.text).slice(0, 300), at: t(r.at) }));
  }
  if (has('mod_actions')) m.modActions = all('SELECT by_name, action, target, detail, at FROM mod_actions WHERE at >= ? ORDER BY at', since).map((r) => ({ ...r, at: t(r.at) }));
  if (has('bans')) m.bans = all('SELECT kind, reason, at, until FROM bans WHERE at >= ? ORDER BY at', since).map((r) => ({ kind: r.kind, reason: r.reason, at: t(r.at), until: r.until ? t(r.until) : null }));
  if (has('flags')) m.flags = all('SELECT name, kind, SUM(count) n, COUNT(*) rows, MAX(at) last FROM flags WHERE at >= ? GROUP BY name, kind ORDER BY n DESC LIMIT 40', since).map((r) => ({ ...r, last: t(r.last) }));
  if (has('errors')) m.errors = all('SELECT source, message, stack, count, first_at, last_at FROM errors WHERE last_at >= ? ORDER BY count DESC LIMIT 30', since).map((r) => ({ source: r.source, message: String(r.message).slice(0, 200), stack: String(r.stack).split('\n').slice(0, 8).join(' | ').slice(0, 900), count: r.count, first: t(r.first_at), last: t(r.last_at) }));
}
console.log('REPORT_JSON_START');
console.log(JSON.stringify(out, null, 1));
console.log('REPORT_JSON_END');
