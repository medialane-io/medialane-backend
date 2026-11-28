import { ec } from "starknet";

export function signedBy(signature: InstanceType<typeof ec.starkCurve.Signature>, messageHash: string, starkKey: string): boolean {
  const x = BigInt(starkKey).toString(16).padStart(64, "0");
  return ["02", "03"].some((prefix) => ec.starkCurve.verify(signature, messageHash, prefix + x));
}
