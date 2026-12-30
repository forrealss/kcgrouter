/**
 * Client identity for every Kiro call. Kiro rejects clients below a version
 * floor ("This version of Kiro is no longer supported"), reads the version from
 * the User-Agent only, and answers 400 to a malformed one, so keep the format.
 */

/** Kiro IDE release we identify as. Bump it when Kiro raises the floor. */
export const KIRO_IDE_VERSION = "1.7.76";

const SDK_MODE = { streaming: "E", runtime: "N,E" } as const;

/** "streaming" is the chat endpoint; "runtime" is everything else. */
export function kiroIdentityHeaders(
  client: keyof typeof SDK_MODE,
): Record<string, string> {
  const identity = `KiroIDE-${KIRO_IDE_VERSION}`;
  return {
    "User-Agent": `aws-sdk-js/1.0.0 ua/2.1 os/windows#10.0.26200 lang/js md/nodejs#22.21.1 api/codewhisperer${client}#1.0.0 m/${SDK_MODE[client]} ${identity}`,
    "x-amz-user-agent": `aws-sdk-js/1.0.0 ${identity}`,
  };
}
