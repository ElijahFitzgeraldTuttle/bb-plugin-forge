import { describe, expect, it } from "vitest";
import { isNotFound } from "./errors";

describe("isNotFound", () => {
  it("recognises BB's answer for a deleted thread", () => {
    expect(isNotFound(new Error("HTTP 404: Thread not found"))).toBe(true);
    expect(isNotFound({ status: 404 })).toBe(true);
  });
  it("leaves other failures alone so they still surface", () => {
    expect(isNotFound(new Error("HTTP 500: Internal error"))).toBe(false);
    expect(isNotFound(new Error("socket hang up"))).toBe(false);
  });
});
