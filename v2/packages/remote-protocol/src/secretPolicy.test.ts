import { remoteCommandVerdict, SECRET_COMMAND_TYPES } from "@zli-v2/contracts";
import { expect, it } from "vitest";

import { PEER_PROJECT_COLLABORATE_COMMANDS, PEER_PROJECT_READ_COMMANDS } from "./peerPolicy.js";

it("keeps every secret command from people a project is shared with, and off remote machines", () => {
  for (const type of SECRET_COMMAND_TYPES) {
    expect(PEER_PROJECT_READ_COMMANDS.has(type), type).toBe(false);
    expect(PEER_PROJECT_COLLABORATE_COMMANDS.has(type), type).toBe(false);
    expect(remoteCommandVerdict({ type }).allowed, type).toBe(false);
  }
});
