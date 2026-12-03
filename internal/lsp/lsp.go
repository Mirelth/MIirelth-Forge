package lsp

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/Mirelth/Mirelth-Forge/internal/security"
)

type ServerSpec struct {
	Command     string
	Args        []string
	LanguageID  string
	InstallHint string
}

var servers = map[string]ServerSpec{
	"ts": {
		Command:     "typescript-language-server",
		Args:        []string{"--stdio"},
		LanguageID:  "typescript",
		InstallHint: "npm i -g typescript typescript-language-server",
	},
	"js": {
		Command:     "typescript-language-server",
		Args:        []string{"--stdio"},
		LanguageID:  "javascript",
		InstallHint: "npm i -g typescript typescript-language-server",
	},
	"py": {
		Command:     "pyright-langserver",
		Args:        []string{"--stdio"},
		LanguageID:  "python",
		InstallHint: "npm i -g pyright",
	},
	"go": {
		Command:     "gopls",
		Args:        []string{"serve"},
		LanguageID:  "go",
		InstallHint: "go install golang.org/x/tools/gopls@latest",
	},
	"rs": {
		Command:     "rust-analyzer",
		Args:        nil,
		LanguageID:  "rust",
		InstallHint: "rustup component add rust-analyzer",
	},
}

func SpecFor(file string) (ServerSpec, bool) {
	switch strings.ToLower(filepath.Ext(file)) {
	case ".ts", ".tsx", ".mts", ".cts":
		return servers["ts"], true
	case ".js", ".jsx", ".mjs", ".cjs":
		return servers["js"], true
	case ".py":
		return servers["py"], true
	case ".go":
		return servers["go"], true
	case ".rs":
		return servers["rs"], true
	default:
		return ServerSpec{}, false
	}
}

func SupportedExtensions() []string {
	return []string{".ts", ".tsx", ".js", ".jsx", ".py", ".go", ".rs"}
}

type Diagnostic struct {
	Range struct {
		Start struct {
			Line      int `json:"line"`
			Character int `json:"character"`
		} `json:"start"`
	} `json:"range"`
	Severity int    `json:"severity"`
	Message  string `json:"message"`
	Source   string `json:"source"`
}

var severityNames = []string{"", "error", "warning", "info", "hint"}

func fileURI(abs string) string {
	slashed := filepath.ToSlash(abs)
	if runtime.GOOS == "windows" && len(slashed) >= 2 && slashed[1] == ':' {
		slashed = strings.ToUpper(slashed[:1]) + slashed[1:]
		return "file:///" + slashed
	}
	if !strings.HasPrefix(slashed, "/") {
		slashed = "/" + slashed
	}
	return "file://" + slashed
}

func uriKey(raw string) string {
	if dec, err := url.PathUnescape(raw); err == nil {
		raw = dec
	}
	if runtime.GOOS == "windows" {
		return strings.ToLower(raw)
	}
	return raw
}

// ResolveOnPath locates command exclusively in explicit PATH entries and strictly skips cwd.
func ResolveOnPath(command, cwd string) string {
	norm := func(p string) string {
		abs, _ := filepath.Abs(p)
		if runtime.GOOS == "windows" {
			return strings.ToLower(abs)
		}
		return abs
	}
	skip := norm(cwd)
	exts := []string{""}
	if runtime.GOOS == "windows" {
		rawExt := os.Getenv("PATHEXT")
		if rawExt == "" {
			rawExt = ".COM;.EXE;.BAT;.CMD"
		}
		exts = nil
		for _, e := range strings.Split(rawExt, ";") {
			if strings.TrimSpace(e) != "" {
				exts = append(exts, e)
			}
		}
	}
	for _, raw := range filepath.SplitList(os.Getenv("PATH")) {
		dir := strings.Trim(strings.TrimSpace(raw), `"`)
		if dir == "" {
			continue
		}
		base, err := filepath.Abs(dir)
		if err != nil || norm(base) == skip {
			continue
		}
		for _, ext := range exts {
			cand := filepath.Join(base, command+ext)
			info, err := os.Stat(cand)
			if err != nil || info.IsDir() {
				continue
			}
			if runtime.GOOS != "windows" && info.Mode()&0o111 == 0 {
				continue
			}
			return cand
		}
	}
	return ""
}

