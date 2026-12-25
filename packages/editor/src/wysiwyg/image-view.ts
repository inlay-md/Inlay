// SPDX-License-Identifier: Apache-2.0
/**
 * Images in the text (MH-37): a node view, so that the address the picture is loaded from is
 * only ever in the live DOM. The node keeps the path from the document, and `toDOM`, which the
 * clipboard uses, still writes that path.
 */
import type { Host } from '@inlay-md/host-api';
import { imageAttr, imageSchema } from '@milkdown/kit/preset/commonmark';
import type { Node as ProseNode } from '@milkdown/kit/prose/model';
import type { NodeView } from '@milkdown/kit/prose/view';
import { $view } from '@milkdown/kit/utils';
import { displayURL } from './assets.ts';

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

export const createImageView = (host: Host) =>
  $view(
    imageSchema.node,
    (ctx) => (node) => new ImageView(node, host, ctx.get(imageAttr.key)(node)),
  );
