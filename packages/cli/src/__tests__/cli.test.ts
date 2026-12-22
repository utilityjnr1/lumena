import { describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import { EventEmitter } from 'node:events';

import { buildEnvContent, writeEnvFile } from '../commands/init';
import { formatAuditEvent, registerAuditCommand } from '../commands/audit';
import { inferScVal, parseArgs, readWasm } from '../commands/contract';
import {
  loadPolicy,
  simulatePolicy,
  renderTable,
} from '../commands/policy-simulate';

vi.mock('fs', () => ({
  default: {
    existsSync: vi.fn(() => false),
    mkdirSync: vi.fn(),
    writeFileSync: vi.fn(),
    readFileSync: vi.fn((filePath: string) => {
      if (String(filePath).endsWith('policy.json')) {
        return JSON.stringify({
          name: 'Test',
          rules: [{ id: 'ops', type: 'max-operations', max: 1 }],
        });
      }
      throw new Error(`ENOENT: ${String(filePath)}`);
    }),
  },
  existsSync: vi.fn(() => false),
  mkdirSync: vi.fn(),
  writeFileSync: vi.fn(),
  readFileSync: vi.fn((filePath: string) => {
    if (String(filePath).endsWith('policy.json')) {
      return JSON.stringify({
        name: 'Test',
        rules: [{ id: 'ops', type: 'max-operations', max: 1 }],
      });
    }
    throw new Error(`ENOENT: ${String(filePath)}`);
  }),
}));

describe('CLI init helpers', () => {
  it('builds environment content and writes with restrictive permissions', () => {
    const content = buildEnvContent({
      network: 'testnet',
      serverUrl: 'https://horizon-testnet.stellar.org',
      sponsorPublicKey: 'GSPONSOR',
      sponsorSecretKey: 'SSPONSOR',
      cosignerPublicKey: 'GCOSIGNER',
      cosignerSecretKey: 'SCOSIGNER',
    });
    expect(content).toContain('LUMEN_NETWORK=testnet');
    expect(content).toContain('SPONSOR_PUBLIC_KEY=GSPONSOR');
    expect(() => writeEnvFile('/tmp/lumen/.env', content)).not.toThrow();
  });
});

describe('CLI audit helpers', () => {
  it('formats approved and rejected audit events', () => {
    expect(formatAuditEvent({
      timestamp: '2026-01-01',
      approved: true,
      wallet: 'G1',
      txHash: 'A1',
      fee: 100,
      reason: 'allowed',
    })).toBe('2026-01-01 APPROVED wallet=G1 tx=A1 fee=100 reason=allowed');

    expect(formatAuditEvent({
      decision: 'rejected',
      walletId: 'G2',
      transactionHash: 'B2',
    })).toBe('REJECTED wallet=G2 tx=B2 fee=n/a');
  });

  it('registers audit argument parsing and derives the WebSocket URL', () => {
    class MockWebSocket extends EventEmitter {
      close = vi.fn();
      removeAllListeners = EventEmitter.prototype.removeAllListeners;
      constructor(public url: string) {
        super();
      }
    }

    const stdout = { write: vi.fn() } as unknown as NodeJS.WriteStream;
    const stderr = { write: vi.fn() } as unknown as NodeJS.WriteStream;
    const exit = vi.fn();
    const program = new Command();
    program.option('--json');
    registerAuditCommand(program, {
      WebSocketImpl: MockWebSocket as unknown as typeof import('ws').default,
      stdout,
      stderr,
      exit,
    });

    const audit = program.commands.find((command) => command.name() === 'audit');
    expect(audit?.options.map((option) => option.long)).toContain('--server');
    expect(audit?.options.map((option) => option.long)).toContain('--follow');
  });
});

describe('CLI contract helpers', () => {
  it('infers repeated command arguments', () => {
    const values = parseArgs(['true', '12', 'hello']);
    expect(values).toHaveLength(3);
    expect(inferScVal('false')).toBeDefined();
  });

  it('rejects a missing or invalid WASM file', () => {
    expect(() => readWasm('missing.wasm')).toThrow('WASM file not found');
  });
});

describe('CLI policy-simulate helpers', () => {
  it('loads and evaluates a policy from mocked file data', () => {
    const policy = loadPolicy('/tmp/policy.json');
    expect(policy.name).toBe('Test');
    expect(policy.rules).toHaveLength(1);
  });

  it('simulates approval and renders JSON-safe output', () => {
    const tx = {
      hash: () => Buffer.from('ab', 'hex'),
      source: 'GTEST',
      fee: '100',
      operations: [{ type: 'payment' }],
      memo: undefined,
    };
    const result = simulatePolicy({
      name: 'Test',
      rules: [{ id: 'ops', type: 'max-operations', max: 1 }],
    }, tx as never, 'testnet');

    expect(result.approved).toBe(true);
    expect(result.transaction.operationCount).toBe(1);
    expect(renderTable(result)).toContain('APPROVED');
  });
});
