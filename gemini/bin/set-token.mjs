#!/usr/bin/env node
/**
 * 安全写入/检查/清理 Gemini 独立的 Notion Integration Token。
 *
 * 用法：
 *   node gemini/bin/set-token.mjs          # Windows 下使用掩码输入 + DPAPI 加密 + NTFS ACL 收紧
 *   node gemini/bin/set-token.mjs --stdin  # 从标准输入管道读取并加密保存
 *   node gemini/bin/set-token.mjs --check  # 只读检查凭据来源与状态（绝不打印 token）
 *   node gemini/bin/set-token.mjs --clear  # 删除本地凭据文件（回滚用）
 *
 * 设计原则：
 *   - 绝不接受 --token 命令行参数（防止进入 shell 历史或进程命令行）。
 *   - 绝不在 stdout/stderr、日志、配置或聊天中输出 token 明文。
 *   - 优先使用 Windows DPAPI CurrentUser 加密存储，避免明文落盘。
 */

import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  isWindows,
  promptProtectedTokenWindows,
  writeProtectedToken,
  writeDpapiCiphertext,
  readStoredToken,
  clearStoredTokens,
} from '../lib/dpapi-token.mjs'

const GEMINI_DIR = path.resolve(fileURLToPath(new URL('..', import.meta.url)))

async function readStdin() {
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8')
}

async function main() {
  const args = process.argv.slice(2)
  if (args.some((arg) => arg === '--token' || arg.startsWith('--token='))) {
    process.stderr.write('拒绝通过命令行参数传入 --token（会暴露在历史记录和进程列表）。请直接运行 `node gemini/bin/set-token.mjs` 交互输入，或通过 stdin 管道传入。\n')
    process.exitCode = 1
    return
  }

  const dataDirArg = args.indexOf('--data')
  const dataDir = path.resolve(dataDirArg >= 0 && args[dataDirArg + 1] ? args[dataDirArg + 1] : path.join(GEMINI_DIR, 'data'))

  if (args.includes('--clear')) {
    const removed = await clearStoredTokens(dataDir)
    process.stdout.write(removed.length ? `已清理 Gemini 凭据文件：\n${removed.map((f) => `- ${f}`).join('\n')}\n` : '没有找到本地 Gemini 凭据文件。\n')
    return
  }

  if (args.includes('--check')) {
    const envName = ['AB_GEMINI_NOTION_TOKEN', 'GEMINI_NOTION_TOKEN'].find((name) => process.env[name] && process.env[name].trim())
    if (envName) {
      process.stdout.write(`Gemini Notion Token：已配置（来源：环境变量 ${envName}；内容不显示）\n`)
      return
    }
    const stored = await readStoredToken(dataDir)
    if (stored.token) {
      const modeLabel = stored.source === 'dpapi' ? 'Windows DPAPI 加密文件' : '本地明文文件（建议改用 DPAPI）'
      process.stdout.write(`Gemini Notion Token：已配置（来源：${modeLabel} ${stored.file}；内容不显示）\n`)
      return
    }
    process.stdout.write('Gemini Notion Token：未配置。\n')
    process.exitCode = 1
    return
  }

  const usePipe = args.includes('--stdin') || process.stdin.isTTY !== true

  if (!usePipe && isWindows()) {
    const { prefixCheck, ciphertext } = await promptProtectedTokenWindows()
    if (prefixCheck !== 'valid-prefix') {
      process.stdout.write('提示：该 token 不是常见的 ntn_ / secret_ 前缀，仍已加密写入；如校验失败请核对。\n')
    }
    const saved = await writeDpapiCiphertext(dataDir, ciphertext)
    process.stdout.write(`已加密保存至 ${saved.file}（storage=${saved.storage}）\n`)
    if (saved.acl && saved.acl.detail) {
      process.stdout.write(`访问控制：${saved.acl.ok ? '✅' : '⚠️'} ${saved.acl.detail}\n`)
    }
    process.stdout.write('请勿提交到 git，也不要把 token 贴回聊天或文档。\n')
    return
  }

  const token = (await readStdin()).trim()
  if (!token) {
    process.stderr.write('没有拿到 token。用法：\n  node gemini/bin/set-token.mjs          （推荐：掩码交互输入）\n  node gemini/bin/set-token.mjs --stdin  （管道输入）\n')
    process.exitCode = 1
    return
  }
  if (!/^(ntn_|secret_)[A-Za-z0-9_-]{10,}$/.test(token)) {
    process.stdout.write('提示：该 token 不是常见的 ntn_ / secret_ 前缀，仍已写入；如校验失败请核对。\n')
  }
  const saved = await writeProtectedToken(dataDir, token)
  process.stdout.write(`已保存至 ${saved.file}（storage=${saved.storage}）\n`)
  if (saved.acl && saved.acl.detail) {
    process.stdout.write(`访问控制：${saved.acl.ok ? '✅' : '⚠️'} ${saved.acl.detail}\n`)
  }
  process.stdout.write('请勿提交到 git，也不要把 token 贴回聊天或文档。\n')
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
