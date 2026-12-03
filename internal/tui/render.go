package tui

import (
	"fmt"
	"path/filepath"
	"strings"

	"github.com/Mirelth/Mirelth-Forge/internal/config"
	"github.com/Mirelth/Mirelth-Forge/internal/team"
	"time"
)

var spinnerFrames = []string{"⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"}

// Render renders a complete synchronized full-screen terminal frame along with
// the 1-based cursor coordinates (row, col) in the prompt input box.
func Render(m *Model, meta HeaderMeta) (string, int, int) {
	w := m.Width
	h := m.Height
	if w < 40 {
		w = 40
	}
	if h < 12 {
		h = 12
	}

	// 1. Bottom fixed area (optional modal/popup + optional live team panel + images + prompt + status bar)
	var bottomLines []string
	if m.Modal != nil {
		bottomLines = append(bottomLines, renderApprovalBox(m, w, max(6, h/2))...)
	} else if m.Setup != nil {
		bottomLines = append(bottomLines, renderSetupModal(m.Setup, w)...)
	} else if m.CompOpen && len(m.CompItems) > 0 {
		bottomLines = append(bottomLines, renderCompletionPopup(m, w)...)
	} else if m.Team != nil && len(m.Team.Workers) > 0 && (m.Team.Status == team.StatusRunning || m.ShowTeamPanel) {
		bottomLines = append(bottomLines, renderTeamPanel(*m.Team, m.SpinnerIdx, w)...)
	}
	if len(m.PendingImages) > 0 {
		names := make([]string, 0, len(m.PendingImages))
		for _, p := range m.PendingImages {
			names = append(names, filepath.Base(p))
		}
		imgLine := fmt.Sprintf(" \x1b[35m🖼 待发送图片 (%d):\x1b[0m %s", len(names), strings.Join(names, ", "))
		bottomLines = append(bottomLines, TruncateVisual(imgLine, w))
	}

	rule := "\x1b[38;2;68;74;86m" + strings.Repeat("─", w) + "\x1b[0m"
	bottomLines = append(bottomLines, rule)

	// agy-inspired clean prompt line: "> " + user input (or subtle placeholder when empty)
	promptPrefix := "> "
	promptPrefixStyled := "\x1b[1;38;2;92;156;255m> \x1b[0m"
	prefixW := DisplayWidth(promptPrefix)
	availInputW := max(8, w-prefixW-1)
	visInput, cursorRelCol := sliceVisibleInput(m.Input.Text(), m.Input.Cursor(), availInputW)
	inputLine := promptPrefixStyled + visInput
	if m.Input.Len() == 0 && !m.Streaming && m.Setup == nil && m.Modal == nil {
		placeholder := fmt.Sprintf("%s 模式：输入问题、@文件 或 /setup 配置环境（Shift+Tab 切换模式）", strings.ToUpper(string(meta.Mode)))
		if meta.Mode == config.ModePlan {
			placeholder = "PLAN 只读规划模式：分析与制定方案，拦截写入（Shift+Tab 切回 Build）"
		}
		inputLine = promptPrefixStyled + "\x1b[38;2;104;112;128m" + TruncateVisual(placeholder, availInputW) + "\x1b[0m"
	}
	inputRowIdxFromBottom := 2 // bottom rule + footer line are below inputLine
	bottomLines = append(bottomLines, TruncateVisual(inputLine, w))
	bottomLines = append(bottomLines, rule)

	// Bottom status bar (left shortcuts / streaming spinner; right mode · model · thinking · ctx)
	leftStatus := " \x1b[38;2;120;128;145m? 快捷键 · /setup 配置环境 · Tab 补全\x1b[0m"
	if m.StatusNote != "" {
		leftStatus = fmt.Sprintf(" \x1b[38;2;92;156;255m%s\x1b[0m", m.StatusNote)
	}
	if m.Streaming {
		sp := spinnerFrames[m.SpinnerIdx%len(spinnerFrames)]
		leftStatus = fmt.Sprintf(" \x1b[38;2;92;156;255m%s\x1b[0m \x1b[38;2;190;198;212mSynth 推理/工具执行中...\x1b[0m \x1b[90m(Esc 中止 · Ctrl+T 思考)\x1b[0m", sp)
	} else if m.Setup != nil {
		leftStatus = " \x1b[38;2;255;162;54m配置向导中\x1b[0m \x1b[90m(↑/↓ 选择 · ←/→ 切换 · Enter 保存 · Esc 取消)\x1b[0m"
	}

	modeColor := "\x1b[1;38;2;255;156;54m" // warm amber for build (like agy's "auto")
	if meta.Mode == config.ModePlan {
		modeColor = "\x1b[1;38;2;64;214;178m" // mint cyan for plan
	}
	thinking := meta.ThinkingEffort
	if thinking == "" {
		thinking = config.ThinkingMedium
	}
	ctxLabel := config.FormatContextLength(meta.ContextLength)
	rightStatus := fmt.Sprintf("%s%s\x1b[0m \x1b[90m·\x1b[0m \x1b[38;2;185;193;208m%s\x1b[0m \x1b[90m·\x1b[0m \x1b[38;2;140;148;164m%s · %s\x1b[0m ",
		modeColor, meta.Mode, meta.Model, thinking, ctxLabel)

	footer := joinLeftRight(leftStatus, rightStatus, w)
	bottomLines = append(bottomLines, footer)

	// 2. Main transcript viewport (starts with Hero Logo Banner like agy!)
	bodyHeight := max(1, h-len(bottomLines))
	bodyLines := buildTranscriptLines(m, meta, max(20, w-2))

	total := len(bodyLines)
	maxScroll := max(0, total-bodyHeight)
	if m.ScrollOffset > maxScroll {
		m.ScrollOffset = maxScroll
	}
	end := total - m.ScrollOffset
	if end < 0 {
		end = 0
	}
	start := max(0, end-bodyHeight)
	visible := make([]string, 0, bodyHeight)
	for _, l := range bodyLines[start:end] {
		visible = append(visible, " "+TruncateVisual(l, w-1))
	}
	if m.ScrollOffset > 0 && len(visible) > 0 {
		ind := fmt.Sprintf("\x1b[43;30m ↓ 还有 %d 行（End / PgDn 回到最新） \x1b[0m", m.ScrollOffset)
		visible[len(visible)-1] = " " + TruncateVisual(ind, w-1)
	}
	for len(visible) < bodyHeight {
		visible = append(visible, "")
	}

	// 3. Assemble full frame
	var allLines []string
	allLines = append(allLines, visible...)
	allLines = append(allLines, bottomLines...)

	if len(allLines) > h {
		allLines = allLines[:h]
	}

	var frame strings.Builder
	frame.WriteString("\x1b[?2026h\x1b[H")
	for i, line := range allLines {
		frame.WriteString(line)
		frame.WriteString("\x1b[K")
		if i < len(allLines)-1 {
			frame.WriteString("\r\n")
		}
	}
	cursorRow := len(allLines) - inputRowIdxFromBottom
	cursorCol := prefixW + cursorRelCol + 1
	if cursorCol > w {
		cursorCol = w
	}
	if cursorRow < 1 {
		cursorRow = 1
	}
	if m.Setup != nil || m.Modal != nil || m.IntroActive {
		// Hide text cursor while modal/wizard/intro splash is active
		frame.WriteString("\x1b[?25l\x1b[?2026l")
	} else {
		frame.WriteString(fmt.Sprintf("\x1b[%d;%dH\x1b[?25h\x1b[?2026l", cursorRow, cursorCol))
	}
	return frame.String(), cursorRow, cursorCol
}

