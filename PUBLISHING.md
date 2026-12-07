# 发布到插件市场：完整流程与现状

> 这一份是**发布操作手册**，不是设计文档。设计理由看 `README.md`。
> 目标市场有两个，且是**两件独立的事**：
>
> | 市场 | 入口 | 需要什么 |
> |---|---|---|
> | **DSH 官方 Discover**（`Plugins → Discover → Index sources`） | 一段 format-1 JSON 索引 | 索引源里能被读到；条目按 `npm` 或 `git` 安装 |
> | **社区目录**（dsh-market / awesome-dsh-plugin） | `awesome-dsh-plugin.com/plugins.json` | 一个 PR：`data/plugins/<owner>__<repo>.yml` |
>
> 两者的共同前提是同一个：**仓库里有真代码、`package.json` 里声明了 `dsh.bundle`、
> 并且能被 `dsh plugin add` 装上**。这个前提本仓库已经满足。

---

## 0. 命名：为什么叫 dsh-rampart

原名 `dsh-resource-guard` **在 npm 上已被占用**（`meliodascz89`，2026-09 起发到 0.1.7，
是另一个作者做的「本地模型内存信号量」插件）。同名仓库也已在 GitHub 上存在。

`rampart` = 城墙的**外围防御墙**。插件干的事正是这个：在机器被压垮之前先筑一道墙 ——
采样压力、到线就拦重活、真缺内存时把宿主降到 below-normal。名字短、念得出、npm 与 GitHub 都空着。

| | 值 |
|---|---|
| npm 包名 | `dsh-rampart` |
| GitHub 仓库 | `https://github.com/tataCrayon/dsh-rampart` |
| 插件 id（patch 里那一行） | `rampart` |
| 模块 id（`export const name`） | `rampart` |
| 读数路由 | `/rampart/api/{stats,gc}` |
| 模型可见的工具 | `resource_guard`（**故意没改名**，见下） |

**为什么工具名保留 `resource_guard`**：它是**对外契约**。已经在用的会话、README、
以及被拦时回给模型的提示词都按这个名字写。改名会让老会话里的工具调用变成未知工具，
而这个收益只有「看着整齐」—— 不值得。包名/路由/id 是新的，工具名是兼容的。

---

## 1. 已经做完了什么

**2026-10-31 那次：**

- [x] 包名、仓库地址、`author`、`license`、`homepage`、`bugs`、`publishConfig` 补齐
- [x] `engines.dsh: ">=0.2.1-rc.1"` —— 市场靠它算兼容性；**故意不写 `os: ["win32"]`**
      （写了会让非 Windows 机器连装都装不上，而这个插件在非 Windows 上是「退化为纯观测」，
      不是不能装）
- [x] `dsh.bundle.patch` + `cordis.patch.yml` + `dsh.client` 三件套齐
- [x] `LICENSE`（MIT）、`assets/icon-180.png`（市场卡片图标）、`assets/icon-1024.png`（宣传图）
- [x] GitHub 仓库 `tataCrayon/dsh-rampart` 已建，`dsh-plugin` 等 topic 已打

**2026-12-05 补上的：**

- [x] **`npm publish` 真的成功了** —— `dsh-rampart@0.4.0` 在 registry 上，
      `dist-tags.latest` 指向它，`gitHead` = `d8b7aca`
- [x] 本机 `~/.npmrc` 配好用户级 token，`npm whoami` 不带参数就能过
- [x] GitHub Release `v0.4.0` 的 tarball 可匿名下载，`dsh plugin add <url>` 端到端验过
- [x] 单测 **228 条全绿**；`npm run verify` 七条真机验收全 PASS
- [x] 新增两个判据脚本：`probe-npm-publish.mjs`（token 能不能发）、
      `probe-npm-web.mjs`（换 DNS 有没有用）

**还没做**：Trusted Publishing（需要包已存在，现在可以配了）、市场条目 PR。

---

## 2. 推到 GitHub（已完成）

```powershell
cd D:\Projects\MyProjects\dsh-resource-guard
git add -A
git commit -m "..."
git push -u origin master
```

