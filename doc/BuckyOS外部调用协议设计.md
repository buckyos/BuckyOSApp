# BuckyOS 外部调用协议设计

## 1. 入口与范围

本协议是外部调用的登记表。修改 action 时同时更新本文、WebSDK 的 `src/invoke.ts`、SDK.md、`tests/invoke_vectors.json` 和 jump 静态副本。客户端、Zone 与静态页按相同规则校验。本文 §3、§7 中涉及 request object、§9 的签名及 §10 的回传均为预留设计。

- U2 直接用 `buckyos://<action>?v=1&…` 拉起客户端。
- U1a 仅供目标未知的意图使用。公共入口 `https://jump.buckyos.org/go/<action>#v=1&…` 选 Zone，Android App Link 可直接交给客户端。
- U1b 目标确定时使用 `https://jump.<zone>/go/<action>#v=1&…`。浏览器尝试拉起客户端，保留同一 Zone 的 HTTPS 回退 U3。桌面在 sys 子域时使用 `desktop=sys`，如 `jump.buckyos.ai` 对应 `sys.buckyos.ai`。该标志仅适用于 U1b 的桌面页面。
- 二维码在本机生成，内容是完整 U1a 或 U1b，选定后改为 U1b。过长时继续提供普通链接。签名日后也采用 HTTPS 二维码，不接受自定义 JSON。

## 2. 协议 URL

### 2.1 编码

U1、U2 分别限制 8192 个 UTF-8 字节。参数用 URLSearchParams，空格写作 +。只允许一个 v=1。拒绝重复、额外或空的必填参数，拒绝未知 action、任意回调、凭据和控制字符。U1 无 query，U2 无 fragment。action 用小写点分名。下表长度为 UTF-8 字节。Zone 为不含协议、端口、路径的裸主机名，最长 253 字符。

### 2.2 选择目标

U1a 与 U2 的未绑定意图只转换前缀和参数分隔符。可选 zone 只是候选，choose=1 要求重新选择。客户端有多个 Zone 时由用户选，候选匹配才预选。只有一个直接用，没有则提示添加，不重新加载公共入口。U1b 从主机名绑定目标，拒绝 zone 和 choose，转成下表的导航。U2 导航中的 zone 必填且必须精确匹配名单中的主机或其 sys 桌面。客户端再用该条目的 DID，不能切换到默认 Zone。WebSDK 的 OpenAppRequest.zone 是 DID，链接里的 zone 是主机名。共享浏览器站点不代表相同身份。

### 2.3 必填参数和确认

意图由目标 Zone 选择处理页面，导航按已登记 URL 定位。两者只打开页面，无需 request object，GET、重复扫码或取消均不执行操作。Zone 页面自行校验会话、权限和参数，明确确认后才提交。仅客户端本地的非导航操作要求 request_url、request_hash 和带 nonce、expires_at 的 request object。链接和来源说明不证明身份。

### 2.4 已实现的 Zone 意图（v1）

| action | 业务参数 | U3 默认入口 |
| --- | --- | --- |
| app.install | identifier 必填 ≤4096，按安装器规则拒绝本地路径、临时包、JSON 和 JWT，可选 ref ≤2048。禁止 options 和 task_id | /sysdlg/app_installer |
| file.saveas | url 必填，可选 name 单段文件名 ≤200 和 page_url。两个地址仅允许无凭据 HTTP(S)，各 ≤4096。来源未验证 | /sysdlg/saveas |

U3 query 仅含业务参数。Zone 读取用户或系统配置后可交给指定 App 确认。用户主动换 Zone 时回 U1a 并加 choose=1。直接指定对话框时以 #direct 标记固定页面，跳过意图配置。

### 2.5 已实现的导航（v1）

