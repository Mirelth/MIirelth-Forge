package tui

import (
	"fmt"
	"regexp"
	"strings"
)

var (
	inlineCodeRe = regexp.MustCompile("`([^`\n]+)`")
	boldTextRe   = regexp.MustCompile(`\*\*([^\*\n]+)\*\*`)
)

// RenderMarkdown converts assistant Markdown into ANSI-colored, width-wrapped lines.
func RenderMarkdown(md string, width int) []string {
	if width < 20 {
		width = 20
	}
	md = strings.ReplaceAll(md, "\r\n", "\n")
	rawLines := strings.Split(md, "\n")

	var rendered []string
	inCode := false
	codeLang := ""

	for _, line := range rawLines {
		trim := strings.TrimSpace(line)
		if strings.HasPrefix(trim, "```") {
			if !inCode {
				inCode = true
				codeLang = strings.TrimSpace(strings.TrimPrefix(trim, "```"))
				label := "code"
				if codeLang != "" {
					label = codeLang
				}
				border := fmt.Sprintf("\x1b[90m┌─ \x1b[36m%s\x1b[90m %s\x1b[0m",
					label, strings.Repeat("─", max(4, width-len(label)-6)))
				rendered = append(rendered, TruncateVisual(border, width))
			} else {
				inCode = false
				codeLang = ""
				rendered = append(rendered, TruncateVisual("\x1b[90m└"+strings.Repeat("─", max(6, width-2))+"\x1b[0m", width))
			}
			continue
		}

		if inCode {
			styled := styleCodeLine(line, codeLang)
			for _, wline := range WrapText(styled, max(10, width-2)) {
				rendered = append(rendered, "\x1b[90m│ \x1b[0m"+wline)
			}
			continue
		}

		// Headings
		if strings.HasPrefix(trim, "### ") || strings.HasPrefix(trim, "## ") || strings.HasPrefix(trim, "# ") {
			title := strings.TrimLeft(trim, "# ")
			styled := "\x1b[1;36m" + styleInline(title) + "\x1b[0m"
			rendered = append(rendered, WrapText(styled, width)...)
			continue
		}

		// Horizontal rule
		if trim == "---" || trim == "***" {
			rendered = append(rendered, "\x1b[90m"+strings.Repeat("─", max(6, width-2))+"\x1b[0m")
			continue
		}

		// Blockquote
		if strings.HasPrefix(trim, "> ") {
			body := styleInline(strings.TrimPrefix(trim, "> "))
			for _, wline := range WrapText("\x1b[90m│ \x1b[37m"+body+"\x1b[0m", width) {
				rendered = append(rendered, wline)
			}
			continue
		}

		// Unordered bullet
		if strings.HasPrefix(trim, "- ") || strings.HasPrefix(trim, "* ") {
			indent := len(line) - len(strings.TrimLeft(line, " "))
			prefix := strings.Repeat(" ", indent) + "\x1b[36m•\x1b[0m "
			body := styleInline(trim[2:])
			rendered = append(rendered, WrapText(prefix+body, width)...)
			continue
		}

		if trim == "" {
			rendered = append(rendered, "")
			continue
		}

		rendered = append(rendered, WrapText(styleInline(line), width)...)
	}

	if inCode {
		rendered = append(rendered, TruncateVisual("\x1b[90m└"+strings.Repeat("─", max(6, width-2))+"\x1b[0m", width))
	}
	return rendered
}

func styleCodeLine(line, lang string) string {
	isDiff := lang == "diff" || lang == "patch" ||
		strings.HasPrefix(line, "+") || strings.HasPrefix(line, "-") || strings.HasPrefix(line, "@@")
	if isDiff {
		switch {
		case strings.HasPrefix(line, "+++") || strings.HasPrefix(line, "---"):
			return "\x1b[1m" + line + "\x1b[0m"
		case strings.HasPrefix(line, "+"):
			return "\x1b[32m" + line + "\x1b[0m"
		case strings.HasPrefix(line, "-"):
			return "\x1b[31m" + line + "\x1b[0m"
		case strings.HasPrefix(line, "@@"):
			return "\x1b[36m" + line + "\x1b[0m"
		}
	}
	return "\x1b[37m" + line + "\x1b[0m"
}

func styleInline(s string) string {
	s = inlineCodeRe.ReplaceAllString(s, "\x1b[33m`$1`\x1b[0m")
	s = boldTextRe.ReplaceAllString(s, "\x1b[1m$1\x1b[0m")
	return s
}