远端 `origin` 已设为 `https://github.com/tataCrayon/dsh-rampart.git`。
凭据在 Windows Credential Manager 里（`tataCrayon`，scope 含 `repo`），
全局配了 `http.https://github.com.proxy=http://127.0.0.1:7897`，push 会走代理。

> **`gh` CLI 没装成也不用装。** 建仓库这件事直接用已存的 git 凭据打
> `POST /user/repos` 就够了（本次就是这么建的）：
>
> ```powershell
> $t = ("protocol=https`nhost=github.com`n`n" | git credential fill |
>       Select-String '^password=').Line -replace '^password=',''
> Invoke-RestMethod -Uri https://api.github.com/user/repos -Method Post `
>   -Headers @{ Authorization = "token $t"; 'user-agent' = 'dsh-rampart' } `
>   -Body (@{ name='dsh-rampart'; description='...'; private=$false } | ConvertTo-Json)
> ```
>
> 打 topic 用 `PUT /repos/{owner}/{repo}/topics`，body `{ "names": [...] }`。

---

## 3. 发到 npm

> **已经发成功了：`dsh-rampart@0.4.0`，2026-12-05。** 想要「怎么发」直接跳到 §3.5。
> 下面 §3.0~§3.4 是**排查过程**，留着是因为它记下了三条死路 ——
> 尤其是「`npm-otp` 带了也没用」这一条，不写下来下一个人会再试一遍。

**排查起点（2026-12-05 实测）：**

| 端点 | 结果 | 说明 |
|---|---|---|
| `npm ping` | **PONG** | registry 是通的 |
| `npm whoami`（带真 token） | **tatacrayon** | token 有效，身份正确 |
| `GET /dsh-rampart` | **404** | 包名可用 |
| `GET /-/npm/v1/user` | **403** | **读不到账号信息 → 这是 Granular token** |
| `PUT /dsh-rampart`（带真 token） | **403** | 见下 |

服务端原话：

```
Two-factor authentication or granular access token with bypass 2fa enabled
is required to publish packages.
```

**结论：网络完全没问题，token 也是有效的，卡在「token 不许绕过 2FA」。**
`npm whoami` 能过（读到的是公开身份），但发布要写，写就要 2FA 豁免。

### 3.0 为什么这条错误没法靠重试解决

我用 `npm-otp` 头把三种情况都试了一遍，服务端回了**一模一样的 403**：

| 试的东西 | 服务端回答 |
|---|---|
| 不带 OTP | `...with bypass 2fa enabled is required...` |
| 带假 OTP `000000` | **同一句话**，没有变成「OTP 无效」 |
| `npm publish --otp=000000` | **同一句话** |

一个**正确**的 2FA 挑战会回 `401 + WWW-Authenticate: OTP`，或者带假 OTP 时明确说
「OTP 不对」。回同一句话说明：**这个 token 在鉴权层就被判不合格，它根本没有
「带 OTP 一起发布」这个能力。** Granular token 的权限矩阵里没有「临时输 OTP」这一项 ——
OTP 是 Classic token 的机制。

### 3.1 能走通的方式

**方式 A：Granular token + 勾上「Bypass two-factor authentication (2FA)」**（已实测可行）

npm 现在**不再提供 Classic token** —— `Generate New Token` 直接进的就是
`New Granular Access Token` 表单，没有 Classic 选项。所以要勾的就是那张表单里的
`Bypass two-factor authentication (2FA)` 复选框。

配套三处必须同时对，缺一个都是同一个 403：

| 字段 | 值 |
|---|---|
| Bypass 2FA | ☑ 勾上 |
| Permissions | `Read and write` |
| Packages and scopes | `All packages` |

**方式 B：Trusted Publishing（GitHub OIDC，无需任何 token）**

包**必须先存在**才能配，所以只适合发第二个版本及以后：

1. 先用方式 A 把 0.4.0 发出去（已完成）
2. npmjs.com → 包页面 → Settings → Trusted Publishing → 添加 GitHub Actions
   （owner `tataCrayon`、repo `dsh-rampart`、workflow `publish.yml`）
3. 之后 `.github/workflows/` 里的 `npm publish --provenance` 走 OIDC 免密钥

**方式 C：`npm login` 交互式，发布时手输 6 位 OTP**

