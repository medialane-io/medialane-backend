import { normalizeAddress } from "../../../utils/starknet.js";
import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { hash, num } from "starknet";
import type { AppEnv } from "../../../types/hono.js";
import { createRunRoutes } from "./index.js";
import type { ExecutionDeps, ReceiptEvent, ReceiptStatus } from "./context.js";
import { COLLECTION_CREATED_SELECTOR } from "../../../config/constants.js";
import { createMemoryRunStore } from "../../../launchpad/testing/memory-run-store.js";
import type { DataTokenizationGuestDeps } from "../../../launchpad/services/data-tokenization/guests.js";

const OWNER = "0x0123";
const REGISTRY = "0x0789";

function world(options: { known?: Record<string, string>; deploy?: "fail" } = {}) {
  const store = createMemoryRunStore({ balances: { ac1: 100 }, wallets: [`acct-ac1:${OWNER}`] });
  const { runs, balances, refunds } = store;

  let receipt: ReceiptStatus = "PENDING";
  let events: ReceiptEvent[] = [];
  const pinned: string[] = [];
  const pinnedData: Record<string, unknown>[] = [];
  const issued: string[] = [];
  const pins = new Map<string, { size: number; keyvalues: Record<string, string> }>();
  const executed: unknown[] = [];
  let executeError: Error | null = null;

  const execution: ExecutionDeps = {
    signedUpload: async ({ name }) => (issued.push(name), `https://uploads.test/${name}`),
    pinnedFile: async (cid) => pins.get(cid) ?? null,
    pinJson: async (pin) => {
      const data = pin as Record<string, unknown>;
      pinned.push(String(data.name));
      pinnedData.push(data);
      return `ipfs://meta-${String(data.name)}`;
    },
    mintCalls: { isCollectionOwner: async () => true },
    registry: () => REGISTRY,
    receipt: async () => ({ status: receipt, events }),
    sponsored: {
      clientFactory: () => ({
        buildTransaction: async (req) => {
          const calls = (req as { invoke: { calls: { contractAddress: string; entrypoint: string; calldata: string[] }[] } }).invoke.calls;
          return {
            typed_data: {
              message: {
                Calls: calls.map((call) => ({
                  To: call.contractAddress,
                  Selector: num.toHex(hash.getSelectorFromName(call.entrypoint)),
                  Calldata: call.calldata,
                })),
              },
            },
          };
        },
        executeTransaction: async (req) => {
          if (executeError) throw executeError;
          executed.push(req);
          return { transaction_hash: `0xtx${executed.length}` };
        },
      }),
    },
  };

  const known: Record<string, string> = { ...options.known };
  const registered: string[] = [];
  const dataTokenizationGuests: DataTokenizationGuestDeps = {
    resolveWallets: async (guests) => guests.map((g) => ({ email: g, walletAddress: known[g] ?? null })),
    registerWallet: async (input) => {
      if (options.deploy === "fail") return { status: 502, message: "deploy failed", sent: false };
      registered.push(input.email);
      const walletAddress = `0xa${registered.length}`;
      known[input.email] = walletAddress;
      return { status: 201, reused: false, walletAddress };
    },
  };

  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    c.set("account", { id: "acct-ac1", status: "ACTIVE" });
    c.set("apiCredits", { id: "ac1", accountId: "acct-ac1", creditBalance: 0 });
    await next();
  });
  app.route("/", createRunRoutes({ store, priceOf: async () => 2, execution, dataTokenizationGuests }));

  return {
    app, runs, balances, refunds, pinned, pinnedData, issued, pins, executed, registered,
    failExecute: (err: Error | null) => {
      executeError = err;
    },
    setReceipt: (status: ReceiptStatus, next: ReceiptEvent[] = []) => {
      receipt = status;
      events = next;
    },
  };
}

type World = ReturnType<typeof world>;

const spec = {
  collection: { kind: "existing", collectionId: "3", contractAddress: "0x1" },
  terms: {
    licenseType: "CC BY-SA", commercialUse: "Yes", derivatives: "Share-Alike",
    attribution: "Required", territory: "Worldwide", aiPolicy: "Allowed", royalty: 5,
  },
  items: [
    {
      name: "Report", ipType: "Documents", placement: "document",
      file: { name: "r.pdf", size: 5, type: "application/pdf" },
      image: { name: "c.png", size: 3, type: "image/png" },
    },
  ],
};

