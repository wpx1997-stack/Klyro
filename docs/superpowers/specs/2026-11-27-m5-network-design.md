# M5 网络能力：代理、跳板机与端口转发 — 设计

- 日期：2026-11-27
- 状态：已确认，待实现
- 范围：M5 全部范围
- 关联：`docs/SPEC.md` §4、`docs/ROADMAP.md` M5

## 1. 目标

把 M1 起只保存、不执行的网络配置变成真实能力：

1. HTTP CONNECT / SOCKS5 代理，支持 Basic 与用户名密码认证，代理密码只进 OS 凭据库。
2. 有序、多级跳板机链；每跳引用一个已保存会话，使用该会话自己的主机、端口、用户名、认证、代理和 keepalive。
3. keepalive 实际生效，自动重连保持现有 3 次、1/2/4 秒退避。
4. 本地、远程、SOCKS5 三种端口转发真实运行；连接成功后自动启动 `enabled` 规则，断开/重连时清理并恢复。
5. 顶部“网络”弹层展示运行状态，并可逐条手动启停；规则配置仍在会话编辑器。

验收以真实链路为准：能通过代理或跳板机连接目标机；本地转发能访问远端服务；SOCKS5 转发能完成握手并代理 TCP。

## 2. 非目标

- 不做 SSH Agent、2FA / keyboard-interactive、证书认证。
- 不做 SOCKS5 入站认证（转发监听不要求用户名密码）；默认只绑定回环地址。
- 不做 UDP ASSOCIATE、BIND 或 SOCKS4。
- 不做 HTTP 代理的非 CONNECT 模式（例如把 SSH 伪装成普通 HTTP 请求）。
- 不做转发规则热更新：编辑器保存后，规则在下一次连接或手动启停时生效。
- 不改变现有自动重连次数与退避；不新增可配置项。
- 不把旧 `jumpHost` 字符串自动转换成新跳板链，也不猜测其凭据。

## 3. 现状与约束

- `Session` / `SessionInput` 已有 `proxyType`、`proxyHost`、`proxyPort`、`jumpHost`、`keepalive`、`forwards`；SQLite schema 版本为 3。
- `ConnectConfig` 只有 host / port / user / auth；`SshClient::connect` 使用 `russh::client::connect`，没有代理、跳板或 keepalive。
- `test_connection` 与 `connect_session` 对非 `none` 代理和非空 `jumpHost` 直接返回 `unsupported`。
- 凭据库账户为 `session:{id}:password` 和 `session:{id}:passphrase`；代理密码需要新账户。
- 转发规则已有 `type`（local/remote/socks5）、`bind`、`localPort`、`remoteHost`、`remotePort`、`enabled`，但从未执行。
- `russh 0.65.4` 支持：
  - `client::connect_stream`：在任意 `AsyncRead + AsyncWrite` 上承载 SSH。
  - `channel_open_direct_tcpip` + `Channel::into_stream`：在已连接的跳板机上打开到下一跳/目标的 TCP 通道。
  - `client::Config::keepalive_interval` / `keepalive_max`。
  - `tcpip_forward` / `cancel_tcpip_forward`，以及 handler 的 `server_channel_open_forwarded_tcpip`。
- 现有未知主机确认只用 `trustNewHost: bool` 重试；多跳时这会把链路上所有新主机一起信任，必须收紧为“只信任用户确认过指纹的那一台”。

## 4. 关键决策

用户已确认：

1. 代理支持 HTTP Basic 与 SOCKS5 用户名密码；代理密码存系统凭据库，新增 DB 字段与迁移。
2. 跳板机改为有序引用已保存会话；每跳用自己的主机/用户/凭据；忽略跳板会话自己的跳板链以防循环；旧 `jumpHost` 保留只读提示，不自动猜测。
3. 连接成功后自动启动所有 `enabled` 转发；断开/重连时清理并恢复；仍可在网络弹层手动启停。
4. 转发状态与启停放在顶部“网络”弹层；配置仍在会话编辑器。
5. 本地转发和 SOCKS5 默认仅绑定 `127.0.0.1`；显式填写其他地址时允许，但显示“局域网可访问”警告。
6. 自动重连保持现有 3 次、1/2/4 秒退避；补齐 keepalive 与重连后的转发恢复，不新增可配置项。
7. 每个任务/修复单独提交；全量门禁与独立审查通过后推送 `origin/master`。
8. 中途不再向用户确认；只有不可逆操作或真实阻塞才停止。

