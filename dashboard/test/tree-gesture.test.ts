// Auto-fit retires only on real user pans/zooms: a programmatic reveal
// (keyboard focus landing on an off-screen card, the opened agent) must not
// disable it, or tabbing through cards freezes the map forever.
import { describe, expect, it } from 'vitest';
import { retiresAutoFit } from '../src/client/Tree.tsx';

describe('retiresAutoFit', () => {
  it('retires on real user pans and zooms', () => {
    expect(retiresAutoFit('wheel')).toBe(true);
    expect(retiresAutoFit('drag')).toBe(true);
    expect(retiresAutoFit('pinch')).toBe(true);
  });

  it('keeps auto-fit across programmatic reveals', () => {
    expect(retiresAutoFit('reveal')).toBe(false);
  });
});
