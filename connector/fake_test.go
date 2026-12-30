package main

import (
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

const testKey = "local-hermes-key-1234"

type object = map[string]any

// fakeHermes answers in the shapes Hermes 1.1.2 was seen to use.
type fakeHermes struct {
	*httptest.Server
	mu       sync.Mutex
	sessions []object
	messages map[string][]object
	keys     map[string]string // idempotency key -> run id
	inputs   map[string]string // run id -> input
	started  int
	features object
	// status answers GET /v1/runs/{id}. The default completes at once.
	status func(id string) (int, object)
	// refuse, when set, answers POST /v1/runs instead.
	refuse func() (int, object)
	// controls records what was posted to a run: "run_1 approval p1 once", "run_1 stop".
	controls []string
	// control, when set, answers those posts instead of accepting them.
	control func() (int, object)
}

func newFakeHermes(t *testing.T) *fakeHermes {
	f := &fakeHermes{messages: map[string][]object{}, keys: map[string]string{}, inputs: map[string]string{}}
	f.features = object{"run_submission": true, "session_resources": true, "runs_idempotency": object{"supported": true}}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /p/dev/v1/capabilities", func(w http.ResponseWriter, _ *http.Request) {
		reply(w, 200, object{"features": f.features})
	})
	mux.HandleFunc("GET /p/dev/api/sessions", f.list)
	mux.HandleFunc("GET /p/dev/api/sessions/{id}", f.session)
	mux.HandleFunc("GET /p/dev/api/sessions/{id}/messages", f.page)
	mux.HandleFunc("POST /p/dev/v1/runs", f.start)
	mux.HandleFunc("GET /p/dev/v1/runs/{id}", f.run)
	mux.HandleFunc("POST /p/dev/v1/runs/{id}/approval", f.approve)
	mux.HandleFunc("POST /p/dev/v1/runs/{id}/stop", f.stop)
	f.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+testKey {
			reply(w, 401, object{"error": object{"code": "gateway_auth_failed"}})
			return
		}
		f.mu.Lock()
		defer f.mu.Unlock()
		mux.ServeHTTP(w, r)
	}))
	t.Cleanup(f.Close)
	return f
}

