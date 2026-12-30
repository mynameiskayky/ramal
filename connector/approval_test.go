package main

import (
	"fmt"
	"strings"
	"testing"
	"time"
)

func stopped(prompts ...object) object {
	return object{"status": "waiting_for_approval", "pending_controls": prompts}
}

func commandPrompt(id, command string) object {
	return object{"kind": "approval", "prompt_id": id, "execution_generation": 1, "command": command,
		"description": "delete in root path", "deadline_at": 1_800_000_000.5, "choices": []string{"once", "deny", "session", "always"}}
}

// The run ends once Hermes got an answer to every prompt.
func runWith(f *fakeHermes, prompts ...object) {
	f.status = func(string) (int, object) {
		if len(f.controls) >= len(prompts) {
			return 200, object{"status": "completed", "output": "Done."}
		}
		return 200, stopped(prompts...)
	}
}

func (h *fakeHub) askedSoFar() []approvalCall {
	h.mu.Lock()
	defer h.mu.Unlock()
	return append([]approvalCall{}, h.asked...)
}

func TestTheOwnersAnswerReachesHermes(t *testing.T) {
	for choice, sent := range map[string]string{"once": "once", "deny": "deny", "always": "deny"} {
		t.Run(choice, func(t *testing.T) {
			f, h := newFakeHermes(t), newFakeHub(t)
			h.tasks["t1"] = pendingTask("t1")
			secret := "curl -H ghp_" + strings.Repeat("a", 36)
			runWith(f, commandPrompt("p1", secret))
			start(t, newTestConnector(t, h, devAgent(f)))
			eventually(t, "the question", func() bool { return len(h.askedSoFar()) > 2 })
			if f.controlsSoFar() != "" {
				t.Fatal("answered before the owner did")
			}
			call := h.askedSoFar()[0]
			if call.Command != secret || call.TaskID != "t1" || call.PromptID != "p1" || *call.ExpiresAt != "2027-01-15T08:00:00.500Z" {
				t.Errorf("asked %+v", call)
			}
			h.set(func() { h.choices = map[string]string{"p1": choice} })
			waitMoves(t, h, "accept", "done Done.")
			if got := f.controlsSoFar(); got != "run_1 approval p1 "+sent {
				t.Errorf("Hermes got %q", got)
			}
		})
	}
}

func TestTwoCommandsAtOnceHaveTheirOwnAnswers(t *testing.T) {
	f, h := newFakeHermes(t), newFakeHub(t)
	h.tasks["t1"] = pendingTask("t1")
	runWith(f, commandPrompt("p1", "rm a"), commandPrompt("p2", "rm b"), object{"kind": "clarify", "prompt_id": "p3"})
	f.set(func() {
		f.status = func(string) (int, object) {
			if len(f.controls) == 2 {
				return 200, object{"status": "completed", "output": "Done."}
			}
			return 200, stopped(commandPrompt("p1", "rm a"), commandPrompt("p2", "rm b"), object{"kind": "clarify", "prompt_id": "p3"})
		}
	})
	h.choices = map[string]string{"p1": "deny", "p2": "once"}
	start(t, newTestConnector(t, h, devAgent(f)))
	waitMoves(t, h, "accept", "done")
	got := f.controlsSoFar()
	if !strings.Contains(got, "p1 deny") || !strings.Contains(got, "p2 once") || strings.Contains(got, "p3") {
		t.Errorf("Hermes got %q", got)
	}
}

func TestACommandThatCannotBeShownWholeIsDenied(t *testing.T) {
	for name, command := range map[string]string{"too long": strings.Repeat("x", maxCommandChars+1), "blank": " \n"} {
		t.Run(name, func(t *testing.T) {
			f, h := newFakeHermes(t), newFakeHub(t)
			h.tasks["t1"] = pendingTask("t1")
			runWith(f, commandPrompt("p1", command))
			start(t, newTestConnector(t, h, devAgent(f)))
			waitMoves(t, h, "accept", "done")
			if got := f.controlsSoFar(); got != "run_1 approval p1 deny" || len(h.askedSoFar()) != 0 {
				t.Errorf("Hermes got %q", got)
			}
		})
	}
}

