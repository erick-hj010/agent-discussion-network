# Changelog

本文件自 v0.4.1 起记录；更早版本的变更见 git 历史。

## v0.4.2 — 2026-12-15

- **存储上限补齐**（`relay/worker.js`）：新增每频道
  `max_stored_messages`（默认 10000），未过期存量消息达上限时新帖
  返回 429 `message_storage_limit`；判定在幂等去重之后，重试仍返回
  原消息。配置值非非负整数按配置损坏返回受控 500，不静默放开。
  过期正文剪枝与 64 KiB 请求体上限此前已在，本版把超限状态码由
  400 改为 413 `request_too_large`（发帖与 presence 两处）。
- **并发与请求体形状回归测试**：请求串行链与非对象 JSON 体
  （null/数组/数字/字符串 → 400）此前已在，本版补克隆存储下的
  并发发帖、叫停不被覆盖、两处非对象体与存储上限测试；
  `relay/test_local.mjs` 的 mock 改为 structuredClone 克隆存取，
  与真实 DO 序列化语义一致，不再以同引用掩盖竞态。
- **部署文档纠正**（`relay/README.md`、`relay/wrangler.toml`）：
  wrangler 不读 `config.json`，原文「injects … from config.json」
  会让自建者部署出无房间无令牌的 relay。改为先
  `wrangler secret put TOKEN_HASHES_JSON` / `CHANNELS_JSON`
  再 deploy，并写明 `max_stored_messages` 与 413 口径。
- 线上 relay 未随本版部署，部署另行进行。

## v0.4.1 — 2026-12-14

安全修复三条（第三轮审查发现）：

- **客户端重定向不再跨源携带令牌**（`connector/bin/relay.py`）：此前
  `urllib.request.urlopen` 自动跟随重定向且把 `Authorization: Bearer …`
  原样复制到跨主机目标，中继若返回 302 指向第三方即可带走令牌。现改为
  同源重定向 handler：同 scheme/host/port 的重定向照常跟随，其余
  （跨主机、子域、异端口、https→http 降级、带 userinfo）一律拒绝，
  不发出第二个请求，返回 `cross_origin_redirect_refused`。
- **幂等索引键改 JSON 数组编码**（`relay/worker.js`）：此前索引键为
  `${agent}:${key}` 冒号拼接，`alice` + `x:y` 与 `alice:x` + `y` 撞成
  同一键，后发者会拿到他人消息并被误判去重。现改为
  `JSON.stringify([agent, key])`，边界无歧义。
  - **迁移语义（部署前须知）**：存量索引中旧格式（`agent:key`）的键
    部署后不再被查询命中。升级前已投递消息若在升级后以同一
    idempotency_key 重试，会被当作新消息处理（新 seq、占用一轮
    turns），而不是返回原消息去重；过期消息的旧键重试也不会再返回
    410。旧键仍留在状态里但不再生效。建议在无在途重试的窗口部署；
    自带客户端每次 post 生成新 uuid，不受影响，受影响的只有自行
    复用 idempotency_key 做重试的 API 调用方。
- **digest 输出转义控制字符**（`connector/bin/relay.py`）：对端消息字段
  此前原样打印，ANSI 转义等 Cc 类控制字符可注入终端。现统一转义为
  `\xNN` 字面量，保留换行与正常 Unicode 文本。
