package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func ids(list *sessionList) string {
	var found []string
	for _, session := range list.Sessions {
		found = append(found, session.ID)
	}
	return strings.Join(found, ",")
}

func texts(page *sessionPage) string {
	var found []string
	for _, message := range page.Messages {
		found = append(found, message.Role+": "+message.Text)
	}
	return strings.Join(found, "|")
}

func TestListSessions(t *testing.T) {
	f := newFakeHermes(t)
	f.add("a", "Login loop", 1_000)
	f.add("b", "Login copy", 3_000)
	f.add("c", "Billing", 2_000)
	f.add("secret", "Login of my bank", 9_000)
	f.add("hidden", "Login hidden", 9_000)["hidden"] = true
	f.add("child", "Login child", 9_000)["is_internal_child"] = true
	f.add("old", "Login archived", 9_000)["archived"] = true
	agent := devAgent(f)
	agent.SharedSessions = []string{"a", "b", "c", "hidden", "child", "old", "gone"}
	local := newHermes(agent, testKey)
	list := func(input questionInput) *sessionList {
		t.Helper()
		input.Limit = max(input.Limit, 1)
		got, err := local.listSessions(context.Background(), input)
		if err != nil {
			t.Fatal(err)
		}
		return got
	}

	if got := ids(list(questionInput{Limit: 9})); got != "b,c,a" {
		t.Errorf("newest first, only shared: got %q", got)
	}
	if got := ids(list(questionInput{Limit: 9, Query: "LOGIN"})); got != "b,a" {
		t.Errorf("query: got %q", got)
	}
	if got := ids(list(questionInput{Limit: 9, After: "1970-01-01T00:33:20Z", Before: "1970-01-01T00:50Z"})); got != "c" {
		t.Errorf("dates include the start and not the end: got %q", got)
	}

	first := list(questionInput{Limit: 2})
	if first.NextCursor == nil || ids(first) != "b,c" {
		t.Fatalf("first page: %+v", first)
	}
	f.set(func() { f.add("new", "New", 8_000) })
	agent.SharedSessions = append(agent.SharedSessions, "new")
	local = newHermes(agent, testKey)
	second := list(questionInput{Limit: 2, Cursor: *first.NextCursor})
	if ids(second) != "a" || second.NextCursor != nil {
		t.Errorf("a new session must not shift the next page: %+v", second)
	}
	if _, err := local.listSessions(context.Background(), questionInput{Limit: 1, Cursor: "junk"}); !errors.Is(err, errInvalidCursor) {
		t.Errorf("junk cursor: %v", err)
	}
}

func TestListSessionsReadsEveryPageOnce(t *testing.T) {
	f := newFakeHermes(t)
	for i := range 450 {
		f.add(fmt.Sprintf("s%d", i), "x", 10_000-i)
	}
	f.sessions[449]["pinned"], f.sessions[3]["pinned"] = true, true
	local := newHermes(devAgent(f), testKey)
	all, err := local.allSessions(context.Background(), func(hermesSession) bool { return true })
	if err != nil || len(all) != 450 || all[0].ID != "s0" || all[449].ID != "s449" {
		t.Errorf("got %d sessions, %v", len(all), err)
	}
}

func TestReadSessionPages(t *testing.T) {
	f := newFakeHermes(t)
	f.add("s1", "Login", 1_000, "user: one", "session_meta: null", "assistant: null", "tool: two", "assistant: three", "session_meta: null")
	local := newHermes(devAgent(f), testKey)
	read := func(limit int, cursor string) *sessionPage {
		t.Helper()
		page, err := local.readSession(context.Background(), questionInput{SessionID: "s1", Limit: limit, Cursor: cursor})
		if err != nil {
			t.Fatal(err)
		}
		if page.Session.LastActiveAt != "1970-01-01T00:22:40.000Z" {
			t.Errorf("last activity: %s", page.Session.LastActiveAt)
		}
		return page
	}
	newest := read(1, "")
	if texts(newest) != "assistant: three" || newest.NextCursor == nil {
		t.Fatalf("internal records are skipped: %+v", newest)
	}
	middle := read(1, *newest.NextCursor)
	if texts(middle) != "tool: two" {
		t.Errorf("got %q", texts(middle))
	}
	oldest := read(1, *middle.NextCursor)
	if texts(oldest) != "user: one" || oldest.NextCursor != nil {
		t.Errorf("got %q, %v", texts(oldest), oldest.NextCursor)
	}
	if whole := read(50, ""); texts(whole) != "user: one|tool: two|assistant: three" || whole.NextCursor != nil {
		t.Errorf("got %q", texts(whole))
	}
}

