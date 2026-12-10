import { describe, expect, it } from "vitest";
import { scanForSecrets } from "./scan";

describe("scanForSecrets", () => {
  it("passes ordinary text, including a pointer to a key file", () => {
    expect(scanForSecrets("The user prefers short replies. Read the key from ~/.bb/secrets/service.key at runtime.")).toEqual([]);
    expect(scanForSecrets("token: required for the call; password = see the vault")).toEqual([]);
    expect(scanForSecrets("api_key=/home/alice/.bb/secrets/api.key")).toEqual([]);
  });

  it("flags known token shapes without echoing them", () => {
    expect(scanForSecrets("use sk-ant-api03-abcdefghijklmnopqrstuvwx")).toEqual(["an API key (sk-...)"]);
    expect(scanForSecrets("ghp_abcdefghijklmnopqrstuvwxyz0123456789")).toEqual(["a GitHub token"]);
    expect(scanForSecrets("-----BEGIN RSA PRIVATE KEY-----\nabc")).toEqual(["a private key block"]);
    expect(scanForSecrets("Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345")).toEqual(["a bearer token"]);
  });

  it("flags a password or token assignment with a real-looking value", () => {
    expect(scanForSecrets("PASSWORD=Hunter2xyz9")).toEqual(["a password or token assignment"]);
    expect(scanForSecrets('api_key: "a1b2c3d4e5f6"')).toEqual(["a password or token assignment"]);
  });
});