func joinLeftRight(left, right string, width int) string {
	lw := DisplayWidth(StripANSI(left))
	rw := DisplayWidth(StripANSI(right))
	if lw+rw+1 >= width {
		// Preserve right status badge when terminal is narrow
		availLeft := max(0, width-rw-1)
		if availLeft == 0 {
			return TruncateVisual(right, width)
		}
		tLeft := TruncateVisual(left, availLeft)
		pad := max(1, width-DisplayWidth(StripANSI(tLeft))-rw)
		return tLeft + strings.Repeat(" ", pad) + right
	}
	return left + strings.Repeat(" ", width-lw-rw) + right
}

func buildTranscriptLines(m *Model, meta HeaderMeta, contentW int) []string {
	var lines []string

	// Top hero banner (TrueColor pixel logo + metadata, animated on startup)
	lines = append(lines, "")
	lines = append(lines, renderHeroBanner(meta, contentW, m.IntroFrame, m.IntroActive)...)
	lines = append(lines, "")

	// Optional agy-style left-accented announcement / onboarding tip card
	if m.Banner != nil && !m.IntroActive {
		accent := "\x1b[38;2;255;140;46m┃\x1b[0m "
		lines = append(lines, accent+"\x1b[1;37m"+m.Banner.Title+"\x1b[0m")
		for _, bl := range WrapText(m.Banner.Body, max(20, contentW-4)) {
			lines = append(lines, accent+"\x1b[38;2;205;212;224m"+bl+"\x1b[0m")
		}
		if m.Banner.Hint != "" {
			lines = append(lines, accent+"\x1b[90m"+m.Banner.Hint+"\x1b[0m")
		}
		lines = append(lines, "")
	}

	for _, e := range m.Entries {
		switch e.Role {
		case RoleUser:
			lines = append(lines, "")
			for i, l := range WrapText(e.Body, max(10, contentW-4)) {
				if i == 0 {
					lines = append(lines, "\x1b[1;38;2;92;156;255m> \x1b[0m\x1b[1;38;2;120;175;255m"+l+"\x1b[0m")
				} else {
					lines = append(lines, "  \x1b[1;38;2;120;175;255m"+l+"\x1b[0m")
				}
			}
		case RoleThought:
			if strings.TrimSpace(e.Body) == "" {
				continue
			}
			rawLines := strings.Split(strings.TrimRight(e.Body, "\n"), "\n")
			if !m.ShowThoughts {
				lines = append(lines, fmt.Sprintf("\x1b[90m  └ ▸ 思考过程（%d 行，按 Ctrl+T 展开）\x1b[0m", len(rawLines)))
			} else {
				lines = append(lines, "\x1b[90m  └ ▾ 思考过程：\x1b[0m")
				for _, l := range WrapText(e.Body, max(10, contentW-6)) {
					lines = append(lines, "\x1b[90m    │ "+l+"\x1b[0m")
				}
			}
		case RoleTool:
			tag := "\x1b[38;2;64;214;178m  ⚙ " + e.Title + "\x1b[0m"
			if e.Body != "" {
				tag += " \x1b[90m" + e.Body + "\x1b[0m"
			}
			lines = append(lines, WrapText(tag, contentW)...)
		case RoleAssistant:
			lines = append(lines, RenderMarkdown(e.Body, contentW)...)
		case RoleNotice, RoleSystem:
			for i, l := range WrapText(e.Body, max(16, contentW-4)) {
				prefix := "  "
				if i == 0 {
					prefix = "\x1b[90m  └ \x1b[0m"
				}
				lines = append(lines, prefix+"\x1b[38;2;165;173;188m"+l+"\x1b[0m")
			}
		case RoleError:
			for _, l := range WrapText("\x1b[31m  ✗ "+e.Body+"\x1b[0m", contentW) {
				lines = append(lines, l)
			}
		}
	}

	if m.Streaming {
		if m.StreamThought != "" {
			tLines := strings.Split(strings.TrimRight(m.StreamThought, "\n"), "\n")
			if !m.ShowThoughts {
				lines = append(lines, fmt.Sprintf("\x1b[90m  └ ▸ 正在思考（%d 行，Ctrl+T 展开）\x1b[0m", len(tLines)))
			} else {
				for _, l := range WrapText(m.StreamThought, max(10, contentW-6)) {
					lines = append(lines, "\x1b[90m    │ "+l+"\x1b[0m")
				}
			}
		}
		if m.StreamAnswer != "" {
			lines = append(lines, RenderMarkdown(m.StreamAnswer, contentW)...)
		} else {
			sp := spinnerFrames[m.SpinnerIdx%len(spinnerFrames)]
			lines = append(lines, fmt.Sprintf("\x1b[38;2;92;156;255m  %s\x1b[0m \x1b[90m等待模型响应...\x1b[0m", sp))
		}
	}
	return lines
}

