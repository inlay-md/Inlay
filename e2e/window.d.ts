// SPDX-License-Identifier: Apache-2.0
/** What the pages put on `window`, with the types they declare it with themselves. */

import type {} from '../packages/editor/src/types.ts';
import type { MockHost } from '../packages/host-api/src/mock.ts';
import type {} from '../packages/read-view/src/types.ts';

declare global {
  interface Window {
    /** The host of the browser build (packages/editor/src/main.ts). */
    inlayMockHost?: MockHost;
  }
}
