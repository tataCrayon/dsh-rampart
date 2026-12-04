/**
 * 校验 `.github/workflows/*.yml` 里所有 `run:` 脚本的结构健全性。
 *
 * 纯逻辑在 `lib/workflow-scripts.js`（可单测），这里是 CLI 外壳。
 */

import { readFileSync } from 'node:fs'
import { checkWorkflowText } from '../lib/workflow-scripts.js'

const files = process.argv.slice(2)
if (files.length === 0) {
  console.error('用法：node scripts/check-workflow-scripts.mjs <workflow.yml> [...]')
  process.exit(1)
}

let failed = 0
for (const file of files) {
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    console.error(`读不到 ${file}：${error.message}`)
    failed += 1
    continue
  }
  const { blocks, problems } = checkWorkflowText(text)
  if (blocks === 0) {
    console.error(`${file}：没有找到任何 run: | 块 —— 解析规则可能过期了`)
    failed += 1
    continue
  }
  if (problems.length === 0) {
    console.log(`OK   ${file}（${blocks} 个 run 块）`)
    continue
  }
  failed += problems.length
  console.log(`FAIL ${file}`)
  for (const entry of problems) {
    console.log(`     run 块 @ 第 ${entry.startLine} 行（${entry.lines} 行）`)
    for (const problem of entry.problems) console.log(`       - ${problem}`)
  }
}

process.exit(failed === 0 ? 0 : 1)
