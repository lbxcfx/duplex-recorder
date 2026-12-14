# duplex-recorder 线上部署手册

适用版本：方案 v3.1（交付 48 kHz；会中实时语音与参考轨 16 kHz；manifest `schema_version` 2.0）。

本手册按**单台 Linux 服务器**部署编写：Node 服务、Nginx（TLS 终结 + 反向代理）、离线流水线都在同一台机器上。照着从上往下做即可；凡是 `<尖括号>` 的地方换成你自己的值。

---

## 0. 部署拓扑

```
浏览器（电脑 / 手机）
   │  HTTPS 443（页面、REST、分片上传） + WSS /api/ws（会中实时语音 16k、信令）
   ▼
Nginx：TLS 证书、HSTS、WebSocket 升级、请求体上限、注册/登录限流
   │  http://127.0.0.1:8080（只监听本机）
   ▼
Node 服务 duplex-recorder（systemd 守护）
   │  读写 STORE_ROOT=/srv/duplex/data
   │    raw/        本地 48k 分片（客户端上传）
   │    ref/        服务端参考轨 16k + loss_mask
   │    manifests/  关房后的 session manifest
   │    qa/ spool/  *.wal.json（会话 / 说话人元数据 / 账号 / 会议 预写日志）
   ▼
离线流水线 Python（systemd timer，每 15 分钟批处理）
   └─► /srv/duplex/delivery   48k 分轨 + 混音 + 标注 + 路径映射
```

要点：

- 服务**没有任何 npm 依赖**（WebSocket、HTTP、TLS 均用 Node 内置模块），不需要 `npm install`。
- 浏览器的麦克风 API 只在**安全上下文**（HTTPS 或 localhost）可用，所以线上必须走 HTTPS 域名。
- 所有状态在单个进程内存 + `STORE_ROOT` 下的文件里，**只能单实例运行**，不能多进程 / 多机负载均衡。

---

## 1. 容量规划

### 1.1 带宽（每位**开麦**用户）

| 方向 | 内容 | 码率 |
|---|---|---|
| 上行（用户 → 服务器） | 48k 本地分片（30s 一块，平均速率）+ 16k 实时语音 | ≈ 0.77 + 0.26 ≈ **1.0 Mbps** |
| 下行（服务器 → 用户） | 其他开麦者的 16k 实时语音 | ≈ 0.26 Mbps × 其他开麦人数 |

闭麦用户不上行。示例：10 个房间同时开会、每房 4 人全开麦：服务器入向 ≈ 42 Mbps，出向 ≈ 10×4×3×0.26 ≈ 31 Mbps。**建议服务器带宽 ≥ 100 Mbps**（按入向峰值算，分片上传有突发）。

### 1.2 存储

| 数据 | 每人每小时 | 说明 |
|---|---|---|
| 本地分片 raw/ | 345.6 MB | 48k / 16bit / 单声道，只含开麦时段 |
| 参考轨 ref/ | 115.2 MB | 16k，整场等长（只为开过麦的人录制） |
| 交付分轨 | 345.6 MB | 48k，整场等长 |
| 交付混音 | 345.6 MB / 场·小时 | 每场一条 |

示例：一场 1 小时、4 人的会：原始数据 ≈ 4×(345.6+115.2) ≈ 1.8 GB，交付 ≈ 4×345.6+345.6 ≈ 1.7 GB，合计 ≈ **3.5 GB / 场·小时**。按预计总场次 × 3.5 GB 再留 30% 余量来选磁盘。

### 1.3 推荐配置

| 项 | 建议 |
|---|---|
| 系统 | Ubuntu 24.04 LTS（自带 Python 3.12） |
| CPU / 内存 | 4 vCPU / 8 GB 起步；90 分钟会议流水线峰值约 4–6 GB（按场串行），长会议建议 16 GB |
| 磁盘 | 数据盘单独挂载到 `/srv/duplex`，容量按 1.2 节估算；建议云盘 + 快照 |
| 带宽 | ≥ 100 Mbps |
| 时间同步 | 开启 NTP（`timedatectl set-ntp true`），交付文件名里的录制时间取系统时间 |

---

## 2. 上线前置事项（非技术，但会卡上线）

1. **域名 + ICP 备案**：中国大陆服务器对外提供网站服务须完成备案，备案期间域名无法通过 80/443 访问。
2. **TLS 证书**：备案完成后用 Let's Encrypt（第 6 节）或云厂商免费证书。
3. **个人信息保护（PIPL）**：录音是敏感个人信息。上线前需要：
   - 隐私政策与**录音单独同意**。当前前端**没有**同意勾选页，须补上，或在线下签署后把同意编号写入 `consent_id`；
   - 数据保存期限与删除流程；
   - 如数据需出境，走相应合规流程。
4. **版本标记**：代码在 GitHub `lbxcfx/duplex-recorder`。每次上线前给要部署的提交打 tag（如 `v3.1.0`），第 4、11 节的版本目录与之一一对应，回滚与审计都依赖它。

---

