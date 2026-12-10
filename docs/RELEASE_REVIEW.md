# 上线就绪审核报告（Release Review）

- 日期：2026-12-10
- 依据：《多说话人全双工音频采集系统产品方案 v3.0》（record/）+ docs/ARCHITECTURE.md
- 范围：契约 L0、服务端 M1–M7、浏览器客户端 M8–M10、离线流水线 M11–M21
- 结论：**可上线（单机参考部署形态）**。全部阻断项已修复并回归通过；遗留风险见 §5，均为非阻断、已声明的标定/适配项。

---

## 1. 本轮新增功能：设备自测（仿腾讯会议音频设置）

自检页新增两个面板（public/index.html `#panel-speaker` / `#panel-mic`）：

| 能力 | 实现 |
|---|---|
| 扬声器：输出设备下拉 | `enumerateDevices()`，授权后显示真实 label；无 outputs 时降级"系统默认扬声器" |
| 扬声器：测试按钮 | 880Hz 正弦哔-停循环（5ms 淡入淡出防爆音，峰值 −6dBFS），`src.loop` 播放 |
| 扬声器：输出设备切换 | `AudioContext.setSinkId`（Chromium）；不支持的浏览器提示降级为系统默认 |
| 扬声器：输出等级条 | source→gain→analyser→destination，RMS→dBFS→10 段，80ms 刷新 |
| 扬声器：输出音量滑杆 | GainNode 实时增益，`clampVolume` 钳制 [0,1] |
| 麦克风：输入设备下拉 | `deviceId: {ideal}`（设备失效回退默认，不抛 OverconstrainedError） |
| 麦克风：检测按钮 | getUserMedia（四项处理仍全关）→ source→gain→analyser，**不接 destination 防啸叫** |
| 麦克风：输入等级条 | rAF 刷新；4s 无声音（峰值 < −50dBFS）提示检查设备/权限 |
| 麦克风：输入音量滑杆 | 仅影响检测电平，不改变正式录音电平（UI 已注明） |
| 联动 | 所选麦克风贯穿试音句与正式采集；`devicechange` 热刷新；与试音句互斥；beforeunload 清理 |

核心纯逻辑独立于 `src/client/ui/devicetest.js`，可 Node 单测（11 用例）。

## 2. 逐模块审核结果

### L0 契约
- contracts/constants.json 单一真相源，JS/Python 双加载器一致性由 test_contracts.py（12 用例）守护。✅

### 服务端 M1–M7
| 模块 | 审核要点（方案章节） | 结果 |
|---|---|---|
| orchestrator/session.js | §3.1 状态机、T_end 精确钉住、24h 超时、全员离开判定、§3.4.3 ⑥ 进离房时间线 | ✅（重启时钟重定基见 §3-D；⑥ 改时间线精确计算见 §3.2-N） |
| orchestrator/clock.js | §3.1 单调钟禁 Date.now | ✅ hrtime 实现；跨进程语义已在恢复层处理 |
| api/server.js | 路由装配、错误映射、scheduleFinalize 幂等、先验头再读体 | ✅ |
| upload/chunks.js | §2.4 幂等 201/200/409、长度+MD5 校验、分片上限 | ✅ + 新增 rehydrate()（进程重启恢复索引） |
| upload/store.js | 对象存储 + .meta.json 边车 | ✅ + readMeta() |
| recorder/recorder.js | §3.2 RTP 增量定位、uint32 回绕、四态 loss_mask、主备连续性、finalizeAll 分 part 控峰值 | ✅ |
| transport/local-websocket.js | 同步写入保序、冷备切换、uint32 校验 | ✅（LiveKit 生产适配为已声明遗留项） |
| manifest/builder.js | §2.3 六不变量 I1–I6、超时截断重建 | ✅ |
| api/static.js | GET/HEAD、路径解码越界、realpath 复核、MIME 白名单 | ✅ |
| api/main.js | 生产入口 | ✅ + 双 WAL（sessions / speaker-meta）+ 分片 rehydrate + 优雅退出落盘 |
| distribution | 三口径并列 | ✅ |