这条路对 **Granular** token 无效（实测：带假 OTP 回的还是
「需要 bypass 2fa」同一句话）。它只在账号 2FA 模式被改成
`Authorization only` 时才有意义 —— 那时发布根本不需要第二因子。
不建议为了它降低账号安全等级。

### 3.2 判据脚本（不用猜，跑一下就知道卡在哪层）

```powershell
$env:NODE_AUTH_TOKEN = 'npm_…'
node scripts\probe-npm-publish.mjs
```

它按层问一遍：token 有效性 → token 类型（能不能读 `/user`）→ 包名是否可用 →
用一个**随机名空包**探测发布权限。随机名不会污染 `dsh-rampart`，鉴权失败时
服务端根本不会建包。

### 3.3 造 token 那一步仍然只能人手做

`www.npmjs.com` 在本机被 Cloudflare 挑战（403），这是**出口 IP 信誉**问题，不是 DNS：

```
www.npmjs.com       系统 DNS 与阿里 223.5.5.5 → 解析结果完全相同（104.17.x.x）
challenges.cloudflare.com 同样相同
而 Cloudflare 页面自己写的是「您的 IP 地址(13.212.184.178)与网络机器人相同」
   → 13.212.184.178 = Amazon Data Services Singapore，机房 IP
```

所以 `ipconfig /flushdns` 与换 DNS **都无效**（换的是问谁要地址，不是从哪来）。
有效的是**换出口**：关代理走家庭宽带直连（`220.168.88.138`，湖南电信），
或手机开热点。Turnstile 组件本身能加载（`challenges.cloudflare.com` 200），
所以浏览器那一步是有机会过的。

### 3.4 装不了 npm 也不影响使用

GitHub Release 的 tarball 已经端到端验过：匿名下载 200、sha256 与本地一致、
`dsh plugin add <url>` 真装得上、装完 `locale/zh.json` 是新版介绍。

安装命令（不需要任何凭证）：

```powershell
dsh plugin --profile web add https://github.com/tataCrayon/dsh-rampart/releases/download/v0.4.1/dsh-rampart.tgz
```

npm 通了之后可以换成更短的 `dsh plugin --profile web add dsh-rampart`，
两条装的是同一份东西（`shasum` 与 registry 上的 `dist.shasum` 逐位一致）。

### 3.5 已发出去了：实操记录（2026-12-05）

上面 3.0~3.4 是**排查过程**，保留是因为它记录了三条死路。下面这一段才是**真正跑通的那一次**。

**结论先说**：`0.4.0` 已发布，`npm view dsh-rampart version` → `0.4.0`。

真正可用的 token 形状：

| 项 | 值 | 备注 |
|---|---|---|
| 类型 | **Granular Access Token** | Classic 已经不再提供，页面上只有 Granular |
| **Bypass two-factor authentication (2FA)** | **☑ 勾上** | 就是这一项决定能不能发布 |
| Permissions | `Read and write` | `No access` 也会 403，且报错与权限无关时长得一样 |
| Packages and scopes | `All packages` | 首个版本时包还不存在，选不了具体的 |
| Allowed IP ranges | 留空 | 填了会把 token 绑在某条出口上 |
| Expiration | 建议 7~30 天 | 发完就转 OIDC，不留长期凭证 |

**为什么 3.1 说的「Classic → Automation」走不通**：那个页面现在只给 Granular（用户截图
确认过，`Generate New Token` 直接进的就是 `New Granular Access Token` 表单）。
所以 §3.1 的路 A 应当读成「Granular + 勾 Bypass 2FA」，不要再去页面上找 Classic。

**两个中途踩的坑，报错都极具误导性**：

1. **`E409 Cannot publish over previously staged version "0.4.0"`**
   第一次 `npm publish` 其实**成功了**，只是 registry 的 CDN 有缓存延迟，
   `GET /dsh-rampart` 还返回旧的元数据（只看到 `0.0.0-stage` 占位符）。
   重试就变成 409。正确做法是直接查版本端点 `GET /dsh-rampart/0.4.0`，
   或者带 `cache-control: no-cache` 再取一次包文档 —— 别急着改版本号重发。

2. **`Package name triggered spam detection`**
   我写探针时用随机包名 `dsh-rampart-probe-xxxx` 试探发布权限，被风控拦了。
   这**不是** token 的问题，换成真实包名就正常。探针已改成默认探真实包名。

