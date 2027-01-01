import { EventEmitter } from "node:events";

import { type RunPreview, RunPreviewsInput } from "@zli-v2/contracts";
import { describe, expect, it, vi } from "vitest";

import type { SshChild } from "../sshProcess.js";
import { MachinePreviewPages } from "./MachinePreviewPages.js";
import { parsePorts, RemotePreviews } from "./RemotePreviews.js";

const socket = (port: number, inode: number, state = "0A") =>
  `tcp    0: 0100007F:${port.toString(16).toUpperCase().padStart(4, "0")} 00000000:0000 ${state} 00000000:00000000 00:00000000 00000000  1000        0 ${inode} 1 0000 100 0 0 10 0`;

const listing = (...lines: string[]) => ["Welcome to the box", "zli-ports", ...lines, "zli-ports-end", ""].join("\n");

describe("parsePorts", () => {
  it("lists apps with their program, once each, in order", () => {
    const text = listing(
      "tcp   sl  local_address rem_address   st",
      socket(5173, 11),
      socket(3000, 12),
      socket(3000, 13),
      socket(4000, 14, "01"),
      "sock 11 node",
    );
    expect(parsePorts(text)).toEqual([{ port: 3000 }, { port: 5173, process: "node" }]);
  });

  it("leaves out ZLI's own sockets, system ports, and the services' own agents", () => {
    const text = listing(
      socket(41000, 21),
      "sock 21 zli-own-listening-socket",
      socket(22, 22),
      socket(49983, 23),
      socket(8080, 24),
    );
    expect(parsePorts(text)).toEqual([{ port: 8080 }]);
  });

  it("reads lsof on a Mac, and says nothing about output that was cut off", () => {
    const mac = "lsof node 501 me 23u IPv4 0x1 0t0 TCP 127.0.0.1:3000 (LISTEN)";
    expect(parsePorts(listing(mac))).toEqual([{ port: 3000, process: "node" }]);
    expect(parsePorts("zli-ports\ntcp")).toBeUndefined();
  });
});

class FakeChild extends EventEmitter {
  stderr = new EventEmitter();
  kill = vi.fn(() => {
    this.emit("close", 0);
    return true;
  });
}

function setup(answers: () => Promise<boolean>, waitMs = 400) {
  const children: FakeChild[] = [];
  const forward = vi.fn(async () => {
    const child = new FakeChild();
    children.push(child);
    return child as unknown as SshChild;
  });
  let port = 50_000;
  const previews = new RemotePreviews({
    machine: (id) => (id === "m1" ? { label: "box", runScript: vi.fn(), forward } : undefined),
    freePort: async () => ++port,
    answers,
    waitMs,
  });
  return { previews, children, forward };
}

describe("RemotePreviews", () => {
  it("opens one link per app and uses it again until it ends", async () => {
    const { previews, children, forward } = setup(async () => true);
    const [first, same] = [await previews.open("m1", 3000), await previews.open("m1", 3000)];
    expect(first).toEqual({ port: 3000, url: "http://127.0.0.1:50001/" });
    expect(same).toEqual(first);
    expect(forward).toHaveBeenCalledOnce();
    children[0]?.emit("close", 255);
    expect((await previews.open("m1", 3000)).url).toBe("http://127.0.0.1:50002/");
    previews.close("m1");
    expect(children[1]?.kill).toHaveBeenCalled();
  });

  it("shares one link between two openings at once", async () => {
    const { previews, forward } = setup(async () => true);
    const [first, second] = await Promise.all([previews.open("m1", 3000), previews.open("m1", 3000)]);
    expect(second).toEqual(first);
    expect(forward).toHaveBeenCalledOnce();
  });

  it("stops a link that was still starting when the machine closed", async () => {
    let started: (child: SshChild) => void = () => undefined;
    const child = new FakeChild();
    const previews = new RemotePreviews({
      machine: () => ({
        label: "box",
        runScript: vi.fn(),
        forward: () =>
          new Promise((done) => {
            started = done;
          }),
      }),
      freePort: async () => 50_001,
      answers: async () => true,
    });
    const opening = expect(previews.open("m1", 3000)).rejects.toThrow("connection to box was closed");
    await new Promise((done) => setTimeout(done));
    previews.close("m1");
    started(child as unknown as SshChild);
    await opening;
    expect(child.kill).toHaveBeenCalledOnce();
  });

  it("says why an app could not be reached, and stops the link", async () => {
    const { previews, children } = setup(async () => {
      children[0]?.stderr.emit("data", "connect failed: Connection refused");
      return false;
    }, 10);
    await expect(previews.open("m1", 3000)).rejects.toThrow("Could not reach port 3000 on box. connect failed");
    expect(children[0]?.kill).toHaveBeenCalled();
    await expect(previews.open("gone", 3000)).rejects.toThrow("Connect to this machine first.");
  });
});

describe("MachinePreviewPages", () => {
  it("keeps one page per machine and closes only the machine's own", () => {
    const set = vi.fn();
    const pages = new MachinePreviewPages({ set, reload: vi.fn(), closeAll: vi.fn() });
    const page = (port: number) => ({
      port,
      url: "http://127.0.0.1:50001/",
      bounds: { x: 0, y: 0, width: 600, height: 400 },
      pageWidth: 600,
      visible: true,
    });
    const sent = (): RunPreview[] => RunPreviewsInput.parse(set.mock.lastCall?.[0]).previews;
    pages.show("m2", undefined);
    expect(set).not.toHaveBeenCalled();
    pages.show("m1", page(3000));
    const first = sent()[0]?.worktreeId;
    pages.show("m2", page(3000));
    const ids = sent().map((preview) => preview.worktreeId);
    expect(ids).toHaveLength(2);
    expect(ids[1]).not.toBe(first);
    pages.show("m1", undefined);
    expect(sent().map((preview) => preview.worktreeId)).toEqual([ids[1]]);
    pages.show("m1", page(3000));
    expect(sent().at(-1)?.worktreeId).toBe(first);
  });

  it("closes the page left alone longest when there are too many", () => {
    const set = vi.fn();
    const pages = new MachinePreviewPages({ set, reload: vi.fn(), closeAll: vi.fn() });
    const bounds = { x: 0, y: 0, width: 600, height: 400 };
    for (const port of [3001, 3002, 3003, 3004, 3005])
      pages.show(`m${port}`, { port, url: `http://127.0.0.1:${port}/`, bounds, pageWidth: 600, visible: true });
    const { previews } = RunPreviewsInput.parse(set.mock.lastCall?.[0]);
    expect(previews.map((preview) => preview.url.slice(-5, -1))).toEqual(["3002", "3003", "3004", "3005"]);
  });
});
