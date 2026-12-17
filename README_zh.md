[English](./README.md) | 简体中文

# codex-goal

在 Codex CLI 中输入 `goal 任务`，让 Codex 在同一轮内持续执行，无需原生 `/goal`。

```text
goal 修复订单导出忽略筛选条件的问题，补充回归测试，核对导出行数与列表总数。
```

## 安装

需要 Node.js ≥ 24.14 和支持 Hooks 的 Codex CLI。

在安装包所在目录打开终端。从源码安装时，先在仓库根目录运行 `npm ci` 和 `npm pack`。

```sh
npm install -g ./jadchene-codex-goal-0.1.0.tgz
codex-goal hooks create
```

重启 Codex，在 `/hooks` 中核对并信任新增的 8 项钩子。新会话中输入 `goal`，看到线程 ID 和 `No goal.` 即可开始使用。

## 使用

每个会话独立保存一个目标。执行期间可直接追问或补充要求，按 **Esc** 立即暂停。

| 在 Codex 中输入 | 作用 |
| --- | --- |
| `goal` | 查看目标、状态和用量 |
| `goal pause` / `goal resume` | 暂停或恢复 |
| `goal edit` | 查看原文。在同一条消息中换行填写新正文即可修改，保留用量 |
| `goal 新任务` | 创建目标。若已有未完成目标，下一条发送 `goal replace` 确认替换并重新计量 |
| `goal clear` | 清除目标，保留工作区改动 |

默认不限 Token、续跑次数和时长，可分别设置上限。

```text
goal --tokens 20000 --max-continues 6 --max-minutes 30 修复订单导出并验证行数
```

达到次数或时长上限后，用 `goal resume` 继续。Token 预算耗尽后，用 `goal resume --add-tokens 10000` 追加额度。用量在请求结束后统计，可能超出预算。

## 卸载

```sh
codex-goal hooks delete
npm uninstall -g @jadchene/codex-goal
```

卸载保留目标数据库 `$CODEX_HOME/codex-goal/goals.db`。`CODEX_HOME` 默认为 `~/.codex`。

[MIT](./LICENSE) · [第三方声明](./THIRD_PARTY_NOTICES.md)
