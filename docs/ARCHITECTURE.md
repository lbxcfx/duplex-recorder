# 多说话人全双工音频采集系统 — 架构设计与模块接口契约

版本：v1.0
日期：2026-12-09
基线：`docs/product-spec-v3.0.md`（下称"方案 v3.0"）
范围：一期（纯真人录制）的可运行实现，含模块拆分、模块间接口契约、开发顺序与测试策略

---

## 1. 架构总览

### 1.1 分层与目录

```
F:\数据标注\duplex-recorder\
├── contracts/                 # 【L0 契约层】语言无关的唯一真相源
│   ├── constants.json         #   全部常量（采样率/块大小/阈值/门禁）
│   ├── schemas/               #   JSON Schema（manifest / annotation / upload）
│   ├── protocol.md            #   线协议（HTTP 上传 + WS 信令与媒体）
│   └── index.js / __init__.py #   各语言的常量与校验入口
│
├── src/
│   ├── server/                # 【L1 服务端】Node.js ESM
│   │   ├── orchestrator/      #   M1 会话状态机 + 房间时间轴
│   │   ├── recorder/          #   M2 参考轨录制器（RTP 写盘 + 四态 loss_mask + 主备）
│   │   ├── upload/            #   M3 分片存储（幂等 + 校验）
│   │   ├── manifest/          #   M4 manifest 汇总（流水线唯一输入）
│   │   ├── report/            #   M5 运营分布报表
│   │   ├── transport/         #   M6 媒体传输抽象 + 本地参考实现
│   │   └── api/               #   M7 HTTP/WS 服务装配
│   │
│   ├── client/                # 【L2 浏览器端】ESM，无构建步骤
│   │   ├── capture/           #   M8 AudioWorklet 采集 + 闭麦分段
│   │   ├── chunker/           #   M9 分块缓冲（IndexedDB）+ 上传
│   │   └── ui/                #   M10 房间界面
│   │
│   └── pipeline/              # 【L3 离线生产】Python 3.11
│       ├── io/                #   M11 PCM/WAV/mask 读写
│       ├── qc/                #   M12 R1/R2 频谱 + 疑似被处理
│       ├── align/             #   M13 Δ2 互相关 + 稳健回归
│       ├── heal/              #   M14 热备拼接 + 双门槛
│       ├── timeline/          #   M15 时间轴贴回 + 等长钉死
│       ├── resample/          #   M16 参考轨 16k→48k 升采样（soxr VHQ，流式）
│       ├── mix/               #   M17 归一化混音
│       ├── vad/               #   M18 VAD + 交互统计
│       ├── verify/            #   M19 三层验收
│       ├── naming/            #   M20 脱敏命名 + 路径映射
│       └── cli.py             #   M21 流水线编排
│
└── tests/
    ├── unit/                  # 各模块单测（node:test / pytest）
    └── integration/           # 端到端联调
```

### 1.2 核心架构决策

| 决策 | 选择 | 理由 |
|---|---|---|
| **媒体传输可插拔** | 定义 `MediaTransport` 接口，提供 `LocalWebSocketTransport`（参考实现）与 `LiveKitTransport`（生产适配） | 方案 v3.0 指定 LiveKit；但本机无 LiveKit 运行时。抽象后可完整跑通并测试全链路，且 LiveKit 适配只需实现同一接口 |
| **契约单一真相源** | 所有常量与 Schema 放 `contracts/`，JS 与 Python 都从它加载 | 避免两端阈值漂移（这是方案多轮评审反复出现的问题） |
| **manifest 是流水线唯一输入** | 服务端产出 `session-manifest.json`，流水线不接触任何运行时状态 | 离线可重放、可审计；也是"交付物可复核"的基础 |
| **本地轨与参考轨分离存储** | `raw/`（本地原始 PCM 分片）与 `ref/`（服务端参考轨 + mask） | 对应方案 §3.4 双轨热备；参考轨是拼接与对齐基准 |
| **无构建步骤** | 服务端与客户端用原生 ESM + JSDoc 类型 | 降低环境依赖；测试用 `node --test` |
| **DSP 用 Python** | numpy / scipy / soxr | 抗混叠重采样（soxr）与互相关/稳健回归在 Python 生态更成熟 |
| **VAD 可替换** | 定义 `VadEngine` 接口，默认实现为能量门限 VAD | 方案指定 Silero VAD；本机无模型。接口化后可无缝替换 |

### 1.3 数据流

```
浏览器                                        服务端                              离线
──────                                        ──────                              ────
getUserMedia(回声消除开，其余三项关)
  ↓
AudioWorklet ──PCM16──→ Chunker ──HTTP PUT──→ UploadStore ──┐
  │  isMuted 停写        (30s/块,MD5)      (幂等/校验)      │
  │  回报 audio_sample_index                                 │
  ↓                                                          ├─→ ManifestBuilder ──→ session-manifest.json
LiveKit/WS ──媒体帧──→ Transport ──→ ReferenceRecorder ─────┘                          │
                            (RTP ts 写盘 + 四态 loss_mask + 主备)                       │
                            ↓                                                            ↓
                     ref/{spk}_p*.pcm + .mask                                    Pipeline CLI
                                                                                        │
                                                                          ┌─────────────┴─────────────┐
                                                                          ↓                           ↓
                                                                   质检→对齐→拼接→贴回→重采样→混音    三层验收
                                                                          ↓
                                                                   交付物 + annotation.json + 路径映射表
```

---

## 2. 契约层（L0）

### 2.1 `contracts/constants.json` — 唯一真相源

