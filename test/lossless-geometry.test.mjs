import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Jimp, JimpMime } from 'jimp';
import { isJsonValue } from '@deepseek-ai/dsh-util-values';
import { deepSeekImageTokens, deepSeekRequestImageDimensions } from '@deepseek-ai/dsh-llm-deepseek';
import { Config, apply as applyPlugin } from '../lib/index.js';
import { providerVisionTokens, resolveOverviewTarget } from '../lib/vision-accounting.js';
import {
  DEFAULT_MAX_TILE_ASPECT_RATIO,
  DEFAULT_MIN_OVERLAP_PIXELS,
  DEFAULT_OVERLAP_RATIO,
  MAX_IMAGE_TOKENS,
  MAX_TILE_SIDE,
  MIN_TILE_PIXELS,
  TOKEN_CELL_PIXELS,
  alignToTokenCell,
  auditCoverage,
  deliveredImageTokens,
  planTiles,
  prepareImageBatch,
  tileSurvivesPreprocessing,
  tileTokenCount,
} from '../lib/core/index.js';

/** Cells that still fit the per-side request limit. */
const MAX_CELLS_PER_SIDE = Math.floor(MAX_TILE_SIDE / TOKEN_CELL_PIXELS);

async function solidPng(width, height, color = 0xffffffff) {
  return new Jimp({ width, height, color }).getBuffer(JimpMime.png, { compressionLevel: 9 });
}

/**
 * Assert that one image reaches DeepSeek at its own size and is priced by the provider.
 * @returns The provider token count.
 */
function assertLossless(label, width, height) {
  assert.equal(width % TOKEN_CELL_PIXELS, 0, `${label} width ${width} is not a multiple of 42`);
  assert.equal(height % TOKEN_CELL_PIXELS, 0, `${label} height ${height} is not a multiple of 42`);
  assert.ok(width * height >= MIN_TILE_PIXELS, `${label} ${width}x${height} is below the 544x544 area floor`);
  assert.ok(Math.max(width, height) <= MAX_TILE_SIDE, `${label} ${width}x${height} exceeds the ${MAX_TILE_SIDE} px side limit`);
  assert.equal(tileSurvivesPreprocessing(width, height), true, `${label} ${width}x${height} is not lossless`);
  const tokens = tileTokenCount(width, height);
  assert.ok(tokens <= MAX_IMAGE_TOKENS, `${label} ${width}x${height} costs ${tokens} tokens`);
  assert.equal(deepSeekImageTokens(width, height), tokens, `${label} is priced ${tokens} by the tiler`);
  assert.deepEqual(
    deepSeekRequestImageDimensions(width, height),
    { width, height },
    `${label} would be projected before the model sees it`,
  );
  return tokens;
}

/** Tiles one axis at the given size and overlap: the last tile ends flush with the source. */
function axisTileCount(length, size, overlap) {
  if (length <= size) return 1;
  return Math.ceil((length - size) / (size - overlap)) + 1;
}

/** The overlap the planner assigns one axis: none when the tile spans the axis, else the aligned ratio. */
function axisOverlap(length, size, ratio, minOverlapPixels) {
  if (size >= length) return 0;
  return alignToTokenCell(Math.max(minOverlapPixels, Math.round(ratio * size)));
}

/**
 * Enumerate every legal shape independently of the planner and rank it by the documented order:
 * total tokens, image count, |columns - rows|, columns, rows.
 */