type Client struct {
	mu      sync.Mutex
	poolKey string
	binary  string
	cwd     string
	cmd     *exec.Cmd
	stdin   io.WriteCloser
	nextID  int
	pending map[int]chan json.RawMessage
	diags   map[string][]Diagnostic
	diagSeq map[string]int
	waiters map[string][]chan struct{}
	openDoc map[string]int
	initOnce sync.Once
	initErr error
	closed  bool
	lastUse time.Time
}

var (
	poolMu sync.Mutex
	pool   = map[string]*Client{}
)

func newClient(poolKey, binary string, spec ServerSpec, cwd string) (*Client, error) {
	cmd := exec.Command(binary, spec.Args...)
	cmd.Dir = cwd
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	c := &Client{
		poolKey: poolKey,
		binary:  binary,
		cwd:     cwd,
		cmd:     cmd,
		stdin:   stdin,
		nextID:  1,
		pending: map[int]chan json.RawMessage{},
		diags:   map[string][]Diagnostic{},
		diagSeq: map[string]int{},
		waiters: map[string][]chan struct{}{},
		openDoc: map[string]int{},
		lastUse: time.Now(),
	}
	go c.readLoop(stdout)
	go func() {
		_ = cmd.Wait()
		c.markClosed()
	}()
	return c, nil
}

func (c *Client) markClosed() {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return
	}
	c.closed = true
	for id, ch := range c.pending {
		close(ch)
		delete(c.pending, id)
	}
	for k, list := range c.waiters {
		for _, ch := range list {
			close(ch)
		}
		delete(c.waiters, k)
	}
	c.mu.Unlock()

	poolMu.Lock()
	if pool[c.poolKey] == c {
		delete(pool, c.poolKey)
	}
	poolMu.Unlock()
}

func (c *Client) readLoop(r io.Reader) {
	br := bufio.NewReader(r)
	for {
		contentLen := -1
		for {
			line, err := br.ReadString('\n')
			if err != nil {
				c.markClosed()
				return
			}
			trimmed := strings.TrimRight(line, "\r\n")
			if trimmed == "" {
				break
			}
			if strings.HasPrefix(strings.ToLower(trimmed), "content-length:") {
				v := strings.TrimSpace(trimmed[len("content-length:"):])
				contentLen, _ = strconv.Atoi(v)
			}
		}
		if contentLen <= 0 {
			continue
		}
		body := make([]byte, contentLen)
		if _, err := io.ReadFull(br, body); err != nil {
			c.markClosed()
			return
		}
		c.handleFrame(body)
	}
}

func (c *Client) handleFrame(body []byte) {
	var msg struct {
		ID     *int            `json:"id"`
		Method string          `json:"method"`
		Params json.RawMessage `json:"params"`
		Result json.RawMessage `json:"result"`
		Error  json.RawMessage `json:"error"`
	}
	if json.Unmarshal(body, &msg) != nil {
		return
	}
	if msg.ID != nil && msg.Method == "" {
		c.mu.Lock()
		ch := c.pending[*msg.ID]
		delete(c.pending, *msg.ID)
		c.mu.Unlock()
		if ch != nil {
			res := msg.Result
			if len(res) == 0 {
				res = msg.Error
			}
			ch <- res
			close(ch)
		}
		return
	}
	if msg.Method == "textDocument/publishDiagnostics" {
		var p struct {
			URI         string       `json:"uri"`
			Diagnostics []Diagnostic `json:"diagnostics"`
		}
		if json.Unmarshal(msg.Params, &p) == nil {
			key := uriKey(p.URI)
			c.mu.Lock()
			c.diags[key] = p.Diagnostics
			c.diagSeq[key]++
			list := c.waiters[key]
			delete(c.waiters, key)
			c.mu.Unlock()
			for _, ch := range list {
				close(ch)
			}
		}
		return
	}
	if msg.ID != nil && msg.Method != "" {
		_ = c.send(map[string]any{"jsonrpc": "2.0", "id": *msg.ID, "result": nil})
	}
}