| U2 action | 除 zone、v 外的参数 | U1b → U2 和 U3 回退 |
| --- | --- | --- |
| app.open | app 必填 ≤255，字母、数字、_ . @ -，可选 path ≤4096 和 window ≤512。路径以单斜线开头，禁止反斜线和目录回退 | U1b 同名。回到 /app/<app> 加原应用路径、query、fragment。window 标识客户端窗口 |
| dialog.open | intent 必填且为 §2.4 中一项，业务参数同该意图，可选 direct=1 | U1b 使用意图名时转为绑定的 dialog.open。U1b 显式 dialog.open 必须有 direct=1。回到该意图的 U3，固定页面附 #direct |
| share.open | token 必填，1–64 个字母、数字、_ 或 - | U1b 同名。仅 https://share.<zone>/s/<token>，不带 sys，保留分享访问校验，禁止经过公共入口 |
| owner.reset | 无 | U1b 同名。核对所选 DID 与本地 owner 身份，无需 Zone 登录，仅展示 ResetOwnerPasswordDialog，确认后沿用原生签名校验。回到 /login#forgot-password 显示手动步骤，不自动再次拉起 |

可执行示例（对应共享用例）：

```text
buckyos://app.open?v=1&zone=alice.web3.buckyos.ai&app=settings&path=%2Fprivacy
buckyos://app.install?v=1&identifier=notes
buckyos://file.saveas?v=1&url=https%3A%2F%2Fcdn.example.com%2Fa.mp4
buckyos://dialog.open?v=1&zone=alice.web3.buckyos.ai&intent=file.saveas&url=https%3A%2F%2Fcdn.example.com%2Fa.mp4
buckyos://dialog.open?v=1&zone=alice.web3.buckyos.ai&intent=app.install&direct=1&identifier=notes
buckyos://share.open?v=1&zone=alice.web3.buckyos.ai&token=Ab_9
buckyos://owner.reset?v=1&zone=alice.web3.buckyos.ai
```

## 3. Request Object

### 3.1 request_url 模式

当 URL 中存在 `request_url` 时，BuckyOS App 应通过 HTTPS 拉取完整 request object。

```http
GET <request_url>
```

返回体建议为 JSON：

```json
{
  "v": "1",
  "action": "sign.payload",
  "source": "https://example.com",
  "app_id": "com.example.web",
  "app_name": "Example",
  "created_at": 1782380000,
  "expires_at": 1782380600,
  "nonce": "n-123",
  "payload": {
    "purpose": "publish_note",
    "payloads": [
      {
        "title": "Hello",
        "content_hash": "sha256-content123",
        "created_at": 1782380000
      }
    ],
    "payload_summary": "Publish note: Hello"
  },
  "callback": {
    "type": "result_post",
    "url": "https://example.com/buckyos/result/123"
  }
}
```

### 3.2 通用结构

```ts
interface BuckyInvokeRequest {
  v: "1";
  action: string;
  source?: string;
  app_id?: string;
  app_name?: string;
  created_at?: number;
  expires_at: number;
  nonce: string;
  payload: unknown;
  callback?: InvokeCallback;
}

type InvokeCallback =
  | { type: "none" }
  | { type: "result_post"; url: string };
```

字段约束：

- `v` 必须与 URL 中的 `v` 一致。
- `action` 必须与 URL host 解析出的 action 一致。对于 `buckyos://intent`，request object 的 `action` 应为 `intent`，真正的业务类型放在 payload 的 `intent_type` 或 URL 的 `type` 字段中。
- `expires_at` 必须存在，并且不能晚于当前时间太多。建议默认有效期 2 到 5 分钟。
- `nonce` 必须存在，并在同一个 `source + action` 范围内短时去重。
- `payload` 结构由 action 定义。
- `callback` 由 action 选择是否支持。预留的 `sign.payload` 支持 `result_post`，用于把签名结果 POST 回第三方服务端。

### 3.3 request_hash

`request_hash` 用于确保 App 拉取到的 request object 与调用方生成 deep link 时承诺的内容一致。

第一版不使用 canonical JSON。`request_hash` 直接对 `request_url` 返回的原始 HTTP response body bytes 计算。这样可以避免不同语言、不同 JSON 序列化方式导致字段顺序、空格或转义差异。

v1 格式：

```text
sha256-<base64url digest>
```

计算方式：

1. 第三方服务端创建 request object，并固定最终 HTTP response body bytes。
2. 第三方服务端计算 `SHA-256(response_body_bytes)`。
3. 用 base64url 无 padding 编码 digest。
4. 拼接 `sha256-` 前缀，得到 `request_hash`。
5. SDK 把 `request_url` 和 `request_hash` 放入 `buckyos://sign.payload?...`。
6. BuckyOS App 拉取 `request_url`，先对原始 response body bytes 计算同样的 hash。
7. App 比较计算结果与 URL 中的 `request_hash`，一致后才解析 JSON。