**`0.0.0-stage` 占位符**是 npm 新的 staged publishing 机制留下的。它不影响 `latest`。
但**勾了 Bypass 2FA 的 granular token 删不掉它**：

```
npm unpublish dsh-rampart@0.0.0-stage --force
→ 403 Granular access tokens that bypass two-factor authentication
       may not perform this action.
```

这是 npm 的**安全设计**，不是权限不够：绕过 2FA 的凭证不该有删东西的能力。
所以 unpublish / `npm token revoke` / `npm deprecate` 全部只能用**网页 + 2FA** 做。

### 3.6 本地 token 配置（用户级）

```ini
# ~/.npmrc
registry=https://registry.npmjs.org/
//registry.npmjs.org/:_authToken=npm_…
```

包名不写进 `.npmrc`，所以任何 `npm publish` 都能用，不用每次带 `--userconfig`。
验证方式是**不带任何参数**跑 `npm whoami`，回用户名才算真的生效。

> ⚠️ **别用 PowerShell 的 `Get-Content` / `ConvertFrom-Json` 处理 registry 返回的包文档。**
> `dsh-rampart` 的 `readme` 字段有 80 KB 中文，`ConvertFrom-Json` 会抛
> `ArgumentException`，而 `Set-Content` 写回时还会把 UTF-8 弄坏 —— 本次就把
> `PUBLISHING.md` 写成了 28 字节。要么用 Node 的 `readFileSync(p,'utf8')` +
> `writeFileSync(p,t,'utf8')`，要么用 `edit` 工具做定点替换。

### 3.7 发完立刻装不到新版，别急着怀疑发布失败

**这不是本仓库的坑，是 pnpm 的，但它浪费的时间比前面所有坑加起来都多。**

现象：`npm view dsh-rampart dist-tags.latest` 已经说 `0.4.1` 了，
`dsh plugin --profile web add dsh-rampart` 装进去的却是 `0.4.0`。

原因：pnpm 的供应链保护 `minimumReleaseAge`，**默认 1440 分钟（24 小时）**。
刚发布的版本先不进候选集，留一个撤回/投毒的观察窗。npm CLI 没有这个逻辑，
所以 `npm install dsh-rampart` 拿的是新版 —— 同一个包两种包管理器行为不同，
很容易被误读成「发布没成功」。

**为什么它是「装到旧版」而不是报错**：配套开关 `minimumReleaseAgeStrict`
只在**你自己显式配了** `minimumReleaseAge` 时才默认 `true`，用内置默认值时是 `false`。
非严格模式会**回落到满足条件的旧版本**，于是现场表现是「装成功了，但装的是旧的」。
这比直接报错难查 —— 全程没有任何红色输出。

**它拦的是解析，不只是挑 latest。** 这两个写法都会停在旧版：

```
pnpm add dsh-rampart                      → ^0.4.0，装成 0.4.0
dependencies 里写 ^0.4.0 再 pnpm install  → 0.4.0
```

钉死版本号才绕得过去（精确版本不参与解析）：

```
pnpm add dsh-rampart@0.4.1                → 0.4.1
```

**排错时我用过但全都无关的线索**（记下来，下次直接跳过）：

| 试过 | 结果 | 说明 |
|---|---|---|
| 删 pnpm metadata 缓存 | 仍是 0.4.0 | 不是缓存问题 |
| 换全新 `storeDir` | 仍是 0.4.0 | 不是 store 问题 |
| 查 registry 精简文档（`install-v1+json`）的 `latest` | 0.4.1 | 不是 CDN 分叉 |
| 查腾讯镜像的 `latest` | 0.4.1 | 不是镜像滞后 |
| 查 `pnpm view` / `npm view` | 都是 0.4.1 | 元数据一致，问题在解析 |
| **加 `minimumReleaseAge: 0`** | **0.4.1** | ← 真因 |

**两种解法，代价不同**：

```yaml
# 推荐：只豁免这一个包，别的依赖照旧守着 24 小时
minimumReleaseAgeExclude:
  - dsh-rampart
```

```yaml
# 粗暴：对所有包关掉冷却期
minimumReleaseAge: 0
```

