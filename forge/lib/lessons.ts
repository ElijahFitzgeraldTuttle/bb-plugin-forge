// Structured lessons. A lesson is a memory with a fixed shape, so a later review
// can read it by situation instead of by keyword:
//   Lesson (<confidence> confidence): when <cue>, <lesson>. Evidence: <evidence>.
// It is stored in the Mnemosyne bank like any memory.

export const CONFIDENCE = ["high", "medium", "low"] as const;
export type Confidence = (typeof CONFIDENCE)[number];

export interface Lesson {
  /** The shape of situation this applies to, general enough to fire on a different task. */
  cue: string;
  /** The operation to perform, stated so it can be applied and checked. */
  lesson: string;
  /** What in the transcript shows it: event numbers (#123) and the contrast observed. */
  evidence: string;
  confidence: Confidence;
}

const sentence = (value: string) => value.replace(/\s+/g, " ").trim().replace(/[.\s]+$/, "");

export function lessonText(lesson: Lesson): string {
  return `Lesson (${lesson.confidence} confidence): when ${sentence(lesson.cue).replace(/^when\s+/i, "")}, ${sentence(lesson.lesson)}. Evidence: ${sentence(lesson.evidence)}.`;
}

/** Importance a saved lesson gets: higher confidence is recalled first. */
export function lessonImportance(confidence: Confidence): number {
  return confidence === "high" ? 0.9 : 0.7;
}

/**
 * Why a lesson should not be saved, or null. A lesson that cites no event number rests on
 * nothing a person could check, and a low-confidence one is a guess: neither is stored.
 */
export function lessonProblem(lesson: Lesson): string | null {
  if (lesson.confidence === "low") return "confidence is low, so it is a guess; narrow it to what the transcript shows or leave it out";
  if (!/#\d+/.test(lesson.evidence)) return "evidence must cite at least one event number from the transcript, like #412";
  return null;
}
