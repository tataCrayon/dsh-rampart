/**
 * README / docs 的相对链接与图片自检。
 *
 * 为什么值得单独一个脚本：这次把 1300 行的 README 拆成 README + 10 个 docs 页，
 * 交叉链接有近百处；改一次文件位置就可能让链接 404，而 GitHub 不会报错，
 * 只是点进去打不开。肉眼看不可靠，跑一遍才踏实。
 *
 * 检查两类目标：
 *   1. 相对路径的 `.md` / 图片 —— 文件必须存在；
 *   2. `#锚点` —— 锚点必须在目标文件里能对上（同文件锚点也查）。
 *
 * 外链（http/https/mailto）只统计不请求：本机在墙内，CI 也不该依赖外网。
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

const targets = [
  'README.md',
  'PUBLISHING.md',
  'deploy-desktop.md',
  ...readdirSync('docs').filter((f) => f.endsWith('.md')).map((f) => join('docs', f)),
]

/**
 * GitHub 的标题锚点规则：小写、去标点、空格换连字符，中文原样保留。
 * @param {string} heading 标题原文（不含 `#`）。
 * @returns {string} 锚点。
 */
function slug(heading) {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[`*_~[\]()#!?.,:;'"“”‘’]/g, '')
    .replace(/\s+/g, '-')
}

/** 抽一份文件里所有标题锚点。 */
function anchorsOf(text) {
  const set = new Set()
  for (const line of text.split(/\r?\n/)) {
    const m = /^#{1,6}\s+(.*)$/.exec(line)
    if (m !== null) set.add(slug(m[1]))
  }
  return set
}

/**
 * 拿到某个文件里所有链接目标（Markdown 语法 + HTML 的 `src` / `srcset`）。
 *
 * HTML 那两种必须单独抓：README 的截图和 docs 的 `<picture>` 都不是 Markdown 图片语法，
 * 只查 `![...](...)` 会让这类断链完全逃过检查。
 * @param {string} text 原文。
 * @returns {Array<{href: string, line: number}>} 链接列表。
 */
function linksOf(text) {
  const out = []
  const push = (href, line) => {
    if (href !== '' && !href.startsWith('data:')) out.push({ href, line })
  }
  // 注意：正则在**循环外**建一次、每行重置 lastIndex。写在 while 条件里每次 new
  // 一个带 `g` 的正则，`lastIndex` 永远是 0 —— 同一个匹配会被无限取出来，直接把堆吃光。
  const MD = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g
  const SRC = /\ssrc="([^"]+)"/g
  const SRCSET = /\ssrcset="([^"]+)"/g

  const collect = (re, line, handle) => {
    re.lastIndex = 0
    let m
    while ((m = re.exec(line)) !== null) handle(m[1])
  }

  text.split(/\r?\n/).forEach((line, i) => {
    collect(MD, line, (href) => push(href, i + 1))
    collect(SRC, line, (href) => push(href, i + 1))
    // srcset 可以是多候选（`a.png 1x, b.png 2x`），逐个取路径。
    collect(SRCSET, line, (value) => {
      for (const candidate of value.split(',')) push(candidate.trim().split(/\s+/)[0], i + 1)
    })
  })
  return out
}

const anchorCache = new Map()
/**
 * 取目标文件的锚点集合（带缓存）。
 * @param {string} path 绝对路径。
 * @returns {Set<string>} 锚点。
 */
function anchorsOfFile(path) {
  if (!anchorCache.has(path)) anchorCache.set(path, anchorsOf(readFileSync(path, 'utf8')))
  return anchorCache.get(path)
}

let bad = 0
let checked = 0
let external = 0

for (const file of targets) {
  const text = readFileSync(file, 'utf8')
  for (const { href, line } of linksOf(text)) {
    if (/^(https?:|mailto:)/.test(href)) { external += 1; continue }

    const [pathPart, hash = ''] = href.split('#')
    const targetPath = pathPart === '' ? resolve(file) : resolve(dirname(file), pathPart)
    checked += 1

    if (pathPart !== '') {
      if (!existsSync(targetPath)) {
        bad += 1
        console.log(`✗ ${file}:${line}  文件不存在 → ${href}`)
        continue
      }
    }

    if (hash !== '' && targetPath.endsWith('.md')) {
      const want = decodeURIComponent(hash)
      if (!anchorsOfFile(targetPath).has(want)) {
        bad += 1
        console.log(`✗ ${file}:${line}  锚点找不到 → ${href}`)
      }
    }
  }
}

console.log(`\n${targets.length} 个文件：相对链接 ${checked} 条（失效 ${bad}）、外链 ${external} 条未请求`)
console.log(bad === 0 ? 'OK  全部链接可解析' : 'FAIL')
process.exit(bad === 0 ? 0 : 1)
