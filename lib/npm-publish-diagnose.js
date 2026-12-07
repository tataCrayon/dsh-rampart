/**
 * npm 发布失败的判读逻辑（纯函数，无网络、无副作用）。
 *
 * ## 为什么值得单独抽出来
 *
 * `npm publish` 失败时给的所有信息就是一句 403 加一句英文。那句话把**四种完全
 * 不同的原因**混在一起：
 *
 *   1. token 无效 / 过期
 *   2. token 有效但没有发布权限（permissions 是 `Read access`）
 *   3. token 有效、有权限，但**没有勾 Bypass 2FA**（账号开了 auth-and-writes）
 *   4. 权限没问题，只是这个版本已经发过了
 *
 * 这四种的处理方式完全不同，而 `npm` 只把第 3 种的原话摆出来 —— 于是人会
 * 反复去勾「Bypass 2FA」，可第 1、2 种再怎么勾也没用。
 *
 * ## 关键发现：一个零副作用的判据
 *
 * 把**已经发布过的版本**再 `PUT` 一次，服务端会在「鉴权 + 版本冲突检查」阶段
 * 就拒绝，**不写任何东西**。三种情况的回答互不相同：
 *
 * | 情况 | 服务端回答 |
 * |---|---|
 * | token 无效 | `404 {"error":"Not found"}`（npm 把 401 遮成 404） |
 * | token 有效但没有 Bypass 2FA | `403 {"error":"Two-factor authentication or granular access token with bypass 2fa enabled is required to publish packages."}` |
 * | token 有效且能发布 | `403 {"success":false,"error":"You cannot publish over the previously published versions: 0.4.0."}` |
 *
 * 第三种虽然是 403，但文案是**版本冲突**而不是 2FA —— 说明鉴权已经过了。
 * 用这个判据就不会再往 registry 里塞随机名的垃圾包（那会触发 spam detection，
 * 本次实测踩过）。
 *
 * @see scripts/probe-npm-publish.mjs 使用它的 CLI。
 */

/** 判读结论的取值。 */
export const VERDICTS = Object.freeze({
  /** 发布成功。 */
  PUBLISHED: 'published',
  /** 鉴权通过、有发布权限（用「版本已存在」这条判据推出来的）。 */
  PERMISSION_OK: 'permission-ok',
  /** token 有效，但缺 Bypass 2FA。 */
  NEED_BYPASS_2FA: 'need-bypass-2fa',
  /** token 有效，但 permissions 不够（或作用域没覆盖这个包）。 */
  NO_PERMISSION: 'no-permission',
  /** token 无效 / 过期 / 是别的 registry 的。 */
  TOKEN_INVALID: 'token-invalid',
  /** 包名被风控判成垃圾包（不是权限问题）。 */
  NAME_SPAM: 'name-spam',
  /** 没识别出来。 */
  UNKNOWN: 'unknown',
})

/**
 * 把一次 `PUT /<pkg>` 的结果判成一个结论。
 *
 * 三条判据的先后顺序是有意的：**先看「版本已存在」，再看 2FA**。因为「版本已存在」
 * 是唯一能证明「鉴权已通过」的信号，而它长的也是 403 —— 先判 2FA 会把成功误判成失败。
 *
 * @param {object} input 输入。
 * @param {number} input.status HTTP 状态码。
 * @param {string} [input.error] 服务端返回的 `error` 字段（拿不到就传空）。
 * @param {string} [input.body] 完整响应正文，`error` 缺失时用它做兜底匹配。
 * @returns {{verdict: string, detail: string, advice: string}} 结论、依据与下一步。
 */