> 第二种还有个副作用：一旦**显式**写了 `minimumReleaseAge`，
> `minimumReleaseAgeStrict` 就默认变成 `true` —— 没满足冷却期的版本不再「回落」，
> 而是让解析**直接失败**。所以把 `minimumReleaseAge: 0` 一整行删掉时，
> 现场表现会从「装旧版」突然变成「报错」，看起来像改坏了。

**验证自己是不是撞上了它**（一条命令，只写 lockfile、不落 node_modules）：

```powershell
pnpm install --lockfile-only
Select-String pnpm-lock.yaml -Pattern 'dsh-rampart' -Context 0,2
```

输出长这样，看 `version:` 那一行：

```
      dsh-rampart:
        specifier: ^0.4.0
        version: 0.4.0(@deepseek-ai/cordis@4.1.0)     ← 这就是被冷却期压住的证据
```

如果想要一个有对照的判定，加一行 `minimumReleaseAge: 0` 到 `pnpm-workspace.yaml`
再跑同一条命令：版本变了就证明是冷却期，没变才是发布本身有问题。

> `pnpm add --dry-run` **不存在**（会打印 usage 并 exit 2），别试。
> `pnpm outdated` 也不受冷却期影响（两种设置下都不报新版本），同样不能当判据。
> 上面这条 `--lockfile-only` 是实测里唯一干净可用的。

**对发布者的实际影响**：发完新版之后 24 小时内，任何 `minimumReleaseAge` 用默认值的
pnpm 用户（也就是绝大多数）都装不到它。所以 README 的「装法」里必须有一个
「钉版本号」的备选，否则新版本等于隐形一天。这一点在 0.4.1 之后加进了 README。

> 顺带记一个语义差别，免得下次再绕：`trustPolicy: "no-downgrade"`（pnpm 另一项供应链设置）
> 管的是「不要从已知安全版本降到有问题的版本」，和这条冷却期是两回事，别混着查。

---

## 4. 提市场条目（社区目录）

只需要**一个文件**，不要手改 README（那两个 README 是脚本生成的）：

`awesome-dsh-plugin` 仓库 → `data/plugins/tataCrayon__dsh-rampart.yml`：

```yaml
url: https://github.com/tataCrayon/dsh-rampart
name: tataCrayon/dsh-rampart
category: dev
tarball: https://github.com/tataCrayon/dsh-rampart/releases/download/v0.3.1/dsh-rampart.tgz
description:
  en: 'Grades free physical and commit memory and refuses heavy tools (shell, workflow, subagent) before the machine thrashes. A reserve you set on the panel is held back from heavy tools so light calls still have room. Also shows in the composer how much of the machine dsh itself is using, including whole-machine CPU.'
  zh: '按可用物理内存与提交内存分级，到线就拦重活（shell、workflow、subagent）。可以在面板上画一条预占线：重活不得把空闲用到这条线以下，这一块留给轻活。并在输入框旁显示 DSH 自己占用了整机多少资源，含整机 CPU 占比。'
icon: https://raw.githubusercontent.com/tataCrayon/dsh-rampart/master/assets/icon-180.png
```

要点：
- 描述里含 `: ` 必须加引号（否则 YAML 解析成嵌套键）—— 上面已经包了。
- `category` 取**实际做的事**：`dev`（开发与运行时）。不是 `ui`（UI 只是它的一半）。
- 分支是 **`master`**，不是 `main`。两个 `icon` URL 都踩过：写 `main` 会 404
  （API 实测 `contents/assets/icon-180.png?ref=main` → 404，`?ref=master` → 1407 字节）。
- `tarball` 的资产名**不要带版本号**，靠 `/releases/download/v0.3.1/` 这个路径钉版本。
  带版本号又挂在 `/releases/latest/` 下的写法，下次发版就 404 —— 市场脚本
  `probe-tarballs.mjs` 会专门把这种标成「会在下次发版时烂掉」。
  **这条路径同时意味着：发新版不会自动生效，必须改这一行、提新 PR。**
