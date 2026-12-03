import { LEGACY_AAD_NAMESPACE } from '../foundation/contracts/legacy-values';
import { AgentStorageCipher } from './storage-cipher';

/** Explicit read compatibility for records written before the Miao AAD namespace. */
export function decryptStoredBytes(
  cipher: AgentStorageCipher,
  value: Uint8Array,
  context: string,
): Buffer {
  try {
    return cipher.decryptBytes(value, context);
  } catch (error) {
    // Only GCM authentication failure warrants trying the known legacy AAD.
    // Invalid formats, other errors and failed legacy authentication stay fatal.
    if (
      !(error instanceof Error) ||
      error.message !== 'Unsupported state or unable to authenticate data' ||
      !/^miao:(session|transcript|run):/.test(context)
    )
      throw error;
    return cipher.decryptBytes(value, context.replace(/^miao:/, LEGACY_AAD_NAMESPACE));
  }
}

export function decryptStoredText(
  cipher: AgentStorageCipher,
  value: string,
  context: string,
): string {
  if (!cipher.isEncryptedText(value)) throw new Error('Agent storage value is not encrypted.');
  return decryptStoredBytes(
    cipher,
    Buffer.from(value.slice('enc:v1:'.length), 'base64'),
    context,
  ).toString('utf8');
}