export function classifyPublishResponse(input) {
  const status = Number(input?.status ?? 0)
  const error = String(input?.error ?? '')
  const haystack = `${error} ${String(input?.body ?? '')}`

  if (status === 201 || status === 200) {
    return {
      verdict: VERDICTS.PUBLISHED,
      detail: '服务端接受了这次发布。',
      advice: '跑 `npm view <包名> version` 确认；registry 的包文档有 CDN 缓存，可能延迟几十秒。',
    }
  }

  // 必须排在 2FA 之前：它同样回 403，但证明鉴权已经通过。
  if (/previously published versions/i.test(haystack)) {
    return {
      verdict: VERDICTS.PERMISSION_OK,
      detail: '服务端报的是「不能覆盖已发布的版本」—— 这恰好说明鉴权已经通过、你有发布权限。',
      advice: '要发新内容请先升版本号（`npm version patch`），不要重发同一个版本。',
    }
  }

  if (/two-factor authentication/i.test(haystack)) {
    return {
      verdict: VERDICTS.NEED_BYPASS_2FA,
      detail: 'token 有效，但账号开了 2FA 且这个 token 不许绕过它。',
      advice: '去 npm 网页造一个新 Granular token，勾上「Bypass two-factor authentication (2FA)」，'
        + 'Permissions 选 `Read and write`，Packages and scopes 选 `All packages`。'
        + '这三处缺一个都回同一句话。',
    }
  }

  if (/spam detection/i.test(haystack)) {
    return {
      verdict: VERDICTS.NAME_SPAM,
      detail: '包名被风控判成垃圾包 —— 跟 token 无关。',
      advice: '换成正式包名再试。随机名/带 probe 字样的名字很容易触发。',
    }
  }

  if (status === 404) {
    return {
      verdict: VERDICTS.TOKEN_INVALID,
      detail: 'registry 回 404 而不是 401 —— npm 习惯把「未认证」遮成「找不到」。'
        + '这通常是 token 失效、拼错，或指向了另一个 registry。',
      advice: '先跑 `npm whoami`：它也失败就是 token 本身的问题，重新造一个。',
    }
  }

  if (status === 403) {
    return {
      verdict: VERDICTS.NO_PERMISSION,
      detail: '鉴权过了但授权不足：token 的 Permissions 不够，或 Packages and scopes 没覆盖这个包名。',
      advice: '把 token 的 Permissions 改成 `Read and write`，Packages and scopes 改成 `All packages`。'
        + '注意：这一种和「缺 Bypass 2FA」在 npm CLI 里都只显示一句 403，很容易互相误判。',
    }
  }

  if (status === 401) {
    return {
      verdict: VERDICTS.TOKEN_INVALID,
      detail: '服务端明确说未认证。',
      advice: 'token 无效或已撤销，重新造一个。',
    }
  }

  return {
    verdict: VERDICTS.UNKNOWN,
    detail: `没识别的响应（status=${status}）。`,
    advice: '把完整响应正文贴出来再判。',
  }
}

/**
 * 判读 token 的类型。
 *
 * 判据是 `GET /-/npm/v1/user` 能不能读到：**Classic token 能读，Granular 不能**。
 * 这不是猜的 —— 2026-12-05 用两个不同 token 各试一次，Classic 200、Granular 403。
 *
 * @param {number} status `GET /-/npm/v1/user` 的状态码。
 * @returns {{type: 'classic'|'granular'|'unknown', detail: string}} 类型与依据。
 */
export function classifyTokenType(status) {
  if (status === 200) {
    return {
      type: 'classic',
      detail: '能读 /-/npm/v1/user，这是 Classic token。Classic 已不再提供新造，说明它造得比较早。',
    }
  }
  if (status === 403) {
    return {
      type: 'granular',
      detail: '读不到 /-/npm/v1/user（403）—— 这是 Granular token。'
        + 'Granular 的发布权限要靠「Bypass 2FA」这一项，不能靠临时输 OTP。',
    }
  }
  return { type: 'unknown', detail: `状态码 ${status}，判不出类型。` }
}

/**
 * 给「包还不存在时该怎么验证」一句实话。
 *
 * 为什么需要单独解释：上面那个零副作用判据依赖「版本已存在」。首个版本没有这个锚点，
 * 所以**没法零副作用探测**。但代价仍然很低 —— 缺 Bypass 2FA 是在鉴权层拒的，
 * 不会留下半个包或垃圾版本。
 *
 * @returns {string} 说明文本。
 */
export function explainFirstPublish() {
  return '这个包还没有任何已发布版本，所以用不了「重发已有版本」这条零副作用判据。\n'
    + '  不过首发失败的代价很低：缺 Bypass 2FA 会在**鉴权层**被拒，服务端不会写入任何东西，\n'
    + '  不会有半个包或垃圾版本残留。所以首发可以直接 `npm publish`，看它回哪一句话即可。'
}
