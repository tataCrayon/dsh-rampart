/**
 * 校验 workflow 里 `run:` 脚本的**结构健全性**（纯函数层，可单测）。
 *
 * ## 为什么需要它
 *
 * `.github/workflows/publish.yml` 的 `run:` 是嵌在 YAML 里的多行字符串。
 * YAML 合法**不代表**里面的 bash 合法 —— 而这类错误只会在真实发布时爆，
 * 代价是一轮 5 分钟的 CI + 一次失败的 tag 发布。
 *
 * 本机没装 bash（连 Git Bash 都没有），`bash -n` 跑不了。所以退一步做结构检查。
 *
 * ## 一条重要的自我约束：宁可不查，也不要误报
 *
 * 第一版还查了 `${...}` 配平，**那是错的** —— 脚本里有 `node -e '...{...}...'`，
 * 里面的 `}` 属于 JS 而不属于 shell，按字符数硬比必然误报；第一版对关键字配对
 * 也犯了同一个错（把 `if (isTag && ...)` 这个 JS 当成 shell 的 `if`）。
 *
 * 一个会误报的检查比没有检查更糟：人会习惯性忽略它，然后真的错误也被忽略。
 * 所以现在先把**引号外的代码**抽出来（`stripQuoted`），所有判断都只在这个
 * 抽出来的文本上做。
 */

/**
 * 从 YAML 文本里抠出所有 `run: |` 块（按缩进切）。
 * @param {string} source workflow 文本。
 * @returns {Array<{startLine: number, body: string[]}>} 块列表。
 */
export function extractRunBlocks(source) {
  const lines = String(source ?? '').split(/\r?\n/)
  const blocks = []
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^(\s*)run:\s*\|-?\s*$/.exec(lines[index])
    if (match === null) continue
    const baseIndent = match[1].length
    const body = []
    let cursor = index + 1
    for (; cursor < lines.length; cursor += 1) {
      const line = lines[cursor]
      if (line.trim() === '') {
        body.push('')
        continue
      }
      const indent = line.length - line.trimStart().length
      if (indent <= baseIndent) break
      body.push(line)
    }
    blocks.push({ startLine: index + 1, body })
    index = cursor - 1
  }
  return blocks
}

/**
 * 把引号里的内容抹掉，只留 shell 会真的解析的部分。
 *
 * bash 的单引号里**不做任何转义**（`'\''` 是靠先闭合再拼接），双引号里 `\` 可转义。
 * 按同样规则走，才能正确跳过 `node -e '...'` 里那些 JS 花括号与 `if`。
 * @param {string[]} body 脚本行。
 * @returns {{code: string[], openQuote: string | null}} 抹掉引号内容后的行，与未闭合的引号类型。
 */
export function stripQuoted(body) {
  const code = []
  let inSingle = false
  let inDouble = false
  for (const rawLine of body) {
    let stripped = ''
    let index = 0
    while (index < rawLine.length) {
      const ch = rawLine[index]
      if (inSingle) {
        if (ch === "'") inSingle = false
        index += 1
        continue
      }
      if (inDouble) {
        if (ch === '\\') {
          index += 2
          continue
        }
        if (ch === '"') inDouble = false
        index += 1
        continue
      }
      if (ch === '\\') {
        // 引号外的反斜杠转义下一个字符：抹成空格，别让它被误当关键字首字符。
        stripped += ' '
        index += 2
        continue
      }
      // 未加引号时 `#` 在词首才是注释（`a#b` 不是）。
      if (ch === '#' && (index === 0 || /\s/.test(rawLine[index - 1]))) break
      if (ch === "'") {
        inSingle = true
        index += 1
        continue
      }
      if (ch === '"') {
        inDouble = true
        index += 1
        continue
      }
      stripped += ch
      index += 1
    }
    code.push(stripped)
  }
  return { code, openQuote: inSingle ? "'" : inDouble ? '"' : null }
}

/**
 * 在「只剩代码」的文本上数块关键字。
 *
 * 只看**行首**，避免把 `echo if` 这类内容算进去。
 * @param {string[]} code 已抹掉引号内容的行。
 * @returns {string[]} 问题列表。
 */
export function checkKeywords(code) {
  const counts = { if: 0, fi: 0, for: 0, while: 0, done: 0, case: 0, esac: 0 }
  for (const line of code) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    const first = /^(if|fi|for|while|done|case|esac)\b/.exec(trimmed)
    if (first !== null) counts[first[1]] += 1
  }
  const problems = []
  const loops = counts.for + counts.while
  if (counts.if !== counts.fi) problems.push(`if ${counts.if} 个 / fi ${counts.fi} 个，不配对`)
  if (loops !== counts.done) problems.push(`for+while ${loops} 个 / done ${counts.done} 个，不配对`)
  if (counts.case !== counts.esac) problems.push(`case ${counts.case} 个 / esac ${counts.esac} 个，不配对`)
  return problems
}

/**
 * 制表符会让 YAML 与 bash 都出问题。
 * @param {string[]} body 脚本行。
 * @returns {string[]} 问题列表。
 */
export function checkTabs(body) {
  return body.flatMap((line, offset) => (line.includes('\t')
    ? [`第 ${offset + 1} 行含 Tab（YAML 与 bash 都不该用）`]
    : []))
}

/**
 * 检查一个 run 块。三条检查都建立在「先抹掉引号内容」之上。
 * @param {string[]} body 脚本行。
 * @returns {string[]} 问题列表（空数组 = 通过）。
 */
export function checkRunBody(body) {
  const { code, openQuote } = stripQuoted(body)
  const quoteName = openQuote === "'" ? '单引号' : openQuote === '"' ? '双引号' : null
  return [
    ...(quoteName === null ? [] : [`${quoteName}到块末尾仍未闭合（后面的内容都被当成字符串了）`]),
    ...checkKeywords(code),
    ...checkTabs(body),
  ]
}

/**
 * 检查整份 workflow 文本。
 * @param {string} source workflow 文本。
 * @returns {{blocks: number, problems: Array<{startLine: number, lines: number, problems: string[]}>}} 结果。
 */
export function checkWorkflowText(source) {
  const blocks = extractRunBlocks(source)
  const problems = blocks
    .map((block) => ({
      startLine: block.startLine,
      lines: block.body.length,
      problems: checkRunBody(block.body),
    }))
    .filter((entry) => entry.problems.length > 0)
  return { blocks: blocks.length, problems }
}
