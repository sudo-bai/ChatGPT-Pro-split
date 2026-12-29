package gateway

import (
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/yetone/magpie/internal/access"
	"github.com/yetone/magpie/internal/budget"
	"github.com/yetone/magpie/internal/provider"
	"github.com/yetone/magpie/internal/usage"
)

// Each identity has its own account. No plug-in, credentials or external service required.
func TestNativeSeparateAccounts(t *testing.T) {
	for _, period := range []string{"week", "account"} {
		t.Run(period, func(t *testing.T) {
			testNativePair(t, period)
		})
	}
}

func testNativePair(t *testing.T, period string) {
	seen := twoAccounts(t)
	budget.Forget()
	t.Cleanup(budget.Forget)
	now := pinLimitClock(t)
	if period == "account" {
		access.Now = func() time.Time { return now.Add(-8 * 24 * time.Hour) }
		t.Cleanup(func() { access.Now = time.Now })
		t.Cleanup(provider.AccountWindowVia(func(account, name string, at time.Time) (time.Time, time.Time, bool) {
			if name != "Weekly" || (account != "codex/me@example.com" && account != "codex/spare@example.com") {
				return time.Time{}, time.Time{}, false
			}
			start := now.Add(-24 * time.Hour)
			return start, start.Add(7 * 24 * time.Hour), true
		}))
	}
	other := &fake{t: t, ctype: "application/json", reply: usedReply("owner-other")}
	server := httptest.NewServer(other)
	defer server.Close()
	if err := provider.Save(provider.Provider{ID: "auxiliary", Name: "Auxiliary", Key: "test", Models: []string{"tool"}, Chat: server.URL + "/v1"}); err != nil {
		t.Fatal(err)
	}
	keys, callers := newCaller(t, "owner", "second")
	for i, user := range []string{"me@example.com", "spare@example.com"} {
		model := []string{"*/*", "codex/*"}[i]
		if _, err := access.Update("models-key", access.Change{Key: keys[i].ID, Models: []string{model}}); err != nil {
			t.Fatal(err)
		}
		limit := &access.Limit{Period: period, Tokens: 16, Models: []string{"codex/*"}}
		if period == "account" {
			limit.Account, limit.AccountWindow = "codex/"+user, "Weekly"
		}
		setLimit(t, keys[i].ID, limit)
		if _, err := access.Update("accounts-key", access.Change{Key: keys[i].ID, Accounts: []string{"codex/" + user}}); err != nil {
			t.Fatal(err)
		}
	}
	handler := New().Handler()
	codex := func(i int, expected string) {
		t.Helper()
		before := len(*seen)
		rec := keyCall(handler, callers[i], "/v1/responses", `{"model":"codex/gpt-5.5","input":"hello","stream":true}`)
		if expected == "" {
			if rec.Code < 400 || len(*seen) != before {
				t.Fatalf("inactive B fell back: http %d, calls %d", rec.Code, len(*seen)-before)
			}
			t.Logf("disabled B: status=%d, no upstream call", rec.Code)
			return
		}
		if rec.Code != 200 || len(*seen) != before+1 || (*seen)[before].Get("chatgpt-account-id") != expected || !strings.Contains(rec.Body.String(), "from "+expected) {
			t.Fatalf("caller %d status %d, upstream calls %d", i, rec.Code, len(*seen)-before)
		}
		t.Logf("caller %d served by %s", i, expected)
	}
	codex(0, "acct-1")
	codex(0, "acct-1")
	exhausted := func(i int) {
		t.Helper()
		before := len(*seen)
		rec := keyCall(handler, callers[i], "/v1/responses", `{"model":"codex/gpt-5.5","input":"hello"}`)
		if rec.Code != 429 || len(*seen) != before || rec.Header().Get("Retry-After") == "" {
			t.Fatalf("budget %d: status=%d, unexpected calls=%d", i, rec.Code, len(*seen)-before)
		}
		t.Logf("caller %d week exhausted: 429 with no upstream call", i)
	}
	exhausted(0)
	budget.Forget()
	exhausted(0)
	codex(1, "acct-2")
	for i, want := range []int{200, 403} {
		w := keyCall(handler, callers[i], "/v1/chat/completions", `{"model":"auxiliary/tool","messages":[{"role":"user","content":"hello"}]}`)
		if w.Code != want {
			t.Fatalf("other model %d: %d, want %d", i, w.Code, want)
		}
		t.Logf("caller %d other model: status=%d", i, w.Code)
	}
	if other.calls != 1 {
		t.Fatal("wrong number of auxiliary calls")
	}
	if err := provider.SetLoginOn("codex", "spare@example.com", false); err != nil {
		t.Fatal(err)
	}
	codex(1, "")
	if err := provider.SetLoginOn("codex", "spare@example.com", true); err != nil {
		t.Fatal(err)
	}
	codex(1, "acct-2")
	exhausted(1)
	byKey := map[string]int{}
	for _, row := range usage.Load(time.Time{}) {
		if row.Provider == "codex" && row.Status == 200 {
			byKey[row.CallerKeyID]++
		}
	}
	if len(byKey) != 2 || byKey[keys[0].ID] != 2 || byKey[keys[1].ID] != 2 {
		t.Fatalf("wrong usage A=%d B=%d", byKey[keys[0].ID], byKey[keys[1].ID])
	}
	t.Log("successful Codex usage A=2 B=2, no duplicate rows")
}
