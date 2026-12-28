/**
 * WorkBuddy 客户端定位 —— 「装在哪都能找到」。
 *
 * 客户端可以安装到任意目录（默认安装、自定义盘符、绿色版……），exe 文件名
 * 也随版本变化（WorkBuddy.exe / WorkBuddyAI.exe / CodeBuddy.exe）。只写死
 * 几个路径的探测在用户"换目录重装"后必然失效 —— 表现为桥取不出 AtRest
 * 密钥：`key fetch failed: spawnSync … ENOENT`。
 *
 * 因此按可靠性从高到低探测：
 *   1. WORKBUDDY_APP_EXECUTABLE —— 显式覆盖，最高优先；
 *   2. 已知默认安装位置 —— 覆盖常规安装，零成本；
 *   3. 磁盘浅扫描 —— 在常见父目录（App / Program Files / Tencent / …）
 *      下找 `WorkBuddy*.exe` 一类的文件，覆盖自定义目录；
 *   4. 系统信号兜底 —— 运行中进程的镜像路径 + 注册表安装记录（卸载项 /
 *      深链协议 / App Paths），与安装位置无关，覆盖"目录名纯随机"的极端情况。
 * 廉价层（2/3）只在 1 落空时执行，兜底层（4）只在 1/2/3 全部落空时执行；
 * 各层带缓存与失败防抖，避免"客户端正在重装"的窗口期内反复重扫。
 *
 * 与 bridge/workbuddy-bridge.mjs 的 resolveWorkBuddyExe() 是同一套算法
 * （桥刻意保持自包含单文件、不 import 本项目其它模块，改动时两边需同步）。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';

/**
 * 客户端 exe 的可能名字：国际版 / 国内版（WorkBuddyAI.exe）/ 旧名 CodeBuddy。
 *
 * **必须也认 `-app.exe`**：5.12.x 起 Windows 安装器把客户端拆成两个 exe ——
 *
 *   <安装目录>\WorkBuddy.exe            545 KB   .NET 启动器（真正干活的不是它）
 *   <安装目录>\versions\5.12.3\WorkBuddy-app.exe   ≈195 MB  Electron 本体
 *
 * 只有 `WorkBuddy.exe` 时才读得出"这是 WorkBuddy"，但拿它去跑
 * `ELECTRON_RUN_AS_NODE` 取凭据会失败 —— 它不是 Electron，`-e` 参数被当成
 * 自己的命令行，进程秒退，日志里只剩 `activation-log` / `unparsable payload`。
 * 后果是桥起得来、`/health` 却报 `no usable credential`，面板上这个号就"不存在"。
 */
const EXE_NAME_RE = /^(?:workbuddy(?:\s*ai)?|codebuddy(?:\s*ai)?)(?:[-\s]?app)?\.exe$/i;

/**
 * 只匹配 Electron 本体那个 `-app.exe`。
 *
 * 扫描/静态候选里两种 exe 会同时命中，**必须让 `-app.exe` 排在前面**：
 * 调用方一律取 `find(existsSync)` 的第一个，顺序决定拿哪个去取凭据。
 */
const APP_EXE_NAME_RE = /^(?:workbuddy(?:\s*ai)?|codebuddy(?:\s*ai)?)[-\s]?app\.exe$/i;

/** 目录名含这些词 → 该目录就是客户端安装目录（如 WorkbuddyInternational）。 */
const DIR_KEYWORD_RE = /workbuddy|codebuddy/i;

/**
 * 「再往下看看」的父目录白名单。
 *
 * 只对应用通常会被装进去的目录继续下探，避免在有海量目录的盘上乱扫。
 * 深度最多 3 层，覆盖两类常见布局：
 *   E:\App\WorkbuddyInternational\WorkBuddy.exe     （App → 关键词目录）
 *   C:\Program Files\Tencent\WorkBuddy\WorkBuddy.exe（Program Files → Tencent → 关键词目录）
 */
const DESCEND_RE = /^(?:app|apps|application|applications|program|programs|program files(?:\s*\(x86\))?|software|soft|tools?|tencent|portable|green|dev|develop|development|应用|软件)$/i;

/** 扫描预算：一次扫描最多列这么多目录，防止在超大目录树上失控。 */
const SCAN_DIR_BUDGET = 400;

/** 扫描结果为准的缓存；空数组不缓存（允许客户端装好后重扫）。 */
let scanCache = null;
/** 上次扫描时刻 —— 对"连续失败"做防抖。 */
let scanAt = 0;
const SCAN_MIN_INTERVAL_MS = 3000;

