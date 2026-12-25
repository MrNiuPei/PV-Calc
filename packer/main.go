// PV-Calc 绿色版打包壳（pv-calc-pack/main.go）。
//
// 用途：把 pv-calc 这个纯前端站点（index.html + assets/ 8 个 + core/ 2 个，共 11 个运行文件）
// 用 go:embed 内嵌进单个 Windows exe。双击 exe 后在 127.0.0.1 起一个只监听回环
// 地址的静态服务器，并自动调用默认浏览器打开页面。目标机上不需要 Node / Python /
// 任何运行时，也不需要安装。仅使用 Go 标准库，可离线编译。
//
// 三种用法：
//   PV-Calc.exe                 起服务 + 开浏览器（关窗口即停止）
//   PV-Calc.exe --hide          起服务但隐藏控制台；之后用 --quit 停止
//   PV-Calc.exe --extract       只把站点解包成目录（默认 pv-calc-web），不起服务
package main

import (
  "bufio"
  "embed"
  "errors"
  "flag"
  "fmt"
  "io"
  "io/fs"
  "net"
  "net/http"
  "os"
  "os/exec"
  "path/filepath"
  "runtime"
  "strings"
  "sync"
  "syscall"
  "time"
  "unsafe"
)

// staging/app 由 build.ps1 从 -Src 指定目录复制生成（默认 ../pv-calc，其次壳目录自身），不要手工改。
//
//go:embed all:staging/app
var embedded embed.FS

const (
  appTitle    = "离网光伏选型计算器"
  embedRoot   = "staging/app"
  serverToken = "pv-calc-green"
  healthPath  = "/__pv/health"
  quitPath    = "/__pv/shutdown"
)

// Version / BuildTime 由 build.ps1 通过 -ldflags -X 注入。
var (
	Version   = "2.1.0" // 兜底值；正式包由 build.ps1 -ldflags -X main.Version 覆盖
  BuildTime = "unknown"
)

var errAlreadyRunning = errors.New("already-running")

// 访问计数：用来客观判断「浏览器到底有没有真的把页面取走」。
// 之前把 rundll32 退出码 0 当成打开成功，是错的——它只代表命令发出去了。
type hitStat struct {
  mu   sync.Mutex
  docs int
  ua   string
}

var hits hitStat

func (h *hitStat) record(path, ua string) {
  h.mu.Lock()
  defer h.mu.Unlock()
  h.docs++
  h.ua = ua
}

func (h *hitStat) count() int {
  h.mu.Lock()
  defer h.mu.Unlock()
  return h.docs
}

func (h *hitStat) who() string {
  h.mu.Lock()
  defer h.mu.Unlock()
  return h.ua
}

func (h *hitStat) waitIncrease(base int, timeout time.Duration) bool {
  deadline := time.Now().Add(timeout)
  for time.Now().Before(deadline) {
    if h.count() > base {
      return true
    }
    time.Sleep(200 * time.Millisecond)
  }
  return h.count() > base
}

type options struct {
  Port      int
  Tries     int
  NoBrowser bool
  Quit      bool
  Hide      bool
  Extract   bool
  ExtractTo string
  ShowVer   bool
  NoPause   bool
  Open      bool
  Browser   string
  AppWindow bool
  Probe     bool
}

