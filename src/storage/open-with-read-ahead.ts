import { constants, lstatSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { totalmem } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { openProviderDatabase } from './index.js';
import type { ProviderDatabaseOptions } from './connection.js';
import { privatePath } from './private-path.js';

const readSize = 1024 * 1024;
const minimumReadAheadBytes = 64 * readSize;
const maximumReadAheadBytes = 8192 * readSize;

/** Read the main file in order so the integrity checks can use cached pages. */
async function readAhead(directory: string) {
  if (!isAbsolute(directory) || !privatePath(directory, true)) return;
  const path = join(directory, 'provider.sqlite');
  if (!privatePath(path, false)) return;
  const expected = lstatSync(path, { bigint: true });
  const memory = Math.min(totalmem(), process.constrainedMemory() || Infinity);
  const limit = Math.min(maximumReadAheadBytes, Math.floor(memory / 2));
  if (
    expected.size < BigInt(minimumReadAheadBytes) ||
    expected.size > BigInt(limit)
  )
    return;

  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const actual = await file.stat({ bigint: true });
    if (
      !actual.isFile() ||
      actual.dev !== expected.dev ||
      actual.ino !== expected.ino ||
      actual.nlink !== 1n ||
      actual.uid !== BigInt(process.getuid?.() ?? -1) ||
      (actual.mode & 0o077n) !== 0n ||
      actual.size !== expected.size
    )
      return;
    const buffer = Buffer.alloc(readSize);
    let remaining = Number(actual.size);
    while (remaining > 0) {
      const { bytesRead } = await file.read(
        buffer,
        0,
        Math.min(remaining, buffer.length),
        null,
      );
      if (!bytesRead) break;
      remaining -= bytesRead;
    }
  } finally {
    await file.close();
  }
}

/** Use read-ahead for service startup, then open through the normal storage checks. */
export async function openProviderDatabaseWithReadAhead(
  options: ProviderDatabaseOptions,
) {
  options = { ...options };
  try {
    await readAhead(options.directory);
  } catch {
    // The SQLite opener still validates the path and database on every start.
  }
  return openProviderDatabase(options);
}
