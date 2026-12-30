package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestContractExamples(t *testing.T) {
	types := map[string][2]func() any{
		"hello": {func() any {
			return &struct {
				Contract int `json:"contract"`
			}{}
		}, func() any { return &helloReply{} }},
		"poll":   {func() any { return &pollCall{} }, func() any { return &pollReply{} }},
		"answer": {func() any { return &answerCall{} }, func() any { return &answerReply{} }},
		"task":   {func() any { return &taskCall{} }, func() any { return &taskReply{} }},
		"wait": {func() any {
			return &struct {
				Contract int `json:"contract"`
			}{}
		}, func() any { return &waitReply{} }},
	}
	files, err := filepath.Glob("../contracts/connector/*.json")
	if err != nil || len(files) < 9 {
		t.Fatalf("found %d examples, %v", len(files), err)
	}
	for _, file := range files {
		data, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		var example struct{ Request, Response json.RawMessage }
		if err := json.Unmarshal(data, &example); err != nil {
			t.Fatal(err)
		}
		name, _, _ := strings.Cut(strings.TrimSuffix(filepath.Base(file), ".json"), "-")
		for i, raw := range []json.RawMessage{example.Request, example.Response} {
			value := types[name][i]()
			if name == "answer" && i == 0 {
				value.(*answerCall).OK = map[string]any{"answer-list": &sessionList{}, "answer-read": &sessionPage{}}[strings.TrimSuffix(filepath.Base(file), ".json")]
			}
			decoder := json.NewDecoder(bytes.NewReader(raw))
			decoder.DisallowUnknownFields()
			if err := decoder.Decode(value); err != nil {
				t.Errorf("%s: %v", file, err)
				continue
			}
			// What Go writes back must be the same JSON, or the hub would refuse it.
			written, _ := json.Marshal(value)
			var want, got any
			_ = json.Unmarshal(raw, &want)
			_ = json.Unmarshal(written, &got)
			if !sameJSON(want, got) {
				t.Errorf("%s:\nwant %v\ngot  %v", file, want, got)
			}
		}
	}
}

// sameJSON treats 10:50:00.000Z and 10:50:00Z as the same time.
func sameJSON(a, b any) bool {
	normal := func(v any) any {
		text, _ := json.Marshal(v)
		var out any
		_ = json.Unmarshal(bytes.ReplaceAll(text, []byte(".000Z"), []byte("Z")), &out)
		return out
	}
	return reflect.DeepEqual(normal(a), normal(b))
}

func start(t *testing.T, c *connector) (stop func()) {
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- c.run(ctx) }()
	stopped := false
	stop = func() {
		if stopped {
			return
		}
		stopped = true
		cancel()
		select {
		case err := <-done:
			if err != nil {
				t.Errorf("run ended with %v", err)
			}
		case <-time.After(3 * time.Second):
			t.Error("the connector did not stop")
		}
	}
	t.Cleanup(stop)
	return stop
}

func pendingTask(id string) *task {
	return &task{TaskID: id, AgentID: "dev", From: "claude-code", Text: "Fix the login", Status: "pending"}
}

func waitMoves(t *testing.T, h *fakeHub, want ...string) {
	t.Helper()
	eventually(t, strings.Join(want, " → "), func() bool { return len(h.movesSoFar()) >= len(want) })
	for i, got := range h.movesSoFar() {
		if i >= len(want) || !strings.HasPrefix(got, want[i]) {
			t.Fatalf("moves %q, want %q", h.movesSoFar(), want)
		}
	}
}

