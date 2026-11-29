import assert from 'node:assert/strict';
import test from 'node:test';
import { Config, apply as applyPlugin } from '../lib/index.js';

const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write');

const CONFIG_KEYS = [
  'overlapRatio',
  'minOverlapPixels',
  'maxTotalTiles',
  'maxImagesPerBatch',
  'includeOverview',
  'maxTileAspectRatio',
  'models',
];

const CONFIG_DEFAULTS = {
  overlapRatio: 0.1,
  minOverlapPixels: 42,
  maxTotalTiles: 256,
  maxImagesPerBatch: 20,
  includeOverview: true,
  maxTileAspectRatio: 49,
  models: ['deepseek-flash', 'deepseek-v4.1'],
};

/** Settings the plugin used to expose and no longer reads. */
const REMOVED_CONFIG_KEYS = [
  'targetTilePixels',
  'defaultStrategy',
  'detailCropCount',
  'detailCropSide',
  'overviewMaxEdge',
];

function captureRegistration() {
  const state = {
    definition: undefined,
    options: undefined,
    injectCalls: [],
    effectLabels: [],
    configureCalls: [],
  };
  const fiber = { role: 'outer-fiber' };
  const ctx = {
    fiber,
    inject(services, callback) {
      state.injectCalls.push(services);
      callback({
        settings: {
          configure(presentation, owner) {
            state.configureCalls.push({ presentation, owner });
            return () => {};
          },
        },
        effect(execute, label) {
          state.effectLabels.push(label);
          const dispose = execute();
          return typeof dispose === 'function' ? dispose : () => {};
        },
      });
    },
    tools: {
      register(definition, options) {
        state.definition = definition;
        state.options = options;
        return () => {};
      },
    },
    attachments: {
      imageLimits: { maxImagesPerMessage: 20 },
      async saveImages(images) {
        return images;
      },
    },
  };
  return { ctx, state, fiber };
}

function modelPredicate(state) {
  return (model) => state.options.when({ modelSelection: { provider: 'deepseek', model } });
}

test('Config({}) returns a live reference for every field', () => {
  const config = Config({});
  assert.deepEqual(Object.keys(config).sort(), [...CONFIG_KEYS].sort());
  for (const key of CONFIG_KEYS) {
    const reference = config[key];
    assert.equal(typeof reference.get, 'function', key);
    assert.equal(typeof reference[VOLATILE_WRITE], 'function', key);
  }
});

test('Config({}) yields the documented defaults', () => {
  const config = Config({});
  for (const [key, expected] of Object.entries(CONFIG_DEFAULTS)) {
    assert.deepEqual(config[key].get(), expected, key);
  }
});

test('Config exposes exactly the surviving fields', () => {
  const config = Config({});
  assert.deepEqual(Object.keys(config).sort(), [...CONFIG_KEYS].sort());
  for (const key of REMOVED_CONFIG_KEYS) {
    assert.equal(Object.hasOwn(config, key), false, key);
    assert.equal(Object.hasOwn(Config.dict, key), false, key);
  }
});

test('Config freezes the parsed models reference', () => {
  const config = Config({});
  const models = config.models.get();
  assert.equal(Array.isArray(models), true);
  assert.equal(Object.isFrozen(models), true);

  const custom = Config({ models: ['gpt-5.5'] });
  assert.deepEqual(Array.from(custom.models.get()), ['gpt-5.5']);
  assert.equal(Object.isFrozen(custom.models.get()), true);
});

test('Config marks every schema field volatile', () => {
  assert.ok(Config.dict, 'Config exposes its object schema');
  assert.deepEqual(Object.keys(Config.dict).sort(), [...CONFIG_KEYS].sort());
  for (const key of CONFIG_KEYS) {
    assert.equal(Config.dict[key].meta?.volatile, true, key);
  }
});

test('Config rejects a maxTileAspectRatio outside the 1..64 bound', () => {
  for (const maxTileAspectRatio of [0, 65, 2.5]) {
    assert.throws(
      () => Config({ maxTileAspectRatio }),
      /maxTileAspectRatio/,
      String(maxTileAspectRatio),
    );
  }
});

test('Config still enforces the bounds of the surviving numeric fields', () => {
  for (const [key, value] of [
    ['overlapRatio', 0.5],
    ['overlapRatio', -0.1],
    ['minOverlapPixels', 0],
    ['maxTotalTiles', 0],
    ['maxImagesPerBatch', 1],
    ['maxTileAspectRatio', 0],
    ['maxTileAspectRatio', 65],
  ]) {
    assert.throws(() => Config({ [key]: value }), new RegExp(key), key + ' = ' + value);
  }
  const accepted = Config({
    overlapRatio: 0.499,
    minOverlapPixels: 1,
    maxTotalTiles: 1,
    maxImagesPerBatch: 2,
    maxTileAspectRatio: 64,
  });
  assert.equal(accepted.overlapRatio.get(), 0.499);
  assert.equal(accepted.minOverlapPixels.get(), 1);
  assert.equal(accepted.maxTotalTiles.get(), 1);
  assert.equal(accepted.maxImagesPerBatch.get(), 2);
  assert.equal(accepted.maxTileAspectRatio.get(), 64);
});

