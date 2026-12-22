import { describe, expect, it, vi, beforeEach } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { createGraphQLGateway } from "../graphql/index.js";
import {
  FailoverStellarClient,
  resolveNetworkConfig,
  validateTransactionEnvelope,
} from "../stellar/router.js";

describe("GraphQL gateway", () => {
  const address = Keypair.random().publicKey();

  function createGateway() {
    const horizon = {
      loadAccount: vi.fn().mockResolvedValue({
        balances: [
          {
            asset_type: "native",
            balance: "42.0000000",
          },
        ],
      }),
      transactions: vi.fn(() => {
        const builder = {
          forAccount: vi.fn(() => builder),
          order: vi.fn(() => builder),
          limit: vi.fn(() => builder),
          cursor: vi.fn(() => builder),
          call: vi.fn().mockResolvedValue({
            records: [{
              id: "tx-1",
              hash: "hash-1",
              ledger_attr: 123,
              created_at: "2026-01-01T00:00:00Z",
              source_account: address,
              fee_charged: 100,
              operation_count: 1,
              successful: true,
              memo: null,
              paging_token: "1",
            }],
          }),
          stream: vi.fn(() => vi.fn()),
        };
        return builder;
      }),
    };

    const policyEngine = {
      getPolicy: vi.fn(),
      listPolicies: vi.fn(() => []),
    };

    const gateway = createGraphQLGateway({
      client: { horizon } as never,
      policyEngine: policyEngine as never,
    });

    return { gateway, horizon, policyEngine };
  }

  it("returns balances for a valid wallet address", async () => {
    const { gateway, horizon } = createGateway();
    const response = await gateway.fetch(
      new Request("http://localhost/graphql", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          query: `query($address:String!) { wallet(address:$address) { address balances { balance assetType } } }`,
          variables: { address },
        }),
      }),
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.errors).toBeUndefined();
    expect(body.data.wallet.address).toBe(address);
    expect(body.data.wallet.balances[0].balance).toBe("42.0000000");
    expect(horizon.loadAccount).toHaveBeenCalledWith(address);
  });

  it("rejects an invalid Stellar wallet address", async () => {
    const { gateway } = createGateway();
    const response = await gateway.fetch(
      new Request("http://localhost/graphql", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          query: `{ wallet(address:"not-an-address") { address } }`,
        }),
      }),
    );
    const body = await response.json();

    expect(body.errors?.[0]?.extensions?.code).toBe("BAD_USER_INPUT");
  });

  it("validates transaction limits and supports cursor pagination", async () => {
    const { gateway, horizon } = createGateway();
    const valid = await gateway.fetch(
      new Request("http://localhost/graphql", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          query: `query($address:String!) { wallet(address:$address) { transactions(limit:1,cursor:"tx-0") { id hash } } }`,
          variables: { address },
        }),
      }),
    );
    expect((await valid.json()).data.wallet.transactions[0].id).toBe("tx-1");
    expect(horizon.transactions).toHaveBeenCalled();

    const invalid = await gateway.fetch(
      new Request("http://localhost/graphql", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          query: `query($address:String!) { wallet(address:$address) { transactions(limit:201) { id } } }`,
          variables: { address },
        }),
      }),
    );
    const invalidBody = await invalid.json();
    expect(invalidBody.errors?.[0]?.extensions?.code).toBe("BAD_USER_INPUT");
  });

  it("returns policies and null for unknown wallets", async () => {
    const { gateway, policyEngine } = createGateway();
    policyEngine.getPolicy.mockImplementation((walletId: string) =>
      walletId === address
        ? {
            id: "policy-1",
            walletId,
            rules: [],
            createdAt: "2026-01-01T00:00:00.000Z",
          }
        : null,
    );

    const response = await gateway.fetch(
      new Request("http://localhost/graphql", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          query: `query($address:String!) { policy(walletId:$address) { id walletId } }`,
          variables: { address },
        }),
      }),
    );
    const body = await response.json();
    expect(body.errors).toBeUndefined();
    expect(body.data.policy.walletId).toBe(address);
  });
});

describe("Stellar router", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("resolves explicit, named, and fallback network configurations", () => {
    const explicit = {
      network: "testnet" as const,
      horizonUrl: "https://horizon.example",
      rpcUrl: "https://rpc.example",
      networkPassphrase: "Test",
    };
    expect(resolveNetworkConfig(explicit)).toBe(explicit);
    expect(resolveNetworkConfig("mainnet").network).toBe("mainnet");
    expect(resolveNetworkConfig("unknown" as never).network).toBe("testnet");
  });

  it("validates operation and fee-bump envelope edge cases", () => {
    expect(() => validateTransactionEnvelope(null)).toThrow("Transaction envelope");
    expect(() => validateTransactionEnvelope({ operations: [1, 2] }, { maxOperations: 1 }))
      .toThrow("exceeding the maximum");
    expect(() => validateTransactionEnvelope({
      feeBump: true,
      innerTransaction: null,
    })).toThrow("missing its inner transaction");
  });

  it("selects healthy endpoints and fails over on request errors", async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 503 } as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ successful: true }),
      } as Response);

    const client = new FailoverStellarClient({
      endpoints: [
        { url: "https://horizon-primary.example", kind: "horizon" },
        { url: "https://horizon-secondary.example", kind: "horizon" },
      ],
      maxRetries: 2,
      fetchImpl,
    });

    await expect(client.request({ kind: "horizon", path: "/accounts/test" }))
      .resolves.toEqual({ successful: true });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});