| 常量 | 值 | 方案出处 |
|---|---|---|
| `RAW_SAMPLE_RATE` | 48000 | §5.3 |
| `OUT_SAMPLE_RATE` / `OUT_BITS` / `OUT_CHANNELS` | 48000 / 16 / 1 | §6.2（v3.1：交付 48k，交付链路不重采样） |
| `LIVE_SAMPLE_RATE` / `LIVE_FRAME_SAMPLES` | 16000 / 320 | v3.1：会中实时上下行与服务端参考轨 16k |
| `FRAME_SAMPLES_RAW` / `FRAME_MS` | 960 / 20 | §3.3 |
| `CHUNK_SEC` / `CHUNK_SAMPLES_RAW` | 30 / 1440000 | §3.4.1 |
| `MAX_SESSION_SEC` | 5400 | v3.2（2026-12-14 需求方确认：45 → 90min） |
| `IDB_SOFT_CAP_MB` / `IDB_HARD_CAP_MB` | 20 / 320 | §3.4.1 |
| `MUTE_DEBOUNCE_MS` | 500 | §3.2 |
| `BOUNDARY_EXCLUSION_MS` | 200 | §3.2 / §4.2 |
| `HEAL_CROSSFADE_MS` | 15 | §3.4.2（10–20ms 取中） |
| `HEAL_WARN_RATIO` / `HEAL_WARN_SEC` | 0.15 / 30 | §3.4.2 |
| `HEAL_BLOCK_RATIO` / `HEAL_BLOCK_SEC` / `HEAL_BLOCK_ABS_SEC` | 0.30 / 60 / 300 | §3.4.2 |
| `ALIGN_RESIDUAL_MS` / `ALIGN_P95_MS` | 5 / 10 | §4.2 |
| `ALIGN_MIN_WINDOWS_HIGH` | 3 | §4.2 |
| `CROSSTALK_LIMIT_DB` | −25 | §4.3 |
| `VALID_SPEAKER_MIN_SEC` / `SPEAKER_MAX_SEC` | 60 / 14400 | §1.2 Q6 / Q1 |
| `RESAMPLE_CUTOFF_HZ` / `RESAMPLE_STOPBAND_DB` | 7400 / 80 | §3.5（7.2–7.6kHz 取中） |
| `MIX_TARGET_PEAK` | 0.944 | §6.2（−0.5dBFS） |
| `UNHEALABLE_WARN_SEC` / `UNHEALABLE_BLOCK_SEC` | 30 / 60 | §4.3 / §3.4.3 |
| `MIN_SESSION_SEC` / `MIN_VALID_SPEECH_RATIO` | 300 / 0.25 | §3.4.3 ① |
| `MAX_PARTICIPANTS` | 17 | §3.1（15+2） |
| `RECORDER_IDENTITY_PREFIX` | `__recorder__` | §3.3.1 |

> **约束**：代码中**禁止**硬编码上述任何数值；JS 用 `contracts/index.js`、Python 用 `contracts/__init__.py` 加载。

### 2.2 `session-manifest.json` — 流水线唯一输入

```jsonc
{
  "schema_version": "2.0",            // v3.1：交付 48k、参考轨 16k；流水线拒收 1.0
  "session_id": "de_20261209_180000_0001",
  "topic": "tech_talk",
  "topic_prompt": "…",
  "ai_topic_cards": ["…"],
  "language": "de",
  "record_time": "20261209_180000",

  // ── 时间轴（服务端单调时钟，唯一零点） ──
  "t0_mono_ms": 1000000,
  "t_end_mono_ms": 3700000,
  "duration_ms": 5400000,              // D
  "target_samples": 129600000,         // N = round(D × 48000 / 1000)（v3.1 交付 48k）
  "sample_rate": 48000,                // 交付 / 本地分片采样率
  "ref_sample_rate": 16000,            // 参考轨（实时链路）采样率
  "anchor_mode": "arrival",            // arrival | abs_capture_time | mixed

  // ── 在线人数下限（方案 §3.4.3 ⑥；按进离房时间线精确计算，与 tick 频率无关） ──
  "online_below_floor_ms": 0,              // 累计跌破 2 人时长（诊断）
  "online_below_floor_max_streak_ms": 0,   // 最长**连续**跌破时长（第三层判据）

  // ── 说话人 ──
  "speakers": [{
    "speaker_id": "spk01",
    "identity": "user-abc",
    "role": "speaker",
    "gender": "female", "age_group": "18-30",
    "environment": { "type": "indoor", "detail": "home_living_room" },
    "device": "…", "os_version": "…", "browser_version": "…",
    "consent_id": "CNS-2026-000123",
    "joined_at_mono_ms": 1000000,
    "left_at_mono_ms": 3700000,
    "rtt_median_ms": 42, "rtt_p95_ms": 68,
    "clock_jump_detected": false,
    "selfcheck_agc_linearity_ok": true,

    // 开麦分段（闭麦不录；边界以 audio_sample_index 为权威）
    "recording_segments": [{
      "segment_id": 1,
      "audio_sample_index_start": 0,      // 本地原始域采样索引
      "audio_sample_index_end": 20160000,
      "click_mono_ms_start": 0,
      "click_mono_ms_end": 419988.2
    }],
    "mute_events": [{
      "audio_sample_index_start": 20160000,
      "audio_sample_index_end": 25920000,
      "click_mono_ms_start": 419988.2,
      "click_mono_ms_end": 539995.0
    }],
    "buffer_overflow_events": [],

    // 本地原始 PCM 分片（仅开麦段）
    "local_chunks": [{
      "segment_id": 1, "chunk_index": 0,
      "object_key": "raw/de_20261209_180000_0001/spk01/seg_1_chunk_0000.pcm",
      "sample_rate": 48000, "sample_count": 1440000,
      "first_sample_index": 0,             // 该分片首采样在原始域的索引
      "md5": "…"
    }],

    // 服务端参考轨（整场等长，按 part 分段）
    "ref_parts": [{
      "part": 1,
      "object_key": "ref/de_20261209_180000_0001/spk01_p1.pcm",
      "mask_object_key": "ref/de_20261209_180000_0001/spk01_p1.mask",
      "sample_rate": 16000, "sample_count": 43200000,   // v3.1：参考轨按实时链路 16k 原样保存
      "t0_offset_ms": 0,                   // 该 part 首采样相对 T0 的偏移
      "md5": "…"
    }]
  }],

  // ── 录制器主备 ──
  "recorder": {
    "leader_identity": "__recorder__leader",
    "parts": [{ "part": 1, "leader": "__recorder__leader", "started_mono_ms": 1000000 }],
    "switchovers": [{ "at_mono_ms": 2500000, "from_part": 1, "to_part": 2 }]
  }
}
```

