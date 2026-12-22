import { describe, expect, it, vi, beforeEach } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { AwsKmsSigner } from "../signers/AwsKmsSigner.js";
import { AzureKeyVaultSigner } from "../signers/AzureKeyVaultSigner.js";
import { Pkcs11Signer } from "../signers/Pkcs11Signer.js";

const awsMock = vi.hoisted(() => ({
  getPublicKeyResult: undefined as undefined | Uint8Array,
  signResult: undefined as undefined | Uint8Array,
  calls: [] as unknown[],
  error: undefined as unknown,
}));

vi.mock("@aws-sdk/client-kms", () => {
  class KMSClient {
    send = vi.fn(async (command: { input: unknown }) => {
      awsMock.calls.push(command.input);
      if (awsMock.error) throw awsMock.error;
      if (command.constructor.name === "GetPublicKeyCommand") {
        return { PublicKey: awsMock.getPublicKeyResult };
      }
      return { Signature: awsMock.signResult };
    });
  }
  class GetPublicKeyCommand {
    input: unknown;
    constructor(input: unknown) { this.input = input; }
  }
  class SignCommand {
    input: unknown;
    constructor(input: unknown) { this.input = input; }
  }
  return { KMSClient, GetPublicKeyCommand, SignCommand };
});

const azureMock = vi.hoisted(() => ({
  unwrapResult: undefined as undefined | Uint8Array,
  wrapResult: undefined as undefined | Uint8Array,
  unwrapError: undefined as unknown,
  wrapError: undefined as unknown,
  unwrapCalls: [] as unknown[],
  wrapCalls: [] as unknown[],
}));

vi.mock("@azure/keyvault-keys", () => ({
  KeyClient: class {},
  CryptographyClient: class {
    unwrapKey = vi.fn(async (...args: unknown[]) => {
      azureMock.unwrapCalls.push(args);
      if (azureMock.unwrapError) throw azureMock.unwrapError;
      return { result: azureMock.unwrapResult };
    });
    wrapKey = vi.fn(async (...args: unknown[]) => {
      azureMock.wrapCalls.push(args);
      if (azureMock.wrapError) throw azureMock.wrapError;
      return { result: azureMock.wrapResult };
    });
  },
}));

vi.mock("@azure/identity", () => ({
  DefaultAzureCredential: class {},
}));

describe("AwsKmsSigner", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    awsMock.calls.length = 0;
    awsMock.error = undefined;
    awsMock.signResult = undefined;
    awsMock.getPublicKeyResult = undefined;
  });

  it("requires key ID and region environment values", async () => {
    delete process.env.TEST_KMS_KEY;
    await expect(AwsKmsSigner.fromEnv("TEST_KMS_KEY")).rejects
      .toThrow("TEST_KMS_KEY");

    process.env.TEST_KMS_KEY = "alias/test";
    delete process.env.KMS_REGION;
    delete process.env.AWS_REGION;
    await expect(AwsKmsSigner.fromEnv("TEST_KMS_KEY")).rejects
      .toThrow("KMS_REGION");
  });

  it("fetches and caches the Stellar public key from AWS KMS", async () => {
    const keypair = Keypair.random();
    awsMock.getPublicKeyResult = keypair.rawPublicKey();
    const signer = new AwsKmsSigner("alias/test", "us-east-1");

    await signer.init();
    expect(signer.publicKey()).toBe(keypair.publicKey());
    expect(awsMock.calls[0]).toEqual({ KeyId: "alias/test" });
  });

  it("passes the raw payload and signing algorithm to AWS KMS", async () => {
    awsMock.signResult = Buffer.alloc(64, 7);
    const signer = new AwsKmsSigner("alias/test", "us-east-1");
    const payload = new Uint8Array([1, 2, 3]);

    const result = await signer.sign(payload);
    expect(result).toEqual(Buffer.alloc(64, 7));
    expect(awsMock.calls[0]).toEqual({
      KeyId: "alias/test",
      Message: payload,
      MessageType: "RAW",
      SigningAlgorithm: "ECDSA_SHA_256",
    });
  });

  it("maps AWS SDK failures", async () => {
    awsMock.error = new Error("AccessDenied");
    const signer = new AwsKmsSigner("alias/test", "us-east-1");
    await expect(signer.init()).rejects.toThrow("AccessDenied");
  });

  it("rejects AWS KMS responses missing public key or signature", async () => {
    awsMock.getPublicKeyResult = undefined;
    const signer = new AwsKmsSigner("alias/test", "us-east-1");
    await expect(signer.init()).rejects.toThrow("no public key");

    awsMock.signResult = undefined;
    await expect(signer.sign(new Uint8Array([1]))).rejects
      .toThrow("no signature");
  });
});

