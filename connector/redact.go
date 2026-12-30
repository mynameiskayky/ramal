package main

import (
	"regexp"
	"strings"
)

const redacted = "[redacted]"

// edge comes right before a key. It is more than \b because tool results are JSON inside text:
// there, a new line is a backslash and an "n", which would look like part of the key.
const edge = `(^|[^\w]|\\[bfnrt]|\\u[0-9a-fA-F]{4}|\[[0-9;]*m)`

// Known formats only. This catches accidents; it does not make a session with secrets safe to share.
var secretPatterns = []struct {
	pattern *regexp.Regexp
	replace string
}{
	{regexp.MustCompile(`-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|\z)`), redacted},
	{regexp.MustCompile(edge + `eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*`), "${1}" + redacted},
	{regexp.MustCompile(edge + `(?:sk|pk|rk)[-_][\w-]{16,}`), "${1}" + redacted},
	{regexp.MustCompile(edge + `(?:gh[oprsu]_\w{20,}|github_pat_\w{20,}|glpat-[\w-]{16,}|npm_\w{20,}|pypi-[\w-]{20,}|hf_\w{20,})`), "${1}" + redacted},
	{regexp.MustCompile(edge + `xox[a-z]-[\w-]{10,}`), "${1}" + redacted},
	{regexp.MustCompile(edge + `(?:AKIA|ASIA)[0-9A-Z]{16}\b`), "${1}" + redacted},
	{regexp.MustCompile(edge + `AIza[\w-]{30,}`), "${1}" + redacted},
	{regexp.MustCompile(edge + `rm[lc]_[\w-]{40,}`), "${1}" + redacted},
	{regexp.MustCompile(`(?i)` + edge + `(bearer\s+)[\w.~+/=-]{16,}`), "${1}${2}" + redacted},
	{regexp.MustCompile(`(\b[a-z][a-z0-9+.-]*://[^\s:/@]*:)[^\s@/]+@`), "${1}" + redacted + "@"},
	{regexp.MustCompile(`(?i)(\b[\w-]*(?:api[_-]?key|secret|token|passw(?:or)?d)\\*["']?\s*[=:]\s*\\*["']?)[^\s"',;]{8,}`), "${1}" + redacted},
}

// redact hides the given secrets, then anything that looks like one.
func redact(text string, secrets ...string) string {
	for _, secret := range secrets {
		if len(secret) >= 8 {
			text = strings.ReplaceAll(text, secret, redacted)
		}
	}
	for _, item := range secretPatterns {
		text = item.pattern.ReplaceAllString(text, item.replace)
	}
	return text
}