**不变量**（`manifest` 模块负责断言，违反即拒绝产出）：
1. `duration_ms == t_end_mono_ms − t0_mono_ms`，且 `0 < duration_ms ≤ MAX_SESSION_SEC × 1000`
2. `target_samples == round(duration_ms × 48000 / 1000)`
3. 每名说话人 `ref_parts` 的 `sample_count` 之和 == `round(duration_ms × 16000 / 1000)`（参考轨整场等长），且每个 part `sample_rate == 16000`
4. 每名说话人 `local_chunks` 的 `sample_count` 之和 == 各 `recording_segments` 的 `(audio_sample_index_end − audio_sample_index_start)` 之和
5. `local_chunks` 按 `(segment_id, chunk_index)` 连续无空洞、无重叠
6. `recording_segments` 之间互不重叠（闭麦区间不录）

### 2.3 `loss_mask` 格式

- 二进制 `uint8` 数组，**每 20ms 帧（参考轨 320 采样 @16k）一字节**；长度 = `ceil(sample_count / 320)`。帧号与采样率无关：48k 索引 / 960 = 16k 索引 / 320
- 取值：`0` 正常 / `1` 网络丢包补零 / `2` PLC 合成 / `3` 录制器空窗（主备切换、重启）
- 语义（方案 §3.3.2）：

  | 值 | 可用于互相关 | 可用于热备拼接 |
  |---|---|---|
  | 0 | ✅ | ✅ |
  | 1 | ❌ | ❌（内容为补零） |
  | 2 | ❌（合成音频产生伪峰） | ❌ |
  | 3 | ❌ | ❌（**无参考音频，必须跳过**） |

### 2.4 线协议

**分片上传（HTTP）**

```
PUT /api/upload/:sessionId/:speakerId/:segmentId/:chunkIndex
  Headers:
    Content-Type: application/octet-stream
    X-Sample-Rate: 48000
    X-Sample-Count: 1440000
    X-First-Sample-Index: 0
    Content-MD5: <hex>
  Body: raw PCM16LE mono
  → 201 Created            首次写入
  → 200 OK                 幂等重放（同 key 同 md5）
  → 409 Conflict           同 key 不同 md5
  → 400 Bad Request        头缺失/长度不符

GET /api/upload/:sessionId/:speakerId/status
  → 200 { "chunks": [{ "segment_id":1, "chunk_index":0, "md5":"…" }] }   断点续传用
```

**信令与媒体（WebSocket）** — `LocalWebSocketTransport` 参考实现

```
WS /api/ws?session=<id>&identity=<id>&kind=standard|recorder
  服务端 → 客户端:
    { "t":"joined", "identity":"…", "room":"…", "t0_mono_ms":…, "max_participants":17 }
    { "t":"peer-joined", "identity":"…" }
    { "t":"peer-left", "identity":"…" }
    { "t":"track-muted", "identity":"…" }
    { "t":"track-unmuted", "identity":"…" }
    { "t":"state", "state":"RECORDING|CLOSING|UPLOADING|CLOSED" }
    { "t":"t-end", "t_end_mono_ms":…, "duration_ms":… }
  客户端 → 服务端:
    { "t":"audio", "seq":123, "rtp_ts":5913600, "samples":960, "plc":false }   + 二进制帧
    { "t":"mute" } / { "t":"unmute" }
```

**媒体帧（`MediaFrame`）** — 录制器唯一输入

```ts
interface MediaFrame {
  speakerId: string;
  seq: number;              // RTP sequence number 语义
  rtpTs: number;            // 48k 时钟，uint32 回绕
  samples: Int16Array;      // PCM16 mono @48k，通常 960
  plc: boolean;             // 是否为 PLC 合成帧
  arrivalMonoMs: number;    // 服务端单调时钟到达时刻
  absCaptureTimeNtp?: { seconds: number; fraction: number };
}
```

---

## 3. 服务端模块（L1）

### M1 `orchestrator/` — 会话状态机与房间时间轴

```ts
type SessionState = 'CREATED' | 'RECORDING' | 'CLOSING' | 'UPLOADING' | 'CLOSED';

class SessionOrchestrator {
  constructor(deps: { transport: MediaTransport; store: ObjectStore; clock: MonotonicClock; recorderFactory });

  createSession(input: { sessionId; topic; topicPrompt; aiTopicCards; language; recordTime }): Session;
  join(sessionId, identity, kind, meta): Promise<JoinTicket>;
  startRecording(sessionId, by: string): void;              // CREATED → RECORDING，置 T0
  endRecording(sessionId, reason: 'manual'|'all-left'|'timeout'): void;  // RECORDING → CLOSING，冻结 T_end
  confirmUploads(sessionId): void;                          // UPLOADING → CLOSED
  getManifest(sessionId): SessionManifest;
}

interface MonotonicClock { nowMs(): number }   // 唯一时间源，禁止用 Date.now()
```

**规则**（方案 §3.1）：
- `T_end` 冻结后不可变；用预写日志（先落 CLOSING 再收尾）
- CLOSING 触发：手动 / 全员离开（**排除 `kind != standard` 的录制 Bot**）+ 10s 宽限 / 达 `MAX_SESSION_SEC`
- `T0`、`T_end` 均取自 `MonotonicClock`，`D = T_end − T0`，`N = round(D × 48000 / 1000)`

