/** Suggestions dismissed with Escape, so one stays away when its chat is closed and opened again. */
const dismissed = new Set<string>();

export const isDismissed = (id: string) => dismissed.has(id);

export function dismissSuggestion(id: string): void {
  dismissed.add(id);
}