## 3. 系统准备

以下命令以 root 或 sudo 执行。

```bash
# 3.1 基础包
apt update
apt install -y nginx curl rsync ufw python3 python3-venv

# 3.2 Node.js 22（任选其一）
#   A. NodeSource 官方源
curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
apt install -y nodejs
#   B. 国内镜像二进制包（无法访问 NodeSource 时）
#   curl -fsSLO https://npmmirror.com/mirrors/node/v22.12.0/node-v22.12.0-linux-x64.tar.xz
#   tar -xJf node-v22.12.0-linux-x64.tar.xz -C /usr/local --strip-components=1

node -v          # 须 ≥ v22
python3 -V       # 须 ≥ 3.11

# 3.3 运行账号与目录
useradd --system --home /opt/duplex-recorder --shell /usr/sbin/nologin duplex
mkdir -p /opt/duplex-recorder/releases /etc/duplex-recorder
mkdir -p /srv/duplex/data /srv/duplex/delivery /srv/duplex/pipeline-state
chown -R duplex:duplex /srv/duplex
```

如果数据盘是单独的云盘，先格式化并挂载到 `/srv/duplex`（写入 `/etc/fstab`），**再**执行上面的 `mkdir`。

---

## 4. 部署代码

采用"版本目录 + 软链接"布局，升级与回滚只是切换软链接：

```
/opt/duplex-recorder/
├── releases/
│   ├── v3.1.0/        ← 每个版本一份完整代码
│   └── v3.1.1/
├── app -> releases/v3.1.1
└── venv/              ← 流水线 Python 环境（各版本共用）
```

```bash
# 4.1 从发布机拷贝代码（排除开发数据与测试产物）
REL=v3.1.0
git clone --depth 1 --branch $REL https://github.com/lbxcfx/duplex-recorder.git /opt/duplex-recorder/releases/$REL
#   服务器访问 GitHub 不通时，在发布机上 git archive 打包后拷贝：
#   git archive --format=tar.gz -o duplex-$REL.tgz $REL   →  scp 到服务器后解压到 releases/$REL/
ln -sfn /opt/duplex-recorder/releases/$REL /opt/duplex-recorder/app
chown -R root:root /opt/duplex-recorder/releases     # 代码只读，服务账号不可改

# 4.2 流水线 Python 环境
python3 -m venv /opt/duplex-recorder/venv
/opt/duplex-recorder/venv/bin/pip install -U pip
/opt/duplex-recorder/venv/bin/pip install "numpy>=1.26" "scipy>=1.11" "soxr>=0.3" "pytest>=7"
#   国内可加：-i https://pypi.tuna.tsinghua.edu.cn/simple

# 4.3 上线前自测（全部应通过；7 个 Silero 测试因未装 onnxruntime 会被跳过，属正常）
cd /opt/duplex-recorder/app
node --test "tests/unit/**/*.mjs"
PATH=/opt/duplex-recorder/venv/bin:$PATH python -m pytest tests/unit -q -p no:cacheprovider
```

---

## 5. 配置服务

### 5.1 环境变量文件

```bash
# 生成两个随机口令
openssl rand -hex 32     # → ADMIN_TOKEN
openssl rand -hex 32     # → RECORDER_TOKEN
```

`/etc/duplex-recorder/env`：

```ini
# 只监听本机，由 Nginx 对外；内置 HTTPS 关闭（TLS 在 Nginx 终结）
HOST=127.0.0.1
PORT=8080
HTTPS_PORT=0

# 数据根目录（必须是绝对路径）
STORE_ROOT=/srv/duplex/data

# 运维口令：manifest / 关房 / QA 回传 / 报表 接口须带请求头 X-Admin-Token
ADMIN_TOKEN=<第一个随机串>
# 录制 Bot 接入口令（WebSocket kind=recorder）
RECORDER_TOKEN=<第二个随机串>
```

```bash
chown root:duplex /etc/duplex-recorder/env
chmod 640 /etc/duplex-recorder/env
```

> ⚠ **`ADMIN_TOKEN` 与 `RECORDER_TOKEN` 必须设置。** 未设置时，服务把"来自 127.0.0.1 的请求"视为运维 / 录制 Bot。经 Nginx 反向代理后，**所有外网请求在服务看来都来自 127.0.0.1**，等于把运维接口（下载 manifest、关房、报表）和录制 Bot 入口向公网完全开放。

### 5.2 systemd 服务

`/etc/systemd/system/duplex-recorder.service`：

```ini
[Unit]
Description=duplex-recorder 全双工音频采集服务
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=duplex
Group=duplex
WorkingDirectory=/opt/duplex-recorder/app
EnvironmentFile=/etc/duplex-recorder/env
ExecStart=/usr/bin/node src/server/api/main.js
# 未捕获异常时进程先落盘预写日志再退出，由 systemd 拉起并自动恢复会话
Restart=always
RestartSec=3
# SIGTERM：落盘 WAL、关闭连接后退出
KillSignal=SIGTERM
TimeoutStopSec=30
LimitNOFILE=65536
# 加固
NoNewPrivileges=true
ProtectSystem=full
ProtectHome=true
PrivateTmp=true
ReadWritePaths=/srv/duplex

[Install]
WantedBy=multi-user.target
```

