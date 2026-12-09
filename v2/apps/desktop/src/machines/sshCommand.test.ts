import { describe, expect, it } from "vitest";

import { classifySshFailure, knownHostsOption, remoteInvocation, sshArgs, sshEnvironment } from "./sshCommand.js";

describe("sshArgs", () => {
  const args = sshArgs({
    host: "devbox",
    knownHosts: knownHostsOption(["C:\\Users\\Dev Person\\.ssh\\known_hosts"], "C:\\Data\\ssh\\known_hosts"),
    launcher: "zli-remote",
    verb: "connect",
  });

  it("verifies host keys strictly and never replaces them", () => {
    expect(args).toContain("StrictHostKeyChecking=yes");
    expect(args).toContain("UpdateHostKeys=no");
    expect(args).toContain("BatchMode=yes");
    expect(args).not.toContain("StrictHostKeyChecking=accept-new");
    expect(args.join(" ")).not.toMatch(/StrictHostKeyChecking=no/u);
  });

  it("forwards nothing from this computer", () => {
    for (const option of [
      "ForwardAgent=no",
      "ForwardX11=no",
      "ClearAllForwardings=yes",
      "Tunnel=no",
      "GSSAPIDelegateCredentials=no",
      "PermitLocalCommand=no",
      "ControlMaster=no",
    ]) {
      expect(args).toContain(option);
    }
    expect(args.slice(0, 4)).toEqual(["-T", "-a", "-x", "-k"]);
    expect(args.some((arg) => /^-[LRDW]$/u.test(arg))).toBe(false);
  });

  it("ends options before the host and runs only the launcher verb", () => {
    expect(args.slice(-3)).toEqual(["--", "devbox", "zli-remote connect"]);
    expect(remoteInvocation("~/.local/bin/zli-remote", "status")).toBe("~/.local/bin/zli-remote status");
  });

  it("keeps the person's known_hosts and adds ZLI's own file, quoted", () => {
    expect(args).toContain('UserKnownHostsFile="C:/Users/Dev Person/.ssh/known_hosts" "C:/Data/ssh/known_hosts"');
    expect(() => knownHostsOption(['a"b'], "c")).toThrow();
  });
});

describe("sshEnvironment", () => {
  it("passes what ssh needs and drops secrets", () => {
    const env = sshEnvironment({
      PATH: "/usr/bin",
      HOME: "/home/dev",
      SSH_AUTH_SOCK: "/tmp/agent",
      OPENAI_API_KEY: "sk-secret",
      ANTHROPIC_API_KEY: "secret",
      ZLI_RUNTIME_TOKEN: "token",
      GITHUB_TOKEN: "ghp",
    });
    expect(env).toMatchObject({ PATH: "/usr/bin", HOME: "/home/dev", SSH_AUTH_SOCK: "/tmp/agent" });
    expect(JSON.stringify(env)).not.toMatch(/secret|token|ghp/u);
  });
});

describe("classifySshFailure", () => {
  it("fails closed on a changed key", () => {
    const stderr =
      "@@@@@@@@\n@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\nHost key verification failed.";
    expect(classifySshFailure(255, stderr)?.code).toBe("host-key-changed");
  });

  it("tells an unknown host apart", () => {
    expect(
      classifySshFailure(
        255,
        "No ED25519 host key is known for devbox and you have requested strict checking.\nHost key verification failed.",
      )?.code,
    ).toBe("host-unknown");
  });

  it("reads sign-in, network, and missing launcher failures", () => {
    expect(classifySshFailure(255, "dev@devbox: Permission denied (publickey).")?.code).toBe("auth-failed");
    expect(classifySshFailure(255, "ssh: Could not resolve hostname devbox")?.code).toBe("unreachable");
    expect(classifySshFailure(127, "bash: zli-remote: command not found")?.code).toBe("not-installed");
    expect(classifySshFailure(0, "")).toBeUndefined();
  });
});