test('Config loads a stored config that still carries the removed settings', () => {
  const config = Config({
    targetTilePixels: 589824,
    defaultStrategy: 'uniform',
    detailCropCount: 2,
    detailCropSide: 512,
    overviewMaxEdge: 400,
  });
  assert.equal(config.overlapRatio.get(), 0.1);
  assert.equal(config.minOverlapPixels.get(), 42);
  assert.equal(config.maxTotalTiles.get(), 256);
  assert.equal(config.maxImagesPerBatch.get(), 20);
  assert.equal(config.includeOverview.get(), true);
  assert.equal(config.maxTileAspectRatio.get(), 49);
});

test('Config accepts the cordis.patch.yml config and fills the default models', () => {
  const config = Config({
    overlapRatio: 0.1,
    minOverlapPixels: 42,
    maxTotalTiles: 256,
    maxImagesPerBatch: 20,
    includeOverview: true,
    maxTileAspectRatio: 49,
  });

  assert.equal(config.overlapRatio.get(), 0.1);
  assert.equal(config.minOverlapPixels.get(), 42);
  assert.equal(config.maxTotalTiles.get(), 256);
  assert.equal(config.maxImagesPerBatch.get(), 20);
  assert.equal(config.includeOverview.get(), true);
  assert.equal(config.maxTileAspectRatio.get(), 49);
  assert.deepEqual(config.models.get(), ['deepseek-flash', 'deepseek-v4.1']);
});

test('apply registers segment_image with a model-selection predicate', () => {
  const { ctx, state } = captureRegistration();
  applyPlugin(ctx, Config({}));
  assert.equal(state.definition.name, 'segment_image');
  assert.equal(typeof state.options.when, 'function');

  const when = modelPredicate(state);
  assert.equal(when('deepseek-v4.1-flash-1017'), true);
  assert.equal(when('deepseek-v4-flash'), false);
  assert.equal(when('gpt-5.5'), false);
});

test('apply declares overlap_ratio as a number parameter and does not declare mode', () => {
  const { ctx, state } = captureRegistration();
  applyPlugin(ctx, Config({}));

  const { parameters } = state.definition;
  assert.equal(parameters.type, 'object');
  assert.equal(parameters.properties.path.type, 'string');
  assert.equal(parameters.properties.overlap_ratio.type, 'number');
  assert.equal(Object.hasOwn(parameters.properties, 'mode'), false);
  assert.deepEqual(parameters.required, ['path']);
});

test('apply registers the settings page policy through ctx.inject on the outer fiber', () => {
  const { ctx, state, fiber } = captureRegistration();
  applyPlugin(ctx, Config({}));

  assert.deepEqual(state.injectCalls, [['settings']]);
  assert.ok(state.effectLabels.length >= 1);
  assert.equal(typeof state.effectLabels[0], 'string');
  assert.equal(state.configureCalls.length, 1);
  assert.deepEqual(state.configureCalls[0].presentation, { auto: false });
  assert.equal(state.configureCalls[0].owner, fiber);
});

test('apply registers the tool when the optional settings service is absent', () => {
  const state = { definition: undefined };
  const ctx = {
    fiber: {},
    inject() {},
    tools: {
      register(definition) {
        state.definition = definition;
        return () => {};
      },
    },
    attachments: {
      imageLimits: { maxImagesPerMessage: 20 },
      async saveImages(images) {
        return images;
      },
    },
  };
  assert.doesNotThrow(() => applyPlugin(ctx, Config({})));
  assert.equal(state.definition.name, 'segment_image');
});

test('an empty models allowlist registers the tool but hides it from every model', () => {
  const { ctx, state } = captureRegistration();
  applyPlugin(ctx, Config({ models: [] }));
  assert.equal(state.definition.name, 'segment_image');

  const when = modelPredicate(state);
  for (const model of ['deepseek-flash', 'deepseek-v4.1-flash-1017', 'gpt-5.5']) {
    assert.equal(when(model), false, model);
  }
});

test('a changed models allowlist gates the tool to the configured ids', () => {
  const { ctx, state } = captureRegistration();
  applyPlugin(ctx, Config({ models: ['gpt-5.5'] }));
  assert.equal(state.definition.name, 'segment_image');

  const when = modelPredicate(state);
  assert.equal(when('gpt-5.5'), true);
  assert.equal(when('deepseek-flash'), false);
});

test('when reads the live models reference on every evaluation', () => {
  const config = Config({ models: ['deepseek-flash'] });
  const { ctx, state } = captureRegistration();
  applyPlugin(ctx, config);
  const when = modelPredicate(state);

  assert.equal(when('deepseek-flash'), true);
  assert.equal(when('gpt-5.5'), false);

  config.models[VOLATILE_WRITE](['gpt-5.5']);
  assert.equal(when('deepseek-flash'), false);
  assert.equal(when('gpt-5.5'), true);
});
