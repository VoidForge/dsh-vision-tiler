import { readFile } from 'node:fs/promises';
import { basename, isAbsolute, resolve } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment';
import type { ContentBlock } from '@deepseek-ai/dsh-llm';
import { ToolArgsError, ToolContextUnavailableError, defineTool } from '@deepseek-ai/dsh-tools';
import type { ToolRunContext } from '@deepseek-ai/dsh-tools';
import type { JsonValue } from '@deepseek-ai/dsh-util-values';
import z from '@deepseek-ai/schemastery';
import { prepareImageBatch } from './core/image-tiler.js';
import { DEFAULT_MODEL_PREFIXES, modelMatches } from './models.js';
import type { TileRect, TilingStrategy } from './core/types.js';
import {
  assertImageSentUnchanged,
  assertVisionAccounting,
  MAX_IMAGE_VISION_TOKENS,
  MAX_REQUEST_IMAGE_SIDE,
  providerVisionTokens,
} from './vision-accounting.js';

/** A configuration value whose current value can change without remounting the plugin. */
interface Live<T> {
  get(): T;
}

export interface Config {
  targetTilePixels: Live<number>;
  overlapRatio: Live<number | undefined>;
  minOverlapPixels: Live<number>;
  maxTotalTiles: Live<number>;
  maxImagesPerBatch: Live<number>;
  includeOverview: Live<boolean>;
  overviewMaxEdge: Live<number>;
  defaultStrategy: Live<TilingStrategy>;
  detailCropCount: Live<number | undefined>;
  detailCropSide: Live<number>;
  models: Live<readonly string[]>;
}

export const Config = z.object({
  targetTilePixels: z.number().step(1).min(16384).default(768 * 768)
    .description('Target area of one coverage tile in pixels. A 768x768 tile costs 382 DeepSeek vision tokens.')
    .volatile(),
  overlapRatio: z.number().min(0).max(0.499)
    .description('Default tile overlap as a fraction of the tile size when the model does not pass overlap_ratio. A model-supplied value is clamped to 0..0.4; the setting itself is not clamped.')
    .volatile(),
  minOverlapPixels: z.number().step(1).min(1).default(64)
    .description('Smallest overlap between neighbouring tiles, in pixels.')
    .volatile(),
  maxTotalTiles: z.number().step(1).min(1).default(256)
    .description('Upper bound on coverage tiles before the tool refuses the image.')
    .volatile(),
  maxImagesPerBatch: z.number().step(1).min(2).default(20)
    .description('Images returned per call, including the overview.')
    .volatile(),
  includeOverview: z.boolean().default(true)
    .description('Return a downscaled global overview with every batch.')
    .volatile(),
  overviewMaxEdge: z.number().step(1).min(1).max(MAX_REQUEST_IMAGE_SIDE).default(800)
    .description('Longest edge of the overview in pixels, at most the 4096 px request limit.')
    .volatile(),
  defaultStrategy: z.union(['adaptive', 'uniform']).default('adaptive')
    .description('Tiling strategy when the caller does not choose one. uniform reproduces v1 geometry.')
    .volatile(),
  detailCropCount: z.number().step(1).min(0).max(16)
    .description('Dense-region detail crops. Defaults to 1 for adaptive and 0 for uniform.')
    .volatile(),
  detailCropSide: z.number().step(1).min(256).max(1024).default(512)
    .description('Side of one dense-region detail crop, in pixels.')
    .volatile(),
  models: z.array(z.string()).default([...DEFAULT_MODEL_PREFIXES])
    .description('Model id prefixes this tool is offered for, for example deepseek-flash or deepseek-v4.1. The earlier deepseek-v4-flash and deepseek-v4-pro ids are not included by default. "*" allows every model. An empty list hides the tool.')
    .volatile(),
});

interface StoredRenderedImage {
  kind: 'overview' | 'tile' | 'detail';
  name: string;
  attachment: ImageAttachmentRef;
  tile?: TileRect;
}

