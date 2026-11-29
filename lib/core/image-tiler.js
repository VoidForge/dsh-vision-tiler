import { createHash } from 'node:crypto';
import { encodePng, readImage } from './image-codec.js';
import { DEFAULT_MAX_TILE_ASPECT_RATIO, DEFAULT_MAX_TOTAL_TILES, DEFAULT_MIN_OVERLAP_PIXELS, DEFAULT_OVERLAP_RATIO, planTiles, } from './planner.js';
const DEFAULT_MAX_IMAGES_PER_BATCH = 20;
const DEFAULT_PNG_COMPRESSION_LEVEL = 9;
function throwIfAborted(signal) {
    signal?.throwIfAborted();
}
/** Resample the source to the vanilla request size DSH would send for it. */
function resizeToTarget(image, target) {
    const { width, height } = target;
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
        throw new RangeError('overviewTarget must return positive integer dimensions');
    }
    return image.clone().resize(width, height);
}
/**
 * Crop, encode and batch the tiles the planner chose for one source image.
 *
 * The overview is omitted when one coverage tile already spans the source. Everything this
 * function emits is either a 42 px-aligned coverage tile the provider leaves unchanged, the
 * single whole-source image of a fallback plan, or the overview preview.
 */
export async function prepareImageBatch(input, options = {}) {
    if (input.byteLength === 0)
        throw new Error('image is empty');
    throwIfAborted(options.signal);
    const batchIndex = options.batchIndex ?? 0;
    const maxImagesPerBatch = options.maxImagesPerBatch ?? DEFAULT_MAX_IMAGES_PER_BATCH;
    const includeOverview = options.includeOverview ?? true;
    const pngCompressionLevel = options.pngCompressionLevel ?? DEFAULT_PNG_COMPRESSION_LEVEL;
    if (!Number.isInteger(batchIndex) || batchIndex < 0)
        throw new RangeError('batchIndex must be a non-negative integer');
    if (!Number.isInteger(maxImagesPerBatch) || maxImagesPerBatch < 2)
        throw new RangeError('maxImagesPerBatch must be at least 2');
    const normalized = await readImage(input);
    throwIfAborted(options.signal);
    const width = normalized.width;
    const height = normalized.height;
    const overlapRatio = options.overlapRatio ?? DEFAULT_OVERLAP_RATIO;
    const minOverlapPixels = options.minOverlapPixels ?? DEFAULT_MIN_OVERLAP_PIXELS;
    const maxTotalTiles = options.maxTotalTiles ?? DEFAULT_MAX_TOTAL_TILES;
    const maxTileAspectRatio = options.maxTileAspectRatio ?? DEFAULT_MAX_TILE_ASPECT_RATIO;
    const plan = planTiles(width, height, {
        overlapRatio,
        minOverlapPixels,
        maxTotalTiles,
        maxTileAspectRatio,
    });
    const wholeSourceInOneTile = plan.mode === 'single' || (plan.rows === 1 && plan.columns === 1);
    const overviewIncluded = includeOverview && !wholeSourceInOneTile;
    const tilesPerBatch = maxImagesPerBatch - (overviewIncluded ? 1 : 0);
    const batchCount = Math.ceil(plan.tiles.length / tilesPerBatch);
    if (batchIndex >= batchCount)
        throw new RangeError(`batchIndex ${batchIndex} is outside 0..${batchCount - 1}`);
    const planFingerprint = JSON.stringify({
        width,
        height,
        overlapRatio,
        minOverlapPixels,
        maxTotalTiles,
        maxTileAspectRatio,
    });
    const imageSetId = createHash('sha256').update(input).update(planFingerprint).digest('hex').slice(0, 16);
    const selectedTiles = plan.tiles.slice(batchIndex * tilesPerBatch, (batchIndex + 1) * tilesPerBatch);
    const images = [];
    if (overviewIncluded) {
        const overview = options.overviewTarget === undefined
            ? normalized.clone()
            : resizeToTarget(normalized, options.overviewTarget(width, height));
        const data = await encodePng(overview, pngCompressionLevel);
        images.push({
            kind: 'overview',
            name: `${imageSetId}-overview.png`,
            mediaType: 'image/png',
            data,
            width: overview.width,
            height: overview.height,
        });
    }
    const tileImages = [];
    for (const tile of selectedTiles) {
        throwIfAborted(options.signal);
        const cropped = tile.role === 'source'
            ? normalized.clone()
            : normalized.clone().crop({
                x: tile.left,
                y: tile.top,
                w: tile.width,
                h: tile.height,
            });
        const data = await encodePng(cropped, pngCompressionLevel);
        tileImages.push({
            kind: tile.role === 'source' ? 'source' : 'tile',
            name: `${imageSetId}-${tile.id}.png`,
            mediaType: 'image/png',
            data,
            width: cropped.width,
            height: cropped.height,
            tile,
        });
    }
    images.push(...tileImages);
    throwIfAborted(options.signal);
    const remainingBatchIndices = Array.from({ length: Math.max(0, batchCount - batchIndex - 1) }, (_, index) => batchIndex + index + 1);
    return {
        imageSetId,
        sourceBytes: input.byteLength,
        originalWidth: width,
        originalHeight: height,
        plan,
        batchIndex,
        batchCount,
        remainingBatchIndices,
        tileIds: selectedTiles.map((tile) => tile.id),
        overviewIncluded,
        images,
    };
}
//# sourceMappingURL=image-tiler.js.map