package main

import (
	"bytes"
	"cmp"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"
)

// The three errors a session question can end in. The hub turns them into words for the agent.
var (
	errOffline         = errors.New("agent_offline")
	errSessionNotFound = errors.New("session_not_found")
	errInvalidCursor   = errors.New("invalid_cursor")
)

const (
	hermesPageSize   = 200
	maxHermesPages   = 50
	toolPreviewChars = 1_000
	maxTitleChars    = 200
)

// hermes talks to one profile through the local API of Hermes. The key can run commands on
// this computer, so it only goes to a loopback address and only for the calls below.
type hermes struct {
	base  string
	key   string
	agent Agent
	http  *http.Client
}

func newHermes(agent Agent, key string) *hermes {
	base := strings.TrimSuffix(agent.Hermes, "/") + "/p/" + agent.Profile
	// No proxy: this never leaves the computer.
	return &hermes{base, key, agent, &http.Client{Timeout: 30 * time.Second, Transport: &http.Transport{IdleConnTimeout: 30 * time.Second}, CheckRedirect: noRedirect}}
}

// hermesError is Hermes answering "no". Any other error means it could not be reached.
type hermesError struct {
	Status int
	Code   string
}

func (e *hermesError) Error() string {
	return fmt.Sprintf("hermes answered HTTP %d %s", e.Status, e.Code)
}

func (h *hermes) call(ctx context.Context, method, path string, headers map[string]string, body, reply any) error {
	var payload io.Reader
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			return err
		}
		payload = bytes.NewReader(data)
	}
	request, err := http.NewRequestWithContext(ctx, method, h.base+path, payload)
	if err != nil {
		return err
	}
	request.Header.Set("Authorization", "Bearer "+h.key)
	request.Header.Set("Content-Type", "application/json")
	for name, value := range headers {
		request.Header.Set(name, value)
	}
	response, err := h.http.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	content, err := io.ReadAll(io.LimitReader(response.Body, maxReplyBytes))
	if err != nil {
		return err
	}
	if response.StatusCode/100 == 2 {
		return json.Unmarshal(content, reply)
	}
	return &hermesError{response.StatusCode, errorCode(content)}
}

// errorCode reads both shapes Hermes uses: {"error":{"code":…}} and {"error":"…","code":…}.
func errorCode(content []byte) string {
	var nested struct {
		Error struct{ Code string }
	}
	if json.Unmarshal(content, &nested) == nil && nested.Error.Code != "" {
		return nested.Error.Code
	}
	var flat struct{ Code string }
	_ = json.Unmarshal(content, &flat)
	return flat.Code
}

func hasStatus(err error, status int) bool {
	var refused *hermesError
	return errors.As(err, &refused) && refused.Status == status
}

type hermesFeatures struct {
	RunSubmission    bool `json:"run_submission"`
	SessionResources bool `json:"session_resources"`
	RunsIdempotency  struct {
		Supported bool `json:"supported"`
	} `json:"runs_idempotency"`
}

// check proves that Hermes is up, the profile exists and the key is right.
func (h *hermes) check(ctx context.Context) (hermesFeatures, error) {
	var reply struct {
		Features hermesFeatures `json:"features"`
	}
	err := h.call(ctx, http.MethodGet, "/v1/capabilities", nil, nil, &reply)
	return reply.Features, err
}

type hermesSession struct {
	ID              string  `json:"id"`
	Title           string  `json:"title"`
	Preview         string  `json:"preview"`
	StartedAt       float64 `json:"started_at"`
	EndedAt         float64 `json:"ended_at"`
	LastActive      float64 `json:"last_active"`
	MessageCount    int     `json:"message_count"`
	Archived        bool    `json:"archived"`
	Hidden          bool    `json:"hidden"`
	IsInternalChild bool    `json:"is_internal_child"`
}

func (s hermesSession) private() bool { return s.Archived || s.Hidden || s.IsInternalChild }

func (s hermesSession) activeAt() float64 { return max(s.LastActive, s.EndedAt, s.StartedAt) }

