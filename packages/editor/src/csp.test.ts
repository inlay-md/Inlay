// SPDX-License-Identifier: Apache-2.0
import { expect, it } from 'vitest';
import { editorContentSecurityPolicy } from './csp.ts';

it('the editor page names the app for everything that runs, and the document for images only', () => {
  const csp = editorContentSecurityPolicy({ app: 'mdview://app', documents: 'mdview://doc' });
  // The same text as in MDViewSchemeHandlerTests.swift.
  expect(csp).toBe(
    "default-src 'none'; script-src mdview://app; style-src 'unsafe-inline' mdview://app; font-src mdview://app data:; img-src mdview://doc data: blob:; connect-src 'none'; frame-src 'none'; child-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'",
  );
});
