import { ChildProcess } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it, vi } from "vitest";

import { ToolHostProcess } from "./toolHostProcess.js";

const config = { command: "zli", controlFile: "control", toolHostScript: "host.js" };

it("retries after an asynchronous spawn error even without a close event", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zli-tool-host-"));
  const spawn = vi.fn(() => {
    const child = new ChildProcess();
    queueMicrotask(() => child.emit("error", new Error("ENOENT")));
    return child;
  });
  const host = new ToolHostProcess(config, join(dir, "endpoint.json"), { spawn });
  try {
    expect(await host.endpoint()).toBeUndefined();
    expect(await host.endpoint()).toBeUndefined();
    expect(spawn).toHaveBeenCalledTimes(2);
  } finally {
    host.stop();
    await rm(dir, { recursive: true, force: true });
  }
}, 1_000);

it("lets a slow host finish starting after the first chat falls back", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zli-tool-host-"));
  const file = join(dir, "endpoint.json");
  const child = new ChildProcess();
  child.kill = vi.fn(() => true);
  Object.defineProperty(child, "pid", { value: 42 });
  const spawn = vi.fn(() => child);
  const host = new ToolHostProcess(config, file, { spawn });
  try {
    expect(await host.endpoint()).toBeUndefined();
    await writeFile(file, JSON.stringify({ pid: 42, port: 1234, token: "test" }));
    expect(await host.endpoint()).toEqual({ url: "http://127.0.0.1:1234", token: "test" });
    expect(spawn).toHaveBeenCalledTimes(1);
  } finally {
    host.stop();
    await rm(dir, { recursive: true, force: true });
  }
}, 4_000);

it("falls back to stdio when the host cannot launch, without caching a failed launch", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zli-tool-host-"));
  const spawn = vi.fn(() => {
    throw new Error("Cannot start child");
  });
  const host = new ToolHostProcess(config, join(dir, "endpoint.json"), { spawn });
  try {
    expect(await host.endpoint()).toBeUndefined();
    expect(await host.endpoint()).toBeUndefined();
    expect(spawn).toHaveBeenCalledTimes(2);
  } finally {
    host.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

it("starts one tool host on demand for a burst of chat launches", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zli-tool-host-"));
  const file = join(dir, "endpoint.json");
  const spawn = vi.fn(() => {
    const child = new ChildProcess();
    child.kill = vi.fn(() => true);
    Object.defineProperty(child, "pid", { value: 42 });
    void writeFile(file, JSON.stringify({ pid: 42, port: 1234, token: "test" }));
    return child;
  });
  const host = new ToolHostProcess(config, file, { spawn });
  try {
    expect(spawn).not.toHaveBeenCalled();
    const endpoints = await Promise.all(Array.from({ length: 20 }, () => host.endpoint()));
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(endpoints).toEqual(Array(20).fill({ url: "http://127.0.0.1:1234", token: "test" }));
    expect(await host.endpoint()).toEqual(endpoints[0]);
    host.stop();
    expect(await host.endpoint()).toBeUndefined();
    expect(spawn).toHaveBeenCalledTimes(1);
  } finally {
    host.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