实现者决定（不再询问，写在这里供审查）：

- 跳板链最多 10 跳；拒绝自引用和重复引用。
- 代理按“每一跳自己的代理”处理：第 N 跳通过第 N-1 跳的 `direct-tcpip` 通道连接自己的代理（若有），再由代理 CONNECT 到第 N 跳。这样每跳的网络路径与其独立连接时一致。
- 转发使用每个会话独立的“转发主机”SSH 连接，按活动终端引用计数：第一个终端连接时建立，最后一个终端断开时释放。不直接复用某个终端连接，避免同一会话多标签重复绑定端口，也避免终端关闭时把转发留给已释放的连接。
- `enabled` 只表示“连接时自动启动”；手动停止不会改数据库，手动启动可启动 `enabled=false` 的规则。下一次会话连接/自动重连仍按 `enabled` 恢复。
- 网络弹层轮询后端状态（约 2 秒）；不新增全局事件通道。
- 多跳未知主机确认改为精确指纹信任：前端累积用户确认过的 `{host, port, fingerprint}`，重试时只学习匹配的密钥。

## 5. 方案选择

### 5.1 跳板机存储

1. 复用 `jumpHost` 字符串解析：改动小，但无法可靠复用凭据、known_hosts、代理和每跳认证，且用户已明确否决自动猜测。
2. JSON 数组存在 `sessions.jump_host`：无需新表，但失去外键级联，删除跳板会话后会留下悬空 ID，排序和校验都要手工维护。
3. **独立 `session_jumps` 关联表（采用）**：有序、外键级联、可校验重复/自引用；读取时按 `sort_order` 组装。
4. 复制整份跳板配置到目标会话：删除/修改跳板会话后不同步，明确不采用。

### 5.2 转发归属

1. 每个终端各自启动转发：实现最直接，但同一会话开两个标签就会争抢同一个本地端口。
2. 只让第一个终端启动，关闭时迁移到另一个终端：少一条 SSH 连接，但迁移、竞态和 SFTP 复用都会变复杂。
3. **每个会话一条专用转发 SSH 连接，按终端引用计数（采用）**：端口只绑定一次；终端各自重连不影响；最后一个标签关闭时整体释放。代价是每个有转发需求的会话多一条 SSH 登录，但行为可预测。
4. 全局服务进程：超出 v1 范围。

### 5.3 代理路径

1. 代理只作用于最终目标：实现简单，但跳板机所在网络需要代理时无法连接。
2. 代理只作用于第一跳：跳板机之后的代理配置被静默忽略，行为不一致。
3. **每跳使用自己的代理，并沿上一跳的通道建立到代理的 TCP（采用）**：与“每跳使用自己的连接配置”一致；实现集中在连接链构建器。

### 5.4 转发状态

1. 后端推送事件：实时，但要新增事件总线、生命周期和前端订阅清理。
2. **打开弹层时刷新 + 弹层存在期间轮询（采用）**：实现简单，状态足够新；关闭弹层后徽标在下次工作区变化或打开时刷新。
3. 完全手动刷新：状态容易过期，不采用。

## 6. 数据模型与迁移（schema 4）

新增迁移 `crates/quickshell-store/migrations/004_network.sql`：

```sql
ALTER TABLE sessions ADD COLUMN proxy_username TEXT;

CREATE TABLE session_jumps (
    session_id      TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    jump_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    sort_order      INTEGER NOT NULL,
    PRIMARY KEY (session_id, sort_order),
    UNIQUE (session_id, jump_session_id),
    CHECK (session_id <> jump_session_id)
);

CREATE INDEX idx_session_jumps_jump ON session_jumps(jump_session_id);
```

模型变化：

```rust
pub struct Session {
    // existing fields…
    pub proxy_username: Option<String>,
    pub jump_sessions: Vec<String>, // ordered ids
    pub forwards: Vec<Forward>,
}

pub struct SessionInput {
    // existing fields…
    pub proxy_username: Option<String>,
    pub jump_sessions: Vec<String>,
    pub forwards: Vec<ForwardInput>,
}
```