func parseFlags() options {
  var o options
  flag.IntVar(&o.Port, "port", 8765, "首选监听端口（只绑 127.0.0.1）")
  flag.IntVar(&o.Tries, "port-tries", 10, "端口被占用时向后试探的个数")
  flag.BoolVar(&o.NoBrowser, "no-browser", false, "不自动打开浏览器")
  flag.BoolVar(&o.Quit, "quit", false, "让正在运行的实例退出服务")
  flag.BoolVar(&o.Hide, "hide", false, "启动后隐藏控制台窗口（之后用 --quit 停止）")
  flag.BoolVar(&o.Extract, "extract", false, "只把站点解包成目录，不启动服务")
  flag.StringVar(&o.ExtractTo, "extract-dir", "", "解包目录，留空 = exe 同级的 pv-calc-web")
  flag.BoolVar(&o.ShowVer, "version", false, "打印版本信息")
  flag.BoolVar(&o.NoPause, "no-pause", false, "出错或已有实例时不等回车（脚本调用用）")
  flag.BoolVar(&o.Open, "open", false, "只对已在运行的实例调用浏览器，然后退出")
  flag.StringVar(&o.Browser, "browser", "", "指定打开方式：edge / chrome / shell / 浏览器exe完整路径")
  flag.BoolVar(&o.AppWindow, "app", false, "用 Edge/Chrome 的应用窗口模式打开（无地址栏，像桌面程序）")
  flag.BoolVar(&o.Probe, "browser-probe", false, "只打印探测到的 Edge/Chrome 路径后退出")
  flag.Parse()
  return o
}

func main() {
  o := parseFlags()
  if o.ShowVer {
    fmt.Printf("%s 绿色版 %s (build %s) %s/%s\n", appTitle, Version, BuildTime, runtime.GOOS, runtime.GOARCH)
    return
  }
  sub, err := fs.Sub(embedded, embedRoot)
  if err != nil {
    fmt.Fprintln(os.Stderr, "内嵌站点缺失（编译时 staging/app 为空）：", err)
    os.Exit(2)
  }
  if o.Probe {
    probeBrowsers()
    return
  }
  if o.Quit {
    os.Exit(doQuit(o))
  }
  if o.Open {
    os.Exit(doOpen(o))
  }
  if o.Extract {
    os.Exit(doExtract(sub, o))
  }
  os.Exit(doServe(sub, o))
}

// ---------------- 服务模式 ----------------

func doServe(sub fs.FS, o options) int {
  logf("start v%s pid=%d 首选端口=%d 浏览器=%v", Version, os.Getpid(), o.Port, !o.NoBrowser)
  ln, port, err := listenAny(o)
  if errors.Is(err, errAlreadyRunning) {
    // 端口上已经是我们自己：不再起第二个服务，只把页面打开。
    return 0
  }
  if err != nil {
    fmt.Fprintf(os.Stderr, "启动失败：%v\n可换端口（--port 8899），或改用免服务方式：%s --extract\n", err, exeName())
    logf("start failed: %v", err)
    pause(o, "启动失败，上面有原因。")
    return 1
  }
  url := fmt.Sprintf("http://127.0.0.1:%d/", port)
  if !o.NoBrowser {
    go func() {
      time.Sleep(300 * time.Millisecond)
      via := openWithVerify(url, o)
      if via == "" {
        fmt.Println("  ⚠ 没能自动打开浏览器。请把地址复制到浏览器：" + url)
        logf("browser: 所有方式都没能取回页面")
      } else {
        fmt.Println("  浏览器已打开：" + url + "（via " + via + "）")
      }
    }()
  }
  logf("listening 127.0.0.1:%d", port)
  setConsoleTitle(fmt.Sprintf("PV-Calc 光伏计算器 · %s · 关闭本窗口即停止", url))
  fmt.Println(strings.Repeat("─", 58))
  fmt.Printf("  %s · 绿色版 %s\n", appTitle, Version)
  fmt.Printf("  本机地址：%s\n", url)
  fmt.Printf("  浏览器没自动弹出时：把上面地址复制到浏览器，或再双击一次 %s\n", exeName())
  fmt.Printf("  界面里改的数据存浏览器 localStorage（按端口记，换端口换一份）\n")
  fmt.Printf("  停止服务：关闭本窗口，或运行 %s --quit\n", exeName())
  fmt.Println(strings.Repeat("─", 58))
  if o.Hide {
    hideConsole()
  }
  srv := &http.Server{Handler: newHandler(sub), ReadHeaderTimeout: 5 * time.Second}
  if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
    fmt.Fprintln(os.Stderr, "服务异常退出：", err)
    return 1
  }
  return 0
}

