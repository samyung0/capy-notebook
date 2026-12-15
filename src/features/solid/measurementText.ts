import type { SectionMeasure } from './form';

const symbols = {
  area: 'A',
  diameter: 'd',
  distance: 'h',
  radius: 'r',
  slant: 'l',
};

// Shared by the picker and saved drawing. Keep the same rounding in picture.
export function measurementText(kind: SectionMeasure, value: number) {
  const hundredths = Math.floor(value * 100 + 0.5 + 1e-9);
  const amount = hundredths ? '= ' + hundredths / 100 : '< 0.01';
  return `${symbols[kind]} ${amount} ${kind === 'area' ? 'cm²' : 'cm'}`;
}
