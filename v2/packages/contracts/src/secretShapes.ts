import { SecretName } from "./secrets.js";

/** A credential found in text. `start` and `end` hold the value alone, without the name before it. */
export type FoundSecret = { name: string; value: string; start: number; end: number };

/**
 * Keys told by their documented prefix and length. Loose enough for new lengths, strict enough that ordinary text,
 * slugs and class names do not match.
 */
const KEY_SHAPES: readonly (readonly [name: string, body: string])[] = [
  ["OPENROUTER_API_KEY", "sk-or-v1-[0-9a-f]{48,}"],
  ["CLAUDE_CODE_OAUTH_TOKEN", "sk-ant-oat[\\w-]{40,}"],
  ["ANTHROPIC_API_KEY", "sk-ant-[\\w-]{40,}"],
  ["OPENAI_API_KEY", "sk-(?:proj|svcacct|admin)-[\\w-]{40,}"],
  ["OPENAI_API_KEY", "sk-[A-Za-z0-9]{32,}"],
  ["STRIPE_SECRET_KEY", "(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}"],
  ["STRIPE_WEBHOOK_SECRET", "whsec_[A-Za-z0-9+/=]{24,}"],
  ["GITHUB_TOKEN", "gh[pousr]_[A-Za-z0-9]{36,}"],
  ["GITHUB_TOKEN", "github_pat_[A-Za-z0-9_]{50,}"],
  ["GITLAB_TOKEN", "glpat-[\\w-]{20,}"],
  ["GOOGLE_API_KEY", "AIza[\\w-]{35}"],
  ["GROQ_API_KEY", "gsk_[A-Za-z0-9]{40,}"],
  ["XAI_API_KEY", "xai-[A-Za-z0-9]{60,}"],
  ["HF_TOKEN", "hf_[A-Za-z0-9]{30,}"],
  ["PERPLEXITY_API_KEY", "pplx-[A-Za-z0-9]{40,}"],
  ["REPLICATE_API_TOKEN", "r8_[A-Za-z0-9]{30,}"],
  ["NPM_TOKEN", "npm_[A-Za-z0-9]{36,}"],
  ["LINEAR_API_KEY", "lin_api_[A-Za-z0-9]{32,}"],
  ["SENDGRID_API_KEY", "SG\\.[\\w-]{16,}\\.[\\w-]{30,}"],
  ["SLACK_TOKEN", "xox[abeoprs]-[A-Za-z0-9-]{20,}"],
];

/** The shapes above, for code that removes credentials from text. */
export const KEY_PATTERNS: readonly RegExp[] = KEY_SHAPES.map(([, body]) => keyPattern(body));

const PRIVATE_KEY = /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z]+ )*PRIVATE KEY-----/gu;
const DATABASE_URL =
  /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?):\/\/[^\s:/@"'`]*:([^\s/@"'`]+)@([^\s:/"'`]+)[^\s"'`]*/gu;