func newHandler(sub fs.FS) http.Handler {
  mux := http.NewServeMux()
  mux.Handle("/", http.FileServer(http.FS(sub)))
  mux.HandleFunc(healthPath, func(w http.ResponseWriter, r *http.Request) {
    fmt.Fprintf(w, "ok %s\n", Version)
  })
  mux.HandleFunc(quitPath, func(w http.ResponseWriter, r *http.Request) {
    io.WriteString(w, "bye\n")
    go func() {
      time.Sleep(150 * time.Millisecond)
      os.Exit(0)
    }()
  })
  return decorate{next: mux}
}

// decorate 统一加 Server 标识、关缓存，并把访问限制在回环地址（不对外开放端口）。
type decorate struct{ next http.Handler }

func (d decorate) ServeHTTP(w http.ResponseWriter, r *http.Request) {
  if !isLoopback(r) {
    http.Error(w, "only 127.0.0.1", http.StatusForbidden)
    return
  }
  rw := &statusWriter{ResponseWriter: w, status: 200}
  isDoc := r.URL.Path == "/" || strings.HasSuffix(r.URL.Path, "index.html")
  if isDoc {
    hits.record(r.URL.Path, r.UserAgent())
  }
  w.Header().Set("Server", serverToken)
  w.Header().Set("Cache-Control", "no-store")
  d.next.ServeHTTP(rw, r)
  if isDoc || rw.status >= 400 {
    logf("http %d %s ua=%.60s", rw.status, r.URL.Path, r.UserAgent())
  }
}

type statusWriter struct {
  http.ResponseWriter
  status int
}

func (s *statusWriter) WriteHeader(code int) {
  s.status = code
  s.ResponseWriter.WriteHeader(code)
}

func isLoopback(r *http.Request) bool {
  host, _, err := net.SplitHostPort(r.RemoteAddr)
  if err != nil {
    return false
  }
  ip := net.ParseIP(host)
  return ip != nil && ip.IsLoopback()
}

func listenAny(o options) (net.Listener, int, error) {
  tries := o.Tries
  if tries < 1 {
    tries = 1
  }
  var last error
  for p := o.Port; p < o.Port+tries; p++ {
    addr := fmt.Sprintf("127.0.0.1:%d", p)
    if running, ours := probe(addr); running {
      if ours {
        url := fmt.Sprintf("http://%s/", addr)
        fmt.Printf("已有实例在跑（%s），这次只打开页面，不起第二个服务。\n", addr)
        logf("already running at %s", addr)
        if !o.NoBrowser {
          if openWithVerify(url, o) == "" {
            fmt.Println("  ⚠ 没能自动打开浏览器，请手动访问 " + url)
          }
        }
        pause(o, "页面若没出现，请手动访问 " + url)
        return nil, p, errAlreadyRunning
      }
      last = fmt.Errorf("%s 被其他程序占用", addr)
      continue
    }
    ln, err := net.Listen("tcp", addr)
    if err != nil {
      last = err
      continue
    }
    if p != o.Port {
      fmt.Printf("提示：%d 被占用，改用 %d（localStorage 按端口分开存）\n", o.Port, p)
    }
    return ln, p, nil
  }
  if last == nil {
    last = fmt.Errorf("找不到可用端口")
  }
  return nil, 0, last
}

// probe 判断该端口是否有服务，以及是否是本程序（认 Server 头）。
func probe(addr string) (running, ours bool) {
  c, err := net.DialTimeout("tcp", addr, 300*time.Millisecond)
  if err != nil {
    return false, false
  }
  c.Close()
  client := &http.Client{Timeout: 700 * time.Millisecond}
  resp, err := client.Get("http://" + addr + healthPath)
  if err != nil {
    return true, false
  }
  defer resp.Body.Close()
  io.Copy(io.Discard, resp.Body)
  return true, resp.Header.Get("Server") == serverToken
}