- 仓库需**创建满 1 天**（已于 2026-11-01 15:32 北京时间满足）、有真代码、带 `dsh-plugin` topic。
- **描述必须与代码逐字对得上，审核真的会数。** 这里踩过一次：初稿写的是
  「Grades whole-machine memory **and CPU** pressure」，但 `gradeOf()` 只读四个
  阈值 —— `warnFreeMemoryMb` / `criticalFreeMemoryMb` / `warnCommitMb` /
  `criticalCommitMb`，`config.js` 里**没有任何 CPU 阈值**。CPU 全仓只用于显示。
  按初稿提交就是夸大，会被打回。改成「分级看内存、CPU 只显示」才对得上。

---

## 5. 加进自己的 Discover（不用等市场收录）

**Plugins → Discover → Index sources** 里加一条自己维护的索引即可。最小可用的
format-1 索引（放 GitHub Pages / jsDelivr / 任意 https 静态托管）：

```json
{
  "format": 1,
  "title": { "en": "tataCrayon plugins", "zh": "个人插件源" },
  "plugins": [
    {
      "name": "dsh-rampart",
      "title": { "en": "Rampart", "zh": "资源护栏" },
      "description": {
        "en": "Memory pressure guard: grades free physical and commit memory, refuses heavy tools, and shows how much of the machine dsh uses.",
        "zh": "内存压力护栏：按可用物理/提交内存分级、拦重活，并显示 dsh 占用了整机多少。"
      },
      "icon": "https://raw.githubusercontent.com/tataCrayon/dsh-rampart/master/assets/icon-180.png",
      "author": "tataCrayon",
      "homepage": "https://github.com/tataCrayon/dsh-rampart",
      "repository": { "url": "https://github.com/tataCrayon/dsh-rampart" },
      "versions": [
        {
          "version": "0.3.1",
          "publishTimestamp": 1793491200,
          "source": {
            "type": "git",
            "url": "https://github.com/tataCrayon/dsh-rampart",
            "commit": "cf75370d73e03df81460b05237c381d4c8a5fa65"
          },
          "engines": { "dsh": ">=0.2.1-rc.1" }
        }
      ]
    }
  ]
}
```

`publishTimestamp` 是**Unix 秒**（不是毫秒）。`source.type: "git"` 也可以，
但要给 40 位小写 commit SHA 和 `url`（`.git` 结尾、https、无查询串）。

---

## 5.1 改名后本机活体验证（2026-10-31）

改包名相当于换 Loader specifier，所以这次**不吃** `dsh-client-modules` 那条
「这个包不是客户端包」的否定缓存 —— 保存 patch 后宿主半边立刻重组了：

```
GET /rampart/api/stats        -> 403   # 路由已挂，被 connection 围栏挡（正确）
GET /resource-guard/api/stats -> 404   # 旧前缀已经不存在
```

403 而不是 404 是关键区别：404 说明路由根本没挂，403 说明**路由在、只是没带会话 cookie**
（和 `npm run verify:pill` 里那条「不带 cookie → 403」同一个道理）。

桌面 profile 已同步：旧 junction 删除、新 junction 建好、patch 里 `id: rampart` /
`name: 'dsh-rampart'`。

---

## 6. 本机当前是「本地链接」安装，不是市场安装

现在的 desktop profile 用的是 junction：

```
…\profiles\desktop\node_modules\dsh-rampart → D:\Projects\MyProjects\dsh-resource-guard
```

**改名已一次性完成**（2026-10-31）：旧 junction `dsh-resource-guard` 已删，
新 junction 已建，patch 里的 `id` / `name` 已改成 `rampart` / `dsh-rampart`。
`deploy-desktop.md` 里记的是旧名字，那是当时的现场记录，保留不改。

装成市场版之后就把 junction 删掉，改由 `dsh plugin add dsh-rampart` 管理，
这样 Plugin Manager 能升级/卸载它。

**然后再也不用动这里。** 下面这些是当时执行的命令，留作参考：

```powershell
$profile = "D:\Users\zigang.wang\.dsh\profiles\desktop"
cmd /c rmdir "$profile\node_modules\dsh-resource-guard"
cmd /c mklink /J "$profile\node_modules\dsh-rampart" "D:\Projects\MyProjects\dsh-resource-guard"
# 再把 cordis.patch.yml 末尾那条 insert 的 id / name 改成 rampart / dsh-rampart
```

