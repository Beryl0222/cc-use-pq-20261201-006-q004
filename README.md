# 标记热图工作台

阅卷模型给出每个像素的标记 logit 后，工作台按版式提取选项核心和背景环，判断空白、有效标记或待人工复核。它提供稀疏扫描、整页积分表、低内存条带积分表三条 CPU 路径，同时返回覆盖率计算所需的原始计数、背景均值和分数。版式登记、带真值的候选校验、版本发布和在线批次使用同一套算子契约。

项目自带合成版式和本地验证程序，可以在无网络环境中构建和运行。运行时只使用 Node.js 内置模块。开发和验证使用 Node.js 22 与锁定的 TypeScript 5.9.3。

## 运行

在依赖已准备的工作区执行以下命令。构建输出位于 `dist/`。

```sh
npm test
npm run build
npm run accept
npm start
```

`npm run accept` 使用测试阶段编译的本地驱动，启动构建产物，经过真实 HTTP 入口完成校验、发布、批量判读和人工确认，再重启服务核对历史证据。驱动使用自动分配的回环端口与临时目录。

服务默认在 `127.0.0.1:4310` 监听，仅用于受信的本地调用。可设置 `MARK_PORT`、`MARK_LEDGER`、`MARK_SCRATCH_BYTES`、`MARK_WORK_UNITS`。默认账本目录是当前目录下的 `mark-ledger/`，默认算子临时表预算 4 MiB，单批次工作量上限 400 万单位。账本应放在支持硬链接和目录同步的本地 Linux 文件系统。

## 版式和数值契约

- 版式由标识与正整数修订唯一确定。参考画布最多 262,144 像素。题目和选项保持声明顺序，每题给出允许标记数量。选项核心是半开矩形，扩展后的背景环必须留在参考画布内，且不能包含其他选项的核心。相邻背景环可交叠。
- 页面输入包含宽、高、`dx`、`dy` 和按行展开的 `logits`。坐标在参考位置上加偏移后裁剪到输入页面。超出页面和显式 `null` 都缺少证据。覆盖率的分母是参考窗面积，分别计算核心与背景环，裁剪不会缩小分母。
- 有限 logit 范围为 `[-32, 32]`。先归一到 IEEE 754 单精度，再将 sigmoid 概率舍入到十亿分之一的整数单位。最大页的累加和可由 IEEE 754 双精度精确表示。各路径得到相同的计数和整数和。
- 每个选项的分数取核心均值减去背景环均值，负值置零并四舍五入到小数点后六位。分数等于清空阈值可作为空白候选，等于标记阈值可作为标记候选。核心或环覆盖不足、阈值之间的不确定分数、超限多标记或单选分差太小时，整题进入人工复核。
- 每批最多 32 页，输入累计最多 1,048,576 像素。稀疏路径按窗口访问；整页路径构建整页前缀计数和整数和；条带路径重用较小积分表，只处理有窗口的条带。自动规划按单页工作量和临时表内存选择，按整批累计工作量接纳。工作单位计算像素访问和积分表角点查询，服务进程内存及响应耗时取决于实际请求规模。

### 异形答题格的离散权重模板

除旧矩形版式外，版式可携带 `templates` 数组（等价别名 `weightTemplates`），每个模板是 `{id, revision, width, height, weights}`：`weights` 为行优先、长度 `width*height` 的 **16 位无符号整数**（`0..65535`）数组，`0` 表示参考域里有意留白，非零值表示该参考像素参与区域归约的程度。选项用 `weighted: { core: Placement, ring: Placement }` 分别引用核心与背景模板；`Placement` 为 `{template, x, y, overrides?}`，`x/y` 是模板网格左上角在参考画布中的坐标，`overrides` 是 `[{x,y,weight}]` 形式的实例级补丁（坐标相对模板网格，补丁权重可为 0）。不同选项可在不同平移位置引用同一模板，同一模板也可被同一选项的核心/背景或多个选项复用；也接受 `coreTemplate/ringTemplate`、`templateId`、`patches` 等等价报文形态。

