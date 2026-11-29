import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Jimp, JimpMime } from 'jimp';
import { ToolArgsError } from '@deepseek-ai/dsh-tools';
import { Config, apply as applyPlugin } from '../lib/index.js';
import { alignToTokenCell } from '../lib/core/index.js';

async function imageFixture(t, {
  width,
  height,
  color = 0xffffffff,
  decorate,
  name = 'source.png',
  subdirectory,
} = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-vision-tiler-contract-'));
  t.after(() => rm(directory, { recursive: true, force: true }));

  const parent = subdirectory === undefined ? directory : join(directory, subdirectory);
  if (subdirectory !== undefined) await mkdir(parent, { recursive: true });
  const path = join(parent, name);
  const image = new Jimp({ width, height, color });
  if (decorate) decorate(image);
  await writeFile(path, await image.getBuffer(JimpMime.png, { compressionLevel: 9 }));
  return { directory, path };
}

function createHost({ workingDirectory } = {}) {
  const state = { definition: undefined, saveCalls: 0 };
  const ctx = {
    fiber: { role: 'test-fiber' },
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
      register(definition) {
        state.definition = definition;
        return () => {};
      },
    },
    attachments: {
      imageLimits: { maxImagesPerMessage: 20 },
      async saveImages(images) {
        state.saveCalls += 1;
        return images.map((image, index) => ({
          attachmentId: `test-${index}`,
          mediaType: image.mediaType,
          bytes: image.data.byteLength,
          width: 100,
          height: 100,
          name: image.name,
        }));
      },
    },
  };
  if (workingDirectory !== undefined) ctx.workingDirectory = workingDirectory;
  return { ctx, state };
}

function mount(config = {}, hostOptions = {}) {
  const { ctx, state } = createHost(hostOptions);
  applyPlugin(ctx, Config(config));
  assert.ok(state.definition, 'segment_image was registered');
  return state;
}

function executionContext(overrides = {}) {
  return { signal: new AbortController().signal, deferContext() {}, ...overrides };
}

async function mountWithEnsureSpy(t) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-vision-tiler-contract-'));
  t.after(() => rm(directory, { recursive: true, force: true }));

  const ensureCalls = [];
  const workingDirectory = {
    async ensure(agent, signal) {
      ensureCalls.push({ agent, signal });
      return directory;
    },
  };

  const state = mount({}, { workingDirectory });
  return { state, ensureCalls };
}

test('clamps a call overlap_ratio to 0..0.4 and fingerprints the clamped value', async (t) => {
  const { path } = await imageFixture(t, { width: 2000, height: 2000 });
  const state = mount({ includeOverview: false });
  const run = (overlap_ratio) => state.definition.execute(
    overlap_ratio === undefined ? { path } : { path, overlap_ratio },
    executionContext(),
  );

  const aboveMax = await run(0.9);
  const atMax = await run(0.4);
  const belowMin = await run(-1);
  const atMin = await run(0);

  assert.deepEqual(
    [aboveMax.plan.overlapX, aboveMax.plan.overlapY],
    [atMax.plan.overlapX, atMax.plan.overlapY],
  );
  assert.equal(aboveMax.imageSetId, atMax.imageSetId);

  assert.deepEqual(
    [belowMin.plan.overlapX, belowMin.plan.overlapY],
    [atMin.plan.overlapX, atMin.plan.overlapY],
  );
  assert.equal(belowMin.imageSetId, atMin.imageSetId);

  const defaultRatio = await run(0.15);
  assert.notEqual(atMax.plan.overlapX, defaultRatio.plan.overlapX);
  assert.notEqual(atMax.imageSetId, defaultRatio.imageSetId);
});