如果 Node 是用 3.2 的方式 B 装在 `/usr/local/bin/node`，把 `ExecStart` 的路径改过来（`which node` 查看）。

```bash
systemctl daemon-reload
systemctl enable --now duplex-recorder
systemctl status duplex-recorder --no-pager
journalctl -u duplex-recorder -n 30 --no-pager
```

启动日志应包含：

```
[duplex-recorder] HTTP 服务已启动：http://127.0.0.1:8080
[duplex-recorder] 对象存储根目录：/srv/duplex/data
```

本机验证：

```bash
curl -s --noproxy '*' http://127.0.0.1:8080/health
# {"status":"ok","sessions":0}
```

---

## 6. Nginx（HTTPS、WebSocket、限流）

### 6.1 证书

```bash
apt install -y certbot python3-certbot-nginx
certbot certonly --nginx -d <你的域名>      # 证书在 /etc/letsencrypt/live/<你的域名>/
systemctl list-timers | grep certbot        # 确认自动续期已开启
```

用云厂商证书的，把 `fullchain.pem` 与 `privkey.pem` 放到固定路径，修改下面的 `ssl_certificate*` 即可。

### 6.2 站点配置

`/etc/nginx/sites-available/duplex-recorder`：

```nginx
# WebSocket 升级头
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

# 注册 / 登录限流（服务端只对登录失败计数，注册无限流）
limit_req_zone $binary_remote_addr zone=duplex_auth:10m rate=10r/m;

upstream duplex_app {
    server 127.0.0.1:8080;
    keepalive 32;
}

server {
    listen 80;
    server_name <你的域名>;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl http2;
    server_name <你的域名>;

    ssl_certificate     /etc/letsencrypt/live/<你的域名>/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/<你的域名>/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;

    add_header Strict-Transport-Security "max-age=31536000" always;
    add_header X-Content-Type-Options nosniff always;
    add_header Permissions-Policy "microphone=(self)" always;

    # 分片 30s@48k = 2.88MB；JSON 上限 1MB。留余量到 4MB
    client_max_body_size 4m;

    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto https;

    # 会中实时语音 + 信令（长连接；服务端 10s 心跳）
    location = /api/ws {
        proxy_pass http://duplex_app;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
        proxy_buffering off;
    }

    # 注册 / 登录：按 IP 限流
    location ~ ^/api/auth/(register|login)$ {
        limit_req zone=duplex_auth burst=5 nodelay;
        limit_req_status 429;
        proxy_pass http://duplex_app;
        proxy_set_header Connection "";
    }

    # 分片上传：边收边转，不在 Nginx 落临时文件
    location /api/upload/ {
        proxy_request_buffering off;
        proxy_read_timeout 120s;
        proxy_pass http://duplex_app;
        proxy_set_header Connection "";
    }

    # 可选：运维接口只允许内网 / 办公网访问（口令之外再加一层）
    # location ~ ^/api/(report$|session/[^/]+/(manifest|close|qa)$) {
    #     allow 10.0.0.0/8;
    #     allow <办公网出口IP>;
    #     deny all;
    #     proxy_pass http://duplex_app;
    #     proxy_set_header Connection "";
    # }

    location / {
        proxy_pass http://duplex_app;
        proxy_set_header Connection "";
    }
}
```

```bash
ln -sf /etc/nginx/sites-available/duplex-recorder /etc/nginx/sites-enabled/
rm -f /etc/nginx/sites-enabled/default
nginx -t && systemctl reload nginx
```

### 6.3 防火墙

```bash
ufw allow 22/tcp
ufw allow 80/tcp
ufw allow 443/tcp
ufw allow 7881/tcp    # WebRTC 媒体（TCP 回退）
ufw allow 7882/udp    # WebRTC 媒体（UDP，首选）
ufw enable
ufw status            # 8080 / 7880 不应出现在放行列表
```

云服务器还要在**安全组**里放行 80/443、**TCP 7881、UDP 7882**，并确认 8080、7880 **没有**对公网放行。
7881/7882 未放行时会中实时通话会自动回退到 WS 备用通道（能用，但跨境网络下容易断续）。

### 6.4 WebRTC 实时通话（LiveKit SFU）

会中"听到对方"走 WebRTC（Opus / UDP，浏览器自带抗丢包与自适应抖动缓冲），**录音链路不经过这里**
（本地 48k 分片与 WS 上行参考轨均不变）。LiveKit 不可用时客户端自动回退 WS 下行收听。

```bash
curl -sSL https://get.livekit.io | bash          # 安装到 /usr/local/bin/livekit-server
```

`/etc/livekit.yaml`（`<公网IP>` 填服务器公网 IP；API Key/Secret 用随机串）：