// doOpen 只对已在跑的实例开页面，自己不起服务：给「黑窗被关掉后想再看一眼」用。
func doOpen(o options) int {
  tries := o.Tries
  if tries < 1 {
    tries = 1
  }
  for p := o.Port; p < o.Port+tries; p++ {
    addr := fmt.Sprintf("127.0.0.1:%d", p)
    running, ours := probe(addr)
    if running && ours {
      url := fmt.Sprintf("http://%s/", addr)
      if openWithVerify(url, o) == "" {
        fmt.Printf("命令已发出但没收到页面请求，请手动访问：%s\n", url)
        return 1
      }
      fmt.Printf("浏览器已打开：%s\n", url)
      return 0
    }
  }
  fmt.Printf("没找到正在运行的服务（端口 %d-%d）。直接双击 %s 即可启动。\n", o.Port, o.Port+tries-1, exeName())
  return 1
}

func doQuit(o options) int {
  tries := o.Tries
  if tries < 1 {
    tries = 1
  }
  for p := o.Port; p < o.Port+tries; p++ {
    addr := fmt.Sprintf("127.0.0.1:%d", p)
    running, ours := probe(addr)
    if !running || !ours {
      continue
    }
    client := &http.Client{Timeout: 2 * time.Second}
    resp, err := client.Get("http://" + addr + quitPath)
    if err != nil {
      fmt.Fprintf(os.Stderr, "通知 %s 退出失败：%v\n", addr, err)
      return 1
    }
    resp.Body.Close()
    fmt.Printf("已停止 %s\n", addr)
    return 0
  }
  fmt.Println("没有发现正在运行的 PV-Calc 服务。")
  return 0
}

// ---------------- 解包模式 ----------------

// doExtract 把内嵌站点原样写到磁盘（保持相对路径，双击 index.html 就能用），
// 适合不想让后台留一个服务进程、或要把整个目录拷给别人的情况。
func doExtract(sub fs.FS, o options) int {
  dir := o.ExtractTo
  if dir == "" {
    dir = filepath.Join(exeDir(), "pv-calc-web")
  }
  if abs, err := filepath.Abs(dir); err == nil {
    dir = abs
  }
  written := 0
  err := fs.WalkDir(sub, ".", func(p string, d fs.DirEntry, err error) error {
    if err != nil {
      return err
    }
    target := filepath.Join(dir, filepath.FromSlash(p))
    if d.IsDir() {
      return os.MkdirAll(target, 0o755)
    }
    data, err := fs.ReadFile(sub, p)
    if err != nil {
      return err
    }
    if err := os.WriteFile(target, data, 0o644); err != nil {
      return err
    }
    written++
    return nil
  })
  if err != nil {
    fmt.Fprintln(os.Stderr, "解包失败：", err)
    return 1
  }
  fmt.Printf("已解包 %d 个文件到：%s\n", written, dir)
  fmt.Println("之后直接双击该目录里的 index.html 即可，不再需要本 exe。")
  if !o.NoBrowser {
    openInBrowser(filepath.Join(dir, "index.html"))
  }
  return 0
}

// ---------------- 杂项 ----------------

// ---------------- 日志与交互 ----------------

// logf 往 exe 同目录的 pv-calc.log 追加一行。目录只读写不进去就算了，绝不影响启动。
func logf(format string, a ...any) {
  line := time.Now().Format("2006-01-02 15:04:05") + " " + fmt.Sprintf(format, a...) + "\n"
  p := filepath.Join(exeDir(), "pv-calc.log")
  if f, err := os.OpenFile(p, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644); err == nil {
    _, _ = f.WriteString(line)
    _ = f.Close()
  }
}

func stdinIsTerminal() bool {
  fi, err := os.Stdin.Stat()
  if err != nil {
    return false
  }
  return fi.Mode()&os.ModeCharDevice != 0
}