- `SessionDto` / `SessionFormDto` / TypeScript 镜像增加 `proxyUsername`、`jumpSessions`。
- 旧 `jump_host` 字段保留在 DB、模型和 DTO 中；编辑器只读展示，不参与连接。
- 删除作为跳板的会话时，`session_jumps` 行由外键级联删除。
- 读写顺序：`list_sessions` / `get_session` 附带 `jump_sessions`；`create_session` / `update_session` 在同一事务内重建链。
- 校验：最多 10 个；不能包含自身；不能重复；引用的会话必须存在（在 store 层查询，返回 `InvalidInput`）。
- 复制会话时复制链和 `proxy_username`；不复制旧 `jump_host` 以外的任何凭据。

## 7. 凭据

新增账户：`session:{id}:proxy-password`。

`SecretSnapshot` / `entries` / `restore` 覆盖三类秘密。`plan_secret_changes` 改为接收一个输入结构，避免继续膨胀参数：

```rust
pub struct SecretInputs {
    pub password: Option<SecretString>,
    pub passphrase: Option<SecretString>,
    pub proxy_password: Option<SecretString>,
    pub proxy_auth_enabled: bool,
    pub proxy_auth_previously_enabled: bool,
    pub clear_password: bool,
    pub clear_passphrase: bool,
    pub clear_proxy_password: bool,
}
```

代理密码规则：

- 新建：填写了就写入；没填就不写（允许无认证或空密码）。
- 更新：填写了替换；点“清除”删除；留空保持不变。
- `proxy_type = none`、`proxy_username` 为空，或切换到无代理时删除代理密码。
- 删除会话：删除三类账户。
- 复制会话：复制已有的三类秘密到新 id，失败时回滚已写账户。
- 任何日志、错误、DTO 都不包含秘密值。

`SessionDto` 增加 `proxyCredentialState`，取值复用 `present | missing | not_required | unavailable`：无代理或无用户名时为 `not_required`；有用户名时按 vault 读取结果映射。

## 8. 连接链

### 8.1 配置类型

`quickshell-core`：

```rust
pub enum ProxyKind { Http, Socks5 }

pub struct ProxyConfig {
    pub kind: ProxyKind,
    pub host: String,
    pub port: u16,
    pub username: Option<String>,
    pub password: Option<SecretString>,
}

pub struct ConnectConfig {
    pub host: String,
    pub port: u16,
    pub user: String,
    pub auth: AuthMethod,
    pub proxy: Option<ProxyConfig>,
    pub keepalive: Option<Duration>,
}

pub struct ConnectionChain {
    pub jumps: Vec<ConnectConfig>, // 第一跳到最后一跳
    pub target: ConnectConfig,
}
```

`Debug` 手写或依赖 `SecretString` 的脱敏实现；测试断言密码不出现在 `Debug`。

### 8.2 建链算法

`SshClient::connect_chain(chain, known_hosts)`：

1. `previous: Option<SshClient> = None`。
2. 对每一跳（按顺序）和最后的目标：
   - 若 `previous` 为空：`TcpStream::connect(proxy?proxy:host, proxy?port:port)`。
   - 若 `previous` 存在：`previous.handle.channel_open_direct_tcpip(proxy?proxy:host, proxy?port:port)`，再 `into_stream()`。
   - 若该跳配置了代理：在流上完成代理握手，得到“到该跳 host:port”的隧道流。
   - `russh::client::connect_stream(config, stream, handler)`。
   - 认证；失败时包装成“跳板机 N（host）认证失败”。
   - 生成新的 `SshClient`，把上一跳作为 `upstream` 字段持有，确保底层通道不被提前关闭。
3. 返回目标 `SshClient`；中途任一步失败，已建立的上一跳随栈展开关闭。

keepalive：每跳的 `russh::client::Config.keepalive_interval = Some(hop.keepalive)`；`keepalive_max` 保持 russh 默认 3。目标超时仍由命令层整体 `timeout` 控制。

错误包装：

```rust
CoreError::Jump { index: usize, host: String, source: Box<CoreError> }
CoreError::Proxy(String)
```

`CommandError::from_core` 递归解包 `Jump`，保留 `unknown_host_key` / `host_key_mismatch` 的结构化 details；代理错误映射为 `proxy` 代码。

连接测试必须测试编辑器当前表单里的网络配置，而不是已保存配置：请求携带代理主机/端口/用户名、可选的新代理密码、跳板会话 id 列表和目标认证信息；代理密码留空时回退到该会话已保存的代理密码。跳板会话本身仍从数据库读取，未保存的跳板会话不能用于测试。

### 8.3 代理握手

HTTP CONNECT：

