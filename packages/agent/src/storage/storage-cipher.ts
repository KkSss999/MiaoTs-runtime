import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const BLOB_MAGIC = Buffer.from('RSE1');
const TEXT_PREFIX = 'enc:v1:';
const IV_BYTES = 12;
const TAG_BYTES = 16;

/** Versioned authenticated encryption for sensitive values in the local SQLite database. */
export class AgentStorageCipher {
  private readonly key: Buffer;

  constructor(key: Uint8Array) {
    if (key.byteLength !== 32) throw new Error('Agent storage key must be 32 bytes.');
    this.key = Buffer.from(key);
  }

  encryptBytes(plaintext: Uint8Array, context: string): Buffer {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(context, 'utf8'));
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return Buffer.concat([BLOB_MAGIC, iv, cipher.getAuthTag(), encrypted]);
  }

  decryptBytes(value: Uint8Array, context: string): Buffer {
    const data = Buffer.from(value);
    if (
      data.length < BLOB_MAGIC.length + IV_BYTES + TAG_BYTES ||
      !data.subarray(0, 4).equals(BLOB_MAGIC)
    ) {
      throw new Error('Encrypted agent storage value has an unsupported format.');
    }
    const ivStart = BLOB_MAGIC.length;
    const tagStart = ivStart + IV_BYTES;
    const bodyStart = tagStart + TAG_BYTES;
    const decipher = createDecipheriv('aes-256-gcm', this.key, data.subarray(ivStart, tagStart));
    decipher.setAAD(Buffer.from(context, 'utf8'));
    decipher.setAuthTag(data.subarray(tagStart, bodyStart));
    return Buffer.concat([decipher.update(data.subarray(bodyStart)), decipher.final()]);
  }

  encryptText(plaintext: string, context: string): string {
    return (
      TEXT_PREFIX + this.encryptBytes(Buffer.from(plaintext, 'utf8'), context).toString('base64')
    );
  }

  decryptText(value: string, context: string): string {
    if (!value.startsWith(TEXT_PREFIX)) throw new Error('Agent storage value is not encrypted.');
    return this.decryptBytes(
      Buffer.from(value.slice(TEXT_PREFIX.length), 'base64'),
      context,
    ).toString('utf8');
  }

  isEncryptedBytes(value: Uint8Array): boolean {
    return Buffer.from(value).subarray(0, 4).equals(BLOB_MAGIC);
  }

  isEncryptedText(value: string): boolean {
    return value.startsWith(TEXT_PREFIX);
  }
}