```yaml
port: 7880                 # 信令，只监听本机，由 Nginx 的 /rtc 反代
bind_addresses: [127.0.0.1]
rtc:
  tcp_port: 7881
  udp_port: 7882
  node_ip: <公网IP>
  use_external_ip: false
keys:
  <API_KEY>: <API_SECRET>
room:
  empty_timeout: 300
  max_participants: 17
```

`/etc/systemd/system/livekit.service` 以 `livekit-server --config /etc/livekit.yaml` 启动（`Restart=always`）。
另建 `/etc/sysctl.d/90-livekit.conf`：`net.core.rmem_max=5000000`、`net.core.wmem_max=5000000`。

`/etc/duplex-recorder/env` 追加（三项缺一即不启用 WebRTC）：

```ini
LIVEKIT_URL=wss://<你的域名>
LIVEKIT_API_KEY=<API_KEY>
LIVEKIT_API_SECRET=<API_SECRET>
```

Nginx 站点（443 server 块内）追加信令反代：

```nginx
location ^~ /rtc {
    proxy_pass http://127.0.0.1:7880;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;
    proxy_read_timeout 3600s;
    proxy_buffering off;
}
```

验证：`curl -s https://<你的域名>/rtc/validate` 返回 `no permissions to access the room` 即信令可达；
会中把鼠标悬停在网络指示上，提示"实时通话：WebRTC"即已生效（"备用通道"表示回退到了 WS）。

---

## 7. 上线验证

按顺序逐项确认：

```bash
# 7.1 外网健康检查
curl -s https://<你的域名>/health                     # {"status":"ok",...}

# 7.2 运维口令生效（不带口令应 403，带口令应 404/409 而不是 403）
curl -s -o /dev/null -w '%{http_code}\n' https://<你的域名>/api/report                       # 403
curl -s -o /dev/null -w '%{http_code}\n' -H "X-Admin-Token: <ADMIN_TOKEN>" https://<你的域名>/api/report   # 200

# 7.3 8080 不对外
curl -m 5 http://<服务器公网IP>:8080/health          # 应超时或被拒绝
```

7.4 **真机全流程**（至少一次；流水线不设最短时长限制，短会话也会正常交付）：

1. 电脑浏览器（Chrome / Edge）打开 `https://<你的域名>`，注册 → 预定会议 → 入会。会前检测：对麦克风说话，等级条会跳动；测试扬声器后勾选确认。
2. 手机浏览器打开同一域名，用会议号加入。推荐两端**戴耳机**；外放也可以（浏览器回声消除已开启），但请调低扬声器音量。
3. 会中检查：
   - 说话时工具栏话筒里的绿色在跳，对方头像出现绿圈；
   - 点"静音"后话筒变红并带斜杠；
   - 点 ^ 能列出麦克风；
   - 双方能互相听到。
4. 主持人"结束会议"，等两端显示"上传完成"。
5. 服务器上应出现 `/srv/duplex/data/manifests/<session_id>.json`。等待或手动触发第 8 节的流水线，`/srv/duplex/delivery/` 下应生成 48k 分轨、混音与标注。

7.5 **压测（可选）**：`node scripts/loadtest.mjs --meetings 5 --speakers 6 --seconds 60 --store /tmp/lt`。它在**本机另起一个进程内服务**，压的是服务端处理能力，不经过 Nginx 与公网带宽，不影响线上数据。

---

## 8. 离线流水线

关房后服务把 manifest 写到 `$STORE_ROOT/manifests/<session_id>.json`。流水线读取 manifest + 原始数据，产出交付物。它**不会**被服务自动触发，用 systemd timer 定期批处理。

两种关房路径：

- **正常关房**：全员上传齐备后自动关房并写出 manifest。
- **上传超时关房**：UPLOADING 超过 24 小时后关房，此时**不会**自动写 manifest，须用运维接口拉取一次。拉取到的 manifest 中缺块的分段带 `expected_audio_sample_index_end`，流水线须加 `--allow-missing-chunks`，缺口由参考轨补齐。

下面的脚本两种都会处理。

### 8.1 批处理脚本

`/opt/duplex-recorder/bin/pipeline-batch.sh`：

