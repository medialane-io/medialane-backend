import { env } from "../config/env.js";
import { createLogger } from "./logger.js";
import prisma from "../db/client.js";
import { renderTemplate, type RenderedEmail, type TemplateRequest } from "./mailTemplates.js";

const log = createLogger("mailer");

const DEFAULT_FROM_NAME = "Medialane";
const MAX_FROM_NAME_LENGTH = 40;

export function sanitizeFromName(name: string | null | undefined): string {
  const cleaned = (name ?? "")
    .replace(/[^\p{L}\p{N} .&'’-]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_FROM_NAME_LENGTH)
    .trim();
  return cleaned || DEFAULT_FROM_NAME;
}

export async function fromNameForApp(appId: string | null): Promise<string> {
  if (!appId) return DEFAULT_FROM_NAME;
  const app = await prisma.app.findUnique({ where: { id: appId }, select: { name: true } });
  return sanitizeFromName(app?.name);
}

export type EmailMessage = TemplateRequest & { to: string; fromName?: string; replyTo?: string };

export interface ReadyEmail extends RenderedEmail {
  to: string;
  fromName: string;
  replyTo?: string;
}

export type EmailChannel = (email: ReadyEmail) => Promise<boolean>;

const RELAY_PATH = "/api/internal/send-email";
const SMTP_ERROR_CODE = /^E[A-Z_]{2,20}$/;

export function sendFailure(status: number, body: unknown): { status: number; code?: string } {
  const failure: { status: number; code?: string } = { status };
  if (typeof body !== "object" || body === null) return failure;
  const code = (body as { code?: unknown }).code;
  if (typeof code === "string" && SMTP_ERROR_CODE.test(code)) failure.code = code;
  return failure;
}

export const relayChannel: EmailChannel = async (email) => {
  if (!env.MAIL_RELAY_SECRET) return false;
  const res = await fetch(`${env.MAIL_RELAY_URL || env.IO_APP_URL}${RELAY_PATH}`, {
    method: "POST",
    headers: { "x-relay-secret": env.MAIL_RELAY_SECRET, "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(email),
    signal: AbortSignal.timeout(20_000),
  });
  if (res.ok) return true;
  log.error(sendFailure(res.status, await res.json().catch(() => null)), "Email send failed");
  return false;
};

export async function sendEmail(message: EmailMessage, channel: EmailChannel = relayChannel): Promise<boolean> {
  const { to, fromName, replyTo, ...template } = message;
  try {
    const delivered = await channel({ to, fromName: fromName ?? DEFAULT_FROM_NAME, replyTo, ...renderTemplate(template, env.IO_APP_URL) });
    if (!delivered) log.warn({ template: message.template }, "Email was not delivered");
    return delivered;
  } catch (err) {
    log.error({ code: err instanceof Error ? err.name : undefined }, "Email send failed");
    return false;
  }
}

type Send = (message: EmailMessage) => Promise<boolean>;

export interface VerificationMailDeps {
  send: Send;
  fromNameFor: (appId: string | null) => Promise<string>;
}

export async function sendVerificationCode(
  to: string,
  code: string,
  appId: string | null = null,
  deps: VerificationMailDeps = { send: sendEmail, fromNameFor: fromNameForApp },
): Promise<void> {
  const fromName = await deps.fromNameFor(appId);
  const delivered = await deps.send({ to, fromName, template: "verification-code", data: { code } });
  if (!delivered) log.warn("Could not send the verification code email");
}

async function sendGuardianAlert(message: EmailMessage, logLabel: string, send: Send): Promise<void> {
  if (!(await send(message))) log.warn(`Could not send the ${logLabel} email`);
}

export const sendGuardianSetEmail = (to: string, walletAddress: string, send: Send = sendEmail): Promise<void> =>
  sendGuardianAlert({ to, template: "guardian-set", data: { walletAddress } }, "guardian added alert", send);

export const sendGuardianEscapeTriggeredEmail = (
  to: string,
  walletAddress: string,
  readyAt: Date,
  send: Send = sendEmail,
): Promise<void> =>
  sendGuardianAlert(
    { to, template: "guardian-escape-triggered", data: { walletAddress, readyAt } },
    "guardian escape alert",
    send,
  );

export const sendGuardianEscapeCompletedEmail = (to: string, walletAddress: string, send: Send = sendEmail): Promise<void> =>
  sendGuardianAlert(
    { to, template: "guardian-escape-completed", data: { walletAddress } },
    "guardian escape completed alert",
    send,
  );