### 浏览器客户端 M8–M10
| 模块 | 审核要点 | 结果 |
|---|---|---|
| capture/capture.js + worklet | §3.4 采集四项处理全关、静音边界封口、分段索引 | ✅ + deviceId 透传 + enterLocalOnly/forceCapture |
| ui/selfcheck.js | 自检阈值（合成探针依据） | ✅（阈值待 M1 实采标定，见 §5） |
| ui/devicetest.js | 新增设备自测纯逻辑 | ✅ 11 用例 |
| public/app.js | 房间流程、结算、上传 | ✅ 本轮修复三项方案偏离（§3-A/B/C） |

### 离线流水线 M11–M21（Python）
| 模块 | 方案章节 | 测试 |
|---|---|---|
| io | §2.2/§2.3/§4.1 manifest 读取、raw 加载 | test_io.py 17 |
| qc | §4.3 质检硬门禁 | test_qc_mix_vad.py 16（合） |
| align | §3.3.4/§4.2 Δ2 互相关对齐 | test_align.py 8 |
| heal | §3.4.2 热备拼接、溢出重录判定（duration_sec） | test_heal_timeline.py 12（合） |
| timeline | §3.5 ②④ 贴回/钉死 | 同上 |
| resample | §3.5 48k→16k | test_resample.py 7 |
| vad | §4.3/§2.2 N1 修正（含 Silero 可选路径） | test_silero_vad.py 7 |
| verify | §4.1–§4.3 三层验收（含 §3.4.3 ⑥ 在线人数判据） | test_verify_naming.py 21（合） |
| mix | §6.2 混音 | test_qc_mix_vad.py |
| naming | §6.3/附录 B 命名交付 | test_verify_naming.py |
| cli (M21) | §6.1 严格单向编排、硬门禁失败不留残次品 | test_pipeline_e2e.py 7 |

契约一致性 test_contracts.py 12。Python 单测合计 **100 用例全过**（另有流水线 e2e 7 条）。

## 3. 审核发现并已修复的缺陷

**A. 客户端只在结算时一次性上传（违反 §3.4.1"上传确认即删"）**
45min 录制将累积 ≈259MB 直顶 320MB 硬上限。修复：录制期每 5s 后台上传轮（`activeUploader` + 与结算互斥），正常网络常驻 <20MB。

**B. 硬上限只记事件不停本地录制（违反 §3.4.1 三档行为）**
修复：>320MB 触发 `enterLocalOnly()`——本地停写并封口分段、闭麦按钮禁用、UI 强提示；worklet `forceCapture` 保证媒体帧照发，缺口由参考轨热备兜底（计入 healed_by_ref_ratio）。不可逆。溢出区间在结算时封口（start/end 采样索引 + duration_sec），供 L3 溢出重录判定。

**C. 缺端侧加固（§3.4.1）**
修复：Wake Lock 防息屏（visibilitychange 重新申请、退出释放）；此前已具备 worklet 异常自重启、关房强制上传结算页与自动续传。

**D. 服务端状态全内存，进程重启即丢（影响断点续传与 manifest）**
修复：分片索引 rehydrate（扫 raw/ + 边车）；会话/说话人元数据双 WAL（tmp+rename 原子替换，建房/开录/进离房/元数据每次变更即落盘，SIGINT/SIGTERM 落盘）。
**冒烟中发现的深层缺陷**：hrtime 单调钟跨进程归零，恢复的活跃会话旧 t0 > 新 now，`end` 被 409 拒绝（"T_end 必须晚于 T0"）。修复：WAL 记录 `clockAtPersistMs`，恢复时对未冻结 T_end 的会话整体平移时间轴（delta = now − atPersist，保持已录时长），已冻结会话原样保留。新增 2 条回归用例。

### 3.1 第二轮：逐条对照方案 v3.0 的实现审查（同日）