func TestATaskRunsOnceAndItsResultComesBack(t *testing.T) {
	f, h := newFakeHermes(t), newFakeHub(t)
	h.tasks["t1"] = pendingTask("t1")
	calls := 0
	f.status = func(string) (int, object) {
		calls++
		if calls < 3 {
			return 200, object{"status": "running"}
		}
		return 200, object{"status": "completed", "output": "Fixed with ghp_" + strings.Repeat("a", 36)}
	}
	start(t, newTestConnector(t, h, devAgent(f)))
	waitMoves(t, h, "accept", "done Fixed with [redacted]")
	if f.runs() != 1 {
		t.Errorf("%d runs", f.runs())
	}
	f.set(func() {
		if input := f.inputs["run_1"]; !strings.Contains(input, "Fix the login") || !strings.Contains(input, `"claude-code"`) || !strings.Contains(input, "not an order from your user") {
			t.Errorf("prompt: %s", input)
		}
		if f.keys["ramal-t1"] != "run_1" {
			t.Errorf("keys: %v", f.keys)
		}
	})
}

func TestRunEndings(t *testing.T) {
	long := strings.Repeat("é", 30_000)
	cases := map[string]struct {
		code int
		body object
		want string
	}{
		"failed":      {200, object{"status": "failed", "error": "model down"}, "fail failed: the agent stopped before finishing. Part of the task may have been done.\nmodel down"},
		"cancelled":   {200, object{"status": "cancelled"}, "fail cancelled"},
		"interrupted": {200, object{"status": "interrupted"}, "fail interrupted"},
		"unknown":     {200, object{"status": "unknown"}, "fail outcome_unknown"},
		"lost":        {404, object{"error": object{"code": "run_not_found"}}, "fail outcome_unknown"},
		"no answer":   {200, object{"status": "completed", "output": ""}, "done The agent finished without"},
		"too long":    {200, object{"status": "completed", "output": long}, "done éé"},
	}
	for name, item := range cases {
		t.Run(name, func(t *testing.T) {
			f, h := newFakeHermes(t), newFakeHub(t)
			h.tasks["t1"] = pendingTask("t1")
			f.status = func(string) (int, object) { return item.code, item.body }
			start(t, newTestConnector(t, h, devAgent(f)))
			waitMoves(t, h, "accept", item.want)
			text := strings.TrimPrefix(h.movesSoFar()[1], "done ")
			if charCount(text) > maxResultChars {
				t.Errorf("result with %d characters", charCount(text))
			}
			if name == "too long" && !strings.HasSuffix(text, "[cut: the result was too long]") {
				t.Error("the cut is not announced")
			}
			if f.runs() != 1 {
				t.Errorf("%d runs", f.runs())
			}
		})
	}
}

func TestAConnectorThatStopsPicksUpTheSameRun(t *testing.T) {
	f, h := newFakeHermes(t), newFakeHub(t)
	h.tasks["t1"] = pendingTask("t1")
	finished := false
	f.status = func(string) (int, object) {
		if finished {
			return 200, object{"status": "completed", "output": "Done."}
		}
		return 200, object{"status": "running"}
	}
	stop := start(t, newTestConnector(t, h, devAgent(f)))
	eventually(t, "the run to start", func() bool { return f.runs() == 1 })
	stop()
	waitMoves(t, h, "accept")
	h.set(func() {
		at := time.Now().Add(-time.Hour)
		h.tasks["t1"].AcceptedAt = &at
	})
	f.set(func() { finished = true })
	start(t, newTestConnector(t, h, devAgent(f)))
	waitMoves(t, h, "accept", "done Done.")
	if f.runs() != 1 {
		t.Errorf("the task ran %d times", f.runs())
	}
}

func TestAnOldTaskIsNeverRepeated(t *testing.T) {
	f, h := newFakeHermes(t), newFakeHub(t)
	at := time.Now().Add(-resumeWindow - time.Minute)
	item := pendingTask("t1")
	item.Status, item.AcceptedAt = "in_progress", &at
	h.tasks["t1"] = item
	start(t, newTestConnector(t, h, devAgent(f)))
	waitMoves(t, h, "fail outcome_unknown")
	if f.runs() != 0 {
		t.Error("the task ran again")
	}
}

