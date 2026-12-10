export interface LastDay {
  reviews: number;
  skipped: number;
  memoriesSaved: number;
  duplicates: number;
  skillProposals: number;
  toolRequests: number;
}

/** One plain line for what Forge did in a stretch, so a quiet system still shows it ran. */
export function describeActivity(day: LastDay): string {
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const memories = day.memoriesSaved === 1 ? "1 memory" : `${day.memoriesSaved} memories`;
  if (day.reviews + day.skipped === 0) return "no conversations went quiet long enough to review";
  const parts = [
    `${plural(day.reviews, "thread")} reviewed`,
    `${memories} saved`,
    plural(day.skillProposals, "skill proposal"),
    plural(day.toolRequests, "tool request"),
  ];
  if (day.duplicates > 0) parts.push(`${day.duplicates} already known`);
  if (day.skipped > 0) parts.push(`${day.skipped} too routine to review`);
  return parts.join(", ");
}
