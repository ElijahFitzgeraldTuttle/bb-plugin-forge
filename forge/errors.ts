/** BB answers a lookup for a deleted thread with "HTTP 404: Thread not found". */
export function isNotFound(error: unknown): boolean {
  if ((error as { status?: unknown } | null)?.status === 404) return true;
  const text = error instanceof Error ? error.message : String(error);
  return /\b404\b|not found/i.test(text);
}