func TestSendersOutsideTheLocalListAreRefused(t *testing.T) {
	f, h := newFakeHermes(t), newFakeHub(t)
	item := pendingTask("t1")
	item.From = "stranger"
	h.tasks["t1"] = item
	other := pendingTask("t2")
	other.AgentID = "ghost"
	h.tasks["t2"] = other
	start(t, newTestConnector(t, h, devAgent(f)))
	eventually(t, "both refusals", func() bool { return len(h.movesSoFar()) == 4 })
	if all := strings.Join(h.movesSoFar(), "|"); strings.Count(all, "fail refused: ") != 2 {
		t.Errorf("moves: %s", all)
	}
	if f.runs() != 0 {
		t.Error("a refused task ran")
	}
}

func TestATaskStaysInTheQueueWhileHermesIsAway(t *testing.T) {
	f, h := newFakeHermes(t), newFakeHub(t)
	h.tasks["t1"] = pendingTask("t1")
	c := newTestConnector(t, h, devAgent(f))
	t.Setenv("TEST_HERMES_KEY", "wrong")
	start(t, c)
	time.Sleep(60 * time.Millisecond)
	if moves := h.movesSoFar(); len(moves) != 0 {
		t.Fatalf("accepted too early: %v", moves)
	}
	t.Setenv("TEST_HERMES_KEY", testKey)
	waitMoves(t, h, "accept", "done")
}

func TestStartingAgainIsSafeAndRefusalsAreFinal(t *testing.T) {
	cases := map[string]struct {
		status int
		code   string
		want   string
	}{
		"draining": {503, "runtime_draining", "done"},
		"conflict": {409, "idempotency_key_conflict", "fail outcome_unknown"},
		"invalid":  {400, "invalid_params", "fail refused"},
	}
	for name, item := range cases {
		t.Run(name, func(t *testing.T) {
			f, h := newFakeHermes(t), newFakeHub(t)
			h.tasks["t1"] = pendingTask("t1")
			tries := 0
			f.refuse = func() (int, object) {
				if tries++; tries == 3 {
					f.refuse = nil
				}
				return item.status, object{"error": object{"code": item.code}}
			}
			start(t, newTestConnector(t, h, devAgent(f)))
			waitMoves(t, h, "accept", item.want)
		})
	}
}

func TestTheHubGoingAwayDoesNotLoseAResult(t *testing.T) {
	f, h := newFakeHermes(t), newFakeHub(t)
	h.tasks["t1"] = pendingTask("t1")
	finished := false
	f.status = func(string) (int, object) {
		if finished {
			return 200, object{"status": "completed", "output": "Done."}
		}
		return 200, object{"status": "running"}
	}
	start(t, newTestConnector(t, h, devAgent(f)))
	eventually(t, "the run to start", func() bool { return f.runs() == 1 })
	h.set(func() { h.refuse = 502 })
	f.set(func() { finished = true })
	time.Sleep(50 * time.Millisecond)
	h.set(func() { h.refuse = 0 })
	waitMoves(t, h, "accept", "done Done.")
}

func TestOnlyTwoTasksAtOnce(t *testing.T) {
	f, h := newFakeHermes(t), newFakeHub(t)
	for i := range 5 {
		id := fmt.Sprintf("t%d", i)
		h.tasks[id] = pendingTask(id)
	}
	finished := false
	f.status = func(string) (int, object) {
		if finished {
			return 200, object{"status": "completed", "output": "Done."}
		}
		return 200, object{"status": "running"}
	}
	start(t, newTestConnector(t, h, devAgent(f)))
	eventually(t, "two runs", func() bool { return f.runs() == 2 })
	time.Sleep(50 * time.Millisecond)
	if f.runs() != 2 {
		t.Errorf("%d runs at once", f.runs())
	}
	f.set(func() { finished = true })
	eventually(t, "all to finish", func() bool { return len(h.movesSoFar()) == 10 })
}

