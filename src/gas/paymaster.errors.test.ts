import { test, expect } from "bun:test";
import { classifyPaymasterError, buildWithRetry } from "./paymaster.js";
import { allowsFallbackFunding } from "@medialane/sdk/starknet";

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
  expect(out.message).toContain("could not be executed");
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
  expect(classifyPaymasterError(new Error("fetch failed")).code).toBe("network_unavailable");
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

const NODE_DOWN = "execution error internal error error sending request for url (https://starknet.juno.avnu.fi/v0_10)";

test("the paymaster losing its own node is an outage, not the caller's transaction failing", () => {
  const out = classifyPaymasterError(rpcError(NODE_DOWN));
  expect(out.status).toBe(503);
  expect(out.code).toBe("network_unavailable");
  expect(out.message).not.toMatch(/balance|funds/i);
});

test("an outage never leads to the user being asked to pay the gas", () => {
  for (const err of [rpcError(NODE_DOWN), new Error("fetch failed"), null]) {
    const out = classifyPaymasterError(err);
    expect(allowsFallbackFunding(out.code, out.status, "build")).toBe(false);
  }
});

test("losing the node while submitting may have broadcast, so the actions are not released", () => {
  expect(classifyPaymasterError(rpcError(NODE_DOWN), "execute").code).toBe("may_have_broadcast");
});

function failing(errors: unknown[]) {
  let calls = 0;
  const client = {
    buildTransaction: async () => {
      const err = errors[calls++];
      if (err) throw err;
      return { typed_data: "ok" };
    },
    executeTransaction: async () => { throw new Error("never submits"); },
  };
  return { client, calls: () => calls };
}
const noWait = async () => {};

test("a build is tried again through a short outage", async () => {
  const f = failing([rpcError(NODE_DOWN), new Error("fetch failed")]);
  expect(await buildWithRetry(f.client, {}, noWait)).toEqual({ typed_data: "ok" });
  expect(f.calls()).toBe(3);
});

test("a build gives up after three tries", async () => {
  const f = failing(Array(5).fill(rpcError(NODE_DOWN)));
  await expect(buildWithRetry(f.client, {}, noWait)).rejects.toBeDefined();
  expect(f.calls()).toBe(3);
});

test("a transaction the chain refuses is not tried again", async () => {
  const f = failing([rpcError("argent/multicall-failed")]);
  await expect(buildWithRetry(f.client, {}, noWait)).rejects.toBeDefined();
  expect(f.calls()).toBe(1);
});

test("the reason survives a long request dump in front of it", () => {
  const dump = "x".repeat(6000);
  const out = classifyPaymasterError(new Error(`RPC: paymaster_executeTransaction with params {${dump}}\n\n 156: An error occurred (TRANSACTION_EXECUTION_ERROR): {"execution_error":"THE REAL REASON"}`), "execute");
  expect(out.detail).toContain("THE REAL REASON");
  expect(out.detail.length).toBeLessThanOrEqual(1500);
});