function enumerateShape(width, height, options = {}) {
  const ratio = options.overlapRatio ?? DEFAULT_OVERLAP_RATIO;
  const minOverlapPixels = options.minOverlapPixels ?? DEFAULT_MIN_OVERLAP_PIXELS;
  const maxTotalTiles = options.maxTotalTiles ?? 256;
  const maxTileAspectRatio = options.maxTileAspectRatio ?? DEFAULT_MAX_TILE_ASPECT_RATIO;
  const maxColumns = Math.min(MAX_CELLS_PER_SIDE, Math.floor(width / TOKEN_CELL_PIXELS));
  const maxRows = Math.min(MAX_CELLS_PER_SIDE, Math.floor(height / TOKEN_CELL_PIXELS));
  let best;
  let fewestTokens = Number.POSITIVE_INFINITY;

  for (let columns = 1; columns <= maxColumns; columns += 1) {
    const tileWidth = columns * TOKEN_CELL_PIXELS;
    for (let rows = 1; rows <= maxRows; rows += 1) {
      const tileHeight = rows * TOKEN_CELL_PIXELS;
      if (!tileSurvivesPreprocessing(tileWidth, tileHeight)) continue;
      if (Math.max(tileWidth, tileHeight) / Math.min(tileWidth, tileHeight) > maxTileAspectRatio) continue;
      const overlapX = axisOverlap(width, tileWidth, ratio, minOverlapPixels);
      const overlapY = axisOverlap(height, tileHeight, ratio, minOverlapPixels);
      if (overlapX >= tileWidth || overlapY >= tileHeight) continue;
      const across = axisTileCount(width, tileWidth, overlapX);
      const down = axisTileCount(height, tileHeight, overlapY);
      if (across * down > maxTotalTiles) continue;
      const tokensPerTile = tileTokenCount(tileWidth, tileHeight);
      const candidate = {
        columns: across,
        rows: down,
        tileWidth,
        tileHeight,
        imageCount: across * down,
        tokensPerTile,
        totalImageTokens: across * down * tokensPerTile,
      };
      fewestTokens = Math.min(fewestTokens, candidate.totalImageTokens);
      if (best !== undefined && !ranksFirst(candidate, best)) continue;
      best = candidate;
    }
  }
  return { best, fewestTokens };
}

/** Whether the left candidate wins the documented tie-break chain. */
function ranksFirst(left, right) {
  const leftRank = [left.totalImageTokens, left.imageCount, Math.abs(left.columns - left.rows), left.columns, left.rows];
  const rightRank = [right.totalImageTokens, right.imageCount, Math.abs(right.columns - right.rows), right.columns, right.rows];
  for (let index = 0; index < leftRank.length; index += 1) {
    if (leftRank[index] !== rightRank[index]) return leftRank[index] < rightRank[index];
  }
  return false;
}

function uniqueStarts(tiles, axis) {
  return [...new Set(tiles.map((tile) => tile[axis]))].sort((left, right) => left - right);
}

function mount(config = {}) {
  const state = { definition: undefined };
  const ctx = {
    fiber: { role: 'test-fiber' },
    effect(execute) {
      const dispose = execute();
      return typeof dispose === 'function' ? dispose : () => {};
    },
    inject(services, callback) {
      callback({
        settings: { configure: () => () => {} },
        effect(execute) {
          const dispose = execute();
          return typeof dispose === 'function' ? dispose : () => {};
        },
      });
    },
    tools: {
      include(registry) {
        state.definition = registry.get('segment_image');
        return () => {};
      },
    },
    attachments: {
      imageLimits: { maxImagesPerMessage: 20 },
      async saveImages(images) {
        const refs = [];
        for (const [index, image] of images.entries()) {
          const decoded = await Jimp.read(image.data);
          refs.push({
            attachmentId: `test-${index}`,
            mediaType: image.mediaType,
            bytes: image.data.byteLength,
            width: decoded.width,
            height: decoded.height,
            name: image.name,
          });
        }
        return refs;
      },
    },
  };
  applyPlugin(ctx, Config(config));
  assert.ok(state.definition, 'segment_image was registered');
  return state;
}

function executionContext() {
  return { signal: new AbortController().signal, deferContext() {} };
}

/** The text blocks a result renders, in order. */
function renderedText(blocks) {
  return blocks.filter((block) => block.type === 'text').map((block) => block.text);
}

/** Parse a header block into its key=value tokens. */
function parseHeader(text) {
  const pairs = new Map();
  for (const line of text.split('\n')) {
    for (const token of line.trim().split(/\s+/)) {
      const separator = token.indexOf('=');
      if (separator > 0) pairs.set(token.slice(0, separator), token.slice(separator + 1));
    }
  }
  return pairs;
}

/** The integers a header value states, whatever separator the value uses. */
function numbersIn(value) {
  return (value ?? '').match(/\d+/g)?.map(Number) ?? [];
}

