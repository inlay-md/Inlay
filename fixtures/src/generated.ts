// SPDX-License-Identifier: Apache-2.0
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { embeddedDocument, embeddedFiles } from './embedded.ts';

export interface Expected {
  file: string;
  bytes?: number;
  sha256?: string;
}

export const fingerprint = (data: Uint8Array) => ({
  bytes: data.length,
  sha256: createHash('sha256').update(data).digest('hex'),
});

/**
 * Writes the generated fixtures that are missing or outdated. Throws when one does not come out as
 * the manifest says: then the generator has changed, or it does not give the same bytes here.
 */
export function ensureGenerated(folder: string, manifest: readonly Expected[]): void {
  for (const file of embeddedFiles) {
    const expected = manifest.find((entry) => entry.file === file);
    const matches = (data: Uint8Array) => {
      const actual = fingerprint(data);
      return actual.bytes === expected?.bytes && actual.sha256 === expected.sha256;
    };
    const path = join(folder, file);
    if (existsSync(path) && matches(readFileSync(path))) continue;
    const data = new TextEncoder().encode(embeddedDocument(file));
    if (!matches(data)) {
      const { bytes, sha256 } = fingerprint(data);
      throw new Error(
        `${file} is generated with ${bytes} bytes and SHA-256 ${sha256}, which is not what ` +
          'fixtures/manifest.json says. After a change of the generator that is meant: ' +
          'node fixtures/scripts/embedded.ts --update',
      );
    }
    // Under another name first: test files run at the same time and read it.
    const temporary = `${path}.${randomUUID()}.tmp`;
    writeFileSync(temporary, data);
    renameSync(temporary, path);
  }
}
