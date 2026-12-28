import type { Call } from "starknet";
import { normalizeAddress } from "../../utils/starknet.js";
import type { IntentCall } from "./fee.js";

export function toIntentCall(call: Call): IntentCall {
  return {
    contractAddress: normalizeAddress("STARKNET", call.contractAddress),
    entrypoint: call.entrypoint,
    calldata: ((call.calldata ?? []) as unknown[]).map(String),
  };
}