interface SegmentImageResult {
  imageSetId: string;
  source: string;
  original: { width: number; height: number; bytes: number };
  plan: {
    strategy: TilingStrategy;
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
    detailTiles: number;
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
  const complete = result.batch.remainingIndices.length === 0 && result.batch.index === 0;
  const followup = result.batch.remainingIndices.length > 0
    ? `还需使用相同 path、strategy 与 overlap_ratio，并依次设置 batch_index=${result.batch.remainingIndices.join(', ')}。`
    : result.batch.index > 0
      ? '这是后续批次；只有确认此前批次也已读取，才能声称整图读取完成。'
      : '全部切片均在本批。';
  const lines = [
    `图像集 ${result.imageSetId}；原图 ${result.original.width}×${result.original.height}。`,
    `策略 ${result.plan.strategy}；几何覆盖率 ${(result.plan.coverageRatio * 100).toFixed(4)}%，未覆盖像素 ${result.plan.uncoveredPixels}；重叠覆盖 ${(result.plan.duplicatedRatio * 100).toFixed(2)}%。`,
    `基础覆盖切片 ${result.plan.totalTiles} 张，密集区域放大切片 ${result.plan.detailTiles} 张。`,
    `当前批次 ${result.batch.index + 1}/${result.batch.count}，包含切片：${result.batch.tileIds.join(', ')}。`,
    `本批视觉 token 预估 ${result.batch.estimatedVisionTokens}，上限 ${result.batch.visionTokenCap}。`,
    followup,
    '阅读要求：先看 OVERVIEW，再按坐标逐一检查 BASE 切片，最后用 DETAIL 放大切片复核小字；合并重叠重复内容。回答时列出 seen_tiles、edge_checks 和 uncertain_regions。',
    complete ? '本批包含整幅图像集。' : '不要在剩余批次读完前声称已完整读取整图。',
  ];
  const blocks: ContentBlock[] = [{ type: 'text', text: lines.join('\n') }];

  for (const image of result.images) {
    if (image.kind === 'overview') {
      blocks.push({ type: 'text', text: `OVERLAY/OVERVIEW：${image.name}` });
    } else if (image.tile) {
      const tile = image.tile;
      blocks.push({
        type: 'text',
        text: `${image.kind === 'detail' ? 'DETAIL' : 'BASE'} ${tile.id}：原图坐标 x=${tile.left}..${tile.left + tile.width - 1}, y=${tile.top}..${tile.top + tile.height - 1}`,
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

/**
 * Validate the overview edge against the per-side request limit.
 * @param value Configured longest edge in pixels.
 * @returns The accepted value.
 */
function assertOverviewMaxEdge(value: number): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`overviewMaxEdge must be a positive integer, got ${String(value)}`);
  }
  if (value > MAX_REQUEST_IMAGE_SIDE) {
    throw new RangeError(
      `overviewMaxEdge ${value} exceeds the ${MAX_REQUEST_IMAGE_SIDE} px per-side request limit`,
    );
  }
  return value;
}

export function apply(ctx: Context, config: Config): void {
  assertVisionAccounting();
  assertOverviewMaxEdge(config.overviewMaxEdge.get());
  ctx.inject(['settings'], (child) => {
    const settings = (child as unknown as { settings: SettingsPolicy }).settings;
    child.effect(
      () => settings.configure({ auto: false }, ctx.fiber),
      'vision-tiler: settings page',
    );
  });

  ctx.tools.register(defineTool({
    name: 'segment_image',
    description: [
      'Read a high-resolution local image without first downscaling the whole image.',
      'The tool returns an overview plus overlapping tiles with verified 100% geometric coverage.',
      'For batchCount > 1, call again with the same path, strategy, and overlap_ratio, and every remaining batch_index before claiming complete inspection.',
    ].join(' '),
    parameters: {
      path: {
        type: 'string',
        required: true,
        description: "Path to a PNG/JPEG/WebP/GIF image. Absolute, or relative to the session working directory. That directory starts at the workspace root when the session records one, otherwise at the deployment fallback, and follows the working_directory tool's cd.",
      },
      overlap_ratio: {
        type: 'number',
        description: 'Overlap between neighbouring tiles as a fraction of the tile size, clamped to 0..0.4. Default: the overlapRatio setting, else 0.15.',
      },
      batch_index: {
        type: 'integer',
        description: 'Zero-based batch to return. Start at 0 and request all remaining indices.',
      },
      strategy: {
        type: 'string',
        enum: ['uniform', 'adaptive'],
        description: 'uniform reproduces v1; adaptive moves seams toward low-density rows and adds dense-region detail crops. Default: adaptive.',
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
        strategy: (args.strategy ?? config.defaultStrategy.get()) as TilingStrategy,
        batchIndex: args.batch_index ?? 0,
        targetTilePixels: config.targetTilePixels.get(),
        overlapRatio,
        minOverlapPixels: config.minOverlapPixels.get(),
        maxTotalTiles: config.maxTotalTiles.get(),
        maxImagesPerBatch,
        includeOverview: config.includeOverview.get(),
        overviewMaxEdge: assertOverviewMaxEdge(config.overviewMaxEdge.get()),
        detailCropCount: config.detailCropCount.get(),
        detailCropSide: config.detailCropSide.get(),
        signal: exec.signal,
      });
      for (const image of prepared.images) {
        if (image.kind !== 'overview') assertImageSentUnchanged(image.kind, image.width, image.height);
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
          strategy: prepared.strategy,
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
          detailTiles: prepared.detailTiles.length,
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
  }), {
    when: ({ modelSelection }) => modelMatches(config.models.get(), modelSelection.model),
  });
}