const HELD = 2 * 6;

const json = (app: Hono<AppEnv>, method: string, path: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

async function upload(w: World, name: string, bytes: number, runId = "run1") {
  const urlRes = await json(w.app, "POST", `/${runId}/files/upload-url`, { name });
  if (urlRes.status !== 201) return urlRes;
  const cid = `bafy-${name}-${w.issued.length}`;
  w.pins.set(cid, { size: bytes, keyvalues: { run: runId, file: name } });
  return json(w.app, "POST", `/${runId}/files/uploaded`, { name, cid });
}

async function paidRun() {
  const w = world();
  await json(w.app, "POST", "/", { service: "data-tokenization-erc721", spec });
  expect((await json(w.app, "POST", "/run1/checkout", { method: "credits" })).status).toBe(200);
  return w;
}

async function readyBatch() {
  const w = await paidRun();
  expect((await upload(w, "r.pdf", 5)).status).toBe(201);
  expect((await upload(w, "c.png", 3)).status).toBe(201);
  expect((await json(w.app, "POST", "/run1/items/0/metadata", { userAddress: OWNER })).status).toBe(201);
  return w;
}

async function submitBatch(w: World) {
  const built = await json(w.app, "POST", "/run1/batches/0/build", { userAddress: OWNER, calls: [] });
  expect(built.status).toBe(200);
  const { typedData } = (await built.json()) as { typedData: unknown };
  return json(w.app, "POST", "/run1/batches/0/execute", { userAddress: OWNER, typedData, signature: ["0x1", "0x2"] });
}

describe("uploading a paid run's files", () => {
  test("nothing uploads before the run is paid", async () => {
    const w = world();
    await json(w.app, "POST", "/", { service: "data-tokenization-erc721", spec });
    expect((await upload(w, "r.pdf", 5)).status).toBe(409);
    expect(w.issued).toEqual([]);
  });

  test("an upload URL is only issued for a file named in the spec", async () => {
    const w = await paidRun();
    expect((await json(w.app, "POST", "/run1/files/upload-url", { name: "other.pdf" })).status).toBe(400);
    expect(w.issued).toEqual([]);
  });

  test("a file counts only when the pinned upload matches its size and this run, and only once", async () => {
    const w = await paidRun();
    expect((await upload(w, "r.pdf", 9)).status).toBe(409);
    expect(w.runs[0]!.creditsSpent).toBe(0);

    expect((await upload(w, "r.pdf", 5)).status).toBe(201);
    expect(w.runs[0]!.creditsSpent).toBe(2);
    expect((w.runs[0]!.progress as { files: Record<string, string> }).files["r.pdf"]).toMatch(/^ipfs:\/\/bafy-r\.pdf-/);

    expect((await upload(w, "r.pdf", 5)).status).toBe(409);
    expect(w.runs[0]!.creditsSpent).toBe(2);
  });

  test("a file that is already pinned counts when its size matches, whoever pinned it", async () => {
    const w = await paidRun();
    await json(w.app, "POST", "/run1/files/upload-url", { name: "r.pdf" });
    w.pins.set("bafy-earlier", { size: 5, keyvalues: { run: "run9", file: "old.pdf" } });
    expect((await json(w.app, "POST", "/run1/files/uploaded", { name: "r.pdf", cid: "bafy-earlier" })).status).toBe(201);
    expect((w.runs[0]!.progress as { files: Record<string, string> }).files["r.pdf"]).toBe("ipfs://bafy-earlier");
  });

  test("a pin of another size, or no pin, does not count", async () => {
    const w = await paidRun();
    w.pins.set("bafy-wrong-size", { size: 9, keyvalues: {} });
    expect((await json(w.app, "POST", "/run1/files/uploaded", { name: "r.pdf", cid: "bafy-wrong-size" })).status).toBe(409);
    expect((await json(w.app, "POST", "/run1/files/uploaded", { name: "r.pdf", cid: "bafy-missing" })).status).toBe(409);
    expect(w.runs[0]!.creditsSpent).toBe(0);
  });

  test("a file can be retried as often as the upload needs, with no lock on the run", async () => {
    const w = await paidRun();
    for (let i = 0; i < 6; i++) {
      expect((await json(w.app, "POST", "/run1/files/upload-url", { name: "r.pdf" })).status).toBe(201);
    }
  });
});

describe("executing a paid run", () => {
  test("metadata is built by the run, for a wallet on the caller's account, once its files are in", async () => {
    const w = await paidRun();
    expect((await json(w.app, "POST", "/run1/items/0/metadata", { userAddress: "0xbeef" })).status).toBe(403);
    expect((await json(w.app, "POST", "/run1/items/0/metadata", { userAddress: OWNER })).status).toBe(409);
    await upload(w, "r.pdf", 5);
    await upload(w, "c.png", 3);
    expect((await json(w.app, "POST", "/run1/items/0/metadata", { userAddress: OWNER })).status).toBe(201);
    const progress = w.runs[0]!.progress as { tokenUris: Record<string, string> };
    expect(progress.tokenUris["0"]).toBe("ipfs://meta-Report");
  });

  test("a batch runs the run's own calls, whatever the client sends, and completes the run", async () => {
    const w = await readyBatch();
    const submitted = await submitBatch(w);
    expect(submitted.status).toBe(200);
    expect((await submitted.json()) as unknown).toEqual({ transactionHash: "0xtx1" });
    expect((await json(w.app, "POST", "/run1/batches/0/build", { userAddress: OWNER })).status).toBe(409);

    const pending = await json(w.app, "POST", "/run1/batches/0/confirm");
    expect(pending.status).toBe(202);

    w.setReceipt("SUCCEEDED");
    const confirmed = await json(w.app, "POST", "/run1/batches/0/confirm");
    const done = ((await confirmed.json()) as { data: { completed: boolean; report: { id: string; status: string; creditsSpent: number } } }).data;
    expect(done.completed).toBe(true);
    expect(done.report).toMatchObject({ id: "run1", status: "COMPLETED", creditsSpent: HELD, recipients: [] });
    expect(w.runs).toHaveLength(0);
    expect(w.refunds).toEqual([0]);
  });

  test("a reverted batch returns its mint and gas credits and can run again", async () => {
    const w = await readyBatch();
    await submitBatch(w);
    const spentBefore = w.runs[0]!.creditsSpent;
    w.setReceipt("REVERTED");
    await json(w.app, "POST", "/run1/batches/0/confirm");
    expect(w.runs[0]!.creditsSpent).toBe(spentBefore - 6);

    const retried = await submitBatch(w);
    expect(retried.status).toBe(200);
    expect(w.executed).toHaveLength(2);
  });

  test("resume reads the next step from the run", async () => {
    const w = await paidRun();
    await upload(w, "r.pdf", 5);
    const res = await w.app.request("/run1");
    const { data } = (await res.json()) as { data: { next: { kind: string; files: string[] } } };
    expect(data.next).toEqual({ kind: "upload", files: ["c.png"] });
  });

  test("cancelling a paid run refunds what it did not spend, but not while a batch is landing", async () => {
    const w = await readyBatch();
    await submitBatch(w);
    expect((await json(w.app, "POST", "/run1/cancel")).status).toBe(409);

    const fresh = await paidRun();
    await upload(fresh, "r.pdf", 5);
    const balanceBefore = fresh.balances.get("ac1")!;
    const cancelled = await json(fresh.app, "POST", "/run1/cancel");
    expect(cancelled.status).toBe(200);
    expect(((await cancelled.json()) as { data: { status: string } }).data.status).toBe("CANCELLED");
    expect(fresh.runs).toHaveLength(0);
    expect(fresh.balances.get("ac1")).toBe(balanceBefore + HELD - 2);
  });
});

describe("a run that creates its own collection", () => {
  const newCollection = { ...spec, collection: { kind: "new", name: "Archive", symbol: "ARC" } };

  async function paidNewCollectionRun() {
    const w = world();
    await json(w.app, "POST", "/", { service: "data-tokenization-erc721", spec: newCollection });
    expect((await json(w.app, "POST", "/run1/checkout", { method: "credits" })).status).toBe(200);
    return w;
  }

  test("the collection comes after the uploads, then the id from the registry's event unlocks the batches", async () => {
    const w = await paidNewCollectionRun();
    const first = (await (await w.app.request("/run1")).json()) as { data: { next: { kind: string } } };
    expect(first.data.next.kind).toBe("upload");

    await upload(w, "r.pdf", 5);
    await upload(w, "c.png", 3);
    const afterUploads = (await (await w.app.request("/run1")).json()) as { data: { next: { kind: string } } };
    expect(afterUploads.data.next.kind).toBe("collection");
    await json(w.app, "POST", "/run1/items/0/metadata", { userAddress: OWNER });
    expect((await json(w.app, "POST", "/run1/batches/0/build", { userAddress: OWNER })).status).toBe(409);

    const built = await json(w.app, "POST", "/run1/collection/build", { userAddress: OWNER });
    expect(built.status).toBe(200);
    const { typedData } = (await built.json()) as { typedData: unknown };
    const executed = await json(w.app, "POST", "/run1/collection/execute", { userAddress: OWNER, typedData, signature: ["0x1", "0x2"] });
    expect(executed.status).toBe(200);

    w.setReceipt("SUCCEEDED", [
      { from_address: REGISTRY, keys: [COLLECTION_CREATED_SELECTOR, "0x2a", "0x0"], data: [OWNER, "0x0", "0x0", "0x0", "0x0", "0x0", "0x0", "0x0", "0x0", "0x0"] },
    ]);
    const confirmed = await json(w.app, "POST", "/run1/collection/confirm");
    expect(((await confirmed.json()) as { data: { collectionId: string } }).data.collectionId).toBe("42");

    w.setReceipt("PENDING");
    const batch = await submitBatch(w);
    expect(batch.status).toBe(200);
    const calls = (w.executed[1] as { invoke: { typedData: { message: { Calls: { Calldata: string[] }[] } } } }).invoke
      .typedData.message.Calls;
    expect(calls[0]!.Calldata[0]).toBe("42");
  });

  test("the collection metadata is pinned once, however many times it is built", async () => {
    const w = await paidNewCollectionRun();
    await json(w.app, "POST", "/run1/collection/build", { userAddress: OWNER });
    await json(w.app, "POST", "/run1/collection/build", { userAddress: OWNER });
    expect(w.pinned.filter((name) => name === "Archive")).toHaveLength(1);
  });

  test("a reverted collection hands back its credits and can be created again", async () => {
    const w = await paidNewCollectionRun();
    const built = await json(w.app, "POST", "/run1/collection/build", { userAddress: OWNER });
    const { typedData } = (await built.json()) as { typedData: unknown };
    await json(w.app, "POST", "/run1/collection/execute", { userAddress: OWNER, typedData, signature: ["0x1"] });
    const spent = w.runs[0]!.creditsSpent;

    w.setReceipt("REVERTED");
    await json(w.app, "POST", "/run1/collection/confirm");
    expect(w.runs[0]!.creditsSpent).toBe(spent - 6);
    expect((await json(w.app, "POST", "/run1/collection/execute", { userAddress: OWNER, typedData, signature: ["0x1"] })).status).toBe(200);
  });
});

describe("a sponsored step only carries its own calls", () => {
  test("a signature over other calls is refused and nothing is reserved or sent", async () => {
    const w = await readyBatch();
    const spent = w.runs[0]!.creditsSpent;
    const other = {
      message: { Calls: [{ To: "0xdead", Selector: "0x1", Calldata: ["0x1"] }] },
    };
    const res = await json(w.app, "POST", "/run1/batches/0/execute", { userAddress: OWNER, typedData: other, signature: ["0x1"] });
    expect(res.status).toBe(400);
    expect(w.executed).toHaveLength(0);
    expect(w.runs[0]!.creditsSpent).toBe(spent);
  });

  test("a signature with the step's calls but altered calldata is refused", async () => {
    const w = await readyBatch();
    const built = await json(w.app, "POST", "/run1/batches/0/build", { userAddress: OWNER });
    const { typedData } = (await built.json()) as { typedData: { message: { Calls: { Calldata: string[] }[] } } };
    typedData.message.Calls[0]!.Calldata[0] = "0x999";
    const res = await json(w.app, "POST", "/run1/batches/0/execute", { userAddress: OWNER, typedData, signature: ["0x1"] });
    expect(res.status).toBe(400);
    expect(w.executed).toHaveLength(0);
  });

  test("a step that may have been broadcast keeps its credits and cannot be sent again", async () => {
    const w = await readyBatch();
    const built = await json(w.app, "POST", "/run1/batches/0/build", { userAddress: OWNER });
    const { typedData } = (await built.json()) as { typedData: unknown };
    w.failExecute(new Error("socket hang up"));
    const first = await json(w.app, "POST", "/run1/batches/0/execute", { userAddress: OWNER, typedData, signature: ["0x1"] });
    expect(first.status).toBe(502);
    expect(((await first.json()) as { code: string }).code).toBe("may_have_broadcast");
    const spent = w.runs[0]!.creditsSpent;
    expect(spent).toBeGreaterThan(0);

    w.failExecute(null);
    const retry = await json(w.app, "POST", "/run1/batches/0/execute", { userAddress: OWNER, typedData, signature: ["0x1"] });
    expect(retry.status).toBe(409);
    expect(w.executed).toHaveLength(0);
    expect(w.runs[0]!.creditsSpent).toBe(spent);
  });
});

const guestSpec = {
  collection: spec.collection,
  terms: spec.terms,
  items: [{ name: "Pilot", ipType: "Art", placement: "image", file: { name: "a.png", size: 3, type: "image/png" } }],
  guests: ["Ana@X.com", "bruno@x.com"],
};

const nextOf = async (w: World) =>
  ((await (await w.app.request("/run1")).json()) as { data: { next: { kind: string } } }).data.next;

const mintedTo = (w: World) =>
  (w.executed.at(-1) as { invoke: { typedData: { message: { Calls: { To: string; Calldata: string[] }[] } } } }).invoke.typedData.message.Calls;

async function guestRun(options: Parameters<typeof world>[0] = {}) {
  const w = world(options);
  await json(w.app, "POST", "/", { service: "data-tokenization-erc721", spec: guestSpec });
  expect((await json(w.app, "POST", "/run1/checkout", { method: "credits" })).status).toBe(200);
  expect((await upload(w, "a.png", 3)).status).toBe(201);
  expect((await json(w.app, "POST", "/run1/items/0/metadata", { userAddress: OWNER })).status).toBe(201);
  return w;
}

const spent = (w: World) => w.runs[0]!.creditsSpent;
const walletsOf = (w: World) => (w.runs[0]!.progress as { wallets: Record<string, unknown> }).wallets;

describe("minting to guests", () => {
  test("after metadata, a run with guests prepares their wallets before any batch", async () => {
    const w = await guestRun();
    expect((await nextOf(w)).kind).toBe("wallets");
    expect((await json(w.app, "POST", "/run1/batches/0/build", { userAddress: OWNER, calls: [] })).status).toBe(409);
  });

  test("a guest who already has a wallet is recorded without spending credits", async () => {
    const w = await guestRun({ known: { "ana@x.com": "0xana" } });
    const before = spent(w);
    const res = await json(w.app, "POST", "/run1/guests/resolve");
    expect(((await res.json()) as { data: { pending: string[] } }).data.pending).toEqual(["bruno@x.com"]);
    expect(walletsOf(w)["ana@x.com"]).toBe("0xana");
    expect(spent(w)).toBe(before);
  });

  test("preparing a guest's wallet spends its credits once, in any case of the email", async () => {
    const w = await guestRun();
    const before = spent(w);
    const res = await json(w.app, "POST", "/run1/guests", { recipient: "ANA@x.com" });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ data: { recipient: "ana@x.com", ready: true } });
    expect(spent(w)).toBe(before + 2 * 3);
    expect(walletsOf(w)["ana@x.com"]).toBe("0xa1");
    expect((await json(w.app, "POST", "/run1/guests", { recipient: "ana@x.com" })).status).toBe(409);
    expect(spent(w)).toBe(before + 2 * 3);
  });

  test("only someone on the guest list gets a wallet", async () => {
    const w = await guestRun();
    expect((await json(w.app, "POST", "/run1/guests", { recipient: "eve@x.com" })).status).toBe(400);
    expect(w.registered).toEqual([]);
  });

  test("a failed wallet returns its credits and can be tried again", async () => {
    const w = await guestRun({ deploy: "fail" });
    const before = spent(w);
    expect((await json(w.app, "POST", "/run1/guests", { recipient: "ana@x.com" })).status).toBe(502);
    expect(spent(w)).toBe(before);
    expect(walletsOf(w)["ana@x.com"]).toBeUndefined();
  });

  test("a batch mints the item to every guest's wallet on the registry", async () => {
    const w = await guestRun();
    for (const recipient of ["ana@x.com", "bruno@x.com"]) {
      expect((await json(w.app, "POST", "/run1/guests", { recipient })).status).toBe(201);
    }
    expect((await nextOf(w)).kind).toBe("batch");
    expect((await submitBatch(w)).status).toBe(200);
    const mints = mintedTo(w);
    expect(mints).toHaveLength(2);
    expect(mints.map((m) => BigInt(m.To))).toEqual([BigInt(REGISTRY), BigInt(REGISTRY)]);
    expect(mints.map((m) => BigInt(m.Calldata[2]!))).toEqual([BigInt("0xa1"), BigInt("0xa2")]);
  });

  test("a run without guests still mints to the owner", async () => {
    const w = await readyBatch();
    expect((await submitBatch(w)).status).toBe(200);
    expect(mintedTo(w).map((m) => BigInt(m.Calldata[2]!))).toEqual([BigInt(OWNER)]);
  });
});