/** 探测成功后的稳定缓存（exe 被卸载则自动失效重探）。 */
let hitCache = '';
/** 上次"全部落空"的时刻，用于失败防抖。 */
let lastMissAt = 0;
const MISS_RETRY_MS = 5000;

function listDirs(dir, budget) {
  if (budget.dirs <= 0) return [];
  budget.dirs -= 1;
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  } catch {
    return [];
  }
}

/** 直接位于 dir 下的客户端 exe（有则返回完整路径）。`-app.exe` 优先。 */
function exeInDir(dir) {
  try {
    const hits = readdirSync(dir, { withFileTypes: true })
      .filter((e) => !e.isDirectory() && EXE_NAME_RE.test(e.name))
      /* Electron 本体（WorkBuddy-app.exe）排启动器（WorkBuddy.exe）前面 */
      .sort((a, b) => Number(APP_EXE_NAME_RE.test(b.name)) - Number(APP_EXE_NAME_RE.test(a.name)));
    return hits.length ? join(dir, hits[0].name) : '';
  } catch {
    return '';
  }
}

/**
 * `<安装目录>\versions\<版本号>\` 里的客户端 exe（新版安装布局）。
 *
 * 5.12.x 把 Electron 本体塞进 `versions\<ver>\`，安装目录根下只剩 .NET
 * 启动器。版本目录按自然序倒排，取最新的那个 —— 多版本共存时老版本可能
 * 已经被卸载了一半，exe 还在但 resources 没了。
 */
