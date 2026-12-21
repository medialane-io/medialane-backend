import { describe, expect, test } from "bun:test";
import { applySources, type SourceApplyDeps } from "./applySources.js";
import type { EventSource, SourceFetch } from "./sources.js";
import type { RawStarknetEvent } from "../types/starknet.js";

const event = { from_address: "0x1", keys: [], data: [], block_number: 1, transaction_hash: "0xa" } as unknown as RawStarknetEvent;

function fetchOf(id: string, apply?: EventSource["apply"], cursorTo: number | null = 100): SourceFetch {
  return { source: { id, scope: { kind: "contract", address: "0x1" }, selectors: [], apply }, events: [event], cursorTo };
}

function recordingDeps() {
  const saved: [string, bigint][] = [];
  const failures: string[] = [];
  const caughtUp: string[][] = [];
  const deps: SourceApplyDeps = {
    catchUp: async (created) => void caughtUp.push([...created]),
    saveCursor: async (id, block) => void saved.push([id, block]),
    onFailure: (id) => void failures.push(id),
  };
  return { deps, saved, failures, caughtUp };
}

describe("each source is applied on its own", () => {
  test("a failing source keeps its cursor and the sources after it still run", async () => {
    const { deps, saved, failures } = recordingDeps();
    const ran: string[] = [];
    const failed = await applySources(
      [
        fetchOf("first", async () => void ran.push("first")),
        fetchOf("broken", async () => {
          throw new Error("rpc down");
        }),
        fetchOf("last", async () => void ran.push("last")),
      ],
      new Set(),
      deps,
    );
    expect(ran).toEqual(["first", "last"]);
    expect(failed).toEqual(["broken"]);
    expect(failures).toEqual(["broken"]);
    expect(saved).toEqual([["first", 100n], ["last", 100n]]);
  });

  test("a source whose collection catch-up fails keeps its cursor", async () => {
    const { deps, saved } = recordingDeps();
    deps.catchUp = async () => {
      throw new Error("catch-up failed");
    };
    const failed = await applySources([fetchOf("factory", async () => {})], new Set(), deps);
    expect(failed).toEqual(["factory"]);
    expect(saved).toEqual([]);
  });

  test("collections a source creates are caught up for that source", async () => {
    const { deps, caughtUp } = recordingDeps();
    const affected = new Set<string>();
    await applySources(
      [fetchOf("factory", async (_events, ctx) => {
        ctx.createdCollections.add("0xc");
        ctx.affectedContracts.add("0xc");
      })],
      affected,
      deps,
    );
    expect(caughtUp).toEqual([["0xc"]]);
    expect([...affected]).toEqual(["0xc"]);
  });

  test("sources without a handler or a cursor are left alone", async () => {
    const { deps, saved } = recordingDeps();
    await applySources([fetchOf("core"), fetchOf("main-range", async () => {}, null)], new Set(), deps);
    expect(saved).toEqual([]);
  });
});
