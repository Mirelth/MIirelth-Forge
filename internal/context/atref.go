package context

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"

	"github.com/Mirelth/Mirelth-Forge/internal/security"
	"github.com/Mirelth/Mirelth-Forge/internal/textutil"
)

var atTokenRe = regexp.MustCompile(`(?:^|\s)@([^\s,;:'"()\[\]{}<>，。、；：！？（）【】「」]+)`)

var walkSkipDirs = map[string]bool{
	".git": true, "node_modules": true, "dist": true, "build": true,
	"target": true, "vendor": true, "__pycache__": true, ".venv": true,
}

type ResolvedRef struct {
	Token string
	Path  string
	Kind  string // "file" | "dir" | "image"
}

func FindAtTokens(input string) []string {
	matches := atTokenRe.FindAllStringSubmatch(input, -1)
	seen := map[string]bool{}
	var out []string
	for _, m := range matches {
		tok := strings.TrimRight(m[1], ".,!?;:，。、；：！？")
		if tok == "" || seen[tok] {
			continue
		}
		seen[tok] = true
		out = append(out, tok)
	}
	return out
}

func walkWorkspace(cwd string, maxEntries int) []string {
	var paths []string
	_ = filepath.WalkDir(cwd, func(p string, d os.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		name := d.Name()
		if d.IsDir() {
			if p != cwd && walkSkipDirs[name] {
				return filepath.SkipDir
			}
			if p != cwd {
				if rel, err := filepath.Rel(cwd, p); err == nil {
					paths = append(paths, filepath.ToSlash(rel)+"/")
				}
			}
			return nil
		}
		if len(paths) >= maxEntries {
			return filepath.SkipAll
		}
		if rel, err := filepath.Rel(cwd, p); err == nil {
			paths = append(paths, filepath.ToSlash(rel))
		}
		return nil
	})
	sort.Strings(paths)
	return paths
}

// Complete performs fuzzy substring/subsequence matching on workspace paths for `@query`.
func Complete(cwd, query string, limit int) []string {
	if limit <= 0 {
		limit = 10
	}
	all := walkWorkspace(cwd, 5000)
	q := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(query), "@"))
	if q == "" {
		if len(all) > limit {
			return all[:limit]
		}
		return all
	}
	type scored struct {
		path  string
		score int
	}
	var hits []scored
	for _, p := range all {
		lp := strings.ToLower(p)
		base := strings.ToLower(filepath.Base(strings.TrimSuffix(p, "/")))
		if base == q {
			hits = append(hits, scored{p, 100})
		} else if strings.HasPrefix(base, q) {
			hits = append(hits, scored{p, 80})
		} else if strings.Contains(lp, q) {
			hits = append(hits, scored{p, 50})
		} else if fuzzySubseq(lp, q) {
			hits = append(hits, scored{p, 20})
		}
	}
	sort.Slice(hits, func(i, j int) bool {
		if hits[i].score != hits[j].score {
			return hits[i].score > hits[j].score
		}
		return hits[i].path < hits[j].path
	})
	out := make([]string, 0, min(limit, len(hits)))
	for i := 0; i < len(hits) && i < limit; i++ {
		out = append(out, hits[i].path)
	}
	return out
}

func fuzzySubseq(text, pat string) bool {
	pi := 0
	for i := 0; i < len(text) && pi < len(pat); i++ {
		if text[i] == pat[pi] {
			pi++
		}
	}
	return pi == len(pat)
}

func Expand(cwd, input string, maxTotalBytes int) (expanded string, refs []ResolvedRef, warnings []string) {
	if maxTotalBytes <= 0 {
		maxTotalBytes = 64 * 1024
	}
	tokens := FindAtTokens(input)
	if len(tokens) == 0 {
		return input, nil, nil
	}
	var blocks []string
	used := 0
	for _, tok := range tokens {
		if IsImageExt(tok) {
			if abs, err := security.ResolveWithin(cwd, tok); err == nil {
				if info, err := os.Stat(abs); err == nil && !info.IsDir() {
					refs = append(refs, ResolvedRef{Token: tok, Path: security.RelativeDisplay(cwd, abs), Kind: "image"})
					continue
				}
			}
		}
		target := tok
		abs, err := security.ResolveWithin(cwd, target)
		if err != nil {
			warnings = append(warnings, fmt.Sprintf("@%s: %v", tok, err))
			continue
		}
		info, statErr := os.Stat(abs)
		if statErr != nil {
			// Fallback to fuzzy completion if exact path doesn't exist
			candidates := Complete(cwd, tok, 3)
			if len(candidates) == 1 {
				clean := strings.TrimSuffix(candidates[0], "/")
				if resolved, rerr := security.ResolveWithin(cwd, clean); rerr == nil {
					if i2, s2 := os.Stat(resolved); s2 == nil {
						abs = resolved
						info = i2
						statErr = nil
					}
				}
			}
			if statErr != nil {
				if len(candidates) > 1 {
					warnings = append(warnings, fmt.Sprintf("@%s 匹配不唯一：%s", tok, strings.Join(candidates, ", ")))
				} else {
					warnings = append(warnings, fmt.Sprintf("@%s 未找到匹配文件", tok))
				}
				continue
			}
		}
		rel := security.RelativeDisplay(cwd, abs)
		if info.IsDir() {
			entries, rerr := os.ReadDir(abs)
			if rerr != nil {
				warnings = append(warnings, fmt.Sprintf("@%s 读取目录失败：%v", tok, rerr))
				continue
			}
			var names []string
			for i, e := range entries {
				if i >= 100 {
					names = append(names, fmt.Sprintf("... 还有 %d 项", len(entries)-100))
					break
				}
				name := e.Name()
				if e.IsDir() {
					name += "/"
				}
				names = append(names, name)
			}
			refs = append(refs, ResolvedRef{Token: tok, Path: rel, Kind: "dir"})
			blocks = append(blocks, fmt.Sprintf("<directory path=%q>\n%s\n</directory>", rel, strings.Join(names, "\n")))
			continue
		}
		data, rerr := os.ReadFile(abs)
		if rerr != nil {
			warnings = append(warnings, fmt.Sprintf("@%s 读取失败：%v", tok, rerr))
			continue
		}
		if security.IsBinary(data) {
			warnings = append(warnings, fmt.Sprintf("@%s 是二进制文件，已跳过文本注入", rel))
			continue
		}
		remain := maxTotalBytes - used
		if remain <= 0 {
			warnings = append(warnings, fmt.Sprintf("@%s 超出单轮引用上限，已跳过", rel))
			continue
		}
		text := string(data)
		if trunc, ok := textutil.TruncateBytes(text, remain); ok {
			text = trunc + "\n... (已截断)"
		}
		used += len(text)
		refs = append(refs, ResolvedRef{Token: tok, Path: rel, Kind: "file"})
		blocks = append(blocks, fmt.Sprintf("<file path=%q>\n%s\n</file>", rel, text))
	}
	if len(blocks) == 0 {
		return input, refs, warnings
	}
	return input + "\n\n<referenced-files>\n" + strings.Join(blocks, "\n\n") + "\n</referenced-files>", refs, warnings
}
