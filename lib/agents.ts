// Combines the agent configuration and dispatch hooks of Forge and Memory
// inside this single BB plugin.
import type {
  MessageDispatchHookContext,
  PluginAgentConfiguration,
  PluginAgentConfigurationContext,
} from "@get-bb/plugin-sdk";

/** Core truncates a plugin's dynamic instructions past this. */
export const MAX_INSTRUCTIONS = 4_096;
const SEPARATOR = "\n\n";

export interface AgentPart {
  tools?: readonly string[];
  skills?: readonly string[];
  instructions?: string | null;
}

export interface AgentSource {
  /**
   * What this module gives the thread. `room` is how many characters of
   * instructions are still free: fixed parts are asked first with the whole
   * budget, `flexible` ones last with what is left, so a long list shortens
   * itself instead of being cut off mid-line.
   */
  part(ctx: PluginAgentConfigurationContext, room: number): AgentPart | null;
  flexible?: boolean;
}

export function composeConfigure(
  sources: readonly AgentSource[],
): (ctx: PluginAgentConfigurationContext) => PluginAgentConfiguration {
  return (ctx) => {
    const parts = new Map<AgentSource, AgentPart | null>();
    let used = 0;
    for (const source of sources) {
      if (source.flexible) continue;
      const part = source.part(ctx, MAX_INSTRUCTIONS);
      parts.set(source, part);
      if (part?.instructions) used += part.instructions.length + SEPARATOR.length;
    }
    for (const source of sources) {
      if (!source.flexible) continue;
      parts.set(source, source.part(ctx, Math.max(0, MAX_INSTRUCTIONS - used)));
    }
    const tools: string[] = [];
    const skills: string[] = [];
    const texts: string[] = [];
    for (const source of sources) {
      const part = parts.get(source);
      if (!part) continue;
      for (const tool of part.tools ?? []) if (!tools.includes(tool)) tools.push(tool);
      for (const skill of part.skills ?? []) if (!skills.includes(skill)) skills.push(skill);
      if (part.instructions && part.instructions.trim() !== "") texts.push(part.instructions);
    }
    const instructions = texts.join(SEPARATOR).slice(0, MAX_INSTRUCTIONS);
    return { tools, skills, ...(instructions === "" ? {} : { instructions }) };
  };
}

/** Observers of the dispatch checkpoint. None of them ever holds a message back. */
export type DispatchObserver = (ctx: MessageDispatchHookContext) => void;

export function composeDispatch(observers: readonly DispatchObserver[], warn: (message: string) => void) {
  return (ctx: MessageDispatchHookContext) => {
    for (const observe of observers) {
      try {
        observe(ctx);
      } catch (error) {
        warn(`dispatch observer failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return { action: "proceed" as const };
  };
}
