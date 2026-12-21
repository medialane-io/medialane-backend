export type Reserved = { status: "PENDING" };
export type StepState = Reserved | { status: "SUBMITTED" | "SUCCEEDED" | "REVERTED"; txHash: string };
export type Pinned = string | Reserved;

export function pinnedValue(value: Pinned | undefined): string | null {
  return typeof value === "string" ? value : null;
}

export function isInFlight(state: StepState | undefined): boolean {
  return state?.status === "PENDING" || state?.status === "SUBMITTED";
}

export function canSubmit(state: StepState | undefined): boolean {
  return state === undefined || state.status === "REVERTED";
}