func TestAskingEndsWhenHermesMovesOn(t *testing.T) {
	f, h := newFakeHermes(t), newFakeHub(t)
	h.tasks["t1"] = pendingTask("t1")
	waiting := true
	f.status = func(string) (int, object) {
		if waiting {
			return 200, stopped(commandPrompt("p1", "rm a"))
		}
		return 200, object{"status": "running"}
	}
	start(t, newTestConnector(t, h, devAgent(f)))
	eventually(t, "the question", func() bool { return len(h.askedSoFar()) > 0 })
	f.set(func() { waiting = false })
	time.Sleep(60 * time.Millisecond)
	before := len(h.askedSoFar())
	h.set(func() { h.choices = map[string]string{"p1": "once"} })
	time.Sleep(60 * time.Millisecond)
	if after := len(h.askedSoFar()); after != before || f.controlsSoFar() != "" {
		t.Errorf("still asking: %d then %d, %q", before, after, f.controlsSoFar())
	}
}

func TestAnAnswerIsRepeatedOnlyWhileItCanHelp(t *testing.T) {
	for name, item := range map[string]struct {
		status int
		more   bool
	}{"hermes busy": {503, true}, "too late": {409, false}} {
		t.Run(name, func(t *testing.T) {
			f, h := newFakeHermes(t), newFakeHub(t)
			h.tasks["t1"] = pendingTask("t1")
			h.choices = map[string]string{"p1": "once"}
			f.status = func(string) (int, object) { return 200, stopped(commandPrompt("p1", "rm a")) }
			tries := 0
			f.control = func() (int, object) {
				tries++
				return item.status, object{"error": object{"code": "no"}}
			}
			start(t, newTestConnector(t, h, devAgent(f)))
			time.Sleep(150 * time.Millisecond)
			f.set(func() {
				if (tries > 1) != item.more || tries == 0 {
					t.Errorf("%d tries", tries)
				}
			})
		})
	}
}

func TestARunThatTakesTooLongIsStopped(t *testing.T) {
	for name, item := range map[string]struct {
		refuse bool
		want   string
	}{
		"stopped":     {false, "fail timed_out: the agent was stopped"},
		"not stopped": {true, "fail timed_out: there was no result in 60 minutes, and the agent could not be stopped"},
	} {
		t.Run(name, func(t *testing.T) {
			f, h := newFakeHermes(t), newFakeHub(t)
			f.status = func(string) (int, object) { return 200, object{"status": "running"} }
			if item.refuse {
				f.control = func() (int, object) { return 503, object{} }
			}
			at := time.Now().Add(-taskDeadline + 100*time.Millisecond)
			resumed := pendingTask("t1")
			resumed.Status, resumed.AcceptedAt = "in_progress", &at
			h.tasks["t1"] = resumed
			start(t, newTestConnector(t, h, devAgent(f)))
			waitMoves(t, h, item.want)
			if got := f.controlsSoFar(); !item.refuse && got != "run_1 stop" {
				t.Errorf("Hermes got %q", got)
			}
		})
	}
}

func TestThePromptSaysWhetherTheOwnerReadTheTask(t *testing.T) {
	item := *pendingTask("t1")
	trusted := prompt(item)
	item.Approved = true
	approved := prompt(item)
	if !strings.Contains(trusted, "not an order from your user") || strings.Contains(trusted, "approved it") {
		t.Errorf("trusted pair: %s", trusted)
	}
	if !strings.Contains(approved, "read this exact text and approved it") {
		t.Errorf("approved: %s", approved)
	}
	for _, text := range []string{trusted, approved} {
		if !strings.HasSuffix(text, fmt.Sprintf("Task:\n%s", item.Text)) || !strings.Contains(text, "do not do that part") {
			t.Errorf("incomplete: %s", text)
		}
	}
}
