import { describe, expect, it } from "vitest";

import { keyringSecret, type SecretRunner } from "./readerDeps.js";

const linux = { platform: "linux" as const, keychain: async () => undefined };

function runner(answers: Record<string, string | undefined>): { run: SecretRunner; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    run: async (command, args) => {
      calls.push(command);
      if (command === "python3") expect(args.slice(-2)).toEqual(["Factory CLI", "auth-encryption-key"]);
      return answers[command];
    },
  };
}

describe("keyringSecret on Linux", () => {
  it("uses secret-tool when it is installed", async () => {
    const { run, calls } = runner({ "secret-tool": "key-from-secret-tool\n" });
    expect(await keyringSecret(linux, "Factory CLI", "auth-encryption-key", run)).toBe("key-from-secret-tool");
    expect(calls).toEqual(["secret-tool"]);
  });

  it("asks libsecret through Python when secret-tool is missing", async () => {
    const { run, calls } = runner({ python3: "key-from-libsecret" });
    expect(await keyringSecret(linux, "Factory CLI", "auth-encryption-key", run)).toBe("key-from-libsecret");
    expect(calls).toEqual(["secret-tool", "python3"]);
  });

  it("is undefined when neither finds the password", async () => {
    const { run } = runner({ python3: "" });
    expect(await keyringSecret(linux, "Factory CLI", "auth-encryption-key", run)).toBeUndefined();
  });
});