/** The zero-based indices a remaining value lists; the documented empty marker reads none. */
function parseRemaining(value) {
  if (value === undefined) return undefined;
  if (value === 'none') return [];
  return value.split(/\D+/).filter(Boolean).map(Number);
}

/** Assert the batch line against the result's batch fields: the 1-based index and the count. */
function assertBatchLine(header, value) {
  assert.deepEqual(numbersIn(header.get('batch')), [value.batch.index + 1, value.batch.count]);
  const remaining = header.get('remaining');
  assert.notEqual(remaining, undefined, 'the header states remaining');
  if (value.batch.remainingIndices.length === 0) {
    assert.equal(remaining, 'none');
  } else {
    assert.deepEqual(parseRemaining(remaining), value.batch.remainingIndices);
  }
}

/** Matches Chinese characters the old result prose carried. */
const CJK = /[\u4e00-\u9fff]/;

/**
 * Assert that the text block immediately before every rendered image names it, and that a BASE
 * label carries the inclusive source bounds of the tile it names.
 */
function assertLabelsMatchImages(blocks, images) {
  const rendered = blocks.filter((block) => block.type === 'image');
  assert.equal(rendered.length, images.length, 'every result image is attached once');
  for (const block of rendered) {
    const index = blocks.indexOf(block);
    const label = blocks[index - 1];
    const name = block.attachment.name;
    assert.equal(label?.type, 'text', `the image ${name} has its own label block`);

    const stored = images.find((image) => image.attachment.name === name);
    assert.ok(stored, `the image ${name} is one of the result images`);
    if (stored.kind === 'tile') {
      const match = /^BASE (\S+)\s+.*?\bx=(\d+)\.\.(\d+)\s+y=(\d+)\.\.(\d+)/.exec(label.text);
      assert.ok(match, `the label for ${name} is a BASE line, got ${label.text}`);
      assert.equal(match[1], stored.tile.id);
      assert.deepEqual(match.slice(2).map(Number), [
        stored.tile.left,
        stored.tile.left + stored.tile.width - 1,
        stored.tile.top,
        stored.tile.top + stored.tile.height - 1,
      ]);
    } else {
      const match = /^(OVERVIEW|SOURCE)\s+(\S+)/.exec(label.text);
      assert.ok(match, `the label for ${name} is an OVERVIEW or SOURCE line, got ${label.text}`);
      assert.equal(match[1], stored.kind.toUpperCase());
      assert.equal(match[2], name);
    }
  }
}

test('every coverage tile a plan emits is lossless and priced by the provider', () => {
  for (const [width, height] of [[900, 1200], [2000, 2000], [5000, 3200]]) {
    const plan = planTiles(width, height);
    assert.equal(plan.mode, 'tiled', `${width}x${height}`);

    const tokensPerTile = assertLossless(`${width}x${height} tile`, plan.tileWidth, plan.tileHeight);
    assert.equal(plan.tokensPerTile, tokensPerTile);
    assert.equal(plan.totalImageTokens, plan.tokensPerTile * plan.tiles.length);
    assert.equal(plan.tiles.length, plan.columns * plan.rows);

    for (const tile of plan.tiles) {
      assert.equal(tile.role, 'coverage');
      assert.equal(tile.width, plan.tileWidth);
      assert.equal(tile.height, plan.tileHeight);
      const tokens = assertLossless(`${width}x${height} ${tile.id}`, tile.width, tile.height);
      assert.equal(tokens, deepSeekImageTokens(tile.width, tile.height));
    }
  }
});

test('every tile a prepared batch emits is lossless and priced by the provider', async () => {
  const batch = await prepareImageBatch(await solidPng(5000, 3200), {
    maxImagesPerBatch: 7,
    batchIndex: 0,
  });

  assert.equal(batch.images[0].kind, 'overview');
  assert.equal(batch.images.some((image) => image.kind === 'detail'), false);
  const coverage = batch.images.filter((image) => image.kind === 'tile');
  assert.ok(coverage.length > 0);
  for (const image of coverage) {
    assert.equal(image.width, image.tile.width, image.name);
    assert.equal(image.height, image.tile.height, image.name);
    assertLossless(image.name, image.width, image.height);
    assert.equal(deepSeekImageTokens(image.width, image.height), batch.plan.tokensPerTile, image.name);
  }
});

