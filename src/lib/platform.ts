export const isMac = navigator.platform.startsWith('Mac');

// Command on Mac, Ctrl elsewhere
export function isPrimaryModifierPressed(e: Pick<KeyboardEvent, 'ctrlKey' | 'metaKey'>): boolean {
  return isMac ? e.metaKey : e.ctrlKey;
}
