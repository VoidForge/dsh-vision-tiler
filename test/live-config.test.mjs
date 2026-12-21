import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Jimp, JimpMime } from 'jimp';
import { Config, apply as applyPlugin } from '../lib/index.js';
import { alignToTokenCell } from '../lib/core/index.js';
import { resolveOverviewTarget } from '../lib/vision-accounting.js';

const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write');

function createHost({ maxImagesPerMessage = 20, measureOverview = false } = {}) {
  const state = { definition: undefined, saveCalls: 0, saved: [] };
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
      imageLimits: { maxImagesPerMessage },
      async saveImages(images) {
        state.saveCalls += 1;
        const refs = [];
        for (const image of images) {
          let width = 100;
          let height = 100;
          if (measureOverview && image.name.endsWith('-overview.png')) {
            const decoded = await Jimp.read(image.data);
            width = decoded.width;
            height = decoded.height;
          }
          const index = state.saved.length;
          state.saved.push({ name: image.name, width, height });
          refs.push({
            attachmentId: 'test-' + index,
            mediaType: image.mediaType,
            bytes: image.data.byteLength,
            width,
            height,
            name: image.name,
          });
        }
        return refs;
      },
    },
  };
  return { ctx, state };
}

async function writePng(t, width, height, decorate) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-vision-tiler-live-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const image = new Jimp({ width, height, color: 0xffffffff });
  if (decorate) decorate(image);
  const path = join(directory, 'source.png');
  await writeFile(path, await image.getBuffer(JimpMime.png, { compressionLevel: 9 }));
  return path;
}

function executionContext() {
  return { signal: new AbortController().signal, deferContext() {} };
}

async function execute(state, path, args = {}) {
  return state.definition.execute(
    { path, batch_index: 0, ...args },
    executionContext(),
  );
}

function overviewSavedSince(state, start) {
  return state.saved
    .slice(start)
    .find((image) => image.name.endsWith('-overview.png'));
}

/** The overlap the planner assigns one axis for a ratio and a minimum, aligned to the 42 px grid. */
function expectedOverlap(ratio, minOverlapPixels, side) {
  return alignToTokenCell(Math.max(minOverlapPixels, Math.round(ratio * side)));
}

test('execute reads maxTileAspectRatio at call time', async (t) => {
  const path = await writePng(t, 5000, 1200);
  const { ctx, state } = createHost();
  const config = Config({ maxTileAspectRatio: 1 });
  applyPlugin(ctx, config);

  const square = await execute(state, path);
  assert.equal(square.plan.tileWidth, square.plan.tileHeight);
  assert.ok(square.plan.totalTiles > 1);

  config.maxTileAspectRatio[VOLATILE_WRITE](49);
  const free = await execute(state, path);
  assert.ok(free.plan.tileWidth > free.plan.tileHeight);
  assert.notEqual(free.plan.tileWidth, square.plan.tileWidth);
  assert.ok(free.plan.totalImageTokens < square.plan.totalImageTokens);
});

test('execute reads overlapRatio and minOverlapPixels at call time', async (t) => {
  const path = await writePng(t, 900, 1200);
  const { ctx, state } = createHost();
  const config = Config({ overlapRatio: 0.3, minOverlapPixels: 1 });
  applyPlugin(ctx, config);

  const wide = (await execute(state, path)).plan;
  assert.ok(wide.columns > 1);
  assert.ok(wide.rows > 1);
  assert.equal(wide.overlapX, expectedOverlap(0.3, 1, wide.tileWidth));
  assert.equal(wide.overlapY, expectedOverlap(0.3, 1, wide.tileHeight));

  config.overlapRatio[VOLATILE_WRITE](0.05);
  const narrow = (await execute(state, path)).plan;
  assert.equal(narrow.overlapX, expectedOverlap(0.05, 1, narrow.tileWidth));
  assert.equal(narrow.overlapY, expectedOverlap(0.05, 1, narrow.tileHeight));
  assert.ok(narrow.overlapX < wide.overlapX);

  config.overlapRatio[VOLATILE_WRITE](0);
  config.minOverlapPixels[VOLATILE_WRITE](252);
  const floored = (await execute(state, path)).plan;
  assert.equal(floored.overlapX, expectedOverlap(0, 252, floored.tileWidth));
  assert.equal(floored.overlapY, expectedOverlap(0, 252, floored.tileHeight));
  assert.equal(floored.overlapX, 252);
});

test('execute reads maxTotalTiles at call time', async (t) => {
  const path = await writePng(t, 5000, 3200);
  const { ctx, state } = createHost();
  const config = Config({ maxTotalTiles: 13 });
  applyPlugin(ctx, config);

  const first = await execute(state, path);
  assert.equal(first.plan.totalTiles, 12);
  assert.equal(state.saveCalls, 1);

  config.maxTotalTiles[VOLATILE_WRITE](8);
  await assert.rejects(execute(state, path), /maxTotalTiles=8/);
  assert.equal(state.saveCalls, 1);
});

test('execute reads maxImagesPerBatch at call time and clamps it to the attachment limit', async (t) => {
  const path = await writePng(t, 900, 1200);
  const { ctx, state } = createHost();
  const config = Config({ maxImagesPerBatch: 2, includeOverview: true });
  applyPlugin(ctx, config);

  assert.equal((await execute(state, path)).images.length, 2);

  config.maxImagesPerBatch[VOLATILE_WRITE](20);
  assert.equal((await execute(state, path)).images.length, 5);

  ctx.attachments.imageLimits.maxImagesPerMessage = 3;
  assert.equal((await execute(state, path)).images.length, 3);

  config.maxImagesPerBatch[VOLATILE_WRITE](2);
  assert.equal((await execute(state, path)).images.length, 2);
});

test('execute reads includeOverview at call time and sizes the overview for the untiled request', async (t) => {
  const path = await writePng(t, 1200, 1600);
  const { ctx, state } = createHost({ measureOverview: true });
  const config = Config({ includeOverview: true });
  applyPlugin(ctx, config);

  const target = resolveOverviewTarget(1200, 1600);
  assert.deepEqual(target, { width: 1134, height: 1512 });

  let start = state.saved.length;
  const first = await execute(state, path);
  assert.equal(first.images[0].kind, 'overview');
  let overview = overviewSavedSince(state, start);
  assert.ok(overview);
  assert.deepEqual([overview.width, overview.height], [target.width, target.height]);
  assert.deepEqual([overview.width, overview.height], [1134, 1512]);

  config.includeOverview[VOLATILE_WRITE](false);
  start = state.saved.length;
  const second = await execute(state, path);
  assert.equal(second.images.some((image) => image.kind === 'overview'), false);
  assert.equal(overviewSavedSince(state, start), undefined);

  config.includeOverview[VOLATILE_WRITE](true);
  start = state.saved.length;
  const third = await execute(state, path);
  assert.equal(third.images[0].kind, 'overview');
  overview = overviewSavedSince(state, start);
  assert.ok(overview);
  assert.deepEqual([overview.width, overview.height], [1134, 1512]);
});

test('a one-tile plan suppresses the overview even when includeOverview is set', async (t) => {
  const path = await writePng(t, 588, 588);
  const { ctx, state } = createHost({ measureOverview: true });
  applyPlugin(ctx, Config({ includeOverview: true }));

  const value = await execute(state, path);
  assert.equal(value.plan.mode, 'tiled');
  assert.equal(value.plan.totalTiles, 1);
  assert.equal(value.images.length, 1);
  assert.equal(value.images[0].kind, 'tile');
  assert.equal(state.saved.length, 1);
});
