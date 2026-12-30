package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
	"unicode/utf16"
)

// contract is the version of the hub API this connector speaks. See contracts/connector.
const contract = 1

const (
	maxPageChars   = 40_000
	maxResultChars = 20_000
	maxReplyBytes  = 32 << 20
)

type helloReply struct {
	Contract    int      `json:"contract"`
	ConnectorID string   `json:"connector_id"`
	Agents      []string `json:"agents"`
}

type pollCall struct {
	Contract int      `json:"contract"`
	Instance string   `json:"instance"`
	Busy     []string `json:"busy"`
	Room     int      `json:"room"`
}

type pollReply struct {
	Requests []question `json:"requests"`
	Tasks    []task     `json:"tasks"`
}

type question struct {
	RequestID string        `json:"request_id"`
	Kind      string        `json:"kind"`
	AgentID   string        `json:"agent_id"`
	From      string        `json:"from"`
	Input     questionInput `json:"input"`
}

type questionInput struct {
	SessionID string `json:"session_id,omitempty"`
	Query     string `json:"query,omitempty"`
	After     string `json:"after,omitempty"`
	Before    string `json:"before,omitempty"`
	Cursor    string `json:"cursor,omitempty"`
	Limit     int    `json:"limit"`
}

type task struct {
	TaskID     string     `json:"task_id"`
	AgentID    string     `json:"agent_id"`
	From       string     `json:"from"`
	Text       string     `json:"text"`
	Status     string     `json:"status"`
	AcceptedAt *time.Time `json:"accepted_at"`
	// Approved means the owner read this very text. False means the hub trusts the pair.
	Approved bool `json:"approved"`
}

type answerCall struct {
	Contract  int    `json:"contract"`
	RequestID string `json:"request_id"`
	OK        any    `json:"ok,omitempty"`
	Error     string `json:"error,omitempty"`
}

type answerReply struct {
	Accepted bool `json:"accepted"`
}

type taskCall struct {
	Contract int    `json:"contract"`
	Instance string `json:"instance"`
	TaskID   string `json:"task_id"`
	Action   string `json:"action"`
	Text     string `json:"text,omitempty"`
}

type taskReply struct {
	TaskID string `json:"task_id"`
	Status string `json:"status"`
}

// approvalCall asks the owner about one command. It is repeated until there is a choice.
type approvalCall struct {
	Contract    int     `json:"contract"`
	Instance    string  `json:"instance"`
	TaskID      string  `json:"task_id"`
	PromptID    string  `json:"prompt_id"`
	Command     string  `json:"command"`
	Description string  `json:"description"`
	ExpiresAt   *string `json:"expires_at"`
}

type approvalReply struct {
	Choice *string `json:"choice"`
}

type waitReply struct {
	ToDo    int `json:"to_do"`
	Results int `json:"results"`
}

type sessionSummary struct {
	ID           string `json:"id"`
	Title        string `json:"title"`
	StartedAt    string `json:"started_at"`
	LastActiveAt string `json:"last_active_at"`
	MessageCount int    `json:"message_count"`
}

type sessionList struct {
	Sessions   []sessionSummary `json:"sessions"`
	NextCursor *string          `json:"next_cursor"`
}

type sessionMessage struct {
	Role      string `json:"role"`
	Text      string `json:"text"`
	At        string `json:"at"`
	Truncated bool   `json:"truncated,omitempty"`
}

type sessionPage struct {
	Session    sessionSummary   `json:"session"`
	Messages   []sessionMessage `json:"messages"`
	NextCursor *string          `json:"next_cursor"`
}

// hubError is the hub answering "no". Any other error means the hub could not be reached.
type hubError struct {
	Status  int
	Code    string
	Message string
}

func (e *hubError) Error() string { return e.Message }

// fatal is true when trying again cannot help: a wrong token or an old version.
func (e *hubError) fatal() bool {
	return e.Status == http.StatusUnauthorized || e.Status == http.StatusUpgradeRequired
}

type hubClient struct {
	base  string
	token string
	http  *http.Client
	// computer is needed only to poll and to change tasks. See computerID.
	computer string
}

func newHubClient(base, token string) *hubClient {
	return &hubClient{
		base:  strings.TrimSuffix(base, "/"),
		token: token,
		http:  &http.Client{Timeout: 40 * time.Second, CheckRedirect: noRedirect},
	}
}

// noRedirect stops a redirect from carrying a secret somewhere else.
func noRedirect(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }

func (h *hubClient) call(ctx context.Context, path string, body, reply any) error {
	data, err := json.Marshal(body)
	if err != nil {
		return err
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, h.base+path, bytes.NewReader(data))
	if err != nil {
		return err
	}
	request.Header.Set("Authorization", "Bearer "+h.token)
	request.Header.Set("Content-Type", "application/json")
	response, err := h.http.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	content, err := io.ReadAll(io.LimitReader(response.Body, maxReplyBytes))
	if err != nil {
		return err
	}
	if response.StatusCode == http.StatusOK {
		return json.Unmarshal(content, reply)
	}
	var failure struct {
		Error struct{ Code, Message string }
	}
	if json.Unmarshal(content, &failure) != nil || failure.Error.Code == "" {
		return fmt.Errorf("the hub address answered HTTP %d, which is not a Ramal hub answer", response.StatusCode)
	}
	return &hubError{response.StatusCode, failure.Error.Code, failure.Error.Message}
}

func (h *hubClient) hello(ctx context.Context) (reply helloReply, err error) {
	err = h.call(ctx, "/connector/hello", map[string]int{"contract": contract}, &reply)
	return reply, err
}

func (h *hubClient) poll(ctx context.Context, busy []string, room int) (reply pollReply, err error) {
	err = h.call(ctx, "/connector/poll", pollCall{contract, h.computer, busy, room}, &reply)
	return reply, err
}

func (h *hubClient) answer(ctx context.Context, call answerCall) (reply answerReply, err error) {
	call.Contract = contract
	err = h.call(ctx, "/connector/answer", call, &reply)
	return reply, err
}

func (h *hubClient) moveTask(ctx context.Context, id, action, text string) (reply taskReply, err error) {
	err = h.call(ctx, "/connector/task", taskCall{contract, h.computer, id, action, text}, &reply)
	return reply, err
}

func (h *hubClient) askOwner(ctx context.Context, call approvalCall) (reply approvalReply, err error) {
	call.Contract, call.Instance = contract, h.computer
	err = h.call(ctx, "/connector/approval", call, &reply)
	return reply, err
}

func (h *hubClient) wait(ctx context.Context) (reply waitReply, err error) {
	err = h.call(ctx, "/wait", map[string]int{"contract": contract}, &reply)
	return reply, err
}

func isFatal(err error) bool {
	var refused *hubError
	return errors.As(err, &refused) && refused.fatal()
}

// charCount counts like JavaScript does, because the hub checks its limits that way.
func charCount(text string) (count int) {
	for _, r := range text {
		count += utf16.RuneLen(r)
	}
	return count
}

// cutText keeps whole characters, so an emoji is never split.
func cutText(text string, limit int) (string, bool) {
	count := 0
	for i, r := range text {
		if count += utf16.RuneLen(r); count > limit {
			return text[:i], true
		}
	}
	return text, false
}