```bash
#!/usr/bin/env bash
# 对已关房的会话跑离线流水线。幂等：已成功 / 已阻断的会话不重复处理。
set -uo pipefail
set -a; . /etc/duplex-recorder/env; set +a

APP=/opt/duplex-recorder/app
PY=/opt/duplex-recorder/venv/bin/python
OUT=/srv/duplex/delivery
STATE=/srv/duplex/pipeline-state
mkdir -p "$OUT" "$STATE"
cd "$APP" || exit 1

# 防止上一轮还没跑完又启动
exec 9>"$STATE/.lock"
flock -n 9 || exit 0

# ① 超时关房的会话没有 manifest 文件：通过运维接口拉取一次（服务端会同时落盘）
sids=$("$PY" - "$STORE_ROOT" <<'PY'
import json, os, sys
root = sys.argv[1]
try:
    with open(os.path.join(root, "sessions.wal.json"), encoding="utf-8") as f:
        snaps = json.load(f).get("snapshots", [])
except FileNotFoundError:
    snaps = []
for s in snaps:
    if s.get("state") == "CLOSED" and s.get("tEndMonoMs") is not None and \
            not os.path.exists(os.path.join(root, "manifests", s["sessionId"] + ".json")):
        print(s["sessionId"])
PY
)
for sid in $sids; do
  [ -e "$STATE/$sid.nomanifest" ] && continue
  # --noproxy：服务器若配置了 http_proxy，访问本机也会被转发到代理
  if ! curl -fsS --noproxy '*' -o /dev/null -H "X-Admin-Token: $ADMIN_TOKEN" \
        "http://127.0.0.1:$PORT/api/session/$sid/manifest"; then
    # 典型原因：会议里没有任何说话人元数据（空会议）。标记后不再重试。
    echo "manifest 拉取失败：$sid" >&2
    touch "$STATE/$sid.nomanifest"
  fi
done

# ② 逐场跑流水线（串行，控制内存峰值）
for m in "$STORE_ROOT"/manifests/*.json; do
  [ -e "$m" ] || continue
  sid=$(basename "$m" .json)
  if [ -e "$STATE/$sid.ok" ] || [ -e "$STATE/$sid.blocked" ]; then continue; fi
  flags=()
  grep -q '"expected_audio_sample_index_end"' "$m" && flags+=(--allow-missing-chunks)
  if "$PY" -m src.pipeline.cli --manifest "$m" --store "$STORE_ROOT" --out "$OUT" "${flags[@]}" \
        > "$STATE/$sid.json" 2> "$STATE/$sid.err"; then
    touch "$STATE/$sid.ok"
    echo "交付完成：$sid"
  else
    rc=$?
    # 退出码 2 = 质量门禁阻断（如无法自愈的大段缺失），结果确定，不再重试
    # 退出码 1 = 输入错误（读 manifest 失败、MD5 不符等），保留下次重试并告警
    [ "$rc" -eq 2 ] && touch "$STATE/$sid.blocked"
    echo "流水线失败（rc=$rc）：$sid，详见 $STATE/$sid.json" >&2
  fi
done
```

```bash
mkdir -p /opt/duplex-recorder/bin
# 写入上面的脚本后：
chmod 755 /opt/duplex-recorder/bin/pipeline-batch.sh
```

### 8.2 定时运行

`/etc/systemd/system/duplex-pipeline.service`：

```ini
[Unit]
Description=duplex-recorder 离线流水线批处理
After=duplex-recorder.service

[Service]
Type=oneshot
User=duplex
Group=duplex
ExecStart=/opt/duplex-recorder/bin/pipeline-batch.sh
Nice=10
IOSchedulingClass=idle
```

`/etc/systemd/system/duplex-pipeline.timer`：

```ini
[Unit]
Description=每 15 分钟处理已关房会话

[Timer]
OnBootSec=5min
OnUnitActiveSec=15min

[Install]
WantedBy=timers.target
```

```bash
systemctl daemon-reload
systemctl enable --now duplex-pipeline.timer
systemctl start duplex-pipeline.service          # 立即跑一次
journalctl -u duplex-pipeline -n 50 --no-pager
```

### 8.3 结果说明

每场会议在 `/srv/duplex/pipeline-state/` 下留：

- `<sid>.json`：流水线输出。`ok:true` 时含交付文件列表与 `warnings`；失败时含 `blocked_stage` / `problems` 或 `error`。
- `<sid>.ok`：已交付。`<sid>.blocked`：被质量门禁阻断，须人工复核。`<sid>.nomanifest`：空会议。

交付目录结构：

```
/srv/duplex/delivery/
├── tracks/<session_id>/<topic>_<speaker_id>_<record_time>.wav   48k/16bit/单声道，整场等长
├── mix/<session_id>/<topic>_mix_<record_time>.wav
├── annotations/…json     对齐、热备补洞、换麦时刻、质检结果
├── meta/…_meta.json
└── path_mapping/<session_id>.json   文件清单 + MD5
```

需要重跑某场时，删掉它的 `.ok` / `.blocked` 标记即可。流水线先写临时目录再整体提交，重跑不会留下半截文件。

### 8.4 净语音时长回传（可选）

流水线不跑 VAD。若需要按净语音时长出报表，对交付分轨另行统计后回传：

```bash
curl -X PUT -H "X-Admin-Token: $ADMIN_TOKEN" -H 'Content-Type: application/json' \
  http://127.0.0.1:8080/api/session/<sid>/qa \
  -d '{"speakers":{"<speaker_id>":{"speech_duration_sec":1234.5,"is_valid_speaker":true}}}'
```

---

## 9. 数据、备份与保留

