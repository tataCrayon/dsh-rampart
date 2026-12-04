/**
 * 读 profile 那份 `cordis.patch.yml` 里 `rampart` 那一块的扁平配置。
 *
 * ## 为什么需要这个文件
 *
 * `rampartd` 是个**独立进程**：它不加载 cordis，也拿不到插件校验过的配置对象。
 * 但它需要的三个默认值（`hardCapMemoryMb` / `hardCapCpuPercent` / `hardCapRefreshMs`）
 * 恰恰只写在 profile 的 patch 里。于是这三项长期是「配置写着、行为没变」——
 * 用户改了 patch 里的 `hardCapCpuPercent`，守夜进程照样按 CLI 或 55% 估。
 *
 * 交给 `rampartd` 一个只认扁平标量的小解析器，比让它依赖一个 YAML 库划算得多：
 * 本仓库坚持零运行时依赖（`file://` 直挂也要能跑），而这里要读的东西形状是死的
 * —— 一个 `- id: rampart` 头，加上四空格缩进的 `key: value`。
 *
 * ## 刻意不做的事
 *
 * - **不解析嵌套结构**：`hardCap*` 全是标量。真出现嵌套时这里会当作「没读到」，
 *   由调用方回落到 CLI 值 —— 静默读错一个嵌套对象比读不到危险得多。
 * - **不解析 `!!js` 表达式**：拿不到求值环境。遇到就跳过该行并记一条警告。
 * - **不写文件**：只读。改配置仍然要人手工改 patch（见 README「为什么没有面板滑杆」）。
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** profile 组合层的文件名。 */
export const PROFILE_PATCH_FILE = 'cordis.patch.yml'

/**
 * 找到 profile patch 的路径。
 * @param {NodeJS.ProcessEnv} [env] 进程环境。
 * @returns {string | undefined} 绝对路径，或 undefined 表示没有 profile 目录。
 */
export function resolveProfilePatch(env = process.env) {
  if (!env.DSH_PROFILE_DIR) return undefined
  return join(env.DSH_PROFILE_DIR, PROFILE_PATCH_FILE)
}

/**
 * 把一行 YAML 标量转成 JS 值。
 *
 * 只认五种形态：布尔、数字、单引号串、双引号串、裸串。其余一律当裸串。
 * `!!js` 开头的返回 undefined（视为「读不懂，跳过」）。
 * @param {string} raw 原始值文本。
 * @returns {boolean | number | string | undefined} 解析结果。
 */
function parseScalar(raw) {
  const text = raw.trim()
  if (text === '') return ''
  if (text.startsWith('!!js') || text.startsWith('!js')) return undefined
  if (text === 'true') return true
  if (text === 'false') return false
  if (text === 'null' || text === '~') return null
  const quoted = /^'(.*)'$/.exec(text) ?? /^"(.*)"$/.exec(text)
  if (quoted !== null) return quoted[1]
  if (/^-?\d+(?:\.\d+)?$/.exec(text)) return Number(text)
  return text
}

/**
 * 从 patch 文本里抽出 rampart 那一块的扁平标量。
 *
 * 块的边界：以 `- id: rampart` 开头，到下一行**顶格**的 `- ` 为止。
 * 这样即使 `config` 后面还跟着别的条目（现在就是这样），也不会读串。
 * @param {string} text patch 文件内容。
 * @returns {{values: Record<string, unknown>, warnings: string[]}} 结果。
 */
export function parseRampartBlock(text) {
  const lines = String(text ?? '').split(/\r?\n/)
  const start = lines.findIndex((line) => /^- id:\s*rampart\s*$/.test(line))
  if (start < 0) return { values: {}, warnings: ['patch 里没有 - id: rampart'] }

  const values = {}
  const warnings = []
  let inConfig = false
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i]
    if (/^- /.test(line)) break
    if (/^  config:\s*$/.test(line)) {
      inConfig = true
      continue
    }
    if (!inConfig) continue
    // 只认四空格缩进的标量行；更深缩进 = 嵌套，直接忽略（见文件头说明）。
    const match = /^ {4}([A-Za-z_][A-Za-z0-9_]*):\s*(.+?)\s*$/.exec(line)
    if (match === null) continue
    const value = parseScalar(match[2])
    if (value === undefined) {
      warnings.push(`${match[1]} 用了表达式，跳过`)
      continue
    }
    values[match[1]] = value
  }
  if (!inConfig) warnings.push('rampart 条目下没有 config 段')
  return { values, warnings }
}

/**
 * 读并解析 profile patch 里的 rampart 配置。
 *
 * 任何异常都当成「没有这份配置」—— 调用方据此回落到 CLI 值与推导值。
 * 这不是宽容，是**缺省安全**：读不到时用推导值（总内存 55%）仍然是一道合理的墙，
 * 而抛错会让 `rampartd attach` 整个用不了。
 * @param {NodeJS.ProcessEnv} [env] 进程环境。
 * @returns {{found: boolean, path: string | undefined, values: Record<string, unknown>, warnings: string[]}} 结果。
 */
export function readRampartConfig(env = process.env) {
  const path = resolveProfilePatch(env)
  if (path === undefined) {
    return { found: false, path: undefined, values: {}, warnings: ['没有 DSH_PROFILE_DIR'] }
  }
  if (!existsSync(path)) {
    return { found: false, path, values: {}, warnings: ['patch 文件不存在'] }
  }
  try {
    const parsed = parseRampartBlock(readFileSync(path, 'utf8'))
    return { found: Object.keys(parsed.values).length > 0, path, ...parsed }
  } catch (error) {
    return { found: false, path, values: {}, warnings: [`读取失败：${/** @type {Error} */ (error).message}`] }
  }
}
