// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom
import { MockHost } from '@inlay-md/host-api';
import { describe, expect, it } from 'vitest';
import { displaySrcset, displayURL, documentPath, resolveMedia } from './assets.ts';

const BASE = 'http://doc.test/folder/';
const host = new MockHost({ baseURL: BASE });

describe('displayURL', () => {
  it.each([
    ['img.svg', `${BASE}img.svg`],
    ['./a/b.png', `${BASE}a/b.png`],
    ['a/../b.png', `${BASE}b.png`],
    ['with%20space.svg', `${BASE}with%20space.svg`],
    ['with space.svg', `${BASE}with%20space.svg`],
    ['ảnh.png', `${BASE}${encodeURIComponent('ảnh.png')}`],
    ['100%.png', `${BASE}100%25.png`],
    ['a%23b.png', `${BASE}a%23b.png`],
    ['sprite.svg?v=1#icon', `${BASE}sprite.svg?v=1#icon`],
    ['/top.png', `${BASE}top.png`],
  ])('%s is looked up in the document folder', (src, url) => {
    expect(displayURL(host, src)).toBe(url);
  });

  it.each(['https://x.y/a.png', 'data:image/png;base64,AA', 'blob:x', '//x.y/a.png', '#frag', ''])(
    '%s is left alone',
    (src) => {
      expect(displayURL(host, src)).toBe(src);
    },
  );

  it.each([
    '../a.png',
    'a/../../b.png',
    '%2e%2e/a.png',
    'a%2f..%2f..%2fb.png',
    '..%5ca.png',
    'a%00.png',
    './',
  ])('%s has no address', (src) => {
    expect(displayURL(host, src)).toBeNull();
  });
});

describe('documentPath', () => {
  it('turns an address of this document back into a path that leads to it', () => {
    for (const path of ['a.png', 'b/c%20d.png', 'x.svg?v=1#i']) {
      const url = displayURL(host, path) ?? '';
      expect(documentPath(host, url)).toBe(path);
    }
  });

  it.each(['https://x.y/a.png', 'http://doc.test/other/a.png', BASE, 'a.png', ''])(
    'knows no path for %s',
    (url) => {
      expect(documentPath(host, url)).toBeNull();
    },
  );
});

describe('displaySrcset', () => {
  it('resolves every candidate and keeps its descriptor', () => {
    expect(displaySrcset(host, 'a.png 1x,\n  b%20c.png 2x, https://x.y/d.png 300w')).toBe(
      `${BASE}a.png 1x, ${BASE}b%20c.png 2x, https://x.y/d.png 300w`,
    );
  });

  it('keeps the commas of a data address and drops what leaves the folder', () => {
    expect(displaySrcset(host, 'data:image/png;base64,AA== 1x, ../b.png 2x')).toBe(
      'data:image/png;base64,AA== 1x',
    );
  });
});

describe('resolveMedia', () => {
  it('rewrites images and media and nothing else', () => {
    const root = document.createElement('div');
    root.innerHTML =
      '<a href="page.md">x</a><img src="a.png"><img src="../b.png" alt="b"><video poster="p.png" src="v.mp4"></video>' +
      '<audio src="../a.mp3"></audio><audio><source src="b.mp3"></audio>' +
      '<svg><image xlink:href="c.png"></image><image href="d.png"></image><use href="#e"></use></svg>';
    resolveMedia(root, host);
    expect(root.innerHTML).toBe(
      `<a href="page.md">x</a><img src="${BASE}a.png" data-inlay-src="a.png"><img alt="b" data-inlay-src="../b.png"><video poster="${BASE}p.png" src="${BASE}v.mp4"></video>` +
        `<audio></audio><audio><source src="${BASE}b.mp3"></audio>` +
        `<svg><image xlink:href="${BASE}c.png"></image><image href="${BASE}d.png"></image><use href="#e"></use></svg>`,
    );
  });
});
