const PRESETS = Object.freeze({
  fit: Object.freeze({ itemSize: 40, gap: 2, padding: 6 }),
  roomy: Object.freeze({ itemSize: 42, gap: 6, padding: 8 }),
  compact: Object.freeze({ itemSize: 36, gap: 2, padding: 4 }),
});

/**
 * Resolve the presentation capacity of the strip. Room remains authoritative
 * for micRole membership; capacity only controls how many slots fit before
 * the strip scrolls.
 */
export function roomSpeakerLayout({ capacity = 6, preset = 'fit' } = {}) {
  const parsedCapacity = Number.isFinite(Number(capacity)) ? Math.trunc(Number(capacity)) : 6;
  const boundedCapacity = Math.min(8, Math.max(1, parsedCapacity));
  const resolvedPreset = Object.hasOwn(PRESETS, preset) ? preset : 'fit';
  const layout = PRESETS[resolvedPreset];
  return Object.freeze({
    capacity: boundedCapacity,
    preset: resolvedPreset,
    ...layout,
    stripMax: (boundedCapacity * layout.itemSize)
      + ((boundedCapacity - 1) * layout.gap)
      + (layout.padding * 2),
  });
}
