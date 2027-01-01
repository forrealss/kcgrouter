import type { ProviderConfig } from "../types";

export const commandCodeConfig: ProviderConfig = {
  transport: "command-code",
  baseUrl: "https://api.commandcode.ai",
  authType: "apikey",
  authHeader: "Authorization",
};
