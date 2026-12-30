package main

import (
	"strings"
	"testing"
)

func TestRedactHidesKnownKeyFormats(t *testing.T) {
	// Built in pieces, so secret scanners do not mistake this file for a leak.
	secrets := []string{
		"sk-ant-" + "api03-abcdefghijklmnop1234",
		"sk_live_" + "abcdefghijklmnop1234",
		"ghp_" + "abcdefghijklmnopqrstuvwxyz0123456789",
		"github_pat_" + "11ABCDEFG0abcdefghijkl",
		"glpat-" + "abcdefghij0123456789",
		"xoxb-" + "123456789012-abcdefghijkl",
		"AKIA" + "ABCDEFGHIJKLMNOP",
		"AIza" + "SyA1234567890abcdefghijklmnopqrstuv",
		"npm_" + "abcdefghijklmnopqrstuvwxyz0123456789",
		"rml_" + strings.Repeat("a", 43),
		"rmc_" + strings.Repeat("b", 43),
		"eyJhbGciOiJIUzI1NiJ9" + ".eyJzdWIiOiIxMjM0In0" + ".c2lnbmF0dXJl",
	}
	for _, secret := range secrets {
		if got := redact("before " + secret + " after"); got != "before [redacted] after" {
			t.Errorf("%.8s…: got %q", secret, got)
		}
		for _, before := range []string{`{"output":"a\n`, `\t`, `\r\n`, `\u001b[32m`, "\x1b[32m", `\"`, `=`} {
			if got := redact(before + secret + `\n"}`); got != before+`[redacted]\n"}` {
				t.Errorf("%.8s… after %q: got %q", secret, before, got)
			}
		}
	}
	cases := map[string]string{
		"Authorization: Bearer abcdefghijklmnop1234":                              "Authorization: Bearer [redacted]",
		"postgres://app:hunter2hunter2@db.local/x":                                "postgres://app:[redacted]@db.local/x",
		`DB_PASSWORD="correct-horse"`:                                             `DB_PASSWORD="[redacted]"`,
		`\nBearer abcdefghijklmnop1234`:                                           `\nBearer [redacted]`,
		`{\"password\": \"correct-horse\"}`:                                       `{\"password\": \"[redacted]"}`,
		`{"api_key": "abcdefgh12345"}`:                                            `{"api_key": "[redacted]"}`,
		"-----BEGIN RSA PRIVATE KEY-----\nMII\n-----END RSA PRIVATE KEY-----\nok": "[redacted]\nok",
		"-----BEGIN PRIVATE KEY-----\nMII":                                        "[redacted]",
	}
	for text, want := range cases {
		if got := redact(text); got != want {
			t.Errorf("got %q, want %q", got, want)
		}
	}
	if got := redact("the key is my-own-local-key", "my-own-local-key"); got != "the key is [redacted]" {
		t.Errorf("the given secret stays: %q", got)
	}
}

func TestRedactLeavesNormalTextAlone(t *testing.T) {
	for _, text := range []string{
		"The token renewal fails when two tabs are open.",
		"task-list, risk-assessment-for-the-login-page, desk-booking-system-v2",
		"See https://acme.example/docs?a=1 and mail dev@acme.example",
		"password: short",
		"commit 309d9f2a1b2c3d4e5f60718293a4b5c6d7e8f901",
		"",
	} {
		if got := redact(text, ""); got != text {
			t.Errorf("changed %q into %q", text, got)
		}
	}
}
