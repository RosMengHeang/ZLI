import { describe, expect, it } from "vitest";

import { redactSecrets } from "./projectNotes.js";
import { distinctSecrets, findSecrets, insertedSecrets, replaceSecrets, withSavedSecrets } from "./secretShapes.js";
import { hideSecretCodes } from "./secrets.js";

// Built from parts, so scanners do not take these made-up keys for real ones.
const RANDOM = "aB3dE5fG7hJ9kL2mN4pQ6rS8tU1vW3xY5zA7bC9dE2fG4hJ6";
const STRIPE = ["sk", "live", RANDOM].join("_");
const GITHUB = ["ghp", RANDOM.slice(0, 36)].join("_");
const ANTHROPIC = ["sk", "ant", "api03", RANDOM].join("-");
const names = (text: string) => findSecrets(text).map(({ name }) => name);

describe("findSecrets", () => {
  it("finds keys anywhere in a text, and only the key", () => {
    const text = `use ${STRIPE}, then "${GITHUB}" (${ANTHROPIC}).`;
    expect(findSecrets(text).map(({ name, value }) => [name, value])).toEqual([
      ["STRIPE_SECRET_KEY", STRIPE],
      ["GITHUB_TOKEN", GITHUB],
      ["ANTHROPIC_API_KEY", ANTHROPIC],
    ]);
    expect(replaceSecrets(text, findSecrets(text), (index) => `<${index}>`)).toBe('use <0>, then "<1>" (<2>).');
  });

  it("takes the name from the line, and unknown keys by their name", () => {
    expect(names(`BILLING_KEY=${STRIPE}\nexport MY_APP_SECRET="${RANDOM}"\nDB_PASSWORD: ${RANDOM} # prod`)).toEqual([
      "BILLING_KEY",
      "MY_APP_SECRET",
      "DB_PASSWORD",
    ]);
  });

  it("finds private keys and database addresses with a password", () => {
    const pem = `-----BEGIN RSA PRIVATE KEY-----\n${RANDOM}\n-----END RSA PRIVATE KEY-----`;
    const url = `postgres://app:${RANDOM}@db.example.com:5432/app?sslmode=require`;
    expect(findSecrets(`${pem}\n${url}`).map(({ value }) => value)).toEqual([pem, url]);
  });

  it("leaves ordinary text, examples and public values alone", () => {
    for (const text of [
      "The sk-ant-prefix and a task-management-service-with-a-long-name-here-2024 class",
      "ANTHROPIC_API_KEY=sk-ant-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
      "API_KEY=your_api_key_goes_here\nTOKEN=process.env.GITHUB_TOKEN_2\nSECRET=<your-deploy-key-goes-here-1>",
      "postgres://postgres:postgres@localhost:5432/dev postgres://u:hunter2abc@127.0.0.1/x",
      `NEXT_PUBLIC_FIREBASE_KEY=${["AIza", RANDOM.slice(0, 35)].join("")}`,
      `const TOKEN_LIMIT_KEY = 1234567890;\nPRIMARY_KEY=id\nsha256-${RANDOM}`,
      "commit c9482adc8fd2b1e0a7d6c5b4a3928170f6e5d4c3",
    ])
      expect(names(text), text).toEqual([]);
  });

  it("stays fast on a large paste", () => {
    const text = `${"PASSWORD_A = aaaa-bbbb sk-ant sk_live_ postgres://a:b "}\n`.repeat(20_000);
    const started = performance.now();
    findSecrets(text);
    expect(performance.now() - started).toBeLessThan(3_000);
  });

  it("is what handoffs and notes leave out too", () => {
    expect(redactSecrets(`pay with ${STRIPE}`)).toEqual({ text: "pay with [secret removed]", removed: 1 });
    const ref = `DATABASE_URL:${RANDOM.slice(0, 22)}`;
    for (const marks of ["_", "__", "**", "`"])
      expect(hideSecretCodes(`${marks}${ref}${marks}`)).toBe(`${marks}DATABASE_URL:[code hidden]${marks}`);
    expect(redactSecrets(`zli secret run ${ref} -- x`).text).toBe("zli secret run DATABASE_URL:[code hidden] -- x");
  });
});

