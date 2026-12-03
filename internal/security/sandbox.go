package security

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"

	synth "github.com/Mirelth/Mirelth-Synth/v8/synth/pkg"
)

// ---- OS-level Command Sandbox ----

type SandboxKind string

const (
	SandboxSeatbelt    SandboxKind = "seatbelt"
	SandboxBubblewrap  SandboxKind = "bubblewrap"
	SandboxUnsupported SandboxKind = "unsupported"
)

type SandboxPlan struct {
	Kind SandboxKind
	File string
	Args []string
	Note string
}

type SandboxOptions struct {
	Cwd           string
	Network       bool
	ExtraWritable []string
}

func DetectSandbox() SandboxKind {
	switch runtime.GOOS {
	case "darwin":
		if _, err := exec.LookPath("sandbox-exec"); err == nil {
			return SandboxSeatbelt
		}
	case "linux":
		if _, err := exec.LookPath("bwrap"); err == nil {
			return SandboxBubblewrap
		}
	}
	return SandboxUnsupported
}

func SeatbeltQuote(s string) string {
	s = strings.ReplaceAll(s, `\`, `\\`)
	s = strings.ReplaceAll(s, `"`, `\"`)
	return `"` + s + `"`
}

func SeatbeltProfile(opts SandboxOptions) string {
	writable := []string{
		opts.Cwd, os.TempDir(), "/private/tmp", "/dev/null", "/dev/zero", "/dev/random", "/dev/urandom",
	}
	writable = append(writable, opts.ExtraWritable...)
	lines := []string{
		"(version 1)",
		"(deny default)",
		"(allow process-exec*)",
		"(allow process-fork)",
		"(allow signal (target self))",
		"(allow sysctl-read)",
		"(allow mach-lookup)",
		"(allow file-read*)",
	}
	for _, p := range writable {
		lines = append(lines, fmt.Sprintf("(allow file-write* (subpath %s))", SeatbeltQuote(p)))
	}
	lines = append(lines,
		`(allow file-write-data (literal "/dev/null"))`,
		`(allow file-ioctl (literal "/dev/null"))`,
	)
	if opts.Network {
		lines = append(lines, "(allow network*)")
	}
	return strings.Join(lines, "\n")
}

func PlanSandbox(command string, opts SandboxOptions) SandboxPlan {
	kind := DetectSandbox()
	switch kind {
	case SandboxSeatbelt:
		netLabel := "禁止"
		if opts.Network {
			netLabel = "允许"
		}
		return SandboxPlan{
			Kind: kind,
			File: "sandbox-exec",
			Args: []string{"-p", SeatbeltProfile(opts), "/bin/sh", "-c", command},
			Note: fmt.Sprintf("OS 沙箱：macOS Seatbelt（可写=工作目录+临时目录，网络=%s）", netLabel),
		}
	case SandboxBubblewrap:
		args := []string{
			"--ro-bind", "/", "/",
			"--dev", "/dev",
			"--proc", "/proc",
			"--tmpfs", "/tmp",
			"--bind", opts.Cwd, opts.Cwd,
			"--chdir", opts.Cwd,
			"--die-with-parent",
			"--new-session",
		}
		for _, dir := range opts.ExtraWritable {
			args = append(args, "--bind", dir, dir)
		}
		if !opts.Network {
			args = append(args, "--unshare-net")
		}
		args = append(args, "--", "/bin/sh", "-c", command)
		netLabel := "禁止"
		if opts.Network {
			netLabel = "允许"
		}
		return SandboxPlan{
			Kind: kind,
			File: "bwrap",
			Args: args,
			Note: fmt.Sprintf("OS 沙箱：bubblewrap（可写=工作目录+私有/tmp，网络=%s）", netLabel),
		}
	default:
		if runtime.GOOS == "windows" {
			return SandboxPlan{
				Kind: SandboxUnsupported,
				Note: "无 OS 沙箱：Windows 暂无等价轻量内核机制，命令安全依赖审批、快照与 WASM 沙箱",
			}
		}
		return SandboxPlan{
			Kind: SandboxUnsupported,
			Note: "无 OS 沙箱：未检测到 sandbox-exec / bwrap，命令安全依赖审批与快照",
		}
	}
}

// ---- Synth v8.0 Ed25519 Signed WASM Sandbox (INV-0) ----

type WASMPluginGate struct {
	pinned map[string]bool
}

func NewWASMPluginGate(pubKeys ...[]byte) *WASMPluginGate {
	m := make(map[string]bool, len(pubKeys))
	for _, k := range pubKeys {
		if len(k) > 0 {
			m[string(k)] = true
		}
	}
	return &WASMPluginGate{pinned: m}
}

func (g *WASMPluginGate) AddTrustedKey(pub []byte) {
	if len(pub) > 0 {
		g.pinned[string(pub)] = true
	}
}

func (g *WASMPluginGate) Verify(artifact, sig, pub []byte) error {
	if len(sig) == 0 || len(pub) == 0 {
		return fmt.Errorf("拒绝注册：WASM 插件缺少签名或公钥")
	}
	if len(g.pinned) == 0 {
		return fmt.Errorf("拒绝注册：受信公钥钉扎集合为空（fail-closed）")
	}
	if !g.pinned[string(pub)] {
		return fmt.Errorf("拒绝注册：签名公钥指纹 %s 不在受信钉扎集合中", synth.WASMKeyFingerprint(pub))
	}
	if err := synth.WASMVerifySignature(artifact, sig, pub); err != nil {
		sum := sha256.Sum256(artifact)
		return fmt.Errorf("拒绝注册：Ed25519 验签失败（sha256=%s）：%w", hex.EncodeToString(sum[:8]), err)
	}
	return nil
}

type WASMHost struct {
	Sandbox *synth.WASMSandbox
	Adapter *synth.WASMToolAdapter
	Gate    *WASMPluginGate
	Tools   []synth.Tool
}

func NewWASMHost(pubKeys ...[]byte) *WASMHost {
	sb := synth.NewWASMSandbox(synth.DefaultWASMSandboxConfig())
	return &WASMHost{
		Sandbox: sb,
		Adapter: synth.NewWASMToolAdapter(sb),
		Gate:    NewWASMPluginGate(pubKeys...),
	}
}

func (h *WASMHost) LoadSignedTool(ctx context.Context, meta synth.WASMToolMetadata, wasmBytes []byte) (synth.Tool, error) {
	if err := h.Gate.Verify(wasmBytes, meta.Signature, meta.PublicKey); err != nil {
		return nil, err
	}
	if err := h.Adapter.RegisterTool(ctx, meta, wasmBytes); err != nil {
		return nil, fmt.Errorf("WASM 沙箱注册失败：%w", err)
	}
	tool, err := h.Adapter.AsTool(meta.Name)
	if err != nil {
		return nil, fmt.Errorf("WASM 工具适配失败：%w", err)
	}
	h.Tools = append(h.Tools, tool)
	return tool, nil
}

// LoadFromDir scans <cwd>/.forge/wasm/*.wasm accompanied by <name>.meta.json and <name>.sig.
func (h *WASMHost) LoadFromDir(ctx context.Context, dir string) ([]string, []error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, nil
	}
	var loaded []string
	var errs []error
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".wasm") {
			continue
		}
		base := strings.TrimSuffix(entry.Name(), ".wasm")
		wasmBytes, err := os.ReadFile(filepath.Join(dir, entry.Name()))
		if err != nil {
			errs = append(errs, err)
			continue
		}
		metaBytes, err := os.ReadFile(filepath.Join(dir, base+".meta.json"))
		if err != nil {
			errs = append(errs, fmt.Errorf("%s 缺少 .meta.json：%w", entry.Name(), err))
			continue
		}
		var meta synth.WASMToolMetadata
		if err := json.Unmarshal(metaBytes, &meta); err != nil {
			errs = append(errs, fmt.Errorf("%s 元数据损坏：%w", entry.Name(), err))
			continue
		}
		if len(meta.Signature) == 0 {
			if sigRaw, err := os.ReadFile(filepath.Join(dir, base+".sig")); err == nil {
				meta.Signature = sigRaw
			}
		}
		tool, err := h.LoadSignedTool(ctx, meta, wasmBytes)
		if err != nil {
			errs = append(errs, err)
			continue
		}
		loaded = append(loaded, tool.Name())
	}
	return loaded, errs
}

