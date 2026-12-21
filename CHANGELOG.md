# Changelog

## Unreleased

- Target DeepSeek Harness `0.3.0-rc.1` (`engines.dsh: "^0.3.0-rc.1"`, dropping `0.2.2-rc.5` support) and Node.js `^24.22.3 || >=26.13.1`. Replace the removed `ctx.tools.register(tool, { when })` predicate with a model-filtered `NativeToolRegistry` included through `ctx.tools.include(...)`.
- Render the tool result as language-neutral `key=value` lines followed by one label line per image, instead of Chinese prose, and move the reading instructions and the key definitions into the tool description. The `plan` member of the tool result gains `fallbackReason` in single-image mode.
- Remove the `overviewMaxEdge`, `defaultStrategy`, `detailCropCount` and `detailCropSide` settings with their code: the adaptive strategy (density map, seam search), the dense-region detail crops, and the `enum` settings control that only `defaultStrategy` used. A call that previously took the default now gets the plain aligned grid, so the tile offsets, the image count and `imageSetId` change.
- Send the overview at exactly the dimensions DSH requests for the untiled file, through the new `resolveOverviewTarget` export, instead of the plugin's own 800 px resize. The overview now costs what attaching the same file without tiling costs. A direct `./core` caller that passes no `overviewTarget` gets the source size instead.
- Reject a `strategy` argument with a `ToolArgsError`, the same way `mode` is rejected, so a stale prompt fails instead of being ignored.
- Remove `TilingStrategy`, `PreparedImageBatch.strategy`, `PreparedImageBatch.detailTiles`, `ImageTilerOptions.strategy`, `detailCropCount` and `detailCropSide`, `TileRect.densityScore`, the `detail` image kind and `plan.strategy`/`plan.detailTiles` from the tool result. `assertImageSentUnchanged(kind, width, height)` becomes `assertTileSentUnchanged(width, height)`.
- A stored configuration that still carries the removed keys keeps loading; the keys are ignored.
- Reduce the matrix experiment to `direct` against `plugin`; the adaptive/detail ablation is retired, and the matrices under `benchmarks/` are labelled as pre-removal measurements.
- Plan tiles for the DeepSeek-V4.1-Flash preprocessing instead of a fixed tile area. Every emitted tile now has 42 px sides (3 patches of 14 px), at least 544 × 544 px of area, and at most 1024 vision tokens, so the provider neither resamples, upscales nor shrinks it. The planner searches every legal shape under the overlap, aspect and count constraints and keeps the plan with the fewest total vision tokens; ties go to fewer images, then to a squarer tile.
- Send a source as one image, reported as `mode=single reason=source-below-minimum` in the tool result, when no 42-aligned tile fits it. Smaller images are no longer padded up into a tile plan.
- Refuse, with a `RangeError` naming the bound, a source that could only be tiled by breaking `maxTileAspectRatio`, the overlap settings, `maxTotalTiles`, the 4096 px request limit, or the 1024-token cap.
- Remove `targetTilePixels` from the settings, the core options and `cordis.patch.yml`. A stored value becomes an ignored unknown key and does not fail the load.
- Change the overlap defaults: `overlapRatio` is now `0.1` with a schema default, and `minOverlapPixels` is `42`. Both are rounded up to whole 42 px token cells, and the settings page says why: the DeepSeek-V4.1-Flash tokenizer works in 3 × 14 px patches.
- Add `maxTileAspectRatio` (default `49`, which admits every shape the token budget allows) so an operator can trade tokens for squarer tiles.
- Round `detailCropSide` up to a multiple of 42 and to at least 546 px, widen its range to 256..1302, and skip detail crops when the source is smaller than the crop. Detail crops are no longer emitted below the provider area floor.
- Reject any coverage tile or detail crop the provider would resample, in addition to the existing DSH projection check. The guard no longer allows provider upscaling.
- Omit the overview when one coverage tile already spans the whole source.
- Extend the core surface: `TilePlan` carries `mode`, `fallbackReason`, `tokensPerTile` and `totalImageTokens`; `PreparedImageBatch` carries `overviewIncluded`; `PreparedImage.kind` adds `source`; `./core` exports `alignToTokenCell`, `deliveredImageTokens`, `tileSurvivesPreprocessing`, `tileTokenCount`, `TOKEN_CELL_PIXELS`, `MIN_TILE_PIXELS`, `MAX_TILE_SIDE`, `MAX_IMAGE_TOKENS` and the three defaults. `imageSetId` changes because the plan fingerprint changed.
- Replace the `segment_image` `mode` argument with optional `overlap_ratio`, clamped to 0..0.4. The call value overrides `overlapRatio`, which keeps its 0..0.499 validation and is not clamped (0.41..0.499 applies when the call omits `overlap_ratio`); a stale `mode` is rejected.
- Resolve relative image paths against the session working directory (the workspace root when the session records one, otherwise the deployment fallback; the `working_directory` tool's `cd` moves it), not the DSH process directory. A drive-relative or root-relative path is rejected.
- Change the default overlap for former document/diagram/photo callers to 0.15. Adaptive can now add detail crops for multi-tile images that previously used diagram or photo mode (only when the image is larger than the crop side), changing image and token counts.
- Adaptive now moves seams on every multi-row plan, including calls that previously used diagram or photo mode, so tile geometry and duplicated coverage can change.
- Remove `TilingMode` and `ImageTilerOptions.mode` from `./core`; `imageSetId` values change because mode leaves the fingerprint.
- Keep the experiment scripts' previous document overlap by passing `overlapRatio: 0.18`.

## 0.3.0 — 2026-11-27

- Add a settings page on the Plugins bundle page. Every tiling option is live: a save applies to the next `segment_image` call without restarting the plugin. The browser half is bundled with esbuild and keeps its copy in `locale/en.json` and `locale/zh.json`.
- Add a `models` option, exposed in the plugin settings through the new `Config` schema: a list of model id prefixes the tool is offered for. `segment_image` is hidden for every other model, so providers with their own image pipeline are left alone.
- Price every image with DSH's own DeepSeek accounting (`deepSeekImageTokens`, `deepSeekRequestImageDimensions`) from `@deepseek-ai/dsh-llm-deepseek`, replacing the previous 384-token constant.
- Check at plugin load that `@deepseek-ai/dsh-llm-deepseek` still exports the accounting functions this plugin calls. A DSH release that moves or renames them fails the plugin row with a visible warning; the arithmetic itself is DSH's.
- Report `batch.estimatedVisionTokens` and `batch.visionTokenCap`; remove `batch.estimatedVisionTokenCap`.
- Reject a coverage tile or detail crop that DSH or the provider would resize, and reject `overviewMaxEdge` above the 4096 px per-side request limit or when it is not a positive integer.
- Apply the 4096 px per-side request cap when pricing an image, and price the batch from the saved attachment dimensions so the estimate matches what DSH sends after normalization.
- `PreparedImage` now carries `width` and `height`; `PreparedImageBatch` no longer carries `estimatedVisionTokenCap`.
- Require DeepSeek Harness 0.2.2-rc.5 or later.
- Set the model list input box to Consolas, falling back to DSH's code font, so a zh-CN renderer draws model ids instead of NSimSun.

## 0.2.3 — 2026-08-23

- Replace native `sharp` processing with Jimp, EXIF parsing, and bundled WebP WASM to avoid DSH Web native-library conflicts.
- Add a 100-million-pixel decoded-image safety limit.
- Add automatic WebP/WASM and EXIF orientation regression tests.
- Add bilingual documentation, benchmark visualization, security policy, contribution guide, and CI.
- Rename the public npm package to `dsh-vision-tiler` and add release metadata.

## 0.2.2

- Add adaptive low-density seams and optional dense-region detail crops.
- Add dense-text and five-model benchmark matrices.

## 0.1.0

- Initial complete-coverage image tiler and DSH `segment_image` tool.