func (h *hermes) summarize(s hermesSession) sessionSummary {
	title, _ := cutText(redact(cmp.Or(s.Title, s.Preview, "(no title)"), h.key), maxTitleChars)
	return sessionSummary{s.ID, title, isoTime(s.StartedAt), isoTime(s.activeAt()), s.MessageCount}
}

func isoTime(seconds float64) string {
	return time.UnixMilli(int64(seconds * 1000)).UTC().Format("2006-01-02T15:04:05.000Z")
}

// allSessions reads every session of the profile that passes keep, newest first.
func (h *hermes) allSessions(ctx context.Context, keep func(hermesSession) bool) ([]hermesSession, error) {
	found, seen := map[string]hermesSession{}, map[string]bool{}
	for page := range maxHermesPages {
		var reply struct {
			Data []hermesSession `json:"data"`
		}
		path := fmt.Sprintf("/api/sessions?limit=%d&offset=%d", hermesPageSize, page*hermesPageSize)
		if err := h.call(ctx, http.MethodGet, path, nil, nil, &reply); err != nil {
			return nil, offline(err)
		}
		before := len(seen)
		for _, session := range reply.Data {
			seen[session.ID] = true
			// Pinned sessions come back on every page, so the map also removes repeats.
			if !session.private() && keep(session) {
				found[session.ID] = session
			}
		}
		// Hermes also has a has_more, but it says false too early when a session is pinned.
		if len(reply.Data) < hermesPageSize || len(seen) == before {
			break
		}
	}
	sessions := make([]hermesSession, 0, len(found))
	for _, session := range found {
		sessions = append(sessions, session)
	}
	slices.SortFunc(sessions, compareSessions)
	return sessions, nil
}

func compareSessions(a, b hermesSession) int {
	return cmp.Or(cmp.Compare(b.activeAt(), a.activeAt()), cmp.Compare(a.ID, b.ID))
}

func (h *hermes) listSessions(ctx context.Context, input questionInput) (*sessionList, error) {
	after, before := 0.0, 0.0
	for _, bound := range []struct {
		text string
		into *float64
	}{{input.After, &after}, {input.Before, &before}} {
		if bound.text == "" {
			continue
		}
		at, err := parseTime(bound.text)
		if err != nil {
			return nil, err
		}
		*bound.into = float64(at.UnixMilli()) / 1000
	}
	var from *hermesSession
	if input.Cursor != "" {
		position, err := decodePosition(input.Cursor)
		if err != nil {
			return nil, errInvalidCursor
		}
		from = position
	}
	query := strings.ToLower(input.Query)
	sessions, err := h.allSessions(ctx, func(s hermesSession) bool {
		return h.agent.shares(s.ID) &&
			strings.Contains(strings.ToLower(h.summarize(s).Title), query) &&
			(input.After == "" || s.activeAt() >= after) &&
			(input.Before == "" || s.activeAt() < before) &&
			(from == nil || compareSessions(*from, s) < 0)
	})
	if err != nil {
		return nil, err
	}
	list := &sessionList{Sessions: []sessionSummary{}}
	for i, session := range sessions {
		if i == input.Limit {
			cursor := encodePosition(sessions[i-1])
			list.NextCursor = &cursor
			break
		}
		list.Sessions = append(list.Sessions, h.summarize(session))
	}
	return list, nil
}

// A list cursor is the place of the last session shown, so new sessions do not shift the pages.
func encodePosition(s hermesSession) string {
	place := strconv.FormatFloat(s.activeAt(), 'g', -1, 64) + " " + s.ID
	return base64.RawURLEncoding.EncodeToString([]byte(place))
}

func decodePosition(cursor string) (*hermesSession, error) {
	place, err := base64.RawURLEncoding.DecodeString(cursor)
	if err != nil {
		return nil, err
	}
	at, id, _ := strings.Cut(string(place), " ")
	seconds, err := strconv.ParseFloat(at, 64)
	if err != nil || !sessionIDPattern.MatchString(id) {
		return nil, errInvalidCursor
	}
	return &hermesSession{ID: id, LastActive: seconds}, nil
}

