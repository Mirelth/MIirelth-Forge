package security

import (
	"runtime"
	"strings"
	"unicode"
)

type CommandAnalysis struct {
	HasOperators bool
	Tokens       []string
}

func analyzePosix(command string) CommandAnalysis {
	var tokens []string
	var cur strings.Builder
	hasToken := false
	var quote byte
	operators := false
	flush := func() {
		if hasToken {
			tokens = append(tokens, cur.String())
		}
		cur.Reset()
		hasToken = false
	}

	for i := 0; i < len(command); i++ {
		c := command[i]
		if c == '\\' && quote != '\'' {
			if i+1 < len(command) && (command[i+1] == '\n' || command[i+1] == '\r') {
				operators = true
			}
			i++
			if i < len(command) {
				cur.WriteByte(command[i])
				hasToken = true
			}
			continue
		}
		if quote == '\'' {
			if c == '\'' {
				quote = 0
			} else {
				cur.WriteByte(c)
				hasToken = true
			}
			continue
		}
		if quote == '"' {
			if c == '`' || (c == '$' && i+1 < len(command) && isVarOrSub(command[i+1])) {
				operators = true
			}
			if c == '"' {
				quote = 0
			} else {
				cur.WriteByte(c)
				hasToken = true
			}
			continue
		}
		if c == '"' || c == '\'' {
			quote = c
			hasToken = true
			continue
		}
		if strings.ContainsRune(";|&<>`\n\r", rune(c)) {
			operators = true
			continue
		}
		if c == '$' && i+1 < len(command) && isVarOrSub(command[i+1]) {
			operators = true
			continue
		}
		if unicode.IsSpace(rune(c)) {
			flush()
			continue
		}
		cur.WriteByte(c)
		hasToken = true
	}
	flush()
	if quote != 0 {
		operators = true
	}
	return CommandAnalysis{HasOperators: operators, Tokens: tokens}
}

func isVarOrSub(b byte) bool {
	return b == '(' || b == '{' || b == '_' || (b >= 'A' && b <= 'Z') || (b >= 'a' && b <= 'z')
}

func analyzeCmd(command string) CommandAnalysis {
	var tokens []string
	var cur strings.Builder
	hasToken := false
	inQuote := false
	operators := false
	flush := func() {
		if hasToken {
			tokens = append(tokens, cur.String())
		}
		cur.Reset()
		hasToken = false
	}

	for i := 0; i < len(command); i++ {
		c := command[i]
		if c == '"' {
			inQuote = !inQuote
			hasToken = true
			continue
		}
		if c == '^' {
			operators = true
			i++
			if i < len(command) {
				cur.WriteByte(command[i])
				hasToken = true
			}
			continue
		}
		if c == '%' && strings.IndexByte(command[i+1:], '%') >= 0 {
			operators = true
			continue
		}
		if !inQuote && strings.ContainsRune(";|&<>\n\r", rune(c)) {
			operators = true
			continue
		}
		if unicode.IsSpace(rune(c)) && !inQuote {
			flush()
			continue
		}
		cur.WriteByte(c)
		hasToken = true
	}
	flush()
	if inQuote {
		operators = true
	}
	return CommandAnalysis{HasOperators: operators, Tokens: tokens}
}

func AnalyzeCommand(command, goos string) CommandAnalysis {
	if goos == "" {
		goos = runtime.GOOS
	}
	if goos == "windows" {
		return analyzeCmd(command)
	}
	return analyzePosix(command)
}

var gitGlobalWithValue = map[string]bool{
	"-C": true, "-c": true, "--git-dir": true, "--work-tree": true, "--namespace": true, "--exec-path": true,
}

var gitGlobalFlags = map[string]bool{
	"--no-pager": true, "--paginate": true, "-p": true, "--bare": true, "--no-replace-objects": true,
	"--literal-pathspecs": true, "--noglob-pathspecs": true, "--icase-pathspecs": true, "--no-optional-locks": true,
}

func GitSubcommand(tokens []string) (string, []string) {
	i := 1
	for i < len(tokens) {
		t := tokens[i]
		if gitGlobalWithValue[t] {
			i += 2
			continue
		}
		if strings.HasPrefix(t, "--") && strings.Contains(t, "=") {
			name := t[:strings.Index(t, "=")]
			if gitGlobalWithValue[name] {
				i++
				continue
			}
		}
		if gitGlobalFlags[t] {
			i++
			continue
		}
		break
	}
	if i >= len(tokens) {
		return "", nil
	}
	return tokens[i], tokens[i+1:]
}

