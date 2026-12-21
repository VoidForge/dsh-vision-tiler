import { readFile } from 'node:fs/promises';
import { basename, isAbsolute, resolve } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment';
import type { ContentBlock } from '@deepseek-ai/dsh-llm';
import { ToolArgsError, ToolContextUnavailableError, defineTool } from '@deepseek-ai/dsh-tools';
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools';
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline';
import type { JsonValue } from '@deepseek-ai/dsh-util-values';
import z from '@deepseek-ai/schemastery';
import { prepareImageBatch } from './core/image-tiler.js';
import { DEFAULT_MODEL_PREFIXES, modelMatches } from './models.js';
import type { TileRect } from './core/types.js';
import {
  assertTileSentUnchanged,
  assertVisionAccounting,
  MAX_IMAGE_VISION_TOKENS,
  providerVisionTokens,
  resolveOverviewTarget,
} from './vision-accounting.js';

/** A configuration value whose current value can change without remounting the plugin. */
interface Live<T> {
  get(): T;
}

export interface Config {
  overlapRatio: Live<number | undefined>;
  minOverlapPixels: Live<number>;
  maxTotalTiles: Live<number>;
  maxImagesPerBatch: Live<number>;
  includeOverview: Live<boolean>;
  maxTileAspectRatio: Live<number>;
  models: Live<readonly string[]>;
}

export const Config = z.object({
  overlapRatio: z.number().min(0).max(0.499).default(0.1)
    .description('Tile overlap as a fraction of the tile side when the model does not pass overlap_ratio. A model-supplied value is clamped to 0..0.4; the setting itself is not clamped. The effective overlap is rounded up to a whole 42 px vision-token cell.')
    .volatile(),
  minOverlapPixels: z.number().step(1).min(1).default(42)
    .description('Smallest overlap between neighbouring tiles, in pixels. The DeepSeek-V4.1-Flash tokenizer works in 3 x 14 px patches, so a multiple of 42 keeps the overlap on the token grid; any other value is rounded up to the next multiple.')
    .volatile(),
  maxTotalTiles: z.number().step(1).min(1).default(256)
    .description('Upper bound on coverage tiles before the tool refuses the image.')
    .volatile(),
  maxImagesPerBatch: z.number().step(1).min(2).default(20)
    .description('Images returned per call, including the overview.')
    .volatile(),
  includeOverview: z.boolean().default(true)
    .description('Return the whole image as the model would receive it without tiling, at the size DSH requests for it. Omitted when one coverage tile already spans the whole image, because the overview would only duplicate it.')
    .volatile(),
  maxTileAspectRatio: z.number().step(1).min(1).max(64).default(49)
    .description('Upper bound on a tile longer side divided by its shorter side. 49 admits every shape the token budget allows; lowering it trades vision tokens for squarer tiles.')
    .volatile(),
  models: z.array(z.string()).default([...DEFAULT_MODEL_PREFIXES])
    .description('Model id prefixes this tool is offered for, for example deepseek-flash or deepseek-v4.1. The earlier deepseek-v4-flash and deepseek-v4-pro ids are not included by default. "*" allows every model. An empty list hides the tool.')
    .volatile(),
});

interface StoredRenderedImage {
  kind: 'overview' | 'tile' | 'source';
  name: string;
  attachment: ImageAttachmentRef;
  tile?: TileRect;
}

interface SegmentImageResult {
  imageSetId: string;
  source: string;
  original: { width: number; height: number; bytes: number };
  plan: {
    mode: 'single' | 'tiled';
    fallbackReason?: 'source-below-minimum';
    rows: number;
    columns: number;
    totalTiles: number;
    tileWidth: number;
    tileHeight: number;
    overlapX: number;
    overlapY: number;
    coverageRatio: number;
    uncoveredPixels: number;
    duplicatedRatio: number;
    tokensPerTile: number;
    totalImageTokens: number;
  };
  batch: {
    index: number;
    count: number;
    tileIds: string[];
    remainingIndices: number[];
    estimatedVisionTokens: number;
    visionTokenCap: number;
  };
  images: StoredRenderedImage[];
}