function versionedExeInDir(dir) {
  const versions = join(dir, 'versions');
  let names = [];
  try {
    names = readdirSync(versions, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  } catch {
    return '';
  }
  for (const name of names) {
    const hit = exeInDir(join(versions, name));
    if (hit) return hit;
  }
  return '';
}

/**
 * 一个安装目录里真正该用的客户端 exe：先看 `versions\<ver>\`，再退回根目录。
 *
 * 扫描路径上所有"目录 → exe"的判定都走这里，否则会拿到 .NET 启动器。
 */
function clientExeInInstallDir(dir) {
  return versionedExeInDir(dir) || exeInDir(dir);
}

/** 存在盘符列表（C:–Z:）。跳过的盘符如未挂载，existsSync 立即返回 false。 */
function windowsDrives() {
  const out = [];
  for (let c = 67; c <= 90; c += 1) {
    const root = `${String.fromCharCode(c)}:\\`;
    try {
      if (existsSync(root)) out.push(root);
    } catch {
      /* 盘符不可用（如未插入的读卡器） */
    }
  }
  return out;
}

/**
 * 磁盘浅扫描（仅 Windows）：
 *   盘根 → {App | Program Files | Tencent | …} → {含 workbuddy 的目录} → exe
 * 收集**所有**命中（可能同时装着国内版与国际版），交给调用方按 keyId 挑。
 */
function doScan() {
  if (process.platform === 'darwin') {
    // 包名可能被改（如 `WorkBuddy 5.8.app`）：按名字找 .app，再读 plist
    return macAppDirs().flatMap(macAppExeCandidates).filter((p) => existsSync(p));
  }
  if (process.platform !== 'win32') return [];
  const found = [];
  const seen = new Set();
  const budget = { dirs: SCAN_DIR_BUDGET };
  const push = (p) => {
    if (p && !seen.has(p)) {
      seen.add(p);
      found.push(p);
    }
  };

  for (const drive of windowsDrives()) {
    for (const name1 of listDirs(drive, budget)) {
      const p1 = join(drive, name1);
      if (DIR_KEYWORD_RE.test(name1)) {
        // E:\App\WorkbuddyInternational\WorkBuddy.exe（盘根一级就是安装目录）
        push(clientExeInInstallDir(p1));
        // 再看一层：WorkBuddy\app\WorkBuddy.exe 这类"外壳目录"
        for (const name2 of listDirs(p1, budget)) push(clientExeInInstallDir(join(p1, name2)));
      } else if (DESCEND_RE.test(name1)) {
        for (const name2 of listDirs(p1, budget)) {
          const p2 = join(p1, name2);
          if (DIR_KEYWORD_RE.test(name2)) {
            // E:\App\WorkbuddyInternational\WorkBuddy.exe
            push(clientExeInInstallDir(p2));
            for (const name3 of listDirs(p2, budget)) push(clientExeInInstallDir(join(p2, name3)));
          } else if (DESCEND_RE.test(name2)) {
            // C:\Program Files\Tencent\WorkBuddy\WorkBuddy.exe
            for (const name3 of listDirs(p2, budget)) {
              if (DIR_KEYWORD_RE.test(name3)) push(clientExeInInstallDir(join(p2, name3)));
            }
          }
        }
      }
    }
  }
  return found;
}

/**
 * 扫描（带缓存与失败防抖）。返回命中的 exe 列表，可能为空。
 *
 * 缓存**必须校验文件仍在**：客户端被卸载/移走后，陈旧的命中列表会让
 * 后续探测永远拿不到有效结果（调用方的 existsSync 过滤掉旧路径，但这里
 * 直接返回缓存、不再重扫）。校验成本是几次 existsSync，可忽略。
 */
export function scanForWorkBuddyExe() {
  if (scanCache && scanCache.some((p) => existsSync(p))) return scanCache;
  scanCache = null; // 陈旧：命中的文件都不在了 → 允许重扫（由防抖限制频率）
  if (Date.now() - scanAt < SCAN_MIN_INTERVAL_MS) return [];
  scanAt = Date.now();
  const hits = doScan();
  if (hits.length) scanCache = hits;
  return hits;
}

/**
 * 读 macOS `.app` 的 `CFBundleExecutable`（来自 `Contents/Info.plist`）。
 *
 * Electron 应用的可执行文件名由 plist 声明，**不一定等于产品名**：腾讯打包的
 * WorkBuddy 5.8.x 没改名，`Contents/MacOS/` 下只有 `Electron`。只拼产品名会让
 * 探测全部落空 —— 表现为「未找到 WorkBuddy 可执行文件」，而客户端装得好好的。
 *
 * 只解析 XML plist（官方 Electron 包都是 XML）；二进制 plist 或读取失败返回 ''，
 * 由调用方追加的 `Electron` 候选兜底。刻意不 spawn PlistBuddy：探测在启动路径上。
 */
const plistExeCache = new Map();
function plistExecutable(plistPath) {
  if (plistExeCache.has(plistPath)) return plistExeCache.get(plistPath);
  let name = '';
  try {
    const text = readFileSync(plistPath, 'utf8');
    if (!text.startsWith('bplist')) {
      const m = /<key>\s*CFBundleExecutable\s*<\/key>\s*<string>([^<]+)<\/string>/u.exec(text);
      if (m) name = String(m[1].trim()).split(/[\\/]/).pop() || '';
    }
  } catch {
    /* 没有 plist 或读不动：交给调用方的其它候选 */
  }
  plistExeCache.set(plistPath, name);
  return name;
}

/** 一个 `.app` 包里可能的可执行文件：产品名 / plist 声明名 / Electron 兜底。 */
export function macAppExeCandidates(appDir) {
  const macos = join(appDir, 'Contents', 'MacOS');
  const out = [join(macos, 'WorkBuddy')];
  const declared = plistExecutable(join(appDir, 'Contents', 'Info.plist'));
  if (declared) out.push(join(macos, declared));
  out.push(join(macos, 'Electron'));
  return out;
}

/**
 * macOS 应用目录里名字像客户端的 `.app`（用户可能改了包名，如 `WorkBuddy 5.8.app`）。
 * 只列两个标准应用目录，成本是两次 readdir，不做磁盘扫描。
 */
export function macAppDirs(roots = ['/Applications', join(homedir(), 'Applications')]) {
  const out = [];
  for (const root of roots) {
    try {
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (entry.isDirectory() && /\.app$/i.test(entry.name) && DIR_KEYWORD_RE.test(entry.name)) {
          out.push(join(root, entry.name));
        }
      }
    } catch {
      /* 目录不存在 / 无权限 */
    }
  }
  return out;
}

/**
 * 静态候选：显式覆盖 + 各平台默认安装位置。
 * 长尾的自定义目录靠 scanForWorkBuddyExe()，不往这里堆。
 *
 * `platform` / `env` / `home` 仅用于测试注入（macOS 分支要在 Windows/CI 上验证），
 * 生产调用不传参。
 */
