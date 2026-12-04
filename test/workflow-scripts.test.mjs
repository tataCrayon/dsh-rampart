/**
 * workflow 里 `run:` 脚本的结构检查。
 *
 * 这组用例的价值全在**负向**那半边：一个「永远 OK」的检查器比没有更糟，
 * 所以每条负向用例都必须让它真的报错。另外还要挡住**误报** —— 脚本里嵌着
 * `node -e 'if (a) { b() }'`，那里的 `if` 与 `{}` 属于 JS，不是 shell 关键字。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  checkKeywords,
  checkRunBody,
  checkWorkflowText,
  extractRunBlocks,
  stripQuoted,
} from '../lib/workflow-scripts.js'

test('extractRunBlocks：按缩进取块，`run: |` 与 `run: |-` 都认', () => {
  const source = [
    'jobs:',
    '  a:',
    '    steps:',
    '      - name: one',
    '        run: |',
    '          echo hello',
    '          echo world',
    '      - name: two',
    '        run: |-',
    '          echo second',
    '      - name: three',
    '        uses: actions/checkout@v4',
  ].join('\n')
  const blocks = extractRunBlocks(source)
  assert.equal(blocks.length, 2)
  assert.deepEqual(blocks[0].body.map((line) => line.trim()), ['echo hello', 'echo world'])
  assert.deepEqual(blocks[1].body.map((line) => line.trim()), ['echo second'])
})

test('stripQuoted：引号里的 shell 关键字必须被抹掉，否则一定误报', () => {
  // 这是第一版的真实 bug：把 node -e 里的 `if` 当成 shell 的 if 来计数，
  // 于是 Preflight 那个块永远报「if 1 个 / fi 0 个」。
  const body = ["node -e 'if (a) { b() }'", 'echo ok']
  const { code, openQuote } = stripQuoted(body)
  assert.equal(openQuote, null)
  assert.ok(!code[0].includes('if'), `引号里的 if 应被抹掉，实际：${code[0]}`)
  assert.ok(!code[0].includes('{'), `引号里的花括号应被抹掉，实际：${code[0]}`)
})

test('stripQuoted：双引号里的 ${} 也抹掉，但不影响引号外的命令替换', () => {
  const body = ['echo "长度 ${#X}"', 'y=$(printf "%s" "$X")']
  const { code } = stripQuoted(body)
  assert.ok(!code[0].includes('${'), '双引号内的变量不应留在「代码」里')
  assert.ok(code[1].includes('$('), '引号外的命令替换必须保留')
})

test('stripQuoted：注释里的引号不该开启引号状态', () => {
  const body = ["echo ok  # 这里有个 ' 单引号在注释里", 'echo done']
  const { openQuote } = stripQuoted(body)
  assert.equal(openQuote, null, '注释里的引号不能把整块判成未闭合')
})

test('checkRunBody：干净的块必须通过（否则检查器只会被忽略）', () => {
  const body = [
    'set -euo pipefail',
    'if [ -n "$X" ]; then',
    '  echo hi',
    'fi',
    "node -e 'if (a) { b() }'",
    'for f in a b; do',
    '  echo "$f"',
    'done',
  ]
  assert.deepEqual(checkRunBody(body), [])
})

test('checkRunBody：未闭合的引号要报出来', () => {
  assert.match(checkRunBody(["echo 'hello", 'echo done']).join(' '), /单引号/)
  assert.match(checkRunBody(['echo "hello', 'echo done']).join(' '), /双引号/)
})

test('checkRunBody：if 没有 fi 要报出来（这才是它存在的理由）', () => {
  const problems = checkRunBody(['if [ -n "$x" ]; then', '  echo hi'])
  assert.equal(problems.length, 1)
  assert.match(problems[0], /if 1 个 \/ fi 0 个/)
})

test('checkRunBody：for 没有 done 要报出来，case 没有 esac 也要', () => {
  assert.match(checkRunBody(['for f in a; do', '  echo $f']).join(' '), /done/)
  assert.match(checkRunBody(['case "$1" in', '  a) echo a ;;']).join(' '), /esac/)
})

test('checkRunBody：Tab 缩进要报出来', () => {
  assert.match(checkRunBody(['\techo hi']).join(' '), /Tab/)
})

test('checkKeywords：嵌套 if 两开两闭算平衡', () => {
  const code = ['if a; then', 'if b; then', 'echo x', 'fi', 'fi']
  assert.deepEqual(checkKeywords(code), [])
})

test('checkWorkflowText：整份文本里只要有一块坏就返回问题', () => {
  const good = ['jobs:', '  a:', '    steps:', '      - name: ok', '        run: |', '          echo ok'].join('\n')
  assert.deepEqual(checkWorkflowText(good).problems, [])

  const bad = ['jobs:', '  a:', '    steps:', '      - name: bad', '        run: |', '          if [ -n "$x" ]; then'].join('\n')
  const result = checkWorkflowText(bad)
  assert.equal(result.blocks, 1)
  assert.equal(result.problems.length, 1)
  assert.match(result.problems[0].problems[0], /if 1 个/)
})

test('仓库里真实的 publish.yml 必须通过', async () => {
  const { readFileSync } = await import('node:fs')
  const url = new URL('../.github/workflows/publish.yml', import.meta.url)
  const { blocks, problems } = checkWorkflowText(readFileSync(url, 'utf8'))
  assert.ok(blocks >= 3, `至少 3 个 run 块，实际 ${blocks}`)
  assert.deepEqual(problems, [], `真实 workflow 不该有问题：${JSON.stringify(problems)}`)
})
