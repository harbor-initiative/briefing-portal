export function formatDate(value: string | null): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("en", {
    day: "numeric",
    month: "short",
    year: "numeric",
  }).format(date);
}

/**
 * The time a Library row sorts on. Relative under seven days, then the short
 * date. The caller keeps the full ISO value in `<time dateTime>` and `title`.
 */
export function formatTimeAgo(value: string | null, now: Date = new Date()): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const elapsed = now.getTime() - date.getTime();
  if (elapsed < 0) return "Just now";
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;
  if (elapsed < minute) return "Just now";
  if (elapsed < hour) return `${Math.floor(elapsed / minute)} min ago`;
  if (elapsed < day) return `${Math.floor(elapsed / hour)} h ago`;
  if (elapsed < 7 * day) return `${Math.floor(elapsed / day)} d ago`;
  return formatDate(value);
}

/**
 * The "Originally" secondary line (0020): the recorded source date shows when
 * it is set and differs from the activity key by more than a day. Within a
 * day the two dates tell the same story, and a second line would be noise.
 */
export function shouldShowOriginally(
  sourceDate: string | null | undefined,
  activityAt: string | null | undefined,
): boolean {
  if (!sourceDate || !activityAt) return false;
  const source = new Date(sourceDate).getTime();
  const activity = new Date(activityAt).getTime();
  if (Number.isNaN(source) || Number.isNaN(activity)) return false;
  return Math.abs(activity - source) > 24 * 60 * 60 * 1000;
}

export function formatBytes(bytes: number): string {
  if (!bytes || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatPercent(progress: number): string {
  return `${Math.round(Math.min(1, Math.max(0, progress)) * 100)}%`;
}


/**
 * Titles and summaries arrive from imported HTML manifests and can contain
 * encoded entities. Display the human text, not the markup spelling.
 */
export function formatText(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity: string) => {
    const named: Record<string, string> = {
      amp: "&",
      apos: "'",
      gt: ">",
      lt: "<",
      nbsp: " ",
      quot: '"',
    };
    const key = entity.toLowerCase();
    if (key in named) return named[key] ?? match;
    if (key.startsWith("#x")) {
      const code = Number.parseInt(key.slice(2), 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : match;
    }
    if (key.startsWith("#")) {
      const code = Number.parseInt(key.slice(1), 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : match;
    }
    return match;
  });
}