| 路径 | 内容 | 备份要求 |
|---|---|---|
| `/srv/duplex/data/*.wal.json` | 会话状态、说话人元数据、账号（口令为哈希）、预定会议 | **必须**，每小时；丢失后无法生成 manifest |
| `/srv/duplex/data/manifests/`、`qa/` | manifest、QA 回传 | 必须，每天 |
| `/srv/duplex/data/raw/`、`ref/` | 原始音频 | 必须，交付验收前不能丢；建议同步到对象存储 / NAS |
| `/srv/duplex/data/spool/` | 录制中参考轨的临时页 | 不需要备份 |
| `/srv/duplex/delivery/` | 交付物 | 交付给需求方前必须备份 |
| `/etc/duplex-recorder/env`、Nginx 配置、证书 | 配置 | 变更时备份（env 含口令，加密保存） |

示例（每小时同步到另一块盘或 NAS，用 cron 或 systemd timer 调度）：

```bash
rsync -a /srv/duplex/data/ <备份目标>/data/ --exclude spool/
rsync -a /srv/duplex/delivery/ <备份目标>/delivery/
```

**保留策略需要业务确认**：原始数据（raw/ref）是否在交付验收后删除或转冷存储、保留多久，应与第 2 节的隐私承诺一致。确定前不要自动删除。

### 9.1 归档到阿里云 OSS

方案：录音与流水线仍在本地处理；每场会议经流水线处理后（交付成功或被阻断），把原始数据（`raw/`、`ref/`、manifest）与交付物上传到 OSS，逐个核对 MD5，归档满 7 天后再删除本地副本。

**① 权限策略**（RAM 控制台 → 权限管理 → 权限策略 → 创建，脚本编辑，名称 `DuplexAudioOssRW`）。只允许读写这一个 bucket，**不含删除权限**——服务器被入侵也删不掉已归档数据：

```json
{
  "Version": "1",
  "Statement": [
    { "Effect": "Allow", "Action": ["oss:ListObjects", "oss:GetBucketInfo"],
      "Resource": ["acs:oss:*:*:duplex-audio"] },
    { "Effect": "Allow", "Action": ["oss:PutObject", "oss:GetObject", "oss:AbortMultipartUpload", "oss:ListParts"],
      "Resource": ["acs:oss:*:*:duplex-audio/*"] }
  ]
}
```

**② 凭证**：
- ECS 云服务器：给实例绑定 RAM 角色（信任主体为云服务器 ECS），授予上面的策略，服务器上不存密钥。
- **轻量应用服务器**（本部署）不支持绑定实例 RAM 角色：建 RAM 用户（只开 OpenAPI 访问、不开控制台登录），授予上面的策略，创建 AccessKey，由管理员手工写入 `/etc/duplex-recorder/oss.env`（模板见 `deploy/oss.env.example`）：

```bash
sudo install -m 600 -o root -g root deploy/oss.env.example /etc/duplex-recorder/oss.env
sudo nano /etc/duplex-recorder/oss.env     # 填 OSS_ACCESS_KEY_ID / OSS_ACCESS_KEY_SECRET
```

该文件只有 root 可读，由 systemd 以 `EnvironmentFile=` 读入；**不得提交到仓库**，也不要贴到聊天/工单里。AccessKey 建议每几个月在 RAM 控制台轮换一次（新建 → 更新文件 → 停用旧 Key）。

**③ 依赖**：`.venv/bin/pip install "oss2>=2.18"`（或 `pip install -e .[archive]`）。

**④ 连通性自检**（实测新加坡 → 杭州约 15 MB/s）：写入、读回内容一致、删除应被拒绝、写其他 bucket 应被拒绝。

**⑤ 定时归档**（`scripts/oss_archive.py`，每 30 分钟，`deploy/duplex-archive.{service,timer}`）：

```bash
sudo cp deploy/duplex-archive.service deploy/duplex-archive.timer /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now duplex-archive.timer
```

每次运行：① 流水线已出结果（`.ok` / `.blocked`）且未归档的会议 → 上传（同名同 MD5 的对象跳过）→ 逐个 HEAD 核对大小与 MD5 → 最后写 `sessions/<sid>/ARCHIVE.json` 并在本地记 `<sid>.archived`；② 归档满 7 天的会议 → 再次核对 OSS 与本地 MD5，全部一致才删除本地 `raw/`、`ref/` 与交付音频（manifest、流水线结果保留），记 `<sid>.purged`；任一不符则本场一个文件都不删；③ 状态文件（`*.wal.json`）快照到 `system/wal/<日期>/<小时>/`。

OSS 目录：`sessions/<sid>/{raw,ref,delivery,pipeline}/…`、`manifest.json`、`ARCHIVE.json`；
授权书单独放 `consents/<sid>/{音频保存名称}_{签署人姓名}.pdf`（与数据集前缀分开，避免身份信息混入交付归档）。

手动命令（以服务身份运行，凭证由 systemd 读入）：

```bash
RUN="sudo systemd-run --quiet --wait --pipe --uid=admin --gid=admin -p WorkingDirectory=$PWD \
     -p EnvironmentFile=/etc/duplex-recorder/oss.env .venv/bin/python scripts/oss_archive.py --store $PWD/data"
$RUN status                              # 每场：流水线结果 / 已归档 / 已删本地
$RUN backup-pending                      # 尚未处理完的会议原始数据先传一份（不删本地）
$RUN restore <sid> --to /tmp/restore     # 从 OSS 恢复并逐个核对 MD5
```

