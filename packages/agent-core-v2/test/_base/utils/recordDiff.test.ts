import { parse as parseToml } from 'smol-toml';
import { describe, expect, it } from 'vitest';

import { deepEqual, diffRecords, isEmptyDiff } from '#/_base/utils/recordDiff';

describe('recordDiff.deepEqual', () => {
  it('handles NaN, signed zero, and primitive equality consistently via Node util.isDeepStrictEqual semantics', () => {
    expect(deepEqual(Number.NaN, Number.NaN)).toBe(true);
    expect(deepEqual({ score: Number.NaN }, { score: Number.NaN })).toBe(true);
    expect(deepEqual(0, -0)).toBe(false);
    expect(deepEqual(1, '1')).toBe(false);
    expect(deepEqual(null, undefined)).toBe(false);
  });

  it('treats null-prototype objects (such as smol-toml tables) as equal to matching plain objects', () => {
    const parsed = parseToml('name = "kiki"\n[nested]\ncount = 2\n[[items]]\nid = "a"\n');
    expect(Object.getPrototypeOf(parsed)).toBeNull();
    expect(deepEqual(parsed, { name: 'kiki', nested: { count: 2 }, items: [{ id: 'a' }] })).toBe(true);
    expect(deepEqual(parsed, { name: 'kiki', nested: { count: 3 }, items: [{ id: 'a' }] })).toBe(false);
  });

  it('preserves strict array holes, extra array properties, and enumerable symbol properties even alongside null-prototype objects', () => {
    expect(deepEqual(new Array(1), [undefined])).toBe(false);
    const sparseWithNullProto = new Array<unknown>(2);
    sparseWithNullProto[1] = Object.assign(Object.create(null) as Record<string, unknown>, { a: 1 });
    expect(deepEqual(sparseWithNullProto, [undefined, { a: 1 }])).toBe(false);

    const arrA = Object.assign([Object.assign(Object.create(null) as Record<string, unknown>, { a: 1 })], { meta: 'x' });
    const arrB = Object.assign([{ a: 1 }], { meta: 'y' });
    const arrC = Object.assign([{ a: 1 }], { meta: 'x' });
    expect(deepEqual(arrA, arrB)).toBe(false);
    expect(deepEqual(arrA, arrC)).toBe(true);

    const sym = Symbol('tag');
    const plainA = { a: 1, [sym]: 'x' };
    const plainB = { a: 1, [sym]: 'y' };
    expect(deepEqual(plainA, plainB)).toBe(false);
    const nullProtoSymA = Object.assign(Object.create(null) as Record<PropertyKey, unknown>, { a: 1, [sym]: 'x' });
    const nullProtoSymB = Object.assign(Object.create(null) as Record<PropertyKey, unknown>, { a: 1, [sym]: 'y' });
    expect(deepEqual(nullProtoSymA, plainA)).toBe(true);
    expect(deepEqual(nullProtoSymA, plainB)).toBe(false);
    expect(deepEqual(nullProtoSymA, nullProtoSymB)).toBe(false);
  });

  it('handles equal and unequal cyclic structures without stack overflow across plain and null-prototype objects', () => {
    const a: Record<string, unknown> = { value: 1 };
    a['self'] = a;
    const b: Record<string, unknown> = { value: 1 };
    b['self'] = b;
    const c: Record<string, unknown> = { value: 2 };
    c['self'] = c;
    expect(deepEqual(a, b)).toBe(true);
    expect(deepEqual(a, c)).toBe(false);

    const nullCyclicSame = Object.create(null) as Record<string, unknown>;
    nullCyclicSame['value'] = 1;
    nullCyclicSame['self'] = nullCyclicSame;
    const nullCyclicDiff = Object.create(null) as Record<string, unknown>;
    nullCyclicDiff['value'] = 2;
    nullCyclicDiff['self'] = nullCyclicDiff;
    expect(deepEqual(nullCyclicSame, a)).toBe(true);
    expect(deepEqual(nullCyclicDiff, a)).toBe(false);
  });

  it('distinguishes undefined keys, arrays vs objects, and distinct built-in instances', () => {
    expect(deepEqual({ a: undefined }, {})).toBe(false);
    expect(deepEqual({ a: undefined }, { b: undefined })).toBe(false);
    expect(deepEqual([], {})).toBe(false);
    expect(deepEqual(new Date(1_000), new Date(1_000))).toBe(true);
    expect(deepEqual(new Date(1_000), new Date(2_000))).toBe(false);
  });

  it('computes diffRecords consistently across NaN and nested changes', () => {
    const unchanged = diffRecords({ a: { v: Number.NaN } }, { a: { v: Number.NaN } });
    expect(isEmptyDiff(unchanged)).toBe(true);

    const diff = diffRecords(
      { keep: new Date(1_000), change: new Date(1_000), drop: 1 },
      { keep: new Date(1_000), change: new Date(2_000), add: 2 },
    );
    expect(diff).toEqual({ added: ['add'], removed: ['drop'], changed: ['change'] });
  });
});
