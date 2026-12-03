package textutil

import "unicode/utf8"

// TruncateBytes returns a valid UTF-8 prefix of s whose byte length does not
// exceed maxBytes, along with whether truncation occurred.
func TruncateBytes(s string, maxBytes int) (string, bool) {
	if maxBytes <= 0 {
		return "", len(s) > 0
	}
	if len(s) <= maxBytes {
		return s, false
	}
	end := maxBytes
	for end > 0 && !utf8.RuneStart(s[end]) {
		end--
	}
	// If the rune starting at `end` itself is incomplete or invalid multi-byte,
	// ensure we don't leave a partial UTF-8 sequence at the tail.
	if end > 0 {
		if r, size := utf8.DecodeLastRuneInString(s[:end]); r == utf8.RuneError && size == 1 {
			// Leave raw non-UTF8 single bytes untouched; only back off on valid leading bytes.
		}
	}
	return s[:end], true
}

// TruncateRunes returns at most maxRunes Unicode code points from s, along with
// whether truncation occurred.
func TruncateRunes(s string, maxRunes int) (string, bool) {
	if maxRunes <= 0 {
		return "", len(s) > 0
	}
	count := 0
	for i := range s {
		if count == maxRunes {
			return s[:i], true
		}
		count++
	}
	return s, false
}

// TrimInvalidUTF8Tail drops trailing incomplete UTF-8 lead/continuation bytes
// that can result from slicing a raw byte buffer at an arbitrary limit.
func TrimInvalidUTF8Tail(b []byte) string {
	// At most 3 trailing bytes can form an incomplete UTF-8 sequence.
	n := len(b)
	if n == 0 {
		return ""
	}
	// Walk back past any continuation bytes (10xxxxxx).
	i := n - 1
	for i >= 0 && i >= n-3 && !utf8.RuneStart(b[i]) {
		i--
	}
	if i >= 0 && utf8.RuneStart(b[i]) {
		r, size := utf8.DecodeRune(b[i:])
		if r == utf8.RuneError && size == 1 && b[i] >= 0xC0 {
			// Incomplete multi-byte rune at the end of the buffer.
			return string(b[:i])
		}
	}
	return string(b)
}
