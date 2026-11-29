/** Side of one vision patch in pixels. */
const PATCH_PIXELS = 14;
/** Patches folded into one vision token along each axis. */
const PATCHES_PER_TOKEN = 3;
/** Pixels covered by one vision token along either axis: 3 patches of 14 px. */
export const TOKEN_CELL_PIXELS = PATCH_PIXELS * PATCHES_PER_TOKEN;
/** Per-image vision-token cap of the DeepSeek vision route. */
export const MAX_IMAGE_TOKENS = 1024;
/** Total-pixel floor below which the provider upscales an image. */
export const MIN_TILE_PIXELS = 544 * 544;
/** Per-side request limit DSH applies to every image. */
export const MAX_TILE_SIDE = 4096;
/** Cells that still fit the per-side request limit. */
const MAX_CELLS_PER_SIDE = Math.floor(MAX_TILE_SIDE / TOKEN_CELL_PIXELS);
/** Overlap used when neither the caller nor the configuration supplies one. */
export const DEFAULT_OVERLAP_RATIO = 0.1;
/** Smallest overlap between neighbouring tiles. */
export const DEFAULT_MIN_OVERLAP_PIXELS = TOKEN_CELL_PIXELS;
/** Aspect bound that admits every legal tile shape. */
export const DEFAULT_MAX_TILE_ASPECT_RATIO = Math.ceil(MAX_CELLS_PER_SIDE / 2);
/** Coverage-tile ceiling used when the caller sets none. */
export const DEFAULT_MAX_TOTAL_TILES = 256;
/** Passes allowed while resolving the provider's delivered box; the provider uses the same bound. */
const MAX_DELIVERY_PASSES = 10;
function assertPositiveInteger(name, value) {
    if (!Number.isInteger(value) || value <= 0) {
        throw new RangeError(`${name} must be a positive integer`);
    }
}
/** Round a pixel count up to the next whole vision-token cell. */
export function alignToTokenCell(pixels) {
    return Math.ceil(pixels / TOKEN_CELL_PIXELS) * TOKEN_CELL_PIXELS;
}
/**
 * Vision tokens one 42-px-aligned image costs before the provider's shrink pass.
 * Mirrors the provider grid `rows * (columns + 1) + 2`.
 */
export function tileTokenCount(width, height) {
    assertPositiveInteger('width', width);
    assertPositiveInteger('height', height);
    if (width % TOKEN_CELL_PIXELS !== 0 || height % TOKEN_CELL_PIXELS !== 0) {
        throw new RangeError(`image sides must be multiples of ${TOKEN_CELL_PIXELS} px`);
    }
    const columns = width / TOKEN_CELL_PIXELS;
    const rows = height / TOKEN_CELL_PIXELS;
    return rows * (columns + 1) + 2;
}
/**
 * Whether the provider leaves an image of these dimensions geometrically unchanged:
 * no patch alignment, no area-floor upscale, no budget shrink.
 */
export function tileSurvivesPreprocessing(width, height) {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0)
        return false;
    if (width % TOKEN_CELL_PIXELS !== 0 || height % TOKEN_CELL_PIXELS !== 0)
        return false;
    if (width * height < MIN_TILE_PIXELS)
        return false;
    if (Math.max(width, height) > MAX_TILE_SIDE)
        return false;
    return tileTokenCount(width, height) <= MAX_IMAGE_TOKENS;
}
/** One provider pass: area-floor upscale, then patch alignment. */
function deliveredBoxOnce(width, height) {
    let scaledWidth = width;
    let scaledHeight = height;
    const pixels = scaledWidth * scaledHeight;
    if (pixels < MIN_TILE_PIXELS && pixels > 0) {
        const scale = Math.sqrt(MIN_TILE_PIXELS / pixels);
        scaledWidth = Math.trunc(scaledWidth * scale);
        scaledHeight = Math.trunc(scaledHeight * scale);
    }
    return {
        width: Math.ceil(scaledWidth / PATCH_PIXELS) * PATCH_PIXELS,
        height: Math.ceil(scaledHeight / PATCH_PIXELS) * PATCH_PIXELS,
    };
}
/** Token count of an aligned box, using the provider's ceiling on both axes. */
function boxTokenCount(width, height) {
    return Math.ceil(height / TOKEN_CELL_PIXELS) * (Math.ceil(width / TOKEN_CELL_PIXELS) + 1) + 2;
}
/**
 * Vision tokens the provider charges for an image sent at these dimensions.
 *
 * The provider feeds its own aligned box back through the area-floor pass until the box
 * stops changing, which can upscale a second time when truncation leaves the box below
 * the floor. A single pass differs from the provider on about 0.4% of small sizes.
 */