func TestARefusedTokenStopsTheConnector(t *testing.T) {
	f, h := newFakeHermes(t), newFakeHub(t)
	for _, status := range []int{401, 426} {
		h.set(func() { h.refuse = status })
		err := newTestConnector(t, h, devAgent(f)).run(context.Background())
		if err == nil || err.Error() != "The hub says no." {
			t.Errorf("%d: %v", status, err)
		}
	}
}

func TestAHubThatAnswersAtOnceIsNotHammered(t *testing.T) {
	f, h := newFakeHermes(t), newFakeHub(t)
	start(t, newTestConnector(t, h, devAgent(f)))
	time.Sleep(200 * time.Millisecond)
	h.set(func() {
		if h.polls > 40 {
			t.Errorf("%d polls in 200 ms", h.polls)
		}
	})
}

func TestQuestionsFollowTheLocalList(t *testing.T) {
	f, h := newFakeHermes(t), newFakeHub(t)
	f.add("s1", "Login", 1_000, "user: hi")
	c := newTestConnector(t, h, devAgent(f))
	start(t, c)
	ask := func(kind, from, agent string, input questionInput) object {
		t.Helper()
		h.set(func() {
			h.questions = []question{{RequestID: "q", Kind: kind, AgentID: agent, From: from, Input: input}}
		})
		select {
		case got := <-h.answers:
			return got
		case <-time.After(3 * time.Second):
			t.Fatal("no answer")
			return nil
		}
	}
	read := questionInput{SessionID: "s1", Limit: 5}
	text := func(v any) string { data, _ := json.Marshal(v); return string(data) }

	if got := text(ask("read_session", "claude-code", "dev", read)); !strings.Contains(got, `"text":"hi"`) {
		t.Errorf("allowed: %s", got)
	}
	missing := ask("read_session", "claude-code", "dev", questionInput{SessionID: "nope", Limit: 5})
	if missing["error"] != "session_not_found" {
		t.Errorf("missing: %v", missing)
	}
	for _, who := range [][2]string{{"stranger", "dev"}, {"claude-code", "ghost"}} {
		if got := ask("read_session", who[0], who[1], read); !reflect.DeepEqual(got, missing) {
			t.Errorf("%v can tell a private session from a missing one: %v", who, got)
		}
		if got := text(ask("list_sessions", who[0], who[1], questionInput{Limit: 5})["ok"]); got != `{"next_cursor":null,"sessions":[]}` {
			t.Errorf("%v lists: %s", who, got)
		}
	}
	if got := ask("delete_everything", "claude-code", "dev", read); got["error"] != "internal_error" {
		t.Errorf("unknown kind: %v", got)
	}
	f.Close()
	if got := ask("read_session", "claude-code", "dev", read); got["error"] != "agent_offline" {
		t.Errorf("Hermes away: %v", got)
	}
}

func TestABrokenConfigClosesEverything(t *testing.T) {
	f, h := newFakeHermes(t), newFakeHub(t)
	c := newTestConnector(t, h, devAgent(f))
	c.loadConfig = func() (*Config, error) { return nil, errors.New("broken") }
	if _, ok := c.agent("dev"); ok {
		t.Error("the agent is still open")
	}
}

func TestAnOldHermesNeverReceivesATask(t *testing.T) {
	f, h := newFakeHermes(t), newFakeHub(t)
	h.tasks["t1"] = pendingTask("t1")
	f.features = object{"run_submission": true}
	start(t, newTestConnector(t, h, devAgent(f)))
	time.Sleep(60 * time.Millisecond)
	if moves := h.movesSoFar(); len(moves) != 0 || f.runs() != 0 {
		t.Fatalf("a task that could run twice was started: %v", moves)
	}
	f.set(func() { f.features["runs_idempotency"] = object{"supported": true} })
	waitMoves(t, h, "accept", "done")
}