/** Bounds applied to a model-supplied overlap ratio. */
const MIN_TOOL_OVERLAP_RATIO = 0;
const MAX_TOOL_OVERLAP_RATIO = 0.4;

/** The optional session working-directory service; typed locally to avoid a dependency. */
interface WorkingDirectoryService {
  ensure(agent: NonNullable<ToolRunContext['agent']>, signal?: AbortSignal): Promise<string>;
}

/** Windows paths that name a drive or the current drive's root instead of a full location. */
const WINDOWS_DRIVE_RELATIVE = /^[A-Za-z]:(?![\\/])/;
const WINDOWS_ROOT_RELATIVE = /^[\\/](?![\\/])/;

/**
 * Whether a model path is drive-relative or root-relative on Windows.
 * @param requested - model-supplied path.
 * @returns true when the path is not a fully qualified location.
 */
function isAmbiguousWindowsPath(requested: string): boolean {
  return process.platform === 'win32'
    && (WINDOWS_DRIVE_RELATIVE.test(requested) || WINDOWS_ROOT_RELATIVE.test(requested));
}

/**
 * Resolve a model-supplied image path against the session working directory.
 * @param ctx - plugin context carrying the working-directory service.
 * @param exec - execution identity, agent, and cancellation.
 * @param requested - absolute or relative model-supplied path.
 * @returns The absolute path in the execution world.
 */
async function resolveImagePath(ctx: Context, exec: ToolRunContext, requested: string): Promise<string> {
  if (isAmbiguousWindowsPath(requested)) {
    throw new ToolArgsError([
      'segment_image cannot resolve a drive-relative or root-relative path; pass a fully qualified path, or a path relative to the session working directory',
    ]);
  }
  if (isAbsolute(requested)) return resolve(requested);
  if (exec.agent === undefined) {
    throw new ToolArgsError(['segment_image cannot resolve a relative path without an agent session; pass an absolute path']);
  }
  const workingDirectory = (ctx as Context & { workingDirectory?: WorkingDirectoryService }).workingDirectory;
  if (workingDirectory === undefined) {
    throw new ToolContextUnavailableError('segment_image: the working-directory service is unavailable; pass an absolute path');
  }
  const cwd = await workingDirectory.ensure(exec.agent, exec.signal);
  return resolve(cwd, requested);
}

/**
 * Clamp a model-supplied overlap ratio to the tool range.
 * @param value - requested overlap as a fraction of the tile size.
 * @returns The value within 0..0.4.
 */
function clampOverlapRatio(value: number): number {
  return Math.min(MAX_TOOL_OVERLAP_RATIO, Math.max(MIN_TOOL_OVERLAP_RATIO, value));
}

function renderResult(value: JsonValue): ContentBlock[] {
  const result = value as unknown as SegmentImageResult;
  const { plan, batch } = result;
  const lines = [`imageSet=${result.imageSetId} original=${result.original.width}x${result.original.height}`];
  if (plan.mode === 'single') {
    lines.push(`mode=single reason=${plan.fallbackReason}`);
  } else {
    lines.push(`mode=tiled coverage_pct=${(plan.coverageRatio * 100).toFixed(4)} uncovered_px=${plan.uncoveredPixels} duplicated_pct=${(plan.duplicatedRatio * 100).toFixed(2)}`);
    lines.push(`grid=${plan.columns}x${plan.rows} tile=${plan.tileWidth}x${plan.tileHeight} overlap_x=${plan.overlapX} overlap_y=${plan.overlapY}`);
  }
  const remaining = batch.remainingIndices.length === 0 ? 'none' : batch.remainingIndices.join(',');
  lines.push(`batch=${batch.index + 1}/${batch.count} remaining=${remaining} vision_tokens=${batch.estimatedVisionTokens} vision_token_cap=${batch.visionTokenCap}`);
  const blocks: ContentBlock[] = [{ type: 'text', text: lines.join('\n') }];

  for (const image of result.images) {
    if (image.kind === 'overview') {
      blocks.push({ type: 'text', text: `OVERVIEW ${image.name}` });
    } else if (image.kind === 'source') {
      blocks.push({ type: 'text', text: `SOURCE ${image.name}` });
    } else if (image.tile) {
      const tile = image.tile;
      blocks.push({
        type: 'text',
        text: `BASE ${tile.id} x=${tile.left}..${tile.left + tile.width - 1} y=${tile.top}..${tile.top + tile.height - 1}`,
      });
    }
    blocks.push({ type: 'image', attachment: image.attachment });
  }
  return blocks;
}

