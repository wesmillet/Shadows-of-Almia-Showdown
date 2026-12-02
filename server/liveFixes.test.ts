/** Fixes for errors the live server and browsers were reporting (Data report, errors table). */
import { describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { loadWorld } from './world';
import { Match } from '../src/sim/match';
import { Rng } from '../src/core/rng';
import { eventMove } from '../src/sim/data';

describe('live fixes', async () => {
  const world = await loadWorld(join(import.meta.dirname, '..', 'assets'));

  it('a Struggle hit event can be read in the browser (it threw and dropped the update)', () => {
    const m = eventMove('struggle');
    expect(m.id).toBe('struggle');
    expect(m.name).toBe('Struggle');
    expect(eventMove('tackle').id).toBe('tackle');
  });

  it('a move key for an empty slot does nothing (it threw on the server)', () => {
    const m = new Match({ ground: world.ground(), rng: new Rng(2), sprites: world.sprites }, [], { humans: [{ name: 'P', starters: ['0006'] }], rivals: 0 });
    const lead = m.player.party[0]!;
    lead.moves = lead.moves.slice(0, 2);
    m.step(0.05);
    expect(() => m.playerCast(3)).not.toThrow();
    expect(m.playerCast(3)).toBe('cooldown');
  });
});