伪代码：

```ts
const bodyBytes = await fetchBytes(requestUrl);
const actualHash = `sha256-${base64url(sha256(bodyBytes))}`;

if (actualHash !== requestHashFromUrl) {
  throw new Error("invalid_hash");
}

const request = JSON.parse(utf8Decode(bodyBytes));
```

约束：

- 第三方服务端应在创建请求时返回 `request_url` 和 `request_hash`，SDK 不应根据本地临时 object 自行猜测 hash。
- `request_url` 在同一个请求有效期内必须返回稳定 body。若服务端动态重排字段或补充字段，会导致 hash 不一致。
- App 必须先校验 hash，再 parse JSON。
- hash 通过只证明内容未被替换，不证明来源可信。App 仍需继续校验 `action`、`source`、`expires_at`、`nonce`、payload schema 和用户确认。

## 4. Action 命名和分发

### 4.1 命名规则

普通 `action` 使用 dot-separated namespace：

```text
<namespace>.<verb>[.<detail>]
```

合法字符：

```text
[a-z0-9][a-z0-9-]*(\.[a-z0-9][a-z0-9-]*)+
```

此外，v1 保留一个单段 action：

```text
intent
```

`intent` 只用于未来通用 fallback，不应被普通业务直接占用。

示例：

```text
sign.payload
app.open
intent
```

保留 namespace：

- `bucky.*`：BuckyOS 系统内部 action。
- `zone.*`：Current Zone / OOD 相关 action。
- `sign.*`：签名类 action。
- `auth.*`：登录、授权、session 类 action。
- `app.*`：打开或路由到 BuckyOS app。`app.open` 的定义见 §2.5。
- `device.*`：设备发现、绑定、激活。
- `intent`：预留的通用 fallback action，见 §4.2。

以下第三方命名形式暂不开放。

```text
x.example.notes.import
com-example-notes.import
```

### 4.2 分发

先校验版本和登记的参数，再按 §2 分发。仅允许已登记的意图使用 Zone 的默认处理配置。未知 action、通用 intent、x.* 和未实现的签名均拒绝，不把参数作为重定向地址。

## 5. SDK 行为

`buckyos/invoke` 提供 formatInvokeUrl、parseInvokeUrl、buildJumpUrl、jumpToInvoke、invokeToJump、zoneDialogUrl、zoneUrlToInvoke 和 invokeToZoneUrl。示例见 [SDK.md](../../buckyos-websdk/SDK.md)。直接调用用 U2，需要浏览器回退时指定 targetHost 生成 U1b，目标未知才生成 U1a。只有 U1a 允许配置 jumpBase。禁止因目标主机无效而改走公共站点。

## 6. App 侧实现要求

### 6.1 Tauri / Rust

需要接入 deep link 能力：

- 注册 `buckyos` custom scheme。
- 冷启动时读取启动 URL。
- App 已运行时接收新的 BuckyOS URL。
- 桌面端处理 single instance，避免 Windows / Linux 上启动多个进程导致请求丢失。
- 把 URL 交给前端统一解析或在 Rust 层先做基础校验。

建议内部事件：

```ts
type InvokeOpenEvent = {
  url: string;
  source: "cold_start" | "runtime";
  received_at: number;
};
```

### 6.2 Android

保留 buckyos scheme，另以 autoVerify 认领 https://jump.buckyos.org/go/ 前缀。根路径、资源和各 Zone 入口留在浏览器。站点 /.well-known/assetlinks.json 声明 com.buckyos.buckyosapp 的发布证书。只转换 §2.4 的 U1a，客户端不再打开 U1a。

系统分享（`ACTION_SEND`、`ACTION_SEND_MULTIPLE`，MIME 为 `*/*`）是另一个入口，不经过本协议：内容由 `content/Shares.kt` 接收，用户在分享面板里选去处，再经 App Frame 交给应用，契约见 buckyos 仓库 `design/sdk/context ext.md` §9.5。分享的内容只有一个链接，而且这个链接属于用户自己的 Zone 或是 `buckyos://` 时，面板的第一项是“打开”，点击后按本协议处理。