describe("a new collection's metadata", () => {
  const collectionSpec = {
    ...spec,
    collection: {
      kind: "new", name: "Archive", symbol: "ARC", description: "All my work",
      image: { name: "cover.png", size: 4, type: "image/png" }, externalLink: "https://me.example",
    },
  };

  async function run(body: unknown) {
    const w = world();
    await json(w.app, "POST", "/", { service: "data-tokenization-erc721", spec: body });
    expect((await json(w.app, "POST", "/run1/checkout", { method: "credits" })).status).toBe(200);
    return w;
  }

  test("is the app's standard JSON with the uploaded image, pinned once as the collection URI", async () => {
    const w = await run(collectionSpec);
    expect((await json(w.app, "POST", "/run1/collection/build", { userAddress: OWNER })).status).toBe(409);
    await upload(w, "r.pdf", 5);
    await upload(w, "c.png", 3);
    await upload(w, "cover.png", 4);
    const pinsBefore = w.pinnedData.length;
    expect((await json(w.app, "POST", "/run1/collection/build", { userAddress: OWNER })).status).toBe(200);
    expect((await json(w.app, "POST", "/run1/collection/build", { userAddress: OWNER })).status).toBe(200);
    expect(w.pinnedData.length).toBe(pinsBefore + 1);
    expect(w.pinnedData.at(-1)).toEqual({
      name: "Archive",
      description: "All my work",
      image: (w.runs[0]!.progress as { files: Record<string, string> }).files["cover.png"],
      external_link: "https://me.example",
    });
  });

  test("without the new fields links the collection to the owner's account", async () => {
    const w = await run({ ...spec, collection: { kind: "new", name: "Archive", symbol: "ARC" } });
    await upload(w, "r.pdf", 5);
    await upload(w, "c.png", 3);
    expect((await json(w.app, "POST", "/run1/collection/build", { userAddress: OWNER })).status).toBe(200);
    expect(w.pinnedData.at(-1)).toEqual({ name: "Archive", external_link: `https://www.medialane.io/account/${normalizeAddress("STARKNET", OWNER)}` });
  });

  test("the collection image is charged like any file", async () => {
    const w = await run(collectionSpec);
    const before = w.runs[0]!.creditsSpent;
    expect((await upload(w, "cover.png", 4)).status).toBe(201);
    expect(w.runs[0]!.creditsSpent).toBe(before + 2);
  });
});