test('a batch holds the overview plus exactly its share of the coverage tiles', async () => {
  const source = await solidPng(2000, 2000);
  const plan = planTiles(2000, 2000);
  assert.equal(plan.tiles.length, 4);

  const split = await prepareImageBatch(source, { maxImagesPerBatch: 2, batchIndex: 0 });
  assert.equal(split.overviewIncluded, true);
  assert.equal(split.batchCount, plan.tiles.length);
  assert.equal(split.images[0].kind, 'overview');
  assert.equal(split.tileIds.length, 1);
  assert.equal(split.images.length, split.tileIds.length + 1);
  assert.deepEqual(split.remainingBatchIndices, [1, 2, 3]);

  const seen = [];
  for (let batchIndex = 0; batchIndex < split.batchCount; batchIndex += 1) {
    const batch = await prepareImageBatch(source, { maxImagesPerBatch: 2, batchIndex });
    assert.equal(batch.overviewIncluded, true, 'batch ' + batchIndex);
    assert.equal(batch.images.length, batch.tileIds.length + 1, 'batch ' + batchIndex);
    assert.equal(batch.images[0].kind, 'overview', 'batch ' + batchIndex);
    assert.deepEqual(
      batch.images.slice(1).map((image) => image.kind),
      batch.tileIds.map(() => 'tile'),
      'batch ' + batchIndex,
    );
    seen.push(...batch.tileIds);
  }
  assert.deepEqual(seen, plan.tiles.map((tile) => tile.id));

  const whole = await prepareImageBatch(source, { maxImagesPerBatch: 20, batchIndex: 0 });
  assert.equal(whole.batchCount, 1);
  assert.equal(whole.overviewIncluded, true);
  assert.equal(whole.images.length, plan.tiles.length + 1);
  assert.deepEqual(whole.tileIds, plan.tiles.map((tile) => tile.id));
  assert.equal(whole.remainingBatchIndices.length, 0);

  const noOverview = await prepareImageBatch(source, {
    maxImagesPerBatch: 20,
    batchIndex: 0,
    includeOverview: false,
  });
  assert.equal(noOverview.overviewIncluded, false);
  assert.equal(noOverview.images.length, plan.tiles.length);
  assert.ok(noOverview.images.every((image) => image.kind === 'tile'));

  for (const batch of [split, whole]) {
    const overview = batch.images.find((image) => image.kind === 'overview');
    assert.ok(overview);
    assert.deepEqual([overview.width, overview.height], [2000, 2000], 'no resolver keeps the source size');
    assert.equal(batch.images.filter((image) => image.kind === 'tile').length, batch.tileIds.length);
    assert.equal(batch.images.some((image) => image.kind === 'detail'), false);
  }
});

test('the overview is the untiled request size, and omitting the resolver keeps the source size', async () => {
  const large = await prepareImageBatch(await solidPng(4000, 3000), { overviewTarget: resolveOverviewTarget });
  const overview = large.images[0];
  assert.equal(overview.kind, 'overview');
  assert.deepEqual(resolveOverviewTarget(4000, 3000), { width: 1512, height: 1134 });
  assert.deepEqual([overview.width, overview.height], [1512, 1134]);
  assert.equal(providerVisionTokens(overview.width, overview.height), 1001);
  assert.equal(providerVisionTokens(4000, 3000), 1001);
  assert.equal(deepSeekImageTokens(overview.width, overview.height), 1001);

  assert.equal(large.plan.mode, 'tiled');
  assert.equal(large.plan.tileWidth, 2142);
  assert.equal(large.plan.tileHeight, 672);
  assert.equal(large.plan.tiles.length, 10);
  assert.equal(large.plan.totalImageTokens, 8340);

  const unresolved = await prepareImageBatch(await solidPng(900, 1200), {});
  assert.equal(unresolved.images[0].kind, 'overview');
  assert.deepEqual([unresolved.images[0].width, unresolved.images[0].height], [900, 1200]);
  assert.deepEqual(resolveOverviewTarget(900, 1200), { width: 900, height: 1200 });
});

