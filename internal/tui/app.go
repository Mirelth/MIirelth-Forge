package tui

import (
	"context"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/Mirelth/Mirelth-Forge/internal/config"
	"github.com/Mirelth/Mirelth-Forge/internal/mcpext"
	"github.com/Mirelth/Mirelth-Forge/internal/runtime"
	"github.com/Mirelth/Mirelth-Forge/internal/team"
	"github.com/Mirelth/Mirelth-Forge/internal/tools"
	synth "github.com/Mirelth/Mirelth-Synth/v8/synth/pkg"
)

type tuiMsg interface{}

type keyBatchMsg struct{ events []KeyEvent }
type resizeMsg struct{ w, h int }
type tickMsg struct{}
type introTickMsg struct{}
type streamTokenMsg struct{ text string }
type streamThoughtMsg struct{ text string }
type streamToolMsg struct{ kind, detail string }
type teamUpdateMsg struct{ snap team.BoardSnapshot }
type asyncReportDoneMsg struct {
	report string
	err    error
}
type turnDoneMsg struct {
	out *runtime.TurnOutput
	err error
}
type approvalReqMsg struct {
	prompt tools.ApprovalPrompt
	reply  chan tools.ApprovalChoice
}

// Run launches the zero-CGO full-screen terminal TUI powered by Mirelth-Synth v8.0.
func Run(ctx context.Context, cfg config.Config, initialPrompt string, initialImages []string, appVersion string, openSetup bool) int {
	inFD := int(os.Stdin.Fd())
	outFD := int(os.Stdout.Fd())

	msgCh := make(chan tuiMsg, 128)
	var eng *runtime.Engine

	confirmFn := func(req tools.ApprovalPrompt) tools.ApprovalChoice {
		reply := make(chan tools.ApprovalChoice, 1)
		select {
		case msgCh <- approvalReqMsg{prompt: req, reply: reply}:
		case <-ctx.Done():
			return tools.ChoiceNo
		}
		select {
		case choice := <-reply:
			return choice
		case <-ctx.Done():
			return tools.ChoiceNo
		}
	}

	var err error
	eng, err = runtime.NewEngine(ctx, cfg, runtime.EngineOptions{
		Confirm:           confirmFn,
		AllowUnconfigured: true,
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "启动失败：%v\n", err)
		return 1
	}
	defer eng.Close()

	restoreRaw, rawErr := EnableRaw(inFD, outFD)
	if rawErr != nil {
		// Fall back cleanly if terminal raw mode cannot be initialized.
		return runtime.RunInteractive(ctx, cfg, initialPrompt, initialImages)
	}

	cleanupTerm := func() {
		// Show cursor, disable mouse/bracketed paste, leave alt screen, restore raw mode.
		_, _ = os.Stdout.WriteString("\x1b[?25h\x1b[?1006l\x1b[?1000l\x1b[?2004l\x1b[?1049l")
		restoreRaw()
	}
	defer func() {
		cleanupTerm()
		if r := recover(); r != nil {
			panic(r)
		}
	}()

	// Enter alt screen + bracketed paste + SGR mouse wheel
	_, _ = os.Stdout.WriteString("\x1b[?1049h\x1b[?2004h\x1b[?1000h\x1b[?1006h")

	w, h := GetSize(outFD)
	m := NewModel(w, h)
	m.IntroActive = true
	m.IntroFrame = 0
	m.PendingImages = append(m.PendingImages, initialImages...)
	wantSetupOnStart := openSetup || config.NeedsOnboarding(eng.Cfg)
	if notice := mcpext.PendingProjectNotice(eng.Cfg); notice != "" {
		m.AppendEntry(RoleNotice, "", "[mcp] "+notice+"（可用 /mcp-trust 信任）")
	}
	if hnotice := tools.PendingHooksNotice(eng.Cfg); hnotice != "" {
		m.AppendEntry(RoleNotice, "", "[hooks] "+hnotice)
	}
	refreshBanner := func() {
		if eng.Cfg.Provider == "demo" || eng.Cfg.Provider == "mock" {
			m.Banner = &BannerCard{
				Title: "当前处于离线演示模式（DemoProvider）",
				Body:  "输入 /setup 或按 Ctrl+G 可配置服务商、API Key、接口地址、上下文长度与思考强度，立即接入真实模型。",
				Hint:  "esc to dismiss",
			}
		} else if warn := config.Warning(eng.Cfg); warn != "" {
			m.Banner = &BannerCard{
				Title: "尚未完成模型环境配置",
				Body:  warn + " 输入 /setup 或按 Ctrl+G 可直接交互填写。",
				Hint:  "esc to dismiss",
			}
		} else {
			m.Banner = nil
		}
	}
	refreshBanner()

	loopCtx, loopCancel := context.WithCancel(ctx)
	defer loopCancel()

	// Forward live subagent / team board updates directly into the TUI event loop
	if eng.TeamBoard != nil {
		eng.TeamBoard.SetOnUpdate(func(snap team.BoardSnapshot) {
			select {
			case msgCh <- teamUpdateMsg{snap: snap}:
			default:
			}
		})
		defer eng.TeamBoard.SetOnUpdate(nil)
	}

	// Startup splash animation driver (~630ms, skippable on any keypress)
	go func() {
		t := time.NewTicker(45 * time.Millisecond)
		defer t.Stop()
		for i := 0; i <= introMaxFrames; i++ {
			select {
			case <-loopCtx.Done():
				return
			case <-t.C:
				select {
				case msgCh <- introTickMsg{}:
				default:
				}
			}
		}
	}()

	// Keyboard reader goroutine
	go func() {
		buf := make([]byte, 4096)
		var leftover []byte
		for {
			n, rerr := os.Stdin.Read(buf)
			if n > 0 {
				combined := append(leftover, buf[:n]...)
				evs, rem := ParseKeys(combined)
				leftover = rem
				if len(evs) > 0 {
					select {
					case msgCh <- keyBatchMsg{events: evs}:
					case <-loopCtx.Done():
						return
					}
				}
			}
			if rerr != nil {
				return
			}
		}
	}()

	// Terminal resize watcher
	go WatchResize(loopCtx, outFD, func(nw, nh int) {
		select {
		case msgCh <- resizeMsg{w: nw, h: nh}:
		case <-loopCtx.Done():
		}
	})

	// Spinner ticker
	go func() {
		t := time.NewTicker(120 * time.Millisecond)
		defer t.Stop()
		for {
			select {
			case <-loopCtx.Done():
				return
			case <-t.C:
				select {
				case msgCh <- tickMsg{}:
				default:
				}
			}
		}
	}()

	var turnCancel context.CancelFunc
	startAsyncTeam := func(kind, prompt string) {
		m.AppendEntry(RoleUser, "", "/"+kind+" "+prompt)
		m.Streaming = true
		m.ShowTeamPanel = true
		m.ScrollOffset = 0
		m.StatusNote = ""
		var tctx context.Context
		tctx, turnCancel = context.WithCancel(loopCtx)
		go func() {
			var report string
			var rerr error
			if kind == "debate" {
				report, rerr = eng.RunDebate(tctx, prompt)
			} else {
				report, rerr = eng.RunTeam(tctx, prompt)
			}
			msgCh <- asyncReportDoneMsg{report: report, err: rerr}
		}()
	}

	startTurn := func(prompt string) {
		m.Input.PushHistory(prompt)
		m.AppendEntry(RoleUser, "", prompt)
		m.Streaming = true
		m.StreamAnswer = ""
		m.StreamThought = ""
		m.ScrollOffset = 0
		m.StatusNote = ""
		imgs := append([]string(nil), m.PendingImages...)
		m.PendingImages = nil

		var tctx context.Context
		tctx, turnCancel = context.WithCancel(loopCtx)
		go func() {
			out, terr := eng.RunTurn(tctx, prompt, imgs,
				func(tok string) { msgCh <- streamTokenMsg{text: tok} },
				func(th string) { msgCh <- streamThoughtMsg{text: th} },
				func(kind, detail string) { msgCh <- streamToolMsg{kind: kind, detail: detail} },
			)
			msgCh <- turnDoneMsg{out: out, err: terr}
		}()
	}

	renderFrame := func() {
		meta := HeaderMeta{
			Version:        appVersion,
			Provider:       eng.Cfg.Provider,
			BaseURL:        eng.Cfg.BaseURL,
			HasAPIKey:      eng.Cfg.APIKey != "",
			Model:          eng.Cfg.Model,
			ContextLength:  eng.Cfg.ContextLength,
			ThinkingEffort: eng.Cfg.ThinkingEffort,
			Mode:           eng.Cfg.Mode,
			Branch:         eng.Tree.CurrentBranch,
			Snapshots:      len(eng.Snapshots.List()),
			Cwd:            eng.Cfg.Cwd,
		}
		frame, _, _ := Render(m, meta)
		_, _ = os.Stdout.WriteString(frame)
	}

	finishIntro := func() {
		if !m.IntroActive {
			return
		}
		m.IntroActive = false
		m.IntroFrame = introMaxFrames
		if wantSetupOnStart && m.Setup == nil {
			m.Setup = NewSetupState(eng.Cfg, !openSetup)
			wantSetupOnStart = false
		}
	}

	if strings.TrimSpace(initialPrompt) != "" {
		m.IntroActive = false
		m.IntroFrame = introMaxFrames
		wantSetupOnStart = false
		startTurn(strings.TrimSpace(initialPrompt))
	}
	renderFrame()

	refreshComp := func() {
		kind, items := ComputeCompletions(eng.Cfg.Cwd, m.Input)
		m.SetCompletions(kind, items)
	}

	for {
		var rawMsg tuiMsg
		select {
		case <-ctx.Done():
			if turnCancel != nil {
				turnCancel()
			}
			return 0
		case rawMsg = <-msgCh:
		}

		needRender := true
		switch ev := rawMsg.(type) {
		case introTickMsg:
			if !m.IntroActive {
				needRender = false
			} else {
				m.IntroFrame++
				if m.IntroFrame >= introMaxFrames {
					finishIntro()
				}
			}
		case tickMsg:
			if !m.Streaming {
				needRender = false
			} else {
				m.SpinnerIdx++
			}
		case resizeMsg:
			m.Width, m.Height = ev.w, ev.h
		case streamTokenMsg:
			m.StreamAnswer += ev.text
		case streamThoughtMsg:
			m.StreamThought += ev.text
		case streamToolMsg:
			if ev.kind == "call" {
				m.AppendEntry(RoleTool, ev.detail, "")
			}
		case teamUpdateMsg:
			cp := ev.snap
			if len(cp.Workers) == 0 && cp.TeamID == "" {
				m.Team = nil
				m.ShowTeamPanel = false
			} else {
				m.Team = &cp
				if cp.Status == team.StatusRunning {
					m.ShowTeamPanel = true
				}
			}
		case asyncReportDoneMsg:
			if turnCancel != nil {
				turnCancel()
				turnCancel = nil
			}
			m.Streaming = false
			if ev.err != nil {
				m.AppendEntry(RoleError, "", ev.err.Error())
			} else if strings.TrimSpace(ev.report) != "" {
				m.AppendEntry(RoleAssistant, "", ev.report)
			}
		case approvalReqMsg:
			m.Modal = &ApprovalState{Prompt: ev.prompt, Reply: ev.reply}
		case turnDoneMsg:
			if turnCancel != nil {
				turnCancel()
				turnCancel = nil
			}
			m.Streaming = false
			if m.Modal != nil {
				m.Modal.Reply <- tools.ChoiceNo
				m.Modal = nil
			}
			thought := strings.TrimSpace(m.StreamThought)
			ans := m.StreamAnswer
			if ev.out != nil {
				if ans == "" {
					ans = ev.out.Answer
				}
				if thought == "" {
					thought = strings.TrimSpace(ev.out.Reasoning)
				}
			}
			if thought != "" {
				m.AppendEntry(RoleThought, "", thought)
			}
			if strings.TrimSpace(ans) != "" {
				m.AppendEntry(RoleAssistant, "", ans)
			}
			if ev.out != nil {
				for _, wmsg := range ev.out.Warnings {
					m.AppendEntry(RoleNotice, "", "[ref] "+wmsg)
				}
				if ev.out.SnapshotID > 0 {
					m.AppendEntry(RoleNotice, "", fmt.Sprintf("✓ 已建快照 #%d（/undo %d 可回滚文件与对话）", ev.out.SnapshotID, ev.out.SnapshotID))
				}
			}
			if ev.err != nil {
				m.AppendEntry(RoleError, "", ev.err.Error())
			}
			m.StreamAnswer = ""
			m.StreamThought = ""
		case keyBatchMsg:
			for _, k := range ev.events {
				if m.IntroActive {
					finishIntro()
					if m.Setup != nil {
						// Wizard just popped up; let the user see it before handling next key
						continue
					}
				}
				if handleKeyEvent(loopCtx, eng, m, k, &turnCancel, startTurn, startAsyncTeam, refreshComp, refreshBanner) {
					return 0
				}
			}
		}

		// Drain any queued messages cleanly before painting
		for len(msgCh) > 0 {
			next := <-msgCh
			switch nev := next.(type) {
			case streamTokenMsg:
				m.StreamAnswer += nev.text
				needRender = true
			case streamThoughtMsg:
				m.StreamThought += nev.text
				needRender = true
			case resizeMsg:
				m.Width, m.Height = nev.w, nev.h
				needRender = true
			default:
				// Re-queue non-coalescible events in order and render now
				select {
				case msgCh <- nev:
				default:
				}
				goto paint
			}
		}

	paint:
		if needRender {
			renderFrame()
		}
	}
}

