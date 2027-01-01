import type { ProviderConfig } from "../types";

export const kiroConfig: ProviderConfig = {
  transport: "kiro",
  // API keys only authenticate on the regional Amazon Q host:
  // codewhisperer.* answers 400 and runtime.*.kiro.dev rejects API_KEY tokens.
  baseUrl: "https://q.us-east-1.amazonaws.com",
  authType: "apikey",
  authHeader: "Authorization",
  defaultHeaders: {
    "Content-Type": "application/json",
    Accept: "application/vnd.amazon.eventstream",
    "X-Amz-Target":
      "AmazonCodeWhispererStreamingService.GenerateAssistantResponse",
  },
};
