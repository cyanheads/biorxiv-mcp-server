/**
 * @fileoverview Tests for the count-input clamp at its own seam — `limitSchema`
 * in both `BIORXIV_CLAMP_LIMITS` modes (what a value parses to, the JSON Schema
 * `tools/list` advertises, the mode-dependent description, the mode read on
 * every emission rather than at definition) and `clampLimit` (the served value,
 * one log line, and one counter increment attributed to the tool, on a clamp
 * only). The tools' own suites prove only their wiring.
 * @module tests/tools/utils/limit-clamp
 */

import { z } from '@cyanheads/mcp-ts-core';
import { createMockContext, type MockContextLogger } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetServerConfig } from '@/config/server-config.js';
import { clampLimit, limitSchema } from '@/mcp-server/tools/utils/limit-clamp.js';

/**
 * The counter is created when `limit-clamp.ts` loads, so its creation and every
 * increment are recorded here, in the hoisted factory, rather than on a mock's
 * `calls`.
 */
const telemetry = vi.hoisted(() => ({
  created: [] as Array<{ name: string; description: string; unit: string | undefined }>,
  adds: [] as Array<{ value: number; attributes: unknown }>,
}));

vi.mock('@cyanheads/mcp-ts-core/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cyanheads/mcp-ts-core/utils')>()),
  createCounter: (name: string, description: string, unit?: string) => {
    telemetry.created.push({ name, description, unit });
    return {
      add: (value: number, attributes?: unknown) => {
        telemetry.adds.push({ value, attributes });
      },
    };
  },
}));

const FLAG = 'BIORXIV_CLAMP_LIMITS';

const field = limitSchema({
  cap: 400,
  defaultLimit: 10,
  describe: (capRule) => `Results to return. Default 10. ${capRule}`,
});

/** A count with cap sentences of its own and a minimum of 0. */
const custom = limitSchema({
  cap: 30,
  defaultLimit: 0,
  min: 0,
  capRules: {
    clamping:
      'One call returns at most 30 per server; a larger value is served as 30, with a notice.',
    strict: 'At most 30 per server.',
  },
  describe: (capRule) => `Rows per server. Default 0. ${capRule}`,
});

/** The property `of` (by default the 400-cap field) as `tools/list` advertises it. */
function advertised(of: typeof field = field): Record<string, unknown> {
  const schema = z.toJSONSchema(z.object({ limit: of }).strict(), {
    io: 'input',
    target: 'draft-2020-12',
  }) as unknown as { properties: { limit: Record<string, unknown> } };
  return schema.properties.limit;
}

beforeEach(() => {
  delete process.env[FLAG];
  resetServerConfig();
  telemetry.adds.length = 0;
});
afterEach(() => {
  delete process.env[FLAG];
  resetServerConfig();
});

describe('limitSchema with clamping on (the default)', () => {
  it('parses a value above the cap as sent, and applies the default when omitted', () => {
    expect(field.parse(5000)).toBe(5000);
    expect(field.parse(Number.MAX_SAFE_INTEGER)).toBe(Number.MAX_SAFE_INTEGER);
    expect(field.parse(undefined)).toBe(10);
  });

  it.each([0, -1, 1.5])('rejects %j', (value) => {
    expect(field.safeParse(value).success).toBe(false);
  });

  it('advertises an integer of at least 1 with its default, no maximum, and the clamping rule', () => {
    const limit = advertised();
    expect(limit).toMatchObject({ type: 'integer', minimum: 1, default: 10 });
    expect(limit).not.toHaveProperty('maximum');
    expect(limit).not.toHaveProperty('exclusiveMinimum');
    expect(limit.description).toBe(
      'Results to return. Default 10. One call returns at most 400; a larger value is served as 400, and the notice says so.',
    );
    expect(field.description).toBe(limit.description);
  });

  it.each(['', '   ', `\${${FLAG}}`, `\${user_config.clamp_limits}`])(
    'reads the blank or placeholder value %j as unset, so clamping',
    (value) => {
      process.env[FLAG] = value;
      expect(advertised()).not.toHaveProperty('maximum');
      expect(field.parse(401)).toBe(401);
    },
  );
});

