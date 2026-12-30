import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test } from "@playwright/test";
import { closeDesktop, createGitFixture, launchDesktop } from "./desktop-fixtures.js";

/** Boat.dev with working sandboxes whose SSH server never answers. */
async function brokenBoat() {
  const boxes: { id: string; name: string; state: string }[] = [];
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://x").pathname;
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      const send = (value: unknown, status = 200) => {
        response.writeHead(status, { "Content-Type": "application/json" });
        response.end(JSON.stringify(value));
      };
      if (path.endsWith("/sshkey")) {
        const hostKey = `ssh-ed25519 ${Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from("ssh-ed25519"), Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, 1)]).toString("base64")}`;
        return send({ success: true, sshEndpoint: "127.0.0.1:1", sshUser: "user", hostKey });
      }
      if (request.method === "POST" && path === "/sandboxes") {
        const box = { id: `bx_${boxes.length + 1}`, name: JSON.parse(body).name ?? "box", state: "ready" };
        boxes.push(box);
        return send({ sandbox: box });
      }
      if (path === "/sandboxes") return send({ sandboxes: boxes, pageInfo: { hasMore: false } });
      send({ sandbox: boxes.find((box) => path.endsWith(box.id)) });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { boxes, server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

test("a machine that cannot be reached stays in the list, and trying again does not make another", async () => {
  test.skip(process.env.ZLI_RUN_E2E !== "1");
  const boat = await brokenBoat();
  const { repo, root } = await createGitFixture();
  const app = await launchDesktop(repo, root, { env: { BOAT_API_BASE: boat.url } });
  try {
    await app.app.evaluate(({ dialog, safeStorage }) => {
      dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false });
      // CI's Linux has no keychain, and ZLI refuses to save an API key without one.
      safeStorage.isAsyncEncryptionAvailable = async () => true;
      safeStorage.getSelectedStorageBackend = () => "gnome_libsecret";
      safeStorage.encryptStringAsync = async (text) => Buffer.from(`sealed:${text}`);
      safeStorage.decryptStringAsync = async (sealed) => ({
        result: sealed.toString().slice("sealed:".length),
        shouldReEncrypt: false,
      });
    });
    const page = app.page;
    await page.getByRole("button", { name: "Settings" }).click();
    const settings = page.getByRole("dialog", { name: "Settings" });
    await settings.getByRole("tab", { name: "Machines" }).click();
    await settings.getByRole("button", { name: /Cloud machines/u }).click();
    const cloud = page.getByRole("dialog", { name: "Cloud machines" });
    await cloud.getByRole("button", { name: "Connect Boat.dev" }).click();
    await cloud.locator('input[type="password"]').fill("boat_test_key_for_e2e");
    await cloud.getByRole("button", { name: "Connect Boat.dev" }).click();
    await expect(cloud).toContainText("Boat.dev is connected. Now create your first machine.");
    await page.screenshot({ path: test.info().outputPath("1-saved.png") });

    await cloud.getByPlaceholder("devbox").fill("my-box");
    await cloud.getByRole("button", { name: "Create on Boat.dev" }).click();
    await expect(cloud.getByRole("status")).toContainText("You can close this window");
    await page.screenshot({ path: test.info().outputPath("2-creating.png") });
    await expect(cloud.getByRole("alert")).toContainText("my-box was created, but ZLI could not connect to it", {
      timeout: 60_000,
    });
    await expect(cloud.getByRole("button", { name: "Open my-box" })).toBeEnabled();
    await page.screenshot({ path: test.info().outputPath("3-failed.png") });
    await cloud.getByRole("button", { name: "Open my-box" }).click();
    await expect(cloud.getByRole("alert")).toHaveCount(0);
    await expect(cloud.getByRole("alert")).toContainText("could not be reached", { timeout: 60_000 });

    await cloud.getByRole("button", { name: "Close", exact: true }).last().click();
    await expect(settings.getByRole("list", { name: "Machines" })).toContainText("my-box");
    await page.screenshot({ path: test.info().outputPath("4-settings.png") });
    expect(boat.boxes).toHaveLength(1);
  } finally {
    await closeDesktop(app);
    boat.server.close();
  }
});