export const name = 'dsh-vision-tiler';
export const inject = ['tools', 'attachments', 'workingDirectory'];

/** The optional settings service; the page policy is registered when it is mounted. */
interface SettingsPolicy {
  configure(presentation: { auto?: boolean }, owner: unknown): () => void;
}

/** Scope carrying an Agent's synchronous model selector. */
interface ModelScoped {
  readonly model?: {
    current?: () => { readonly model?: string } | null | undefined;
  } | null;
}

/**
 * Registry that exposes `segment_image` in the unscoped view (for load-time
 * conflict checks, restrictions, and standalone calls) and to each Agent whose
 * current model matches the live `models` configuration.
 */
class ModelFilteredToolRegistry extends NativeToolRegistry {
  constructor(private readonly accepts: (model: string) => boolean) {
    super('dsh-vision-tiler');
  }

  private visibleTo(scope: object | undefined): boolean {
    if (scope === undefined) return true;
    const model = (scope as ModelScoped).model;
    if (model === null || typeof model !== 'object' || typeof model.current !== 'function') return false;
    const selection = model.current();
    return selection !== null
      && selection !== undefined
      && typeof selection === 'object'
      && typeof selection.model === 'string'
      && this.accepts(selection.model);
  }

  override get(name: string, scope?: object): ToolDefinition | undefined {
    if (!this.visibleTo(scope)) return undefined;
    return super.get(name, scope);
  }

  override getAll(scope?: object): readonly ToolDefinition[] {
    if (!this.visibleTo(scope)) return [];
    return super.getAll(scope);
  }
}

