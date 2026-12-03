package textutil

import (
	"testing"
	"unicode/utf8"
)

func TestTruncateBytesUTF8(t *testing.T) {
	s := "你好世界abc" // each CJK char is 3 bytes: total 12 + 3 = 15 bytes
	got, trunc := TruncateBytes(s, 7)
	if !trunc {
		t.Fatalf("expected truncation")
	}
	if !utf8.ValidString(got) {
		t.Fatalf("expected valid UTF-8, got %q", got)
	}
	if got != "你好" {
		t.Fatalf("expected %q, got %q", "你好", got)
	}

	got2, trunc2 := TruncateBytes(s, 100)
	if trunc2 || got2 != s {
		t.Fatalf("unexpected non-truncated result: %q %v", got2, trunc2)
	}
}

func TestTruncateRunesUTF8(t *testing.T) {
	s := "你好世界abc"
	got, trunc := TruncateRunes(s, 4)
	if !trunc || got != "你好世界" {
		t.Fatalf("expected %q/true, got %q/%v", "你好世界", got, trunc)
	}
	got2, trunc2 := TruncateRunes(s, 7)
	if trunc2 || got2 != s {
		t.Fatalf("unexpected result: %q/%v", got2, trunc2)
	}
}

func TestTrimInvalidUTF8Tail(t *testing.T) {
	raw := []byte("中文测试")
	// Slice in the middle of the 3rd Chinese character (byte 7 of 12).
	got := TrimInvalidUTF8Tail(raw[:7])
	if !utf8.ValidString(got) || got != "中文" {
		t.Fatalf("expected %q, got %q", "中文", got)
	}
	// Complete string stays untouched.
	if got := TrimInvalidUTF8Tail(raw); got != "中文测试" {
		t.Fatalf("expected unchanged string, got %q", got)
	}
}
