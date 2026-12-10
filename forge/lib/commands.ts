// Command fingerprints: a coarse name for "the same kind of command", so Forge
// can notice an agent running the same script or CLI over and over across
// conversations. `python /a/sync.py --date 2026-10-05` and `python /b/sync.py`
// both become `python sync.py`.

/** Programs too generic to say anything about repeated work. */
const TRIVIAL = new Set([
  "cd", "ls", "dir", "cat", "type", "echo", "printf", "grep", "rg", "sed", "awk", "head", "tail", "find", "rm", "del", "mkdir",
  "cp", "mv", "sleep", "wc", "sort", "uniq", "cut", "pwd", "which", "where", "test", "true", "false", "export", "set", "for",
  "do", "done", "if", "then", "fi", "while", "xargs", "tee", "touch", "chmod", "du", "date", "start-sleep", "get-content",
  "get-childitem", "select-object", "write-output", "write-host", "set-location", "exit", "clear", "diff", "less", "more",
]);
/** Launchers whose next argument (script or subcommand) is the interesting part. */
const LAUNCHERS = new Set(["python", "python3", "py", "node", "bun", "deno", "bash", "sh", "pwsh", "powershell", "uv", "npx", "tsx", "ts-node"]);
/** CLIs whose first one or two subcommands identify the action. */
const SUBCOMMAND_CLIS = new Set(["bb", "git", "gh", "npm", "pnpm", "yarn", "docker", "kubectl", "gcloud", "az", "aws", "cargo", "go", "dotnet", "winget", "brew"]);

const base = (token: string) => token.replace(/^["']|["']$/g, "").split(/[\\/]/).pop()!.toLowerCase().replace(/\.exe$/, "");

function tokens(segment: string): string[] {
  return (segment.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).filter((token) => !/^[A-Z_][A-Z0-9_]*=/.test(token));
}

/** Fingerprints for one shell command line: one per meaningful segment. */
export function fingerprints(command: string): string[] {
  const found = new Set<string>();
  const line = command.replace(/<<-?\s*['"]?(\w+)['"]?[\s\S]*?\n\1\b/g, "");
  for (const segment of line.split(/&&|\|\||;|\||\n/)) {
    const parts = tokens(segment.trim());
    if (parts.length === 0) continue;
    const program = base(parts[0]!);
    if (program === "" || TRIVIAL.has(program) || program.startsWith("$") || program.startsWith("(")) continue;
    const args = parts.slice(1).filter((token) => !token.startsWith("-"));
    if (LAUNCHERS.has(program)) {
      const flag = parts[1];
      if (flag === "-c" || flag === "-e" || flag === "--eval") {
        found.add(`${program} ${flag}`);
        continue;
      }
      if (flag === "-m" && parts[2]) {
        found.add(`${program} -m ${base(parts[2])}`);
        continue;
      }
      const target = args[0];
      if (target && !target.startsWith("<") && !target.startsWith("$")) found.add(`${program} ${base(target)}`);
      continue;
    }
    if (SUBCOMMAND_CLIS.has(program)) {
      const sub = args.slice(0, program === "bb" || program === "gh" ? 2 : 1).filter((token) => /^[a-z][a-z0-9:-]*$/i.test(token));
      found.add([program, ...sub].join(" "));
      continue;
    }
    found.add(program);
  }
  return [...found];
}