func (c *Client) send(payload any) error {
	raw, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	frame := fmt.Sprintf("Content-Length: %d\r\n\r\n%s", len(raw), string(raw))
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return fmt.Errorf("LSP 服务器已关闭")
	}
	_, err = io.WriteString(c.stdin, frame)
	return err
}

func (c *Client) request(ctx context.Context, method string, params any) (json.RawMessage, error) {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return nil, fmt.Errorf("LSP 服务器已关闭")
	}
	id := c.nextID
	c.nextID++
	ch := make(chan json.RawMessage, 1)
	c.pending[id] = ch
	c.mu.Unlock()

	if err := c.send(map[string]any{"jsonrpc": "2.0", "id": id, "method": method, "params": params}); err != nil {
		c.mu.Lock()
		delete(c.pending, id)
		c.mu.Unlock()
		return nil, err
	}
	select {
	case res, ok := <-ch:
		if !ok {
			return nil, fmt.Errorf("LSP 连接已断开")
		}
		return res, nil
	case <-ctx.Done():
		c.mu.Lock()
		delete(c.pending, id)
		c.mu.Unlock()
		return nil, ctx.Err()
	}
}

func (c *Client) notify(method string, params any) {
	_ = c.send(map[string]any{"jsonrpc": "2.0", "method": method, "params": params})
}

func (c *Client) ensureInitialized(ctx context.Context) error {
	c.initOnce.Do(func() {
		initCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
		defer cancel()
		rootURI := fileURI(c.cwd)
		_, err := c.request(initCtx, "initialize", map[string]any{
			"processId": os.Getpid(),
			"rootUri":   rootURI,
			"capabilities": map[string]any{
				"textDocument": map[string]any{
					"publishDiagnostics": map[string]any{"relatedInformation": false},
					"diagnostic":         map[string]any{"dynamicRegistration": false},
				},
			},
			"workspaceFolders": []map[string]any{{"uri": rootURI, "name": filepath.Base(c.cwd)}},
		})
		if err != nil {
			c.initErr = err
			return
		}
		c.notify("initialized", map[string]any{})
		time.Sleep(150 * time.Millisecond)
	})
	return c.initErr
}

func (c *Client) checkDocument(ctx context.Context, abs string, spec ServerSpec) ([]Diagnostic, error) {
	if err := c.ensureInitialized(ctx); err != nil {
		return nil, err
	}
	textBytes, err := os.ReadFile(abs)
	if err != nil {
		return nil, err
	}
	uri := fileURI(abs)
	key := uriKey(uri)

	c.mu.Lock()
	c.lastUse = time.Now()
	prevSeq := c.diagSeq[key]
	ver, warm := c.openDoc[key]
	if !warm {
		c.openDoc[key] = 1
	} else {
		c.openDoc[key] = ver + 1
	}
	waitCh := make(chan struct{})
	c.waiters[key] = append(c.waiters[key], waitCh)
	c.mu.Unlock()

	if !warm {
		c.notify("textDocument/didOpen", map[string]any{
			"textDocument": map[string]any{
				"uri":        uri,
				"languageId": spec.LanguageID,
				"version":    1,
				"text":       string(textBytes),
			},
		})
	} else {
		c.notify("textDocument/didChange", map[string]any{
			"textDocument":   map[string]any{"uri": uri, "version": ver + 1},
			"contentChanges": []map[string]any{{"text": string(textBytes)}},
		})
	}

	timeout := 10 * time.Second
	if warm {
		timeout = 4 * time.Second
	}
	timer := time.NewTimer(timeout)
	defer timer.Stop()

	select {
	case <-waitCh:
	case <-timer.C:
	case <-ctx.Done():
	}

	c.mu.Lock()
	gotSeq := c.diagSeq[key]
	diags := append([]Diagnostic(nil), c.diags[key]...)
	c.mu.Unlock()

	if gotSeq > prevSeq {
		return diags, nil
	}

	// Fallback: LSP 3.17 pull diagnostics
	pullCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if raw, err := c.request(pullCtx, "textDocument/diagnostic", map[string]any{
		"textDocument": map[string]any{"uri": uri},
	}); err == nil && len(raw) > 0 {
		var pulled struct {
			Items []Diagnostic `json:"items"`
		}
		if json.Unmarshal(raw, &pulled) == nil && pulled.Items != nil {
			return pulled.Items, nil
		}
	}
	return diags, nil
}

