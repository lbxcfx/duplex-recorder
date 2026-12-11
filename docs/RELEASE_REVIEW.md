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

以 `docs/product-spec-v3.0.md` 为基准逐模块比对，定位并修复 9 项逻辑缺陷：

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

## 5.2 2026-12-11 变更：闭麦不传不录、交付流水线去掉 VAD

**闭麦不上行、未开麦不录制**（节约带宽与存储）
- 客户端：整帧处于闭麦的实时媒体帧不再上行（此前发全零帧，每人 ≈0.77 Mbps）。跨开/闭麦边界的帧照常发送；恢复上行的首帧带 `muted_frames`（紧邻其前未发送的帧数）。worklet 的 FRAME 消息新增 `silent` 标记；硬上限兜底（forceCapture）不标 silent，照常上行。
- 服务端参考轨：`muted_frames` 区间记为数字静音（音频 0、mask=0），与此前发全零帧时逐位一致，不计入 `lossFrames`（另计 `mutedFrames`）；声明值钳到 seq 缺口之内，缺口中更早的部分仍标 loss。
- 全程未开麦（无分段、无分片）的参会人：不落参考轨（此前每人整场全零参考轨，45 分钟 ≈ 260MB），不进 `manifest.speakers` 与交付物，只在 `manifest.skipped_speakers`（假名 person_id + `reason: never_unmuted`）与标注 `skipped_speakers` / `qa.skipped_speaker_count` 留名。全员未开麦时流水线以 `blocked_stage: input` 结束、不产出交付物。
- 首次开麦前的参考轨区间由"mask=0 的全零"变为"mask=1（无数据）"；流水线只在开麦区间内使用参考轨，交付物不受影响。
- 兼容：旧客户端（不带 `silent` / `muted_frames`）行为不变。

**交付流水线不跑 VAD**
- 删除：`speech_duration_sec`、`is_valid_speaker`、`interactions`、`qa.valid_speaker_count` / `valid_person_count` / `overlap_ratio` / `interruption_count` / `suspected_processing_detected`、meta 的 `valid_speaker_count`，以及 CLI 参数 `--vad` / `--vad-model` / `--strict-vad`。
- 随之停用的判据："有效语音占比 < 25% 作废"（第三层硬门禁）与"疑似被处理"检测（未标定、原本只告警）。"时长 < 5 分钟作废"只看时长，保留。
- Δ2 对齐只按参考轨 mask==0 选窗，静音窗由零能量检查与 PSR 门限剔除；合成数据实测偏差 ≈2 采样 / ≈2ppm，远低于 5ms 残差门限。
- 频谱质检改用整条开麦数据；参考带完全无能量（数字静音）时不下结论，避免 0/0 被误判为窄带硬拦截。
- `src/pipeline/vad` 保留，供需要时对交付轨另行统计；统计结果可经 `PUT /api/session/:id/qa` 回传 M5 报表。

## 5.3 2026-12-11 变更：交付 48k、会中实时语音与参考轨 16k（方案 v3.1）

- **契约**：`OUT_SAMPLE_RATE` 48000；新增 `LIVE_SAMPLE_RATE` 16000 / `LIVE_FRAME_SAMPLES` 320；`RECORDER.MAX_SAMPLES_PER_PART` 4,800,000（300s@16k）；派生量改为 `targetSamples`（48k）、`refSamples`（16k）、`maskLength`（按 320）。旧名 `targetSamples16k` / `refSamplesRaw` 删除。JS / Python 两侧一致性自检新增 LIVE 帧、RAW%LIVE、OUT==RAW、截止频率 < LIVE/2 等断言。
- **客户端**：`Decimator3`（95 抽头 Blackman 窗 sinc，7kHz 截止）移到 `src/client/capture/decimate.js`，媒体帧在发送前抽取为 320 采样；`rtpTs` 走 16k 时钟（`floor(idx48/3)`），`seq` 不变；帧另带 48k 的 `endSampleIndex` 供房间计时。本地分片仍为 48k 原样。
- **服务端**：transport 校验 `samples === 320`，直接转发（不再每成员维护抽取器）；参考轨录制器 16k；manifest `schema_version` 2.0、`target_samples`、`sample_rate`、`ref_sample_rate`，I3 校验 part `sample_rate == 16000`。
- **流水线**：`load_ref_track` 在 16k 域拼接与校验后用 soxr VHQ 流式升到 48k（与理想内插 0 lag、残差 −80dB）；交付不再重采样，`resample_to_16k` 删除；分轨算完即写盘，混音逐轨读回累加；串音在 16k 分析副本上算。**混音读回不用 `np.memmap`**——共享存储上 mmap 返回 ENODEV（全链路测试实测）。
- **不兼容**：旧客户端（发 960 采样帧）会被 transport 拒收，须与服务端同时升级；1.0 manifest 被流水线拒收（旧场次须用旧版流水线处理）。
- **已知取舍**：客户端抽取 FIR 群时延 ≈1ms（47 采样 @48k），对所有人相同，由 Δ2 对齐吸收；热备补洞区间只有 < 8kHz 内容（标注 `source=ref`）。