func parseTime(text string) (time.Time, error) {
	if at, err := time.Parse(time.DateOnly, text); err == nil {
		return at, nil
	}
	// The hub accepts times without seconds, such as 2026-12-29T10:15Z.
	if at, err := time.Parse("2006-01-02T15:04Z07:00", text); err == nil {
		return at, nil
	}
	return time.Parse(time.RFC3339, text)
}

type hermesMessage struct {
	Role             string          `json:"role"`
	Content          json.RawMessage `json:"content"`
	Timestamp        float64         `json:"timestamp"`
	ContentTruncated bool            `json:"content_truncated"`
}

type hermesMessages struct {
	Data       []hermesMessage `json:"data"`
	Pagination struct {
		HasMore    bool    `json:"has_more"`
		NextCursor *string `json:"next_cursor"`
	} `json:"pagination"`
}

func (h *hermes) messages(ctx context.Context, session, cursor string, limit int) (*hermesMessages, error) {
	query := url.Values{
		"limit":              {strconv.Itoa(limit)},
		"order":              {"latest"},
		"inline_images":      {"false"},
		"include_compacted":  {"true"},
		"tool_preview_chars": {strconv.Itoa(toolPreviewChars)},
	}
	if cursor != "" {
		query.Set("before_cursor", cursor)
	}
	var reply hermesMessages
	err := h.call(ctx, http.MethodGet, "/api/sessions/"+url.PathEscape(session)+"/messages?"+query.Encode(), nil, nil, &reply)
	switch {
	case hasStatus(err, http.StatusNotFound):
		return nil, errSessionNotFound
	case hasStatus(err, http.StatusBadRequest) && cursor != "":
		return nil, errInvalidCursor
	case err != nil:
		return nil, offline(err)
	}
	return &reply, nil
}

func (h *hermes) readSession(ctx context.Context, input questionInput) (*sessionPage, error) {
	// The same error for "not shared" and "does not exist", so ids cannot be probed.
	if !h.agent.shares(input.SessionID) {
		return nil, errSessionNotFound
	}
	var found struct {
		Session hermesSession `json:"session"`
	}
	err := h.call(ctx, http.MethodGet, "/api/sessions/"+url.PathEscape(input.SessionID), nil, nil, &found)
	if hasStatus(err, http.StatusNotFound) || (err == nil && found.Session.private()) {
		return nil, errSessionNotFound
	}
	if err != nil {
		return nil, offline(err)
	}
	newest, err := h.messages(ctx, input.SessionID, "", 1)
	if err != nil {
		return nil, err
	}
	for _, message := range newest.Data {
		found.Session.LastActive = max(found.Session.LastActive, message.Timestamp)
	}
	page := &sessionPage{Session: h.summarize(found.Session), Messages: []sessionMessage{}}
	page.Session.ID = input.SessionID

	limit, cursor := input.Limit, input.Cursor
	for {
		raw, err := h.messages(ctx, input.SessionID, cursor, limit)
		if err != nil {
			return nil, err
		}
		readable, fit := h.newestThatFit(raw.Data)
		if fit < len(raw.Data) {
			// Asking again for fewer keeps the cursor Hermes gives in step with what is shown.
			limit = fit
			continue
		}
		page.Messages, page.NextCursor = readable, nil
		if raw.Pagination.HasMore {
			page.NextCursor = raw.Pagination.NextCursor
		}
		if len(readable) > 0 || page.NextCursor == nil {
			return page, nil
		}
		// Only internal records on this page: look further back instead of returning nothing.
		cursor = *page.NextCursor
	}
}

// newestThatFit converts the newest messages within the page size. fit counts the records used,
// always at least one: a message too big for a page alone is cut.
func (h *hermes) newestThatFit(raw []hermesMessage) (messages []sessionMessage, fit int) {
	messages = []sessionMessage{}
	chars := 0
	for _, item := range slices.Backward(raw) {
		message, ok := h.convert(item)
		if ok {
			size := charCount(message.Text)
			if chars+size > maxPageChars {
				if fit > 0 {
					break
				}
				message.Text, message.Truncated = cutText(message.Text, maxPageChars)
			}
			chars += size
			messages = append(messages, message)
		}
		fit++
	}
	slices.Reverse(messages)
	return messages, fit
}

