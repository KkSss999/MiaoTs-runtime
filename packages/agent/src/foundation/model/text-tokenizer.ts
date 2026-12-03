// Framework dependency slice; preserves legacy persisted shapes during adoption.
import { createHash } from 'node:crypto';

import { gunzipSync } from 'node:zlib';

import { Tokenizer } from '@huggingface/tokenizers';

import { countTokens as countO200k } from 'gpt-tokenizer/encoding/o200k_base';

import { countTokens as countCl100k } from 'gpt-tokenizer/encoding/cl100k_base';

import { type TextTokenCounter } from '../contracts/models/index';

import * as v41 from './tokenizers/deepseek-v41.data';

import * as v4 from './tokenizers/deepseek-v4.data';

export interface TokenizerModel {
  providerId: string;
  modelId: string;
}

export type ModelTokenizerResolver = (model: TokenizerModel) => TextTokenCounter;

export class ModelTokenizerUnavailable extends Error {
  constructor(model: TokenizerModel) {
    super(`MODEL_TOKENIZER_UNAVAILABLE: ${model.providerId}/${model.modelId}`);
  }
}

const engines = new Map<string, (text: string) => number>();

const counters = new Map<string, TextTokenCounter>();

/** Known model identities only. An API protocol or a family label is not a tokenizer. */
export function resolveModelTextTokenizer(model: TokenizerModel): TextTokenCounter {
  const name = model.modelId.replace(/^(?:openai|deepseek)\//, '');
  let encoding: string;
  if (/^deepseek-v4\.1-(?:flash|pro)(?:-|$)/.test(name) || name === 'deepseek-flash')
    encoding = 'deepseek-v41';
  else if (/^deepseek-v4-(?:flash|pro)(?:-|$)/.test(name)) encoding = 'deepseek-v4';
  else if (
    /^(?:gpt-5(?:[.-]|$)|gpt-4o(?:-|$)|gpt-4\.[15](?:-|$)|o[13](?:-|$)|o4-mini(?:-|$))/.test(name)
  )
    encoding = 'o200k_base';
  else if (/^(?:gpt-4(?:-|$)|gpt-3\.5-turbo(?:-|$))/.test(name)) encoding = 'cl100k_base';
  else throw new ModelTokenizerUnavailable(model);
  const revision = encoding.startsWith('deepseek-')
    ? 'hf-tokenizers-0.2.0:' + (encoding === 'deepseek-v41' ? v41.sha256 : v4.sha256)
    : 'gpt-tokenizer-4.1.0';
  const id = `model-tokens-v2:${model.providerId}/${model.modelId}:${encoding}:${revision}`;
  const cached = counters.get(id);
  if (cached) return cached;
  let encode = engines.get(encoding);
  if (!encode) {
    if (encoding.startsWith('deepseek-')) {
      const data = encoding === 'deepseek-v41' ? v41 : v4;
      const bytes = gunzipSync(Buffer.from(data.payload, 'base64'));
      if (createHash('sha256').update(bytes).digest('hex') !== data.sha256)
        throw new ModelTokenizerUnavailable(model);
      const tokenizer = new Tokenizer(JSON.parse(bytes.toString('utf8')), {});
      encode = (text) => tokenizer.encode(text, { add_special_tokens: false }).ids.length;
    } else {
      const count = encoding === 'o200k_base' ? countO200k : countCl100k;
      const options = { allowedSpecial: new Set<string>(), disallowedSpecial: new Set<string>() };
      encode = (text) => count(text, options);
    }
    engines.set(encoding, encode);
  }
  const count = encode;
  const counter = Object.freeze({
    id,
    count(text: string) {
      const n = count(text);
      if (!Number.isSafeInteger(n) || n < 0) throw new ModelTokenizerUnavailable(model);
      return n;
    },
  });
  counters.set(id, counter);
  return counter;
}
