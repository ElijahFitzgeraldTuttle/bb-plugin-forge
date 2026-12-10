import { describe, expect, it } from "vitest";
import { lessonImportance, lessonProblem, lessonText, type Lesson } from "./lessons";

const lesson: Lesson = {
  cue: "when a plugin build is asked for after a rebuild changed ports",
  lesson: "run bb plugin reload before reporting the fix",
  evidence: "#212 user said it still showed the old page; #230 reload fixed it.",
  confidence: "high",
};

describe("lessons", () => {
  it("renders one self-contained sentence without doubling the 'when'", () => {
    expect(lessonText(lesson)).toBe(
      "Lesson (high confidence): when a plugin build is asked for after a rebuild changed ports, run bb plugin reload before reporting the fix. Evidence: #212 user said it still showed the old page; #230 reload fixed it.",
    );
  });

  it("refuses low confidence and uncited evidence", () => {
    expect(lessonProblem({ ...lesson, confidence: "low" })).toMatch(/guess/);
    expect(lessonProblem({ ...lesson, evidence: "the user was annoyed" })).toMatch(/event number/);
    expect(lessonProblem(lesson)).toBeNull();
  });

  it("gives high confidence the higher importance", () => {
    expect(lessonImportance("high")).toBeGreaterThan(lessonImportance("medium"));
  });
});