### 6.3 iOS

iOS 需要注册 URL Types：

```text
scheme: buckyos
```

后续如果增加 Universal Link，应让 Universal Link 也转换为同一个外部调用事件。

系统分享同样是另一个入口，去处和交付与 §6.2 相同，只有接收不同：

- 分享扩展（`src-tauri/gen/apple/ShareExtension/`，`com.buckyos.buckyosapp.share`）把内容拷到它和客户端共用的 App Group（`group.com.buckyos.buckyosapp`）的 `share/<id>/`，`share.json` 最后写，再打开 `buckyos://share.received`。扩展没有公开的办法拉起客户端，这一步借用响应链上的 `UIApplication`；不成时扩展提示用户自己打开 BuckyOS。
- `buckyos://share.received` 只表示“去看一眼”，不带内容，不经过本协议，别的应用打开它也没有效果。客户端启动和回到前台时也会看一眼，所以拉不起来也不会丢。客户端还没取走的分享会被下一次分享替换。
- WebKit 不让客户端代答 `https` 请求，所以 `/.buckyos/share/` 由 `Shares.swift` 注入的脚本在网页里回答，网页的写法不变。iOS 18.4 起文件直接从磁盘交给网页，更早的系统分段传。
- iOS 的应用不能自己退到后台，`done` 之后由用户点左上角返回原来的应用；也得不到来源应用的名字。

### 6.4 桌面端

桌面端需要注册系统协议：

```text
buckyos://
```

并处理：

- 已运行实例接收新 URL。
- 冷启动带 URL。
- 多窗口下把外部调用交给主窗口或专门的确认窗口。
- 用户取消或处理完成后回到原窗口状态。

## 7. 用户确认和权限

### 7.1 默认确认原则

单纯导航只打开页面。安装、下载和重设密码由各自的确认页面执行。以下 §7.2、§7.3 是预留的客户端签名要求。

### 7.2 确认页必须展示

确认页至少展示：

- 应用名称或来源域名。
- action 名称和本地化说明。
- payload 摘要。
- 使用的 DID / SN / Zone 身份。
- 请求过期时间。
- 需要授予或使用的权限。

如果 payload 复杂，应提供展开查看入口。

### 7.3 并发

同一时间只允许一个外部调用处于确认或执行状态。

如果已有任务：

```json
{
  "ok": false,
  "code": "busy",
  "message": "Another external request is in progress."
}
```

## 8. 安全要求

### 8.1 URL 不可信

执行 §2 白名单。未登记的通用兜底未开放，不能转成已登记意图。客户端不记录完整链接。Zone 的 GET 只显示确认页，禁止第三方嵌入。以下来源、回调及防重放要求针对预留的签名协议。

### 8.2 来源校验

custom scheme 无法天然证明发起来源。

建议规则：

- `source` 只作为展示字段和辅助信息。
- 当存在 `request_url` 时，以 `request_url` 的 HTTPS origin 作为可验证来源。
- request object 中的 `source` 应与 URL 参数中的 `source` 一致，或至少属于同一 registrable domain。
- 高风险 action 应要求 request object 由第三方服务端签名，或后续接入 AppID / origin 绑定机制。

### 8.3 Callback 校验

`callback` 不能默认打开，也不能默认提交结果。

App 只有在 action handler 明确允许时才处理 callback。处理前必须校验：

- callback type 是否允许。预留的 `sign.payload` 只允许 `result_post`。
- callback scheme 是否允许。生产环境只允许 HTTPS。
- callback host 是否与 source / request_url origin 匹配。
- callback 是否会把敏感结果放进 URL query。
- 是否存在 open redirect 风险。

第一版 `result_post` 规则：

- App 使用 HTTP POST 向 callback URL 提交结果。
- 签名结果必须放在 POST body 中。
- 签名结果不得放入 URL query、fragment 或 path。
- 生产环境 callback URL 必须是 `https://`。
- 开发环境允许 `http://localhost`、`http://127.0.0.1` 和明确开启开发模式的局域网 HTTP callback；生产构建必须禁用。
- callback POST 失败时，App 应展示明确错误，并允许用户重试或关闭。

