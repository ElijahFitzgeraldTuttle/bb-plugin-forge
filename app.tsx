// bb-plugin-forge — frontend registration: Forge and Memory sidebar pages.
import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { registerForge } from "./forge/app";
import { registerMemory } from "./memory/app";

export default definePluginApp((app) => {
  registerForge(app);
  registerMemory(app);
});
