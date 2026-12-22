# Task #397 四台 Mac 托管守护与 CLI 热切发布记录（20261219-native-artifact-watcher-397-1）

> 历史设计归档（仅供参考，当前接口与配置请以根目录 `README.md` 与 `ARCHITECTURE.md` 为准）。

- 基线：`release-396`（`d239061680cec5d12ee0645745d7658061e324b6` / Web `20261219-mobile-home-warning-dot-396-1` / Relay `20261219-fix-history-mismatch-392r2-1`）
- 候选：`feat-native-artifact-watcher-397-int`（`10873a7aa3f483691a58f1baa4d37d6e913b2cd6`）
- 范围：仅热切四台 Mac 托管守护（`managed-workbench.mjs`）与 CLI（`workbench-cli.mjs`）；静态网页 119/119 逐字节不变、中心 Relay 零重启、原生 Codex Bridge 零重启、全局老板指示保持 `v4`。
- 独立验收：`review1-gemini.json`（PASS，0 阻断）。
