import { randomInt } from "crypto";

const ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const LENGTH = 8;
const PATTERN = new RegExp(`\\bML[${ALPHABET}]{${LENGTH}}\\b`);

export const newOrderReference = (): string =>
  `ML${Array.from({ length: LENGTH }, () => ALPHABET[randomInt(ALPHABET.length)]).join("")}`;

export const orderReferenceIn = (text: string): string | null => PATTERN.exec(text)?.[0] ?? null;
