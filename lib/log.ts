import type { BbPluginApi } from "@get-bb/plugin-sdk";

export type Log = BbPluginApi["log"];

/** The plugin's logger with a module prefix, so `bb plugin logs forge` says which part spoke. */
export function scopedLog(log: Log, scope: string): Log {
  return {
    debug: (message) => log.debug(`${scope}: ${message}`),
    info: (message) => log.info(`${scope}: ${message}`),
    warn: (message) => log.warn(`${scope}: ${message}`),
    error: (message) => log.error(`${scope}: ${message}`),
  };
}