- 发送 `CONNECT host:port HTTP/1.1`、`Host: host:port`，有用户名时加 `Proxy-Authorization: Basic base64(user:password)`。
- 读取响应头直到 `\r\n\r\n`，上限 16 KiB；状态码必须是 200。
- 保留读取过程中多读到的字节，包装成带前缀的流，不能丢弃（否则 SSH banner 会丢失）。
- 任何非 200、超长响应、连接关闭都返回 `CoreError::Proxy`。

SOCKS5：

- 问候：`05 nmethods methods`。有用户名时提供 `00`（无认证）和 `02`（用户名密码），否则只提供 `00`。
- 服务端选择 `02` 时发送 RFC 1929：`01 ulen username plen password`，校验回复 `01 00`。
- 连接请求：`05 01 00 ATYP ADDR PORT`；域名用 `03 len domain`，IPv4/IPv6 分别用 `01`/`04`。
- 解析回复并检查 `REP == 0`；按 ATYP 读完 BND.ADDR/BND.PORT。
- 地址解析失败、认证失败、命令不支持都返回可读的 `CoreError::Proxy`。

### 8.4 精确主机密钥信任

新增类型：

```rust
pub struct TrustedHostKey {
    pub host: String,
    pub port: u16,
    pub fingerprint: String,
}
```

`KnownHosts` 增加 `trusted: Vec<TrustedHostKey>`。`verify` 的顺序：

1. 已在 known_hosts：通过。
2. `trust_new`：学习（保留给内部 SFTP 重连等“主机已知”的场景）。
3. 当前密钥指纹与 `trusted` 中某条 `{host, port, fingerprint}` 完全匹配：学习并通过。
4. 否则返回 `UnknownHostKey`。

`ConnectSessionRequest` / `TestConnectionRequest` 用 `trustedHosts: TrustedHostKey[]` 取代 `trustNewHost`。前端：

- 每次遇到 `unknown_host_key` 就弹一次确认，把该条加入累积列表后重试；最多 `MAX_JUMPS + 1`（11）次，覆盖 10 跳加目标。
- 关闭确认或超过次数则抛出原错误。
- `host_key_mismatch` 永不进入确认流程。

## 9. 转发主机与运行状态

### 9.1 生命周期

- 终端连接成功后，`ForwardManager::acquire(terminalId, sessionId, plan)`：
  - 登记 `terminalId` 到该会话的活动终端集合。
  - 若这是第一个终端，保存连接计划，异步建立专用 SSH 连接（不阻塞终端打开）。
  - 连接成功后自动启动所有 `enabled` 规则；失败则把规则状态置为 `error`，终端本身不受影响。
- 终端 reader 结束（用户关闭、远端退出、网络断开）时 `release(terminalId)`：
  - 移除终端；集合为空时停止所有规则、取消远端监听、关闭转发 SSH 连接并删除会话条目。
- 自动重连：旧终端 release、新终端 acquire；状态先清理再恢复。用户关闭终端时，`disconnect_terminal` 先释放转发租约再排队关闭 PTY；网络断开时 reader 先移除终端并释放租约，再发送 `closed` 事件，保证前端重连时不会与旧租约重叠。
- 多标签：第二个标签只增加引用，不重复启动规则；关闭非最后一个标签不停止转发。
- 会话配置变更：若主机、认证秘密、代理、跳板链、keepalive 或转发规则发生变化，命令层调用 `ForwardManager::reset(sessionId)`：停止并清理所有运行规则、关闭旧转发主机，但保留活动终端租约；规则显示为已停止，下一次手动启动或重新连接使用新配置。仅改名称/备注/颜色等不影响转发。
- 转发主机失联后，网络弹层的“启动”按钮会用新的连接计划重建转发主机并启动该规则；用户不必关闭终端。

### 9.2 管理器状态

每个会话保存：

```rust
struct SessionForwardHost {
    leases: HashSet<String>,
    plan: Arc<ConnectionPlan>,
    client: Option<Arc<SshClient>>,
    generation: u64,
    rules: HashMap<String, RuleRuntime>, // key = stored forward id
    manually_stopped: HashSet<String>,
    pending_starts: HashSet<String>,
    client_error: Option<String>,
}

struct RuleRuntime {
    state: ForwardState, // stopped | starting | running | stopping | error
    message: Option<String>,
    running: Option<RunningForward>,
}
```

规则定义每次从 store 读取，运行状态从管理器读取并按 `forward.id` 合并。这样编辑器新增的规则会显示为“已停止”，可手动启动；删除的规则状态自动消失。