### M2 `recorder/` — 参考轨录制器

```ts
class ReferenceRecorder {
  constructor(opts: { sessionId; speakerId; sampleRate; objectStore; clock; partNo });
  // 唯一写盘入口：按 RTP 时间戳增量定位
  write(frame: MediaFrame): void;
  // 主备切换：产出新 part，空窗标 loss_mask=3
  switchover(): { fromPart: number; toPart: number; atMonoMs: number };
  finalize(): Promise<RefPartMeta>;   // { part, objectKey, maskObjectKey, sampleCount, t0OffsetMs, md5 }
}
```

**规则**：
- 写盘位置 = `t0OffsetSamples + (frame.rtpTs − firstRtpTs)`，**不按到达时刻**（方案 §3.3.2）
- 序列号缺口 → 该区间补零 + `loss_mask = 1`
- `frame.plc === true` → `loss_mask = 2`
- 主备切换空窗 → `loss_mask = 3`
- 产出整场等长（`sampleCount == round(D × 48000 / 1000)`，跨 part 合计）
- 溢出 `uint32` rtpTs 回绕需正确处理

### M3 `upload/` — 分片存储

```ts
interface ObjectStore {
  put(key: string, body: Buffer, meta: Record<string,string>): Promise<void>;
  get(key: string): Promise<Buffer>;
  has(key: string): Promise<boolean>;
  list(prefix: string): Promise<string[]>;
}

class ChunkUploadService {
  putChunk(req: { sessionId; speakerId; segmentId; chunkIndex; sampleRate; sampleCount;
                  firstSampleIndex; md5; body }): { status: 201|200|409|400 };
  getStatus(sessionId, speakerId): { chunks: [...] };
}
```
**规则**：幂等（同 key 同 md5 → 200；同 key 异 md5 → 409）；写入前校验 `body.length == sampleCount × 2` 与 MD5。

### M4 `manifest/` — manifest 汇总

```ts
class ManifestBuilder {
  build(sessionId): SessionManifest;    // 汇总 + 断言 §2.2 六条不变量，违反抛 ManifestInvariantError
}
```

### M5 `report/` — 运营分布报表

```ts
class DistributionReport {
  add(manifest: SessionManifest, qa: QaSummary): void;
  export(): {
    byLanguageGenderAge: Record<string, { validSpeakers; trackHours; netSpeechHours; ratio }>;  // 64 格
    byLanguageEnvironment: Record<string, { ... }>;
    environmentShare: { bySession; bySpeaker; byTrackHours };   // 三套并列，方案 §6.5
  };
}
```

### M6 `transport/` — 媒体传输抽象

```ts
interface MediaTransport {
  createRoom(roomId: string, opts: { maxParticipants: number }): Promise<void>;
  closeRoom(roomId: string): Promise<void>;
  join(roomId: string, identity: string, kind: 'standard'|'recorder'): Promise<JoinTicket>;
  subscribe(roomId: string, identity: string): AsyncIterable<MediaFrame>;
  publish(roomId: string, identity: string, frame: MediaFrame): void;
  setMuted(roomId: string, identity: string, muted: boolean): void;
  on(ev: 'participant-joined'|'participant-left'|'track-muted'|'track-unmuted', h): void;
  participants(roomId: string): ParticipantInfo[];   // 含 kind，用于排除 Bot
}
```
实现：`LocalWebSocketTransport`（参考，可运行）、`LiveKitTransport`（生产适配，接口一致）。

### M7 `api/` — 服务装配

HTTP 路由（上传 / manifest / 报表 / 健康）+ WS 升级 + 静态文件（客户端）。仅做装配，不含业务逻辑。

### 门户外壳 `portal/` — 账号 + 会议号（腾讯会议式交互层）

不触碰录制契约的纯外壳层，参考 Jitsi / MiroTalk / plugNmeet / TUIRoomKit 的交互形态自研实现：

- **`auth.js`**：注册/登录。登录标识三选一（用户名/手机号/邮箱）+ 密码（scrypt 加盐哈希）；
  令牌随机 32 字节 hex，`Authorization: Bearer` 或 `X-Auth-Token` 传递；WAL 持久化（`data/auth.wal.json`）。
  注册即发令牌（注册完成自动登录）。
- **`meetings.js`**：预定会议 → 生成 9 位数字会议号（`PORTAL.MEETING_CODE_DIGITS`）并创建底层
  session（CREATED）；入会 = 会议号查 session → 走既有 join/WS 流程。WAL：`data/meetings.wal.json`。
- **鉴权边界**：注入 `auth` 后，会话生命周期 / 元数据 / 分片上传 / WS 真人入会均须有效令牌；
  未注入 `auth` 的部署（既有测试、API 直连客户端）保持免鉴权，录制契约与状态码矩阵不变。
- **隐私红线延伸**：账号（手机号/邮箱/姓名）与会议号只存在于门户存储与会中界面
  （`participants.display_name` 仅快照展示），**不进 manifest / speaker meta / 交付物**（§5.1 L-d、§6.3）。
- 前端（`public/`）：登录/注册页（桌面左右分栏：品牌区 + 表单大卡片；≤900px 收起品牌区）→
  主页（加入会议/预定会议/快速会议 + 我的会议列表）→ 预定弹窗（主题/开始/时长/语种/描述）→
  会议号弹窗 → 加入弹窗（会议号 + 默认注册姓名 + 入会开麦）→ 会前设备检测（保留 §6.3 自检）→
  会中（成员头像宫格 + 底部工具栏 + 结束会议）→ 上传结算。全站 ≤760px 移动端响应式
  （输入 16px 防 iOS 聚焦缩放、弹窗贴底、工具栏均分、safe-area 适配）。
