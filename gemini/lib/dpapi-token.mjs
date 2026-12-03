/**
 * Gemini Notion 凭据本地加密存储（Windows DPAPI CurrentUser + NTFS ACL）。
 *
 * 安全定位（诚实边界）：
 *   - 在 Windows 上使用 .NET `ProtectedData.Protect(..., DataProtectionScope.CurrentUser)`
 *     将 token 加密落盘为 `gemini-notion-token.dpapi`，并通过 `icacls` 移除继承权限、
 *     仅授权当前 Windows 用户读写。
 *   - 这样可以防止明文落盘导致的意外泄露（误提交 git、全文搜索、备份/云同步、其他本机用户读取）。
 *   - 同一 Windows 用户身份下运行的高权限/同权进程共享 DPAPI CurrentUser 作用域，
 *     因此不能将其等同于硬件安全模块或跨进程强隔离。
 *   - 明文 token 绝不通过命令行参数传递（仅通过 stdin/stdout 内存管道传输）。
 */

import path from 'node:path'
import { promises as fs } from 'node:fs'
import { spawn } from 'node:child_process'

export const DPAPI_FILENAME = 'gemini-notion-token.dpapi'
export const LEGACY_FILENAME = 'gemini-notion-token.txt'
const ENTROPY_LABEL = 'agent-bridge-gemini-notion-v1'

export function isWindows() {
  return process.platform === 'win32'
}

function runProcess(command, args, { stdinText = '', timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    let finished = false
    const timer = setTimeout(() => {
      if (finished) return
      finished = true
      try {
        child.kill('SIGKILL')
      } catch {
        /* ignore */
      }
      reject(new Error(`执行 ${command} 超时（${timeoutMs}ms）`))
    }, timeoutMs)

    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', (error) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      resolve({ code: code ?? 1, stdout, stderr })
    })
    if (stdinText !== undefined && stdinText !== null) {
      child.stdin.write(String(stdinText), 'utf8')
    }
    child.stdin.end()
  })
}

/** Windows DPAPI 加密（明文经 stdin 传入，绝不进入命令行参数）。 */
export async function protectToken(token) {
  const clean = String(token || '').trim()
  if (!clean) throw new Error('token 不能为空')
  if (!isWindows()) throw new Error('DPAPI 仅适用于 Windows')
  const psScript = [
    '$ErrorActionPreference = "Stop"',
    'Add-Type -AssemblyName System.Security',
    '$raw = [Console]::In.ReadToEnd().Trim()',
    'if ([string]::IsNullOrWhiteSpace($raw)) { throw "empty token" }',
    `$ent = [Text.Encoding]::UTF8.GetBytes("${ENTROPY_LABEL}")`,
    '$bytes = [Text.Encoding]::UTF8.GetBytes($raw)',
    '$enc = [Security.Cryptography.ProtectedData]::Protect($bytes, $ent, [Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Console]::Out.Write([Convert]::ToBase64String($enc))',
  ].join('; ')
  const res = await runProcess('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
    stdinText: clean,
  })
  if (res.code !== 0 || !res.stdout.trim()) {
    throw new Error(`DPAPI 加密失败：${res.stderr.trim() || `exit=${res.code}`}`)
  }
  return res.stdout.trim()
}

/** Windows DPAPI 解密（密文经 stdin 传入，明文仅返回内存）。 */
export async function unprotectToken(ciphertextBase64) {
  const clean = String(ciphertextBase64 || '').trim()
  if (!clean) return ''
  if (!isWindows()) throw new Error('DPAPI 仅适用于 Windows')
  const psScript = [
    '$ErrorActionPreference = "Stop"',
    'Add-Type -AssemblyName System.Security',
    '$b64 = [Console]::In.ReadToEnd().Trim()',
    'if ([string]::IsNullOrWhiteSpace($b64)) { exit 0 }',
    `$ent = [Text.Encoding]::UTF8.GetBytes("${ENTROPY_LABEL}")`,
    '$enc = [Convert]::FromBase64String($b64)',
    '$dec = [Security.Cryptography.ProtectedData]::Unprotect($enc, $ent, [Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Console]::Out.Write([Text.Encoding]::UTF8.GetString($dec))',
  ].join('; ')
  const res = await runProcess('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
    stdinText: clean,
  })
  if (res.code !== 0) {
    throw new Error(`DPAPI 解密失败：${res.stderr.trim() || `exit=${res.code}`}`)
  }
  return res.stdout.trim()
}