## 5.4 2026-12-11 变更：会中界面（话筒电平、会中换麦、移动端布局）

- **话筒图标**（`src/client/ui/micicon.js`）：竖直矢量话筒，开麦时胶囊内绿色随人声电平涨落（与会前检测同口径，底噪/非人声不涨），闭麦红色 + 斜杠。工具栏、成员卡片、成员列表共用；他人电平取自下行实时语音（收听关闭时不可得）；说话者头像亮绿圈。替换了 emoji（🎤 自带斜角、无 emoji 字体时显示为方框）。
- **会中换麦**：话筒旁 ^ 菜单（桌面"设备"按钮、移动端"更多 → 选择麦克风"同入口）列出麦克风并可切换；`CaptureEngine.restartInput` 切换后记住新设备（拔线自动重连沿用新设备）。**规则变更**：此前要求"换麦须重新入会"。现在每次切换记入元数据 `device_switch_events`（`audio_sample_index` / 新旧设备名 / `reason: user|auto_reconnect`），入会设备记 `mic_device_label`，均进 manifest。流水线标注只输出切换时刻 `device_switch_sec` 与 `qa.device_switched_speakers`，并告警；**设备名不进交付物**（蓝牙设备名常含人名）。
- **移动端布局**：成员宫格按人数分档放大铺满（1/2 人单列大卡，3–4 人双列）；工具栏"邀请/设备"收进"更多"；顶栏去掉与"采集中"重复的"进行中"（异常状态仍显示），会议号收进"邀请"；"收听他人：开"缩为"收听：开"不再折行。头像取色改 FNV 哈希，相近 identity 不再撞色。

## 6. 运行方式

```bash
npm run serve          # http://127.0.0.1:8080（PORT/HOST/STORE_ROOT 可配）
npm test               # JS 单测
python -m pytest tests/ -q                    # Python 全量
python -m src.pipeline.cli --manifest <m.json> --store <root> --out <dir>
```
---

## 6. 第三轮：上线加固（2026-12-10，在线会议形态 + 多会议并发）

本轮以"像腾讯会议/Zoom 一样按会议号开会、多会议并发、可稳定上线"为目标，重新审查前端、服务端、离线流水线三层，并以**真浏览器端到端 + 服务端压测**验收。

### 6.1 服务端

| 问题 | 后果 | 修复 |
|---|---|---|
| 参考轨整场常驻内存且会后不释放（每人每分钟 ≈5.8MB） | 多场会议后进程 OOM | 旧页**异步**落盘（`spool/`）+ 页缓冲复用池；finalize 后释放；每人常驻 ≤3 页 |
| 重启后已落盘参考轨索引丢失 | manifest 永久违反 I3，交付不了 | `.done.json` 完成标记 + 启动 `rehydrate()`；录制中崩溃从落盘页恢复，掩码只覆盖已落盘区间 |
| 从未发媒体帧/重启丢失的说话人无参考轨 | 同上（I3） | finalize 按说话人幂等补齐整场"全 loss"参考轨；同一会话 finalize 串行 |
| 24h 尾块超时在重启后被推迟"旧进程运行时长" | 交付延迟 | `uploadingSinceMonoMs` 随时钟重定基 |
| CREATED 状态的媒体帧以 now 充当 T0 写参考轨 | 参考轨永久错位 | 只接收 RECORDING 期间的帧；越过硬上限的帧丢弃（防内存撑爆） |
| 任何参会人可结束全场；运维接口免鉴权；WS 录制 Bot 免鉴权；identity/speakerId 由客户端自报 | 误操作/恶意关房、冒充他人写数据 | 主持人才能结束会议；`ADMIN_TOKEN` / `RECORDER_TOKEN`；identity/speakerId 绑定账号 |
| 同步 scrypt 每次登录阻塞 75ms；无失败节流 | 入会高峰卡住全体实时语音；可暴力破解 | 线程池异步哈希；5 次失败锁 15 分钟 |
| 半开 TCP（手机断网）永远算在线 | 全员离开/在线人数判定失真 | 服务端心跳：10s 无数据发 ping，30s 判失联 |
| 参会人听不到彼此 | 不是"在线会议" | 服务端 48k→16k 抽取（FIR）按源下行转发，接收端积压即丢帧 |
| 结束后仍可加入、房间对象/报表不释放或重启即丢 | 会议无法自动关房、报表丢失 | 已结束会议拒绝加入；空房释放；manifest / QA 持久化并在启动时恢复 |

