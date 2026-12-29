# 验收证据索引（脱敏入库）

> 原始大文件/截图/日志在开发工作区 `.artifacts/`（不入库）；这里保存**可复核的脱敏摘要与快照**。真实标题、签名 URL、token、cookie 不进入仓库。

## R61.10 — WebUI 手机端减负 + 订阅按站点筛选

- 服务端提交：`eeb0fa0`（基于 `880e849`）；QA31 PASS（AC1 10/10、AC2 12/12、AC3 24/24 + 既有 WebUI 24/24）。
- 真实 NAS 只读手机端核对（390×844，headless Chromium）：真实 **937 订阅**；站点选项 3 项；Kemono·Patreon 筛出 **4/937**；topbar static 高 **96px**、`scrollWidth=390=innerWidth`；列表 `clientHeight=338px`、内部 `scrollHeight=79,403px`；订阅列表页 `docHeight=859px`；面板切换正常；JS 异常 0。
- 快照：[docs/evidence/r61.10-real-nas-check.json](evidence/r61.10-real-nas-check.json)；报告摘要：[docs/evidence/R61.10.md](evidence/R61.10.md)。

## R61.9 — Pawchive 大图包流式保存/解压 + Range 续传

- 服务端提交：`880e849`（基于 `60ab684`）；QA30 PASS（AC1 20/20、AC2 30/30、AC3 254/254）。
- G0 只读探针：真实包 Range 总长 **1,594,002,048B**；中央目录 731 条目（730 图片 + 1 目录）；声明解压总量 **1,593,974,897B**；32MiB 吞吐样本约 1.93MiB/s（估算整包约 13.4 分钟）。
- 真实 NAS E2E：post `178800705` done **236s**；archive 730 图/1 包 → 最终 **733 页**（+3 直出）；`archiveIncluded=true`；733 个页面文件；容器 RSS 峰值 **102.40MiB**；临时+输出峰值约 **3.20GB**；无临时残留、日志错误 0。
- 快照：[docs/evidence/r61.9-g0-summary.json](evidence/r61.9-g0-summary.json)、[docs/evidence/r61.9-real-nas-e2e.json](evidence/r61.9-real-nas-e2e.json)；报告摘要：[docs/evidence/R61.9.md](evidence/R61.9.md)。

## 说明

- 新增真实环境/上游验收小任务应把**脱敏结果**（计数/字节/耗时/峰值内存/状态/错误码）写入本目录并在变更/任务记录中链接；截图仅放内部证据，除非已确认无敏感信息。
