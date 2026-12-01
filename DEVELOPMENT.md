# mind 源码与检查

本仓库维护应用源码及应用私有测试。Chrona 主仓只提供通用 kernel、宿主、CLI、SDK 与合同；不再保存应用源码、应用共享业务包或固定应用副本。应用间组合测试放在拥有者的 `integration/`，使用同级 `chrona-module-*` checkout；通用 kernel/宿主测试依赖使用同级 `Chrona/` checkout。这些路径用于开发组合，不是自动安装或运行应用的入口。

## Mind 提示词调试

`prompts/` 中的指导原则和阶段提示词随 Mind 版本发布。修改后，可用合成场景预览实际构造器的输出，并选用本机 Pi 已配置的模型回放。

```sh
bun run debug-prompt list
bun run debug-prompt module-save-failure
bun run debug-prompt module-save-failure --model provider/model
```

预览打印完整提示词、UTF-8 字节数和工具名称。模型回放会将合成场景发送给选定模型，输出实际工具参数、模型回复和案例判定。回放沿用 Mind 工具的声明参数，工具结果来自本地测试替身，适用于理解、整理、语义准入与成果核验。工作接续提供预览；真实 Author、内核工具和部署流程由各自的集成测试覆盖。加入新案例时，在 `prompts/cases.ts` 写清证据和预期行为。

`migration/storage-20261116/` 保存一次性存储转换源码、fixture 与原测试。历史 checksum 与转换约束原样保留；本轮没有运行转换或读取数据库。

本轮修改了提示词、观测状态判断和语义准入，并运行了定向 Bun 测试、提示词预览和真实模型回放。Mind 定向测试通过 50 个，真实模型使用 `krill-ai-codex/gpt-6.2-sol` 回放 7 个场景，7 个全部通过，覆盖前台已完成、状态未知、单次明确需求、模块持续失败、功能可用但难用、无关准入请求和占位成果。另通过 127 个运行时、准入、核验和来源测试以及 69 个 UI 自动化测试。本地重建 `dist/` 后核对了两个制品的 SHA-256，均与材料记录一致。核心全量测试报告 448 通过、51 失败、1 加载错误。同一环境下，未修改的 Mind `HEAD` 在涉及的三个测试文件中也报告 51 失败、1 加载错误。失败集中在交付测试与 `@chrona/contracts/steward` 解析。未执行真实浏览器验收或部署。