func handleKeyEvent(
	ctx context.Context,
	eng *runtime.Engine,
	m *Model,
	k KeyEvent,
	turnCancel *context.CancelFunc,
	startTurn func(string),
	startAsyncTeam func(kind, prompt string),
	refreshComp func(),
	refreshBanner func(),
) bool {
	// 1. Approval modal has highest priority
	if m.Modal != nil {
		switch k.Kind {
		case KeyRune:
			switch strings.ToLower(string(k.Rune)) {
			case "y":
				m.Modal.Reply <- tools.ChoiceYes
				m.Modal = nil
			case "n":
				m.Modal.Reply <- tools.ChoiceNo
				m.Modal = nil
			case "a":
				m.Modal.Reply <- tools.ChoiceAlways
				m.Modal = nil
			case "s":
				m.Modal.Reply <- tools.ChoicePersist
				m.Modal = nil
			}
		case KeyEnter:
			m.Modal.Reply <- tools.ChoiceYes
			m.Modal = nil
		case KeyEsc, KeyCtrlC:
			m.Modal.Reply <- tools.ChoiceNo
			m.Modal = nil
		case KeyUp, KeyPgUp, KeyMouseWheelUp:
			if m.Modal.Scroll > 0 {
				m.Modal.Scroll--
			}
		case KeyDown, KeyPgDn, KeyMouseWheelDown:
			m.Modal.Scroll++
		}
		return false
	}

	// 1.5 Interactive Setup / Onboarding modal
	if m.Setup != nil {
		if k.Kind == KeyCtrlC {
			m.Setup = nil
			m.StatusNote = "已取消配置向导（随时输入 /setup 或按 Ctrl+G 重新打开）"
			return false
		}
		saved, closed := m.Setup.HandleKey(k, eng.Cfg.DataDir)
		if saved {
			nextCfg := m.Setup.BuildConfig(eng.Cfg)
			saveCred := m.Setup.SaveCredential
			if err := eng.ApplyConfig(nextCfg, true, saveCred); err != nil {
				m.Setup.ErrMsg = "应用配置失败：" + err.Error()
				return false
			}
			m.Setup = nil
			refreshBanner()
			m.StatusNote = fmt.Sprintf("已更新配置：%s / %s · %s · %s",
				eng.Cfg.Provider, eng.Cfg.Model, eng.Cfg.ThinkingEffort, config.FormatContextLength(eng.Cfg.ContextLength))
			m.AppendEntry(RoleNotice, "", fmt.Sprintf(
				"✓ 环境配置已生效并保存（服务商: %s · 模型: %s · 上下文: %s · 思考强度: %s）",
				eng.Cfg.Provider, eng.Cfg.Model, config.FormatContextLength(eng.Cfg.ContextLength), eng.Cfg.ThinkingEffort,
			))
			return false
		}
		if closed {
			m.Setup = nil
			m.StatusNote = "已跳过配置向导（输入 /setup 或按 Ctrl+G 可随时配置）"
		}
		return false
	}

	// 2. Global shortcuts
	switch k.Kind {
	case KeyCtrlC:
		if m.Streaming && *turnCancel != nil {
			(*turnCancel)()
			m.StatusNote = "正在中止当前推理..."
			return false
		}
		if m.Input.Len() > 0 {
			m.Input.Clear()
			m.CloseCompletions()
			m.StatusNote = "已清空输入（再按 Ctrl+C 退出）"
			m.LastCtrlC = time.Now()
			return false
		}
		if time.Since(m.LastCtrlC) < 1500*time.Millisecond {
			_ = eng.Tree.Save(eng.Cfg.DataDir)
			return true
		}
		m.LastCtrlC = time.Now()
		m.StatusNote = "再按一次 Ctrl+C 退出"
		return false
	case KeyCtrlD:
		if m.Input.Len() == 0 && !m.Streaming {
			_ = eng.Tree.Save(eng.Cfg.DataDir)
			return true
		}
		return false
	case KeyCtrlG:
		if !m.Streaming {
			m.CloseCompletions()
			m.Setup = NewSetupState(eng.Cfg, false)
		}
		return false
	case KeyCtrlL:
		m.ClearTranscript()
		m.StatusNote = "已清屏（会话树保留）"
		return false
	case KeyCtrlT:
		m.ToggleThoughts()
		return false
	case KeyCtrlP:
		togglePlanBuild(eng, m)
		return false
	case KeyPgUp, KeyMouseWheelUp:
		m.ScrollBy(5)
		return false
	case KeyPgDn, KeyMouseWheelDown:
		m.ScrollBy(-5)
		return false
	case KeyEsc:
		if m.CompOpen {
			m.CloseCompletions()
			return false
		}
		if m.Streaming && *turnCancel != nil {
			(*turnCancel)()
			m.StatusNote = "已发送中止信号"
			return false
		}
		if m.ShowTeamPanel {
			m.ShowTeamPanel = false
			return false
		}
		if m.Banner != nil {
			m.Banner = nil
			return false
		}
		return false
	}

	// 3. Completion popup navigation
	if m.CompOpen {
		switch k.Kind {
		case KeyUp:
			m.CycleCompletion(-1)
			return false
		case KeyDown:
			m.CycleCompletion(1)
			return false
		case KeyTab:
			if len(m.CompItems) == 1 {
				m.AcceptCompletion()
			} else {
				m.CycleCompletion(1)
			}
			return false
		case KeyShiftTab:
			m.CycleCompletion(-1)
			return false
		case KeyEnter:
			m.AcceptCompletion()
			return false
		}
	}

	if k.Kind == KeyShiftTab {
		togglePlanBuild(eng, m)
		return false
	}

	if k.Kind == KeyTab {
		refreshComp()
		if len(m.CompItems) == 1 {
			m.AcceptCompletion()
		}
		return false
	}

	// 4. Input editing & submit
	if m.Streaming {
		return false
	}

	switch k.Kind {
	case KeyEnter:
		line := strings.TrimSpace(m.Input.Text())
		m.Input.Clear()
		m.CloseCompletions()
		if line == "" {
			return false
		}
		if strings.HasPrefix(line, "/") {
			m.Input.PushHistory(line)
			firstCmd := strings.ToLower(strings.Fields(line)[0])
			if firstCmd == "/clear" {
				m.ClearTranscript()
				m.StatusNote = "已清空屏幕显示"
				return false
			}
			if firstCmd == "/setup" || firstCmd == "/config" {
				m.Setup = NewSetupState(eng.Cfg, false)
				return false
			}
			if firstCmd == "/team" || firstCmd == "/swarm" {
				fields := strings.Fields(line)
				if len(fields) >= 2 && !strings.EqualFold(fields[1], "board") && !strings.EqualFold(fields[1], "status") && !strings.EqualFold(fields[1], "clear") && !strings.EqualFold(fields[1], "apply") {
					goal := strings.TrimSpace(strings.TrimPrefix(line, fields[0]))
					startAsyncTeam("team", goal)
					return false
				}
			}
			if firstCmd == "/debate" {
				fields := strings.Fields(line)
				if len(fields) >= 2 {
					topic := strings.TrimSpace(strings.TrimPrefix(line, fields[0]))
					startAsyncTeam("debate", topic)
					return false
				}
			}
			out, quit := runtime.ExecuteSlash(ctx, eng, line, &m.PendingImages)
			if quit {
				return true
			}
			refreshBanner()
			if out != "" {
				m.AppendEntry(RoleNotice, "", out)
			}
			return false
		}
		startTurn(line)
		return false
	case KeyRune:
		if k.Rune == '?' && m.Input.Len() == 0 && !m.CompOpen {
			m.AppendEntry(RoleNotice, "",
				"快捷键速查：Ctrl+G 打开环境配置向导 · Shift+Tab / Ctrl+P 切换 Plan/Build · Tab 补全(@文件 /命令) · Ctrl+T 展开思考 · PgUp/Dn 滚动 · Esc 关闭弹窗/中止 · Ctrl+C×2 退出")
			return false
		}
		m.StatusNote = ""
		m.Input.Insert(k.Rune)
		refreshComp()
	case KeyPaste:
		m.StatusNote = ""
		m.Input.InsertString(strings.ReplaceAll(k.Text, "\n", " "))
		refreshComp()
	case KeyBackspace:
		m.Input.Backspace()
		refreshComp()
	case KeyDelete:
		m.Input.Delete()
		refreshComp()
	case KeyLeft:
		m.Input.MoveLeft()
	case KeyRight:
		m.Input.MoveRight()
	case KeyHome, KeyCtrlA:
		m.Input.MoveHome()
	case KeyEnd, KeyCtrlE:
		if m.ScrollOffset > 0 {
			m.ScrollOffset = 0
		} else {
			m.Input.MoveEnd()
		}
	case KeyCtrlK:
		m.Input.KillToEnd()
		refreshComp()
	case KeyCtrlU:
		m.Input.KillToStart()
		refreshComp()
	case KeyCtrlW:
		m.Input.KillWordBack()
		refreshComp()
	case KeyUp:
		m.Input.HistoryPrev()
		m.CloseCompletions()
	case KeyDown:
		m.Input.HistoryNext()
		m.CloseCompletions()
	}
	return false
}

func togglePlanBuild(eng *runtime.Engine, m *Model) {
	if eng.Cfg.Mode == config.ModePlan {
		eng.Cfg.Mode = config.ModeBuild
		m.StatusNote = "已切换到 Build 模式"
	} else {
		eng.Cfg.Mode = config.ModePlan
		m.StatusNote = "已切换到 Plan（只读规划）模式"
	}
	_ = eng.RebuildAgent()
}

// SynthVersion exposes Synth runtime version string cleanly.
func SynthVersion() string { return synth.Version }