/** 交互式掩码读取并直接用 DPAPI 加密（仅 Windows TTY；明文不回显也不进入历史）。 */
export async function promptProtectedTokenWindows(promptText = '请粘贴 Gemini 独立 Notion Token（输入已掩码，回车确认）') {
  if (!isWindows()) throw new Error('promptProtectedTokenWindows 仅适用于 Windows')
  const psScript = [
    '$ErrorActionPreference = "Stop"',
    'Add-Type -AssemblyName System.Security',
    `$sec = Read-Host -Prompt "${promptText.replace(/"/g, "'")}" -AsSecureString`,
    '$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)',
    'try {',
    '  $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)',
    '} finally {',
    '  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)',
    '}',
    '$plain = $plain.Trim()',
    'if ([string]::IsNullOrWhiteSpace($plain)) { throw "empty token" }',
    `$ent = [Text.Encoding]::UTF8.GetBytes("${ENTROPY_LABEL}")`,
    '$bytes = [Text.Encoding]::UTF8.GetBytes($plain)',
    '$enc = [Security.Cryptography.ProtectedData]::Protect($bytes, $ent, [Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '$prefix = if ($plain.StartsWith("ntn_") -or $plain.StartsWith("secret_")) { "valid-prefix" } else { "unusual-prefix" }',
    '[Console]::Out.Write("$prefix|" + [Convert]::ToBase64String($enc))',
  ].join('; ')

  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-Command', psScript], {
      stdio: ['inherit', 'pipe', 'inherit'],
    })
    let stdout = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.on('error', reject)
    child.on('close', (code) => {
      const out = stdout.trim()
      if (code !== 0 || !out.includes('|')) {
        reject(new Error('未获取到有效 token（输入为空或已取消）'))
        return
      }
      const sep = out.indexOf('|')
      resolve({
        prefixCheck: out.slice(0, sep),
        ciphertext: out.slice(sep + 1).trim(),
      })
    })
  })
}

/** Windows NTFS ACL 收紧：移除继承权限，仅允许当前用户读写。 */
export async function restrictFileAcl(filePath) {
  if (!isWindows()) return { ok: true, detail: 'non-windows' }
  const user = process.env.USERNAME || ''
  if (!user) return { ok: false, detail: 'USERNAME 环境变量为空' }
  const principal = process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${user}` : user
  try {
    const res = await runProcess('icacls.exe', [filePath, '/inheritance:r', '/grant:r', `${principal}:(R,W)`])
    if (res.code === 0) return { ok: true, detail: `NTFS ACL 已限定仅 ${principal} 读写` }
    return { ok: false, detail: (res.stderr || res.stdout || `exit=${res.code}`).trim() }
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) }
  }
}

/** 写入受保护凭据；Windows 上优先 DPAPI 加密文件并清理遗留明文文件。 */
export async function writeProtectedToken(dataDir, token) {
  const dir = path.resolve(dataDir)
  await fs.mkdir(dir, { recursive: true })
  if (isWindows()) {
    const ciphertext = await protectToken(token)
    return writeDpapiCiphertext(dir, ciphertext)
  }
  const file = path.join(dir, LEGACY_FILENAME)
  await fs.writeFile(file, `${String(token).trim()}\n`, { encoding: 'utf8', mode: 0o600 })
  return { file, storage: 'file-0600', acl: { ok: true, detail: 'posix 0600' } }
}

/** 将已加密的 DPAPI 密文落盘并收紧 ACL，同时清理遗留明文文件。 */
export async function writeDpapiCiphertext(dataDir, ciphertext) {
  const dir = path.resolve(dataDir)
  await fs.mkdir(dir, { recursive: true })
  const file = path.join(dir, DPAPI_FILENAME)
  await fs.writeFile(file, `${String(ciphertext).trim()}\n`, { encoding: 'utf8', mode: 0o600 })
  const acl = await restrictFileAcl(file)
  const legacyFile = path.join(dir, LEGACY_FILENAME)
  await fs.unlink(legacyFile).catch(() => {})
  return { file, storage: 'windows-dpapi', acl }
}

/** 读取已保存的本地凭据：优先 DPAPI，其次显式 tokenFile / 遗留明文文件。 */
export async function readStoredToken(dataDir, { tokenFile = '' } = {}) {
  const dir = path.resolve(dataDir)
  if (isWindows()) {
    const dpapiFile = path.join(dir, DPAPI_FILENAME)
    try {
      const raw = (await fs.readFile(dpapiFile, 'utf8')).trim()
      if (raw) {
        const token = await unprotectToken(raw)
        if (token) return { token, source: 'dpapi', file: dpapiFile }
      }
    } catch (error) {
      if (!error || error.code !== 'ENOENT') throw error
    }
  }
  const fallbackFile = path.resolve(tokenFile && tokenFile.trim() ? tokenFile.trim() : path.join(dir, LEGACY_FILENAME))
  try {
    const raw = await fs.readFile(fallbackFile, 'utf8')
    const token = raw.trim()
    if (token) return { token, source: 'file', file: fallbackFile }
  } catch {
    /* 不存在 */
  }
  return { token: '', source: 'none', file: '' }
}

/** 清理本地所有已存储的 Gemini 凭据文件（回滚用）。 */
export async function clearStoredTokens(dataDir) {
  const dir = path.resolve(dataDir)
  const removed = []
  for (const name of [DPAPI_FILENAME, LEGACY_FILENAME]) {
    const file = path.join(dir, name)
    try {
      await fs.unlink(file)
      removed.push(file)
    } catch {
      /* ignore */
    }
  }
  return removed
}

export default {
  DPAPI_FILENAME,
  LEGACY_FILENAME,
  isWindows,
  protectToken,
  unprotectToken,
  promptProtectedTokenWindows,
  restrictFileAcl,
  writeProtectedToken,
  writeDpapiCiphertext,
  readStoredToken,
  clearStoredTokens,
}
