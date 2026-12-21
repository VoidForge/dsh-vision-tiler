# DSH Vision Tiler

[English](README.md) · [技术报告](docs/DSH视觉分块插件v2技术报告.md) · [密集文字基准](docs/密集文字识别五模型补充报告.md)

这是一个面向 DeepSeek Harness（DSH）视觉模型的分块插件：切片对齐 DeepSeek V4.1 Flash 预处理保持不变的 42 像素视觉 token 网格，并按视觉 token 最少来规划，同时返回全局预览和覆盖切片。

## 为什么需要它

DeepSeek 按图片尺寸计费，单张图片最多消耗 1024 个视觉 token。它的预处理器会把总像素小于 544×544 的图片放大，把每条边向上取整到 14 的倍数，把超过 token 上限的图片缩小，然后才按 14 像素的 patch 切分，并把 3×3 个 patch 合成一个 token。因此整页进入模型时，每个 token 大约对应 11700 个源像素，长收据、表格、密集小字、流程图和长截图中的细节会消失。

本插件把采样密度恢复到提供方自己的水平，即每个 token 对应 42×42 个源像素，并让每张切片落在预处理不会改变它的区间内：

- **42 像素单元**：每条边都是 42 像素（3 个 14 像素 patch）的倍数，patch 对齐和 3×3 合并都不会跨越切片边缘。
- **不放大也不缩小**：每张切片面积不小于 544×544 像素，且在 1024 token 上限之内，提供方只做切分。
- **token 最少**：规划器枚举所有合法切片形状，在配置的重叠下保留总视觉 token 最少的方案。
- **100% 几何覆盖**：覆盖切片的并集覆盖方向校正后的每个源像素，并返回审计结果。
- **切缝重叠**：切缝与重叠都取整到 token 整格，相邻切片对共享条带的采样落在同一相位。
- **有界批次**：切片过多时分批返回，避免单次图片数量过大。
- **可追踪输出**：返回原图坐标、切片角色、批次与覆盖率，批次整体附带取自 DSH DeepSeek 计费账本的 token 估算。
- **不含原生图像构建**：v0.3.0 使用纯 JavaScript 与随包 WebAssembly，规避 DSH Web 中的 `sharp`/libvips 冲突。

## 安装

要求：DeepSeek Harness 0.3.0-rc.1 或更高版本、支持图片输入的 DSH 模型配置，以及 Node.js 24.22.3 或更高版本（或 26.13.1 及以上）。

固定到 GitHub 发布版本：

```shell
dsh plugin --profile web add github:VoidForge/dsh-vision-tiler#v0.3.0
dsh --profile web --dump-config
```

`v0.3.0` 标签在发布时创建；在此之前请从 `#main` 安装。

不再需要配置 `allow-build`。运行依赖已写入 `package.json`，精确版本由 `package-lock.json` 锁定；这两个文件就是 Node.js 项目对应 Python `requirements.txt` 的机制。npm 公共包尚未发布，因此当前请使用上面的 GitHub 固定版本命令。

![DSH Web 中已启用 Vision Tiler（v0.2.3 截图）](assets/dsh-web-installed-v0.2.3.png)

## 调用

让模型调用注册的 `segment_image` 工具，并读取所有返回批次：

```text
请调用 segment_image 读取 D:\images\document.png，使用 overlap_ratio=0.18、batch_index=0。
如果结果中的 `remaining` 不是 `none`，请保持相同的 path 与 overlap_ratio，读完列出的全部 `batch_index` 后再回答；
最后列出 uncertain_regions，并注明使用过的切片 ID。
```

| 参数 | 说明 |
|---|---|
| `path` | 绝对路径，或相对于会话工作目录的路径；会话记录了工作区根目录时从该根目录开始，否则从部署回退目录开始，并随 `working_directory` 工具的 `cd` 移动 |
| `overlap_ratio` | 重叠占切片边长的比例，限制在 `0` 到 `0.4`。默认使用 `overlapRatio` 设置，未配置时为 `0.1`；实际重叠会向上取整到 42 像素的整格 |
| `batch_index` | 从 0 开始的输出批次 |

