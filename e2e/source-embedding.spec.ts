// SPDX-License-Identifier: Apache-2.0
// The document source is embedded as JSON in a script element of the shell page (ADR-0001).
// C3: a document that names `<!--` and later has a `<script` tag, with no `-->`, must not
// change where that element ends.
import { expect, test } from '@playwright/test';

const view = (file: string) => `/__fixtures/view/${encodeURIComponent(file)}`;

test.describe('source embedding', () => {
  test('a comment opener followed by a script tag still renders', async ({ page }) => {
    test.fail(true, 'C3: only </ is escaped (fixed in the next commit)');
    await page.goto(view('comment-opener-before-script.md'));
    await expect(page.locator('#inlay-root h1')).toHaveText('Comment opener before a script', {
      timeout: 5000,
    });
    await expect(page.locator('#embed-probe')).toHaveText('The script ran.');
    await expect(page.locator('#inlay-root > p').last()).toHaveText(
      'The last paragraph renders after all of it.',
    );
    await expect(page.locator('#inlay-root pre code')).toContainText('<!-- an opener with no end');
  });
});
