import { describe, expect, it } from './vitest-compat';
import { inputTags, matchesPersistedInput } from '../src/sessions/input-tags';

describe('historical transcript input tags', () => {
  it('reads old tags without changing the stored message and prefers current tags', () => {
    const message = {
      vendlincInputId: 'old',
      vendlincInputSource: 'owner',
      vendlincInputDelivery: 'queue',
    };
    expect(inputTags(message)).toMatchObject({ id: 'old', source: 'owner', delivery: 'queue' });
    expect(message).toEqual({
      vendlincInputId: 'old',
      vendlincInputSource: 'owner',
      vendlincInputDelivery: 'queue',
    });
    const mixed = { ...message, miaoInputId: 'new', miaoInputSource: 'host' };
    expect(inputTags(mixed)).toMatchObject({ id: 'new', source: 'host' });
    expect(matchesPersistedInput(mixed, 'old')).toBe(true);
    expect(matchesPersistedInput(mixed, 'new')).toBe(true);
  });
});