- **双端接入（电脑 + 手机浏览器）**：
  - HTTP `0.0.0.0:8080`（电脑 `http://localhost:8080`）；HTTPS `0.0.0.0:8443`
    （手机 `https://<局域网IP>:8443`）。浏览器仅在安全上下文暴露 getUserMedia /
    AudioWorklet，局域网 IP + http 属非安全上下文 → 手机必须走 HTTPS。
  - 自签证书由 `scripts/gen-dev-cert.mjs` 生成（ECDSA P-256，SAN 含 localhost /
    127.0.0.1 / ::1 / 本机全部局域网 IPv4；换网后重跑刷新 SAN），手机首次访问需信任一次。
    `api.listenTls()` 与 HTTP 共用路由 / WS 升级 / tick，业务零分叉；openssl 缺失时降级仅 HTTP。
  - **同账号多设备同时入会**：前端每浏览器实例持久化设备后缀（`localStorage duplex.device`），
    `identity = u_<userId>_<suffix>`、`speakerId = spk_<num>_<suffix>` → 电脑与手机是两名
    独立说话人（独立参考轨/分片），不触发"参与者已在房间内"；同设备刷新重进后缀不变，
    断点续传与幂等重放仍命中同一 speaker。会议列表按 `u_<userId>` 前缀匹配不受后缀影响。
    设备后缀属假名标识，不含个人信息，可进 manifest（与既有 identity 同等待遇）。
  - 前端安全上下文守卫：非安全上下文禁用自检按钮并提示改走 HTTPS 入口。

---

## 4. 客户端模块（L2）

### M8 `capture/` — 采集与闭麦分段

```ts
class CaptureEngine {
  constructor(opts: { audioContext; onSegmentStart; onSegmentEnd; onOverflow });
  // 回声消除开，其余三项关
  static readonly CONSTRAINTS = {
    echoCancellation: true, noiseSuppression: false,
    autoGainControl: false, voiceIsolation: false,
    channelCount: 1, sampleRate: 48000
  };
  start(): Promise<void>;
  setMuted(muted: boolean): void;        // 首击立即生效 + 500ms 冷却防连点
  get segments(): Segment[];             // { segmentId, audioSampleIndexStart, audioSampleIndexEnd, clickMonoMsStart, clickMonoMsEnd }
  stop(): Promise<void>;
}
```

**AudioWorklet 处理器**（`worklet.js`，跑在音频渲染线程）：
- 接收 `isMuted` 消息；`isMuted === true` 时**停止写入**并**回报当前音频时钟采样索引**
- 采集到的 Float32 → clamp → Int16 PCM16
- 向上层推送 `(samples, startSampleIndex)`

**规则**（方案 §3.2）：
- 闭麦边界**以 worklet 回报的 `audio_sample_index` 为权威**，`click_mono_ms` 仅诊断用
- `stopMicTrackOnMute: false`（不释放底层轨道）→ 开麦零延迟、零 `getUserMedia`、采样率恒定
- 每帧必须回报 `startSampleIndex`，供分段与分块定位

### M9 `chunker/` — 分块缓冲与上传

```ts
class ChunkBuffer {             // IndexedDB 持久化
  put(chunk: { segmentId; chunkIndex; firstSampleIndex; sampleRate; samples: Int16Array; md5 }): Promise<void>;
  pending(): Promise<ChunkMeta[]>;
  ack(segmentId, chunkIndex): Promise<void>;   // 上传确认后删除
  sizeBytes(): Promise<number>;
}

class ChunkUploader {
  uploadAll(onProgress): Promise<void>;   // 并发 + 退避重试 + 断点续传
}
```

**规则**（方案 §3.4.1）：
- 30s/块 = 1,440,000 采样 @48k = 2.88 MB
- 上传确认即删 → 正常网络常驻 < `IDB_SOFT_CAP_MB`
- **硬上限 `IDB_HARD_CAP_MB`（320MB）**：超过即停止本地录制并触发 `onOverflow`（记 `buffer_overflow_events`）

### M10 `ui/` — 房间界面

最小可用实现：登录（代号 + 语种 + 标签）→ 进房自检（蓝牙拦截 / 数字测试音 / 试音句高频检测）→ 房间（主题 / AI 话题卡 / 倒计时 / 麦克风开关 / RTT）→ 上传结算页。**`nickname` 仅房间内显示，不进交付物**。

**会前麦克风检测（`devicetest.js`）——已按产品决策简化**：

- **门控只看两件事**：① 麦克风**收到过声音**（电平越过 `MIC_VOICE_THRESHOLD_DB`
  并持续 150ms）；② 用户勾选确认听到扬声器测试音。**不判蓝牙、不判窄带、不做频谱
  判定**——"能收音即可入会"（用户 2026-12-10 决策，覆盖方案 §4.3 的进房自检硬拦截）。
- **等级条 = 人声频带（100–4000Hz）能量 → dBFS → 10 段线性映射**：音量大条高、
  音量小条低。只保留"去直流/去极低频"这一必要处理：采集契约四项处理全关（§5.3）
  会连带关闭浏览器链路的直流阻断，数字麦克风阵列的直流偏置可占 99.99% 能量，
  若计入会让"没说话也常亮"（历史反复误报的根源）。
- **过零率闸（`MIC_VOICE_ZCR_MIN = 300`，2026-12-10 修）**：带内能量口径挡不住
  "低频大摆动"——实测一台**没有输入信号**的设备只输出 12Hz、−18dBFS 的摆动，
  经 1024 点 Hann 窗泄漏进 100–4000Hz 后仍有 −53dBFS，越过门限点亮 1 格，
  用户据此误判"该设备能用"。故电平统一走 `voiceLikeLevelDb()`：
  先判过零率（直流/12Hz 摆动/50Hz 嗡声 ≤100 次/秒，正常说话实测 2000–6000），
  不达标直接回落到量程底（0 格），读数显式报"无输入信号"。
  真实录音验证：旧错设备 0% 帧亮格，新麦克风 19% 帧亮格（最大 −34dBFS / 4 格）。