test('tileTokenCount and deliveredImageTokens agree with the provider on every accepted shape', () => {
  let accepted = 0;
  for (let cellsWide = 1; cellsWide <= 40; cellsWide += 1) {
    for (let cellsHigh = 1; cellsHigh <= 40; cellsHigh += 1) {
      const width = cellsWide * TOKEN_CELL_PIXELS;
      const height = cellsHigh * TOKEN_CELL_PIXELS;
      if (!tileSurvivesPreprocessing(width, height)) continue;
      accepted += 1;
      const tokens = tileTokenCount(width, height);
      assert.ok(tokens <= MAX_IMAGE_TOKENS, `${width}x${height} costs ${tokens} tokens`);
      assert.equal(deepSeekImageTokens(width, height), tokens, `${width}x${height}`);
      assert.equal(deliveredImageTokens(width, height), tokens, `${width}x${height}`);
      assert.deepEqual(deepSeekRequestImageDimensions(width, height), { width, height }, `${width}x${height}`);
    }
  }
  assert.ok(accepted >= 500, `only ${accepted} shapes were accepted`);
});

test('the area floor, the 14 px rounding and the token cap agree with the provider', () => {
  assert.equal(MIN_TILE_PIXELS, 544 * 544, 'the area floor is 544x544 px');
  assert.equal(alignToTokenCell(544), 546, '544 px align to the next 42 px cell');

  // Both sides of the area floor: 504x504 is 254016 px, 546x546 is 298116 px.
  assert.equal(tileSurvivesPreprocessing(504, 504), false);
  assert.equal(tileSurvivesPreprocessing(546, 546), true);
  assert.equal(deepSeekImageTokens(504, 504), 184);
  assert.equal(deliveredImageTokens(504, 504), 184);
  assert.equal(deepSeekImageTokens(546, 546), 184);
  assert.equal(deliveredImageTokens(546, 546), 184);
  assert.equal(tileTokenCount(546, 546), 184);
  for (const [width, height] of [[420, 420], [504, 504], [555, 555], [560, 560], [42, 588], [588, 42]]) {
    assert.equal(deliveredImageTokens(width, height), deepSeekImageTokens(width, height), `${width}x${height}`);
  }

  // The 14 px patch grid: an unaligned side is padded up to the next patch.
  assert.equal(deepSeekImageTokens(560, 560), 212);
  assert.equal(deliveredImageTokens(555, 555), 212);
  assert.throws(() => tileTokenCount(560, 560), RangeError, '560 px is 40 patches but not 42 px cells');

  // The 1024 token cap: 3024x588 is the largest shape that still costs exactly 1024 tokens.
  assert.equal(MAX_IMAGE_TOKENS, 1024);
  assert.equal(tileSurvivesPreprocessing(3024, 588), true);
  assert.equal(tileTokenCount(3024, 588), MAX_IMAGE_TOKENS);
  assert.equal(deepSeekImageTokens(3024, 588), MAX_IMAGE_TOKENS);
  assert.equal(deliveredImageTokens(3024, 588), MAX_IMAGE_TOKENS);
  assert.equal(tileSurvivesPreprocessing(3066, 588), false);
  assert.equal(tileTokenCount(3066, 588), 1038);
  assert.equal(deliveredImageTokens(3066, 588), 1038);
  assert.ok(deepSeekImageTokens(3066, 588) <= MAX_IMAGE_TOKENS);
});

test('deliveredImageTokens counts a shrunk image above the cap while the provider prices it at the cap', () => {
  assert.equal(deepSeekImageTokens(1, 4096), MAX_IMAGE_TOKENS);
  assert.ok(deliveredImageTokens(1, 4096) > MAX_IMAGE_TOKENS);
  assert.equal(deliveredImageTokens(1, 4096), 1660);

  assert.throws(
    () => planTiles(1, 4096),
    (error) => error instanceof RangeError && /above the 1024 cap/.test(error.message),
  );
});

