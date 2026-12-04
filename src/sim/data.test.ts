import { describe, expect, it } from 'vitest';
import fxManifest from '../../assets/fx/guardian_signs/manifest.json';
import { combatLevel, effectiveness, MOVES, SPECIES, statsAtLevel, TYPE_CHART } from './data';
import spawns from '../../data/spawns.json';

const FX_MANIFEST = (fxManifest as { effects: Record<string, { frames: number; frame_w: number; frame_h: number }> }).effects;

describe('type chart', () => {
  it('has all 18 types with symmetric coverage', () => {
    expect(TYPE_CHART.types).toHaveLength(18);
    for (const t of TYPE_CHART.types) expect(TYPE_CHART.colors[t]).toBeDefined();
    expect(effectiveness('water', ['fire'])).toBe(2);
    expect(effectiveness('electric', ['ground'])).toBe(0);
    expect(effectiveness('fire', ['water', 'grass'])).toBe(1);
    expect(effectiveness('dragon', ['fairy'])).toBe(0);
  });
});

describe('moves data', () => {
  it('has at least 20 moves across the five VFX families with valid types and shapes', () => {
    expect(MOVES.size).toBeGreaterThanOrEqual(20);
    const families = new Set<string>();
    for (const m of MOVES.values()) {
      expect(TYPE_CHART.types).toContain(m.type);
      expect(['single', 'line', 'cone', 'ring', 'self']).toContain(m.shape);
      expect(['burst', 'projectile', 'beam', 'ring', 'cloud']).toContain(m.vfx);
      expect(m.cooldown).toBeGreaterThanOrEqual(1.5);
      expect(m.cooldown).toBeLessThanOrEqual(m.signature ? 12 : 8);
      families.add(m.vfx);
    }
    expect(families.size).toBe(5);
  });
});