// pause 只在双击这种真人场景下等回车。之前「黑窗一闪就没」就是把错误信息打印完
// 立刻 Exit，用户根本来不及看；脚本调用传 --no-pause 或没有交互键盘时直接跳过。
func pause(o options, why string) {
  if o.NoPause || !stdinIsTerminal() {
    return
  }
  fmt.Println()
  if why != "" {
    fmt.Println("  " + why)
  }
  fmt.Print("  按回车键关闭窗口…")
  _, _ = bufio.NewReader(os.Stdin).ReadString('\n')
}

// setConsoleTitle 把窗口标题写成地址，让人一眼知道这个黑窗是干嘛的、关掉会怎样。
func setConsoleTitle(title string) {
  if runtime.GOOS != "windows" {
    return
  }
  kernel32 := syscall.NewLazyDLL("kernel32.dll")
  proc := kernel32.NewProc("SetConsoleTitleW")
  if proc.Find() != nil {
    return
  }
  p, err := syscall.UTF16PtrFromString(title)
  if err != nil {
    return
  }
  _, _, _ = proc.Call(uintptr(unsafe.Pointer(p)))
}

func exeDir() string {
  p, err := os.Executable()
  if err != nil {
    return "."
  }
  return filepath.Dir(p)
}

func exeName() string {
  return filepath.Base(os.Args[0])
}

// openInBrowser 依次试三种打开方式。只靠 rundll32 时，个别机器（默认浏览器被改过、
// 或安全策略拦了 url.dll）会静默失败，看起来就是「双击没反应」。
// openWithVerify 依次试多种打开方式。每试一种，都看「服务端是否真的收到页面请求」来判定成败，
// 退出码 0 不算数——MrNiu 机器上实测 rundll32/explorer/cmd start 全部「命令已发出、零请求」。
//
// 顺序设计（前面几条互不依赖，任一条被安全策略拦掉还有后面的）：
//   1. ShellExecuteW 直调：进程内调系统「打开」，不派生子进程，受 HIPS 拦截的概率最低
//   2. ShellExecuteW 打开 .url 快捷方式：走 shell 里另一条代码路径
//   3. 直接拉起 Edge / Chrome（带绕代理与首启抑制参数）
//   4. 直接拉起 Edge / Chrome（只给 URL，不带任何开关，防浏览器策略过滤命令行）
//   5. rundll32 / explorer.exe / cmd start 老三样兜底
type attempt struct {
  Tag string
  Run func(url string, o options) error
}

func openWithVerify(url string, o options) string {
  for _, a := range attempts(url, o) {
    base := hits.count()
    if err := a.Run(url, o); err != nil {
      logf("browser %s 失败: %v", a.Tag, err)
      continue
    }
    logf("browser try %s", a.Tag)
    wait := 8 * time.Second
    if strings.Contains(strings.ToLower(a.Tag), "msedge") || strings.Contains(strings.ToLower(a.Tag), "chrome") {
      wait = 18 * time.Second // 冷启动 + 杀软首扫要时间
    }
    if hits.waitIncrease(base, wait) {
      logf("browser opened via %s（页面已取回）", a.Tag)
      saveLast(a.Tag)
      return a.Tag
    }
    logf("browser try %s：已发出，但服务端没收到页面请求", a.Tag)
  }
  return ""
}

