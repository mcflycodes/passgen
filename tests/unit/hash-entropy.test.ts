import assert from "node:assert/strict";
import { test } from "node:test";
import { config } from "../../src/config/validate.ts";
import { log2BigInt, passphraseBits, passwordBits } from "../../src/core/entropy.ts";
import {
  BCRYPT_BITS,
  BCRYPT_BYTES,
  bcryptPassphraseBits,
  bcryptPassphrasePrefixBits,
  bcryptPasswordBits,
  bcryptPasswordPrefixBits,
  digestBits,
  passphraseMaxBytes,
} from "../../src/core/hash-entropy.ts";
import { defaultPassphraseOptions, filteredWordCount } from "../../src/core/passphrase.ts";
import {
  countPasswords,
  defaultCounts,
  defaultOptions,
  type PasswordPlan,
  type PasswordType,
  planPassword,
} from "../../src/core/password.ts";

const lowercase = (length: number) =>
  planPassword(
    {
      ...defaultOptions(config.password),
      length,
      uppercase: false,
      numbers: false,
      simple: false,
      complex: false,
      counts: defaultCounts(config.password, length),
    },
    config.password,
  );

for (const length of [71, 72, 73, 128])
  test(`bcrypt lowercase boundary ${length} bytes`, () => {
    const plan = lowercase(length);
    assert.ok(Math.abs(bcryptPasswordBits(plan) - Math.min(Math.min(length, 72) * Math.log2(26), 184)) < 1e-10);
    assert.ok(bcryptPasswordBits(plan) <= 72 * Math.log2(26));
    assert.equal(digestBits(passwordBits(plan)), 128);
  });

for (const bits of [127.999, 128, 128.001, 838])
  test(`NTLM digest boundary ${bits} bits`, () => assert.equal(digestBits(bits), Math.min(bits, 128)));

test("constrained prefix bound cannot exceed a brute-force marginal min-entropy", () => {
  const plan = {
    length: 74,
    pool: ["a", "b"],
    types: [
      { name: "lowercase" as const, characters: ["a"], min: 73, max: 73 },
      { name: "uppercase" as const, characters: ["b"], min: 1, max: 1 },
    ],
  };
  // 74 equiprobable strings. The all-a 72-byte prefix has two completions.
  assert.ok(bcryptPasswordBits(plan) <= Math.log2(74 / 2));
  assert.ok(bcryptPasswordBits(plan) >= 0);
});

/**
 * Exact min-entropy of the first 72 characters, -log2 of the most likely
 * prefix, by enumeration: every prefix composition (each type's count) and
 * every suffix string. A prefix's probability is its number of completions
 * over the total, and completions depend only on the prefix composition. The
 * first-character rule restricts the prefix's first character only.
 */
function exactPrefixMinEntropy(plan: PasswordPlan): { total: bigint; bits: number } {
  const types = plan.types;
  const size = types.map((type) => BigInt(type.characters.length));
  const factorial = [1n];
  for (let n = 1; n <= BCRYPT_BYTES; n++) factorial.push((factorial[n - 1] as bigint) * BigInt(n));
  // Strings of a composition: multinomial coefficient times characters per position.
  const strings = (counts: number[], positions: number) =>
    counts.reduce(
      (product, count, index) => (product * (size[index] as bigint) ** BigInt(count)) / (factorial[count] as bigint),
      factorial[positions] as bigint,
    );
  const suffixes = new Map<string, bigint>();
  const walk = (left: number, counts: number[], weight: bigint) => {
    if (left === 0) {
      const key = counts.join();
      suffixes.set(key, (suffixes.get(key) ?? 0n) + weight);
      return;
    }
    types.forEach((_, index) => {
      const next = [...counts];
      next[index] = (next[index] as number) + 1;
      walk(left - 1, next, weight * (size[index] as bigint));
    });
  };
  walk(
    plan.length - BCRYPT_BYTES,
    types.map(() => 0),
    1n,
  );
  let total = 0n;
  let most = 0n;
  const compose = (index: number, left: number, counts: number[]) => {
    const type = types[index] as PasswordType;
    if (index === types.length - 1) {
      const prefix = [...counts, left];
      let count = 0n;
      if (!plan.dontStartWithSymbol) count = strings(prefix, BCRYPT_BYTES);
      else
        types.forEach((first, i) => {
          if (first.name === "symbols" || (prefix[i] as number) === 0) return;
          const rest = prefix.map((c, j) => (j === i ? c - 1 : c));
          count += (size[i] as bigint) * strings(rest, BCRYPT_BYTES - 1);
        });
      if (count === 0n || left > type.max) return;
      let completions = 0n;
      for (const [key, weight] of suffixes) {
        const added = key.split(",").map(Number);
        if (
          types.every(
            (t, i) =>
              (prefix[i] as number) + (added[i] as number) >= t.min &&
              (prefix[i] as number) + (added[i] as number) <= t.max,
          )
        )
          completions += weight;
      }
      total += count * completions;
      if (completions > most) most = completions;
      return;
    }
    for (let c = 0; c <= Math.min(left, type.max); c++) compose(index + 1, left - c, [...counts, c]);
  };
  compose(0, BCRYPT_BYTES, []);
  return { total, bits: log2BigInt(total) - log2BigInt(most) };
}

const type = (name: PasswordType["name"], characters: string[], min: number, max: number): PasswordType => ({
  name,
  characters,
  min,
  max,
});

