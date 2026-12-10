# duplex-recorder · 多说话人全双工音频采集系统

面向**多人同时说话**场景的采集与归档系统：浏览器端把每台设备的麦克风录音、按说话人切片上传，服务端维护统一的房间时间轴与闭麦时间线，离线流水线把散落的说话人分片还原成连续轨道，最终产出**可直接用于标注的数据集**。

基线文档：[`docs/product-spec-v3.0.md`](docs/product-spec-v3.0.md)（产品方案 v3.0）。全部常量、协议、manifest 字段以 [`contracts/constants.json`](contracts/constants.json) 为唯一真相源，代码中不允许硬编码。

---

## 1. 它解决什么问题

普通会议录制只能拿到“混音后的一条轨”，无法区分谁在什么时候说话；而做语音标注需要的恰恰是**每人一条、按真实时间对齐、缺口可解释**的素材。

本系统按“**每人一条轨道 + 缺失即标记**”的思路设计：

- 客户端用 `AudioWorklet` 直接取麦克风 PCM，**不依赖浏览器侧任何音效处理**；
- 每台设备把音频切成 30s 分片（带 md5）上传，服务端按单调钟维护房间时间轴；
- 闭麦、缓冲溢出、网络中断都会在 `loss_mask` 里留下**可复核的缺口记录**，而不是悄悄丢帧；
- 离线流水线按 manifest 做对齐、补热备、贴回时间轴、抗混叠重采样到 16 kHz，产出 16 kHz/16 bit/单声道成品轨。

## 2. 核心特性

| 能力 | 实现要点 |
|---|---|
| 采集口径统一 | 48 kHz / 16 bit / 单声道；四项浏览器音频处理（回声消除、噪声抑制、自动增益、声道平衡）**全部关闭**（§5.3） |
| 闭麦权威判定 | 由 `worklet` 决定帧的有效性，UI 只做通知；服务端按 `mute_events` 填数字静音，边界按 200 ms 排除 |
| 断线可恢复 | 会话状态机预写日志（WAL）+ 分片可重传；重启后从对象存储 `rehydrate` 索引并补扫收尾 |
| 缺口可解释 | manifest 记录 `local_chunks` / `mute_events` / `buffer_overflow_events` / `recording_segments`，容差内自动放行，超出即判不合格 |
| 门户外壳 | 账号 + 会议号 + 会前设备检测（麦克风电平/扬声器确认），交互对齐主流会议软件 |
| 离线流水线 | Python：QC → 对齐 → 热备拼接 → 时间轴贴回 → 重采样 → 归一化混音 → VAD 统计 → 三层验收 → 脱敏命名 |
| 手机可用 | 局域网 HTTPS 入口（自签证书，SAN 自动覆盖本机 IP），因为 `getUserMedia`/`AudioWorklet` 只在安全上下文可用 |

## 3. 快速开始

依赖：**Node ≥ 20**、**Python ≥ 3.11**（仅流水线需要）。

```bash
# 1) 启动服务（同时监听 8080 与 8443）
npm run serve

# 电脑浏览器：  http://localhost:8080
# 手机浏览器：  https://<局域网IP>:8443   （首次需信任自签证书）
```

证书由 `scripts/gen-dev-cert.mjs` 自动生成到 `data/certs/`（git 忽略）。**换 Wi-Fi 或 IP 变化后需重跑该脚本**，否则证书 SAN 不匹配会导致手机端麦克风不可用。

离线流水线：

```bash
python -m pip install -e .        # 或 pip install numpy scipy soxr
npm run pipeline -- --help        # 入口：python -m src.pipeline.cli
```

## 4. 目录结构

```
contracts/          契约层：constants.json（唯一真相源）+ JS 访问器
src/client/         浏览器端：capture（采集/闭麦）、chunker（分块/上传）、ui（检测/流程）
src/server/         服务端：orchestrator（状态机）、recorder（参考轨）、upload、manifest、
                    report、transport、portal（账号+会议号）、api（装配）
src/pipeline/       Python 离线流水线（io/qc/align/heal/timeline/resample/mix/vad/verify/naming）
public/             房间与门户页面（index.html / app.js / style.css，diag-mic.html 为设备诊断页）
tests/              unit（Node + pytest）与 integration（端到端）
docs/               ARCHITECTURE.md（模块级设计）、product-spec-v3.0.md（产品方案）、RELEASE_REVIEW.md
models/             silero_vad.onnx（VAD 模型）
scripts/            gen-dev-cert.mjs（自签证书）、diag-mic-level.mjs（电平口径诊断）
data/               运行期数据，**git 忽略**（录音、分片、参考轨、manifest、WAL、证书）
```

## 5. 采集契约（不可破坏的三条）

1. **采样与格式**：48 kHz、16 bit、单声道；分片 30 s（1 440 000 采样 / 2 880 000 字节）。
2. **不做处理**：四项浏览器音频处理全部关闭，禁止在链路里加降噪、AGC、重采样；重采样只在离线流水线做一次。
3. **闭麦以 worklet 为准**：闭麦期间不产出有效帧，服务端按 `mute_events` 填数字静音；UI 只反映状态，不得改变判定。

## 6. 测试

```bash
npm test              # Node 单测
npm run test:py       # Python 单测
npm run test:all      # 单测 + pytest 全量
npm run test:integration   # 端到端（多客户端 + 服务端状态机）
```

单测覆盖正常 / 边界 / 异常三条路径，用例注释标注对应方案章节（§x.y）。

## 7. 隐私与数据

- `data/` 内含真实人声与账号信息，**一律不入库**；需要归档时走流水线的脱敏命名（`naming/`）后单独存放。
- manifest 只写说话人编号与会话 ID，不写姓名、账号、设备指纹。
- 本仓库默认私有；如需开源，请先补充 `LICENSE` 并复核 `docs/RELEASE_REVIEW.md` 中的合规结论。

## 8. 文档

| 文档 | 内容 |
|---|---|
| [`docs/product-spec-v3.0.md`](docs/product-spec-v3.0.md) | 产品方案基线：场景、指标、契约、风险 |
| [`docs/product-spec-v3.0-self-review.md`](docs/product-spec-v3.0-self-review.md) | v3.0 自审与修订记录 |
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | 模块级设计（L0 契约 / L1 服务端 / L2 客户端 / L3 流水线），含每条判据的实测依据 |
| [`docs/RELEASE_REVIEW.md`](docs/RELEASE_REVIEW.md) | 发布前评审与已知问题 |