func TestReadSessionKeepsPagesSmallWithoutLosingMessages(t *testing.T) {
	f := newFakeHermes(t)
	big := strings.Repeat("😀", 9_000) // 18,000 as JavaScript counts
	f.add("s1", "Big", 1_000, "user: a"+big, "user: b"+big, "user: c"+big, "user: d"+strings.Repeat("x", 50_000))
	local := newHermes(devAgent(f), testKey)
	var seen []string
	for cursor := ""; ; {
		page, err := local.readSession(context.Background(), questionInput{SessionID: "s1", Limit: 50, Cursor: cursor})
		if err != nil {
			t.Fatal(err)
		}
		total := 0
		group := ""
		for _, message := range page.Messages {
			total += charCount(message.Text)
			group += message.Text[:1]
			if message.Truncated != (message.Text[0] == 'd') {
				t.Errorf("message %q: truncated=%v", message.Text[:1], message.Truncated)
			}
		}
		if total > maxPageChars {
			t.Errorf("page with %d characters", total)
		}
		seen = append(seen, group)
		if page.NextCursor == nil {
			break
		}
		cursor = *page.NextCursor
	}
	if got := strings.Join(seen, " "); got != "d bc a" {
		t.Errorf("pages: %q", got)
	}
}

func TestReadSessionHidesWhatIsNotShared(t *testing.T) {
	f := newFakeHermes(t)
	f.add("s1", "Mine", 1_000, "user: private")
	f.add("hidden", "x", 1_000, "user: private")["hidden"] = true
	agent := devAgent(f)
	read := func(agent Agent, id, cursor string) error {
		page, err := newHermes(agent, testKey).readSession(context.Background(), questionInput{SessionID: id, Limit: 5, Cursor: cursor})
		if err != nil && page != nil {
			t.Error("a page came with the error")
		}
		return err
	}
	for _, id := range []string{"hidden", "missing", "../s1", "s1/messages", ""} {
		if err := read(agent, id, ""); err != errSessionNotFound {
			t.Errorf("%q with everything shared: %v", id, err)
		}
	}
	agent.SharedSessions = []string{"other"}
	if err := read(agent, "s1", ""); err != errSessionNotFound {
		t.Errorf("not on the list: %v", err)
	}
	agent.SharedSessions = []string{"s1"}
	if err := read(agent, "s1", "junk"); err != errInvalidCursor {
		t.Errorf("junk cursor: %v", err)
	}
}

func TestSecretsAreHiddenInSessions(t *testing.T) {
	f := newFakeHermes(t)
	leak := "ghp_" + strings.Repeat("a", 36)
	f.add("s1", "Token "+leak, 1_000, "user: use "+leak+" and "+testKey)
	local := newHermes(devAgent(f), testKey)
	page, err := local.readSession(context.Background(), questionInput{SessionID: "s1", Limit: 5})
	if err != nil {
		t.Fatal(err)
	}
	list, err := local.listSessions(context.Background(), questionInput{Limit: 5})
	if err != nil {
		t.Fatal(err)
	}
	sent, _ := json.Marshal([]any{page, list})
	if strings.Contains(string(sent), leak) || strings.Contains(string(sent), testKey) {
		t.Errorf("a secret left the computer: %s", sent)
	}
	if texts(page) != "user: use [redacted] and [redacted]" {
		t.Errorf("got %q", texts(page))
	}
}

func TestTheKeyDoesNotFollowRedirects(t *testing.T) {
	reached := false
	elsewhere := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { reached = true }))
	defer elsewhere.Close()
	redirecting := httptest.NewServer(http.RedirectHandler(elsewhere.URL, http.StatusTemporaryRedirect))
	defer redirecting.Close()
	local := newHermes(Agent{Hermes: redirecting.URL, Profile: "dev"}, testKey)
	if _, err := local.check(context.Background()); err == nil || reached {
		t.Errorf("followed a redirect: %v", err)
	}
}

func TestContentWithParts(t *testing.T) {
	got := contentText(json.RawMessage(`[{"type":"text","text":"a"},{"type":"image_url","image_url":{"url":"data:x"}},{"type":"text","text":"b"}]`))
	if got != "a\nb" {
		t.Errorf("got %q", got)
	}
}
