import { expect, test } from "bun:test";
import { centavosForCredits, createBrlRateReader } from "./brl";

const HOUR = 60 * 60 * 1000;

function reader(answers: (() => Response)[]) {
  const urls: string[] = [];
  let now = Date.UTC(2026, 11, 28, 12);
  const read = createBrlRateReader({
    fetchImpl: async (input) => {
      urls.push(String(input));
      return answers[Math.min(urls.length, answers.length) - 1]!();
    },
    now: () => now,
  });
  return { read, urls, advance: (ms: number) => (now += ms) };
}

const ptax = (rate: number) => () => Response.json({ value: [{ cotacaoVenda: rate }] });
const down = () => new Response("", { status: 503 });

test("an order costs one US cent per credit plus five dollars, at the given rate", () => {
  expect(centavosForCredits(1000, 5.6691)).toBe(5669 + 2835);
  expect(centavosForCredits(5000, 5.6691)).toBe(28346 + 2835);
});

test("reads the latest selling rate of the last ten days and keeps it for an hour", async () => {
  const { read, urls, advance } = reader([ptax(5.6691), ptax(5.7)]);
  expect(await read()).toBe(5.6691);
  expect(await read()).toBe(5.6691);
  expect(urls).toHaveLength(1);
  expect(urls[0]).toContain("@i='12-18-2026'");
  expect(urls[0]).toContain("@f='12-28-2026'");
  advance(HOUR);
  expect(await read()).toBe(5.7);
});

test("keeps the last rate for up to a day while the source is down, then has none", async () => {
  const { read, advance } = reader([ptax(5.6691), down]);
  await read();
  advance(HOUR);
  expect(await read()).toBe(5.6691);
  advance(24 * HOUR);
  expect(await read()).toBeNull();
});

test("an empty or malformed answer is no rate", async () => {
  expect(await reader([() => Response.json({ value: [] })]).read()).toBeNull();
  expect(await reader([() => new Response("<html>")]).read()).toBeNull();
  expect(await reader([ptax(0)]).read()).toBeNull();
});
