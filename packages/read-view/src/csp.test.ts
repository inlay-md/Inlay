// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { render } from '@inlay-md/md-render';
import { describe, expect, it } from 'vitest';
import { contentSecurityPolicy, documentPolicy, runsScripts } from './csp.ts';

const golden = JSON.parse(
  readFileSync(join(import.meta.dirname, '../../../fixtures/golden/csp.json'), 'utf8'),
) as { headers: Record<string, string>; 'added by the runtime': Record<string, string> };
const origins = { app: 'mdview://app', own: 'mdview://doc' };

describe('the header (the golden file also binds MDViewSchemeHandler)', () => {
  const header = (trusted: boolean, allowNetwork: boolean) =>
    contentSecurityPolicy({ ...origins, trusted, allowNetwork, nonce: 'abc' });

  it('is the golden text in every state', () => {
    expect(header(true, false)).toBe(golden.headers['read, trusted']);
    expect(header(true, true)).toBe(golden.headers['read, trusted, network allowed']);
    expect(header(false, false)).toBe(golden.headers['read, not trusted']);
  });

  it('gives a document that is not trusted nothing remote, whatever was allowed before', () => {
    expect(header(false, true)).toBe(golden.headers['read, not trusted']);
    expect(header(false, true)).not.toContain('https:');
  });

  it('names one origin once, and adds the dev server websocket to connect-src only', () => {
    const csp = contentSecurityPolicy({
      app: "'self'",
      own: "'self'",
      trusted: true,
      allowNetwork: false,
      devConnect: "'self' ws: wss:",
    });
    expect(csp).toContain("script-src 'unsafe-inline' 'self' https://cdnjs");
    expect(csp).toContain("connect-src 'self' ws: wss:;");
  });
});

describe('what the runtime takes away', () => {
  const added = (runs: boolean, trusted = true, allowNetwork = false) =>
    documentPolicy({ ...origins, trusted, allowNetwork, runsScripts: runs });

  it('is remote pictures or scripts, never neither', () => {
    expect(added(true)).toBe(golden['added by the runtime']['trusted, has scripts']);
    expect(added(true)).not.toMatch(/https:(;| |$)/);
    expect(added(false)).toBe(golden['added by the runtime']['trusted, no scripts']);
  });

  it('is nothing when the header already decides', () => {
    expect(added(true, true, true)).toBeNull();
    expect(added(false, false)).toBeNull();
  });
});

describe('runsScripts', () => {
  const inDocument = (markdown: string) => runsScripts(render(markdown).html);

  for (const text of [
    '<script>1</script>',
    '<script src="x.js"></script>',
    '<script type="module">1</script>',
    '<SCRIPT TYPE="Text/JavaScript">1</SCRIPT>',
    '<button onclick="x()">b</button>',
    'text <img src=x onerror=x()> text',
    '<svg onload=x()></svg>',
    '<svg><script>1</script></svg>',
    '<a href=" javascript:x()">a</a>',
    '[a](javascript:x)',
  ])
    it(`sees ${text}`, () => expect(inDocument(text)).toBe(true));

  for (const text of [
    '# Title',
    'Text that says `<script>` and onclick="x" and javascript:x',
    '```html\n<script>1</script>\n<b onclick="x">\n```',
    '<!-- <script>1</script> -->',
    '<script type="application/json">{}</script>',
    '<p title="onclick=x">p</p>',
    '<p title="javascript: a guide">p</p>',
    '![badge](https://example.com/b.svg)',
  ])
    it(`sees none in ${text.replaceAll('\n', ' ')}`, () => expect(inDocument(text)).toBe(false));
});