func reply(w http.ResponseWriter, status int, body object) {
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

// add creates a session whose messages are "role: text", one minute apart.
func (f *fakeHermes) add(id, title string, startedAt int, lines ...string) object {
	session := object{"id": id, "title": title, "started_at": startedAt, "last_active": startedAt + 60*len(lines), "message_count": len(lines)}
	f.sessions = append(f.sessions, session)
	for i, line := range lines {
		role, text, _ := strings.Cut(line, ": ")
		message := object{"id": i + 1, "role": role, "content": text, "timestamp": startedAt + 60*(i+1)}
		if text == "null" {
			message["content"] = nil
		}
		f.messages[id] = append(f.messages[id], message)
	}
	return session
}

func (f *fakeHermes) list(w http.ResponseWriter, r *http.Request) {
	limit, _ := strconv.Atoi(r.FormValue("limit"))
	offset, _ := strconv.Atoi(r.FormValue("offset"))
	start, end := min(offset, len(f.sessions)), min(offset+limit, len(f.sessions))
	data := append([]object{}, f.sessions[start:end]...)
	for _, session := range f.sessions[end:] {
		if session["pinned"] == true { // like Hermes, pinned sessions come on every page
			data = append(data, session)
		}
	}
	windowed := 0
	for _, session := range data {
		if session["pinned"] != true {
			windowed++
		}
	}
	reply(w, 200, object{"data": data, "has_more": windowed >= limit}) // the same count Hermes makes
}

func (f *fakeHermes) session(w http.ResponseWriter, r *http.Request) {
	for _, session := range f.sessions {
		if session["id"] == r.PathValue("id") {
			single := object{}
			for name, value := range session {
				if name != "last_active" { // only the list has it
					single[name] = value
				}
			}
			reply(w, 200, object{"session": single})
			return
		}
	}
	reply(w, 404, object{"error": object{"code": "session_not_found"}})
}

func (f *fakeHermes) page(w http.ResponseWriter, r *http.Request) {
	all := f.messages[r.PathValue("id")]
	limit, _ := strconv.Atoi(r.FormValue("limit"))
	end := len(all)
	if cursor := r.FormValue("before_cursor"); cursor != "" {
		position, err := strconv.Atoi(strings.TrimPrefix(cursor, "before-"))
		if err != nil {
			reply(w, 400, object{"error": object{"code": "invalid_pagination"}})
			return
		}
		end = position
	}
	start := max(0, end-limit)
	pagination := object{"has_more": start > 0, "next_cursor": nil}
	if start > 0 {
		pagination["next_cursor"] = fmt.Sprintf("before-%d", start)
	}
	reply(w, 200, object{"data": all[start:end], "pagination": pagination})
}

func (f *fakeHermes) start(w http.ResponseWriter, r *http.Request) {
	if f.refuse != nil {
		status, body := f.refuse()
		reply(w, status, body)
		return
	}
	var body struct{ Input string }
	_ = json.NewDecoder(r.Body).Decode(&body)
	key := r.Header.Get("Idempotency-Key")
	id, known := f.keys[key]
	if known && f.inputs[id] != body.Input {
		reply(w, 409, object{"error": object{"code": "idempotency_key_conflict"}})
		return
	}
	if !known {
		f.started++
		id = fmt.Sprintf("run_%d", f.started)
		f.keys[key], f.inputs[id] = id, body.Input
	}
	reply(w, 202, object{"run_id": id, "status": "started", "replayed": known})
}

func (f *fakeHermes) run(w http.ResponseWriter, r *http.Request) {
	status, body := 200, object{"status": "completed", "output": "Done."}
	if f.status != nil {
		status, body = f.status(r.PathValue("id"))
	}
	reply(w, status, body)
}

func (f *fakeHermes) approve(w http.ResponseWriter, r *http.Request) {
	var body object
	_ = json.NewDecoder(r.Body).Decode(&body)
	if len(body) != 3 || body["execution_generation"] != 3.0 { // like Hermes, which refuses any other field
		reply(w, 400, object{"error": object{"code": "invalid_params"}})
		return
	}
	f.record(w, fmt.Sprintf("%s approval %v %v", r.PathValue("id"), body["request_id"], body["choice"]))
}

func (f *fakeHermes) stop(w http.ResponseWriter, r *http.Request) {
	f.record(w, r.PathValue("id")+" stop")
}

func (f *fakeHermes) record(w http.ResponseWriter, what string) {
	if f.control != nil {
		status, body := f.control()
		reply(w, status, body)
		return
	}
	f.controls = append(f.controls, what)
	reply(w, 200, object{"status": "stopping"})
}

func (f *fakeHermes) controlsSoFar() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return strings.Join(f.controls, ", ")
}

func (f *fakeHermes) set(change func()) {
	f.mu.Lock()
	defer f.mu.Unlock()
	change()
}

func (f *fakeHermes) runs() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.started
}

// fakeHub keeps tasks and questions in memory and records what the connector says.
type fakeHub struct {
	*httptest.Server
	mu        sync.Mutex
	tasks     map[string]*task
	moves     []string
	questions []question
	answers   chan object
	refuse    int
	polls     int
	news      []waitReply
	mostHeld  int
	noResults bool // refuses every "done"
	asked     []approvalCall
	choices   map[string]string // prompt id -> the owner's answer
	cannotAsk bool              // refuses every question for the owner
}

func newFakeHub(t *testing.T) *fakeHub {
	h := &fakeHub{tasks: map[string]*task{}, answers: make(chan object, 10)}
	h.Server = httptest.NewServer(http.HandlerFunc(h.serve))
	t.Cleanup(h.Close)
	return h
}