DSH profile 必须使用支持图片附件的模型。纯文本模型可以执行分块，但无法把生成的图片交给模型读取。

## 配置

插件在其 DSH 插件面板页中提供以下选项，`models` 决定工具对当前模型是否存在。

| 选项 | 默认值 | 含义 |
|---|---|---|
| `models` | `deepseek-flash`、`deepseek-v4.1` | 允许使用本工具的模型 id 前缀。匹配不区分大小写且按前缀进行，因此 `deepseek-v4.1` 覆盖 `deepseek-v4.1-flash-1017`，也覆盖带 provider 前缀的 `openrouter/deepseek/deepseek-v4.1-flash-1017`；更早的 `deepseek-v4-flash` 与 `deepseek-v4-pro` 默认不匹配。`*` 表示所有模型，空列表会隐藏工具。 |
| `overlapRatio` | 0.1 | 调用未传 `overlap_ratio` 时的重叠比例，取值 0 到 0.499。调用传入的值限制在 0 到 0.4；该设置本身不限制。实际重叠会向上取整到 42 像素的整格。 |
| `minOverlapPixels` | 42 | 相邻切片的最小重叠像素。DeepSeek V4.1 Flash 按 3×14 像素的 patch 切分图像，请保持为 42 的倍数；其他数值会向上取整。 |
| `maxTotalTiles` | 256 | 基础切片数量上限，超过则拒绝该图片。 |
| `maxImagesPerBatch` | 20 | 每次调用返回的图片数，含预览图。 |
| `includeOverview` | true | 是否返回整图在 DSH 不分块时请求的尺寸，也就是该文件的原始处理视图。当一张覆盖切片已经覆盖整幅图像时省略。 |
| `maxTileAspectRatio` | 49 | 切片长边除以短边的上限。49 允许 token 预算内的所有形状；调低会用更多视觉 token 换取更接近正方形的切片。 |

### 设置页面

打开侧边栏的「插件」，进入「已安装插件」，再打开「视觉分块」的详情页。表单在插件详情页上，不在卡片上。这个浏览器端设置页是新加的，运行中的 DSH 需要重启一次（或在插件页把插件关掉再打开），才会读取新的 `dsh.client` 声明；只刷新页面不会重新扫描包清单。

每个选项对下一次 `segment_image` 调用生效，保存后不需要重启插件。保存通过 DSH 设置服务写入当前 profile 的 Cordis patch；Host 会在接受前校验完整配置。

清空数字字段会恢复到覆盖层下面的值：插件安装时的配置或 schema 默认值。清空 `models` 会保存空列表并隐藏工具，不会恢复默认前缀。

工具按模型步骤注册，切换到 `models` 之外的模型时 `segment_image` 会隐藏，而不是对已有自有图像管线的 provider 做分块。

截至 2026-11-27，`deepseek-flash` 与第三方 id `deepseek-v4.1-flash-1017` 指向同一个检查点，默认列表同时覆盖这两种写法；如果后续检查点换了 id，需要在 `models` 中补充对应前缀。

## 视觉 token 预算

每个批次返回 `estimatedVisionTokens` 与 `visionTokenCap`。估算来自 `@deepseek-ai/dsh-llm-deepseek` 的 `deepSeekImageTokens`，即 DSH 为 DeepSeek 请求计费所用的同一套账本，按 DSH 实际发送的已保存附件尺寸计算；它只适用于 DeepSeek 路由，其他 provider 有自己的计费方式。插件加载时只检查已安装包是否仍导出所需的计费函数，计费算法本身以 DSH 为准；如果 DSH 发布移除或改名这些函数，插件会以可见警告拒绝启用。

切片尺寸由规划器决定，因此单张切片的 token 取决于方案：

| 图片 | token |
|---|---:|
| 546×546，越过面积下限的最小切片 | 184 |
| 798×798 | 382 |
| 1302×1302，token 上限允许的最大切片 | 994 |
| 4000×3000 页面的 1512×1134 预览图，即 DSH 请求未分块文件时的尺寸 | 1001 |
| 任意图片，provider 上限 | 1024 |

