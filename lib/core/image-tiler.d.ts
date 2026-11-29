import type { ImageTilerOptions, PreparedImageBatch } from './types.js';
/**
 * Crop, encode and batch the tiles the planner chose for one source image.
 *
 * The overview is omitted when one coverage tile already spans the source. Everything this
 * function emits is either a 42 px-aligned coverage tile the provider leaves unchanged, the
 * single whole-source image of a fallback plan, or the overview preview.
 */
export declare function prepareImageBatch(input: Uint8Array, options?: ImageTilerOptions): Promise<PreparedImageBatch>;
//# sourceMappingURL=image-tiler.d.ts.map