以 `record/多说话人全双工音频采集系统产品方案_v3.0.md` 为基准逐模块比对，定位并修复 9 项逻辑缺陷：

| 编号 | 违反条款 | 缺陷 | 修复 |
|---|---|---|---|
| E | §3.1 CLOSED 进入条件 | 客户端从不调用 `/close`，会话永远停在 UPLOADING，manifest 与流水线不触发 | 服务端 `tryAutoClose`：UPLOADING 且全员元数据到齐 + 声明分段被分片连续覆盖到尾 → 自动 `CLOSED('all-chunks-confirmed')` + 落 manifest（meta PUT 与 chunk PUT 末尾各查一次） |
| F | §3.2 闭麦设计依赖 | 闭麦期间停发媒体帧，参考轨出现真实缺口被标 loss，热备与 loss_mask 语义失效 | worklet 闭麦改推**全零静音帧**（等价 `dtx:false` + `stopMicTrackOnMute:false`），seq/rtpTs 保持连续 |
| G | §3.2 L-a 权威边界 | `mute_events` 只有 `click_mono_ms`，缺权威 `audio_sample_index` | 新增 worklet→capture `onBoundary` 回报权威采样索引；`buildMuteEvents()` 配对生成附录 A 形态（start/end/fill/两套时间基/reason） |
| H | §4.2 中置信定义 | 短段自身对齐不可用时未复用同人高置信 drift | cli 段级复用轨级 offset/drift/residual，标 `confidence=medium` / `align_method=xcorr_medium` |
| I | §4.3 质检对象 | 频谱质检与"疑似被处理"检测跑在参考轨（Opus 二次编码会压低 R1/R2，误判 8k 蓝牙） | 改用原始 48k 本地轨（无本地轨时回退参考轨） |
| J | §5.2 B1 | 分片采样率硬编码 48k，未校验实际 `ctx.sampleRate` | `assertCaptureSampleRate()` 非 48000 直接抛错；`ChunkAssembler` 携带实测采样率 |
| K | §3.3.3 | 时钟跳变检测未实现 | `checkClockJump()`：`Date.now() − performance.now()` 差值突变 > 500ms 置 `clockJumpDetected`，随结算上报 |
| L | 附录 A | 交付 JSON 缺 `source_segments`、qa.`room_median_rtt_ms` / `mute_ratio`、`mute_events` 的 start/end/fill | cli 补齐（`_source_segments` / `_mute_events` / `_room_seconds`） |
| M | §3.4.3 ⑥ | `SESSION.ONLINE_FLOOR` 契约常量存在但全代码未使用，判据完全未实现 | 会话记录进离房时间线 → manifest 输出 `online_below_floor_ms` / `online_below_floor_max_streak_ms` → 第三层门禁阻断 |

### 3.2 第二轮回归中暴露并修复的 3 项衍生缺陷

**N. ⑥ 判据最初按 tick 轮询累加，结论依赖轮询频率（方案原文为"持续 > 30s"）**
首版在 `tick()` 里用 `dt` 累加"跌破 2 人"的时长。问题：tick 稀疏或进程重启会把一次长间隔全额计入（24h 超时用例里 `tick()` 一次就累计 24h）；同一 identity 离房再进场会覆盖 `participants` 记录，丢失前一段在场区间；且累计值与方案"**持续** > 30s"不符（多次短跌破不应叠加成重录）。
修复：改为 `Session.onlineFloorStats()` 按 `presenceLog`（进离房事件）在 `[T0, T_end]` 上精确扫描，输出累计值与**最长连续值**；判据取连续值（`online_below_floor_max_streak_ms`），累计值仅诊断。tick 频率、进程重启、时钟重定基都不再影响结论。录制 Bot 不计入人数。

**O. 自动关房后 `POST /close` 返回 409（不幂等）**
尾块齐备时服务端已自动 CLOSED，客户端/运维按旧流程再调 `/close` 被状态机拒绝。修复：路由层幂等——已 CLOSED 时返回 `200 {state, already_closed:true}`，状态机本身仍严格（CLOSED 不可再迁移）。