describe("insertedSecrets", () => {
  const key = `ghp_${"aB3dE6gH9k".repeat(4)}`;

  it("finds a key added in one go, at the end, in the middle or over a selection", () => {
    for (const [before, after] of [
      ["", key],
      ["Use ", `Use ${key}`],
      ["Use  to push", `Use ${key} to push`],
      ["Use OLD to push", `Use ${key} to push`],
    ] as const)
      expect(insertedSecrets(before, after).map(({ value }) => value)).toEqual([key]);
  });

  it("finds a key whose name was already typed", () => {
    const value = "q9Xv2Lm7Rt4Bn8Zk";
    expect(insertedSecrets("DB_PASSWORD=", `DB_PASSWORD=${value}`)).toMatchObject([{ name: "DB_PASSWORD", value }]);
  });

  it("finds a key pasted right against other text", () => {
    for (const [before, after] of [
      ["use", `use${key}`],
      ["use g", `use g${key}`],
      ["use it", `use${key} it`],
      ["use9k", `use${key}9k`],
    ] as const) {
      const [found, ...others] = insertedSecrets(before, after);
      expect(others).toEqual([]);
      expect(after.slice(found?.start, found?.end)).toBe(found?.value);
      expect(withSavedSecrets(after, found ? [found] : [], ["GITHUB_TOKEN:one"]), after).not.toContain(key.slice(4));
    }
  });

  it("leaves the word after a pasted key out of it, and keeps a name typed before it", () => {
    expect(insertedSecrets("hello", `${key}hello`)).toMatchObject([{ value: key, start: 0 }]);
    expect(insertedSecrets("DEPLOY_TOKEN=", `DEPLOY_TOKEN=${key}`)).toMatchObject([
      { name: "DEPLOY_TOKEN", value: key },
    ]);
  });

  it("finds an address pasted over the same one with another password", () => {
    const address = (password: string) => `postgres://app:${password}@db.example.com/app`;
    for (const password of ["q9Xv2Lm7Rt4B", "pq9Xv2Lm7Rd"])
      expect(insertedSecrets(address("password"), address(password)), password).toMatchObject(
        findSecrets(address(password)),
      );
    expect(insertedSecrets(address("password"), address("q9Xv2Lm7Rt4B"))).toHaveLength(1);
    // Typed on, and words put beside a key that was let through.
    expect(insertedSecrets(address("q9Xv2Lm7Rt4"), address("q9Xv2Lm7Rt4B"))).toEqual([]);
    expect(insertedSecrets(`${key} `, `${key} please`)).toEqual([]);
  });

  it("finds a value pasted over a longer text that differs only in the middle", () => {
    for (const value of [key, "postgres://app:q9Xv2Lm7Rt4B@db.example.com/app"])
      for (let at = 1; at < value.length; at += 1)
        for (const extra of ["**", "...", " or a much longer piece "]) {
          const before = value.slice(0, at) + extra + value.slice(at);
          expect(
            insertedSecrets(before, value).map((secret) => secret.value),
            before,
          ).toEqual([value]);
        }
  });

  it("finds a value pasted over part of a text, wherever the two are the same", () => {
    const password = "q9Xv2Lm7Rt4Bn8Zk5Wc3";
    const other = "zR7yT1uK4oP8sD2fG6hJ";
    const cases = [
      [key, key],
      [`postgres://app:${password}@db.example.com/app`, `postgres://app:${password}@db.example.com/app`],
      [`API_KEY=${password}`, password],
    ] as const;
    for (const [paste, value] of cases)
      for (const [left, right] of [
        ["", ""],
        ["_", "_"],
        ["use", " now"],
        ["Set ", " please"],
        ["9", ""],
        ["MY", ""],
        ["MY", "_"],
      ])
        for (let start = 0; start < value.length - 1; start += 1)
          for (const end of [0, 1, 5].filter((length) => start + length < value.length - 1)) {
            const at = paste.length - value.length + start;
            const old = paste.slice(0, at) + other.slice(0, 7) + paste.slice(paste.length - end);
            const after = left + paste + right;
            const found = insertedSecrets(left + old + right, after);
            expect(
              found.some((secret) => secret.value.includes(value)),
              `${left}[${old}]${right}`,
            ).toBe(true);
            expect(
              withSavedSecrets(
                after,
                found,
                distinctSecrets(found).map(({ name }) => `${name}:one`),
              ),
            ).not.toContain(value.slice(-6));
          }
    const value = "q9Xv2Lm7Rt4Bn8Zk5Wc3";
    expect(insertedSecrets("MYAPI_KEY=old", `MYAPI_KEY=${value}`)).toMatchObject([{ value }]);
    expect(insertedSecrets("_ghp_example_", `_${key}_`)).toMatchObject([{ value: key }]);
  });

  it("does not take ordinary replacements for keys", () => {
    for (const [before, after] of [
      ["see task-12", "see task-1a2b3c4d5e6f"],
      ["API_KEY=old", "API_KEY=process.env.STRIPE_API_KEY1"],
      ["the old plan for the login page", "the new plan for the login page"],
      ["postgres://app:pw@localhost/app", "postgres://app:q9Xv2Lm7@localhost/app"],
    ] as const)
      expect(insertedSecrets(before, after), after).toEqual([]);
  });

  it("ignores typing, deleting, and text added around a key that was let through", () => {
    expect(insertedSecrets(`${key.slice(0, 9)}*${key.slice(9)}`, key)).toEqual([]);
    expect(insertedSecrets(`${key}abc`, key)).toEqual([]);
    expect(insertedSecrets(`${key} and more`, `${key} more`)).toEqual([]);
    expect(insertedSecrets("some ordinary words", "some words")).toEqual([]);
    expect(insertedSecrets(key, key)).toEqual([]);
    expect(insertedSecrets(key.slice(0, -1), key)).toEqual([]);
    expect(insertedSecrets(`${key} and more`, key)).toEqual([]);
    expect(insertedSecrets(key, `${key} is the one to use for the release`)).toEqual([]);
    expect(insertedSecrets("", "a long paste with nothing secret in it")).toEqual([]);
  });
});

