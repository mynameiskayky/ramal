package main

import (
	"context"
	"errors"
	"time"
)

const (
	maxCommandChars     = 20_000
	maxDescriptionChars = 1_000
)

// ownerQuestions carries the commands one run stopped at to the owner, and the answers back.
// The hub only relays: the run it belongs to and the two possible answers are fixed here.
type ownerQuestions struct {
	c     *connector
	local *hermes
	item  task
	runID string
	open  map[promptKey]context.CancelFunc
	// warned is set once Hermes waits for something that is not a command.
	warned bool
}

// promptKey ties an answer to everything the owner saw, not only to an id.
type promptKey struct {
	id         string
	generation int
	command    string
}

// keep starts asking about new prompts and stops asking about the ones that are gone.
func (q *ownerQuestions) keep(ctx context.Context, waiting bool, prompts []hermesPrompt) {
	current := map[promptKey]bool{}
	for _, prompt := range prompts {
		if prompt.Kind != "approval" || prompt.PromptID == "" {
			continue
		}
		key := promptKey{prompt.PromptID, prompt.Generation, prompt.Command}
		current[key] = true
		if q.open[key] != nil {
			continue
		}
		asking, cancel := context.WithCancel(ctx)
		q.open[key] = cancel
		q.c.jobs.Go(func() { q.settle(asking, prompt) })
	}
	if waiting && len(current) == 0 && !q.warned {
		q.warned = true
		q.c.log.Printf("task %s: Hermes waits for something that only it can show. Answer it there", q.item.TaskID)
	}
	for key, cancel := range q.open {
		if !current[key] {
			cancel()
			delete(q.open, key)
		}
	}
}

func (q *ownerQuestions) settle(ctx context.Context, prompt hermesPrompt) {
	choice := q.ask(ctx, prompt)
	if choice == "" {
		return
	}
	delay := q.c.minBackoff
	for ctx.Err() == nil {
		err := q.local.answerPrompt(ctx, q.runID, prompt, choice)
		var refused *hermesError
		if err == nil {
			q.c.log.Printf("task %s: command answered with %q", q.item.TaskID, choice)
			return
		}
		if errors.As(err, &refused) && refused.Status < 500 {
			q.c.log.Printf("task %s: Hermes no longer takes this answer: %v", q.item.TaskID, err)
			return
		}
		// The answer names this one prompt, so repeating it cannot allow anything else.
		delay = q.c.pause(ctx, delay)
	}
}

// ask returns "once", "deny", or "" when there is nobody to ask. Then Hermes gives up by itself,
// which counts as a no.
func (q *ownerQuestions) ask(ctx context.Context, prompt hermesPrompt) string {
	// The owner decides about what is on the screen, so what does not fit there whole is not allowed.
	if !prompt.showsWhole() {
		q.c.log.Printf("task %s: denied a request that the page cannot show whole", q.item.TaskID)
		return "deny"
	}
	call := approvalCall{TaskID: q.item.TaskID, PromptID: prompt.PromptID, Command: prompt.Command}
	call.Description, _ = cutText(prompt.Description, maxDescriptionChars-100)
	if prompt.RunsOn != "" {
		runsOn, _ := cutText(prompt.RunsOn, 50)
		call.Description += " (runs on: " + runsOn + ")"
	}
	seen := time.Now()
	q.c.log.Printf("task %s waits for your approval on the Ramal page", q.item.TaskID)
	delay := q.c.minBackoff
	for ctx.Err() == nil {
		if prompt.RemainingS != nil {
			left := max(0, int(*prompt.RemainingS-time.Since(seen).Seconds()))
			call.ExpiresInS = &left
		}
		started := time.Now()
		reply, err := q.c.hub.askOwner(ctx, call)
		if err == nil && reply.Choice != nil {
			return *reply.Choice
		}
		var refused *hubError
		if errors.As(err, &refused) && refused.Status < 500 {
			q.c.log.Printf("task %s: the hub cannot ask about this command: %s", q.item.TaskID, refused.Code)
			return ""
		}
		if err == nil && time.Since(started) >= q.c.minBackoff {
			delay = q.c.minBackoff
			continue
		}
		delay = q.c.pause(ctx, delay)
	}
	return ""
}