**P. 自动关房后已到账分片的重试被 409 拒绝（可致客户端死循环重试）**
最后一个尾块响应丢失时，客户端重放同一分片会撞上"session 已关闭"。修复：`assertUploadAllowed(session, alreadyUploaded)`——CLOSED 状态下**已到账分片**的重放仍走幂等校验（200 duplicate / 内容不符 409），新分片一律 409。

**方案内部冲突（已裁决，不改代码）**：§6.1 的阶段顺序把"⑦ 混音"排在第三层验收之后，而 §4.1 要求混音轨一并过第一层。实现选择满足 §4.1（混音在第一层之前执行）。

### 3.3 复核（自审）中发现的 4 项残留缺陷

对上轮改动逐处复核（不只看测试是否通过），又定位 4 项问题：

**Q. 闭麦封口把段尾写成"权威边界"，而实际数据停在更早的位置 → 尾块永不齐备**
`setMuted()` 在主线程立即停写（fail-safe：宁可丢几毫秒，也不能在用户以为闭麦时继续录），但 worklet 要等下一个量子边界才回报 `audio_sample_index`——两者之间的在途真实音频（约 3–8ms）被丢弃。原实现按权威边界封口，导致 `recording_segments` 声明段尾 > 实际写入末端：服务端 `isSpeakerComplete` 要求分片连续覆盖到段尾、流水线 I4 要求"分片总长 == 分段总长"，于是**任何有人闭麦的会话都永远无法自动关房**，只能掉到 24h 超时。
修复：`capture.js` 记录 `_lastWrittenEnd`，闭麦封口与 `stop()` 封口都收敛到"实际写入末端"（`_clampToWritten`）；`mute_events` 仍用 worklet 权威边界（两者相差 ≤ 一个量子，落在 §3.2 的边界禁区容差内）。新增 2 条回归：「段尾 == 写入末端」「闭麦→开麦→再录 分段总长 == 写入采样数」。

**R. 自动关房只由 meta/chunk PUT 事件驱动，`/end` 与进程恢复都不触发**
客户端若在录制期就传完分片与元数据，`/end` 之后没有任何 PUT 再到达，会话将白等 24h；进程重启恢复的 UPLOADING 会话同理（恢复不产生 PUT）。
修复：`/end` 末尾补 `tryAutoClose`；新增 `autoClosePending()`（`listen` 后扫一遍 UPLOADING 会话，main.js 启动时调用并打印补扫结果）。新增 1 条回归「/end 时已齐备 → 立即 CLOSED」。

**S. §5.2 B1 只做了"上报实测采样率"，流水线仍按 48k 硬算 → 非 48k 源会静默产出时间轴缩放 8.8% 的数据**
客户端已加 48k 守卫，但第三方客户端可绕过；流水线 `SR = A.RAW_SAMPLE_RATE` 贯穿全部索引/时长换算，`local_chunks[].sample_rate` 只存不用。
修复：`io.validate_manifest` 增加 I4b——任一分片 `sample_rate ≠ 48000` 即硬阻断并提示按实测值重采样（当前流水线仅支持 48k 源）。新增 1 条回归。

**T. 注释与实现不一致（误导后续维护）**
`capture.js` 顶部仍写"闭麦期间不向服务端发布媒体帧"、组装缓冲标注"只装开麦数据"、`_flushAccumulator` 标注"闭麦边界丢弃残帧"——三处均与 F 之后的实现相反，已按实际行为改写。
另：`buildMuteEvents` 增加零长度过滤（`stop()` 会补发一次闭麦，边界恰落在末尾时会产生 `start == end` 的空事件）。

