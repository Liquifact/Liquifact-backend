'use strict';

const {
  parseDecimal,
  rescale,
  compareDecimals,
  decimalToString,
} = require('../src/utils/decimal');

describe('parseDecimal', () => {
  test('parses integer and decimal strings and numbers', () => {
    expect(parseDecimal('0')).toEqual({ units: 0n, scale: 0 });
    expect(parseDecimal('123.45')).toEqual({ units: 12345n, scale: 2 });
    expect(parseDecimal(42)).toEqual({ units: 42n, scale: 0 });
    expect(parseDecimal(0.25)).toEqual({ units: 25n, scale: 2 });
  });

  test('parses numbers with positive and negative exponents', () => {
    expect(parseDecimal(1e-7)).toEqual({ units: 1n, scale: 7 });
    expect(parseDecimal(2.5e-8)).toEqual({ units: 25n, scale: 9 });
    expect(parseDecimal(1e21)).toEqual({ units: 10n ** 21n, scale: 0 });
    expect(parseDecimal(1.5e2)).toEqual({ units: 150n, scale: 0 });
  });

  test('enforces the 128-character cap', () => {
    const exact128 = '1'.repeat(128);
    expect(parseDecimal(exact128)).toEqual({ units: BigInt(exact128), scale: 0 });

    const tooLong = '1'.repeat(129);
    expect(() => parseDecimal(tooLong)).toThrow(TypeError);
  });

  test('rejects negative values, non-finite numbers, and invalid inputs', () => {
    expect(() => parseDecimal(-1)).toThrow(TypeError);
    expect(() => parseDecimal(-0.01)).toThrow(TypeError);
    expect(() => parseDecimal('-1')).toThrow(TypeError);
    expect(() => parseDecimal('-0.5')).toThrow(TypeError);
    expect(() => parseDecimal(NaN)).toThrow(TypeError);
    expect(() => parseDecimal(Infinity)).toThrow(TypeError);
    expect(() => parseDecimal(-Infinity)).toThrow(TypeError);
    expect(() => parseDecimal(null)).toThrow(TypeError);
    expect(() => parseDecimal(undefined)).toThrow(TypeError);
    expect(() => parseDecimal({})).toThrow(TypeError);
    expect(() => parseDecimal(10n)).toThrow(TypeError);
    expect(() => parseDecimal('')).toThrow(TypeError);
    expect(() => parseDecimal('abc')).toThrow(TypeError);
    expect(() => parseDecimal('1e5')).toThrow(TypeError);
  });
});

describe('rescale', () => {
  test('scales up and preserves same scale', () => {
    expect(rescale({ units: 123n, scale: 2 }, 4)).toBe(12300n);
    expect(rescale({ units: 123n, scale: 2 }, 2)).toBe(123n);
  });

  test('downscales exactly when dropped digits are zero', () => {
    expect(rescale({ units: 1000n, scale: 3 }, 1)).toBe(10n);
    expect(rescale({ units: 5000n, scale: 3 }, 0)).toBe(5n);
    expect(rescale({ units: 0n, scale: 9 }, 7)).toBe(0n);
  });

  test('throws TypeError with clear message on lossy downscaling', () => {
    expect(() => rescale({ units: 1005n, scale: 3 }, 1)).toThrow(TypeError);
    expect(() => rescale({ units: 1005n, scale: 3 }, 1)).toThrow(/Cannot rescale from scale 3 to 1 without losing precision/);
    expect(() => rescale({ units: 1n, scale: 8 }, 7)).toThrow(TypeError);
  });
});

describe('compareDecimals', () => {
  test('compares equal, lesser, and greater decimals across scales', () => {
    expect(compareDecimals('1.0', '1.000')).toBe(0);
    expect(compareDecimals(1, '1.00')).toBe(0);
    expect(compareDecimals('1.23', '1.234')).toBe(-1);
    expect(compareDecimals('1.234', '1.23')).toBe(1);
    expect(compareDecimals('9007199254740993.1', '9007199254740993.2')).toBe(-1);
  });
});

describe('decimalToString', () => {
  test('formats integers and fractional decimals with trimmed trailing zeros', () => {
    expect(decimalToString(0n, 0)).toBe('0');
    expect(decimalToString(42n, 0)).toBe('42');
    expect(decimalToString(1500n, 3)).toBe('1.5');
    expect(decimalToString(1000n, 3)).toBe('1');
    expect(decimalToString(5n, 3)).toBe('0.005');
    expect(decimalToString(0n, 7)).toBe('0');
  });
});