func renderCompletionPopup(m *Model, w int) []string {
	var out []string
	header := "\x1b[90m┌─ 自动补全（↑/↓ 选择 · Tab 切换 · Enter/Space 确认 · Esc 关闭）\x1b[0m"
	out = append(out, TruncateVisual(header, w))
	maxItems := min(len(m.CompItems), 8)
	for i := 0; i < maxItems; i++ {
		it := m.CompItems[i]
		marker := "  "
		styleStart, styleEnd := "\x1b[37m", "\x1b[0m"
		if i == m.CompIdx {
			marker = "\x1b[38;2;92;156;255m▸ \x1b[0m"
			styleStart, styleEnd = "\x1b[1;38;2;92;156;255m", "\x1b[0m"
		}
		line := fmt.Sprintf("\x1b[90m│ \x1b[0m%s%s%-22s%s \x1b[90m%s\x1b[0m",
			marker, styleStart, it.Label, styleEnd, it.Detail)
		out = append(out, TruncateVisual(line, w))
	}
	return out
}

func renderTeamPanel(snap team.BoardSnapshot, spinnerIdx int, w int) []string {
	cardW := max(44, w-2)
	innerW := cardW - 4
	border := "\x1b[38;2;64;214;178m"
	dim := "\x1b[90m"
	reset := "\x1b[0m"

	kindLabel := "子代理团队"
	switch snap.Kind {
	case "subagents":
		kindLabel = "并行子代理"
	case "debate":
		kindLabel = "多代理辩论"
	}
	headerText := fmt.Sprintf(" %s · %d/%d 完成 · %s ", kindLabel, snap.DoneCount(), len(snap.Workers), snap.Goal)
	headerVis := TruncateVisual(headerText, max(16, cardW-6))
	topFill := max(1, cardW-3-DisplayWidth(headerVis))

	var out []string
	out = append(out, " "+border+"╭─\x1b[1;38;2;64;214;178m"+headerVis+reset+border+strings.Repeat("─", topFill)+"╮"+reset)

	maxWorkers := min(len(snap.Workers), 6)
	for i := 0; i < maxWorkers; i++ {
		wk := snap.Workers[i]
		icon := "\x1b[90m○\x1b[0m"
		switch wk.Status {
		case team.StatusRunning:
			icon = "\x1b[38;2;92;156;255m" + spinnerFrames[spinnerIdx%len(spinnerFrames)] + "\x1b[0m"
		case team.StatusCompleted:
			icon = "\x1b[32m✓\x1b[0m"
		case team.StatusFailed:
			icon = "\x1b[31m✗\x1b[0m"
		case team.StatusCancelled:
			icon = "\x1b[90m⊘\x1b[0m"
		}
		roleBadge := wk.Role
		if !wk.ReadOnly && wk.WorktreePath != "" {
			roleBadge += "·wt"
		}
		durStr := ""
		if wk.Duration > 0 {
			durStr = fmt.Sprintf("%.1fs", wk.Duration.Seconds())
		} else if wk.Status == team.StatusRunning && !wk.StartedAt.IsZero() {
			durStr = fmt.Sprintf("%.1fs…", time.Since(wk.StartedAt).Seconds())
		}
		detail := wk.Summary
		if detail == "" && wk.Error != "" {
			detail = "\x1b[31m" + wk.Error + "\x1b[0m"
		}
		if detail == "" {
			detail = wk.Task
		}
		line := fmt.Sprintf("%s \x1b[1;37m%-13s\x1b[0m \x1b[38;2;255;162;54m[%-10s]\x1b[0m \x1b[90m%-12s %-6s\x1b[0m %s",
			icon, wk.Name, roleBadge, wk.Model, durStr, detail)
		vis := TruncateVisual(line, innerW)
		pad := max(0, innerW-DisplayWidth(StripANSI(vis)))
		out = append(out, " "+border+"│ "+reset+vis+strings.Repeat(" ", pad)+border+" │"+reset)
	}

	hint := " /team board 查看完整消息板 · Esc 隐藏面板 "
	if snap.Status == team.StatusRunning {
		hint = " 并行调度中 · Esc 中止 · /team board 查看消息板 "
	}
	botFill := max(1, cardW-3-DisplayWidth(hint))
	if botFill <= 1 {
		out = append(out, " "+border+"╰"+strings.Repeat("─", cardW-2)+"╯"+reset)
	} else {
		out = append(out, " "+border+"╰─"+dim+hint+reset+border+strings.Repeat("─", botFill)+"╯"+reset)
	}
	return out
}

