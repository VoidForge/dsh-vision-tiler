import type { CoverageAudit, TilePlan, TilePlannerOptions, TileRect } from './types.js';
/** Pixels covered by one vision token along either axis: 3 patches of 14 px. */
export declare const TOKEN_CELL_PIXELS: number;
/** Per-image vision-token cap of the DeepSeek vision route. */
export declare const MAX_IMAGE_TOKENS = 1024;
/** Total-pixel floor below which the provider upscales an image. */
export declare const MIN_TILE_PIXELS: number;
/** Per-side request limit DSH applies to every image. */
export declare const MAX_TILE_SIDE = 4096;
/** Overlap used when neither the caller nor the configuration supplies one. */
export declare const DEFAULT_OVERLAP_RATIO = 0.1;
/** Smallest overlap between neighbouring tiles. */
export declare const DEFAULT_MIN_OVERLAP_PIXELS: number;
/** Aspect bound that admits every legal tile shape. */
export declare const DEFAULT_MAX_TILE_ASPECT_RATIO: number;
/** Coverage-tile ceiling used when the caller sets none. */
export declare const DEFAULT_MAX_TOTAL_TILES = 256;
/** Round a pixel count up to the next whole vision-token cell. */
export declare function alignToTokenCell(pixels: number): number;
/**
 * Vision tokens one 42-px-aligned image costs before the provider's shrink pass.
 * Mirrors the provider grid `rows * (columns + 1) + 2`.
 */
export declare function tileTokenCount(width: number, height: number): number;
/**
 * Whether the provider leaves an image of these dimensions geometrically unchanged:
 * no patch alignment, no area-floor upscale, no budget shrink.
 */
export declare function tileSurvivesPreprocessing(width: number, height: number): boolean;
/**
 * Vision tokens the provider charges for an image sent at these dimensions.
 *
 * The provider feeds its own aligned box back through the area-floor pass until the box
 * stops changing, which can upscale a second time when truncation leaves the box below
 * the floor. A single pass differs from the provider on about 0.4% of small sizes.
 */
export declare function deliveredImageTokens(width: number, height: number): number;
export declare function auditCoverage(width: number, height: number, rectangles: readonly Pick<TileRect, 'left' | 'top' | 'width' | 'height'>[]): CoverageAudit;
/**
 * Plan coverage tiles that the DeepSeek-V4.1-Flash preprocessing leaves untouched, choosing the
 * shape with the fewest total vision tokens.
 *
 * Every side is a multiple of 42 px, so the 14-px patch alignment and the 3 x 3 patch pooling are
 * exact; every tile is at least 544 x 544 px in area, so the provider never upscales it; and every
 * tile stays inside the 1024-token cap, so the provider never shrinks it.
 */
export declare function planTiles(width: number, height: number, options?: TilePlannerOptions): TilePlan;
//# sourceMappingURL=planner.d.ts.map