- 模板平移网格必须完整位于参考画布内。校验按**正权重足迹**而非外接矩形：任一背景区域的正权重像素不得落在任何选项核心的正权重像素上（同一选项的核心与背景也不例外），不同选项核心足迹不得重叠；相邻背景环（乃至同一像素被多个模板窗口覆盖）允许交叠，归约时每个窗口按各自权重独立累计，互不借值。
- 加权区域的覆盖率分母是该实例（应用补丁后）的**参考权重和** `Σw`；裁剪与显式缺测只把对应单元格的有效权重置零，不缩小分母。加权均值为 `Σ(w·q) / Σw / 1e9`，其中 `q` 是概率整数单位。
- `Σ(w·q)` 在大模板上可超过 `Number.MAX_SAFE_INTEGER`（上限约 `1.72e19`）。加权归约全程使用 `BigInt` 给出精确的 `effectiveWeight`、`referenceWeight`、`mass`（JSON 中为十进制字符串），六位分数与覆盖率阈值比较也用整数有理运算完成，恰好在阈值上不会因近似累加改变结论。稀疏逐像素、整页概率缓存、条带切片三条路径共用同一逐单元格归约函数，掩码与边界谓词完全一致，`QuestionResult` 摘要跨路径逐项相同。
- 共用模板的展开单元格清单与权重和按模板内容摘要在进程内缓存并被所有平移实例、所有路径复用；整页路径额外构建一次概率单位缓存（`Uint32Array`，缺测用哨兵），条带路径只分配行预算内的积分表。规划成本仍计入 `MARK_SCRATCH_BYTES` 与 `MARK_WORK_UNITS`，低内存设备可只选稀疏/条带。
- 校验与画像请求可带 `devices: [{id, scratchBytes, visits}]`（1..4 个设备类），证明与画像返回每个设备对 `sparse/integral/striped/auto` 的可执行条件、逐页选中内核与成本，使同一批含稀疏页和密集页的候选能在两类设备上比较。

### 取证、模板核对与主管范围

- `POST /v1/templates` 登记不可变模板修订（`GET /v1/templates/:id/:revision`、`GET /v1/templates` 列表）。同 `id+revision` 同内容等价重试返回 200；同修订不同权重返回 409。版式也可内联模板，或在 `templates` 中以 `{id,revision}` 引用已登记模板，入账时解析为自包含定义；资格证明绑定每个模板的完整摘要清单，模板改权重必须走新修订/新版式，旧证明不能凭相同标识或前缀借给新版本。
- `POST /v1/traces`（别名 `/v1/forensics`、`/v1/trace`、`/v1/audits`）对某道题反查取证：请求 `{run?, page?, question, image}`（或 `{layout, question, image}`；`image` 是调用方保留的原始页面张量，服务不持久化热图）。返回每个核心/背景区域的全部单元格状态（`observed/missing_mask/out_of_page/zero_weight`）、精确贡献，以及按物理像素分组的多窗口贡献列表、`missing`（非零权重却缺测/越界）与 `intentionalZeros`（模板零权重或实例补丁清零）清单，并用精确稀疏路径重算与批次已存证据核对一致性。
- `POST /v1/templates/impact`（别名 `/v1/template-impacts`、`/v1/template-diffs`）核对一段模板权重更正的影响：请求 `{current, candidate}` 或 `{current, patch:[{x,y,weight}]}`，可附 `pages` 原图与 `layouts` 限制。报告枚举所有登记版式中引用该模板内容的平移实例，给出模板理论受影响窗口、被实例补丁中和的单元格，以及逐页 `before/after` 精确权重与质量、`changed` 标志和 `clipped/masked` 未变化原因，并在同一工作量预算内重算题目级判读差异。
- `POST /v1/scopes`（别名 `/v1/approvals`）提交主管 `{id, supervisor, layout, certificate, kernel?, annotations:[{page, labels}]}`：服务核对加权证据证明通过且模板摘要与版式一致，再用主管独立标注逐题比对判读与跨路径摘要，返回 `approved` 与阻断原因并写入账本；`GET /v1/scopes/:id`、`GET /v1/scopes` 查询。`POST /v1/releases` 的激活报文可选带 `scope`，提供时范围必须已批准且与版式、证明匹配。已归档批次始终按批次固定的版式修订、模板权重和当时证据解释，重启与复算不依赖当前模板内容。

## HTTP 工作流

创建请求接受 UTF-8 JSON。普通标识符使用 1 至 64 位英数字、下划线、点或连字符，首位为英数字。创建成功返回 HTTP 201，等价重试返回 HTTP 200，响应含 `data` 和 `replay`。参数不合格返回 422，状态冲突返回 409。请求体上限为 16 MiB。

