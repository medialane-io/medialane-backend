import { definitionOf } from "./services/index.js";
import type { RunReport } from "./run-store.js";

export const READY = "READY";

export interface RecipientStatus {
  recipient: string;
  status: "DELIVERED" | "NOT_DELIVERED";
}

export type PublicRunReport = RunReport & { recipients: RecipientStatus[] };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function publicProgress(progress: unknown): unknown {
  if (!isRecord(progress) || !isRecord(progress.wallets)) return progress;
  const wallets = Object.fromEntries(
    Object.entries(progress.wallets).map(([guest, value]) => [guest, typeof value === "string" ? READY : value]),
  );
  return { ...progress, wallets };
}

export function publicRun<T extends { progress: unknown }>(run: T): T {
  return { ...run, progress: publicProgress(run.progress) };
}

function recipientsOf(report: RunReport): RecipientStatus[] {
  const definition = definitionOf(report.service);
  let spec: unknown;
  try {
    spec = definition.parseSpec(report.spec);
  } catch {
    return [];
  }
  const delivered = new Set(definition.deliveredGuests(spec, report.progress));
  return definition.guests(spec).map((recipient) => ({
    recipient,
    status: delivered.has(recipient) ? "DELIVERED" : "NOT_DELIVERED",
  }));
}

export function publicReport(report: RunReport): PublicRunReport {
  return { ...publicRun(report), recipients: recipientsOf(report) };
}