- **门限 −58dBFS**：高于安静房间带内底噪（实测 ≤ −65），覆盖低增益/小声耳机麦
  （实测 −53dBFS 可过）。
- 检测页显示实时"电平 dBFS"读数；8s 无声音按"设备/静音/音量 0/隐私开关"给出四条处置；
  若该窗口内 >50% 的帧属于"带内泄漏越门限、过零率却不达标"（无输入设备实测 66–69%，
  正常麦克风仅 2–3%），改报"这个设备没有交付人声信号，请改选麦克风"。
  进入会前页自动开始检测；未检测就点"入会"会先引导去检测。
- **会中"正在说话"指示（`#speech-dot`）**：工具栏麦克风按钮右上角一个圆点，
  不说话时暗灰、说话时变绿。**只换颜色，不改尺寸、不加光晕**：早先版本用了
  `transform: scale(1.2)` + 外发光，每次亮灭都"涨一下"，观感像在上下晃动。
  复用同一口径 `voiceLikeLevelDb`，门限 `SPEECH_INDICATOR_DB = −50`
  （比入会门限高一档，底噪不点亮），保持 `SPEECH_INDICATOR_RELEASE_MS = 600ms`
  以免音节间的谷造成闪烁。数据源是 `CaptureEngine.onSamples` 的真实音频
  （每 ~80ms 取最近 4096 点≈85ms 判定；1024 点太短，音节内起伏就会让点跳）；
  闭麦时 worklet 只推静音帧、onSamples 不触发，指示自然熄灭，静音态另由 `.muted` 强制压暗。
- `selfcheck.js` 的窄带/陡崖分析（`highpass` 4 阶 80Hz、`ANALYSIS_FLOOR_HZ`、
  `BRICKWALL_MIN_CLIFF_DB`）仍保留并被单测覆盖，供后续需要时复用，**门户外壳不再调用**。
- 以上全部**仅作用于检测/显示**；落盘采集链路不做任何处理（§5.3 不变）。

---

## 5. 离线流水线模块（L3，Python）

统一入口签名（便于单测与替换）：

```python
def run(manifest: dict, store: ObjectStore, out_dir: Path, opts: Options) -> PipelineResult
```

### M11 `io/` — 读写

```python
def read_pcm16(path) -> np.ndarray          # int16 mono
def write_pcm16(path, samples: np.ndarray) -> None
def write_wav16(path, samples: np.ndarray, sample_rate: int) -> None   # 头字段严格
def read_mask(path) -> np.ndarray           # uint8
def write_mask(path, mask: np.ndarray) -> None
def read_manifest(path) -> dict
def validate_manifest(m: dict) -> None      # 断言 §2.2 六条不变量
```

### M12 `qc/` — 频谱与疑似被处理

```python
def band_energy_ratio(x: np.ndarray, sr: int, lo: float, hi: float) -> float
def r1_r2(x_48k: np.ndarray, speech_mask: np.ndarray) -> tuple[float, float]
def suspected_processing(x_48k: np.ndarray, sr: int, others: list[np.ndarray]) -> ProcessingReport
```
- `R1 = E[4k–8k]/E[0.3k–3.4k]`，`R2 = E[8k–16k]/E[0.3k–3.4k]`，仅在 `VAD=1` 帧上算
- 分层阈值：设备档次 → 阈值表（M1 标定，代码内为可配置表）
- 硬拦截：确凿 3.4kHz 一刀切（8k 蓝牙）；其余超阈 → 告警 + 人工复核
- 疑似被处理（**仅两项可离线测**）：① 静音段短时 RMS 方差异常偏低（NS）；② 重叠区间（由**其他分轨 VAD** 定位）本轨电平相对自身趋势骤降（AEC）

### M13 `align/` — Δ2 对齐

```python
@dataclass
class AlignResult:
    offset_samples: int; drift_ppm: float; residual_ms: float
    valid_windows: int; confidence: Literal['high','medium','low','unavailable']
    align_method: Literal['xcorr_high','xcorr_medium','xcorr_rejected','arrival_only']
    window_offsets: list[tuple[int,int]]   # (t0_sample, offset)

def estimate(local: np.ndarray, ref: np.ndarray, mask: np.ndarray,
             vad: np.ndarray, sr: int) -> AlignResult
```
**规则**（方案 §3.3.4 / §4.2）：
- 仅在 `VAD=1` **且** `loss_mask == 0` 的自适应窗口上做互相关
- 用 **PSR（峰值显著性）** 筛高置信窗口
- 对偏移序列做**稳健回归**（Huber / RANSAC）拟合 `初始偏移 + 线性 drift`
- 置信度：高（窗 ≥3 且残差 <5ms）/ 中（窗 1–2 或短段复用且残差 <5ms）/ 低（窗 ≥1 但残差 ≥5ms → `xcorr_rejected`）/ 无（窗 = 0 → `arrival_only`）

### M14 `heal/` — 热备拼接

```python
def plan_heal(local_coverage: list[Interval], ref_mask: np.ndarray, frame_samples: int) -> HealPlan
def apply_heal(track: np.ndarray, plan: HealPlan, ref: np.ndarray) -> tuple[np.ndarray, HealStats]
```
**规则**（方案 §3.4.2）：块边界拼接 + 10–20ms 交叉淡入淡出；**必须跳过 `loss_mask ∈ {1,2,3}`**；统计 `healed_by_ref_ratio` / `healed_by_ref_sec` / `unhealable_gap_sec`；双门槛判定（`>30% 且 >60s` 或 `>300s` → 阻断）。

**离会后直接关页面 / 缺数据的收尾规则**：

