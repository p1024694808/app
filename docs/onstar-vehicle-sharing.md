# 安吉星车辆共享对接与加密说明

本文描述当前项目已实现的安吉星车辆共享流程。爱别克 iKey 的开通和近车蓝牙操作目前仍缺少可验证的协议证据。

## 调用链

车辆共享页面调用 `www/onstarChinaNative.js` 的原生安吉星客户端。网页层经过 `www/license.js` 的授权校验，再由 CapacitorHttp 走 HTTPS。请求使用当前安吉星登录会话的 Bearer access token 和客户端已有的 Cookie、请求头。本文所列共享方法没有额外的逐请求签名步骤。

列表首次读取时，客户端调用现有车辆档案逻辑取得 `subscriberId` 和 `accountId`。发起邀请依次校验成员手机号、验证车主的服务 PIN、提交邀请。业务错误优先查看 `bizCode` 或 `code` 与相应消息。HTTP 200 只说明收到 HTTP 响应。

## 接口对应表

| 用途 | 方法与路径 | 请求 |
| --- | --- | --- |
| 我共享的车辆 | POST /sos/mobileBizAggr/v1/shared/driver/list | 普通 JSON，包含 subscriberId、accountId |
| 共享给我的车辆 | POST /sos/mobileBizAggr/v1/addDriver/getShareList | 同上 |
| 校验成员手机号 | POST /sos/mobileBizAggr/v1/check/driver/phone | encrypt 包装 VIN、手机号、当前用户 ID |
| 验证服务 PIN | PUT /sos/mobileuser/v2/user/register/validation/pin | encrypt 包装用户 ID、账户 ID 及已单独加密的 PIN |
| 提交成员邀请 | POST /sos/mobileBizAggr/v1/add/driver/application | encrypt 包装成员资料、车主订阅 ID、角色、权限、时限和已验证的 PIN |
| 刷新邀请 | POST /sos/mobileBizAggr/v1/add/driver/updateActiveTime | 普通 JSON，包含 applyId |
| 启用或更新成员授权 | POST /sos/mobileBizAggr/v1/add/driver/authorizationDate | 普通 JSON，包含车主和成员标识、权限及有效期 |
| 关闭成员授权 | POST /sos/mobileBizAggr/v1/add/driver/authorization | 普通 JSON，授权状态置为关闭 |

上表为现有实现映射。邀请和授权修改都应保留车主确认，并以服务端返回为准。收到失败或超时后先重新查询成员状态，再决定是否重试，避免重复邀请。

## 加密封装

当前兼容代码使用 UTF-8 → PKCS#7 填充 → AES-128-CBC → Base64，然后发送 JSON 对象 `{"encrypt":"<Base64 密文>"}`。验证 PIN 时，先加密 PIN 字符串，再对包含该密文的整个 JSON 加密。邀请接口将已验证的 PIN 放入待封装 JSON，由外层加密覆盖。

现有协议使用固定的密钥和 IV 配置。此处不复制密钥、实际 PIN、账号、令牌或车辆标识。AES-CBC 封装本身不提供独立的消息完整性校验，现有登录鉴权和 HTTPS 仍必需。日志只保留接口名、时间、请求关联标识的脱敏值及业务结果。

## 车辆共享与蓝牙钥匙的核对方法

车辆共享接口能证明服务端记录了成员和权限。是否一起获得 iKey，需要在受邀人的官方 App 上独立确认，包括是否出现 iKey、是否要求开通或配对、靠近车辆能否连接与使用，以及撤销共享后 iKey 是否失效。

已抓到爱别克的 `ownerQueryCardAndKey`、`key-fob/manage` 和 `key-fob/manage/status`，但这些记录没有可读的请求体和响应体。接口名和 HTTP 200 无法确认它们是否签发、查询或撤销蓝牙钥匙。HAR 也无法记录手机与车之间的 BLE 交互。

如需继续验证，用本人车辆与已同意的测试账号分阶段观察邀请前、接受后、配对后和撤销后四个状态。每个阶段记录时间、官方页面状态、脱敏业务回执及是否出现独立配对步骤。使用官方提供的开通及撤销流程。

## 代码入口

- `www/app.js` 的车辆共享页面和成员授权操作。
- `www/onstarChinaNative.js` 的 getSharedDrivers、addSharedDriver、reinviteSharedDriver、updateDriverAuthorization。
- `www/license.js` 的 gateNativeRequests。
