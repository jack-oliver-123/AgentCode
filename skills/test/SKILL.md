---
name: test
description: "在用户要求验证代码时选择并运行与最近改动最相关的测试，再归纳失败原因。"
metadata:
  agentcode.execution: isolated
  agentcode.visible-tools: "read_file glob_files search_code run_command"
  agentcode.history: recent
  agentcode.history-turns: "3"
---
# 定向测试

验证请求：$ARGUMENTS

## 工作流

1. 根据请求、最近三个完整对话 turn 和仓库结构确定受影响范围。
2. 阅读项目清单、测试配置和相邻测试，优先使用仓库已有命令。
3. 先运行能最快验证改动的最小测试，再根据结果扩大到相关回归。
4. 对失败区分实现缺陷、测试缺陷、环境问题和已知不稳定性；保留关键错误证据。
5. 汇总实际执行的命令、通过与失败数量、根因判断以及尚未执行的验证。

## 边界

- 不修改产品代码或测试来制造通过结果。
- 不跳过失败、不更新快照、不降低断言，除非用户另行明确授权。
- 命令副作用、路径、超时和权限继续由 AgentCode 的普通执行边界控制。
- 环境缺失时报告阻塞，不把未运行的测试宣称为通过。