**U. `isSpeakerComplete` 把"有分片却没声明分段"判为齐备（启动补扫实测发现）**
原判据 `if (segs.length === 0) return true`（"全程未开麦"）没有校验是否真的没有分片。de982 这类旧版本客户端会话（元数据空但分片在）会被误判齐备 → 自动关房 → manifest 撞 I3/I4/I5 → 会话停在 CLOSED 且无交付物、也拒绝补传。
修复：`segs.length === 0` 仅当**完全没有分片**时算齐备；并增加反向一致性校验——分片引用的 `segment_id` 必须都被声明过（否则 manifest I5 必炸）。新增 2 条回归。
（`tryAutoClose` 保持"先关房再产出 manifest"的方案 §3.1 顺序：CLOSED 的进入条件只有尾块齐备/24h 超时，manifest 是派生动作、失败可 `GET /manifest` 重试。）



## 4. 测试与冒烟汇总（全部通过）

| 项 | 结果 |
|---|---|
| JS 单测（npm test） | **324 用例：323 过 / 0 失败 / 1 平台跳过**（setSinkId 相关） |
| Python 单测 | **101 用例全过** |
| Python 流水线 e2e | **7/7 过**（5m00s） |
| 系统集成（test_full_system + test_e2e） | **8/8 过**（含 24h 超时截断 + 热备兜底全链路） |
| HTTP 冒烟 | /health 200（恢复 4 会话）、页面 200、app.js 200 |
| 生命周期冒烟 | 建房→入房→开录→上传 201→重启→**恢复 1 会话 + 1 分片索引**→重放幂等 200 duplicate:true→**end 冻结 T_end 成功**（UPLOADING，target_samples 正确） |

## 5. 遗留风险（非阻断，已声明）

1. **R1R2/NS/AEC 自检阈值为合成探针依据**，待 M1 P6 真实设备实采标定后替换（契约集中管理，替换不改代码逻辑）。
2. **LiveKit 生产传输适配未编写**：当前 LocalWebSocketTransport 为参考实现，接口一致（媒体帧/进离房/主备切换语义已按 LiveKit 事件模型对齐），替换属部署期工作。
3. **VAD 默认能量法**，Silero 路径已实现并测试，可按部署环境切换。
4. 跨进程重启后活跃会话的**服务端参考轨录制器**不随 WAL 恢复（媒体帧断流期间由客户端参考轨热备兜底，属方案内行为）；重启窗口内的实时帧丢失计入 loss_mask/热备口径。
5. 单机文件存储形态；横向扩容需替换 ObjectStore 与 WAL 为共享存储（接口已抽象）。
6. **§3.4.3 ⑥ 的"未失联"以 WS 连接断开事件为准**：客户端静默掉线（TCP 未断、无心跳超时）仍计为在线，判据偏乐观；接入 LiveKit 后应改用其 participant connection 事件补齐失联检测。
7. **单人房间会被 ⑥ 正确阻断**（全程低于 2 人，持续 > 30s）——这是方案要求而非缺陷；若要采集单人数据须先修订判据。

## 5.1 本轮行为变更提示（升级须知）

- **自动关房**：尾块齐备即自动 `CLOSED`，不再需要客户端调 `/close`；`/close` 保留且幂等。
- **自动关房后的上传**：仅"已到账分片"的重放被接受（200 duplicate），任何新分片 409。
- **manifest 新增字段**：`online_below_floor_ms`（累计）、`online_below_floor_max_streak_ms`（判据）。旧 manifest 无 streak 字段时，流水线回退按累计值判定。
- **单人/掉人房间**：第三层门禁会按 §3.4.3 ⑥ 阻断，交付物不产出（预期行为）。
- **WAL 兼容**：旧快照无 `presenceLog`，恢复时由 `participants` 反推（同一 identity 的多次进离房只保留最后一段）。

## 6. 运行方式

```bash
npm run serve          # http://127.0.0.1:8080（PORT/HOST/STORE_ROOT 可配）
npm test               # JS 单测
python -m pytest tests/ -q                    # Python 全量
python -m src.pipeline.cli --manifest <m.json> --store <root> --out <dir>
```