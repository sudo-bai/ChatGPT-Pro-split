// Injected into Magpie's gateway tests with go test -overlay.
// Uses Magpie's isolated test HOME, real gateway and real Bun plugin host.
// The only fake HTTP service is the Codex vendor.
package gateway

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/yetone/magpie/internal/plugin"
	"github.com/yetone/magpie/internal/provider"
	"github.com/yetone/magpie/internal/settings"
)

func TestWeeklySplitPlugin(t *testing.T) {
	codexSignedIn(t, "weekly@example.invalid")
	var count, used atomic.Int32
	reset := time.Now().Add(6 * 24 * time.Hour).Unix()
	vendor := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.URL.Path == "/backend-api/wham/usage":
			fmt.Fprintf(w, `{"plan_type":"pro","rate_limit":{"allowed":true,"limit_reached":false,"primary_window":{"used_percent":%d,"limit_window_seconds":604800,"reset_at":%d},"secondary_window":null}}`, used.Load(), reset)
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
	gw := httptest.NewServer(New().Handler())
	defer gw.Close()
	t.Setenv("MAGPIE_ADDR", strings.TrimPrefix(gw.URL, "http://"))
	t.Setenv("MAGPIE_KEY", "")
	root := os.Getenv("WEEKLY_TEST_DIR")
	bun := os.Getenv("WEEKLY_TEST_BUN")
	t.Setenv("MAGPIE_BUN", bun)
	cmd := exec.Command(bun, filepath.Join(root, "cli.mjs"), "init", "--config-dir", settings.Dir(), "--account", "weekly@example.invalid", "--json")
	var keys struct{ A, B string }
	cmd.Stderr = os.Stderr
	raw, err := cmd.Output()
	if err != nil || json.Unmarshal(raw, &keys) != nil || keys.A == "" || keys.B == "" {
		t.Fatalf("init failed: %v", err)
	}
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
	if err := plugin.SetOptions(entry.Spec, map[string]any{"port": float64(port)}); err != nil {
		t.Fatal(err)
	}
	ps, err := plugin.Plugins(ctx)
	if err != nil || len(ps) != 1 || ps[0].Error != "" {
		t.Fatalf("host failed: %+v %v", ps, err)
	}
	t.Log("host loaded plugin")
	call := func(key, path, body string, want int, has string) {
		t.Helper()
		method := "GET"
		if body != "" {
			method = "POST"
		}
		req, err := http.NewRequestWithContext(ctx, method, fmt.Sprintf("http://127.0.0.1:%d%s", port, path), strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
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
		if want == 429 && r.Header.Get("Retry-After") == "" {
			t.Fatal("missing reset delay")
		}
		if strings.Contains(string(b), "weekly@example.invalid") || strings.Contains(string(b), "me@example.com") || strings.Contains(string(b), "sk-ws-") {
			t.Fatal("response exposed a key or account")
		}
		t.Logf("%s %d, vendor turns %d", path, want, count.Load())
	}
	const body = `{"model":"codex/gpt-5.5","input":"ping","stream":true}`
	call(keys.A, "/v1/quota", "", 200, `"remaining":50`)
	call(keys.A, "/v1/models", "", 200, "codex/gpt-5.5")
	call(keys.A, "/v1/responses", body, 200, "pong")
	call(keys.A, "/v1/responses/compact", fmt.Sprintf(compactAsked, "codex/gpt-5.5"), 200, "response.compaction")
	call(keys.A, "/v1/responses", body, 429, "weekly_quota_exhausted")
	if count.Load() != 2 {
		t.Fatal("exhausted A reached the vendor")
	}
	call(keys.B, "/v1/quota", "", 200, `"remaining":50`)
	call(keys.B, "/v1/chat/completions", `{"model":"gpt-5.5","messages":[{"role":"user","content":"ping"}]}`, 200, "pong")
	call(keys.B, "/v1/responses", body, 429, "weekly_quota_exhausted")
	if count.Load() != 3 {
		t.Fatal("unexpected extra turn")
	}
	call(keys.B, "/v1/quota", "", 200, `"remaining":0`)
}