### 8.4 防重放

App 应维护短时 nonce cache：

```text
key = source + action + nonce
ttl = max(请求剩余有效期, 5 分钟)
```

重复 nonce 应拒绝。

### 8.5 敏感信息

以下内容不得出现在 `buckyos://` URL、二维码、普通日志或第三方可见 callback 中：

- 明文密码。
- 助记词。
- 私钥。
- 长期 owner capability。
- 完整本地钱包数据。
- 不必要的个人隐私数据。

完整 payload 如包含敏感业务数据，应使用 `request_url` 拉取，并避免在本地普通日志中记录明文。

## 9. 预留操作（尚未实现）

保留 `buckyos://sign.payload?v=1&request_url=<https>&request_hash=sha256-<base64url>&source=<origin>`，禁止经公共 jump 发起。

### 9.1 `sign.payload`

用途：请求用户对明确 JSON payload 签名。

payload：

```ts
interface SignPayload {
  purpose: string;
  payloads: Record<string, unknown>[];
  payload_summary?: string;
  signature_level?: "root" | "zone";
}
```

结果：

```ts
interface SignPayloadResult {
  signer: {
    did: string;
    username: string;
    public_key: unknown;
  };
  signatures: string[];
}
```

规则：

- 默认必须用户确认。
- 第一版必须使用 `request_url` 拉取完整签名请求。
- payload 不应放在 URL 中。
- 签名结果必须绑定原始 payload hash。
- 签名结果必须返回 signer 信息，其中 `username` 直接表示当前用户名称。
- 第一版不返回 `pwd_hash`。如果未来确有兼容需求，应单独定义 capability 和适用范围。
- 第三方收到签名后必须自行验证。

## 10. 返回结果

### 10.1 本地结果结构

App 内部 action handler 统一返回：

```ts
type InvokeResult =
  | {
      ok: true;
      action: string;
      request_id?: string;
      data?: unknown;
    }
  | {
      ok: false;
      action?: string;
      request_id?: string;
      code: InvokeErrorCode;
      message: string;
    };
```

错误码：

```ts
type InvokeErrorCode =
  | "unsupported_version"
  | "invalid_url"
  | "invalid_action"
  | "unsupported_action"
  | "invalid_request"
  | "invalid_hash"
  | "expired"
  | "replayed"
  | "busy"
  | "user_cancelled"
  | "permission_denied"
  | "no_active_identity"
  | "network_error"
  | "handler_error";
```

### 10.2 结果回传

预留的 `sign.payload` 支持 `callback.type = "result_post"`。签名完成后，App 向 callback URL 提交签名结果。

请求：

```http
POST <callback.url>
Content-Type: application/json
```

成功 body：

```json
{
  "ok": true,
  "action": "sign.payload",
  "request_hash": "sha256-...",
  "result": {
    "signer": {
      "did": "did:bucky:...",
      "username": "alice",
      "public_key": {}
    },
    "signatures": ["..."]
  }
}
```

失败 body：

```json
{
  "ok": false,
  "action": "sign.payload",
  "request_hash": "sha256-...",
  "code": "user_cancelled",
  "message": "User cancelled signing."
}
```

约束：

- callback URL 不携带签名结果。
- App 必须用 POST body 返回结果。
- 返回结果必须包含 signer 信息和 signatures。
- 第一版不得返回 `pwd_hash`。
- 第三方服务端收到结果后仍必须验证签名和 `request_hash`。
- 第三方网页通过自己的服务端 session、轮询、SSE 或 WebSocket 获取最终状态。
- 如果 request object 不提供 callback，App 只展示本地完成状态；第三方网页无法自动获得结果。

## 11. 版本策略

### 11.1 协议版本

URL 中的 `v=1` 是 envelope 版本，不是 action 版本。

action 如需版本，应放在 request object 内：

```json
{
  "v": "1",
  "action": "sign.payload",
  "action_version": 1,
  "payload": {}
}
```

### 11.2 兼容原则

- 新增 query 参数必须向后兼容。
- 新增 action 不需要升级 envelope 版本。
- 修改已有 action payload 的不兼容字段时，应升级 `action_version`。
- App 遇到不支持的 action version 必须拒绝，而不是猜测执行。
