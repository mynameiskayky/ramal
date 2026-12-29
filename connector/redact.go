package main

import (
	"regexp"
	"strings"
)

const redacted = "[redacted]"

// Known formats only. This catches accidents; it does not make a session with secrets safe to share.
var secretPatterns = []struct {
	pattern *regexp.Regexp
	replace string
}{
	{regexp.MustCompile(`-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|\z)`), redacted},
	{regexp.MustCompile(`\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*`), redacted},
	{regexp.MustCompile(`\b(?:sk|pk|rk)[-_][\w-]{16,}`), redacted},
	{regexp.MustCompile(`\b(?:gh[oprsu]_\w{20,}|github_pat_\w{20,}|glpat-[\w-]{16,}|npm_\w{20,}|pypi-[\w-]{20,}|hf_\w{20,})`), redacted},
	{regexp.MustCompile(`\bxox[a-z]-[\w-]{10,}`), redacted},
	{regexp.MustCompile(`\b(?:AKIA|ASIA)[0-9A-Z]{16}\b`), redacted},
	{regexp.MustCompile(`\bAIza[\w-]{30,}`), redacted},
	{regexp.MustCompile(`\brm[lc]_[\w-]{40,}`), redacted},
	{regexp.MustCompile(`(?i)\b(bearer\s+)[\w.~+/=-]{16,}`), "${1}" + redacted},
	{regexp.MustCompile(`(\b[a-z][a-z0-9+.-]*://[^\s:/@]*:)[^\s@/]+@`), "${1}" + redacted + "@"},
	{regexp.MustCompile(`(?i)(\b[\w-]*(?:api[_-]?key|secret|token|passw(?:or)?d)["']?\s*[=:]\s*["']?)[^\s"',;]{8,}`), "${1}" + redacted},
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
