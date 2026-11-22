import type { RoleConfig } from "../config.js";
import { AgyCliProvider } from "./agy-provider.js";
import { CopilotCliProvider } from "./copilot-provider.js";
import type { ModelProvider } from "./provider.js";

export function createProviderForRole(role: RoleConfig): ModelProvider {
  switch (role.provider) {
    case "agy":
      return new AgyCliProvider(role.model, role.effort);
    case "copilot":
      return new CopilotCliProvider(role.model, role.effort);
  }
}