func renderApprovalBox(m *Model, w int, maxRows int) []string {
	req := m.Modal.Prompt
	innerW := max(20, w-4)
	var out []string
	out = append(out, TruncateVisual(fmt.Sprintf("\x1b[33;1m┌─ ⚠ 需要授权：%s %s \x1b[0m", req.ToolName, req.Detail), w))

	if req.Preview != "" {
		previewLines := strings.Split(strings.ReplaceAll(req.Preview, "\r\n", "\n"), "\n")
		avail := max(3, maxRows-3)
		start := m.Modal.Scroll
		if start > max(0, len(previewLines)-avail) {
			start = max(0, len(previewLines)-avail)
			m.Modal.Scroll = start
		}
		end := min(len(previewLines), start+avail)
		for _, pl := range previewLines[start:end] {
			out = append(out, TruncateVisual("\x1b[33m│ \x1b[0m"+TruncateVisual(pl, innerW), w))
		}
		if len(previewLines) > avail {
			out = append(out, TruncateVisual(fmt.Sprintf("\x1b[33m│ \x1b[90m(显示 %d-%d / 共 %d 行，↑/↓ 滚动预览)\x1b[0m", start+1, end, len(previewLines)), w))
		}
	}

	ruleHint := "a 本次不记忆"
	saveHint := ""
	if req.Rule != nil {
		ruleHint = fmt.Sprintf("a 本会话允许 %s", req.Rule.Label)
		saveHint = "  [s] 持久化"
	}
	actions := fmt.Sprintf("\x1b[33m└─ [y] 允许  [n] 拒绝  [%s]%s  [Esc] 取消\x1b[0m", ruleHint, saveHint)
	out = append(out, TruncateVisual(actions, w))
	return out
}

func sliceVisibleInput(text string, cursorRune int, maxCols int) (string, int) {
	rs := []rune(text)
	if cursorRune < 0 {
		cursorRune = 0
	}
	if cursorRune > len(rs) {
		cursorRune = len(rs)
	}
	// Walk backwards from cursor to determine left-most visible rune index.
	start := cursorRune
	wLeft := 0
	for start > 0 {
		rw := RuneWidth(rs[start-1])
		if wLeft+rw > maxCols-2 {
			break
		}
		wLeft += rw
		start--
	}
	var vis strings.Builder
	totalW := 0
	for i := start; i < len(rs); i++ {
		rw := RuneWidth(rs[i])
		if totalW+rw > maxCols {
			break
		}
		vis.WriteRune(rs[i])
		totalW += rw
	}
	return vis.String(), wLeft
}