| 情况 | 处理 |
|---|---|
| 参会者离会后直接关页面 | 客户端入会即提交**临时元数据**（`provisional: true`，含标签与未封口分段 `open_segment`），会中随上传进度更新；临时元数据不触发自动收尾，终稿到达后覆盖、迟到的临时版被忽略 |
| 会议结束后无任何上传活动 `SESSION.UPLOAD_IDLE_CLOSE_MIN`（60 min） | 服务端按超时路径收尾（`CLOSED(timeout)`，24h 仍是硬上限）：已上传的照常交付；未封口段终点推定为离场位置（`open_tail`，流水线裁到参考轨最后有效帧，离场前闭麦不算缺失）；完全没有元数据但有分片的参会者按分片推定元数据（`meta_synthesized`，标签为 null） |
| 某人缺一段，参考轨有 | 从参考轨补齐，`source_segments` 标 `ref`，其他人不受影响 |
| 某人缺一段，参考轨也没有 | 该区间**整场**写入 `annotation.unusable_intervals`（该人轨内标 `missing`），其余时间照常交付；不再因无法自愈空洞整场阻断 |
| 不可用区间超过整场 `HEAL.UNUSABLE_BLOCK_RATIO`（50%），或热备替换超硬门槛 | 整场阻断 |

会中后台上传并发为 1（逐块串行，不与实时语音抢上行带宽）；离会结算时全速补传。

### M15 `timeline/` — 时间轴贴回与等长钉死

```python
def paste_back(segments, align: AlignResult, ref_t0_offset, duration_ms, sr) -> np.ndarray
def pin_length(x: np.ndarray, n: int) -> np.ndarray     # 超出截断、不足补零
```
**规则**：闭麦/未进房/离场补**数字静音（全 0）**；超出 `T_end` 截断；最终采样点数严格 == `N`。

### M16 `resample/` — 参考轨 16k → 48k 升采样（v3.1）

```python
def upsample_live_to_raw(x16: np.ndarray, n_out: int) -> np.ndarray   # int16 @48k，长度钉死 n_out
```
**规则**（方案 v3.1）：交付轨与采集同为 48k，**交付链路不再重采样**，漂移在 M15 贴回时补偿。参考轨来自会中实时上行（客户端 95 抽头 FIR 抽取到 16k），流水线读入后用 `soxr` VHQ **流式**升到 48k（峰值内存与块长有关、与会话时长无关；输出已补偿滤波器时延，与理想内插 0 lag）。升采样不增加信息：热备补洞区间只含 < 8kHz 内容，标注以 `source=ref` 标明。客户端抽取 FIR 的群时延（47 采样 @48k ≈ 1ms）对所有说话人相同，由 Δ2 对齐吸收，不影响人与人之间的相对对齐。

### M17 `mix/` — 归一化混音

```python
def mix_tracks(tracks: list[np.ndarray]) -> tuple[np.ndarray, float]   # (mix, mix_gain_db)
```
**规则**：float32 累加（不做压缩/AGC/降噪）；`peak > 1.0` 时按 `MIX_TARGET_PEAK / peak` 全局等比缩放；记录 `mix_gain_db`；成分必须与交付分轨集合严格一致。

### M18 `vad/` — VAD 与交互统计

```python
class VadEngine(Protocol):
    def speech_mask(self, x: np.ndarray, sr: int) -> np.ndarray   # bool per sample

def interaction_stats(tracks: dict[str, np.ndarray], vad: VadEngine, sr: int,
                      rtt: dict[str, float], anchor_mode: str) -> InteractionStats
```
**规则**：`overlap_ratio`、`interruption_count`、`response_delay` 分布；`est_network_bias_ms` **按 `anchor_mode` 计算**——`arrival` → `rtt_B`（回应方），`abs_capture_time` → `(rtt_A + rtt_B)/2`（方案 §2.2，**两式不可混用**）。默认 `EnergyVad`（可替换 Silero）。

### M19 `verify/` — 三层验收

```python
def layer1_equal_length(tracks: dict[str,np.ndarray], n: int) -> Layer1Report
def layer2_alignment(aligns: dict[str, AlignResult]) -> Layer2Report
def layer3_quality(...) -> Layer3Report
```
**规则**：第一层采样点数/字节数/WAV 头/MD5，任一失败整条阻断；第二层 Δ2 残差 <5ms、95 分位 <10ms、置信度分级；第三层串音/R1R2/疑似被处理/削波/热备门禁/对齐可用性/无法自愈空洞/重录触发。

### M20 `naming/` — 脱敏命名与路径映射

```python
def track_path(session_id, topic, speaker_id, record_time) -> str
def mix_path(session_id, topic, record_time) -> str
def path_mapping(manifest, files) -> list[dict]
def sanitize(s: str) -> str
```
**规则**：`{topic}_{speaker_id}_{record_time}.wav`；**不含真实姓名、昵称、性别、年龄**（方案 §6.3）。

### M21 `cli.py` — 流水线编排

严格单向：① 质检 → ② Δ2 对齐（参考轨升到 48k）→ ③ 热备拼接 → ④ 贴回（含漂移补偿）→ ⑥ 钉死到 N@48k → ⑦ 混音 → 第一层 → 第二层 → 第三层 → ⑧ 命名/交付（v3.1：无 ⑤ 重采样；不跑 VAD）。任一硬门禁失败即终止，不产出交付物。

---

### 前端多语言（`src/client/i18n/`）

- **语言列表**：`contracts/constants.json` 的 `LANGUAGES`（21 种）同时是**录音语种**白名单和**界面语言**列表；
  名称/书写方向见 `src/client/i18n/languages.js`（fa、ur 为从右到左）。旧数据中的 nl/pl 在报表里照常追加统计。