func attempts(url string, o options) []attempt {
  all := []attempt{
    {"shellexec", func(u string, _ options) error { return shellOpen(u) }},
    {"shellexec-url-file", func(u string, _ options) error { f, err := writeShortcut(u); if err != nil { return err }; return shellOpen(f) }},
  }
  for _, name := range []string{"edge", "chrome"} {
    p := findBrowser(name)
    if p == "" {
      continue
    }
    exe := p
    all = append(all,
      attempt{Tag: name + " " + exe + " --new-window", Run: func(u string, oo options) error { return launch(exe, browserArgs(u, oo)) }},
      attempt{Tag: name + " " + exe + " 仅URL", Run: func(u string, _ options) error { return launch(exe, []string{u}) }},
    )
  }
  all = append(all,
    attempt{"rundll32", func(u string, _ options) error { return launch("rundll32", []string{"url.dll,FileProtocolHandler", u}) }},
    attempt{"explorer.exe", func(u string, _ options) error { return launch("explorer.exe", []string{u}) }},
    attempt{"cmd start", func(u string, _ options) error { return launch("cmd", []string{"/c", "start", "", u}) }},
  )
  // 上次成功的方式排到最前；--browser / --app 则做收窄覆盖
  // 兼容旧版 setting 文件：里面存的是浏览器绝对路径而不是方式 tag
  if last := loadLast(); last != "" && fileExists(last) {
    exe := last
    all = append([]attempt{
      {last + " --new-window(记忆)", func(u string, oo options) error { return launch(exe, browserArgs(u, oo)) }},
      {last + " 仅URL(记忆)", func(u string, _ options) error { return launch(exe, []string{u}) }},
    }, all...)
  } else if last != "" {
    for i, a := range all {
      if a.Tag == last {
        all = append([]attempt{a}, append(all[:i], all[i+1:]...)...)
        break
      }
    }
  }
  switch strings.ToLower(o.Browser) {
  case "":
  case "shell":
    var keep []attempt
    for _, a := range all {
      if strings.HasPrefix(a.Tag, "shellexec") || a.Tag == "rundll32" || a.Tag == "explorer.exe" || a.Tag == "cmd start" {
        keep = append(keep, a)
      }
    }
    return keep
  case "edge", "chrome":
    var keep []attempt
    for _, a := range all {
      if strings.HasPrefix(a.Tag, strings.ToLower(o.Browser)+" ") {
        keep = append(keep, a)
      }
    }
    if len(keep) > 0 {
      return keep
    }
    fmt.Printf("  没找到 %s，改用自动方式。\n", o.Browser)
  default:
    if fileExists(o.Browser) {
      exe := o.Browser
      return []attempt{
        {exe + " --new-window", func(u string, oo options) error { return launch(exe, browserArgs(u, oo)) }},
        {exe + " 仅URL", func(u string, _ options) error { return launch(exe, []string{u}) }},
      }
    }
    fmt.Printf("  --browser 指向的文件不存在：%s，改用自动探测。\n", o.Browser)
  }
  return all
}

// browserArgs 直起浏览器的参数。--no-first-run / --no-default-browser-check 很关键：
// 否则新装机器先弹「欢迎/设为默认」向导，页面根本没加载，看着就像打不开。
func browserArgs(url string, o options) []string {
  a := []string{"--no-first-run", "--no-default-browser-check", "--proxy-bypass-list=127.0.0.1;localhost"}
  if o.AppWindow {
    a = append(a, "--app="+url, "--window-size=1560,1000")
  } else {
    a = append(a, "--new-window", url)
  }
  return a
}

func launch(exe string, args []string) error {
  cmd := exec.Command(exe, args...)
  return cmd.Start()
}

// shellOpen 直接在进程内调 shell32!ShellExecuteW，等价于在资源管理器里双击该地址：
// 不派生 rundll32/cmd 之类子进程，也就绕开了「禁止该 exe 创建子进程」这类拦截规则。
func shellOpen(target string) error {
  if runtime.GOOS != "windows" {
    return launchBrowserGeneric(target)
  }
  shell32 := syscall.NewLazyDLL("shell32.dll")
  proc := shell32.NewProc("ShellExecuteW")
  if proc.Find() != nil {
    return errors.New("ShellExecuteW 不可用")
  }
  verb, err := syscall.UTF16PtrFromString("open")
  if err != nil {
    return err
  }
  pathPtr, err := syscall.UTF16PtrFromString(target)
  if err != nil {
    return err
  }
  const swShowNormal = 1
  const seErrorDdeFail = 32 // <=32 都是失败码
  hInst, _, callErr := proc.Call(0, uintptr(unsafe.Pointer(verb)), uintptr(unsafe.Pointer(pathPtr)), 0, 0, uintptr(swShowNormal))
  if hInst <= seErrorDdeFail {
    return fmt.Errorf("ShellExecuteW 返回码 %d (%v)", hInst, callErr)
  }
  return nil
}

