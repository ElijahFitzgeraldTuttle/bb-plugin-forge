// Refuses proposals that would write a credential into memory, skills, or tools.
// Reports the kind of match, never the matched text.

const PATTERNS: Array<{ kind: string; pattern: RegExp }> = [
  { kind: "a private key block", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { kind: "an API key (sk-...)", pattern: /\bsk-[A-Za-z0-9_-]{20,}/ },
  { kind: "a GitHub token", pattern: /\bgh[pousr]_[A-Za-z0-9]{30,}/ },
  { kind: "an AWS access key id", pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { kind: "a Slack token", pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}/ },
  { kind: "a Google API key", pattern: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { kind: "a JWT", pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/ },
  { kind: "a bearer token", pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/ },
];

/** `password: hunter2xyz`, `API_KEY=abc12345`. A value that looks like a file path is a pointer to a secret, not the secret. */
const ASSIGNMENT = /\b(?:pass(?:word|wd)?|secret|api[_-]?key|access[_-]?token|auth[_-]?token|token)\s*[:=]\s*["']?([^\s"',;]{8,})/gi;

/** What secret-looking content `text` holds, as a list of kinds; empty when it looks clean. */
export function scanForSecrets(text: string): string[] {
  const found = new Set<string>();
  for (const { kind, pattern } of PATTERNS) if (pattern.test(text)) found.add(kind);
  for (const match of text.matchAll(ASSIGNMENT)) {
    const value = match[1]!;
    if (/[\\/]/.test(value) || /\.(key|txt|json|pem|env)$/i.test(value)) continue;
    if (!/[0-9]/.test(value) && !/[A-Z]/.test(value.slice(1))) continue;
    found.add("a password or token assignment");
  }
  return [...found];
}