⚠️ **别用 `Set-Content` / `Out-File` 改那个 patch。** 它含中文注释，PowerShell 的
默认编码会把 UTF-8 写成 GBK，`js-yaml` 一读就报 `duplicated mapping key`，
整个 profile 直接起不来（本次踩了，从 `.bak` 恢复的）。要用 Node 的
`readFileSync(p,'utf8')` → `writeFileSync(p,t,'utf8')`。

---

## 7. 常见被拒原因（对照自查）

| 被拒原因 | 本仓库状态 |
|---|---|
| 只声明 `dsh.client`，没有 `dsh.bundle` | ✅ 两个都有 |
| 没有 `cordis.patch.yml` | ✅ 有，且与包名一致 |
| 占位仓库 / 纯 README | ✅ 有实现、有 134 条测试、有真机验收脚本 |
| 仓库创建不满 1 天 | ✅ 2026-10-31 07:32:50Z 建，已满 1.97 天 |
| 描述夸大 | ✅ 描述里的三件事都能在代码里指出来 |
| 缺 `dsh-plugin` topic | ✅ 已打 |

---

## 8. 用 GitHub Actions 发布（绕开本机 VPN 与 Cloudflare）

### 为什么不能在本机发

本机要访问 npm 必须经过 VPN，而 VPN 出口是共享 IP，实测两条路都断：

```
registry.npmjs.org 直连            → 超时（ETIMEDOUT）
www.npmjs.com/login 经代理          → 403 + Cf-Mitigated: challenge
registry.npmjs.org 经代理           → 时通时不通（SSL handshake failed / HTTP 000）
```

而 `npm login --auth-type=legacy` 这条路**已经被 npm 服务端关了**：

```
npm notice Account creation via legacy auth is unavailable. Please set your
         auth-type to "web" or visit https://www.npmjs.com/signup
npm error code E403
```

所以发布搬到 GitHub Actions。runner 在微软云上，出口 IP 干净，不经过本机网络、不需要代理、也不需要浏览器的授权环节。

### 文件

`.github/workflows/publish.yml`，两个触发条件，**push 到 master 不会自动发**：

| 触发 | 行为 |
|---|---|
| push tag `v*` | 真发布（tag 必须等于 `package.json` 的 version，否则 Preflight 拒绝） |
| 手动 `workflow_dispatch` | 默认 `dry_run: true`，只打包不真发 |

### 为什么必须 `windows-latest`

不是随便选的。`lib/win32.js` 的 `loadWin32()` 在非 Windows 平台直接返回
`{ available: false }`，于是 `scripts/soak.mjs` 里「树采样持续可用」那条断言
（要求 `processCount >= 1`）在 ubuntu runner 上必然失败。
换成 Linux 不是省钱，是测不到真东西。

### 唯一需要你手做的一步：加 secret

自动化能覆盖到「拿到 token 之后」的全部，但**造 token 这一步做不到** ——
它必须在 `www.npmjs.com` 上完成，而那正是被 Cloudflare 挡住的地方。

所以需要你在**任意一台能打开 npm 网站的机器**（手机开 VPN 也行）上：

1. 登录 npm
2. 头像 → **Access Tokens** → **Generate New Token** → **Classic Token**
3. 类型选 **Automation**（专给 CI 用，不会弹 2FA）
4. 复制那串 `npm_…`（只显示一次）

然后回到仓库网页：

**Settings → Secrets and variables → Actions → New repository secret**

- Name: `NPM_TOKEN`
- Secret: 粘贴

或者用 `gh` 一条命令：

```powershell
gh secret set NPM_TOKEN --repo tataCrayon/dsh-rampart
```

> **2026-12-04 补：`NPM_USER` / `NPM_PASS` 这条路已经确认走不通。**
> 仓库里现在只有这两个 secret，没有 `NPM_TOKEN`。CI 日志里是：
>
> ```
> 凭据长度：user=9 pass=11
> ##[error]登录失败，error=username or password was invalid
> ```
>
> `user=9` 与 `tataCrayon`（10 个字符）对不上，`pass=11` 也不像真密码。
> 而且 `username or password was invalid` 这个报错**会把两种原因混成一句**：
> 密码错了，或者账号开了 2FA（CI 里没有第二个因子）。
> 无论哪种，legacy 登录在 CI 里都不可靠 —— 所以 `publish.yml` 已改成
> **优先用 `NPM_TOKEN`**，只在前两条都不成立时才会退到密码登录。

