package tui

import (
	"fmt"
	"strings"

	"github.com/Mirelth/Mirelth-Forge/internal/config"
)

const introMaxFrames = 14

// 6x9 pixel grid for the Forge emblem ("F" anvil + glowing forge spark).
// Each '#' renders as two full-block cells ("██") in 24-bit TrueColor gradient.
var forgeLogoGrid = []string{
	"  #######",
	" ########",
	" ###     ",
	" ####### ",
	" ###   ##",
	" ###     ",
}

type rgb struct{ r, g, b int }

func lerpRGB(a, b rgb, t float64) rgb {
	if t < 0 {
		t = 0
	}
	if t > 1 {
		t = 1
	}
	return rgb{
		r: int(float64(a.r) + float64(b.r-a.r)*t),
		g: int(float64(a.g) + float64(b.g-a.g)*t),
		b: int(float64(a.b) + float64(b.b-a.b)*t),
	}
}

// logoColor computes a smooth warm-forge-to-electric-blue TrueColor gradient
// across the emblem, with an optional diagonal shimmer pulse during startup.
func logoColor(row, col, frame int, active bool) rgb {
	// 4-stop vertical+horizontal palette: forge gold -> coral -> mint cyan -> electric blue
	stops := []rgb{
		{255, 162, 54},  // amber gold
		{255, 96, 118},  // coral rose
		{64, 214, 178},  // forge teal
		{79, 146, 255},  // electric blue
	}
	t := (float64(row)*0.75 + float64(col)*0.28) / 6.2
	if t < 0 {
		t = 0
	}
	if t > 1 {
		t = 1
	}
	scaled := t * float64(len(stops)-1)
	idx := int(scaled)
	if idx >= len(stops)-1 {
		idx = len(stops) - 2
	}
	base := lerpRGB(stops[idx], stops[idx+1], scaled-float64(idx))

	if active && frame >= 6 {
		// Diagonal highlight sweep across frames 6..13
		diag := row + col
		wavePos := (frame - 6) * 2
		dist := diag - wavePos
		if dist < 0 {
			dist = -dist
		}
		if dist <= 1 {
			boost := 0.55
			if dist == 1 {
				boost = 0.25
			}
			base = lerpRGB(base, rgb{255, 255, 255}, boost)
		}
	}
	return base
}

// renderHeroBanner builds the agy-inspired top hero header: a 6-row TrueColor
// pixel emblem on the left paired with concise environment metadata on the right.
func renderHeroBanner(meta HeaderMeta, width int, frame int, animating bool) []string {
	ver := meta.Version
	if ver == "" {
		ver = "0.3.0"
	}
	thinking := meta.ThinkingEffort
	if thinking == "" {
		thinking = config.ThinkingMedium
	}
	ctxLabel := config.FormatContextLength(meta.ContextLength)

	endpointLine := meta.BaseURL
	if meta.Provider == "demo" || meta.Provider == "mock" {
		endpointLine = "Demo 离线演示模式 · 输入 /setup 配置真实模型"
	} else if endpointLine == "" {
		endpointLine = "默认接口地址"
	} else if !meta.HasAPIKey && meta.Provider != "ollama" {
		endpointLine = endpointLine + " (未配置 API Key)"
	}

	cwdDisp := strings.ReplaceAll(meta.Cwd, `\`, `/`)
	maxMetaW := max(24, width-26)
	if DisplayWidth(cwdDisp) > maxMetaW {
		rs := []rune(cwdDisp)
		if len(rs) > maxMetaW-2 {
			cwdDisp = "…" + string(rs[len(rs)-(maxMetaW-2):])
		}
	}

	infoLines := []string{
		fmt.Sprintf("\x1b[1;38;2;92;156;255mForge CLI %s\x1b[0m \x1b[38;2;120;128;145m· Mirelth-Synth v8.0\x1b[0m", ver),
		fmt.Sprintf("\x1b[38;2;175;182;196m%s · %s\x1b[0m", meta.Provider, endpointLine),
		fmt.Sprintf("\x1b[38;2;215;222;235m%s\x1b[0m \x1b[38;2;140;148;164m(thinking: %s · ctx: %s)\x1b[0m", meta.Model, thinking, ctxLabel),
		fmt.Sprintf("\x1b[38;2;125;133;148m%s  [⎇ %s · ◆ %d]\x1b[0m", cwdDisp, meta.Branch, meta.Snapshots),
	}

	out := make([]string, 0, len(forgeLogoGrid)+1)
	for r, rowStr := range forgeLogoGrid {
		var lb strings.Builder
		for c, ch := range rowStr {
			if ch != '#' {
				lb.WriteString("  ")
				continue
			}
			// Reveal animation during frames 0..6
			if animating && frame < 7 {
				revealDiag := r + c/2
				if revealDiag > frame+1 {
					lb.WriteString("  ")
					continue
				}
			}
			col := logoColor(r, c, frame, animating)
			fmt.Fprintf(&lb, "\x1b[38;2;%d;%d;%dm██\x1b[0m", col.r, col.g, col.b)
		}

		// Right-hand metadata aligned with rows 0..3
		metaText := ""
		if r < len(infoLines) {
			if animating && frame < r+2 {
				metaText = ""
			} else if animating && frame == r+2 {
				metaText = "\x1b[90m" + StripANSI(infoLines[r]) + "\x1b[0m"
			} else {
				metaText = infoLines[r]
			}
		} else if r == 4 && animating {
			sp := spinnerFrames[frame%len(spinnerFrames)]
			metaText = fmt.Sprintf("\x1b[38;2;79;146;255m%s\x1b[0m \x1b[90m正在初始化 Mirelth-Synth v8.0 运行时...\x1b[0m", sp)
		}
		if metaText != "" {
			out = append(out, lb.String()+"    "+metaText)
		} else {
			out = append(out, lb.String())
		}
	}
	return out
}