export function deliveredImageTokens(width, height) {
    assertPositiveInteger('width', width);
    assertPositiveInteger('height', height);
    let box = deliveredBoxOnce(width, height);
    let tokens = boxTokenCount(box.width, box.height);
    for (let pass = 1; pass < MAX_DELIVERY_PASSES; pass += 1) {
        const next = deliveredBoxOnce(box.width, box.height);
        if (next.width === box.width && next.height === box.height)
            return tokens;
        box = next;
        tokens = boxTokenCount(box.width, box.height);
    }
    return tokens;
}
function axisStarts(length, size, overlap) {
    if (length <= size)
        return { starts: [0], overlaps: [] };
    const step = size - overlap;
    if (step <= 0)
        return null;
    const starts = [];
    for (let start = 0; start + size < length; start += step) {
        starts.push(start);
    }
    const finalStart = length - size;
    if (starts.at(-1) !== finalStart)
        starts.push(finalStart);
    const overlaps = [];
    for (let index = 1; index < starts.length; index += 1) {
        overlaps.push(starts[index - 1] + size - starts[index]);
    }
    return { starts, overlaps };
}
export function auditCoverage(width, height, rectangles) {
    assertPositiveInteger('width', width);
    assertPositiveInteger('height', height);
    const xs = [...new Set([0, width, ...rectangles.flatMap((rect) => [rect.left, rect.left + rect.width])])]
        .sort((a, b) => a - b);
    const ys = [...new Set([0, height, ...rectangles.flatMap((rect) => [rect.top, rect.top + rect.height])])]
        .sort((a, b) => a - b);
    const xIndex = new Map(xs.map((value, index) => [value, index]));
    const yIndex = new Map(ys.map((value, index) => [value, index]));
    const stride = ys.length + 1;
    const diff = new Int32Array((xs.length + 1) * stride);
    for (const rect of rectangles) {
        if (rect.width <= 0 || rect.height <= 0 || rect.left < 0 || rect.top < 0 ||
            rect.left + rect.width > width || rect.top + rect.height > height) {
            throw new RangeError('tile rectangle falls outside image bounds');
        }
        const x0 = xIndex.get(rect.left);
        const x1 = xIndex.get(rect.left + rect.width);
        const y0 = yIndex.get(rect.top);
        const y1 = yIndex.get(rect.top + rect.height);
        if (x0 === undefined || x1 === undefined || y0 === undefined || y1 === undefined) {
            throw new Error('coverage grid construction failed');
        }
        diff[x0 * stride + y0] += 1;
        diff[x1 * stride + y0] -= 1;
        diff[x0 * stride + y1] -= 1;
        diff[x1 * stride + y1] += 1;
    }
    let coveredPixels = 0;
    let duplicatedPixels = 0;
    let maxCoverageDepth = 0;
    for (let xi = 0; xi < xs.length - 1; xi += 1) {
        for (let yi = 0; yi < ys.length - 1; yi += 1) {
            const index = xi * stride + yi;
            const above = yi > 0 ? diff[index - 1] : 0;
            const left = xi > 0 ? diff[index - stride] : 0;
            const diagonal = xi > 0 && yi > 0 ? diff[index - stride - 1] : 0;
            const depth = diff[index] += above + left - diagonal;
            const area = (xs[xi + 1] - xs[xi]) * (ys[yi + 1] - ys[yi]);
            if (depth > 0)
                coveredPixels += area;
            if (depth > 1)
                duplicatedPixels += area;
            maxCoverageDepth = Math.max(maxCoverageDepth, depth);
        }
    }
    const totalPixels = width * height;
    const uncoveredPixels = totalPixels - coveredPixels;
    return {
        totalPixels,
        coveredPixels,
        uncoveredPixels,
        duplicatedPixels,
        coverageRatio: coveredPixels / totalPixels,
        duplicatedRatio: duplicatedPixels / totalPixels,
        maxCoverageDepth,
    };
}
/** Rank candidates: fewest tokens, then fewest images, then the squarer shape. */
function ranksBefore(left, right) {
    const leftRank = [left.totalImageTokens, left.imageCount, Math.abs(left.columns - left.rows), left.columns, left.rows];
    const rightRank = [right.totalImageTokens, right.imageCount, Math.abs(right.columns - right.rows), right.columns, right.rows];
    for (let index = 0; index < leftRank.length; index += 1) {
        if (leftRank[index] !== rightRank[index])
            return leftRank[index] < rightRank[index];
    }
    return false;
}
function singleTilePlan(width, height) {
    const tile = {
        id: 'R01C01',
        row: 0,
        column: 0,
        left: 0,
        top: 0,
        width,
        height,
        role: 'source',
    };
    const tokens = deliveredImageTokens(width, height);
    return {
        mode: 'single',
        fallbackReason: 'source-below-minimum',
        width,
        height,
        tileWidth: width,
        tileHeight: height,
        overlapX: 0,
        overlapY: 0,
        rows: 1,
        columns: 1,
        tokensPerTile: tokens,
        totalImageTokens: tokens,
        tiles: [tile],
        audit: auditCoverage(width, height, [tile]),
    };
}
/**
 * Plan coverage tiles that the DeepSeek-V4.1-Flash preprocessing leaves untouched, choosing the
 * shape with the fewest total vision tokens.
 *
 * Every side is a multiple of 42 px, so the 14-px patch alignment and the 3 x 3 patch pooling are
 * exact; every tile is at least 544 x 544 px in area, so the provider never upscales it; and every
 * tile stays inside the 1024-token cap, so the provider never shrinks it.
 */
