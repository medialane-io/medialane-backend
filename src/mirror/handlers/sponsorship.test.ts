import { describe, expect, test } from "bun:test";
import { IPSponsorshipABI } from "@medialane/sdk/starknet";
import { eventDecoder, field } from "../../utils/abi.js";
import { emitEvent } from "../../../test/chainEvents.js";

const decode = eventDecoder(IPSponsorshipABI);
const pad = (felt: string) => "0x" + BigInt(felt).toString(16).padStart(64, "0");

const offerCreated = (uri: string, specificSponsor: string | null) =>
  emitEvent(IPSponsorshipABI, "0x1", "OfferCreated", {
    offer_id: 2n ** 128n + 5n, author: "0xa1", nft_contract: "0xc0", token_id: 7, min_amount: 500, duration: 86_400,
    payment_token: "0xabc", license_terms_uri: uri, transferable: true, royalty_bps: 500,
    specific_sponsor: specificSponsor, created_at: 100,
  });

describe("sponsorship events decode by the contract ABI", () => {
  test("every field of an offer, with a u256 across the 128-bit boundary", () => {
    const e = decode(offerCreated("ipfs://short-cid", null))!;
    expect(e.name).toBe("OfferCreated");
    expect(field.number(e.fields.offer_id)).toBe((2n ** 128n + 5n).toString());
    expect(field.address(e.fields.author)).toBe(pad("0xa1"));
    expect(field.number(e.fields.min_amount)).toBe("500");
    expect(Number(e.fields.duration as bigint)).toBe(86400);
    expect(e.fields.license_terms_uri).toBe("ipfs://short-cid");
    expect(e.fields.transferable).toBe(true);
  });

  test("a specific sponsor is Some(address) or None", () => {
    const some = decode(offerCreated("x", "0xdef"))!.fields.specific_sponsor as { isSome(): boolean; unwrap(): bigint };
    expect(some.isSome()).toBe(true);
    expect(field.address(some.unwrap())).toBe(pad("0xdef"));
    const none = decode(offerCreated("x", null))!.fields.specific_sponsor as { isSome(): boolean };
    expect(none.isSome()).toBe(false);
  });

  test("license terms longer than one word and in multi-byte UTF-8 read back whole", () => {
    for (const uri of ["ipfs://" + "a".repeat(40), "license terms — 商標 ó"]) {
      expect(decode(offerCreated(uri, null))!.fields.license_terms_uri).toBe(uri);
    }
  });
});
