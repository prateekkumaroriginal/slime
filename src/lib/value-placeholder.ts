import type { ValueType } from '@/shared/types';

// Generate the internal placeholder syntax for title/desc fields.
// The content script fills these fields by expanding this value.
export function generatePlaceholderValue(valueType: ValueType, minLength?: number, maxLength?: number): string {
  if (valueType !== 'title' && valueType !== 'desc') return '';

  const type = valueType;
  if (minLength || maxLength) {
    const min = minLength ?? '';
    const max = maxLength ?? '';
    return `{{${type}:${min},${max}}}`;
  }
  return `{{${type}}}`;
}
