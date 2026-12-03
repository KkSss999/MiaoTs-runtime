import { describe, expect, it, vi } from './vitest-compat';
import { createTextAssistant, parseAssistantReply } from '../src/text/text-assistant';

it('does not reuse values across same-labelled fields, changed page inputs or model routes', async () => {
  let route = 'one';
  const generate = vi.fn(async () => '{"text":"value"}');
  const assistant = createTextAssistant({ generate, routeVersion: () => route });
  const input = {
    goal: 'fill distinct names',
    instruction: 'derive the name',
    field: { name: 'Name', identity: 'doc:one' },
    page: { text: 'form' },
  };
  await assistant.resolve(input);
  await assistant.resolve(input);
  expect(generate).toHaveBeenCalledTimes(1);
  await assistant.resolve({ ...input, field: { ...input.field, identity: 'doc:two' } });
  await assistant.resolve({ ...input, page: { text: 'changed form' } });
  route = 'two';
  await assistant.resolve(input);
  expect(generate).toHaveBeenCalledTimes(4);
});
it('propagates cancellation to a text request and never caches its late response', async () => {
  const controller = new AbortController();
  let resolve!: (value: string) => void;
  const generate = vi.fn(({ signal }) => {
    expect(signal).toBe(controller.signal);
    return new Promise<string>((done) => {
      resolve = done;
    });
  });
  const assistant = createTextAssistant({ generate });
  const pending = assistant.resolve({
    goal: 'derive value',
    instruction: 'derive',
    field: { name: 'name' },
    signal: controller.signal,
  });
  controller.abort();
  resolve('{"text":"late"}');
  await expect(pending).rejects.toThrow();
});

describe('parseAssistantReply', () => {
  it('accepts exactly one text key', () => {
    expect(parseAssistantReply('{"text": "Alan Turing"}')).toBe('Alan Turing');
    expect(parseAssistantReply('```json\n{"text":"  padded  "}\n```')).toBe('padded');
  });

  it('refuses anything that is not exactly one text key', () => {
    // Extra keys, wrong types, empties and chatty replies are all "no value":
    // the contract is the strictness, so a model cannot smuggle a value in.
    expect(parseAssistantReply('{"text": "a", "note": "hi"}')).toBeNull();
    expect(parseAssistantReply('{"value": "a"}')).toBeNull();
    expect(parseAssistantReply('{"text": 42}')).toBeNull();
    expect(parseAssistantReply('{"text": ""}')).toBeNull();
    expect(parseAssistantReply('{"text": "   "}')).toBeNull();
    expect(parseAssistantReply('{"text": null}')).toBeNull();
    expect(parseAssistantReply('I will type "hello" for you.')).toBeNull();
    expect(parseAssistantReply('["hello"]')).toBeNull();
  });

  it('refuses an over-long value', () => {
    expect(parseAssistantReply(JSON.stringify({ text: 'x'.repeat(2001) }))).toBeNull();
  });
});

describe('createTextAssistant', () => {
  it('uses a declared value without calling the model', async () => {
    const generate = vi.fn();
    const assistant = createTextAssistant({ generate });

    expect(await assistant.resolve({ goal: 'search', value: 'laptops', field: {} })).toBe(
      'laptops',
    );
    expect(generate).not.toHaveBeenCalled();
  });

  it('never treats a description as a value', async () => {
    // The failure this guards against: typing "user email" into a real field.
    const generate = vi.fn(async () => '{"text": "kery@example.com"}');
    const assistant = createTextAssistant({ generate });

    expect(
      await assistant.resolve({
        goal: 'fill',
        instruction: 'user email',
        field: { name: 'email' },
      }),
    ).toBe('kery@example.com');
    expect(generate).toHaveBeenCalledOnce();
  });

  it('prefers a matching variable over the model', async () => {
    const generate = vi.fn();
    const assistant = createTextAssistant({ generate });

    const value = await assistant.resolve({
      goal: 'fill the form',
      instruction: 'the user name from the goal',
      field: { name: 'username' },
      variables: { username: 'kery' },
    });

    expect(value).toBe('kery');
    expect(generate).not.toHaveBeenCalled();
  });

  it('asks the model when the value has to be derived', async () => {
    const generate = vi.fn(async () => '{"text": "Alan Turing"}');
    const assistant = createTextAssistant({ generate });

    const value = await assistant.resolve({
      goal: 'Search Wikipedia for the computing pioneer born in 1912',
      instruction: 'the search term',
      field: { role: 'searchbox', name: 'Search' },
      page: { title: 'Wikipedia', text: 'The free encyclopedia' },
    });

    expect(value).toBe('Alan Turing');
    expect(generate).toHaveBeenCalledOnce();
    // The prompt carries the field and the goal, so the model has what it needs.
    const prompt = generate.mock.calls[0]![0] as { system: string; user: string };
    expect(prompt.system).toContain('Never invent personal information');
    expect(prompt.user).toContain('Wikipedia');
  });

  it('returns null instead of a value when the model refuses', async () => {
    const assistant = createTextAssistant({ generate: async () => '{"text": null}' });
    expect(
      await assistant.resolve({ goal: 'fill', instruction: 'the user id', field: {} }),
    ).toBeNull();
  });

  it('returns null when the call fails, rather than throwing', async () => {
    const assistant = createTextAssistant({
      generate: async () => {
        throw new Error('provider down');
      },
    });
    expect(await assistant.resolve({ goal: 'fill', instruction: 'a value', field: {} })).toBeNull();
  });

  it('caches by question, so a retry cannot produce a different value', async () => {
    const generate = vi.fn(async () => '{"text": "first"}');
    const assistant = createTextAssistant({ generate });
    const request = {
      goal: 'fill',
      instruction: 'the generated title',
      field: { name: 'title' },
    };

    expect(await assistant.resolve(request)).toBe('first');
    expect(await assistant.resolve(request)).toBe('first');
    expect(generate).toHaveBeenCalledOnce();
  });

  it('has no value at all when no model is configured', async () => {
    const assistant = createTextAssistant();
    expect(await assistant.resolve({ goal: 'fill', instruction: 'a value', field: {} })).toBeNull();
  });
});