export function staticWorkBuddyExeCandidates({ platform = process.platform, env = process.env, home = homedir() } = {}) {
  const out = [];
  const explicit = env.WORKBUDDY_APP_EXECUTABLE;
  if (explicit) out.push(explicit);

  if (platform === 'win32') {
    /*
     * 顺序即优先级：`-app.exe`（Electron 本体）必须排在启动器前面。
     * 调用方取的是第一个 existsSync 的候选，拿错 exe 就取不到凭据。
     */
    const names = ['WorkBuddy-app.exe', 'WorkBuddyAI-app.exe', 'CodeBuddy-app.exe',
      'WorkBuddy.exe', 'WorkBuddyAI.exe', 'CodeBuddy.exe'];
    const roots = [
      env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Programs'),
      env.ProgramFiles,
      env['ProgramFiles(x86)'],
    ].filter(Boolean);
    for (const root of roots) {
      for (const dir of ['WorkBuddy', 'WorkBuddy AI', 'WorkBuddyAI', 'CodeBuddy']) {
        const install = join(root, dir);
        /*
         * 新版布局：Electron 本体在 `versions\<ver>\` 下，安装目录根只有启动器。
         * 必须显式探一层，否则静态候选全部指向那个 545 KB 的 .NET 壳。
         */
        const versioned = versionedExeInDir(install);
        if (versioned) out.push(versioned);
        for (const name of names) out.push(join(install, name));
      }
    }
    // 已知的自定义安装历史（本项目用户群常见于非默认盘）
    for (const install of ['E:\\App\\WorkBuddy', 'D:\\App\\WorkBuddy']) {
      const versioned = versionedExeInDir(install);
      if (versioned) out.push(versioned);
      out.push(join(install, 'WorkBuddy-app.exe'));
    }
  } else if (platform === 'darwin') {
    for (const app of [
      '/Applications/WorkBuddy.app',
      '/Applications/WorkBuddy AI.app',
      join(home, 'Applications', 'WorkBuddy.app'),
      join(home, 'Applications', 'WorkBuddy AI.app'),
    ]) {
      // 产品名（改过名的 build）、plist 声明名（Electron 壳的权威来源）、
      // Electron（plist 读不出时的兜底）。
      out.push(...macAppExeCandidates(app));
    }
  } else {
    out.push('/opt/WorkBuddy/workbuddy');
  }
  return out;
}

/**
 * 完整候选列表：静态在前（用户显式设置的最优先），扫描在后，去重。
 * 调用方通常用 find(existsSync) 选第一个存在的。
 */
export function workBuddyExeCandidates() {
  return [...new Set([...staticWorkBuddyExeCandidates(), ...scanForWorkBuddyExe()])];
}

// ── 系统信号兜底（Windows）：进程镜像路径 + 注册表安装记录 ───────────────

/**
 * 为什么还需要这一层：静态候选与目录扫描本质上都在"猜路径" —— 客户端要是
 * 装进 `D:\随便起的名字\`（目录名不含 workbuddy、父目录也不在白名单），
 * 前两层都会落空。而下面这两类信号是**客户端自己留下的、与安装位置无关**：
 *
 *   ① 运行中进程的镜像路径 —— 客户端在用时，它就是安装位置，最准；
 *   ② 注册表 —— 官方安装器必写卸载记录（否则"应用和功能"里看不到它），
 *      深链协议（workbuddy://…）与 App Paths 同样带完整 exe 路径。
 *
 * 代价是 PowerShell 冷启动需要数秒，所以**只在前面全部落空时执行**，且带
 * 成功缓存与失败防抖（见 probeSystemSignalsExe）。任何一步失败都静默返回
 * 空数组 —— 兜底层永远不能让整体探测变差。
 */
const SYS_PROBE_MIN_INTERVAL_MS = 120_000;
let sysHitsCache = null;
let sysProbeAt = 0;

/** PowerShell 全路径（PATH 异常时也稳）。 */
function powershellPath() {
  const full = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return existsSync(full) ? full : 'powershell';
}

