# Forge (Legacy TypeScript / Node.js v0.2.0)

这是 Forge 早期的 TypeScript / Node.js（v0.2.0）原型与历史版本归档。

自 **v0.3.0** 起，Forge 已正式切换为仓库根目录的 **Go + Mirelth-Synth v8.0** 零 CGO 单二进制旗舰架构（支持全屏 TUI、Ed25519 签名 WASM 沙箱、非线性会话树、热驻多语言 LSP 与原生 AG-UI/A2A）。

如仍需在本地运行或验证旧版 TS 代码：

```bash
cd legacy-ts
npm ci
npm run typecheck
npm run build
npm test
node dist/main.js --selftest
```
