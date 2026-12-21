import { expect, test } from "bun:test";
import { rewards } from "./rewards.js";
import { ACTIONS, LEVELS } from "../../rewards/config.js";

test("GET /config serves levels and enabled actions from the code config", async () => {
  const res = await rewards.request("/config");
  expect(res.status).toBe(200);
  const { data } = (await res.json()) as {
    data: { levels: Array<{ level: number; description: string | null }>; actions: Array<{ type: string }> };
  };
  expect(data.levels.map((l) => l.level)).toEqual(LEVELS.map((l) => l.level).sort((a, b) => a - b));
  expect(data.levels[1]!.description).toBeNull();
  expect(data.actions.map((a) => a.type)).toEqual(ACTIONS.map((a) => a.type).sort());
  expect(Object.keys(data).sort()).toEqual(["actions", "levels"]);
});
