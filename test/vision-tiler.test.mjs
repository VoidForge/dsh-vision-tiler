import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Jimp, JimpMime } from 'jimp';
import { isJsonValue } from '@deepseek-ai/dsh-util-values';
import { Config, apply as applyPlugin } from '../lib/index.js';
import { applyOrientation, RasterImage } from '../lib/core/image-codec.js';
import {
  auditCoverage,
  planTiles,
  prepareImageBatch,
  tileSurvivesPreprocessing,
} from '../lib/core/index.js';

async function solidPng(width, height, color = 0xffffffff) {
  return new Jimp({ width, height, color }).getBuffer(JimpMime.png, { compressionLevel: 9 });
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

const WEBP_16_BY_12 = Buffer.from(
  'UklGRjYAAABXRUJQVlA4ICoAAACwAQCdASoQAAwAAgA0JaACdLoABGaAAP7udn/3BmfV2OH9zY5xbIYAAAA=',
  'base64',
);

test('planner covers every source pixel and overlaps internal seams', () => {
  const plan = planTiles(5000, 3200);
  assert.equal(plan.mode, 'tiled');
  assert.equal(plan.audit.coverageRatio, 1);
  assert.equal(plan.audit.uncoveredPixels, 0);
  assert.ok(plan.audit.duplicatedPixels > 0);
  assert.ok(plan.tiles.every((tile) => tileSurvivesPreprocessing(tile.width, tile.height)));
  assert.equal(plan.tiles[0].id, 'R01C01');
  assert.equal(plan.tiles.at(-1).left + plan.tiles.at(-1).width, 5000);
  assert.equal(plan.tiles.at(-1).top + plan.tiles.at(-1).height, 3200);
});

test('a source below the lossless tile floor is sent whole', () => {
  const plan = planTiles(300, 200);
  assert.equal(plan.mode, 'single');
  assert.equal(plan.fallbackReason, 'source-below-minimum');
  assert.equal(plan.tiles.length, 1);
  assert.deepEqual(plan.tiles[0], {
    id: 'R01C01',
    row: 0,
    column: 0,
    left: 0,
    top: 0,
    width: 300,
    height: 200,
    role: 'source',
  });
  assert.equal(plan.audit.coverageRatio, 1);
  assert.equal(plan.audit.duplicatedPixels, 0);
});

test('coverage audit detects a missing quadrant exactly', () => {
  const audit = auditCoverage(100, 100, [
    { left: 0, top: 0, width: 50, height: 50 },
    { left: 50, top: 0, width: 50, height: 50 },
    { left: 0, top: 50, width: 50, height: 50 },
  ]);
  assert.equal(audit.coveredPixels, 7500);
  assert.equal(audit.uncoveredPixels, 2500);
  assert.equal(audit.coverageRatio, 0.75);
});

test('planner fails closed when tile count exceeds configured safety cap', () => {
  assert.throws(
    () => planTiles(10_000, 10_000, { maxTotalTiles: 10 }),
    /maxTotalTiles=10/,
  );
});

test('image preparation makes deterministic, bounded batches', async () => {
  const source = await solidPng(5000, 3200, 0xf8f8f8ff);
  const first = await prepareImageBatch(source, { maxImagesPerBatch: 5, batchIndex: 0 });
  const second = await prepareImageBatch(source, { maxImagesPerBatch: 5, batchIndex: 1 });

  assert.equal(first.imageSetId, second.imageSetId);
  assert.equal(first.plan.audit.coverageRatio, 1);
  assert.equal(first.images.length, 5);
  assert.equal(first.images[0].kind, 'overview');
  assert.deepEqual(first.remainingBatchIndices, [1, 2]);
  assert.deepEqual(second.remainingBatchIndices, [2]);
  assert.equal(new Set([...first.tileIds, ...second.tileIds]).size, 8);

  for (const image of first.images) {
    const decoded = await Jimp.read(image.data);
    assert.equal(image.width, decoded.width);
    assert.equal(image.height, decoded.height);
    if (image.kind === 'overview') {
      assert.deepEqual([decoded.width, decoded.height], [5000, 3200]);
    } else {
      assert.equal(decoded.width, first.plan.tileWidth);
      assert.equal(decoded.height, first.plan.tileHeight);
    }
  }
});

test('a prepared batch carries only the overview and coverage tiles', async () => {
  const sourceImage = new Jimp({ width: 1200, height: 1800, color: 0xffffffff });
  sourceImage.composite(new Jimp({ width: 500, height: 350, color: 0x111111ff }), 650, 1200);
  const source = await sourceImage.getBuffer(JimpMime.png, { compressionLevel: 9 });
  const prepared = await prepareImageBatch(source, { maxImagesPerBatch: 20 });

  assert.equal(prepared.plan.audit.coverageRatio, 1);
  assert.equal(prepared.plan.audit.uncoveredPixels, 0);
  assert.equal(prepared.overviewIncluded, true);
  assert.equal(prepared.batchCount, 1);
  assert.deepEqual(
    prepared.images.map((image) => image.kind),
    ['overview', ...prepared.plan.tiles.map(() => 'tile')],
  );
  assert.equal(Object.hasOwn(prepared, 'detailTiles'), false);
  assert.equal(Object.hasOwn(prepared, 'strategy'), false);
  for (const image of prepared.images.slice(1)) {
    assert.equal(image.tile.role, 'coverage');
    assert.equal(image.width, prepared.plan.tileWidth);
    assert.equal(image.height, prepared.plan.tileHeight);
  }
});

test('WebP input is decoded through the bundled WASM path', async () => {
  const prepared = await prepareImageBatch(WEBP_16_BY_12, {});
  assert.equal(prepared.originalWidth, 16);
  assert.equal(prepared.originalHeight, 12);
  assert.equal(prepared.plan.mode, 'single');
  assert.equal(prepared.plan.audit.coverageRatio, 1);
  assert.equal(prepared.plan.audit.uncoveredPixels, 0);
  assert.equal(prepared.overviewIncluded, false);
  assert.deepEqual(prepared.images.map((image) => image.kind), ['source']);
});

test('EXIF orientation transforms preserve the expected dimensions', () => {
  const portrait = RasterImage.from(new Jimp({ width: 2, height: 3, color: 0xffffffff }));
  const rotated = applyOrientation(portrait, 6);
  assert.equal(rotated.width, 3);
  assert.equal(rotated.height, 2);
});

test('DSH plugin registers a tool that publishes image attachment blocks', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-vision-tiler-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'sample.png');
  await writeFile(path, await solidPng(900, 1200));

  let definition;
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
        definition = registry.get('segment_image');
        return () => {};
      },
    },
    attachments: {
      imageLimits: { maxImagesPerMessage: 20 },
      async saveImages(images) {
        return images.map((image, index) => ({
          attachmentId: `test-${index}`,
          mediaType: image.mediaType,
          bytes: image.data.byteLength,
          width: 768,
          height: 768,
          name: image.name,
        }));
      },
    },
  };
  applyPlugin(ctx, Config({}));
  assert.equal(definition.name, 'segment_image');

  const args = { path, batch_index: 0 };
  const value = await definition.execute(args, {
    signal: new AbortController().signal,
    deferContext() {},
  });
  const blocks = definition.output.render(args, value);
  assert.equal(isJsonValue(value), true);
  assert.equal(value.plan.mode, 'tiled');
  assert.equal(value.plan.coverageRatio, 1);
  assert.equal(value.plan.uncoveredPixels, 0);
  assert.ok(blocks.some((block) => block.type === 'image'));
  assert.equal(blocks[0].type, 'text', 'the header is the first block');
  const header = parseHeader(blocks[0].text);
  assert.equal(header.get('imageSet'), value.imageSetId);
  assert.equal(header.get('original'), `${value.original.width}x${value.original.height}`);
  assert.equal(header.get('mode'), 'tiled');
  assert.equal(Number(header.get('coverage_pct')), 100);
  assert.equal(Number(header.get('uncovered_px')), 0);
  assert.deepEqual(
    (header.get('batch') ?? '').match(/\d+/g)?.map(Number) ?? [],
    [value.batch.index + 1, value.batch.count],
  );
  assert.equal(header.get('remaining'), 'none');
  assert.equal(Number(header.get('vision_tokens')), value.batch.estimatedVisionTokens);
  assert.equal(Number(header.get('vision_token_cap')), value.batch.visionTokenCap);
  assert.doesNotMatch(blocks[0].text, /[\u4e00-\u9fff]/);
});
