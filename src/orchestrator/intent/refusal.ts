import { IntentParamsError } from "@medialane/sdk/starknet";

export class IntentRefusal extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "IntentRefusal";
  }
}

/** Why a request was refused, or null when the failure is ours. */
export function refusalReason(err: unknown): string | null {
  return err instanceof IntentRefusal || err instanceof IntentParamsError ? err.message : null;
}