### 6.2 浏览器客户端

- **致命缺陷（真浏览器 E2E 发现）**：采集 worklet 转移缓冲后读取 `pcm.length`（已分离 → 0），采样索引永不前进，分片/分段/参考轨全部错位。已修复，并新增以真实 transfer 语义运行 worklet 的单测（旧实现 3/3 失败）。
- 每次入会独立 identity/speakerId；入会顺序"先设备后入房"且失败全量回滚；WS 超时/指数退避重连/背压丢帧。
- 本地索引与房间时间轴对齐（晚入会者此前与房间时间轴差数秒至数分钟）。
- 断点续传：元数据快照 + **每 5s 在录分片检查点**（刷新/崩溃丢失窗口 30s → ≈5s），回主页时自动续传残留库。
- 入会即闭麦的幽灵分段、AudioContext 挂起/设备无输入（记为 `capture_gap_events`）、IndexedDB 写失败≠溢出、结算无限重试。
- 主持人/参会人角色（结束会议 vs 离开会议）；实时收听（抖动缓冲 + 独立播放上下文，入会前提示佩戴耳机）。

### 6.3 离线流水线

- 贴回 drift 符号错误且 drift 被补偿两次（45min/30ppm 末端错位约 160ms）→ 修复，注入 ±100ppm 后尾端残差 ≤2 采样。
- 内存：10 分钟双人 3.2GB → 0.6GB（按说话人流式处理、分块互相关）；交互统计 O(n²) → 双指针。
- 中文主题命名崩溃、多会话 path_mapping 互相覆盖、失败残留半套交付物（改为暂存目录原子发布）、Silero 缺依赖崩溃等。
- 新字段：`person_id`（同一人多次入会归并）、`capture_gap_events`、`capture_sample_rate_hz`。

### 6.4 验收证据

| 项 | 结果 |
|---|---|
| Node 单测 / 集成 | 433+ / 8 全过 |
| Python 单测 / 集成 | 108 过（7 Silero 用例缺 onnxruntime 跳过）/ 12 过 |
| 服务端压测：3 会议 × 15 人 × 90s 实时上行（2250 帧/s）+ 全量下行 | 下行送达率 100%；参考轨 45/45 整场等长；事件循环 p99 ≈14ms、最大 ≈90ms；RSS ≈420MB |
| 真浏览器 E2E（2×Chromium，5.5 分钟会议，中途刷新重进） | 入会、互听、离开/结束、残留续传、自动关房、manifest 校验、流水线交付全部通过 |

### 6.5 遗留与上线前须知

1. **单进程单机部署**：压测上限约 3 场 × 15 人（单核）；更大规模需按会议分片到多进程/多机（会话状态目前在进程内 + 本地 WAL）。
2. **下行为未压缩 16k PCM**：每人下行 ≈256kbps ×（N−1），15 人会议约 3.6Mbps；弱网用户建议后续换 Opus 或接入 SFU（LiveKit）。
3. **必须佩戴耳机**：回声消除按采集契约关闭，外放会把他人声音录进本人轨道。
4. 参会人中途崩溃且**再也不回来**时，其上一尝试缺元数据，会议要等 24h 超时才按截断规则收尾（数据由参考轨热备兜底）。
5. 客户端 md5 仍在主线程（每 30s 一次 2.88MB），低端手机偶发卡顿；iOS Safari / Firefox 的回退路径未在真机验证。
6. 端到端测试使用假麦克风；正式上线前仍需按方案 M1 PoC 用真实设备做一次多机实测（跨端偏移 `e_i`、自检阈值标定）。
