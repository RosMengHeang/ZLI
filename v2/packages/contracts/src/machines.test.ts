import { describe, expect, it } from "vitest";

import {
  directHostAlias,
  formatSshAddress,
  MachineId,
  parseSshAddress,
  peerMachineId,
  RemoteLauncherCommand,
  RemoteMachineConfig,
  RemoteMachineInput,
  remoteCommandVerdict,
  remoteMachineId,
  remoteMachineIdFor,
  SshHostAlias,
} from "./machines.js";
import { RuntimeCommand } from "./rpc.js";

describe("peerMachineId", () => {
  it("accepts base64url IDs starting with punctuation without loosening SSH aliases", () => {
    for (const prefix of ["-", "_"]) {
      const id = prefix + "a".repeat(21);
      expect(peerMachineId(id)).toBe(`peer:${id}`);
      expect(MachineId.safeParse(`ssh:${id}`).success).toBe(false);
    }
  });
});

describe("SshHostAlias", () => {
  it("accepts Host names from an SSH config", () => {
    for (const alias of ["devbox", "build-01", "gpu.lab", "a_b"]) expect(SshHostAlias.parse(alias)).toBe(alias);
  });

  it("refuses anything ssh could read as an option, a user, a port, or a pattern", () => {
    for (const alias of ["-oProxyCommand=calc", "user@host", "host:22", "dev box", "*", "dev*", "", "a'b", "a;b"]) {
      expect(SshHostAlias.safeParse(alias).success, alias).toBe(false);
    }
  });
});

describe("RemoteLauncherCommand", () => {
  it("accepts a name or a path and refuses shell syntax", () => {
    expect(RemoteLauncherCommand.parse("zli-remote")).toBe("zli-remote");
    expect(RemoteLauncherCommand.parse("~/.local/bin/zli-remote")).toBe("~/.local/bin/zli-remote");
    for (const bad of ["-x", "zli remote", "zli;rm", "$(id)", "a`b`", "a|b"]) {
      expect(RemoteLauncherCommand.safeParse(bad).success, bad).toBe(false);
    }
  });
});

describe("machine addresses", () => {
  it("reads user@host and user@host:port, and nothing looser", () => {
    expect(parseSshAddress("me@192.168.1.50")).toEqual({ user: "me", hostName: "192.168.1.50", port: 22 });
    expect(parseSshAddress(" me@devbox.example.com:2222 ")).toEqual({
      user: "me",
      hostName: "devbox.example.com",
      port: 2222,
    });
    for (const bad of [
      "devbox",
      "me@",
      "@host",
      "-oProxyCommand=x@host",
      "me@-host",
      "me@host:0",
      "me@host:99999",
      "me@ho st",
      "a@b@c",
    ]) {
      expect(parseSshAddress(bad), bad).toBeUndefined();
    }
  });

  it("gives an address a Host name and machine id, and keeps Host names as they are", () => {
    const target = { user: "me", hostName: "192.168.1.50", port: 2222 };
    expect(directHostAlias(target)).toBe("192.168.1.50-2222");
    expect(formatSshAddress(target)).toBe("me@192.168.1.50:2222");
    expect(remoteMachineIdFor("me@192.168.1.50")).toBe("ssh:192.168.1.50");
    expect(remoteMachineIdFor("devbox")).toBe("ssh:devbox");
    expect(RemoteMachineInput.safeParse({ host: "me@192.168.1.50" }).success).toBe(true);
    expect(RemoteMachineInput.safeParse({ host: "me@bad host" }).success).toBe(false);
  });
});

describe("machine ids", () => {
  it("builds remote ids from aliases and keeps local separate", () => {
    expect(remoteMachineId("devbox")).toBe("ssh:devbox");
    expect(MachineId.parse("local")).toBe("local");
    expect(MachineId.safeParse("ssh:-x").success).toBe(false);
    expect(RemoteMachineConfig.parse({ machineId: "ssh:devbox", host: "devbox", label: "Devbox" }).launcher).toBe(
      "~/.zli/bin/zli-remote",
    );
  });
});

describe("remoteCommandVerdict", () => {
  const verdict = (command: unknown) => remoteCommandVerdict(RuntimeCommand.parse(command) as never);
  const ids = {
    projectId: "00000000-0000-4000-8000-000000000010",
    threadId: "00000000-0000-4000-8000-000000000011",
  };

  it("allows chats, files, and git on the host", () => {
    expect(verdict({ type: "project.register", path: "/home/dev/repo" })).toEqual({ allowed: true });
    expect(verdict({ type: "thread.send", threadId: ids.threadId, text: "hi" })).toEqual({ allowed: true });
    expect(verdict({ type: "thread.send", threadId: ids.threadId, text: "hi", attachments: [] })).toEqual({
      allowed: true,
    });
  });

  it("refuses commands that would move credentials or local files to the host", () => {
    expect(verdict({ type: "accounts.delete", accountId: "00000000-0000-4000-8000-000000000012" }).allowed).toBe(false);
    const attached = verdict({
      type: "thread.send",
      threadId: ids.threadId,
      text: "see",
      attachments: [{ name: "a.png", mimeType: "image/png", dataBase64: "AAAA" }],
    });
    expect(attached.allowed).toBe(false);
  });

  it("refuses command types it does not know", () => {
    expect(remoteCommandVerdict({ type: "something.new" }).allowed).toBe(false);
    expect(remoteCommandVerdict({ type: "diagnostics.createSupportBundle" }).allowed).toBe(false);
  });
});