describe("AzureKeyVaultSigner", () => {
  beforeEach(() => {
    azureMock.unwrapResult = undefined;
    azureMock.unwrapError = undefined;
    azureMock.unwrapCalls.length = 0;
    azureMock.wrapCalls.length = 0;
    delete process.env.AZURE_KEY_VAULT_URL;
    delete process.env.AZURE_KEY_NAME;
    delete process.env.AZURE_WRAPPED_KEY;
  });

  it("validates required environment variables", async () => {
    await expect(AzureKeyVaultSigner.fromEnv()).rejects
      .toThrow("AZURE_KEY_VAULT_URL");

    process.env.AZURE_KEY_VAULT_URL = "https://vault.example";
    await expect(AzureKeyVaultSigner.fromEnv()).rejects
      .toThrow("AZURE_KEY_NAME");

    process.env.AZURE_KEY_NAME = "signing-key";
    await expect(AzureKeyVaultSigner.fromEnv()).rejects
      .toThrow("AZURE_WRAPPED_KEY");
  });

  it("initialization rejects undersized wrapped key material", async () => {
    azureMock.unwrapResult = Buffer.alloc(16);

    const signer = new AzureKeyVaultSigner({
      vaultUrl: "https://vault.example",
      keyName: "signing-key",
      wrappedKey: Buffer.alloc(64).toString("base64"),
    });
    await expect(signer.init()).rejects.toThrow("shorter than 32 bytes");
  });

  it("signs after lazy initialization with a valid Stellar seed", async () => {
    const keypair = Keypair.random();
    azureMock.unwrapResult = keypair.rawSecretKey();

    const signer = new AzureKeyVaultSigner({
      vaultUrl: "https://vault.example",
      keyName: "signing-key",
      wrappedKey: Buffer.alloc(64).toString("base64"),
    });
    const signature = await signer.sign(new Uint8Array([1, 2, 3]));
    expect(signature).toHaveLength(64);
  });
});

describe("Pkcs11Signer", () => {
  function createPkcs11(overrides: Record<string, unknown> = {}) {
    const state = {
      session: Buffer.from("session"),
      privateKey: Buffer.from("private"),
      publicKey: Buffer.alloc(65, 4),
      publicKeyCalls: [] as unknown[],
      signCalls: [] as unknown[],
    };
    const module = {
      C_Initialize: vi.fn(),
      C_Finalize: vi.fn(),
      C_GetSlotList: vi.fn(() => [Buffer.alloc(8)]),
      C_OpenSession: vi.fn(() => state.session),
      C_CloseSession: vi.fn(),
      C_Login: vi.fn(),
      C_Logout: vi.fn(),
      C_FindObjectsInit: vi.fn(),
      C_FindObjects: vi.fn(() => [state.privateKey]),
      C_FindObjectsFinal: vi.fn(),
      C_GetAttributeValue: vi.fn((_session, _handle, template) => {
        template[0].value = state.publicKey;
      }),
      C_SignInit: vi.fn(),
      C_Sign: vi.fn((_session, data) => {
        state.signCalls.push(data);
        return Buffer.alloc(64, 7);
      }),
      CKF_SERIAL_SESSION: 4,
      CKF_RW_SESSION: 2,
      CKU_USER: 1,
      CKA_CLASS: 0,
      CKA_KEY_TYPE: 1,
      CKA_LABEL: 2,
      CKA_SIGN: 3,
      CKA_EC_POINT: 4,
      CKO_PRIVATE_KEY: 5,
      CKK_EC: 6,
      CKM_ECDSA: 7,
    };
    const signer = new Pkcs11Signer({
      modulePath: "/soft/hsm.so",
      slotId: 3,
      pin: "1234",
      keyLabel: "cosigner",
      pkcs11: { ...module, ...overrides } as never,
    });
    return { signer, module, state };
  }

  it("validates options and initializes the key", async () => {
    expect(() => new Pkcs11Signer({
      modulePath: "",
      slotId: 0,
      pin: "1234",
      keyLabel: "cosigner",
      pkcs11: {} as never,
    })).toThrow("modulePath");

    const { signer, module } = createPkcs11();
    expect(module.C_Initialize).toHaveBeenCalled();
    expect(module.C_Login).toHaveBeenCalledWith(
      Buffer.from("session"),
      1,
      "1234",
    );
    expect((await signer.publicKey()).length).toBe(65);
  });

  it("hashes payload and returns the PKCS#11 signature", async () => {
    const { signer, module, state } = createPkcs11();
    const signature = await signer.sign(Buffer.from("transaction"));
    expect(signature).toEqual(Buffer.alloc(64, 7));
    expect(module.C_SignInit).toHaveBeenCalled();
    expect(state.signCalls).toHaveLength(1);
  });

  it("maps signing failures to SignerError", async () => {
    const { signer } = createPkcs11({
      C_Sign: vi.fn(() => { throw new Error("HSM unavailable"); }),
    });
    await expect(signer.sign("payload")).rejects.toThrow("PKCS#11 C_Sign failed");
  });
});