/** NAME=value or NAME: value on a line of its own, where the name says it is a secret. */
const ASSIGNMENT =
  /^([ \t]*(?:export[ \t]+)?["']?([A-Z][A-Z0-9_]*)["']?[ \t]*[:=][ \t]*["']?)([\w+/=.~-]{16,})(?=["']?,?[ \t]*(?:#.*)?$)/gmu;
type Shapes = { keys: readonly RegExp[]; address: RegExp; assignment: RegExp; secretWord: RegExp };
const SECRET_WORD =
  /(?:^|_)(?:PASSWORD|PASSWD|SECRET|TOKEN|API_?KEY|(?:PRIVATE|ACCESS|SECRET|AUTH|ENCRYPTION)_?KEY)(?:_|$)/u;
const ON_THEIR_OWN: Shapes = {
  keys: KEY_PATTERNS,
  address: DATABASE_URL,
  assignment: ASSIGNMENT,
  secretWord: SECRET_WORD,
};
/**
 * The same shapes with no regard to what stands around them. A paste is cut off from the text beside it only while the
 * person makes it; afterwards a key can touch the word before it.
 */
const ANYWHERE: Shapes = {
  keys: KEY_SHAPES.map(([, body]) => new RegExp(body, "gu")),
  address: new RegExp(DATABASE_URL.source.replace(/^\\b/u, ""), "gu"),
  secretWord: /(?:PASSWORD|PASSWD|SECRET|TOKEN|API_?KEY|(?:PRIVATE|ACCESS|SECRET|AUTH|ENCRYPTION)_?KEY)(?:_|$)/u,
  assignment: /(["']?([A-Z][A-Z0-9_]*)["']?[ \t]*[:=][ \t]*["']?)([\w+/=.~-]{16,})/gu,
};
/** Build tools put variables with these prefixes in the web page itself. */
const PUBLIC_NAME = /^(?:NEXT_PUBLIC|NUXT_PUBLIC|EXPO_PUBLIC|PUBLIC|VITE|REACT_APP|VUE_APP|GATSBY|STORYBOOK)_/u;
const NAME_BEFORE = /(?:^|[^\w])([A-Z][A-Z0-9_]*)["']?[ \t]*[:=][ \t]*["']?$/u;
const EXAMPLE_PASSWORDS = new Set(["password", "pass", "postgres", "root", "secret", "example", "user", "changeme"]);

function keyPattern(body: string): RegExp {
  return new RegExp(`(?<![\\w-])${body}(?![\\w-])`, "gu");
}

/** Filled-in examples, such as sk-ant-xxxxxxxx, repeat a few characters. */
function looksReal(value: string): boolean {
  return new Set(value).size >= 10 && /\d/u.test(value) && /[a-z]/iu.test(value);
}

function nameBefore(text: string, start: number): string | undefined {
  const name = NAME_BEFORE.exec(text.slice(Math.max(0, start - 100), start))?.[1];
  return name !== undefined && SecretName.safeParse(name).success ? name : undefined;
}

/** Every credential in the text, in order and without overlaps. A miss is possible; an unlisted shape is left alone. */
export function findSecrets(text: string): FoundSecret[] {
  return scan(text, ON_THEIR_OWN).map(({ from: _from, ...secret }) => secret);
}

/** `from` is where the match starts, which for NAME=value is before the value. */
function scan(text: string, shapes: Shapes): (FoundSecret & { from: number })[] {
  const found: (FoundSecret & { from: number })[] = [];
  const add = (name: string, value: string, start: number, from = start) => {
    const end = start + value.length;
    if (found.some((entry) => start < entry.end && entry.start < end)) return;
    found.push({ name: nameBefore(text, start) ?? name, value, start, end, from });
  };
  for (const { 0: value, index } of text.matchAll(PRIVATE_KEY)) add("PRIVATE_KEY", value, index);
  for (const match of text.matchAll(shapes.address)) {
    const [value, password = "", host = ""] = match;
    const local = /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|host\.docker\.internal)$/u.test(host) || !host.includes(".");
    if (local || EXAMPLE_PASSWORDS.has(password.toLowerCase()) || /[<>${}[\]*]/u.test(password)) continue;
    add("DATABASE_URL", value, match.index);
  }
  KEY_SHAPES.forEach(([name], at) => {
    for (const { 0: value, index } of text.matchAll(shapes.keys[at] as RegExp)) {
      if (!looksReal(value)) continue;
      // Google's browser keys are made to be public, and a public name says this is one.
      if (name === "GOOGLE_API_KEY" && PUBLIC_NAME.test(nameBefore(text, index) ?? "")) continue;
      add(name, value, index);
    }
  });
  for (const match of text.matchAll(shapes.assignment)) {
    const [, before = "", name = "", value = ""] = match;
    if (!shapes.secretWord.test(name) || PUBLIC_NAME.test(name) || !looksReal(value)) continue;
    if (/^(?:process|import|config|os|env)\./u.test(value)) continue;
    add(SecretName.safeParse(name).success ? name : "API_KEY", value, match.index + before.length, match.index);
  }
  return found.sort((left, right) => left.start - right.start);
}

/** The text with each found secret replaced, in the order found. */
export function replaceSecrets(text: string, found: readonly FoundSecret[], stand: (index: number) => string): string {
  let out = "";
  let at = 0;
  found.forEach((secret, index) => {
    out += text.slice(at, secret.start) + stand(index);
    at = secret.end;
  });
  return out + text.slice(at);
}

/** A secret pasted into empty space changes at least this much; everything found above is this long. */
const LEAST_PASTE = 16;
const MOST_SHIFT = 8;

/**
 * The secrets one change to a text brought in, for a message box that reports a paste only as its new text. Empty for
 * typing, and for secrets that were already there.
 */
export function insertedSecrets(before: string, after: string): FoundSecret[] {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start += 1;
  let same = 0;
  while (
    same < before.length - start &&
    same < after.length - start &&
    before[before.length - 1 - same] === after[after.length - 1 - same]
  )
    same += 1;
  const end = after.length - same;
  const added = end - start;
  const removed = before.length - same - start;
  // One key press at a time is typing.
  if (added < 2 && removed < 2) return [];
  const inContext = findSecrets(after).filter((secret) => secret.start < end && start < secret.end);
  // A paste can begin or end with the same characters as the text it replaces, so the change shows only part of a key,
  // with the rest right beside it.
  const across = scan(after, ANYWHERE)
    .filter((secret) => secret.from < end && start < secret.end && (secret.from < start || end < secret.end))
    .filter((secret) => !before.includes(secret.value))
    .map(({ from: _from, ...secret }) => secret);
  // A paste over a similar text, such as the same address with a new password, changes only a few characters of it.
  // Over a longer one it can even look like a deletion.
  const found: FoundSecret[] = [];
  const add = (secret: FoundSecret) => {
    if (found.every((other) => other.end <= secret.start || secret.end <= other.start)) found.push(secret);
  };
  const inOrder = () => found.sort((left, right) => left.start - right.start);
  if (added < LEAST_PASTE) {
    for (const secret of [...inContext.filter(({ value }) => !before.includes(value)), ...across]) add(secret);
    return inOrder();
  }
  // Where text was replaced, the edges of the paste are not known, and the shorter reading could leave the end of a key.
  if (removed > 0) for (const secret of across) add(secret);
  // Otherwise the paste on its own comes first: next to a word, a key is missed or takes the word along. When the text around
  // the paste repeats its first or last characters, the paste may also have started a little earlier.
  for (let shift = 0; shift <= MOST_SHIFT; shift += 1) {
    for (const secret of findSecrets(after.slice(start - shift, end - shift))) {
      const at = secret.start + start - shift;
      // A name typed before the paste says more than the kind of key.
      const name = inContext.find((other) => other.start === at)?.name ?? secret.name;
      add({ ...secret, name, start: at, end: secret.end + start - shift });
    }
    if (shift === start || after[start - shift - 1] !== after[end - shift - 1]) break;
  }
  for (const secret of [...inContext, ...across]) add(secret);
  return inOrder();
}

/** One entry for each value, however often it is in the text. */
export function distinctSecrets(found: readonly FoundSecret[]): { name: string; value: string }[] {
  return [...new Map(found.map(({ value, name }) => [value, name]))].map(([value, name]) => ({ name, value }));
}

/** The message with each secret replaced by what the agent needs to use it. `refs` follow `distinctSecrets`. */
export function withSavedSecrets(text: string, found: readonly FoundSecret[], refs: readonly string[]): string {
  const secrets = distinctSecrets(found);
  const refOf = new Map(secrets.map(({ value }, index) => [value, refs[index]]));
  // The same value can also stand where it does not look like a key, such as after "Bearer". Longest first, so a value
  // inside another one does not break it up.
  const all = [...found];
  for (const { name, value } of secrets.toSorted((left, right) => right.value.length - left.value.length))
    for (let start = text.indexOf(value); start >= 0; start = text.indexOf(value, start + value.length)) {
      const end = start + value.length;
      if (all.every((other) => other.end <= start || end <= other.start)) all.push({ name, value, start, end });
    }
  all.sort((left, right) => left.start - right.start);
  return replaceSecrets(text, all, (index) => {
    const ref = refOf.get(all[index]?.value ?? "");
    if (!ref) throw new Error("A secret was not saved.");
    return `[${ref.split(":")[0]} is saved in ZLI. Use it with: zli secret run ${ref} -- <command>]`;
  });
}

/** Enough to tell which key it is. A key file or an address ends the same as any other, so only its kind is named. */
export function secretHint(value: string): string {
  if (value.startsWith("-----BEGIN")) return "Private key";
  if (value.includes("://")) return "Address with a password";
  return `••••${value.slice(-4)}`;
}
