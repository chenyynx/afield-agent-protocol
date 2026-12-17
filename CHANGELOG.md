# 更新日志

## 未发布

- Claude Code 适配器支持宿主开启模型自动命名（`shouldAutoTitle`）：模型调用内置的 `change_title` 工具（空 / 重复 / 8 秒节流守卫），经官方 `renameSession` 写回 Claude Code 对话标题，工具调用不进时间线、不弹审批。
- Claude Code 历史对话保留真实的轮次起止时间与被中断的终态，工具结果保留结构化补丁与行数统计，并按消息的块下标给出可排序的字段。
- Claude Code 提问会记录所选答案并保留跳过的题目；顶层子代理不再被当作嵌套项，可按槽位或任务单独停止；普通中断不会杀掉后台任务。
- Claude Code 适配器按评审修正：工具结果落到它所属的轮次，未知提问字段被忽略，拒绝的提问保留标记，行数统计不再猜测写入类型或重叠编辑。
- 宿主可以为 Codex 新对话开启首轮自动命名。生成标题会额外调用一次模型，并保留手动指定的名字。首轮极快返回时也能正确处理完成事件。（[046f32f1](https://github.com/chenyynx/afield-agent-protocol/commit/046f32f1d76c2d1347006b808f5e0144252d50e1)）
- Codex 压缩完成后会立即报告完成状态，即使当前任务还在继续。（[3bccf0b7](https://github.com/chenyynx/afield-agent-protocol/commit/3bccf0b7bc854bfc1db3a339ad6c70cff23cf1d2)）
- Codex 支持非阻塞提问，任务完成或重新打开对话后仍可补答。已处理的提问可以通过宿主保存的记录去重。（[476d0b4d](https://github.com/chenyynx/afield-agent-protocol/commit/476d0b4d139999b854d48ff8d0b0e180a731a381)）
- ACP、Antigravity、Claude Code 和 Codex 可以显示表单与外部授权请求，并在授权完成后关闭提示。（[#2](https://github.com/chenyynx/afield-agent-protocol/pull/2)）
- Antigravity 历史对话打开更快，宿主可以为新对话选择 CLI 或桌面端的数据目录。（[#3](https://github.com/chenyynx/afield-agent-protocol/pull/3)、[#4](https://github.com/chenyynx/afield-agent-protocol/pull/4)）
- 客户端可以按需加载命令、单独订阅槽位摘要，并在清单里区分失败和跳过的步骤。（[#5](https://github.com/chenyynx/afield-agent-protocol/pull/5)、[#6](https://github.com/chenyynx/afield-agent-protocol/pull/6)）
- 只读查看 Codex 历史对话时，侧边栏会保留原有的活跃时间排序。（[#7](https://github.com/chenyynx/afield-agent-protocol/pull/7)）
