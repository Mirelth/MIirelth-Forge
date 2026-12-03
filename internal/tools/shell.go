package tools

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os/exec"
	"runtime"
	"strings"
	"time"

	"github.com/Mirelth/Mirelth-Forge/internal/config"
	"github.com/Mirelth/Mirelth-Forge/internal/security"
	"github.com/Mirelth/Mirelth-Forge/internal/textutil"
	synth "github.com/Mirelth/Mirelth-Synth/v8/synth/pkg"
)

func newBashTool(cfg *config.Config) *simpleTool {
	return &simpleTool{
		name:     "bash",
		desc:     "在工作目录中执行 shell 命令（测试、构建、git 状态等）。平台支持时默认在 OS 沙箱断网执行；确需联网传 network=true。",
		readOnly: false,
		params:   json.RawMessage(`{"type":"object","properties":{"command":{"type":"string"},"timeout":{"type":"integer"},"network":{"type":"boolean"}},"required":["command"]}`),
		fn: func(ctx context.Context, args map[string]any) (*synth.ToolResult, error) {
			command, _ := strArg(args, "command")
			if strings.TrimSpace(command) == "" {
				return synth.NewToolErrorResult("缺少 command 参数"), nil
			}
			timeoutSec := intArg(args, "timeout", 120)
			if timeoutSec < 1 {
				timeoutSec = 1
			} else if timeoutSec > 600 {
				timeoutSec = 600
			}
			netAllowed := boolArg(args, "network") || cfg.SandboxNetwork

			runCtx, cancel := context.WithTimeout(ctx, time.Duration(timeoutSec)*time.Second)
			defer cancel()

			var cmd *exec.Cmd
			var note string
			if cfg.Sandbox {
				plan := security.PlanSandbox(command, security.SandboxOptions{Cwd: cfg.Cwd, Network: netAllowed})
				note = plan.Note
				if plan.File != "" {
					cmd = exec.CommandContext(runCtx, plan.File, plan.Args...)
				}
			}
			if cmd == nil {
				if runtime.GOOS == "windows" {
					cmd = exec.CommandContext(runCtx, "cmd.exe", "/d", "/v:off", "/c", command)
				} else {
					cmd = exec.CommandContext(runCtx, "/bin/sh", "-c", command)
				}
			}
			cmd.Dir = cfg.Cwd
			configureProcessTree(cmd)
			var stdout, stderr bytes.Buffer
			cmd.Stdout = &stdout
			cmd.Stderr = &stderr
			err := cmd.Run()

			exitCode := 0
			if err != nil {
				if ee, ok := err.(*exec.ExitError); ok {
					exitCode = ee.ExitCode()
				} else {
					exitCode = -1
				}
			}
			var parts []string
			if stdout.Len() > 0 {
				parts = append(parts, stdout.String())
			}
			if stderr.Len() > 0 {
				parts = append(parts, "[stderr]\n"+stderr.String())
			}
			if runCtx.Err() == context.DeadlineExceeded {
				parts = append(parts, fmt.Sprintf("[超时 %ds，已终止]", timeoutSec))
			} else if runCtx.Err() == context.Canceled {
				parts = append(parts, "[已取消]")
			}
			body := strings.TrimSpace(strings.Join(parts, "\n"))
			if body == "" {
				body = "(无输出)"
			}
			if trunc, ok := textutil.TruncateBytes(body, 16000); ok {
				body = trunc + "\n…(输出已截断)"
			}
			noteLine := ""
			if note != "" {
				noteLine = "\n[" + note + "]"
			}
			out := fmt.Sprintf("[exit %d]%s\n%s", exitCode, noteLine, body)
			if err != nil {
				return &synth.ToolResult{Content: out, IsError: true}, nil
			}
			return synth.NewToolResult(out), nil
		},
	}
}