| 入口 | 请求与结果 |
| --- | --- |
| `POST /v1/layouts` | 直接登记版式对象。可从 `fixtures/layout.json` 查看本地合成格式。 |
| `GET /v1/layouts/:id/:revision` | 查询不可变的指定修订。 |
| `POST /v1/suites` | 登记 `{id, layout:{id,revision}, samples:[{group,page,labels}]}`，每页每题给出 `{question,kind,marks}`。 |
| `GET /v1/suites/:id` | 查询校验集指纹、分组计数和真值计数。 |
| `POST /v1/qualifications` | 提交 `{suite,kernel}`；服务重算参考核、候选核和分组结果，返回证明。 |
| `GET /v1/qualifications/:certificate` | 查看已保存的校验结果与失败原因。 |
| `POST /v1/releases` | 提交 `{layout,generation,certificate}`，其中 `generation` 是当前发布代，首次为 0。 |
| `GET /v1/releases/:id?limit=20&before=2` | 按发布代逆序翻页，`before` 为排他的上界。 |
| `POST /v1/profiles` | 提交 `{layout:{id,revision},pages,devices?}` 比较各路径的工作量、临时表内存和判读证据；稀疏参考超预算时，差异字段为 `null`。`devices` 可给出多类设备预算与可执行条件。 |
| `POST /v1/templates` | 登记不可变权重模板修订 `{id,revision,width,height,weights}`；`GET /v1/templates/:id/:revision` 与 `GET /v1/templates` 查询。 |
| `POST /v1/templates/impact` | 提交 `{current,candidate}` 或 `{current,patch,pages?,layouts?}`，核对模板改权重对所有平移实例的覆盖/质量影响及裁边、掩码未变化窗口。 |
| `POST /v1/traces` | 提交 `{run?,page?,question,image}` 或 `{layout,question,image}`，用原始图反查单题的逐像素权重贡献、零权重留白与缺测分类；别名 `/v1/forensics`。 |
| `POST /v1/scopes` | 提交主管独立标注与加权证明 `{id,supervisor,layout,certificate,kernel?,annotations}`，校验后登记可投产版式范围；`GET /v1/scopes/:id`、`GET /v1/scopes`。发布报文可选 `scope` 绑定范围。 |
| `POST /v1/runs` | 提交 `{id,mode,layout,pages}`。`preview` 用指定修订和可选 `kernel`，`live` 用版式标识和可选预期 `generation`。 |
| `GET /v1/runs/:id` | 查询批次固定的修订、发布代、原始判读计数和运行成本。 |
| `GET /v1/runs/:id/pages/:page` | 查询原始算子判读、覆盖计数和复核原因。 |
| `GET /v1/runs/:id/reviews?state=pending&offset=0&limit=20` | 查看在线批次的人工复核队列及合并确认后的判读计数。默认 `state=all`。 |
| `POST /v1/reviews` | 提交 `{run,page,question,reviewer,kind,marks,evidence}`。`evidence` 来自复核队列，标记选项依批次固定的版式确认。 |
| `POST /v1/replays` | 重送原请求，使用原版式、算子路径和预算重算，对照已保存结果。实际复算仍受当前服务预算约束。 |

校验集类别为 `clean`、`offset`、`masked`。只有覆盖三组及空白、标记、人工复核三种真值类别，逐题标签及算子证据都一致，证明才可发布。自动路径的证明需要在同一批校验样本上额外验证整页与条带路径。常用 `kernel` 值为 `auto`、`sparse`、`integral` 和 `striped`。

在线提交在写入账本时锁定发布代。重送相同批次标识及等价输入会读回原结果。标识重用但张量或条件变化时返回冲突。人工确认独立写入账本，保留当次算子原始判读；改版后仍依当次题目和选项确认。工作台记录校验张量、业务结果以及在线输入摘要，在线原始张量由调用方保留。审计复算须重新提供原始输入。

### 紧凑批次报文

`/v1/runs` 和 `/v1/replays` 也接受 `application/vnd.mark-heatmap.batch`。报文依次是 ASCII 魔数 `MHP1`、四字节小端无符号 JSON 头长度、UTF-8 JSON 头、逐页连续的四字节小端 IEEE 754 单精度像素。头与 JSON 批次请求字段保持一致，各页描述只带 `id`、`width`、`height`、`dx`、`dy`。头上限 32 KiB。约定比特模式 `0x7fc00000` 表示缺测，其他非有限值和尾部多余字节均会拒收。两种编码的等价热图共享批次输入摘要。

## 实现位置

- `src/operator/` 处理版式坐标、掩码证据、CPU 路径和业务判读。`weights.ts` 是离散权重模板、BigInt 精确归约与阈值有理比较；`weightedRun.ts` 是加权/混排页面的稀疏、整页缓存与条带切片路径；`trace.ts` 提供逐像素取证；`impact.ts` 提供模板更正的全平移实例影响核对；`devices.ts` 比较多设备预算下的可执行条件；`weighted.ts` 是统一门面。
- `src/release/` 管理真值样本、跨路径核验及版本准入。`templates.ts` 管理模板记录与资格模板清单，`scopes.ts` 管理主管独立标注与投产范围。
- `src/workbench/` 管理批次锁定、证据复算、人工确认与账本恢复；模板与投产范围作为新的账本事件持久化，归档批次保留当时的权重与证据。
- `src/transport/` 提供本地服务和二进制协议解码。
- `tests/operator/` 用独立逐像素参考校验计数和数值语义（含 `weighted.test.ts` 的 BigInt 精确性与三路径 parity）。`tests/workflow/` 覆盖版本并发、拒绝路径、重启、两种客户端格式、实际服务入口，以及 `weighted.test.ts`/`weighted-http.test.ts` 的模板版本、取证、影响核对与主管范围闭环。