### 9.3 三种转发

本地：

- `TcpListener::bind((bind, localPort))`。
- accept 循环；每个连接 `client.direct_tcpip(remoteHost, remotePort)`，成功后 `copy_bidirectional`。
- 监听失败（端口占用、地址不可用）→ `error` + 可读消息。
- 连接级失败只关闭该连接，监听继续；不把整个规则标错。

远程：

- `client.tcpip_forward(bind, localPort)`，服务器返回实际端口（端口 0 时为动态端口；UI 仍校验 1–65535）。
- 管理器为该客户端启动一个 `forwarded-tcpip` 分发任务，按 `connected_port` 路由到规则。
- 连接到达后本地 `TcpStream::connect(remoteHost, remotePort)`，再 `copy_bidirectional`。
- 停止时取消路由、`cancel_tcpip_forward`、关闭监听任务和活动连接。
- `AllowTcpForwarding no` 或端口占用映射为 `error`。

SOCKS5：

- `TcpListener::bind((bind, localPort))`。
- 每个连接先读问候，只选择无认证 `00`；对非 CONNECT 命令返回 `07`。
- 解析目标地址后 `client.direct_tcpip(targetHost, targetPort)`，回复成功 `05 00 00 01 00000000 0000`，再双向复制。
- 握手超时 10 秒，单规则并发上限 64；默认绑定 `127.0.0.1`。

通用：

- 每个转发任务用 `watch` 取消信号 + `JoinSet` 管理子连接；停止时先通知、再等待最多 1 秒、最后 `abort`。
- 转发只使用目标会话的最终 SSH 连接，所有跳板/代理已经在连接链中透明处理。
- 转发主机失联：监控 `SshClient::is_closed()`，把运行中规则置为 `error("转发连接已断开")`，等待用户重连会话或重新连接。

### 9.4 命令与 DTO

新增：

```text
list_network_status() -> Vec<NetworkSessionDto>
start_forward(sessionId, forwardId) -> void
stop_forward(sessionId, forwardId) -> void
```

```rust
struct NetworkSessionDto {
    session_id: String,
    session_name: String,
    connected: bool,
    forwards: Vec<ForwardRuntimeDto>,
}

struct ForwardRuntimeDto {
    id: String,
    r#type: ForwardType,
    bind: String,
    local_port: i64,
    remote_host: Option<String>,
    remote_port: Option<i64>,
    enabled: bool,
    state: ForwardState, // offline | stopped | starting | running | stopping | error
    message: Option<String>,
}
```

- 只返回有活动终端（引用计数 > 0）的会话；未连接会话不出现在弹层。
- `start_forward` 在转发主机尚未建立时登记 `pending_starts` 并触发连接，立即返回；前端轮询看到 `starting`。
- `stop_forward` 在 `starting` 阶段也生效：加入 `manually_stopped`，连接完成后不启动该规则。
- 手动停止的规则在下一次会话连接/自动重连时清除，并按 `enabled` 重新自动启动。

## 10. 会话编辑器

### 10.1 网络标签

- 代理区：类型、主机、端口、用户名、密码、清除按钮。
  - 密码提示区分“已保存，留空保持不变”“未保存”“保存后替换”“保存后清除”。
  - HTTP 提示“HTTP Basic”；SOCKS5 提示“RFC 1929 用户名/密码”。
  - 用户名留空表示不使用代理认证。
- 跳板链区：
  - 有序行列表，每行一个 `<select>`，选项为其他已保存会话（显示名称 + user@host:port）。
  - 支持添加、上移、下移、删除；默认新增为空选择，必须选择会话才能保存。
  - 提示“每跳使用该会话自己的主机、用户、认证、代理与 keepalive；跳板会话自己的跳板链会被忽略”。
  - 旧 `jumpHost` 非空时显示只读警告：“旧版跳板机配置：…。当前不会使用，也不会自动转换。”不提供自动转换。
- keepalive、超时、自动重连保持现有控件和文案。

### 10.2 转发标签

- 新增行默认 `bind = 127.0.0.1`。
- 绑定地址不是回环地址时，在该行显示警告：
  - local/socks5：“局域网内其他设备可访问此转发。”
  - remote：“远端服务器所在网络可访问此监听。”
