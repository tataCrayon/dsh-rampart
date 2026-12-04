/**
 * profile patch 的小解析器：只认扁平标量，不引 YAML 库。
 *
 * 这个文件是为 `rampartd` 准备的 —— 它是个独立进程，不加载 cordis，也就拿不到
 * 插件校验过的配置对象。但它需要的三个默认值只写在 profile 的 `cordis.patch.yml` 里。
 * 没有这一层时，`hardCapMemoryMb` / `hardCapCpuPercent` / `hardCapRefreshMs`
 * 是「配置写着、行为没变」：用户改了 patch，守夜进程照样按 CLI 或 55% 估。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { parseRampartBlock, readRampartConfig } from '../lib/profile-config.js'

/** 造一个临时 profile 目录，写入给定的 patch 文本。 */
function profileWith(patchText) {
  const dir = mkdtempSync(join(tmpdir(), 'rg-profile-'))
  writeFileSync(join(dir, 'cordis.patch.yml'), patchText, 'utf8')
  return dir
}

test('只抓 rampart 那一块，不吃到别的条目', () => {
  const text = [
    '- id: other-plugin',
    '  config:',
    '    hardCapMemoryMb: 1111',
    '- id: rampart',
    '  name: "dsh-rampart"',
    '  config:',
    '    budgetMode: observe',
    '    hardCapMemoryMb: 8192',
    '    hardCapCpuPercent: 45',
    '- id: remote-web-ui',
    '  config:',
    '    hardCapMemoryMb: 9999',
  ].join('\n')
  const { values } = parseRampartBlock(text)
  assert.equal(values.hardCapMemoryMb, 8192, '必须是 rampart 块里的那个值，不是前后条目的')
  assert.equal(values.hardCapCpuPercent, 45)
  assert.equal(values.budgetMode, 'observe')
})

test('标量类型按 YAML 语义还原：数字 / 布尔 / 引号串 / 裸串', () => {
  const text = [
    '- id: rampart',
    '  config:',
    '    aNumber: 6144',
    '    aBool: true',
    '    aFalse: false',
    "    quoted: 'dsh-rampart'",
    '    doubleQuoted: "abc"',
    '    bare: unchanged',
  ].join('\n')
  const { values } = parseRampartBlock(text)
  assert.equal(values.aNumber, 6144)
  assert.equal(values.aBool, true)
  assert.equal(values.aFalse, false)
  assert.equal(values.quoted, 'dsh-rampart', '引号必须剥掉')
  assert.equal(values.doubleQuoted, 'abc')
  assert.equal(values.bare, 'unchanged')
})

test('嵌套结构与 !!js 表达式一律跳过并记警告（不许猜）', () => {
  const text = [
    '- id: rampart',
    '  config:',
    '    hardCapMemoryMb: 8192',
    '    hardCap:',
    '      memoryMb: 4096',
    '    computed: !!js 1 + 1',
  ].join('\n')
  const { values, warnings } = parseRampartBlock(text)
  assert.equal(values.hardCapMemoryMb, 8192, '同块里的扁平标量照常读')
  assert.equal(values.hardCap, undefined, '嵌套对象不能变成一个猜出来的值')
  assert.equal(values.computed, undefined, '表达式没有求值环境，只能当没读到')
  assert.ok(warnings.some((w) => w.includes('computed')), '跳过的字段要有警告，否则是静默读错')
})

test('没有 rampart 条目 / 没有 config 段时，如实说「没读到」', () => {
  const none = parseRampartBlock('- id: other\n  config:\n    x: 1\n')
  assert.deepEqual(none.values, {})
  assert.ok(none.warnings.some((w) => w.includes('没有 - id: rampart')))

  const noConfig = parseRampartBlock('- id: rampart\n  name: "dsh-rampart"\n')
  assert.deepEqual(noConfig.values, {})
  assert.ok(noConfig.warnings.some((w) => w.includes('没有 config 段')))
})

test('readRampartConfig：没有 profile 目录 / 文件不存在都不抛，只报 found=false', () => {
  const noProfile = readRampartConfig({})
  assert.equal(noProfile.found, false)
  assert.equal(noProfile.path, undefined)

  const emptyDir = mkdtempSync(join(tmpdir(), 'rg-profile-empty-'))
  const missing = readRampartConfig({ DSH_PROFILE_DIR: emptyDir })
  assert.equal(missing.found, false)
  assert.ok(missing.path.endsWith('cordis.patch.yml'), '要报出「本来该读哪个文件」，否则用户查不下去')
})

test('readRampartConfig：能读真实形态的 profile patch', () => {
  const dir = profileWith([
    '# 注释行要被忽略',
    '- id: rampart',
    '  name: "dsh-rampart"',
    '  config:',
    '    # 行内注释也是常态',
    '    hardCapEnabled: true',
    '    hardCapMemoryMb: 12000',
    '    hardCapCpuPercent: 60',
    '    hardCapRefreshMs: 5000',
  ].join('\n'))
  const result = readRampartConfig({ DSH_PROFILE_DIR: dir })
  assert.equal(result.found, true)
  assert.equal(result.values.hardCapEnabled, true)
  assert.equal(result.values.hardCapMemoryMb, 12000)
  assert.equal(result.values.hardCapCpuPercent, 60)
  assert.equal(result.values.hardCapRefreshMs, 5000)
})
