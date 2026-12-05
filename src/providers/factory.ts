import type { RoleConfig } from "../config.js";
import { AgyCliProvider } from "./agy-provider.js";
import { CopilotCliProvider } from "./copilot-provider.js";
import type { ModelProvider, ProviderSessionOptions } from "./provider.js";

export type { ProviderSessionOptions } from "./provider.js";

export function createProviderForRole(
  role: RoleConfig,
  sessionOptions?: ProviderSessionOptions,
): ModelProvider {
  switch (role.provider) {
    case "agy":
      return new AgyCliProvider(
        role.model,
        role.effort,
        undefined,
        sessionOptions,
      );
    case "copilot":
      return new CopilotCliProvider(
        role.model,
        role.effort,
        undefined,
        sessionOptions,
      );
  }
}
