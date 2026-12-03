//go:build windows

package tools

import (
	"os/exec"
	"strconv"
	"time"
)

// configureProcessTree ensures timeout/cancellation terminates the entire
// Windows process tree spawned under cmd.exe instead of leaving orphaned children.
func configureProcessTree(cmd *exec.Cmd) {
	cmd.WaitDelay = 2 * time.Second
	cmd.Cancel = func() error {
		if cmd.Process == nil {
			return nil
		}
		pid := cmd.Process.Pid
		if pid > 0 {
			_ = exec.Command("taskkill", "/T", "/F", "/PID", strconv.Itoa(pid)).Run()
		}
		return cmd.Process.Kill()
	}
}