func (c *Client) Dispose() {
	c.mu.Lock()
	already := c.closed
	c.mu.Unlock()
	if !already {
		ctx, cancel := context.WithTimeout(context.Background(), 1200*time.Millisecond)
		_, _ = c.request(ctx, "shutdown", map[string]any{})
		cancel()
		c.notify("exit", map[string]any{})
	}
	if c.cmd.Process != nil {
		done := make(chan struct{})
		go func() {
			_, _ = c.cmd.Process.Wait()
			close(done)
		}()
		select {
		case <-done:
		case <-time.After(300 * time.Millisecond):
			_ = c.cmd.Process.Kill()
		}
	}
	c.markClosed()
}

func acquireClient(spec ServerSpec, cwd string) (*Client, error) {
	bin := ResolveOnPath(spec.Command, cwd)
	if bin == "" {
		return nil, fmt.Errorf("语言服务器不可用：%s。安装方法：%s", spec.Command, spec.InstallHint)
	}
	key := cwd + "\x00" + spec.Command
	poolMu.Lock()
	existing := pool[key]
	if existing != nil {
		existing.mu.Lock()
		ok := !existing.closed && existing.binary == bin
		existing.mu.Unlock()
		if ok {
			poolMu.Unlock()
			return existing, nil
		}
		delete(pool, key)
		go existing.Dispose()
	}
	poolMu.Unlock()

	client, err := newClient(key, bin, spec, cwd)
	if err != nil {
		return nil, err
	}
	poolMu.Lock()
	pool[key] = client
	poolMu.Unlock()
	return client, nil
}

func DisposeAll() {
	poolMu.Lock()
	clients := make([]*Client, 0, len(pool))
	for k, c := range pool {
		clients = append(clients, c)
		delete(pool, k)
	}
	poolMu.Unlock()
	for _, c := range clients {
		c.Dispose()
	}
}

func Diagnose(ctx context.Context, cwd, target string) (string, error) {
	abs, err := security.ResolveWithin(cwd, target)
	if err != nil {
		return "", err
	}
	info, err := os.Stat(abs)
	if err != nil || info.IsDir() {
		return "", fmt.Errorf("文件不存在：%s", target)
	}
	spec, ok := SpecFor(abs)
	if !ok {
		return "", fmt.Errorf("暂不支持该文件类型的诊断：%s（支持 ts/tsx/js/jsx/py/go/rs）", filepath.Ext(abs))
	}

	for attempt := 0; attempt < 2; attempt++ {
		client, err := acquireClient(spec, cwd)
		if err != nil {
			return "", err
		}
		list, err := client.checkDocument(ctx, abs, spec)
		if err != nil {
			client.Dispose()
			if attempt == 0 {
				continue
			}
			return "", err
		}
		if len(list) == 0 {
			return fmt.Sprintf("%s：LSP 未报告诊断问题（%s）。仅覆盖单文件及其可见依赖。", target, spec.Command), nil
		}
		limit := len(list)
		if limit > 50 {
			limit = 50
		}
		var lines []string
		for _, d := range list[:limit] {
			sev := "error"
			if d.Severity > 0 && d.Severity < len(severityNames) {
				sev = severityNames[d.Severity]
			}
			msg := strings.Join(strings.Fields(d.Message), " ")
			src := ""
			if d.Source != "" {
				src = fmt.Sprintf(" (%s)", d.Source)
			}
			lines = append(lines, fmt.Sprintf("%s:%d:%d [%s] %s%s",
				target, d.Range.Start.Line+1, d.Range.Start.Character+1, sev, msg, src))
		}
		return fmt.Sprintf("%s：%d 条诊断\n%s", target, len(list), strings.Join(lines, "\n")), nil
	}
	return "", fmt.Errorf("LSP 诊断失败：%s", spec.Command)
}