describe('limitSchema with BIORXIV_CLAMP_LIMITS=false', () => {
  beforeEach(() => {
    process.env[FLAG] = 'false';
  });

  it('advertises the cap as its maximum and the strict rule', () => {
    const limit = advertised();
    expect(limit).toMatchObject({ type: 'integer', minimum: 1, maximum: 400, default: 10 });
    expect(limit.description).toBe('Results to return. Default 10. At most 400 per call.');
  });

  it('rejects a value above the cap at parse, naming the bound, and accepts the cap', () => {
    const rejected = field.safeParse(401);
    expect(rejected.success).toBe(false);
    expect(rejected.error?.issues).toEqual([
      expect.objectContaining({ code: 'too_big', maximum: 400, inclusive: true }),
    ]);
    expect(rejected.error?.issues[0]?.message).toContain('400');
    expect(field.parse(400)).toBe(400);
    expect(field.parse(undefined)).toBe(10);
  });
});

describe('limitSchema with a minimum of 0 and cap sentences of its own', () => {
  it('parses 0 and applies the default 0, and rejects a negative or fractional value', () => {
    expect(custom.parse(0)).toBe(0);
    expect(custom.parse(undefined)).toBe(0);
    expect(custom.parse(90)).toBe(90);
    expect(custom.safeParse(-1).success).toBe(false);
    expect(custom.safeParse(0.5).success).toBe(false);
  });

  it('advertises minimum 0, default 0, no maximum, and its own clamping sentence', () => {
    const rows = advertised(custom);
    expect(rows).toMatchObject({ type: 'integer', minimum: 0, default: 0 });
    expect(rows).not.toHaveProperty('maximum');
    expect(rows.description).toBe(
      'Rows per server. Default 0. One call returns at most 30 per server; a larger value is served as 30, with a notice.',
    );
  });

  it('advertises and enforces its cap with its own strict sentence when BIORXIV_CLAMP_LIMITS=false', () => {
    process.env[FLAG] = 'false';
    expect(advertised(custom)).toMatchObject({ minimum: 0, maximum: 30, default: 0 });
    expect(advertised(custom).description).toBe(
      'Rows per server. Default 0. At most 30 per server.',
    );
    expect(custom.safeParse(31).error?.issues).toEqual([
      expect.objectContaining({ code: 'too_big', maximum: 30, inclusive: true }),
    ]);
    expect(custom.parse(30)).toBe(30);
    expect(custom.parse(0)).toBe(0);
  });
});

describe('limitSchema reads the mode on every use', () => {
  it('changes what it advertises and enforces when the setting changes after definition', () => {
    expect(advertised()).not.toHaveProperty('maximum');
    expect(field.safeParse(500).success).toBe(true);

    process.env[FLAG] = 'false';
    resetServerConfig();
    expect(advertised()).toMatchObject({ maximum: 400 });
    expect(field.safeParse(500).success).toBe(false);

    process.env[FLAG] = 'true';
    resetServerConfig();
    expect(advertised()).not.toHaveProperty('maximum');
    expect(field.safeParse(500).success).toBe(true);
  });
});

describe('clampLimit', () => {
  it('creates one `biorxiv.limit.clamps` counter in `{clamp}` units when the module loads', () => {
    expect(telemetry.created).toEqual([
      { name: 'biorxiv.limit.clamps', description: expect.any(String), unit: '{clamp}' },
    ]);
  });

  it('serves a value above the cap as the cap, with one log line naming `limit` and one count for the tool', () => {
    const ctx = createMockContext();
    expect(clampLimit(500, { cap: 400, tool: 'some_tool' }, ctx)).toEqual({
      applied: 400,
      clamped: true,
    });
    expect((ctx.log as MockContextLogger).calls).toEqual([
      {
        level: 'info',
        msg: 'Clamped limit',
        data: { tool: 'some_tool', input: 'limit', requested: 500, applied: 400 },
      },
    ]);
    expect(telemetry.adds).toEqual([{ value: 1, attributes: { 'mcp.tool.name': 'some_tool' } }]);
  });

  it('names the input it clamped when that is not `limit`', () => {
    const ctx = createMockContext();
    expect(clampLimit(90, { cap: 30, tool: 'some_tool', input: 'rows' }, ctx)).toEqual({
      applied: 30,
      clamped: true,
    });
    expect((ctx.log as MockContextLogger).calls).toEqual([
      {
        level: 'info',
        msg: 'Clamped limit',
        data: { tool: 'some_tool', input: 'rows', requested: 90, applied: 30 },
      },
    ]);
  });

  it.each([1, 10, 400])('passes %d through with no log line and no count', (requested) => {
    const ctx = createMockContext();
    expect(clampLimit(requested, { cap: 400, tool: 'some_tool' }, ctx)).toEqual({
      applied: requested,
      clamped: false,
    });
    expect((ctx.log as MockContextLogger).calls).toEqual([]);
    expect(telemetry.adds).toEqual([]);
  });
});