/** PowerShell 侧脚本：一次调用同时收集进程与注册表信号，base64 输出（免受编码/引号影响）。 */
const SYS_PROBE_SCRIPT = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
$out = @{ procs = @(); reg = @() }
Get-Process | Where-Object { $_.Name -match '^(WorkBuddy|CodeBuddy)' } | ForEach-Object {
  if ($_.Path) { $out.procs += $_.Path }
}
$roots = @(
  'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall',
  'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall',
  'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall'
)
foreach ($r in $roots) {
  Get-ChildItem $r | ForEach-Object {
    $p = Get-ItemProperty $_.PSPath
    if ("$($p.DisplayName)" -match 'WorkBuddy|CodeBuddy') {
      $out.reg += @{ icon = "$($p.DisplayIcon)"; uninst = "$($p.UninstallString)" }
    }
  }
}
foreach ($proto in @('workbuddy', 'workbuddyai', 'codebuddy')) {
  foreach ($hive in @('HKCU:\Software\Classes', 'HKLM:\Software\Classes')) {
    $cmd = (Get-ItemProperty "$hive\$proto\shell\open\command").'(default)'
    if ($cmd) { $out.reg += @{ cmd = "$cmd" } }
  }
}
foreach ($hive in @('HKCU:\Software\Microsoft\Windows\CurrentVersion\App Paths', 'HKLM:\Software\Microsoft\Windows\CurrentVersion\App Paths')) {
  Get-ChildItem $hive | Where-Object { $_.PSChildName -match 'WorkBuddy|CodeBuddy' } | ForEach-Object {
    $d = (Get-ItemProperty $_.PSPath).'(default)'
    if ($d) { $out.reg += @{ cmd = "$d" } }
  }
}
[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($out | ConvertTo-Json -Depth 5 -Compress)))
`;

/**
 * PowerShell 5.1 的 ConvertTo-Json 会把**单元素数组退化成标量**（`["a"]` 输出成
 * `"a"`）。单客户端机器上 procs / reg 恰好可能只有一个元素——不归一化就会
 * 在 `for...of` 里遍历字符串的字符、或直接解析失败。一律先过数组。
 */
const asArray = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);

/**
 * 从进程/注册表信号里提取客户端 exe（导出以便开发期测试）。
 *
 * 注册表记录里的 exe 可能是卸载器（`Uninstall WorkBuddy.exe`）或图标路径
 * （`…\WorkBuddy.exe,0`）—— 前者取其所在目录再找客户端本体，后者剥离后缀直接用。
 */
export function extractExePathsFromSignals(signal) {
  const out = [];
  const push = (p) => {
    const v = String(p || '').trim();
    if (v && !out.includes(v)) out.push(v);
  };
  /*
   * 进程镜像路径：客户端在跑的时候最准。`-app.exe`（Electron 本体）优先 ——
   * 新版安装布局下启动器 `WorkBuddy.exe` 也常驻，取到它就没有凭据。
   */
  const procHits = asArray(signal?.procs)
    .filter((p) => EXE_NAME_RE.test(basename(String(p || ''))))
    .sort((a, b) => Number(APP_EXE_NAME_RE.test(basename(String(b || ''))))
      - Number(APP_EXE_NAME_RE.test(basename(String(a || '')))));
  for (const p of procHits) push(p);
  for (const rec of asArray(signal?.reg)) {
    // 三个字段都要尝试（而非短路取值）：icon 可能指向无关程序甚至系统图标，
    // 此时 uninst（卸载器路径）是唯一线索。形态示例：
    //   icon   "…\WorkBuddy.exe,0"
    //   uninst "…\Uninstall WorkBuddy.exe" /currentuser
    //   cmd    "…\WorkBuddy.exe" "%1"
    for (const raw of [rec.icon, rec.uninst, rec.cmd]) {
      const m = /([A-Za-z]:\\[^"]*?\.exe)/i.exec(String(raw || ''));
      if (!m) continue;
      const exe = m[1];
      if (EXE_NAME_RE.test(basename(exe))) {
        push(exe);
        continue;
      }
      // 卸载器/图标与客户端同目录：从目录里找本体（含 versions\<ver>\ 布局）
      const hit = clientExeInInstallDir(dirname(exe));
      if (hit) push(hit);
    }
  }
  return out;
}

/**
 * 系统信号兜底（Windows）。带成功缓存 + 失败防抖（PowerShell 贵，勿频繁跑）。
 * 返回命中的 exe 列表；任何失败都返回 []（不影响上层已有结论）。
 *
 * 与扫描层同理：缓存要校验文件仍在 —— 客户端被卸载/移走后，陈旧的命中
 * 会让兜底层永远失效，直至进程重启。
 */
export function probeSystemSignalsExe() {
  if (sysHitsCache && sysHitsCache.some((p) => existsSync(p))) return sysHitsCache;
  sysHitsCache = null; // 陈旧：命中都已不存在 → 允许重探（由防抖限制频率）
  if (process.platform !== 'win32') return [];
  if (Date.now() - sysProbeAt < SYS_PROBE_MIN_INTERVAL_MS) return [];
  sysProbeAt = Date.now();

  let signal;
  try {
    const res = spawnSync(powershellPath(), ['-NoProfile', '-NonInteractive', '-Command', SYS_PROBE_SCRIPT], {
      encoding: 'utf8',
      timeout: 20_000,
      windowsHide: true,
      // stdin 必须 ignore：与 Electron 二进制的 EBUSY 教训同理，且 PowerShell 不需要输入
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 1024 * 1024,
    });
    if (res.error || res.status !== 0 || !res.stdout) return [];
    signal = JSON.parse(Buffer.from(String(res.stdout).replace(/\s+/g, ''), 'base64').toString('utf8'));
  } catch {
    return [];
  }
  const hits = extractExePathsFromSignals(signal).filter((p) => existsSync(p));
  if (hits.length) sysHitsCache = hits;
  return hits;
}

/**
 * 探测到一个存在的客户端 exe；全部落空返回 ''。
 *
 * 分两层：先便宜的（静态候选 + 磁盘扫描），全落空才动贵的系统信号兜底
 * （PowerShell 冷启动数秒）。结果缓存；缓存失效（文件被删）或上次落空超过
 * 防抖窗口后自动重探 —— 用户"重装到新目录"后无需重启控制台/桥。
 */
export function findWorkBuddyExe() {
  if (hitCache && existsSync(hitCache)) return hitCache;
  hitCache = '';
  if (Date.now() - lastMissAt < MISS_RETRY_MS) return '';
  let hit = staticWorkBuddyExeCandidates().find((p) => existsSync(p));
  if (!hit) hit = workBuddyExeCandidates().find((p) => existsSync(p));
  if (!hit) hit = probeSystemSignalsExe().find((p) => existsSync(p));
  if (hit) {
    hitCache = hit;
    return hit;
  }
  lastMissAt = Date.now();
  return '';
}

/**
 * 客户端产品标识（同一目录里两个不同产品 = 安装被覆盖/合并了）。
 *
 * 国内版是 `WorkBuddy.exe`、国际版是 `WorkBuddyAI.exe`、旧版叫 `CodeBuddy*.exe`。
 * 它们各自是独立 Electron 应用，但共用同一个 `resources/app.asar` —— 装进同一目录时
 * **后装的会把前一套的 resources 覆盖掉**，前一套的 exe 就成了跑错版本的壳。
 */
function clientProductOf(exePath) {
  /* `-app.exe` 是同一产品的 Electron 本体，产品标识必须一致，不然后面的
     「两套产品装进同一目录」判定会把自家新布局误报成冲突。 */
  const base = basename(String(exePath || '')).toLowerCase();
  if (/^workbuddy\s*ai(?:-app)?\.exe$/.test(base)) return 'workbuddy-ai';
  if (/^workbuddy(?:-app)?\.exe$/.test(base)) return 'workbuddy';
  if (/^codebuddy(?:\s*ai)?(?:-app)?\.exe$/.test(base)) return 'codebuddy';
  return '';
}

/**
 * 检查客户端安装布局：把一组 exe 路径按目录分组，找出「两个产品装进同一目录」。
 *
 * 纯函数（不读磁盘）：调用方负责先过滤出**真实存在**的 exe。单测直接喂假路径。
 *
 * @param {string[]} exePaths 已确认存在的客户端 exe 路径
 * @returns {{ installs: Array<{dir: string, exes: string[], products: string[]}>,
 *             merged: Array<{dir: string, exes: string[], products: string[]}> }}
 *   `installs` 每套安装一行；`merged` 是其中「同目录多产品」的那些（正常应为空）
 */
export function inspectClientInstalls(exePaths) {
  /** Windows 路径大小写不敏感：按小写去重/分组，避免同一个文件被探针报两次。 */
  const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const byDir = new Map();
  for (const p of exePaths || []) {
    if (!p) continue;
    const product = clientProductOf(p);
    if (!product) continue;
    const dir = dirname(p);
    const key = norm(dir);
    if (!byDir.has(key)) byDir.set(key, { dir, exes: [], products: [] });
    const rec = byDir.get(key);
    if (!rec.exes.some((e) => norm(e) === norm(p))) rec.exes.push(p);
    if (!rec.products.includes(product)) rec.products.push(product);
  }
  const installs = [...byDir.values()];
  return { installs, merged: installs.filter((r) => r.products.length > 1) };
}