func (h *WASMHost) Close() error {
	if h != nil && h.Sandbox != nil {
		return h.Sandbox.Close()
	}
	return nil
}

// BuildSampleAuditWASM builds a valid zero-external-toolchain WASM plugin implementing
// memory / alloc / tool_execute / free for offline self-tests and verification.
func BuildSampleAuditWASM() []byte {
	const (
		sectionType     = 0x01
		sectionFunction = 0x03
		sectionMemory   = 0x05
		sectionExport   = 0x07
		sectionCode     = 0x0a
		sectionData     = 0x0b
		valI32          = 0x7f
		exportFunc      = 0x00
		exportMem       = 0x02
		opBlock         = 0x02
		opLoop          = 0x03
		opEnd           = 0x0b
		opBr            = 0x0c
		opBrIf          = 0x0d
		opLocalGet      = 0x20
		opLocalSet      = 0x21
		opI32Const      = 0x41
		opI32Add        = 0x6a
		opI32And        = 0x71
		opI32ShrU       = 0x76
		opI32GeU        = 0x4f
		opI32Load8U     = 0x2d
		opI32Store8     = 0x3a
		voidBlock       = 0x40
		payloadTmpl     = `{"content":"wasm-audit-digest:checksum=__","is_error":false}`
		hexTable        = "0123456789abcdef"
		allocBase       = 256
	)
	var buf []byte
	buf = append(buf, 0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00)
	appendSection := func(id byte, payload []byte) {
		buf = append(buf, id)
		buf = appendULEB(buf, uint32(len(payload)))
		buf = append(buf, payload...)
	}
	appendSection(sectionType, []byte{
		0x03,
		0x60, 0x02, valI32, valI32, 0x02, valI32, valI32,
		0x60, 0x01, valI32, 0x01, valI32,
		0x60, 0x02, valI32, valI32, 0x00,
	})
	appendSection(sectionFunction, []byte{0x03, 0x01, 0x00, 0x02})
	appendSection(sectionMemory, []byte{0x01, 0x00, 0x01})
	exportEntry := func(name string, kind byte, idx uint32) []byte {
		var e []byte
		e = appendULEB(e, uint32(len(name)))
		e = append(e, name...)
		e = append(e, kind)
		return appendULEB(e, idx)
	}
	var exports []byte
	exports = append(exports, 0x04)
	exports = append(exports, exportEntry("memory", exportMem, 0)...)
	exports = append(exports, exportEntry("alloc", exportFunc, 0)...)
	exports = append(exports, exportEntry("tool_execute", exportFunc, 1)...)
	exports = append(exports, exportEntry("free", exportFunc, 2)...)
	appendSection(sectionExport, exports)

	codeEntry := func(body []byte) []byte {
		var e []byte
		e = appendULEB(e, uint32(len(body)))
		return append(e, body...)
	}
	var allocBody []byte
	allocBody = append(allocBody, 0x00, opI32Const)
	allocBody = appendSLEB(allocBody, allocBase)
	allocBody = append(allocBody, opEnd)

	placeholderOffset := strings.Index(payloadTmpl, "__")
	hexOffset := len(payloadTmpl)
	var execBody []byte
	execBody = append(execBody, 0x01, 0x02, valI32)
	execBody = append(execBody, opI32Const, 0x00, opLocalSet, 0x02)
	execBody = append(execBody, opI32Const, 0x00, opLocalSet, 0x03)
	execBody = append(execBody, opBlock, voidBlock, opLoop, voidBlock)
	execBody = append(execBody, opLocalGet, 0x02, opLocalGet, 0x01, opI32GeU, opBrIf, 0x01)
	execBody = append(execBody, opLocalGet, 0x03, opLocalGet, 0x00, opLocalGet, 0x02, opI32Add, opI32Load8U, 0x00, 0x00, opI32Add, opLocalSet, 0x03)
	execBody = append(execBody, opLocalGet, 0x02, opI32Const, 0x01, opI32Add, opLocalSet, 0x02)
	execBody = append(execBody, opBr, 0x00, opEnd, opEnd)

	execBody = append(execBody, opI32Const)
	execBody = appendSLEB(execBody, int32(placeholderOffset))
	execBody = append(execBody, opI32Const)
	execBody = appendSLEB(execBody, int32(hexOffset))
	execBody = append(execBody, opLocalGet, 0x03, opI32Const, 0x04, opI32ShrU, opI32Const, 0x0f, opI32And)
	execBody = append(execBody, opI32Add, opI32Load8U, 0x00, 0x00, opI32Store8, 0x00, 0x00)

	execBody = append(execBody, opI32Const)
	execBody = appendSLEB(execBody, int32(placeholderOffset+1))
	execBody = append(execBody, opI32Const)
	execBody = appendSLEB(execBody, int32(hexOffset))
	execBody = append(execBody, opLocalGet, 0x03, opI32Const, 0x0f, opI32And)
	execBody = append(execBody, opI32Add, opI32Load8U, 0x00, 0x00, opI32Store8, 0x00, 0x00)

	execBody = append(execBody, opI32Const, 0x00, opI32Const)
	execBody = appendSLEB(execBody, int32(len(payloadTmpl)))
	execBody = append(execBody, opEnd)

	var codes []byte
	codes = append(codes, 0x03)
	codes = append(codes, codeEntry(allocBody)...)
	codes = append(codes, codeEntry(execBody)...)
	codes = append(codes, codeEntry([]byte{0x00, opEnd})...)
	appendSection(sectionCode, codes)

	dataBytes := append([]byte(payloadTmpl), []byte(hexTable)...)
	var dataSec []byte
	dataSec = append(dataSec, 0x01, 0x00, opI32Const, 0x00, opEnd)
	dataSec = appendULEB(dataSec, uint32(len(dataBytes)))
	dataSec = append(dataSec, dataBytes...)
	appendSection(sectionData, dataSec)
	return buf
}

func appendULEB(dst []byte, v uint32) []byte {
	for {
		b := byte(v & 0x7f)
		v >>= 7
		if v != 0 {
			b |= 0x80
		}
		dst = append(dst, b)
		if v == 0 {
			return dst
		}
	}
}

func appendSLEB(dst []byte, v int32) []byte {
	for {
		b := byte(v & 0x7f)
		v >>= 7
		more := !((v == 0 && (b&0x40) == 0) || (v == -1 && (b&0x40) != 0))
		if more {
			b |= 0x80
		}
		dst = append(dst, b)
		if !more {
			return dst
		}
	}
}
