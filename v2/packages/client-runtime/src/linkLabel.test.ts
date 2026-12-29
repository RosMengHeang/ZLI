import { describe, expect, it } from "vitest";

import { linkLabel } from "./linkLabel.js";

describe("linkLabel", () => {
  it("names pull requests and issues, whatever part of their page the address is for", () => {
    expect(linkLabel("https://github.com/a/b/pull/255")).toBe("PR #255");
    expect(linkLabel("https://github.com/a/b/pull/255/files?w=1#diff")).toBe("PR #255");
    expect(linkLabel("https://github.com/a/b/issues/7")).toBe("Issue #7");
    expect(linkLabel("https://gitlab.com/group/sub/app/-/merge_requests/12")).toBe("MR !12");
    expect(linkLabel("https://bitbucket.org/a/b/pull-requests/3")).toBe("PR #3");
  });

  it("keeps any other address whole", () => {
    for (const url of [
      "https://example.com",
      "https://github.com/a/b",
      "https://github.com/a/b/pulls",
      "https://example.com/?next=/a/b/pull/3",
      "not a url/a/b/pull/3",
    ]) {
      expect(linkLabel(url)).toBe(url);
    }
  });
});
