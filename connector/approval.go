package main

import (
	"context"
	"errors"
	"strings"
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
	open  map[string]context.CancelFunc
}

// keep starts asking about new prompts and stops asking about the ones that are gone.
func (q *ownerQuestions) keep(ctx context.Context, prompts []hermesPrompt) {
	current := map[string]bool{}
	for _, prompt := range prompts {
		if prompt.Kind != "approval" || prompt.PromptID == "" {
			continue
		}
		current[prompt.PromptID] = true
		if q.open[prompt.PromptID] != nil {
			continue
		}
		asking, cancel := context.WithCancel(ctx)
		q.open[prompt.PromptID] = cancel
		q.c.jobs.Go(func() { q.settle(asking, prompt) })
	}
	for id, cancel := range q.open {
		if !current[id] {
			cancel()
			delete(q.open, id)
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
	if strings.TrimSpace(prompt.Command) == "" || charCount(prompt.Command) > maxCommandChars {
		q.c.log.Printf("task %s: denied a command that cannot be shown whole", q.item.TaskID)
		return "deny"
	}
	call := approvalCall{TaskID: q.item.TaskID, PromptID: prompt.PromptID, Command: prompt.Command}
	call.Description, _ = cutText(prompt.Description, maxDescriptionChars)
	if prompt.DeadlineAt > 0 {
		at := isoTime(prompt.DeadlineAt)
		call.ExpiresAt = &at
	}
	q.c.log.Printf("task %s waits for your approval on the Ramal page", q.item.TaskID)
	delay := q.c.minBackoff
	for ctx.Err() == nil {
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
