package diff

import (
	"fmt"
	"strings"
)

type opKind int

const (
	opEq opKind = iota
	opDel
	opAdd
)

type lineOp struct {
	kind opKind
	line string
}

func splitLines(s string) []string {
	if s == "" {
		return nil
	}
	s = strings.ReplaceAll(s, "\r\n", "\n")
	lines := strings.Split(s, "\n")
	if len(lines) > 0 && lines[len(lines)-1] == "" {
		lines = lines[:len(lines)-1]
	}
	return lines
}

// Unified generates a unified diff between oldText and newText.
func Unified(relPath, oldText, newText string, contextLines int) string {
	a := splitLines(oldText)
	b := splitLines(newText)
	if len(a) == 0 && len(b) == 0 {
		return ""
	}
	// Guard memory for huge files
	if len(a)*len(b) > 4_000_000 {
		return fmt.Sprintf("--- a/%s\n+++ b/%s\n@@ -1,%d +1,%d @@\n (文件较大，省略逐行 diff：-%d 行 / +%d 行)\n",
			relPath, relPath, len(a), len(b), len(a), len(b))
	}

	m, n := len(a), len(b)
	dp := make([][]int, m+1)
	for i := range dp {
		dp[i] = make([]int, n+1)
	}
	for i := m - 1; i >= 0; i-- {
		for j := n - 1; j >= 0; j-- {
			if a[i] == b[j] {
				dp[i][j] = dp[i+1][j+1] + 1
			} else if dp[i+1][j] >= dp[i][j+1] {
				dp[i][j] = dp[i+1][j]
			} else {
				dp[i][j] = dp[i][j+1]
			}
		}
	}

	var ops []lineOp
	i, j := 0, 0
	hasChange := false
	for i < m && j < n {
		if a[i] == b[j] {
			ops = append(ops, lineOp{opEq, a[i]})
			i++
			j++
		} else if dp[i+1][j] >= dp[i][j+1] {
			ops = append(ops, lineOp{opDel, a[i]})
			hasChange = true
			i++
		} else {
			ops = append(ops, lineOp{opAdd, b[j]})
			hasChange = true
			j++
		}
	}
	for i < m {
		ops = append(ops, lineOp{opDel, a[i]})
		hasChange = true
		i++
	}
	for j < n {
		ops = append(ops, lineOp{opAdd, b[j]})
		hasChange = true
		j++
	}
	if !hasChange {
		return ""
	}

	if contextLines < 0 {
		contextLines = 3
	}
	include := make([]bool, len(ops))
	for idx, op := range ops {
		if op.kind != opEq {
			start := idx - contextLines
			if start < 0 {
				start = 0
			}
			end := idx + contextLines
			if end >= len(ops) {
				end = len(ops) - 1
			}
			for k := start; k <= end; k++ {
				include[k] = true
			}
		}
	}

	var sb strings.Builder
	sb.WriteString(fmt.Sprintf("--- a/%s\n+++ b/%s\n", relPath, relPath))

	idx := 0
	oldLine, newLine := 1, 1
	for idx < len(ops) {
		if !include[idx] {
			if ops[idx].kind == opEq || ops[idx].kind == opDel {
				oldLine++
			}
			if ops[idx].kind == opEq || ops[idx].kind == opAdd {
				newLine++
			}
			idx++
			continue
		}
		hOldStart, hNewStart := oldLine, newLine
		hOldCount, hNewCount := 0, 0
		var body strings.Builder
		for idx < len(ops) && include[idx] {
			op := ops[idx]
			switch op.kind {
			case opEq:
				body.WriteString(" " + op.line + "\n")
				oldLine++
				newLine++
				hOldCount++
				hNewCount++
			case opDel:
				body.WriteString("-" + op.line + "\n")
				oldLine++
				hOldCount++
			case opAdd:
				body.WriteString("+" + op.line + "\n")
				newLine++
				hNewCount++
			}
			idx++
		}
		sb.WriteString(fmt.Sprintf("@@ -%d,%d +%d,%d @@\n", hOldStart, hOldCount, hNewStart, hNewCount))
		sb.WriteString(body.String())
	}
	return sb.String()
}

func Stats(unified string) (added, removed int) {
	for _, line := range strings.Split(unified, "\n") {
		if strings.HasPrefix(line, "+++") || strings.HasPrefix(line, "---") {
			continue
		}
		if strings.HasPrefix(line, "+") {
			added++
		} else if strings.HasPrefix(line, "-") {
			removed++
		}
	}
	return added, removed
}

func Colorize(unified string) string {
	if unified == "" {
		return ""
	}
	const (
		reset = "\x1b[0m"
		bold  = "\x1b[1m"
		red   = "\x1b[31m"
		green = "\x1b[32m"
		cyan  = "\x1b[36m"
		gray  = "\x1b[90m"
	)
	lines := strings.Split(strings.TrimRight(unified, "\n"), "\n")
	out := make([]string, 0, len(lines))
	for _, line := range lines {
		switch {
		case strings.HasPrefix(line, "--- ") || strings.HasPrefix(line, "+++ "):
			out = append(out, bold+line+reset)
		case strings.HasPrefix(line, "@@ "):
			out = append(out, cyan+line+reset)
		case strings.HasPrefix(line, "+"):
			out = append(out, green+line+reset)
		case strings.HasPrefix(line, "-"):
			out = append(out, red+line+reset)
		default:
			out = append(out, gray+line+reset)
		}
	}
	return strings.Join(out, "\n")
}
