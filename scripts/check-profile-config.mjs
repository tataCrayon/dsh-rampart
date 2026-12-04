/**
 * 一次性校验：把真实 profile 的 `cordis.patch.yml` 里 rampart 那一块解析出来，
 * 走一遍 `Config` 校验，确认写进配置的每个字段都被接受。
 *
 * 为什么不直接在 DSH 里看：HMR 只在真的重载时才会报配置错误，而「字段名拼错」
 * 在 StandardSchema 里是**静默落到默认值**的 —— 面板看起来正常，实际那几行白写。
 */

import { readFileSync } from 'node:fs'

import { Config } from '../lib/config.js'

const file = process.argv[2]
const text = readFileSync(file, 'utf8')
const lines = text.split(/\r?\n/)
const start = lines.findIndex((line) => /^- id: rampart\s*$/.test(line))
if (start < 0) {
  console.log('FAIL: 找不到 - id: rampart')
  process.exit(1)
}

const block = []
for (let i = start + 1; i < lines.length; i += 1) {
  if (/^- /.test(lines[i])) break
  block.push(lines[i])
}

const raw = {}
let inConfig = false
for (const line of block) {
  if (/^  config:\s*$/.test(line)) {
    inConfig = true
    continue
  }
  if (!inConfig) continue
  const match = /^ {4}([A-Za-z][A-Za-z0-9_]*):\s*(.+?)\s*$/.exec(line)
  if (match) raw[match[1]] = match[2]
}

const coerced = {}
for (const [key, value] of Object.entries(raw)) {
  if (value === 'true') coerced[key] = true
  else if (value === 'false') coerced[key] = false
  else if (/^-?\d+(?:\.\d+)?$/.exec(value)) coerced[key] = Number(value)
  else coerced[key] = value.replace(/^"|"$/g, '')
}

console.log(`解析到 ${Object.keys(coerced).length} 个字段：${Object.keys(coerced).join(', ')}`)

// 未知字段不会报错（StandardSchema 只取它认识的），所以额外对一遍白名单：
// 拼错一个字母在真机上的表现是「配置写着，行为没变」，最难查。
const value = Config['~standard'].validate({}).value
const unknown = Object.keys(coerced).filter((key) => !(key in value))
if (unknown.length > 0) {
  console.log(`FAIL: 这些字段不存在，会被静默忽略：${unknown.join(', ')}`)
  process.exit(1)
}

const result = Config['~standard'].validate(coerced)
if (result.issues !== undefined) {
  console.log(`FAIL: 配置被拒：${JSON.stringify(result.issues)}`)
  process.exit(1)
}
const v = result.value
console.log(`OK: budgetMode=${v.budgetMode} cap=${v.dshMemoryCapMb} dshCpu=${v.dshCpuPercent} max=${v.maxConcurrency} hardCap=${v.hardCapEnabled}`)