export function apply(ctx: Context, config: Config): void {
  assertVisionAccounting();
  ctx.inject(['settings'], (child) => {
    const settings = (child as unknown as { settings: SettingsPolicy }).settings;
    child.effect(
      () => settings.configure({ auto: false }, ctx.fiber),
      'vision-tiler: settings page',
    );
  });

  const registry = new ModelFilteredToolRegistry(
    (model) => modelMatches(config.models.get(), model),
  );
  const tool = defineTool({
    name: 'segment_image',
    description: "Read a high-resolution local image without first downscaling the whole image. The result text is key=value lines, then one label line before each image. Every result carries imageSet, original, mode, batch, remaining, vision_tokens (this batch's total) and vision_token_cap (1024 per image in the batch). mode=tiled adds coverage_pct, uncovered_px, duplicated_pct, grid (columns x rows), tile, overlap_x and overlap_y; mode=single adds reason and means the source was sent whole. batch is 1-based, while remaining lists the zero-based batch_index values after this batch, or none. Labels: OVERVIEW is the whole source, omitted when one coverage tile spans it, in single mode, or when includeOverview is off; BASE <id> is a coverage tile whose x=.. y=.. are inclusive source pixel bounds, 42 px-aligned, above the provider's area floor and within its 1024-token cap; SOURCE is the whole source untiled when no aligned tile fits, and the provider may resample it, so treat its pixel detail as approximate. Read the OVERVIEW first when the result carries one, then every BASE tile at its coordinates, and merge what the overlap duplicates. When more than one batch exists, read any lower batch first, then call again with the same path and overlap_ratio for every batch_index in remaining; do not claim a complete read until every batch has been read. In the answer, list seen_tiles, edge_checks and uncertain_regions.",
    parameters: {
      path: {
        type: 'string',
        required: true,
        description: "Path to a PNG/JPEG/WebP/GIF image. Absolute, or relative to the session working directory. That directory starts at the workspace root when the session records one, otherwise at the deployment fallback, and follows the working_directory tool's cd.",
      },
      overlap_ratio: {
        type: 'number',
        description: 'Overlap between neighbouring tiles as a fraction of the tile side, clamped to 0..0.4. Default: the overlapRatio setting, 0.1 unless configured. The effective overlap is rounded up to a whole 42 px vision-token cell.',
      },
      batch_index: {
        type: 'integer',
        description: 'Zero-based batch to return. Start at 0 and request all remaining indices.',
      },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => renderResult(value),
    },
    timeoutMs: 120_000,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      if ((args as { mode?: unknown }).mode !== undefined) {
        throw new ToolArgsError(['mode is not supported; pass overlap_ratio instead']);
      }
      if ((args as { strategy?: unknown }).strategy !== undefined) {
        throw new ToolArgsError(['strategy is no longer supported; every plan uses the aligned tile grid']);
      }
      const absolutePath = await resolveImagePath(ctx, exec, args.path);
      const overlapRatio = args.overlap_ratio === undefined
        ? config.overlapRatio.get()
        : clampOverlapRatio(args.overlap_ratio);
      const data = await readFile(absolutePath, { signal: exec.signal });
      const maxImagesPerBatch = Math.min(
        config.maxImagesPerBatch.get(),
        ctx.attachments.imageLimits.maxImagesPerMessage,
      );
      const prepared = await prepareImageBatch(data, {
        batchIndex: args.batch_index ?? 0,
        overlapRatio,
        minOverlapPixels: config.minOverlapPixels.get(),
        maxTotalTiles: config.maxTotalTiles.get(),
        maxTileAspectRatio: config.maxTileAspectRatio.get(),
        maxImagesPerBatch,
        includeOverview: config.includeOverview.get(),
        overviewTarget: resolveOverviewTarget,
        signal: exec.signal,
      });
      for (const image of prepared.images) {
        if (image.kind === 'tile') assertTileSentUnchanged(image.width, image.height);
      }
      const refs = await ctx.attachments.saveImages(prepared.images.map((image) => ({
        data: image.data,
        mediaType: image.mediaType,
        name: image.name,
      })));
      const estimatedVisionTokens = refs.reduce(
        (total, ref) => total + providerVisionTokens(ref.width, ref.height),
        0,
      );
      const visionTokenCap = refs.length * MAX_IMAGE_VISION_TOKENS;
      const images = prepared.images.map((image, index): StoredRenderedImage => ({
        kind: image.kind,
        name: image.name,
        attachment: refs[index],
        ...(image.tile === undefined ? {} : { tile: image.tile }),
      }));
      const result: SegmentImageResult = {
        imageSetId: prepared.imageSetId,
        source: basename(absolutePath),
        original: {
          width: prepared.originalWidth,
          height: prepared.originalHeight,
          bytes: prepared.sourceBytes,
        },
        plan: {
          mode: prepared.plan.mode,
          // Only single plans carry this key; an undefined property is not lossless JSON.
          ...(prepared.plan.fallbackReason === undefined ? {} : { fallbackReason: prepared.plan.fallbackReason }),
          rows: prepared.plan.rows,
          columns: prepared.plan.columns,
          totalTiles: prepared.plan.tiles.length,
          tileWidth: prepared.plan.tileWidth,
          tileHeight: prepared.plan.tileHeight,
          overlapX: prepared.plan.overlapX,
          overlapY: prepared.plan.overlapY,
          coverageRatio: prepared.plan.audit.coverageRatio,
          uncoveredPixels: prepared.plan.audit.uncoveredPixels,
          duplicatedRatio: prepared.plan.audit.duplicatedRatio,
          tokensPerTile: prepared.plan.tokensPerTile,
          totalImageTokens: prepared.plan.totalImageTokens,
        },
        batch: {
          index: prepared.batchIndex,
          count: prepared.batchCount,
          tileIds: prepared.tileIds,
          remainingIndices: prepared.remainingBatchIndices,
          estimatedVisionTokens,
          visionTokenCap,
        },
        images,
      };
      return result as unknown as JsonValue;
    },
  });

  ctx.effect(
    () => registry.register(tool),
    'vision-tiler: segment_image',
  );
  ctx.tools.include(registry);
}