describe('species data', () => {
  it('only uses known types and spawn tables reference known species', () => {
    for (const s of SPECIES.values()) {
      for (const t of s.types) expect(TYPE_CHART.types).toContain(t);
      expect(s.moves.length).toBe(4);
      for (const id of s.moves) expect(MOVES.has(id), `${s.name} knows unknown move ${id}`).toBe(true);
    }
    for (const biome of Object.values(spawns.biomes)) {
      for (const row of (biome as { table?: Array<{ dex: string }> }).table ?? []) expect(SPECIES.has(row.dex)).toBe(true);
    }
    for (const rows of Object.values(spawns.rotation)) for (const row of rows) expect(SPECIES.has(row.dex), row.dex).toBe(true);
    for (const pool of Object.values(spawns.strong.pools)) {
      for (const row of [...pool.candidates, ...pool.pseudo]) expect(SPECIES.has(row.dex), row.dex).toBe(true);
    }
    // Every habitat entry has somewhere to live, and a land with habitat entries gives them slots.
    for (const [land, b] of Object.entries(spawns.biomes) as Array<[string, { table?: Array<{ dex: string; habitat?: string }>; habitatSlots?: Record<string, number[]> }]>) {
      for (const row of b.table ?? []) {
        if (!row.habitat) continue;
        expect((spawns.habitats as Record<string, unknown>)[row.habitat], `${land} ${row.dex}`).toBeDefined();
        expect(b.habitatSlots?.[row.habitat], `${land} ${row.dex}`).toBeDefined();
      }
    }
    for (const dex of spawns.starterPool) expect(SPECIES.has(dex)).toBe(true);
  });

  it('computes level stats at the combat level (Model P)', () => {
    // Level 15 fights like 17.0: 25 x (15 / 25)^0.75.
    const s = statsAtLevel({ hp: 35, atk: 55, def: 40, spa: 50, spd: 50, spe: 90 }, 15);
    expect(s.hp).toBe(38);
    expect(s.atk).toBe(23);
    // At the pivot the real and combat levels agree; above it a level counts for less.
    expect(combatLevel(25)).toBeCloseTo(25, 9);
    expect(combatLevel(50)).toBeCloseTo(42.04, 2);
    expect(combatLevel(100)).toBeCloseTo(70.71, 2);
    expect(combatLevel(5)).toBeCloseTo(7.48, 2);
    expect(statsAtLevel({ hp: 35, atk: 55, def: 40, spa: 50, spd: 50, spe: 90 }, 25)).toEqual({ hp: 52, atk: 32, def: 25, spa: 30, spd: 30, spe: 50 });
  });

  it('every move lists Guardian Signs effects that exist, with valid anchors and modes', () => {
    for (const m of MOVES.values()) {
      // (A move thrown from its user's orbiting stones is drawn by the orbit itself: world.ts throwOrbit.)
      if (!m.orbitThrow) expect(m.fx?.length, m.id).toBeGreaterThan(0);
      for (const f of m.followUps ?? []) for (const part of f.fx ?? []) expect(FX_MANIFEST[part.id], `${m.id}: follow-up ${part.id}`).toBeDefined();
      if (m.drainFx) expect(FX_MANIFEST[m.drainFx], `${m.id}: drain ${m.drainFx}`).toBeDefined();
      for (const part of m.fx ?? []) {
        expect(FX_MANIFEST[part.id], `${m.id}: ${part.id}`).toBeDefined();
        expect(['target', 'attacker', 'projectile', 'sky']).toContain(part.anchor);
        if (part.mode) expect(['beam', 'stream', 'status']).toContain(part.mode);
        if (part.facing) expect(['right', 'up', 'down', 'none']).toContain(part.facing);
        if (part.lift !== undefined) expect(part.lift).toBeGreaterThanOrEqual(0);
        if (part.anchor === 'projectile' || part.anchor === 'sky') expect((FX_MANIFEST[part.id]?.frames ?? 0) - (part.loopFrom ?? 0) <= 8, `${m.id}: projectile ${part.id} should be a short loop (or spin up, then loop a few frames)`).toBe(true);
      }
    }
    // Bolts travel from the user to the target as a sideways lightning beam: no upright sky-strike sheet plays on the target.
    for (const id of ['thunderbolt', 'thunder-shock']) {
      const m = MOVES.get(id);
      expect(m?.fx?.some((p) => p.anchor === 'attacker' && p.mode === 'beam' && (FX_MANIFEST[p.id]?.frame_w ?? 0) > (FX_MANIFEST[p.id]?.frame_h ?? 0)), id).toBe(true);
      for (const p of m?.fx ?? []) if (p.anchor === 'target') expect((FX_MANIFEST[p.id]?.frame_h ?? 0) <= 64, `${id}: ${p.id}`).toBe(true);
    }
    // Impacts prefer effects with four or more frames: every move with impacts has an animated one.
    for (const m of MOVES.values()) {
      const impacts = (m.fx ?? []).filter((p) => p.anchor === 'target' && !p.mode);
      if (impacts.length) expect(Math.max(...impacts.map((p) => FX_MANIFEST[p.id]?.frames ?? 0)), `${m.id}`).toBeGreaterThanOrEqual(4);
    }
  });
});

describe('fishing data', () => {
  it('has three rods whose odds add up to 100 and pools of known species', async () => {
    const fishing = (await import('../../data/fishing.json')).default as unknown as {
      rods: Record<string, { odds: Record<string, number> }>;
      pools: Record<string, Array<[string, number]>>;
    };
    expect(Object.keys(fishing.rods).sort()).toEqual(['good-rod', 'old-rod', 'super-rod']);
    for (const r of Object.values(fishing.rods)) expect(Object.values(r.odds).reduce((a, b) => a + b, 0)).toBe(100);
    for (const pool of Object.values(fishing.pools)) for (const [dex] of pool) expect(SPECIES.has(dex), dex).toBe(true);
  });
});
