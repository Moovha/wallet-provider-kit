import { rename, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { SoakFixtureError } from './errors.js';

/** Replace the private aggregate file only after the entire JSON document is written. */
export async function writeSoakReport(
  directory: string,
  kind: 'progress' | 'report',
  report: object,
) {
  const target = resolve(directory, kind + '.json');
  const temporary = target + '.tmp';
  try {
    await writeFile(temporary, JSON.stringify(report, null, 2) + '\n', {
      mode: 0o600,
    });
    await rename(temporary, target);
  } catch {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw new SoakFixtureError('Cannot write offline soak ' + kind);
  }
}
