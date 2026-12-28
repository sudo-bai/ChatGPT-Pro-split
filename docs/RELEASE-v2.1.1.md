## 修复 Pro 100 的订阅识别

- 修复 v2.1.0 只识别 `pro` 导致 Pro 100 无法绑定的问题。按 Magpie 的个人套餐标识识别 Pro 100（`prolite`）、Pro（`pro`）和 Pro 500（`promax`）。
- 账号选择、绑定、恢复和转发使用同一份套餐名单。Business（`self_serve_business_prolite`）、Plus、Free 等其他套餐不参与切分。额度卡无法确认 Pro 时停止转发。
- 面板顶部的「额度切分」开关可暂停新请求和排队请求。已发出的请求继续结算，绑定与用量保留。恢复需要一份新的 Pro 周额度读数，可能要等约 30 秒。
- 开关只影响插件入口。Magpie 原网关和原生 Key 状态保持不变。