func isGitWriteOption(t string) bool {
	return t == "--output" || strings.HasPrefix(t, "--output=") ||
		t == "--ext-diff" || t == "--textconv" ||
		t == "--open-files-in-pager" || strings.HasPrefix(t, "--open-files-in-pager=") ||
		strings.HasPrefix(t, "-O")
}

func GitCommandReadOnly(tokens []string) bool {
	sub, rest := GitSubcommand(tokens)
	switch sub {
	case "status", "diff", "log", "show", "blame", "shortlog":
		for _, t := range rest {
			if isGitWriteOption(t) {
				return false
			}
		}
		return true
	case "rev-parse", "ls-files", "ls-tree", "describe", "cat-file", "for-each-ref":
		return true
	case "reflog":
		action := "show"
		for _, t := range rest {
			if !strings.HasPrefix(t, "-") {
				action = t
				break
			}
		}
		return action == "show" || action == "exists"
	case "branch", "tag":
		listValueFlags := map[string]bool{
			"--contains": true, "--no-contains": true, "--merged": true, "--no-merged": true,
			"--points-at": true, "--sort": true, "--format": true, "--color": true,
		}
		listMode := false
		for i, t := range rest {
			if !strings.HasPrefix(t, "-") {
				if listMode {
					continue
				}
				if i > 0 && listValueFlags[rest[i-1]] {
					continue
				}
				return false
			}
			if t == "--list" || t == "-l" {
				listMode = true
				continue
			}
			if t == "--show-current" || t == "-v" || t == "-vv" || t == "-a" || t == "-r" ||
				t == "--all" || t == "--remotes" || t == "--verbose" || t == "--no-color" || t == "--color" ||
				listValueFlags[t] ||
				strings.HasPrefix(t, "--sort=") || strings.HasPrefix(t, "--format=") || strings.HasPrefix(t, "--color=") ||
				strings.HasPrefix(t, "--contains=") || strings.HasPrefix(t, "--no-contains=") ||
				strings.HasPrefix(t, "--merged=") || strings.HasPrefix(t, "--no-merged=") ||
				strings.HasPrefix(t, "--points-at=") {
				continue
			}
			return false
		}
		return true
	default:
		return false
	}
}

var findMutating = map[string]bool{
	"-delete": true, "-exec": true, "-execdir": true, "-ok": true, "-okdir": true,
	"-fprint": true, "-fprint0": true, "-fprintf": true, "-fls": true,
}

func shortClusterHas(token, flags string) bool {
	if len(token) <= 1 || token[0] != '-' || token[1] == '-' {
		return false
	}
	return strings.ContainsAny(token[1:], flags)
}

func ReadOnlyCommand(tokens []string) bool {
	if len(tokens) == 0 {
		return false
	}
	first := tokens[0]
	switch first {
	case "git":
		return GitCommandReadOnly(tokens)
	case "find":
		for _, t := range tokens[1:] {
			if findMutating[t] {
				return false
			}
		}
		return true
	case "fd":
		for _, t := range tokens[1:] {
			if t == "--exec" || strings.HasPrefix(t, "--exec=") ||
				t == "--exec-batch" || strings.HasPrefix(t, "--exec-batch=") ||
				shortClusterHas(t, "xX") {
				return false
			}
		}
		return true
	case "rg":
		for _, t := range tokens[1:] {
			if t == "--pre" || strings.HasPrefix(t, "--pre=") ||
				t == "--hostname-bin" || strings.HasPrefix(t, "--hostname-bin=") {
				return false
			}
		}
		return true
	case "date":
		for _, t := range tokens[1:] {
			if t == "--set" || strings.HasPrefix(t, "--set=") || (strings.HasPrefix(t, "-s") && !strings.HasPrefix(t, "--")) {
				return false
			}
		}
		return true
	case "ls", "cat", "head", "tail", "wc", "pwd", "which", "echo", "stat", "file", "du", "df", "whoami", "uname":
		return true
	default:
		return false
	}
}

func BashNeedsSnapshot(command string) bool {
	trimmed := strings.TrimSpace(command)
	if trimmed == "" {
		return false
	}
	a := AnalyzeCommand(trimmed, runtime.GOOS)
	if a.HasOperators {
		return true
	}
	return !ReadOnlyCommand(a.Tokens)
}