若 DSH 或 provider 会对某张覆盖切片重采样或投影，工具会抛出 `RangeError`：每张切片的两条边都是 42 的倍数，面积不小于 544×544 像素，且在 1024 token 之内，提供方只做 patch 切分。全局预览是把整图缩放到 DSH 请求未分块文件时的尺寸，因此它的 token 与直接附上该文件相同，提供方的预处理方式也相同。有两类情况会改变这个尺寸：模型路由设置了 `imagePixelBudget`（例如 `low`）时请求目标更小；源图超过 DSH 归一化的 4,194,304 像素预算时，目标按归一化后的尺寸计算。直接调用 `./core` 且未传 `overviewTarget` 时预览等于源图尺寸，超过 50 MiB 会被 DSH 拒绝。不缩放保证以附件存储的默认归一化预算为前提；如果 profile 调低了 `normalizedImageMaxPixels` 或 `normalizedImageMaxDimension`，已保存的切片仍可能被缩小，此时估算按保存后的尺寸计价。不缩放检查和估算都基于默认的 high/original detail 路由：当模型路由设置一个会缩小请求目标的 `imagePixelBudget`（例如 `low`，512×512）时，请求尺寸会改变，计费也可能不同，而这两项检查都不读取该设置。接口返回的 `usage` 仍是最终依据。

## 实现逻辑

1. PNG/JPEG/BMP/GIF/TIFF 使用 Jimp 解码，WebP 使用随包 WASM 解码。
2. 应用 EXIF 方向，并拒绝超过 1 亿像素的异常图片。
3. 规划覆盖切片：枚举所有满足面积下限与 token 上限的 42 对齐形状，保留重叠满足 `overlapRatio` 与 `minOverlapPixels` 的方案，取总视觉 token 最少者，依次按图片数、切片方正程度打破平局。
4. 没有合法切片时，改为把整图作为一张图片返回，并标记为 `mode=single reason=source-below-minimum`。
5. 审计覆盖率、编码 PNG 附件，并按批返回坐标和状态；预览图是整图在未分块请求尺寸下的版本，当一张覆盖切片已覆盖整图时跳过。

插件保证几何意义上的像素覆盖，以及切片在提供方一侧不被改变，但不能保证模型语义上识别每个字符。模糊、压缩伪影、异常字体和模型错误仍需人工复核。

## 限制

- 当源图放不下任何面积不小于 544×544 像素的 42 对齐切片、源图本身在 4096 像素单边请求上限之内，且提供方的 1024 token 上限不会改变这张图时，源图会作为单张图片返回，并标记为 `mode=single reason=source-below-minimum`。因此较小的源图不会被分块。
- 只有突破某个配置边界才能分块的源图会被拒绝，并以 `RangeError` 指明该边界：超过 `maxTileAspectRatio` 的长宽比、最小重叠导致的无效切缝、超过 `maxTotalTiles` 的切片数、超过 4096 像素的单边，或单张超过 1024 token。
- 若切片 PNG 超过 2 MiB，DSH 会在请求前把它重新编码为质量 85 的 JPEG；文字页面远低于该值，密集的摄影类切片可能超过。
- 把重叠向上取整到 42 像素整格，会使实际重叠不小于配置值，在很小的切片上会明显更大。

## 证据与复现

- [v2 技术报告](docs/DSH视觉分块插件v2技术报告.md)
- [五模型密集文字补充报告](docs/密集文字识别五模型补充报告.md)
- [密集文字原始矩阵](benchmarks/dense-text-matrix.json)
- [五模型原始矩阵](benchmarks/five-model-matrix.json)
- [实验运行说明](experiment/README.md)

公开仓库包含汇总结果和可复现生成器，不包含 API 密钥或本地缓存。两份报告与两份矩阵都是在移除自适应策略与密集区域切片、以及工具结果改为语言中立的 key=value 块之前测得的，描述的是本版本已不再提供的配置和输出格式。

## 开发与测试

```shell
npm install
npm test
npm pack
```

测试覆盖几何完整性、切缝重叠、安全上限、确定性批次、无损切片几何、WebP/WASM、EXIF 方向和 DSH 工具渲染。参与开发请看 [CONTRIBUTING.md](CONTRIBUTING.md)，安全问题请看 [SECURITY.md](SECURITY.md)。

## 许可证

MIT