describe("withSavedSecrets", () => {
  const first = `ghp_${"aB3dE6gH9k".repeat(4)}`;
  const second = `npm_${"zY8wV5tS2q".repeat(4)}`;
  const text = `Use ${first}, then ${second}, then ${first}.`;

  it("replaces every copy of each key", () => {
    const found = findSecrets(text);
    expect(distinctSecrets(found).map(({ value }) => value)).toEqual([first, second]);
    const message = withSavedSecrets(text, found, ["GITHUB_TOKEN:one", "NPM_TOKEN:two"]);
    expect(message).not.toContain(first);
    expect(message).not.toContain(second);
    expect(message.match(/zli secret run GITHUB_TOKEN:one -- /gu)).toHaveLength(2);
  });

  it("replaces a copy that does not look like a key where it stands", () => {
    const value = "q9Xv2Lm7Rt4Bn8Zk5Wc3Hd6J";
    const paste = `DB_PASSWORD=${value}\nAuthorization: Bearer ${value}\ncurl -u me:${value}${value}`;
    const message = withSavedSecrets(paste, findSecrets(paste), ["DB_PASSWORD:one"]);
    expect(message).not.toContain(value);
    expect(message.match(/DB_PASSWORD:one/gu)).toHaveLength(4);
  });

  it("fails without showing a key when a code is missing", () => {
    expect(() => withSavedSecrets(text, findSecrets(text), ["GITHUB_TOKEN:one"])).toThrow("A secret was not saved.");
  });
});