func (h *fakeHub) serve(w http.ResponseWriter, r *http.Request) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.refuse != 0 {
		reply(w, h.refuse, object{"error": object{"code": "no", "message": "The hub says no."}})
		return
	}
	switch r.URL.Path {
	case "/connector/hello":
		reply(w, 200, object{"contract": 1, "connector_id": "laptop", "agents": []string{"dev"}})
	case "/connector/poll":
		h.polls++
		var call pollCall
		_ = json.NewDecoder(r.Body).Decode(&call)
		h.mostHeld = max(h.mostHeld, len(call.Busy))
		busy := strings.Join(call.Busy, ",")
		answer := pollReply{Requests: h.questions, Tasks: []task{}}
		h.questions = nil
		for id, item := range h.tasks {
			if (item.Status == "pending" || item.Status == "in_progress") && !strings.Contains(busy, id) && len(answer.Tasks) < call.Room {
				answer.Tasks = append(answer.Tasks, *item)
			}
		}
		_ = json.NewEncoder(w).Encode(answer)
	case "/wait":
		h.polls++
		news := waitReply{}
		if len(h.news) > 0 {
			news, h.news = h.news[0], h.news[1:]
		}
		_ = json.NewEncoder(w).Encode(news)
	case "/connector/answer":
		var call object
		_ = json.NewDecoder(r.Body).Decode(&call)
		h.answers <- call
		reply(w, 200, object{"accepted": true})
	case "/connector/approval":
		var call approvalCall
		_ = json.NewDecoder(r.Body).Decode(&call)
		h.asked = append(h.asked, call)
		if h.cannotAsk {
			reply(w, 404, object{"error": object{"code": "task_not_found", "message": "gone"}})
			return
		}
		answer := approvalReply{}
		if choice, ok := h.choices[call.PromptID]; ok {
			answer.Choice = &choice
		}
		_ = json.NewEncoder(w).Encode(answer)
	case "/connector/task":
		var call taskCall
		_ = json.NewDecoder(r.Body).Decode(&call)
		item := h.tasks[call.TaskID]
		next := map[string]string{"pending accept": "in_progress", "in_progress done": "done", "in_progress fail": "failed"}[item.Status+" "+call.Action]
		if next == "" || (h.noResults && call.Action == "done") {
			reply(w, 409, object{"error": object{"code": "invalid_transition", "message": "no"}})
			return
		}
		item.Status = next
		h.moves = append(h.moves, strings.TrimSpace(call.Action+" "+call.Text))
		reply(w, 200, object{"task_id": call.TaskID, "status": next})
	}
}

func (h *fakeHub) set(change func()) {
	h.mu.Lock()
	defer h.mu.Unlock()
	change()
}

func (h *fakeHub) movesSoFar() []string {
	h.mu.Lock()
	defer h.mu.Unlock()
	return append([]string{}, h.moves...)
}

func devAgent(f *fakeHermes) Agent {
	return Agent{
		Hermes: f.URL, Profile: "dev", KeyEnv: "TEST_HERMES_KEY",
		TasksFrom: []string{"claude-code"}, SessionsTo: []string{"claude-code"}, SharedSessions: []string{"*"},
	}
}

func newTestConnector(t *testing.T, h *fakeHub, agent Agent) *connector {
	t.Setenv("TEST_HERMES_KEY", testKey)
	config := &Config{Hub: h.URL, Agents: map[string]Agent{"dev": agent}}
	hub := newHubClient(h.URL, "rmc_test")
	hub.computer = strings.Repeat("a", 32)
	c := newConnector(hub, func() (*Config, error) { return config, nil }, log.New(io.Discard, "", 0))
	c.minBackoff, c.maxBackoff, c.runPoll = 5*time.Millisecond, 20*time.Millisecond, 5*time.Millisecond
	c.stopWait = 100 * time.Millisecond
	return c
}

func eventually(t *testing.T, what string, check func() bool) {
	t.Helper()
	for deadline := time.Now().Add(3 * time.Second); time.Now().Before(deadline); time.Sleep(3 * time.Millisecond) {
		if check() {
			return
		}
	}
	t.Fatalf("waited too long: %s", what)
}