func launchBrowserGeneric(target string) error {
  if runtime.GOOS == "darwin" {
    return launch("open", []string{target})
  }
  return launch("xdg-open", []string{target})
}

// writeShortcut 生成一个 .url（InternetShortcut），让 shell 按「打开网址」处理，
// 与直接 ShellExecute 网址走的是不同的 shell 代码路径。
// 写在 exe 同目录而不是 %TEMP%：实测本机安全策略拒绝未签名进程写临时目录（Access is denied），
// 但同目录写日志是允许的。目录只读时再退回临时目录。
func writeShortcut(url string) (string, error) {
  p := filepath.Join(exeDir(), "PV-Calc-打开页面.url")
  body := "[InternetShortcut]\r\nURL=" + url + "\r\nIconIndex=0\r\n"
  if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
    p = filepath.Join(os.TempDir(), "PV-Calc.url")
    if err2 := os.WriteFile(p, []byte(body), 0o644); err2 != nil {
      return "", fmt.Errorf("同目录: %v; 临时目录: %v", err, err2)
    }
  }
  return p, nil
}

// 上次成功的方式记在 exe 同目录，下次优先复用，省掉一轮无效尝试。
func settingPath() string { return filepath.Join(exeDir(), "pv-calc.setting") }

func saveLast(tag string) {
  _ = os.WriteFile(settingPath(), []byte("last="+tag+"\n"), 0o644)
}

func loadLast() string {
  b, err := os.ReadFile(settingPath())
  if err != nil {
    return ""
  }
  for _, line := range strings.Split(string(b), "\n") {
    if v, ok := strings.CutPrefix(strings.TrimSpace(line), "last="); ok {
      return v
    }
  }
  return ""
}

