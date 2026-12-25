// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { editorContentSecurityPolicy } from './csp.ts';

it('the editor page names the app for everything that runs, and the document for images only', () => {
  // The golden file also binds MDViewSchemeHandler.
  const golden = JSON.parse(
    readFileSync(join(import.meta.dirname, '../../../fixtures/golden/csp.json'), 'utf8'),
  ) as { headers: Record<string, string> };
  expect(editorContentSecurityPolicy({ app: 'mdview://app', documents: 'mdview://doc' })).toBe(
    golden.headers.editor,
  );
});
