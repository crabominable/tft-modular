const svg = (content: string): string =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${content}</svg>`;

const icons: Record<string, string> = {
  leaf: svg('<path d="M20 4C10 4 5 8 5 14c0 3 2 5 5 5 6 0 10-5 10-15Z"/><path d="M4 21c3-4 7-8 13-11"/>'),
  medical: svg('<path d="M12 3v18M3 12h18"/><path d="M6 6 4.5 4.5M18 6l1.5-1.5M6 18l-1.5 1.5M18 18l1.5 1.5"/><circle cx="12" cy="12" r="8.5"/>'),
  sand: svg('<path d="M3 8c3-3 5-3 8 0s5 3 10 0"/><path d="M3 13c3-3 5-3 8 0s5 3 10 0"/><path d="M3 18c3-3 5-3 8 0s5 3 10 0"/>'),
  sensor: svg('<path d="M2.5 12s3.2-6.5 9.5-6.5 9.5 6.5 9.5 6.5-3.2 6.5-9.5 6.5S2.5 12 2.5 12Z"/><circle cx="12" cy="12" r="3.1"/><circle cx="12" cy="12" r=".8" fill="currentColor" stroke="none"/>'),
  taijutsu: svg('<path d="M7 12V7a1.5 1.5 0 0 1 3 0v4-6a1.5 1.5 0 0 1 3 0v6-5a1.5 1.5 0 0 1 3 0v6-3a1.5 1.5 0 0 1 3 0v6c0 4-2.5 7-6.5 7h-1c-2.2 0-3.5-.8-4.7-2.5L4 15a1.8 1.8 0 0 1 3-2.1L9 15"/>'),
  'tailed-beast': svg('<path d="M12 20c-1-4-7-5-7-10 0-2 1-4 3-5-1 4 2 4 3 2 1-2 0-4-1-5 5 2 7 6 5 10 2-1 3-3 3-5 3 4 2 9-1 11-1 1-3 2-5 2Z"/><path d="M12 20v-5"/>'),
  uchiha: svg('<path d="M4 11a8 8 0 0 1 16 0H4Z"/><path d="M5.5 8.5h13M8 5.5l2 5.5m6-5.5L14 11M12 4v7"/><path d="M12 11v9"/>'),
};

export function traitIconMarkup(traitId: string): string | undefined {
  return icons[traitId];
}

export const narutoCollectionMarkMarkup = svg('<path d="M19.5 4.5c-7.4 0-12 3.2-12 8.1 0 2.5 1.8 4.2 4.2 4.2 4.6 0 7.8-4.4 7.8-12.3Z"/><path d="M4.5 20c3.2-4.1 6.6-6.7 11.5-9.1"/><path d="M4 5.2c1.1.2 1.9 1 2.1 2.1"/>');
