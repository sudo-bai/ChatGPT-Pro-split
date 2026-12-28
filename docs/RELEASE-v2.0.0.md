# v2.0.0

## ChatGPT pro split

- 复用 Magpie 原生 Codex 账号、额度刷新和 Gateway Key。
- 面板直接选择已有的两把普通 Gateway Key，不再要求运行 node cli.mjs init 或 node cli.mjs sync。
- 模型请求保留原生 Gateway Key，Magpie 的轮换、停用、模型限制和用量记录即时生效。
- 插件只保存 A/B 分摊账本和待结算状态。
- 旧版 sk-ws- 账本支持在面板中显式迁移，保留已确认用量。
- 新增面板能力、Key 轮换/停用/权限变更测试和 Magpie v0.1.7876、v0.1.7906 联调。

## 注意

插件入口仍是独立的本机服务。直连 Magpie 原网关的调用不会经过 A/B 分账。插件根据账号级周百分比结算，最后一笔可能因上游取整和延迟越过半额边界。
