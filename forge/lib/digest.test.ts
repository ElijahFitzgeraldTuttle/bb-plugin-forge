import { describe, expect, it } from "vitest";
import { fitTranscript, isCorrection, isNudge, scoreOf, senderOf, type Line, type Signals } from "./digest";

const signals = (fields: Partial<Signals>): Signals => ({
  userTurns: 0,
  actions: 0,
  failures: 0,
  corrections: 0,
  skillsUsed: [],
  botSkillsUsed: [],
  otherTurns: 0,
  questionCards: 0,
  nudges: 0,
  failedTurns: 0,
  selfSaved: 0,
  ...fields,
});

describe("senderOf", () => {
  it("tells user turns from everything else that arrives as a turn request", () => {
    expect(senderOf({ initiator: "user" }, "make the header smaller").kind).toBe("user");
    expect(senderOf({ initiator: "user", originPluginId: "automations" }, "[bb automation due:auto_abc] Run the weekly review").kind).toBe("automation");
    expect(senderOf({ initiator: "user" }, "[bb automation due:auto_abc] Run the weekly review").kind).toBe("automation");
    expect(senderOf({ initiator: "user", originPluginId: "bots-sidebar" }, "**\u{1F916} Bot message · Growth**\n\nPlease update the report").kind).toBe("bot");
    expect(senderOf({ initiator: "user" }, "[bb message from thread:thr_abc] done").kind).toBe("bot");
    expect(senderOf({ initiator: "agent", senderThreadId: "thr_abc" }, "status?").kind).toBe("bot");
    expect(senderOf({ initiator: "user" }, "[Alex]: move the hero up")).toEqual({ kind: "person", name: "Alex" });
    expect(senderOf({ initiator: "user" }, "[ERROR]: build failed at step 3").kind).toBe("user");
    expect(senderOf({ initiator: "user" }, "[Notes]: the hero video is too dark").kind).toBe("user");
    expect(senderOf({ initiator: "system" }, "Please continue.").kind).toBe("system");
  });
});

describe("corrections and nudges", () => {
  it("reads curly apostrophes and a leading no", () => {
    expect(isCorrection("don’t label the videos")).toBe(true);
    expect(isCorrection("no, use the other folder")).toBe(true);
    expect(isCorrection("looks good, ship it")).toBe(false);
  });

  it("knows a nudge from an answer", () => {
    expect(isNudge("continue")).toBe(true);
    expect(isNudge("try again.")).toBe(true);
    expect(isNudge("any update?")).toBe(true);
    expect(isNudge("yes")).toBe(false);
    expect(isNudge("continue with the second option but in blue")).toBe(false);
  });
});

describe("scoreOf", () => {
  it("gives nothing to an empty stretch", () => {
    expect(scoreOf(signals({}))).toBe(0);
  });

  it("reviews an unattended stretch only when something failed or a skill ran", () => {
    expect(scoreOf(signals({ otherTurns: 1, actions: 40 }))).toBe(0);
    expect(scoreOf(signals({ otherTurns: 1, actions: 40, failures: 1 }))).toBe(3);
    expect(scoreOf(signals({ otherTurns: 1, actions: 4, botSkillsUsed: ["triage"] }))).toBe(1);
    expect(scoreOf(signals({ otherTurns: 2, actions: 30, failedTurns: 1 }))).toBe(3);
  });

  it("adds for every sign that the user had to step in", () => {
    const base = scoreOf(signals({ userTurns: 1, actions: 10 }));
    expect(base).toBe(1);
    expect(scoreOf(signals({ userTurns: 1, actions: 10, nudges: 1 }))).toBe(base + 1);
    expect(scoreOf(signals({ userTurns: 1, actions: 10, questionCards: 1 }))).toBe(base + 1);
    expect(scoreOf(signals({ userTurns: 1, actions: 10, questionCards: 3 }))).toBe(base + 2);
    expect(scoreOf(signals({ userTurns: 1, actions: 10, failedTurns: 1 }))).toBe(base + 1);
    expect(scoreOf(signals({ userTurns: 1, actions: 10, corrections: 1 }))).toBe(base + 2);
  });

  it("caps what reading skill files can add", () => {
    expect(scoreOf(signals({ userTurns: 1, skillsUsed: ["a", "b", "c", "d", "e"] }))).toBe(2);
  });
});

