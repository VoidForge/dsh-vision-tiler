import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline';
import { Config, apply as applyPlugin } from '../lib/index.js';

const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write');
const PACKAGE_URL = new URL('../package.json', import.meta.url);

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
    includedRegistries: [],
    registerCalls: [],
    injectCalls: [],
    effectLabels: [],
    rootEffects: [],
    configureCalls: [],
  };
  const fiber = { role: 'outer-fiber' };
  const ctx = {
    fiber,
    effect(execute, label) {
      const dispose = execute();
      const cleanup = typeof dispose === 'function' ? dispose : () => {};
      state.rootEffects.push({ label, dispose: cleanup });
      return cleanup;
    },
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
      register(...args) {
        state.registerCalls.push(args);
        return () => {};
      },
      include(registry) {
        state.includedRegistries.push(registry);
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

function agentForModel(model, provider = 'deepseek') {
  return {
    model: {
      current() {
        return model === undefined ? undefined : { provider, model };
      },
    },
  };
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

test('apply includes a ToolRegistry via ctx.tools.include and disposes segment_image through ctx.effect', () => {
  const { ctx, state } = captureRegistration();
  applyPlugin(ctx, Config({}));

  assert.equal(state.registerCalls.length, 0);
  assert.equal(state.includedRegistries.length, 1);
  assert.equal(state.rootEffects.length, 1);
  assert.equal(typeof state.rootEffects[0].label, 'string');
  assert.ok(state.rootEffects[0].label.trim() !== '');

  const registry = state.includedRegistries[0];
  const definition = registry.get('segment_image');
  const matchingAgent = agentForModel('deepseek-v4.1-flash-1017');

  assert.equal(definition?.name, 'segment_image');
  assert.deepEqual(registry.getAll(), [definition]);
  assert.equal(registry.get('segment_image', matchingAgent), definition);
  assert.deepEqual(registry.getAll(matchingAgent), [definition]);

  state.rootEffects[0].dispose();

  assert.equal(registry.get('segment_image'), undefined);
  assert.deepEqual(registry.getAll(), []);
  assert.equal(registry.get('segment_image', matchingAgent), undefined);
  assert.deepEqual(registry.getAll(matchingAgent), []);
});

test('apply declares overlap_ratio as a number parameter and does not declare mode', () => {
  const { ctx, state } = captureRegistration();
  applyPlugin(ctx, Config({}));

  const definition = state.includedRegistries[0].get('segment_image');
  const { parameters } = definition;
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

test('apply includes the tool registry when the optional settings service is absent', () => {
  const state = { registry: undefined };
  const ctx = {
    fiber: {},
    effect(execute) {
      const dispose = execute();
      return typeof dispose === 'function' ? dispose : () => {};
    },
    inject() {},
    tools: {
      include(registry) {
        state.registry = registry;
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
  assert.equal(state.registry?.get('segment_image')?.name, 'segment_image');
});

test('unscoped registry lookups expose segment_image even when the models allowlist is empty', () => {
  for (const models of [['deepseek-flash', 'deepseek-v4.1'], []]) {
    const { ctx, state } = captureRegistration();
    applyPlugin(ctx, Config({ models }));

    const registry = state.includedRegistries[0];
    const definition = registry.get('segment_image');
    assert.equal(definition?.name, 'segment_image', JSON.stringify(models));
    assert.deepEqual(registry.getAll(), [definition], JSON.stringify(models));
    assert.equal(registry.get('missing_tool'), undefined, JSON.stringify(models));
  }
});

test('scoped registry lookups expose segment_image only to agents whose current model matches', () => {
  const { ctx, state } = captureRegistration();
  applyPlugin(ctx, Config({}));
  const registry = state.includedRegistries[0];
  const definition = registry.get('segment_image');

  for (const model of [
    'deepseek-flash',
    'deepseek-v4.1-flash-1017',
    'openrouter/deepseek/deepseek-v4.1-pro',
  ]) {
    const agent = agentForModel(model);
    assert.equal(registry.get('segment_image', agent), definition, model);
    assert.deepEqual(registry.getAll(agent), [definition], model);
    assert.equal(registry.get('missing_tool', agent), undefined, model);
  }

  for (const model of ['deepseek-v4-flash', 'deepseek-v4-pro', 'gpt-5.5']) {
    const agent = agentForModel(model);
    assert.equal(registry.get('segment_image', agent), undefined, model);
    assert.deepEqual(registry.getAll(agent), [], model);
  }
});

test('an empty models allowlist hides segment_image from every scoped agent', () => {
  const { ctx, state } = captureRegistration();
  applyPlugin(ctx, Config({ models: [] }));
  const registry = state.includedRegistries[0];

  for (const model of ['deepseek-flash', 'deepseek-v4.1-flash-1017', 'gpt-5.5']) {
    const agent = agentForModel(model);
    assert.equal(registry.get('segment_image', agent), undefined, model);
    assert.deepEqual(registry.getAll(agent), [], model);
  }
});

test('a custom models allowlist gates scoped visibility to the configured ids', () => {
  const { ctx, state } = captureRegistration();
  applyPlugin(ctx, Config({ models: ['gpt-5.5'] }));
  const registry = state.includedRegistries[0];
  const definition = registry.get('segment_image');

  const allowed = agentForModel('gpt-5.5', 'openai');
  const blocked = agentForModel('deepseek-flash', 'deepseek');
  assert.equal(registry.get('segment_image', allowed), definition);
  assert.deepEqual(registry.getAll(allowed), [definition]);
  assert.equal(registry.get('segment_image', blocked), undefined);
  assert.deepEqual(registry.getAll(blocked), []);
});

test('scoped registry lookups hide segment_image for non-Agent scopes and absent or malformed selections', () => {
  const { ctx, state } = captureRegistration();
  applyPlugin(ctx, Config({ models: ['*'] }));
  const registry = state.includedRegistries[0];

  const hiddenScopes = [
    ['empty object', {}],
    ['null model property', { model: null }],
    ['string model property', { model: 'deepseek-flash' }],
    ['model object without current()', { model: {} }],
    ['non-function current', { model: { current: 'deepseek-flash' } }],
    ['current() returns undefined', { model: { current: () => undefined } }],
    ['current() returns null', { model: { current: () => null } }],
    ['current() returns primitive', { model: { current: () => 'deepseek-flash' } }],
    ['current() returns object without model', { model: { current: () => ({}) } }],
    ['current() returns null model', { model: { current: () => ({ model: null }) } }],
    ['current() returns numeric model', { model: { current: () => ({ model: 42 }) } }],
  ];

  for (const [label, scope] of hiddenScopes) {
    assert.equal(registry.get('segment_image', scope), undefined, label);
    assert.deepEqual(registry.getAll(scope), [], label);
  }
});

test('scoped registry lookups preserve this binding on scope.model.current()', () => {
  class BoundModelSelector {
    #selection;
    constructor(model) {
      this.#selection = { provider: 'deepseek', model };
    }
    current() {
      return this.#selection;
    }
  }

  const { ctx, state } = captureRegistration();
  applyPlugin(ctx, Config({}));
  const registry = state.includedRegistries[0];
  const definition = registry.get('segment_image');

  const matchingScope = { model: new BoundModelSelector('deepseek-v4.1-flash-1017') };
  const nonMatchingScope = { model: new BoundModelSelector('gpt-5.5') };

  assert.equal(registry.get('segment_image', matchingScope), definition);
  assert.deepEqual(registry.getAll(matchingScope), [definition]);
  assert.equal(registry.get('segment_image', nonMatchingScope), undefined);
  assert.deepEqual(registry.getAll(nonMatchingScope), []);
});

test('live volatile config updates and agent model switches take effect on the next lookup', () => {
  const config = Config({ models: ['deepseek-flash'] });
  const { ctx, state } = captureRegistration();
  applyPlugin(ctx, config);
  const registry = state.includedRegistries[0];
  const definition = registry.get('segment_image');

  let currentSelection = { provider: 'deepseek', model: 'deepseek-flash' };
  const switchingAgent = {
    model: {
      current() {
        return currentSelection;
      },
    },
  };
  const gptAgent = agentForModel('gpt-5.5', 'openai');

  assert.equal(registry.get('segment_image', switchingAgent), definition);
  assert.deepEqual(registry.getAll(switchingAgent), [definition]);
  assert.equal(registry.get('segment_image', gptAgent), undefined);
  assert.deepEqual(registry.getAll(gptAgent), []);

  config.models[VOLATILE_WRITE](['gpt-5.5']);
  assert.equal(registry.get('segment_image', switchingAgent), undefined);
  assert.deepEqual(registry.getAll(switchingAgent), []);
  assert.equal(registry.get('segment_image', gptAgent), definition);
  assert.deepEqual(registry.getAll(gptAgent), [definition]);

  currentSelection = { provider: 'openai', model: 'gpt-5.5' };
  assert.equal(registry.get('segment_image', switchingAgent), definition);
  assert.deepEqual(registry.getAll(switchingAgent), [definition]);

  currentSelection = undefined;
  assert.equal(registry.get('segment_image', switchingAgent), undefined);
  assert.deepEqual(registry.getAll(switchingAgent), []);

  currentSelection = { provider: 'openai', model: 'gpt-5.5' };
  config.models[VOLATILE_WRITE]([]);
  assert.equal(registry.get('segment_image', switchingAgent), undefined);
  assert.deepEqual(registry.getAll(switchingAgent), []);
  assert.equal(registry.get('segment_image'), definition);
});

test('ToolStep.capture captures segment_image for matching agents and omits it for non-matching agents', () => {
  const { ctx, state } = captureRegistration();
  applyPlugin(ctx, Config({}));
  const registry = state.includedRegistries[0];
  const definition = registry.get('segment_image');

  const matchingAgent = agentForModel('deepseek-v4.1-flash-1017');
  const nonMatchingAgent = agentForModel('deepseek-v4-flash');

  const matchingStep = ToolStep.capture(registry, matchingAgent);
  assert.equal(matchingStep.agent, matchingAgent);
  assert.deepEqual(matchingStep.declarations, [definition]);
  assert.equal(matchingStep.declares(definition), true);

  const nonMatchingStep = ToolStep.capture(registry, nonMatchingAgent);
  assert.equal(nonMatchingStep.agent, nonMatchingAgent);
  assert.deepEqual(nonMatchingStep.declarations, []);
  assert.equal(nonMatchingStep.declares(definition), false);

  let selected = { provider: 'deepseek', model: 'deepseek-v4-flash' };
  const switchingAgent = { model: { current: () => selected } };
  const beforeSwitch = ToolStep.capture(registry, switchingAgent);
  assert.deepEqual(beforeSwitch.declarations, []);
  assert.equal(beforeSwitch.declares(definition), false);

  selected = { provider: 'deepseek', model: 'deepseek-flash' };
  const afterSwitch = ToolStep.capture(registry, switchingAgent);
  assert.deepEqual(afterSwitch.declarations, [definition]);
  assert.equal(afterSwitch.declares(definition), true);
  assert.equal(beforeSwitch.declares(definition), false);
});

test('package.json declares DSH 0.3.0-rc.1 engines and @deepseek-ai peer ranges', () => {
  const manifest = JSON.parse(readFileSync(PACKAGE_URL, 'utf8'));

  assert.equal(manifest.engines?.dsh, '^0.3.0-rc.1');
  assert.equal(manifest.engines?.node, '^24.22.3 || >=26.13.1');

  const deepseekPeers = Object.fromEntries(
    Object.entries(manifest.peerDependencies ?? {}).filter(([name]) => name.startsWith('@deepseek-ai/')),
  );
  assert.deepEqual(deepseekPeers, {
    '@deepseek-ai/cordis': '^4.2.0',
    '@deepseek-ai/dsh-attachment': '^0.3.0-rc.1',
    '@deepseek-ai/dsh-llm': '^0.3.0-rc.1',
    '@deepseek-ai/dsh-llm-deepseek': '^0.3.0-rc.1',
    '@deepseek-ai/dsh-tools': '^0.3.0-rc.1',
    '@deepseek-ai/schemastery': '^3.20.0',
  });
});