test('uses the overlapRatio setting as-is when the call omits overlap_ratio', async (t) => {
  const { path } = await imageFixture(t, { width: 2000, height: 2000 });
  const common = { includeOverview: false };
  const run = async (config, args = {}) => mount(config).definition.execute(
    { path, ...args },
    executionContext(),
  );

  const overlapOf = (plan, ratio) => alignToTokenCell(Math.max(42, Math.round(ratio * plan.tileWidth)));

  const configured = await run({ ...common, overlapRatio: 0.3 });
  assert.equal(configured.plan.overlapX, overlapOf(configured.plan, 0.3));
  assert.ok(configured.plan.overlapX > 0);

  const zero = await run({ ...common, overlapRatio: 0 });
  const explicitZero = await run(common, { overlap_ratio: 0 });
  assert.equal(zero.plan.overlapX, overlapOf(zero.plan, 0));
  assert.deepEqual(
    [zero.plan.overlapX, zero.plan.overlapY],
    [explicitZero.plan.overlapX, explicitZero.plan.overlapY],
  );
  assert.equal(zero.imageSetId, explicitZero.imageSetId);

  const fallback = await run(common);
  assert.equal(fallback.plan.overlapX, overlapOf(fallback.plan, 0.1));
  assert.notEqual(zero.plan.overlapX, fallback.plan.overlapX);

  const aboveMax = await run({ ...common, overlapRatio: 0.45 });
  const clamped = await run(common, { overlap_ratio: 0.45 });
  assert.equal(aboveMax.plan.overlapX, overlapOf(aboveMax.plan, 0.45));
  assert.equal(clamped.plan.overlapX, overlapOf(clamped.plan, 0.4));
  assert.ok(aboveMax.plan.overlapX > clamped.plan.overlapX);
  assert.notEqual(aboveMax.imageSetId, clamped.imageSetId);
});

test('rejects the removed mode argument before reading the image or saving attachments', async (t) => {
  const { directory } = await imageFixture(t, { width: 300, height: 200 });
  const state = mount();

  await assert.rejects(
    state.definition.execute(
      { path: join(directory, 'missing.png'), mode: 'document', batch_index: 0 },
      executionContext(),
    ),
    (error) => error instanceof ToolArgsError && /mode is not supported/.test(error.message),
  );
  assert.equal(state.saveCalls, 0);
});

test('rejects mode: null before reading the image or saving attachments', async () => {
  const state = mount();

  await assert.rejects(
    state.definition.execute(
      { path: 'does-not-exist.png', mode: null, batch_index: 0 },
      executionContext(),
    ),
    (error) => error instanceof ToolArgsError && /mode is not supported/.test(error.message),
  );
  assert.equal(state.saveCalls, 0);
});

test('reads an absolute path without an agent and without the working-directory service', async (t) => {
  const { path } = await imageFixture(t, { width: 300, height: 200, color: 0xf8f8f8ff });
  const ensureCalls = [];
  const workingDirectory = {
    async ensure(agent, signal) {
      ensureCalls.push({ agent, signal });
      throw new Error('ensure must not run for an absolute path');
    },
  };

  const withService = mount({}, { workingDirectory });
  const value = await withService.definition.execute({ path, batch_index: 0 }, executionContext());
  assert.equal(value.plan.coverageRatio, 1);
  assert.equal(ensureCalls.length, 0);

  const withoutService = mount();
  const fallback = await withoutService.definition.execute({ path, batch_index: 0 }, executionContext());
  assert.equal(fallback.plan.coverageRatio, 1);
});

test('resolves a relative path under the directory returned by workingDirectory.ensure', async (t) => {
  const { directory } = await imageFixture(t, { width: 300, height: 200, subdirectory: 'nested' });
  const agent = { role: 'test-agent' };
  const signal = new AbortController().signal;
  const calls = [];
  const workingDirectory = {
    async ensure(receivedAgent, receivedSignal) {
      calls.push({ agent: receivedAgent, signal: receivedSignal });
      return directory;
    },
  };

  const state = mount({}, { workingDirectory });
  const value = await state.definition.execute(
    { path: join('nested', 'source.png'), batch_index: 0 },
    executionContext({ agent, signal }),
  );

  assert.equal(calls.length, 1);
  assert.equal(calls[0].agent, agent);
  assert.equal(calls[0].signal, signal);
  assert.equal(value.source, 'source.png');
  assert.deepEqual([value.original.width, value.original.height], [300, 200]);
  assert.equal(state.saveCalls, 1);
});

test('rejects a relative path when the execution context has no agent', async () => {
  const state = mount();

  await assert.rejects(
    state.definition.execute({ path: 'source.png', batch_index: 0 }, executionContext()),
    (error) => error instanceof ToolArgsError && /absolute path/.test(error.message),
  );
  assert.equal(state.saveCalls, 0);
});

test('rejects a Windows drive-relative path before resolving or saving', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows drive-relative paths only exist on win32');
    return;
  }
  const { state, ensureCalls } = await mountWithEnsureSpy(t);

  await assert.rejects(
    state.definition.execute(
      { path: 'C:dsh-vision-tiler\\assets\\benchmark-comparison.png', batch_index: 0 },
      executionContext({ agent: {} }),
    ),
    (error) => error instanceof ToolArgsError
      && /drive-relative|fully qualified/.test(error.message),
  );
  assert.equal(ensureCalls.length, 0);
  assert.equal(state.saveCalls, 0);
});

