import { describe, expect, test } from "bun:test";
import { PassportABI, PassportFactoryABI } from "@medialane/sdk/starknet";
import { emitEvent } from "../../../test/chainEvents.js";
import { normalizeAddress } from "../../utils/starknet.js";
import { parsePassportCreated, parseStampAdded } from "./passport.js";

const addr = (n: number) => normalizeAddress("STARKNET", `0x${n.toString(16)}`);

describe("passport events", () => {
  const created = emitEvent(PassportFactoryABI, addr(0xfac), "PassportCreated", {
    passport_id: 7, organizer: addr(1), passport_address: addr(2), name: "Turnê 2027 🎵", symbol: "TOUR",
    base_uri: "ipfs://passport", stamps: [addr(3), addr(4)], required: 2,
  });

  test("PassportCreated carries the organizer, the rule and the stamps in order", () => {
    expect(parsePassportCreated(created)).toEqual({
      passportId: "7", organizer: addr(1), passportAddress: addr(2), name: "Turnê 2027 🎵", symbol: "TOUR",
      baseUri: "ipfs://passport", stamps: [addr(3), addr(4)], required: 2,
    });
  });

  test("StampAdded names the passport that emitted it", () => {
    const event = emitEvent(PassportABI, addr(2), "StampAdded", { collection: addr(5) });
    expect(parseStampAdded(event)).toEqual({ passportAddress: addr(2), stamp: addr(5) });
  });

  test("other events are not passports or stamps", () => {
    expect(parsePassportCreated({ ...created, keys: ["0x1"] })).toBeNull();
    expect(parseStampAdded(created)).toBeNull();
  });
});
