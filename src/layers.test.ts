import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";

const SRC = import.meta.dir;
/** Starts the server, so it is the one file that may know the API. */
const ENTRY = "index.ts";

test("only the API knows the API: business code never imports from it", () => {
  const files = readdirSync(SRC, { recursive: true, encoding: "utf8" }).filter((file) => /\.ts$/.test(file) && !file.startsWith("api/") && file !== ENTRY);
  const offenders = files.flatMap((file) =>
    [...readFileSync(join(SRC, file), "utf8").matchAll(/(?:from|import\()\s*"(\.[^"]+)"/g)]
      .map((match) => relative(SRC, join(SRC, dirname(file), match[1]!)))
      .filter((target) => target.startsWith("api/"))
      .map((target) => `${file} imports ${target}`),
  );
  expect(files.length).toBeGreaterThan(100);
  expect(offenders).toEqual([]);
});