test('rejects a Windows root-relative path before resolving or saving', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows root-relative paths only exist on win32');
    return;
  }
  const { state, ensureCalls } = await mountWithEnsureSpy(t);

  for (const path of ['\\foo.png', '/foo.png']) {
    await assert.rejects(
      state.definition.execute(
        { path, batch_index: 0 },
        executionContext({ agent: {} }),
      ),
      (error) => error instanceof ToolArgsError
        && /drive-relative|fully qualified/.test(error.message),
      path,
    );
  }
  assert.equal(ensureCalls.length, 0);
  assert.equal(state.saveCalls, 0);
});

test('fingerprints the resolved overlap ratio when the call omits it', async (t) => {
  const { path } = await imageFixture(t, { width: 900, height: 1200 });
  const state = mount({ includeOverview: false });
  const run = (args) => state.definition.execute({ path, ...args }, executionContext());

  const omitted = await run({});
  const explicit = await run({ overlap_ratio: 0.1 });
  const different = await run({ overlap_ratio: 0.15 });

  assert.equal(omitted.imageSetId, explicit.imageSetId);
  assert.notEqual(omitted.imageSetId, different.imageSetId);
  assert.notEqual(omitted.plan.overlapY, different.plan.overlapY);
});

test('every plan uses the aligned tile grid and the result has no strategy or detail fields', async (t) => {
  const { path } = await imageFixture(t, {
    width: 1200,
    height: 1800,
    decorate(image) {
      image.composite(new Jimp({ width: 500, height: 350, color: 0x111111ff }), 650, 1200);
    },
  });
  const state = mount();
  const args = { path, batch_index: 0 };
  const value = await state.definition.execute(args, executionContext());

  assert.equal(value.plan.mode, 'tiled');
  assert.equal(Object.hasOwn(value.plan, 'strategy'), false);
  assert.equal(Object.hasOwn(value.plan, 'detailTiles'), false);
  assert.equal(value.plan.coverageRatio, 1);
  assert.equal(value.plan.uncoveredPixels, 0);
  assert.equal(value.images[0].kind, 'overview');
  assert.ok(value.images.length > 1);
  assert.ok(value.images.slice(1).every((image) => image.kind === 'tile'));
  assert.equal(value.images.some((image) => image.kind === 'detail'), false);

  const blocks = state.definition.output.render(args, value);
  const text = blocks.filter((block) => block.type === 'text').map((block) => block.text).join('\n');
  assert.match(text, /OVERVIEW/);
  assert.match(text, /BASE /);
  assert.doesNotMatch(text, /DETAIL/);
  assert.doesNotMatch(text, /strategy/i);
});

test('a fallback plan renders a SOURCE label and no overview label', async (t) => {
  const { path } = await imageFixture(t, { width: 300, height: 200 });
  const state = mount();
  const args = { path, batch_index: 0 };
  const value = await state.definition.execute(args, executionContext());

  assert.equal(value.plan.mode, 'single');
  assert.deepEqual(value.images.map((image) => image.kind), ['source']);

  const blocks = state.definition.output.render(args, value);
  const text = blocks.filter((block) => block.type === 'text').map((block) => block.text).join('\n');
  assert.match(text, /SOURCE/);
  assert.doesNotMatch(text, /OVERVIEW/);
  assert.doesNotMatch(text, /BASE /);
});

test('rejects the removed strategy argument before reading the image or saving attachments', async (t) => {
  const { directory } = await imageFixture(t, { width: 300, height: 200 });
  const state = mount();

  for (const strategy of ['adaptive', 'uniform', null]) {
    await assert.rejects(
      state.definition.execute(
        { path: join(directory, 'missing.png'), strategy, batch_index: 0 },
        executionContext(),
      ),
      (error) => error instanceof ToolArgsError && /strategy/.test(error.message),
      String(strategy),
    );
  }
  assert.equal(state.saveCalls, 0);
});

test('multi-batch guidance names the path and overlap_ratio to keep', async (t) => {
  const { path } = await imageFixture(t, { width: 900, height: 1200 });
  const state = mount({ maxImagesPerBatch: 2 });
  const args = { path, batch_index: 0 };

  const value = await state.definition.execute(args, executionContext());
  assert.ok(value.batch.remainingIndices.length > 0);

  const blocks = state.definition.output.render(args, value);
  const text = blocks
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n');
  assert.match(text, /path/);
  assert.match(text, /overlap_ratio/);
  assert.doesNotMatch(text, /strategy/i);
});