export function planTiles(width, height, options = {}) {
    assertPositiveInteger('width', width);
    assertPositiveInteger('height', height);
    const overlapRatio = options.overlapRatio ?? DEFAULT_OVERLAP_RATIO;
    const minOverlapPixels = options.minOverlapPixels ?? DEFAULT_MIN_OVERLAP_PIXELS;
    const maxTotalTiles = options.maxTotalTiles ?? DEFAULT_MAX_TOTAL_TILES;
    const maxTileAspectRatio = options.maxTileAspectRatio ?? DEFAULT_MAX_TILE_ASPECT_RATIO;
    if (!Number.isFinite(overlapRatio) || overlapRatio < 0 || overlapRatio >= 0.5) {
        throw new RangeError('overlapRatio must be in [0, 0.5)');
    }
    assertPositiveInteger('minOverlapPixels', minOverlapPixels);
    assertPositiveInteger('maxTotalTiles', maxTotalTiles);
    assertPositiveInteger('maxTileAspectRatio', maxTileAspectRatio);
    let geometric = 0;
    let afterAspect = 0;
    let afterSeam = 0;
    let scored = 0;
    let best;
    const maxColumns = Math.min(MAX_CELLS_PER_SIDE, Math.floor(width / TOKEN_CELL_PIXELS));
    const maxRows = Math.min(MAX_CELLS_PER_SIDE, Math.floor(height / TOKEN_CELL_PIXELS));
    for (let columns = 1; columns <= maxColumns; columns += 1) {
        const tileWidth = columns * TOKEN_CELL_PIXELS;
        for (let rows = 1; rows <= maxRows; rows += 1) {
            const tileHeight = rows * TOKEN_CELL_PIXELS;
            if (!tileSurvivesPreprocessing(tileWidth, tileHeight))
                continue;
            geometric += 1;
            if (Math.max(tileWidth, tileHeight) / Math.min(tileWidth, tileHeight) > maxTileAspectRatio)
                continue;
            afterAspect += 1;
            const overlapX = tileWidth >= width
                ? 0
                : alignToTokenCell(Math.max(minOverlapPixels, Math.round(overlapRatio * tileWidth)));
            const overlapY = tileHeight >= height
                ? 0
                : alignToTokenCell(Math.max(minOverlapPixels, Math.round(overlapRatio * tileHeight)));
            if (overlapX >= tileWidth || overlapY >= tileHeight)
                continue;
            const xAxis = axisStarts(width, tileWidth, overlapX);
            const yAxis = axisStarts(height, tileHeight, overlapY);
            if (xAxis === null || yAxis === null)
                continue;
            afterSeam += 1;
            const imageCount = xAxis.starts.length * yAxis.starts.length;
            if (imageCount > maxTotalTiles)
                continue;
            scored += 1;
            const tokensPerTile = tileTokenCount(tileWidth, tileHeight);
            const candidate = {
                columns,
                rows,
                tileWidth,
                tileHeight,
                overlapX,
                overlapY,
                xStarts: xAxis.starts,
                yStarts: yAxis.starts,
                imageCount,
                tokensPerTile,
                totalImageTokens: imageCount * tokensPerTile,
            };
            if (best === undefined || ranksBefore(candidate, best))
                best = candidate;
        }
    }
    if (best === undefined) {
        if (geometric > 0 && afterAspect === 0) {
            throw new RangeError(`no 42 px-aligned tile fits maxTileAspectRatio=${maxTileAspectRatio} for a ${width}x${height} image`);
        }
        if (geometric > 0 && afterSeam === 0) {
            throw new RangeError(`minOverlapPixels=${minOverlapPixels} and overlapRatio=${overlapRatio} leave no seam for a 42 px-aligned tile in a ${width}x${height} image`);
        }
        if (geometric > 0) {
            throw new RangeError(`${width}x${height} needs more than maxTotalTiles=${maxTotalTiles} tiles at the smallest legal tile size`);
        }
        if (Math.max(width, height) > MAX_TILE_SIDE) {
            throw new RangeError(`${width}x${height} cannot be tiled at 42 px cells and exceeds the ${MAX_TILE_SIDE} px request limit`);
        }
        const delivered = deliveredImageTokens(width, height);
        if (delivered > MAX_IMAGE_TOKENS) {
            throw new RangeError(`${width}x${height} cannot be tiled at 42 px cells and costs ${delivered} vision tokens as one image, above the ${MAX_IMAGE_TOKENS} cap`);
        }
        return singleTilePlan(width, height);
    }
    const columnDigits = Math.max(2, String(best.xStarts.length).length);
    const rowDigits = Math.max(2, String(best.yStarts.length).length);
    const tiles = [];
    for (let row = 0; row < best.yStarts.length; row += 1) {
        for (let column = 0; column < best.xStarts.length; column += 1) {
            tiles.push({
                id: `R${String(row + 1).padStart(rowDigits, '0')}C${String(column + 1).padStart(columnDigits, '0')}`,
                row,
                column,
                left: best.xStarts[column],
                top: best.yStarts[row],
                width: best.tileWidth,
                height: best.tileHeight,
                role: 'coverage',
            });
        }
    }
    const audit = auditCoverage(width, height, tiles);
    if (audit.uncoveredPixels !== 0) {
        throw new Error(`tile plan left ${audit.uncoveredPixels} pixels uncovered`);
    }
    return {
        mode: 'tiled',
        width,
        height,
        tileWidth: best.tileWidth,
        tileHeight: best.tileHeight,
        overlapX: best.xStarts.length > 1 ? best.overlapX : 0,
        overlapY: best.yStarts.length > 1 ? best.overlapY : 0,
        rows: best.yStarts.length,
        columns: best.xStarts.length,
        tokensPerTile: best.tokensPerTile,
        totalImageTokens: best.totalImageTokens,
        tiles,
        audit,
    };
}
//# sourceMappingURL=planner.js.map