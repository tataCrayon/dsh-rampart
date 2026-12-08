# 从源码安装与本地开发

> [README](../README.md) · [为什么要自己写](./RATIONALE.md) · [配置参考](./CONFIG.md) · [模型视角](./MODEL-VIEW.md) · [读数条与面板](./UI.md) · [能力边界](./LIMITS.md) · [实测证据](./EVIDENCE.md) · [踩过的坑](./PITFALLS.md) · [目录](./PROJECT-LAYOUT.md) · 从源码安装

改代码、跑真机验收、挂启动壳时看这一份。只想用的话读 README 的「装法」就够了。

---

上面那条 tarball 是给使用者的。如果你想改代码，走下面这条 —— 它让 profile 直接链到本仓库。

**A. 按包名挂（推荐，能被 Plugin Manager 管到）**

```powershell
# 1) 把本目录链进 profile 的 node_modules
$profile = "D:\Users\zigang.wang\.dsh\profiles\desktop"
cmd /c mklink /J "$profile\node_modules\dsh-rampart" "D:/Projects/MyProjects/dsh-resource-guard"
```

**2) 两个地方都要写到**（加上第 1 步的 junction 一共三处），少一个插件就是不加载：

```jsonc
// $profile\package.json
{
  "dependencies": { "dsh-rampart": "link:D:/Projects/MyProjects/dsh-resource-guard" },
  "dsh": { "profile": { "bundles": [ /* … */ "dsh-rampart" ] } }
}
```

> ⚠️ **只加 `dependencies` 是不够的。** 本插件的 `cordis.patch.yml` 靠 `dsh.profile.bundles`
> 才会被组合进来，而 `dependencies` 只负责让包能被 `import` 到。少了 bundles 那一项的表现是：
> junction 在、包在、`node_modules` 里能读到 —— 但 `/rampart/api/stats` 是 **404**、
> `resource_guard` 工具不存在、`cordis.patch.yml` 里那段 config 被当成「孤儿条目」静默忽略。
> 这个坑真踩过：profile 里配置写得整整齐齐，插件其实一行代码都没跑。

3) `$profile\cordis.patch.yml` 追加（bundle 会自动插这一行，手写只用于覆盖 config）：

```yaml
- insert:
    - id: rampart
      name: 'dsh-rampart'
```

桌面的 HMR 会监听 `cordis.patch.yml` 与 `package.json`，**保存后约 2 秒自动重组，不用重启应用**。

**B. 用绝对路径直插（不想动 node_modules 时）**

```yaml
- insert:
    - id: rampart
      name: 'file:///D:/Projects/MyProjects/dsh-resource-guard/lib/index.js'
```

这条路要求进程环境里有 `DSH_HOME` / `DSH_PROFILE_DIR`（桌面应用会设），插件靠它找到
DSH 自带的 `dsh-win32-process` 与 `koffi`；找不到就退化为纯观测模式并在日志里说明。

## 启动壳（想要硬顶才需要）

```powershell
cd D:/Projects/MyProjects/dsh-resource-guard
node scripts\launch.mjs --dry-run          # 先看会施加多少
node scripts\launch.mjs                    # 默认按总内存 55% 给硬顶（本机 32 GB → 17810 MB）
node scripts\launch.mjs --cap 12000 --low-priority
```

或双击 `dsh-guarded.cmd`。