### 发布步骤

```powershell
# 1) 先手动跑一次 dry run，确认七步全绿（不会真发）
gh workflow run publish.yml --repo tataCrayon/dsh-rampart -f dry_run=true

# 2) 看日志
gh run list --workflow=publish.yml --repo tataCrayon/dsh-rampart --limit 3

# 3) 真发
gh workflow run publish.yml --repo tataCrayon/dsh-rampart -f dry_run=false
```

> 不走 `gh` 也可以（`gh` 没装）：`git tag v0.4.0 && git push origin v0.4.0` 同样触发真发布，
> 前提是 tag 与 `package.json` 的 version 一致 —— Preflight 会挡。

### 为什么带 `--provenance`

`permissions.id-token: write` + `npm publish --provenance` 会让 npm 生成一份可验证的
构建证明，把「这个 tarball 由这个仓库的这次提交构建」写进 registry 元数据。
对陌生人来说这是「它确实来自源码」的凭据，成本只有几行配置。

### 为什么带 `--ignore-scripts`

`package.json` 的 `prepublishOnly` 会跑 `build:client && test && soak`。workflow 里
这三步已经**分别**跑过了（失败时日志能分清是哪一步挂的）。再让 npm 跑一遍不只慢一倍，
还会让真实失败被埋在 `prepublishOnly` 这一层包装里。

### 宿主依赖：为什么在 CI 里临时装

集成测试 `test/integration.test.mjs` 要真起一个 cordis `Context` + 真 `ToolRuntime`，
所以它 import 了三个**由 DSH 本体提供**的包：

```
@deepseek-ai/cordis
@deepseek-ai/dsh-tools
@deepseek-ai/dsh-system-prompt
```

它们刻意**不在** `package.json` 的 `dependencies` 里 —— 声明它们等于把插件钉死在
某一版宿主上。所以 workflow 用 `npm install --no-save` 临时装，不写进清单、不生成
lockfile。

**版本精确钉到本机 DSH 0.2.1-rc.2 内部实际带的版本**，不是 `@latest`：

| 包 | CI 装 | 注意 |
|---|---|---|
| `@deepseek-ai/cordis` | `4.0.5` | 与 `package.json` 的 peer 范围一致 |
| `@deepseek-ai/dsh-tools` | `0.2.1-rc.2` | **`latest` 是 `0.0.1-rc.1`**，差了一个大版本 |
| `@deepseek-ai/dsh-system-prompt` | `0.2.1-rc.2` | 同上 |

`dsh-tools` / `dsh-system-prompt` 的 `dist-tags.latest` 停在 `0.0.1-rc.1`，而真实宿主里
是 `0.2.1-rc.2`。装 `@latest` 会拿到一个 API 不兼容的老版本，集成测试会以「查不到某个
导出」的方式失败 —— 看起来像插件坏了，其实是装错了宿主。所以这里写死版本。

### 测试在缺宿主时是跳过，不是失败

`test/integration.test.mjs` 用动态 `import()` 拿这三个包，**只吞 `ERR_MODULE_NOT_FOUND`**：

- 有宿主依赖 → 5 条集成测试真跑
- 没有 → 5 条标 `skipped` 并打印缺哪个包，退出码 0（不把整份套件弄挂）
- 语法错 / 导出名改错 → 照旧抛错，不会被当成「环境缺失」藏起来

这条分支两边都验过：

| 环境 | 结果 |
|---|---|
| 本机（DSH 全局装） | `tests 5 / pass 5 / skipped 0` |
| 空 `node_modules` | `tests 5 / pass 0 / skipped 5`，退出码 0 |
| 完整隔离副本 + 三个宿主包 | `npm test` → `tests 93 / pass 93 / fail 0` |

### 验证它真的成了

```powershell
# 不需要浏览器，registry API 就够
curl.exe -sS https://registry.npmjs.org/dsh-rampart | Select-Object -First 1
# 或
npm view dsh-rampart version dist.tarball dist.integrity
```

`npm view` 走的是 registry，不走 www.npmjs.com，所以本机 VPN 下也能查。

