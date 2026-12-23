export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

export function Lines({ additions, deletions }: { additions: number; deletions: number }) {
  return (
    <span className="runs-compare-lines">
      <span className="is-add">+{additions}</span>
      <span className="is-del">−{deletions}</span>
    </span>
  );
}