describe("fitTranscript", () => {
  const tool = (index: number): Line => ({ text: `#${index} RAN: python build.py --step ${index} ${"x".repeat(120)}`, key: false });
  const user = (index: number, text: string): Line => ({ text: `\n#${index} USER: ${text}`, key: true, input: true });
  const reply = (index: number, text: string): Line => ({ text: `#${index} ASSISTANT: ${text}`, key: false, assistant: true });

  it("returns a short transcript unchanged", () => {
    const lines = [user(1, "do it"), tool(2), reply(3, "done")];
    expect(fitTranscript(lines)).toBe(lines.map((line) => line.text).join("\n"));
  });

  it("keeps every input, the reply before it, question cards and failures when the middle is cut", () => {
    const lines: Line[] = [user(1, "start the job")];
    for (let index = 2; index < 400; index++) lines.push(tool(index));
    lines.push(reply(400, "Which folder should I use?"));
    lines.push(user(401, "the second one, as I said"));
    lines.push({ text: `#402 QUESTION CARD to user: Deploy now? ${"long question ".repeat(60)}[Yes | No]`, key: true, keep: "\n  ANSWER (card open 14 min): Yes" });
    lines.push({ text: "#403 RAN: npm run deploy\n  FAILED (exit 1): boom", key: true, rank: 3 });
    for (let index = 404; index < 900; index++) lines.push(tool(index));
    lines.push(user(900, "continue"));
    lines.push(reply(901, "finished"));
    const text = fitTranscript(lines, 20_000, 4_000);
    expect(text.length).toBeLessThanOrEqual(20_000);
    expect(text).toContain("#1 USER: start the job");
    expect(text).toContain("#400 ASSISTANT: Which folder should I use?");
    expect(text).toContain("#401 USER: the second one, as I said");
    expect(text).toContain("QUESTION CARD to user: Deploy now?");
    expect(text).toContain("more chars]\n  ANSWER (card open 14 min): Yes");
    expect(text).toContain("FAILED (exit 1): boom");
    expect(text).toContain("#900 USER: continue");
    expect(text).toContain("#901 ASSISTANT: finished");
    expect(text).toContain("lines of the middle omitted");
    expect(text).not.toContain("#200 RAN");
  });

  it("drops failed commands and replies before any input when the key lines alone overflow", () => {
    const lines: Line[] = [user(1, "start")];
    for (let index = 2; index <= 120; index++) {
      lines.push({ text: `#${index}0 RAN: build ${"z".repeat(200)}\n  FAILED (exit 1): ${"e".repeat(300)}`, key: true, rank: 3 });
      lines.push(reply(index * 10 + 1, `tried again ${"r".repeat(300)}`));
      lines.push(user(index * 10 + 2, `please fix item ${index}`));
    }
    const text = fitTranscript(lines, 20_000, 2_000);
    expect(text.length).toBeLessThanOrEqual(20_000);
    for (let index = 2; index <= 120; index++) expect(text).toContain(`#${index * 10 + 2} USER: please fix item ${index}`);
    expect(text).toContain("older replies or failed commands; every input, question card and failed turn is kept below");
  });

  it("drops the oldest inputs only when the inputs alone do not fit", () => {
    const lines: Line[] = [];
    for (let index = 1; index <= 300; index++) lines.push(user(index, `request number ${index} ${"y".repeat(400)}`));
    lines.push(tool(301));
    lines.push(reply(302, "all done, the page is at the link above"));
    const text = fitTranscript(lines, 20_000, 4_000);
    expect(text.length).toBeLessThanOrEqual(20_000);
    expect(text).toContain("#302 ASSISTANT: all done, the page is at the link above");
    expect(text).toContain("#301 RAN");
    expect(text).toContain("#300 USER: request number 300");
    expect(text).toContain("#1 USER: request number 1 ");
    expect(text).toContain("oldest inputs");
    expect(text).not.toContain("#150 USER");
  });
});
