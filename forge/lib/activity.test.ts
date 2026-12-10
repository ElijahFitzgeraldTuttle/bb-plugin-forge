import { describe, expect, it } from "vitest";
import { describeActivity } from "./activity";

const day = { reviews: 0, skipped: 0, memoriesSaved: 0, duplicates: 0, skillProposals: 0, toolRequests: 0 };

describe("describeActivity", () => {
  it("says so when nothing was reviewed", () => {
    expect(describeActivity(day)).toBe("no conversations went quiet long enough to review");
  });

  it("counts what Forge did and mentions duplicates and skips only when there are some", () => {
    expect(describeActivity({ ...day, reviews: 3, memoriesSaved: 1, skillProposals: 1 })).toBe(
      "3 threads reviewed, 1 memory saved, 1 skill proposal, 0 tool requests",
    );
    expect(describeActivity({ ...day, reviews: 1, memoriesSaved: 2, duplicates: 4, skipped: 2 })).toBe(
      "1 thread reviewed, 2 memories saved, 0 skill proposals, 0 tool requests, 4 already known, 2 too routine to review",
    );
  });
});