test('a plan covers every source pixel and every seam keeps the configured overlap', () => {
  const cases = [
    [5000, 3200, {}],
    [2000, 2000, { overlapRatio: 0.3 }],
    [900, 1200, { overlapRatio: 0.05 }],
    [4200, 2800, { overlapRatio: 0.15 }],
    [5000, 1200, { maxTileAspectRatio: 1 }],
    [588, 5000, {}],
    [5000, 588, {}],
  ];

  for (const [width, height, options] of cases) {
    const plan = planTiles(width, height, options);
    const label = `${width}x${height} ${JSON.stringify(options)}`;
    assert.equal(plan.mode, 'tiled', label);
    assert.equal(plan.audit.uncoveredPixels, 0, label);
    assert.equal(plan.audit.coverageRatio, 1, label);
    assert.deepEqual(plan.audit, auditCoverage(width, height, plan.tiles), label);

    const ratio = options.overlapRatio ?? DEFAULT_OVERLAP_RATIO;
    const minOverlapPixels = options.minOverlapPixels ?? DEFAULT_MIN_OVERLAP_PIXELS;
    const columns = uniqueStarts(plan.tiles, 'left');
    const rows = uniqueStarts(plan.tiles, 'top');

    if (columns.length > 1) {
      const expected = alignToTokenCell(Math.max(
        minOverlapPixels,
        Math.round(ratio * plan.tileWidth),
      ));
      assert.ok(expected > 0, label);
      assert.equal(plan.overlapX, expected, label);
      for (let index = 1; index < columns.length; index += 1) {
        const actual = columns[index - 1] + plan.tileWidth - columns[index];
        assert.ok(actual >= expected, `${label} seam ${index} overlaps ${actual} px, expected at least ${expected}`);
      }
    } else {
      assert.equal(plan.overlapX, 0, `${label} reports no overlap on a single-tile x axis`);
    }

    if (rows.length > 1) {
      const expected = alignToTokenCell(Math.max(
        minOverlapPixels,
        Math.round(ratio * plan.tileHeight),
      ));
      assert.ok(expected > 0, label);
      assert.equal(plan.overlapY, expected, label);
      for (let index = 1; index < rows.length; index += 1) {
        const actual = rows[index - 1] + plan.tileHeight - rows[index];
        assert.ok(actual >= expected, `${label} seam ${index} overlaps ${actual} px, expected at least ${expected}`);
      }
    } else {
      assert.equal(plan.overlapY, 0, `${label} reports no overlap on a single-tile y axis`);
    }
  }
});

test('two identical calls return the same plan and no enumerated shape beats it', () => {
  const cases = [
    [900, 1200, {}],
    [2000, 2000, {}],
    [5000, 3200, {}],
    [5000, 1200, { maxTileAspectRatio: 1 }],
    [900, 1200, { overlapRatio: 0.3, minOverlapPixels: 1 }],
    [3000, 200, { maxTileAspectRatio: 16 }],
  ];

  for (const [width, height, options] of cases) {
    const label = `${width}x${height} ${JSON.stringify(options)}`;
    const first = planTiles(width, height, options);
    const second = planTiles(width, height, options);
    assert.deepEqual(second, first, label);

    const { best, fewestTokens } = enumerateShape(width, height, options);
    assert.ok(best, `the enumeration found no legal shape for ${label}`);
    assert.equal(first.mode, 'tiled', label);
    assert.ok(
      first.totalImageTokens <= fewestTokens,
      `${label} costs ${first.totalImageTokens} tokens, but a legal shape costs ${fewestTokens}`,
    );
    assert.equal(first.tileWidth, best.tileWidth, `${label} tile width`);
    assert.equal(first.tileHeight, best.tileHeight, `${label} tile height`);
    assert.equal(first.columns, best.columns, `${label} columns`);
    assert.equal(first.rows, best.rows, `${label} rows`);
    assert.equal(first.tokensPerTile, best.tokensPerTile, `${label} tokens per tile`);
    assert.equal(first.totalImageTokens, best.totalImageTokens, `${label} total tokens`);
    assert.equal(first.tiles.length, best.imageCount, label);
  }
});