func findBrowser(name string) string {
  var cands []string
  low := strings.ToLower(name)
  if low == "edge" || low == "msedge" {
    cands = append(cands, 
      "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
      "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe")
    if root := os.Getenv("LOCALAPPDATA"); root != "" {
      cands = append(cands, filepath.Join(root, "Microsoft", "Edge", "Application", "msedge.exe"))
    }
  } else {
    cands = append(cands, 
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe")
    if root := os.Getenv("LOCALAPPDATA"); root != "" {
      cands = append(cands, filepath.Join(root, "Google", "Chrome", "Application", "chrome.exe"))
    }
  }
  for _, c := range cands {
    if fileExists(c) {
      return c
    }
  }
  exeName := "chrome.exe"
  if low == "edge" || low == "msedge" {
    exeName = "msedge.exe"
  }
  if p := regAppPath(exeName); p != "" && fileExists(p) {
    return p
  }
  return ""
}

func fileExists(p string) bool {
  if p == "" {
    return false
  }
  fi, err := os.Stat(p)
  return err == nil && !fi.IsDir()
}

// regAppPath 读 HKLM/HKCU 的 App Paths 默认值：直调 advapi32，不 spawn reg.exe。
func regAppPath(exeName string) string {
  if runtime.GOOS != "windows" {
    return ""
  }
  advapi := syscall.NewLazyDLL("advapi32.dll")
  openProc := advapi.NewProc("RegOpenKeyExW")
  queryProc := advapi.NewProc("RegQueryValueExW")
  closeProc := advapi.NewProc("RegCloseKey")
  if openProc.Find() != nil || queryProc.Find() != nil || closeProc.Find() != nil {
    return ""
  }
  const keyRead = 0x20019
  for _, root := range []uintptr{0x80000002, 0x80000001} { // HKLM, HKCU
    sub, err := syscall.UTF16PtrFromString("SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\" + exeName)
    if err != nil {
      continue
    }
    var hk uintptr
    if r, _, _ := openProc.Call(root, uintptr(unsafe.Pointer(sub)), 0, uintptr(keyRead), uintptr(unsafe.Pointer(&hk))); r != 0 {
      continue
    }
    empty, _ := syscall.UTF16PtrFromString("")
    var typ, n uint32
    r, _, _ := queryProc.Call(hk, uintptr(unsafe.Pointer(empty)), 0, 0, 0, uintptr(unsafe.Pointer(&n)))
    if r != 0 || n == 0 || n > 8192 {
      closeProc.Call(hk)
      continue
    }
    buf := make([]uint16, int(n)/2+1)
    r2, _, _ := queryProc.Call(hk, uintptr(unsafe.Pointer(empty)), 0, uintptr(unsafe.Pointer(&typ)), uintptr(unsafe.Pointer(&buf[0])), uintptr(unsafe.Pointer(&n)))
    closeProc.Call(hk)
    if r2 == 0 {
      return strings.TrimSpace(syscall.UTF16ToString(buf))
    }
  }
  return ""
}

func probeBrowsers() {
  fmt.Printf("msedge=%s\n", orNone(findBrowser("edge")))
  fmt.Printf("chrome=%s\n", orNone(findBrowser("chrome")))
  fmt.Printf("appPaths(edge)=%s\n", orNone(regAppPath("msedge.exe")))
  fmt.Printf("appPaths(chrome)=%s\n", orNone(regAppPath("chrome.exe")))
  fmt.Printf("last=%s\n", orNone(loadLast()))
  fmt.Printf("shell=openWithVerify 会依次试: shellexec / shellexec-url-file / 浏览器直起 / rundll32 / explorer / cmd\n")
}

func orNone(s string) string {
  if s == "" {
    return "未发现"
  }
  return s
}

func openInBrowser(target string) {
  var tries [][]string
  switch runtime.GOOS {
  case "windows":
    tries = [][]string{
      {"rundll32", "url.dll,FileProtocolHandler", target},
      {"explorer.exe", target},
      {"cmd", "/c", "start", "", target},
    }
  case "darwin":
    tries = [][]string{{"open", target}}
  default:
    tries = [][]string{{"xdg-open", target}}
  }
  for i, argv := range tries {
    cmd := exec.Command(argv[0], argv[1:]...)
    if err := cmd.Start(); err != nil {
      logf("browser try %d via %s failed: %v", i+1, argv[0], err)
      continue
    }
    done := make(chan error, 1)
    go func() { done <- cmd.Wait() }()
    select {
    case err := <-done:
      if err != nil {
        logf("browser try %d via %s exited with error: %v", i+1, argv[0], err)
        continue
      }
      logf("browser opened via %s (try %d)", argv[0], i+1)
      return
    case <-time.After(3 * time.Second):
      // 还在跑就让它跑着（explorer 之类会自己结束），别 kill
      logf("browser dispatched via %s (try %d, still running)", argv[0], i+1)
      return
    }
  }
  logf("browser: 三种方式都失败，target=%s", target)
  fmt.Println("自动打开浏览器失败，请手动访问：", target)
}

// hideConsole 在 Windows 上藏掉控制台，双击后只剩浏览器窗口。
// SW_HIDE = 0（syscall 未导出该常量，直接传 0）。
func hideConsole() {
  if runtime.GOOS != "windows" {
    return
  }
  kernel32 := syscall.NewLazyDLL("kernel32.dll")
  user32 := syscall.NewLazyDLL("user32.dll")
  hwnd, _, _ := kernel32.NewProc("GetConsoleWindow").Call()
  if hwnd == 0 {
    return
  }
  user32.NewProc("ShowWindow").Call(hwnd, uintptr(0))
}