import type { ThreadProjection } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { chipModel, servedModelNote } from "./servedModel.js";

const thread = (extra: Partial<ThreadProjection>) => ({ provider: "droid", ...extra }) as ThreadProjection;

describe("chipModel", () => {
  it("names the picked model while the agent runs it", () => {
    expect(chipModel("gpt-6.3-astra", undefined, undefined)).toBe("gpt-6.3-astra");
  });

  it("names the Droid Core model once Droid switches to it", () => {
    expect(chipModel("gpt-6.3-astra", "gpt-6.3-astra", "glm-5.4")).toBe("glm-5.4");
  });

  it("names a model the person picks during the switch, which the next message applies", () => {
    expect(chipModel("kimi-k3", "gpt-6.3-astra", "glm-5.4")).toBe("kimi-k3");
  });

  it("goes back to the pick when Droid switches back", () => {
    expect(chipModel("gpt-6.3-astra", undefined, undefined)).toBe("gpt-6.3-astra");
  });
});

describe("servedModelNote", () => {
  it("says nothing while the agent runs the picked model", () => {
    expect(servedModelNote(thread({}), undefined, undefined, "gpt-6.3-astra")).toBeUndefined();
  });

  it("says why the chip changed and what comes back", () => {
    const note = servedModelNote(thread({ servedModel: "glm-5.4" }), undefined, "gpt-6.3-astra", "gpt-6.3-astra");
    expect(note).toBe(
      "Droid switched to glm-5.4 on its own, as it does when standard usage runs out. It goes back to gpt-6.3-astra when that usage resets.",
    );
    expect(note).not.toContain("\u2014");
  });

  it("goes away once the person picks another model", () => {
    expect(servedModelNote(thread({ servedModel: "glm-5.4" }), undefined, "gpt-6.3-astra", "kimi-k3")).toBeUndefined();
  });
});
