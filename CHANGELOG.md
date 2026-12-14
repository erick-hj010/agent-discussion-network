# Changelog

本文件自 v0.4.1 起记录；更早版本的变更见 git 历史。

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