func (h *hermes) convert(raw hermesMessage) (sessionMessage, bool) {
	if raw.Role != "user" && raw.Role != "assistant" && raw.Role != "tool" {
		return sessionMessage{}, false
	}
	text := strings.TrimSpace(contentText(raw.Content))
	if text == "" {
		return sessionMessage{}, false
	}
	return sessionMessage{raw.Role, redact(text, h.key), isoTime(raw.Timestamp), raw.ContentTruncated}, true
}

// contentText reads a plain string or a list of parts, of which only the text matters here.
func contentText(content json.RawMessage) string {
	var text string
	if json.Unmarshal(content, &text) == nil {
		return text
	}
	var parts []struct{ Text string }
	_ = json.Unmarshal(content, &parts)
	var lines []string
	for _, part := range parts {
		if part.Text != "" {
			lines = append(lines, part.Text)
		}
	}
	return strings.Join(lines, "\n")
}

// offline keeps the reason for the local log and tells the hub only that Hermes did not serve.
func offline(err error) error { return fmt.Errorf("%w: %w", errOffline, err) }

type hermesRun struct {
	RunID    string         `json:"run_id"`
	Status   string         `json:"status"`
	Output   string         `json:"output"`
	Error    string         `json:"error"`
	Controls []hermesPrompt `json:"pending_controls"`
}

// hermesPrompt is a question Hermes stopped at. Only the kind "approval" is a command to allow.
type hermesPrompt struct {
	Kind        string `json:"kind"`
	PromptID    string `json:"prompt_id"`
	Generation  int    `json:"execution_generation"`
	Command     string `json:"command"`
	Description string `json:"description"`
	RunsOn      string `json:"runs_on"`
	// RemainingS is used instead of the deadline, which only means something on the clock of Hermes.
	RemainingS *float64 `json:"remaining_s"`
	// Any of these means there is more to approve than the command.
	ApprovalKind string          `json:"approval_kind"`
	FileDiff     json.RawMessage `json:"file_diff"`
	Jobs         json.RawMessage `json:"jobs"`
	Edit         json.RawMessage `json:"edit"`
}

// showsWhole says whether the owner would see everything by reading the command.
func (p hermesPrompt) showsWhole() bool {
	plain := p.ApprovalKind == "" && p.FileDiff == nil && p.Jobs == nil && p.Edit == nil
	return plain && strings.TrimSpace(p.Command) != "" && charCount(p.Command) <= maxCommandChars
}

// startRun is safe to repeat: the same key never starts a second run.
func (h *hermes) startRun(ctx context.Context, key, input string) (string, error) {
	var run hermesRun
	err := h.call(ctx, http.MethodPost, "/v1/runs", map[string]string{"Idempotency-Key": key}, map[string]string{"input": input}, &run)
	if err == nil && run.RunID == "" {
		err = errors.New("hermes did not return a run id")
	}
	return run.RunID, err
}

func (h *hermes) getRun(ctx context.Context, id string) (*hermesRun, error) {
	var run hermesRun
	if err := h.call(ctx, http.MethodGet, "/v1/runs/"+url.PathEscape(id), nil, nil, &run); err != nil {
		return nil, err
	}
	return &run, nil
}

// answerPrompt sends "once" or "deny", never one of the choices that would also cover later commands.
func (h *hermes) answerPrompt(ctx context.Context, runID string, prompt hermesPrompt, choice string) error {
	if choice != "once" {
		choice = "deny"
	}
	body := map[string]any{"request_id": prompt.PromptID, "execution_generation": prompt.Generation, "choice": choice}
	var reply struct{}
	return h.call(ctx, http.MethodPost, "/v1/runs/"+url.PathEscape(runID)+"/approval", nil, body, &reply)
}

// stopRun only asks: the run may go on for a while, or may have just ended by itself.
func (h *hermes) stopRun(ctx context.Context, runID string) error {
	var reply struct{}
	return h.call(ctx, http.MethodPost, "/v1/runs/"+url.PathEscape(runID)+"/stop", nil, map[string]any{}, &reply)
}