已删本地副本的会议需要重跑流水线时：先 `restore`，把 `raw/`、`ref/` 放回 `data/raw/<sid>/`、`data/ref/<sid>/`，删掉 `pipeline-state/<sid>.{ok,blocked,archived,purged}` 再触发流水线。

**磁盘满的后果**：分片上传失败（客户端会在本地缓冲并重试），参考轨无法落盘（缺口标为 loss）。务必配置第 10 节的磁盘告警。

### 9.2 数据采集授权协议（consent）

每场会议每位参会人签署一份《语音数据录制与授权声明书》：会议结束后在「我的会议」点 [授权]，
阅读文本 → 手动填写姓名/身份证号/联系电话/常住地址 → 手机手写签名 → 服务端合成 PDF 存证。
中国大陆默认中文版，其他默认英文版（页面可切换，记录实际签署版本）。

**依赖与模板（一次性）**：

```bash
source .venv/bin/activate
pip install reportlab                      # 或 pip install -e ".[consent]"

# 法务 docx 放在仓库外（公开仓库禁止），逐字提取为签署模板：
python3 scripts/extract_consent_docs.py \
    /srv/duplex/consent-src/语音数据录制与授权声明书.docx \
    /srv/duplex/consent-src/VoiceDataRecordingandAuthorizationStatement.docx
# → deploy/consent-docs.json（已 .gitignore；法务改版后重跑并升 CONSENT.DOC_VERSION）
```

模板缺失时服务照常运行，仅签署功能禁用（启动日志会提示）。

**systemd 环境变量**（追加进 `/etc/duplex-recorder/env` 或 unit 的 Environment=）：

```ini
CONSENT_ROOT=/srv/duplex/consents              # 与录音数据物理隔离，权限 700
CONSENT_PYTHON=/home/admin/duplex-recorder/.venv/bin/python
CONSENT_PARTY_B=北京豹款科技有限公司
CONSENT_PARTY_B_EN=Beijing Baokuan Technology Co., Ltd.   # 英文版协议上的乙方名称
# CONSENT_DOCS=/opt/duplex-recorder/app/deploy/consent-docs.json   # 默认即此位置
```

```bash
sudo mkdir -p /srv/duplex/consents && sudo chown admin:admin /srv/duplex/consents && sudo chmod 700 /srv/duplex/consents
sudo systemctl restart duplex-recorder
```

**存储结构**（不进 delivery、不进数据集归档前缀；OSS 归档如需备份另配独立桶权限）：

```
/srv/duplex/consents/<session_id>/<user_id>.json    签署记录（字段原文 + SHA-256 存证 + IP/UA/时间）
/srv/duplex/consents/<session_id>/<user_id>.pdf     合成协议（页脚含校验码）
/srv/duplex/consents/<session_id>/<user_id>.sign.png 手写签名原件
```

**OSS 备份**（`duplex-archive.timer` 每 30 分钟顺带执行，也可手动 `backup-consents`）：
PDF 上传到 `consents/<sid>/<音频保存名称>_<签署人姓名>.pdf`——与该场交付分轨同名加姓名后缀，
一人多轨则每轨一份；manifest 未产出时本轮跳过、下轮重试；本地原件永久保留（法律凭证不以 OSS 为准）。

**核对与查询**：

```bash
curl -s -H "X-Admin-Token: $ADMIN_TOKEN" http://127.0.0.1:8080/api/consent/list | python3 -m json.tool | head -40
```

PDF 未被替换的复核公式：`sha256("<consent_id>|<signed_at_ms>|<姓名>|<身份证号>")` 前 10 位 = 页脚 verify 码。

**注意**：协议记录含身份证号与住址（身份信息），`/api/consent/list` 务必只走本机或加 Nginx allow 名单；
注册页"不含身份信息"的文案已按此现实修订过，若法务调整字段需同步。

---

## 10. 监控与日志

| 项 | 做法 | 告警条件 |
|---|---|---|
| 存活 | 外部探测 `GET https://<域名>/health` | 连续 3 次非 200 |
| 进程重启 | `journalctl -u duplex-recorder \| grep 未捕获异常` | 出现即告警 |
| 磁盘 | `df -h /srv/duplex` | 使用率 > 80% |
| 流水线 | `/srv/duplex/pipeline-state/*.blocked`，以及持续失败的 `.err` | 出现新 blocked；同一场连续失败 |
| 证书 | certbot 自动续期；外部探测证书剩余天数 | < 14 天 |
| 带宽 | 云监控出入流量 | 接近带宽上限 |

日志都在 journald：

```bash
journalctl -u duplex-recorder -f                 # 实时看服务日志
journalctl -u duplex-pipeline --since today      # 今天的流水线运行
```

建议给 journald 设置保留上限：`/etc/systemd/journald.conf` 中 `SystemMaxUse=2G`。

