import { expect, it } from './vitest-compat';
import { compactionPolicyTriggerTokens, requestOutputBudget } from '../src/context/settings';
import { requestAdmission } from '../src/context/admission-policy';

it('honors the configured output allowance and reserves it during admission', () => {
  expect(requestOutputBudget(1_000_000, 256_000)).toBe(256_000);
  expect(requestOutputBudget(10_000, 20_000)).toBe(9_999);
  expect(
    requestAdmission({
      contextWindow: 1_000_000,
      configuredOutput: 256_000,
      modelMaxOutput: 256_000,
      estimatedTokens: 744_001,
    }).admitted,
  ).toBe(false);
  expect(
    requestAdmission({
      contextWindow: 1_000_000,
      configuredOutput: 256_000,
      modelMaxOutput: 128_000,
      estimatedTokens: 1,
    }).outputTokens,
  ).toBe(128_000);
});

it('uses the 85% threshold and honors output and route overrides', () => {
  const route = { providerId: 'provider', modelId: 'model' };
  expect(compactionPolicyTriggerTokens(10000, 1000, 100, route)).toBe(8500);
  expect(
    compactionPolicyTriggerTokens(10000, 1000, 100, route, {
      triggerFraction: 0.85,
      reserveOutputTokens: true,
    }),
  ).toBe(8500);
  expect(
    compactionPolicyTriggerTokens(10000, 1000, 3000, route, {
      triggerFraction: 0.85,
      reserveOutputTokens: true,
    }),
  ).toBe(7000);
  expect(
    compactionPolicyTriggerTokens(10000, 1000, 100, route, {
      triggerFraction: 0.85,
      modelOverrides: { 'provider/model': { triggerFraction: 0.5 } },
    }),
  ).toBe(5000);
  expect(compactionPolicyTriggerTokens(0, 1000, 100, route, { triggerFraction: 0.85 })).toBe(
    Infinity,
  );
  expect(compactionPolicyTriggerTokens(65_536, 65_536, 0, route)).toBe(55_705);
  expect(compactionPolicyTriggerTokens(131_072, 65_536, 32_768, route)).toBe(111_411);
  expect(() =>
    compactionPolicyTriggerTokens(10000, 1000, 100, route, { triggerFraction: 1.1 }),
  ).toThrow('COMPACTION_TRIGGER_FRACTION_INVALID');
});
