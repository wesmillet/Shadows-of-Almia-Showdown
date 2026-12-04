/** The Explorer look: 5 shiny Pokémon extracted by the trainer themselves (traded-in ones don't count). */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Accounts } from './accounts';

describe('shiny extractions', () => {
  it('counts shinies extracted, not normal ones or ones traded in; five earn the Explorer', () => {
    const a = new Accounts(mkdtempSync(join(tmpdir(), 'shiny-')), 'dev');
    const user = (name: string) => Number(a.db.prepare('INSERT INTO users (username, pass_hash, created_at) VALUES (?, ?, ?)').run(name, 'x', Date.now()).lastInsertRowid);
    const me = user('Finder');
    const other = user('Trader');
    const mon = (shiny: boolean) => ({ dex: '0025', name: 'Pikachu', level: 30, shiny, moves: [] });
    for (let i = 0; i < 4; i++) a.addToPc(me, mon(true), 'win', `m${i}`);
    a.addToPc(me, mon(false), 'win', 'mx');
    // one traded in: extracted by someone else
    const theirs = a.addToPc(other, mon(true), 'win', 'my');
    a.db.prepare('UPDATE pc SET user_id = ? WHERE id = ?').run(me, theirs);
    a.logCollection(me, 'trade:in', { pcId: theirs, other });
    expect(a.shinyExtracted(me)).toBe(4);
    expect(a.checkAchievements(me, null).some((x) => x.id === 'shiny_extract_5')).toBe(false);
    a.addToPc(me, mon(true), 'voucher', 'mz');
    expect(a.shinyExtracted(me)).toBe(5);
    expect(a.checkAchievements(me, null).some((x) => x.id === 'shiny_extract_5' && x.look === 'civ_07')).toBe(true);
  });
});
