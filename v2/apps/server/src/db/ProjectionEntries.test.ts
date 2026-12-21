import type { RuntimeProjection } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { Database } from "./Database.js";
import { ProjectionEntries } from "./ProjectionEntries.js";
import { packJson, unpackJson } from "./storedJson.js";

type Message = { messageId: string; threadId: string; text: string };

function message(id: string, text = id): Message {
  return { messageId: id, threadId: "thread", text };
}

function projection(messages: Message[] | undefined): RuntimeProjection {
  return { lastSequence: 1, threads: [], ...(messages ? { messages } : {}) } as unknown as RuntimeProjection;
}

function setup() {
  const database = new Database({ path: ":memory:" });
  const entries = new ProjectionEntries(database);
  const save = (value: RuntimeProjection) => {
    const rest = database.transaction(() => entries.save(value));
    entries.commit();
    return rest;
  };
  /** What a fresh engine would read back from the stored rows. */
  const reload = (rest: Record<string, unknown>) =>
    new ProjectionEntries(database).load(JSON.parse(JSON.stringify(rest)) as RuntimeProjection);
  const rowCount = () =>
    (database.raw.prepare("SELECT COUNT(*) AS count FROM projection_entries").get() as { count: number }).count;
  return { database, entries, save, reload, rowCount };
}

describe("ProjectionEntries", () => {
  it("stores the lists as rows and reads them back in order", () => {
    const { save, reload } = setup();
    const messages = [message("a"), message("b"), message("c")];
    const rest = save(projection(messages));
    expect(rest.messages).toBeUndefined();
    expect(reload(rest).messages).toEqual(messages);
  });

  it("writes only the entries whose object changed", () => {
    const { database, save, reload } = setup();
    const a = message("a");
    const b = message("b");
    save(projection([a, b]));
    const writes: unknown[][] = [];
    const prepare = database.raw.prepare.bind(database.raw);
    database.raw.prepare = ((sql: string) => {
      const statement = prepare(sql);
      if (!sql.startsWith("INSERT INTO projection_entries")) return statement;
      const run = statement.run.bind(statement);
      statement.run = ((...args: unknown[]) => {
        writes.push(args);
        return run(...(args as never[]));
      }) as typeof statement.run;
      return statement;
    }) as typeof database.raw.prepare;

    const grown = { ...b, text: "b and more" };
    const rest = save(projection([a, grown, message("c")]));
    expect(writes.map((args) => args[1])).toEqual(["b", "c"]);
    expect(reload(rest).messages).toEqual([a, grown, message("c")]);
  });

  it("keeps the order when an entry in the middle is replaced", () => {
    const { save, reload } = setup();
    const list = [message("a"), message("b"), message("c")];
    save(projection(list));
    const next = [list[0] as Message, message("b", "edited"), list[2] as Message];
    expect(reload(save(projection(next))).messages).toEqual(next);
  });

  it("deletes rows for removed entries and moves a re-delivered entry to the end", () => {
    const { save, reload, rowCount } = setup();
    const [a, b, c] = [message("a"), message("b"), message("c")];
    save(projection([a, b, c]));
    const moved = message("a", "again");
    const rest = save(projection([b, moved]));
    expect(reload(rest).messages).toEqual([b, moved]);
    expect(rowCount()).toBe(2);
  });

  it("rewrites a list that changed order some other way", () => {
    const { save, reload } = setup();
    const [a, b, c] = [message("a"), message("b"), message("c")];
    save(projection([a, b, c]));
    expect(reload(save(projection([c, a, b]))).messages).toEqual([c, a, b]);
  });

  it("moves an inline snapshot written before entries were stored to rows", () => {
    const { save, reload, rowCount, database } = setup();
    database.execute("INSERT INTO projection_entries (list, entry_id, ordinal, entry_json) VALUES (?, ?, ?, ?)", [
      "messages",
      "stale",
      0,
      "{}",
    ]);
    const legacy = new ProjectionEntries(database).load(projection([message("a")]));
    expect(legacy.messages).toEqual([message("a")]);
    const rest = save(legacy);
    expect(reload(rest).messages).toEqual([message("a")]);
    expect(rowCount()).toBe(1);
  });

  it("leaves a list inline when two entries share an id", () => {
    const { save, reload, rowCount } = setup();
    const rest = save(projection([message("a"), message("a", "twin")]));
    expect(rest.messages).toHaveLength(2);
    expect(rowCount()).toBe(0);
    expect(reload(rest).messages).toHaveLength(2);
  });

  it("drops the rows of a list that went away", () => {
    const { save, reload, rowCount } = setup();
    save(projection([message("a")]));
    const rest = save(projection(undefined));
    expect(rowCount()).toBe(0);
    expect(reload(rest).messages).toBeUndefined();
  });

  it("forgets staged writes when the transaction rolls back", () => {
    const { database, entries, save, reload } = setup();
    const a = message("a");
    save(projection([a]));
    expect(() =>
      database.transaction(() => {
        entries.save(projection([a, message("b")]));
        throw new Error("disk full");
      }),
    ).toThrow("disk full");
    entries.discard();
    const rest = save(projection([a, message("c")]));
    expect(reload(rest).messages).toEqual([a, message("c")]);
  });
});

describe("stored JSON", () => {
  it("keeps short JSON as text and deflates long JSON", () => {
    const short = JSON.stringify({ a: 1 });
    const long = JSON.stringify({ text: "x".repeat(4000) });
    expect(packJson(short)).toBe(short);
    const packed = packJson(long);
    expect(packed).toBeInstanceOf(Uint8Array);
    expect((packed as Uint8Array).byteLength).toBeLessThan(long.length / 10);
    expect(unpackJson(packed)).toBe(long);
  });
});
