import { test, expect } from "bun:test";
import { allowsFallbackFunding } from "@medialane/sdk/starknet";
import { classifyPaymasterError } from "./paymaster.js";

function rpcError(executionError: string) {
  return {
    type: "RpcError",
    message: `RPC: paymaster_buildTransaction failed\n\n 156: An error occurred (TRANSACTION_EXECUTION_ERROR): {"execution_error":"${executionError}"}`,
    baseError: { code: 156, data: { execution_error: executionError } },
  };
}

test("an undeployed account is a client error, not an upstream failure", () => {
  const out = classifyPaymasterError(
    rpcError("Message(\\\"0x454e545259504f494e545f4e4f545f464f554e44 ('ENTRYPOINT_NOT_FOUND')\\\")"),
  );
  expect(out.status).toBe(422);
  expect(out.message).toContain("not deployed");
  expect(out.code).toBe("account_not_deployed");
});

test("the classifier does not leak the raw RPC dump to the caller", () => {
  const out = classifyPaymasterError(rpcError("ENTRYPOINT_NOT_FOUND"));
  expect(out.message).not.toContain("paymaster_buildTransaction");
  expect(out.message).not.toContain("execution_error");
});

test("a balance shortfall is named, even when it comes after a long call dump", () => {
  const calls = "0x1234, ".repeat(400);
  for (const reason of ["0x45524332303a20696e73756666696369656e742062616c616e6365 ('ERC20: insufficient balance')", "0x753235365f737562204f766572666c6f77 ('u256_sub Overflow')"]) {
    const out = classifyPaymasterError(rpcError(`Transaction execution has failed: calls [${calls}] Failure reason: ${reason}`));
    expect(out.status).toBe(422);
    expect(out.code).toBe("insufficient_balance");
    expect(out.message).toContain("balance");
  }
});

test("any other execution error is still the caller's transaction failing", () => {
  const out = classifyPaymasterError(rpcError("Message(\\\"argent/multicall-failed\\\")"));
  expect(out.status).toBe(422);
  expect(out.message).toContain("contract refused this action");
  expect(out.code).toBe("not_executable");
});

test("a missing paymaster key is a configuration fault, reported as unavailable", () => {
  const out = classifyPaymasterError(new Error("AVNU_PAYMASTER_API_KEY is not set"));
  expect(out.status).toBe(503);
  expect(out.message).toContain("not configured");
  expect(out.code).toBe("sponsor_unavailable");
});

test("a network failure remains an upstream error", () => {
  expect(classifyPaymasterError(new Error("fetch failed")).status).toBe(503);
  expect(classifyPaymasterError(new Error("socket hang up")).status).toBe(503);
  expect(classifyPaymasterError(new Error("fetch failed")).code).toBe("sponsor_unavailable");
});

test("an unrecognised value does not throw and defaults to upstream", () => {
  expect(classifyPaymasterError(null).status).toBe(503);
  expect(classifyPaymasterError("weird").status).toBe(503);
  expect(classifyPaymasterError(undefined).status).toBe(503);
});

test("an unclassified failure after submitting says it may have broadcast", () => {
  const out = classifyPaymasterError(new Error("socket hang up"), "execute");
  expect(out.status).toBe(502);
  expect(out.code).toBe("may_have_broadcast");
});

test("a configuration fault at execute is still unavailable, since nothing was submitted", () => {
  expect(classifyPaymasterError(new Error("AVNU_PAYMASTER_API_KEY is not set"), "execute").code).toBe("sponsor_unavailable");
});

const NODE_DOWN = "execution error internal error error sending request for url (https://node.example/v0_10)";
const NODE_ANSWERED_GARBAGE = "execution error internal error data did not match any variant of untagged enum JsonRpcResponse";

test("the paymaster losing its own node is not the caller's transaction failing, at either stage", () => {
  for (const reason of [NODE_DOWN, NODE_ANSWERED_GARBAGE, "Internal error", "execution No enabled relayer"]) {
    for (const stage of ["build", "execute"] as const) {
      const out = classifyPaymasterError(rpcError(reason), stage);
      expect(out.status).toBe(503);
      expect(out.code).toBe("sponsor_unavailable");
      expect(allowsFallbackFunding(out.code, out.status, stage)).toBe(true);
      expect(out.message).toContain("AVNU");
      expect(out.message).not.toMatch(/balance|try again/i);
    }
  }
});

test("a submission the paymaster calls uncertain may have broadcast", () => {
  const err = { message: "uncertain", baseError: { code: 171, data: { reason: { type: "duplicate" }, message: "transaction already submitted" } } };
  expect(classifyPaymasterError(err, "execute").code).toBe("may_have_broadcast");
});

test("an answer that is not from the paymaster may have broadcast", () => {
  expect(classifyPaymasterError({ message: "Bad gateway", baseError: "Bad gateway" }, "execute").code).toBe("may_have_broadcast");
});

test("a refusal carries the contract's own reason, not its wrappers", () => {
  const out = classifyPaymasterError(rpcError("execution error Execution error Nested(error: Message(\"0x1 ('Order already filled'), 0x2 ('argent/multicall-failed'), 0x3 ('ENTRYPOINT_FAILED')\"))"));
  expect(out.code).toBe("not_executable");
  expect(out.message).toBe('The contract refused this action with the reason "Order already filled". Nothing was sent and nothing was charged.');
});

test("the detail keeps the reason at the end of a long request dump", () => {
  const out = classifyPaymasterError(new Error(`${"x".repeat(6000)} THE REAL REASON`));
  expect(out.detail).toContain("THE REAL REASON");
  expect(out.detail.length).toBeLessThanOrEqual(1500);
});