---

## 11. 升级与回滚

### 11.1 查看是否有进行中的会议

升级会重启服务。服务支持断电恢复（会话、元数据、已落盘参考轨都会恢复；客户端分片自动续传），但**正在开会的人会断线几秒、参考轨出现短缺口**。应在无会议时段操作：

```bash
python3 - <<'PY'
import json
d = json.load(open("/srv/duplex/data/sessions.wal.json", encoding="utf-8"))
busy = [s["sessionId"] for s in d["snapshots"] if s["state"] in ("CREATED", "RECORDING", "CLOSING")]
up = [s["sessionId"] for s in d["snapshots"] if s["state"] == "UPLOADING"]
print("会议中:", busy or "无")
print("上传中:", up or "无（上传中重启也安全：客户端会续传）")
PY
```

### 11.2 升级

```bash
REL=v3.1.1
rsync -a --exclude '.git' --exclude 'data/' <新代码目录>/ /opt/duplex-recorder/releases/$REL/
cd /opt/duplex-recorder/releases/$REL && node --test "tests/unit/**/*.mjs"     # 先在新目录自测

systemctl stop duplex-pipeline.timer
ln -sfn /opt/duplex-recorder/releases/$REL /opt/duplex-recorder/app
systemctl restart duplex-recorder
curl -s http://127.0.0.1:8080/health
systemctl start duplex-pipeline.timer
```

前端页面由服务直接下发，且响应头为 `Cache-Control: no-store`。用户刷新页面即拿到新版，客户端与服务端始终同版本。

### 11.3 回滚

```bash
ln -sfn /opt/duplex-recorder/releases/<上一个版本> /opt/duplex-recorder/app
systemctl restart duplex-recorder
```

### 11.4 跨版本兼容注意

- **v3.1 与 v3.0 不兼容**：实时语音帧由 960 改为 320 采样，旧页面发来的帧会被拒收。已打开旧页面的用户须刷新。
- manifest 由 1.0 升到 2.0。新流水线拒收 1.0 manifest，v3.0 期间录制的场次须用 v3.0 版流水线处理，**保留旧版本目录与 venv**。

---

## 12. 已知限制（上线时须知）

| 限制 | 影响 | 当前对策 |
|---|---|---|
| 单实例 | 不能水平扩展；单机故障期间无法开会 | 云盘快照 + 第 9 节备份；故障后在新机恢复 `/srv/duplex/data` 即可续用 |
| 已结束的会话一直留在内存（不淘汰） | 长期运行内存缓慢增长 | 每周在无会议时段重启一次服务（状态从 WAL 恢复） |
| 预写日志为同步整文件写 | 会议很多时，每次进出房 / 元数据更新都重写整个文件 | 单机几十场并发内可接受；更大规模需改为数据库 |
| 注册接口无服务端限流 | 可被批量注册 | 已在 Nginx 限流（6.2 节） |
| 授权协议为普通电子签名 | 诉讼场景证据力有限（内部授权凭证足够） | 每份 PDF 带 SHA-256 存证与校验码（9.2 节）；如需更强效力再接第三方电子签 |
| 外放时的残余回声 | 回声消除已开启，但外放音量过大或设备较差时仍可能有残余串音，串音超标的场次会被流水线拦截 | 入会页推荐佩戴耳机；外放时调低音量 |
| 会中可切换麦克风 | 同一分轨前后音色可能不同 | 切换时刻记入 manifest 与标注并告警，质检时重点复核 |

---

## 13. 常见问题排查

| 现象 | 排查 |
|---|---|
| 页面提示无法使用麦克风 | 是否 HTTPS 访问；浏览器地址栏的麦克风权限；手机微信内置浏览器可能不支持，改用系统浏览器 |
| 入会后一直"连接中" | WebSocket 被拦截：检查 Nginx 的 `/api/ws` 配置（Upgrade 头）；浏览器开发者工具 Network → WS 看握手状态码 |
| 分片上传失败 413 | Nginx `client_max_body_size` 小于 4m |
| 听不到对方 | 对方是否开麦；本端"收听"是否为开；外放时音量是否过大；看 `/api/ws` 是否在收消息 |
| 会议结束后迟迟没有 manifest | 有人还没上传完（会议列表显示"上传中"）。全员上传齐备后自动关房；超过 24 小时由第 8 节脚本按超时处理 |
| 运维接口返回 403 | 请求头 `X-Admin-Token` 与 env 中 `ADMIN_TOKEN` 不一致 |
| 流水线 `blocked_stage: layer3` | 多为串音超标或无法自愈的缺失，见 `<sid>.json` 的 `problems` |
| 流水线 `OSError: [Errno 19] No such device` | 旧版本在不支持 mmap 的网络盘上会触发，v3.1 已修复；确认 `app` 软链接指向新版本 |
| 服务反复重启 | `journalctl -u duplex-recorder -n 200`；`STORE_ROOT` 权限（须属 duplex 用户）；磁盘是否已满 |