- 回环判定：`localhost`、`127.0.0.0/8`、`::1`、`[::1]`；其他值都提示，不阻止保存。
- 转发说明从“M5 才会实际启用”改为“连接成功后自动启动启用项；可在顶部网络弹层手动启停”。
- 同一会话内重复的本地监听端口不阻止保存（不同规则可能分时使用）；运行时冲突显示 `error`。

### 10.3 顶部网络弹层

- 顶栏新增“网络”按钮（`i-network`），带运行中/错误数量徽标。
- 弹层列出所有活动会话，活动标签对应会话排在最前；每个会话显示名称、连接状态和规则。
- 每条规则显示：
  - 类型与方向摘要：`本地 127.0.0.1:3306 → db:3306`、`远程 0.0.0.0:8080 → localhost:80`、`SOCKS5 127.0.0.1:1080`。
  - 状态胶囊：启动中 / 运行中 / 已停止 / 失败 / 未连接。
  - 失败原因；`enabled=false` 标记“不自动启动”。
  - 启停按钮；启动中禁用重复点击。
- 空状态：无活动会话时“打开会话后可管理转发”；会话无规则时“此会话没有转发规则”。
- 打开时立即刷新，之后每 2 秒刷新；工作区标签变化也触发刷新。手动操作后立即刷新。
- 弹层关闭后徽标在下次工作区变化或打开弹层时刷新；不新增后台常驻轮询。

## 11. 错误与安全

- 认证错误继续使用统一文案，不区分用户不存在/密码错误。
- 代理密码、会话密码、口令不进入 SQLite、日志、错误详情或前端持久化。
- 代理握手只记录非秘密的阶段与状态码。
- 跳板链自引用/重复在保存时拒绝；运行时再次防御。
- 未知主机密钥只按用户确认过的精确指纹学习；多跳逐台确认。
- 本地/SOCKS5 默认回环绑定；非回环显式警告。
- 转发监听只由用户配置触发；连接自动启动仅限已保存的 `enabled` 规则。
- SOCKS5 入站无认证，因此默认回环；非回环警告必须可见。

## 12. 测试与验收

### 12.1 单元/集成

- Store：迁移 3→4；旧数据保留；`proxy_username` 与跳板链读写、排序、复制、级联删除；自引用/重复/缺失引用/超过 10 跳拒绝。
- Secrets：代理密码新建/替换/清除/切换无代理/删除会话/复制回滚；密码不出现在 DB 文件。
- Core 代理：HTTP 200/非 200/Basic 头/保留多余字节；SOCKS5 无认证、用户名密码、失败回复、域名与 IP 地址。
- Core 建链：keepalive 配置；多跳直接 TCP（可用本地测试服务器）；错误包装保留未知主机 details；精确指纹信任只学习匹配项。
- 转发：本地监听 → duplex 测试隧道 → 回显；SOCKS5 握手解析与拒绝；远程分发按端口路由；停止关闭监听与活动连接；端口冲突状态。
- 前端：表单代理/跳板链/警告/密码省略；网络状态模型、徽标、活动会话排序、启停调用；多跳未知主机累积确认。
- 既有前端与 Rust 测试全部保持通过。

### 12.2 Live 验收（WSL Ubuntu sshd）

- 启动 `tools/test-ssh/README.md` 的 sshd（默认 127.0.0.1:2222）。
- 经本地 HTTP CONNECT 代理（含 Basic 认证）连接目标并执行命令。
- 经本地 SOCKS5 代理（含用户名密码）连接目标并执行命令。
- 通过一跳/两跳已保存会话连接目标；验证跳板凭据各自生效。
- 本地转发到 sshd，读取 `SSH-2.0-` banner。
- SOCKS5 转发到 sshd，握手后读取 banner。
- 远程转发：远端监听 → 本地 echo 服务，经 SSH 会话从远端发起连接验证数据往返。
- 断开/重连后 `enabled` 规则恢复；手动停止的规则在重连后按 `enabled` 恢复。
- 非回环绑定显示警告且实际可绑定。

## 13. 交付顺序

1. schema 4 与模型/store。
2. 凭据与 DTO/表单字段。
3. core 代理握手与连接链/keepalive/精确信任。
4. 连接计划、测试连接、终端接入。
5. core 转发通道与 SOCKS5 服务端。
6. 转发管理器、命令、终端生命周期。
7. 前端网络弹层与状态轮询。
8. 编辑器代理认证、跳板链与警告。
9. live 验收、全量门禁、独立审查、推送。