test('a source below the lossless tile floor is sent whole with reason=source-below-minimum', async (t) => {
  const plan = planTiles(300, 200);
  assert.equal(plan.mode, 'single');
  assert.equal(plan.fallbackReason, 'source-below-minimum');
  assert.equal(plan.rows, 1);
  assert.equal(plan.columns, 1);
  assert.equal(plan.overlapX, 0);
  assert.equal(plan.overlapY, 0);
  assert.equal(plan.tokensPerTile, deliveredImageTokens(300, 200));
  assert.deepEqual(plan.tiles, [{
    id: 'R01C01', row: 0, column: 0, left: 0, top: 0, width: 300, height: 200, role: 'source',
  }]);

  const source = await solidPng(300, 200);
  const prepared = await prepareImageBatch(source, {});
  assert.equal(prepared.overviewIncluded, false);
  assert.equal(prepared.images.length, 1);
  assert.equal(prepared.images[0].kind, 'source');
  assert.deepEqual([prepared.images[0].width, prepared.images[0].height], [300, 200]);

  const directory = await mkdtemp(join(tmpdir(), 'dsh-vision-tiler-lossless-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'small.png');
  await writeFile(path, source);

  const state = mount();
  const args = { path, batch_index: 0 };
  const value = await state.definition.execute(args, executionContext());
  assert.equal(isJsonValue(value), true);
  assert.equal(value.plan.mode, 'single');
  assert.equal(value.plan.totalTiles, 1);
  assert.equal(value.images.length, 1);
  assert.equal(value.images[0].kind, 'source');

  const blocks = state.definition.output.render(args, value);
  assert.equal(blocks[0].type, 'text', 'the header is the first block');
  const header = parseHeader(blocks[0].text);
  assert.equal(header.get('imageSet'), value.imageSetId);
  assert.equal(header.get('original'), `${value.original.width}x${value.original.height}`);
  assert.equal(header.get('mode'), 'single');
  assert.equal(header.get('reason'), 'source-below-minimum');
  assertBatchLine(header, value);
  assert.equal(Number(header.get('vision_tokens')), value.batch.estimatedVisionTokens);
  assert.equal(Number(header.get('vision_token_cap')), value.batch.visionTokenCap);

  // The description says the OVERVIEW label is absent in single mode; no header key is banned.
  const text = renderedText(blocks);
  assert.doesNotMatch(text.join('\n'), /^OVERVIEW\b/m);
  assertLabelsMatchImages(blocks, value.images);
  assert.doesNotMatch(text.join('\n'), CJK);
});

test('a tiled result renders the key=value block and one label before each image', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-vision-tiler-lossless-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'tiled.png');
  await writeFile(path, await solidPng(900, 1200));

  const state = mount();
  const args = { path, batch_index: 0 };
  const value = await state.definition.execute(args, executionContext());
  assert.equal(value.plan.mode, 'tiled');
  assert.equal(Object.hasOwn(value.plan, 'fallbackReason'), false);

  const blocks = state.definition.output.render(args, value);
  assert.equal(blocks[0].type, 'text', 'the header is the first block');
  const header = parseHeader(blocks[0].text);
  assert.equal(header.get('imageSet'), value.imageSetId);
  assert.equal(header.get('original'), `${value.original.width}x${value.original.height}`);
  assert.equal(header.get('mode'), 'tiled');
  assert.equal(Number(header.get('coverage_pct')), value.plan.coverageRatio * 100);
  assert.equal(Number(header.get('uncovered_px')), value.plan.uncoveredPixels);
  assert.equal(Number(header.get('duplicated_pct')), Number((value.plan.duplicatedRatio * 100).toFixed(2)));
  assert.equal(header.get('grid'), `${value.plan.columns}x${value.plan.rows}`);
  assert.deepEqual(numbersIn(header.get('tile')), [value.plan.tileWidth, value.plan.tileHeight]);
  assert.equal(Number(header.get('overlap_x')), value.plan.overlapX);
  assert.equal(Number(header.get('overlap_y')), value.plan.overlapY);
  assertBatchLine(header, value);
  assert.equal(Number(header.get('vision_tokens')), value.batch.estimatedVisionTokens);
  assert.equal(Number(header.get('vision_token_cap')), value.batch.visionTokenCap);

  assertLabelsMatchImages(blocks, value.images);
  const text = renderedText(blocks).join('\n');
  assert.match(text, /^OVERVIEW\b/m);
  assert.match(text, /^BASE\b/m);
  assert.doesNotMatch(text, CJK);
});
