// Injected into Magpie's gateway tests with go test -overlay.
// Uses Magpie's isolated test HOME, real gateway and real Bun plugin host.
// The only fake HTTP service is the Codex vendor.
package gateway

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/yetone/magpie/internal/access"
	"github.com/yetone/magpie/internal/plugin"
	"github.com/yetone/magpie/internal/provider"
	"github.com/yetone/magpie/internal/settings"
	"github.com/yetone/magpie/internal/usage"
)

func TestWeeklySplitPlugin(t *testing.T) { runSplitPlugin(t, false) }
func TestDirectSplit(t *testing.T)       { runSplitPlugin(t, true) }

func runSplitPlugin(t *testing.T, direct bool) {
	codexSignedIn(t, "weekly@example.invalid")
	var count, used atomic.Int32
	reset := time.Now().Add(6 * 24 * time.Hour).Unix()
	vendor := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.URL.Path == "/backend-api/wham/usage":
			fmt.Fprintf(w, `{"plan_type":"prolite","rate_limit":{"allowed":true,"limit_reached":false,"primary_window":{"used_percent":%d,"limit_window_seconds":604800,"reset_at":%d},"secondary_window":null}}`, used.Load(), reset)
		case strings.HasSuffix(r.URL.Path, "/models"):
			io.WriteString(w, `{"models":[{"slug":"gpt-5.5","visibility":"list","priority":1}]}`)
		case strings.HasSuffix(r.URL.Path, "/responses"):
			if r.Header.Get("chatgpt-account-id") != "acct-2" {
				t.Errorf("wrong account")
			}
			turn := count.Add(1)
			if turn < 3 {
				used.Add(25)
			} else {
				used.Add(50)
			}
			w.Header().Set("Content-Type", "text/event-stream")
			raw, err := io.ReadAll(r.Body)
			if err != nil {
				t.Error(err)
				return
			}
			if strings.Contains(string(raw), "compaction_trigger") {
				io.WriteString(w, compactSealedStream("test-compaction"))
				return
			}
			io.WriteString(w, sse(
				`data: {"type":"response.created","response":{"id":"r1","model":"gpt-5.5"}}`,
				`data: {"type":"response.output_text.delta","delta":"pong"}`,
				`data: {"type":"response.completed","response":{"id":"r1","model":"gpt-5.5","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"pong"}]}],"usage":{"input_tokens":7,"output_tokens":1}}}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer vendor.Close()
	old := provider.CodexBase
	provider.CodexBase = vendor.URL + "/backend-api/codex"
	defer func() { provider.CodexBase = old }()
	p, err := provider.Find("codex")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := p.Fetch(context.Background()); err != nil {
		t.Fatal(err)
	}
	if err := provider.Save(provider.Provider{ID: "codex", Models: []string{"gpt-5.5"}}); err != nil {
		t.Fatal(err)
	}
	s := settings.Load()
	s.LAN = true
	if err := settings.Save(s); err != nil {
		t.Fatal(err)
	}
	gw := httptest.NewServer(lanGuard(New().Handler()))
	defer gw.Close()
	t.Setenv("MAGPIE_ADDR", strings.TrimPrefix(gw.URL, "http://"))
	t.Setenv("MAGPIE_KEY", "")
	root := os.Getenv("WEEKLY_TEST_DIR")
	bun := os.Getenv("WEEKLY_TEST_BUN")
	t.Setenv("MAGPIE_BUN", bun)
	// Use only disposable values in the isolated Magpie test home.
	var rawKey [16]byte
	if _, err := rand.Read(rawKey[:]); err != nil {
		t.Fatal(err)
	}
	add := func(name, value string) string {
		key, err := access.Update("add-key", access.Change{Name: name, Secret: value})
		if err != nil {
			t.Fatal(err)
		}
		return key
	}
	keys := struct{ A, B, C string }{
		add("本机  A", hex.EncodeToString(rawKey[:])+"+Z/!"), add("Study B", ""), add("Other C", ""),
	}
	a, _ := access.Authenticate(keys.A)
	b, _ := access.Authenticate(keys.B)
	if _, err := access.Update("models-key", access.Change{Key: b.KeyID, Models: []string{"codex/*"}}); err != nil {
		t.Fatal(err)
	}
	proof := strings.Repeat("b", 64)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	ln.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	plugin.ServePages(true)
	defer plugin.Settle()
	entry, err := plugin.Add(ctx, root)
	if err != nil {
		t.Fatal(err)
	}
	if err := plugin.SetOptions(entry.Spec, map[string]any{"port": float64(port), "panelToken": proof}); err != nil {
		t.Fatal(err)
	}
	ps, err := plugin.Plugins(ctx)
	if err != nil || len(ps) != 1 || ps[0].Error != "" {
		t.Fatalf("host failed: %+v %v", ps, err)
	}
	t.Log("host loaded plugin")
	panel := func(action string, args map[string]any) []byte {
		t.Helper()
		args["proof"], args["action"] = proof, action
		raw, _ := json.Marshal(args)
		res, err := http.Post(fmt.Sprintf("http://127.0.0.1:%d/panel", port), "text/plain", strings.NewReader(string(raw)))
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		result, _ := io.ReadAll(res.Body)
		if res.StatusCode != 200 {
			t.Fatalf("panel %s: %d %.200s", action, res.StatusCode, result)
		}
		if strings.Contains(string(result), "sk-magpie-") || strings.Contains(string(result), keys.A) {
			t.Fatal("credential exposed")
		}
		return result
	}
	var view struct {
		Keys []struct {
			ID     string
			Custom bool
		}
		Accounts []struct{ Pin, User string }
	}
	if err := json.Unmarshal(panel("catalog", map[string]any{}), &view); err != nil || len(view.Keys) != 3 {
		t.Fatalf("key catalog failed: %v %d", err, len(view.Keys))
	}
	if view.Keys[0].ID != a.KeyID || !view.Keys[0].Custom || view.Keys[1].Custom {
		t.Fatal("wrong key type or ID")
	}
	pin := ""
	for _, v := range view.Accounts {
		if v.User == "weekly@example.invalid" {
			pin = v.Pin
		}
	}
	if pin == "" {
		t.Fatal("no selectable account")
	}
	if !direct {
		// Check independent logins without binding the local meter. Use C for
		// the owner, so the original custom-key test retains its permissions.
		c, _ := access.Authenticate(keys.C)
		for _, change := range []struct {
			action string
			in     access.Change
		}{
			{"models-key", access.Change{Key: c.KeyID, Models: []string{"*/*"}}},
			{"accounts-key", access.Change{Key: c.KeyID, Accounts: []string{"codex/me@example.com"}}},
			{"accounts-key", access.Change{Key: b.KeyID, Accounts: []string{pin}}},
			{"mcp-key", access.Change{Key: b.KeyID, MCP: []string{access.NoMCP}}},
		} {
			if _, err := access.Update(change.action, change.in); err != nil {
				t.Fatal(err)
			}
		}
		setLimit(t, c.KeyID, &access.Limit{Period: "week", Tokens: 15000, Models: []string{"codex/*"}})
		before, err := access.List()
		if err != nil {
			t.Fatal(err)
		}
		report := panel("inspect", map[string]any{"A": c.KeyID, "B": b.KeyID})
		for _, part := range []string{`"accounts":"separate"`, `"owner":"all"`, `"second":"codex"`, `"extra":[]`, `"tokens":15000`, `"scope":"codex"`, `"kind":"none"`} {
			if !strings.Contains(string(report), part) {
				t.Fatalf("missing %s: %.500s", part, report)
			}
		}
		for _, private := range []string{c.KeyID, b.KeyID, pin, "@example", keys.C, keys.B} {
			if strings.Contains(string(report), private) {
				t.Fatal("private metadata in inspection")
			}
		}
		after, err := access.List()
		if err != nil || !reflect.DeepEqual(before, after) || count.Load() != 0 {
			t.Fatal("inspection changed keys or sent a request")
		}
		t.Log("read-only inspection of separate accounts and native weekly budget passed")
	}
	panel("bind", map[string]any{"direct": direct, "pin": pin, "A": a.KeyID, "B": b.KeyID, "previous": map[string]any{}})
	if direct {
		if _, err := plugin.Providers(ctx); err != nil {
			t.Fatal(err)
		}
		for _, id := range []string{"chatgpt-pro-a", "chatgpt-pro-b"} {
			p, err := provider.Find(id)
			if err != nil || !p.IsPlugin() {
				t.Fatalf("missing native A/B provider %s: %v", id, err)
			}
		}
	}
	if count.Load() != 0 {
		t.Fatal("setup used model")
	}
	t.Log("custom A and model-restricted generated B selected through the panel")
	call := func(key, path, body string, want int, has string) {
		t.Helper()
		method := "GET"
		if body != "" {
			method = "POST"
		}
		url := fmt.Sprintf("http://127.0.0.1:%d%s", port, path)
		if direct {
			url = gw.URL + path
		}
		req, err := http.NewRequestWithContext(ctx, method, url, strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		if direct {
			req.Header.Set("X-Forwarded-For", "198.51.100.24")
		}
		req.Header.Set("Authorization", "Bearer "+key)
		req.Header.Set("Content-Type", "application/json")
		r, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer r.Body.Close()
		b, err := io.ReadAll(r.Body)
		if err != nil || r.StatusCode != want || !strings.Contains(string(b), has) {
			t.Fatalf("%s got %d, want %d containing %q, err %v: %.750s", path, r.StatusCode, want, has, err, b)
		}
		if !direct && want == 429 && r.Header.Get("Retry-After") == "" {
			t.Fatal("missing reset delay")
		}
		if strings.Contains(string(b), "weekly@example.invalid") || strings.Contains(string(b), "me@example.com") || strings.Contains(string(b), "sk-ws-") || strings.Contains(string(b), "sk-magpie-") {
			t.Fatal("response exposed a key or account")
		}
		t.Logf("%s %d, vendor turns %d", path, want, count.Load())
	}
	if direct {
		const body = `{"model":"chatgpt-pro-a/gpt-5.5","input":"ping","stream":true}`
		call(keys.C, "/v1/responses", "{\"model\":\"chatgpt-pro-a/gpt-5.5\",\"input\":\"ping\"}", 403, "split_key_forbidden")
		call(keys.A, "/v1/models", "", 200, "chatgpt-pro-a/gpt-5.5")
		call(keys.B, "/v1/models", "", 200, "chatgpt-pro-b/gpt-5.5")
		call(keys.B, "/v1/responses", body, 403, "error")
		call(keys.A, "/v1/responses", strings.Replace(body, "chatgpt-pro-a", "codex", 1), 403, "error")
		if count.Load() != 0 {
			t.Fatal("cross-key or raw model reached vendor")
		}
		call(keys.A, "/v1/responses", body, 200, "pong")
		oldKey := keys.A
		keys.A, err = access.Update("rotate-key", access.Change{Key: a.KeyID, Secret: hex.EncodeToString(rawKey[:5])})
		if err != nil {
			t.Fatal(err)
		}
		call(oldKey, "/v1/responses", body, 401, "error")
		call(keys.A, "/v1/responses/compact", fmt.Sprintf(compactAsked, "chatgpt-pro-a/gpt-5.5"), 400, "not supported")
		call(keys.A, "/v1/responses", body, 200, "pong")
		// Streaming keepalives may have committed the HTTP headers during settlement.
		call(keys.A, "/v1/responses", body, 200, "response.failed")
		call(keys.A, "/v1/responses", strings.Replace(body, "true", "false", 1), 429, "Weekly quota exhausted")
		if count.Load() != 2 {
			t.Fatal("exhausted A reached the vendor")
		}
		if _, err = access.Update("off-key", access.Change{Key: b.KeyID}); err != nil {
			t.Fatal(err)
		}
		call(keys.B, "/v1/responses", strings.Replace(body, "pro-a", "pro-b", 1), 401, "error")
		if _, err = access.Update("on-key", access.Change{Key: b.KeyID}); err != nil {
			t.Fatal(err)
		}
		call(keys.B, "/v1/chat/completions", `{"model":"chatgpt-pro-b/gpt-5.5","messages":[{"role":"user","content":"ping"}]}`, 200, "pong")
		call(keys.B, "/v1/responses", strings.Replace(strings.Replace(body, "pro-a", "pro-b", 1), "true", "false", 1), 429, "Weekly quota exhausted")
		if count.Load() != 3 {
			t.Fatal("unexpected extra turn")
		}
	} else {
		const body = `{"model":"codex/gpt-5.5","input":"ping","stream":true}`
		call(keys.C, "/v1/responses", body, 401, "invalid_api_key")
		call(keys.A, "/v1/quota", "", 200, `"remaining":50`)
		call(keys.A, "/v1/models", "", 200, "codex/gpt-5.5")
		call(keys.A, "/v1/responses", body, 200, "pong")
		oldKey := keys.A
		keys.A, err = access.Update("rotate-key", access.Change{Key: a.KeyID, Secret: hex.EncodeToString(rawKey[:5])})
		if err != nil {
			t.Fatal(err)
		}
		call(oldKey, "/v1/responses", body, 401, "invalid_api_key")
		call(keys.A, "/v1/responses/compact", fmt.Sprintf(compactAsked, "codex/gpt-5.5"), 200, "response.compaction")
		call(keys.A, "/v1/responses", body, 429, "weekly_quota_exhausted")
		if count.Load() != 2 {
			t.Fatal("exhausted A reached the vendor")
		}
		if _, err = access.Update("off-key", access.Change{Key: b.KeyID}); err != nil {
			t.Fatal(err)
		}
		call(keys.B, "/v1/responses", body, 401, "invalid_api_key")
		if _, err = access.Update("on-key", access.Change{Key: b.KeyID}); err != nil {
			t.Fatal(err)
		}
		call(keys.B, "/v1/quota", "", 200, `"remaining":50`)
		call(keys.B, "/v1/chat/completions", `{"model":"gpt-5.5","messages":[{"role":"user","content":"ping"}]}`, 200, "pong")
		call(keys.B, "/v1/responses", body, 429, "weekly_quota_exhausted")
		if count.Load() != 3 {
			t.Fatal("unexpected extra turn")
		}
		call(keys.B, "/v1/quota", "", 200, `"remaining":0`)
	}
	turns := map[string]int{}
	for _, record := range usage.Load(time.Time{}) {
		expected := record.Provider == "codex"
		if direct {
			expected = strings.HasPrefix(record.Provider, "chatgpt-pro-")
		}
		if expected && record.Status == 200 {
			turns[record.CallerKeyID]++
		}
	}
	if turns[a.KeyID] != 2 || turns[b.KeyID] != 1 {
		t.Fatalf("native usage: A=%d B=%d", turns[a.KeyID], turns[b.KeyID])
	}
	t.Log("native usage attribution A=2 B=1")
}
