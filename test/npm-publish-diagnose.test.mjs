/**
 * npm 发布失败的判读逻辑。
 *
 * 这组用例的价值全在**区分度**上：`npm publish` 对四种不同原因只回一句话，
 * 把「版本已存在」误判成「缺 Bypass 2FA」就够让人白勾一晚上的复选框。
 * 所以每条用例都钉住一个真实出现过的响应原文。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  classifyPublishResponse,
  classifyTokenType,
  explainFirstPublish,
  VERDICTS,
} from '../lib/npm-publish-diagnose.js'

test('classifyPublishResponse：201 / 200 判成发布成功', () => {
  assert.equal(classifyPublishResponse({ status: 201 }).verdict, VERDICTS.PUBLISHED)
  assert.equal(classifyPublishResponse({ status: 200 }).verdict, VERDICTS.PUBLISHED)
})

test('classifyPublishResponse：「版本已存在」必须排在 2FA 之前判 —— 它同样回 403', () => {
  // 这是本次真实踩到的：0.4.0 其实发成功了，registry 的 CDN 有缓存延迟，
  // 重试就变成 403 + 这句话。如果先判 2FA，会让人以为 token 又坏了。
  const result = classifyPublishResponse({
    status: 403,
    error: 'You cannot publish over the previously published versions: 0.4.0.',
  })
  assert.equal(result.verdict, VERDICTS.PERMISSION_OK)
  assert.match(result.detail, /鉴权已经通过/)
  assert.match(result.advice, /npm version/)
})

test('classifyPublishResponse：缺 Bypass 2FA 的原话要判成 need-bypass-2fa', () => {
  const result = classifyPublishResponse({
    status: 403,
    error: 'Two-factor authentication or granular access token with bypass 2fa enabled is required to publish packages.',
  })
  assert.equal(result.verdict, VERDICTS.NEED_BYPASS_2FA)
  assert.match(result.advice, /Bypass two-factor authentication/)
  assert.match(result.advice, /Read and write/)
  assert.match(result.advice, /All packages/)
})

test('classifyPublishResponse：spam detection 要归为包名问题，不是 token 问题', () => {
  const result = classifyPublishResponse({
    status: 403,
    error: 'Package name triggered spam detection; if you believe this is in error, please contact support',
  })
  assert.equal(result.verdict, VERDICTS.NAME_SPAM)
  assert.match(result.detail, /跟 token 无关/)
})

test('classifyPublishResponse：404 判成 token 无效（npm 把 401 遮成 404）', () => {
  const result = classifyPublishResponse({ status: 404, error: 'Not found' })
  assert.equal(result.verdict, VERDICTS.TOKEN_INVALID)
  assert.match(result.detail, /401/)
})

test('classifyPublishResponse：单纯 403 才判成权限不足', () => {
  const result = classifyPublishResponse({ status: 403, error: 'Forbidden' })
  assert.equal(result.verdict, VERDICTS.NO_PERMISSION)
  assert.match(result.advice, /Packages and scopes/)
})

test('classifyPublishResponse：401 判成 token 无效', () => {
  assert.equal(classifyPublishResponse({ status: 401 }).verdict, VERDICTS.TOKEN_INVALID)
})

test('classifyPublishResponse：没见过的响应回 unknown，不瞎猜', () => {
  const result = classifyPublishResponse({ status: 500, error: 'boom' })
  assert.equal(result.verdict, VERDICTS.UNKNOWN)
  assert.match(result.detail, /500/)
})

test('classifyPublishResponse：空输入不抛错', () => {
  assert.equal(classifyPublishResponse(undefined).verdict, VERDICTS.UNKNOWN)
  assert.equal(classifyPublishResponse({}).verdict, VERDICTS.UNKNOWN)
})

test('classifyTokenType：能读 /user 是 classic，403 是 granular', () => {
  assert.equal(classifyTokenType(200).type, 'classic')
  assert.equal(classifyTokenType(403).type, 'granular')
  assert.equal(classifyTokenType(500).type, 'unknown')
})

test('classifyTokenType：granular 的说明要点出 Bypass 2FA 这条，别让人去找 Classic', () => {
  // npm 现在不再提供 Classic token，页面上只有 Granular 表单。
  // 早先文档写「造个 Classic → Automation token」是错的，用户照着找不到。
  const result = classifyTokenType(403)
  assert.match(result.detail, /Bypass 2FA/)
  assert.match(result.detail, /不能靠临时输 OTP/)
})

test('explainFirstPublish：要说清首发为什么用不了那条零副作用判据', () => {
  const text = explainFirstPublish()
  assert.match(text, /还没有任何已发布版本/)
  assert.match(text, /鉴权层/)
})

test('VERDICTS 全部互不相同（防止复制粘贴时撞值）', () => {
  const values = Object.values(VERDICTS)
  assert.equal(new Set(values).size, values.length)
})
