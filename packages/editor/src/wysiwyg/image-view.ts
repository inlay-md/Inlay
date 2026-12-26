// SPDX-License-Identifier: Apache-2.0
/**
 * Images in the text (MH-37). A node view shows the picture from its address; the node keeps the
 * path from the document, and `toDOM`, which ProseMirror's clipboard uses, writes that path.
 *
 * The node view alone does not keep the address out of the document. Where ProseMirror has no
 * command (Ctrl+K on macOS), the browser edits the page itself, joins two paragraphs and leaves
 * a copy of the `img` that is no node view; ProseMirror reads it back with the schema. So the
 * parse rule takes the path the element carries, and turns an address of this document back
 * into its path when there is none (the browser's own Copy Image writes only the address).
 */
import type { Host } from '@inlay-md/host-api';
import { imageAttr, imageSchema } from '@milkdown/kit/preset/commonmark';
import type { Node as ProseNode } from '@milkdown/kit/prose/model';
import type { NodeView } from '@milkdown/kit/prose/view';
import { $view } from '@milkdown/kit/utils';
import { displayURL, documentPath, PATH_ATTRIBUTE } from './assets.ts';

class ImageView implements NodeView {
  readonly dom = document.createElement('img');

  constructor(
    private node: ProseNode,
    private readonly host: Host,
    attrs: Record<string, unknown>,
  ) {
    for (const [name, value] of Object.entries(attrs)) this.dom.setAttribute(name, String(value));
    this.render();
  }

  private render(): void {
    const { src, alt, title } = this.node.attrs;
    this.dom.alt = String(alt);
    this.dom.title = String(title);
    this.dom.setAttribute(PATH_ATTRIBUTE, String(src));
    const url = displayURL(this.host, String(src));
    // Without an address the browser shows the alternative text.
    if (url) this.dom.src = url;
    else this.dom.removeAttribute('src');
  }

  update(node: ProseNode): boolean {
    if (node.type !== this.node.type) return false;
    const changed = !node.sameMarkup(this.node);
    this.node = node;
    if (changed) this.render();
    return true;
  }

  ignoreMutation(): boolean {
    return true;
  }
}

/** Milkdown's image node with a parse rule that never reads a display address. */
export const createImageSchema = (host: Host) =>
  imageSchema.extendSchema((prev) => (ctx) => {
    const base = prev(ctx);
    const path = (dom: HTMLElement): string | null =>
      dom.getAttribute(PATH_ATTRIBUTE) ?? documentPath(host, dom.getAttribute('src') ?? '');
    return {
      ...base,
      parseDOM: [
        {
          tag: 'img',
          priority: 60, // before Milkdown's `img[src]`
          getAttrs: (dom) => {
            // Milkdown's own rule takes the alternative text for a title when there is none, so
            // an image with any other address is read here too.
            const src = path(dom as HTMLElement) ?? (dom as HTMLElement).getAttribute('src');
            if (src === null) return false;
            return {
              src,
              alt: (dom as HTMLElement).getAttribute('alt') ?? '',
              title: (dom as HTMLElement).getAttribute('title') ?? '',
            };
          },
        },
        ...(base.parseDOM ?? []),
      ],
    };
  });

export const createImageView = (host: Host) =>
  $view(
    imageSchema.node,
    (ctx) => (node) => new ImageView(node, host, ctx.get(imageAttr.key)(node)),
  );