test("bcrypt prefix bound does not apply the first-character rule to the suffix", () => {
  // "a" or "!", 73 characters, not starting with "!": 2^72 passwords. Each
  // 72-character prefix has both completions, so the prefix carries exactly 71 bits.
  const plan: PasswordPlan = {
    length: 73,
    pool: ["a", "!"],
    types: [type("lowercase", ["a"], 0, 73), type("symbols", ["!"], 0, 73)],
    dontStartWithSymbol: true,
  };
  assert.equal(countPasswords(plan), 2n ** 72n);
  assert.equal(exactPrefixMinEntropy(plan).bits, 71);
  assert.ok(Math.abs(bcryptPasswordPrefixBits(plan) - 71) < 1e-10, String(bcryptPasswordPrefixBits(plan)));
});

test("bcrypt prefix bound never exceeds the brute-force prefix min-entropy on small alphabets", () => {
  const sets: Array<(length: number) => PasswordType[]> = [
    (length) => [type("lowercase", ["a"], 0, length), type("symbols", ["!"], 0, length)],
    (length) => [type("lowercase", ["a", "b"], 1, length), type("symbols", ["!"], 1, length)],
    (length) => [type("numbers", ["1"], 0, length), type("symbols", ["!", "?", "#"], 0, length)],
    (length) => [type("lowercase", ["a"], 1, length), type("symbols", ["!", "?"], 0, 3)],
    (length) => [type("lowercase", ["a"], 70, length), type("symbols", ["!", "?"], 1, length - 70)],
    (length) => [
      type("lowercase", ["a"], 1, length),
      type("numbers", ["1", "2"], 0, 2),
      type("symbols", ["!", "?", "#"], 1, length),
    ],
  ];
  let checked = 0;
  for (const length of [73, 74, 75])
    for (const make of sets)
      for (const dontStartWithSymbol of [false, true]) {
        const types = make(length);
        const plan: PasswordPlan = { length, pool: types.flatMap((t) => t.characters), types, dontStartWithSymbol };
        const exact = exactPrefixMinEntropy(plan);
        if (exact.total === 0n) continue;
        assert.equal(exact.total, countPasswords(plan), JSON.stringify(plan));
        const bound = bcryptPasswordPrefixBits(plan);
        assert.ok(bound <= exact.bits + 1e-9, `${JSON.stringify(plan)}: bound ${bound} > exact ${exact.bits}`);
        assert.ok(bound >= 0);
        checked++;
      }
  assert.equal(checked, 36);
});

for (const words of [8, 9, 12])
  test(`bcrypt passphrase ${words} nine-byte words with no separator`, () => {
    const options = {
      ...defaultPassphraseOptions,
      words,
      minWordLength: 9,
      maxWordLength: 9,
      number: false,
      symbol: false,
    };
    const prefix = 8 * Math.log2(filteredWordCount(options));
    assert.equal(passphraseMaxBytes(options), words * 9);
    assert.ok(Math.abs(bcryptPassphraseBits(options) - prefix) < 1e-10);
    assert.ok(bcryptPassphraseBits(options) <= passphraseBits(options));
  });

test("long phrase counts only complete words and included number digits", () => {
  const options = {
    ...defaultPassphraseOptions,
    words: 12,
    minWordLength: 9,
    maxWordLength: 9,
    capitalize: "random" as const,
  };
  // Five 9-byte words + five 4-byte separators + seven bytes of word six.
  const bound = 5 * (Math.log2(filteredWordCount(options)) + 1) + 10 * Math.log2(10);
  assert.ok(Math.abs(bcryptPassphraseBits(options) - bound) < 1e-10);
  assert.ok(bcryptPassphraseBits(options) < passphraseBits(options));
});

test("separator byte boundary counts number digits, fixed symbols add no entropy", () => {
  const options = { ...defaultPassphraseOptions, words: 12, minWordLength: 8, maxWordLength: 8 };
  // Six (8 + 4)-byte groups exactly fill 72 bytes, with twelve number digits.
  assert.ok(
    Math.abs(bcryptPassphraseBits(options) - (6 * Math.log2(filteredWordCount(options)) + 12 * Math.log2(10))) < 1e-10,
  );
});

test("unseparated variable-length words charge for ambiguous segmentations", () => {
  const options = { ...defaultPassphraseOptions, words: 12, number: false, symbol: false };
  const bound = 7 * (Math.log2(filteredWordCount(options)) - Math.log2(6));
  assert.ok(Math.abs(bcryptPassphraseBits(options) - bound) < 1e-10);
});

for (const cap of [184, 256])
  for (const bits of [cap - 0.001, cap, cap + 0.001])
    test(`offline digest cap ${cap} at ${bits} bits`, () => {
      assert.equal(digestBits(bits, cap), Math.min(bits, cap));
      assert.ok(digestBits(bits, cap) <= cap);
    });

for (const length of [39, 40, 128])
  test(`bcrypt digest caps both short and truncated passwords (${length} characters)`, () => {
    const plan = lowercase(length);
    assert.equal(bcryptPasswordBits(plan), Math.min(bcryptPasswordPrefixBits(plan), 184));
    assert.ok(bcryptPasswordBits(plan) <= 184);
  });

for (const words of [5, 12])
  test(`passphrase ${words} words respects both slow-hash digest caps`, () => {
    const options = { ...defaultPassphraseOptions, words };
    const prefix = bcryptPassphrasePrefixBits(options);
    assert.ok(prefix < BCRYPT_BITS);
    assert.equal(bcryptPassphraseBits(options), prefix);
    const bits = passphraseBits(options);
    assert.equal(digestBits(bits, 8 * config.meter.attacks.argon2id.tagBytes), Math.min(bits, 256));
  });