- **键 = 中文原文**：中文界面不查表；其他语言一种一个文件 `locales/<code>.js`。代码里写 `t('还剩 {0} 块', n)`，
  `index.html` 的静态文案由 `translateDom()` 按文本节点/属性查表替换；服务端错误文案经 `translateMessage()`
  （含 `{0}` 的键按模式匹配）。缺译回退：当前语言 → 英文 → 中文。
- **选择规则**：已保存的选择（localStorage `duplex.uiLang`）→ 浏览器语言 → 英文。右上角切换后整页刷新；
  会中/上传中隐藏切换器。录音语种默认值：非中文界面取界面语言，中文界面仍默认德语。
- **改文案的流程**：改完中文 → `node scripts/i18n-extract.mjs`（重写 `keys.json`）→ 给每个
  `locales/*.js` 补译 → `node scripts/i18n-check.mjs`（缺键/多键/占位符不一致都会报）。单测 `test_i18n.mjs` 兜底。
- 除中文、英文外的译文由机器翻译生成，建议由母语人员校对。`public/diag-mic.html`（诊断页）未做多语言。

### 数据采集授权协议（`src/server/portal/consent.js`）

- **粒度**：每场会议 × 每位参会人一份；会议进入 CLOSING/UPLOADING/CLOSED 后可签，重复签 409。
- **内容**：阅读文本（滚到底才能勾选）→ 手动填写姓名/身份证号/联系电话/常住地址（不从账号带出）
  → 手机手写签名（`sign_device` 申报 + 服务端按 `CONSENT.ALLOW_DESKTOP_SIGN` 把关，默认仅触屏）。
- **文本**：法务 docx 在仓库外；`scripts/extract_consent_docs.py` 逐字提取为 `deploy/consent-docs.json`
  （gitignore）。改版须升 `CONSENT.DOC_VERSION`。中文版强制 18 位身份证校验位，英文版放行可打印字符。
  **授权流程仅中/英两种文本**，且表单标签/提示/服务端报错一律跟随**协议文本语言**
  （`src/client/i18n/consent-strings.js`，不进界面主键清单、不做其余 19 语言翻译）：
  签中文版即全中文界面，签英文版即全英文界面，与站点界面语言无关。
- **合成**：`scripts/render_consent.py`（reportlab）把字段与签名 PNG 填入模板版式，产出 A4 PDF；
  页脚含 `consent_id` 与校验码 `sha256(id|signed_at|name|id_no)[:10]`，运维可按同公式复核 PDF 未被替换。
- **存储**：`<CONSENT_ROOT>/<sid>/<uid>.{json,pdf,sign.png}`（0700/0600），与录音数据、交付目录、
  OSS 数据集前缀物理隔离；Node 侧目录即数据库（启动扫描恢复）。
  `oss_archive.py backup-consents` 把 PDF 备份到 OSS `consents/<sid>/<音频保存名称>_<姓名>.pdf`
  （独立前缀；以远端 HEAD 判幂等；本地为法律凭证永久保留）。
- **API**：`/api/consent/{status,doc,mine,sign,pdf/:sid}`（Bearer）+ `/api/consent/list`（运维）。
- **测试**：`tests/unit/test_consent.mjs`（校验/资格/持久化/HTTP 全链路）+
  `tests/integration/test_consent_pdf.py`（PDF 合成，缺 reportlab 自动跳过）。

## 6. 开发顺序与测试策略

### 6.1 顺序（依赖驱动）

| 阶段 | 模块 | 依赖 | 产出 |
|---|---|---|---|
| 0 | 契约层 | — | `contracts/` + 双语言加载器 |
| 1 | M11 io | 契约 | PCM/WAV/mask/manifest 读写与校验 |
| 2 | M1 orchestrator / M3 upload / M4 manifest | 契约 | 状态机 + 分片存储 + manifest |
| 3 | M2 recorder / M6 transport | M1、M3 | 参考轨写盘 + 本地传输 |
| 4 | M7 api | M1–M6 | HTTP/WS 服务 |
| 5 | M8 capture / M9 chunker / M10 ui | M7 | 浏览器端 |
| 6 | M13 align / M14 heal / M15 timeline / M16 resample | M11 | 核心 DSP |
| 7 | M12 qc / M17 mix / M18 vad / M19 verify / M20 naming | M11、M13–M16 | 质检与交付 |
| 8 | M21 cli + M5 report | 全部 | 编排与报表 |
| 9 | 联调 | 全部 | 端到端跑通 |

### 6.2 测试策略

- **模块测试**：每模块完成后立即写单测。JS 用 `node --test`，Python 用 `pytest`。**每个模块至少覆盖**：正常路径、边界值、异常/拒绝路径、方案条款对应的断言。
- **契约测试**：`contracts/constants.json` 被两端加载后，用同一组用例校验取值一致（防止阈值漂移）。
- **不变量测试**：manifest 六条不变量各有用例（正例 + 违反例）。
- **DSP 正确性测试**：
  - 重采样：扫频信号验证 8kHz 以上无混叠；已知时长正弦验证长度与频率正确
  - 对齐：注入已知偏移 + 已知 drift 的合成信号，验证估计误差 < 1 采样
  - 混音：构造超峰输入，验证缩放后峰值 == `MIX_TARGET_PEAK` 且无削波
  - 等长：随机分段 + 闭麦 + 离场，验证归一后严格 == `N`
- **联调**：合成多说话人会话（服务端生成带已知偏移/drift/丢包/闭麦的参考轨与本地轨）→ 走完整流水线 → 断言交付物满足三层验收 + 采样点数一致 + 偏置公式正确。

### 6.3 与方案 v3.0 的对应校验

每个模块的测试中，**至少一条用例直接对应方案条款**（在测试名或注释中标注 `§x.y`），以便追溯。开发中若发现方案与实现冲突：**先记录冲突，再决定改方案还是改实现**，不在代码中私自偏离基线。
