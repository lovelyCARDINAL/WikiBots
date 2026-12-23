package main

import (
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type statusTestTransport func(*http.Request) (*http.Response, error)

func (f statusTestTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	return f(req)
}

func TestScheduledRunSnapshotMigrationAndIncrementalBuild(t *testing.T) {
	dir := t.TempDir()
	for _, cfg := range sites {
		p := filepath.Join(dir, cfg.ReadmePath)
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		md := "## Daily Schedule\n| Time | Tasks |\n| --- | --- |\n"
		if cfg.Key == "moegirl" {
			md += "| 00:50 | [watch](watch.ts) / [purge](purge.ts) |\n"
		}
		if err := os.WriteFile(p, []byte(md), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	output := filepath.Join(dir, "status.json")
	// A manual result can be newer than the latest scheduled result and outside
	// the incremental lookback. It must not survive migration.
	legacy := `{"generatedAt":"2026-12-23T00:00:00Z","sites":{"moegirl":{"tasks":{"watch":{"runId":3,"timestamp":"2026-12-23T00:00:00Z","status":"failure"},"purge":{"runId":4,"timestamp":"2026-12-23T00:00:00Z","status":"failure"}}}}}`
	if err := os.WriteFile(output, []byte(legacy), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Setenv("STATUS_OUTPUT", output)
	t.Setenv("REPO_ROOT", dir)
	t.Setenv("LOOKBACK_HOURS", "48")
	t.Setenv("FORCE_FULL", "0")
	t.Setenv("GITHUB_TOKEN", "")
	t.Setenv("GH_TOKEN", "")

	incremental := false
	oldTransport := http.DefaultTransport
	t.Cleanup(func() { http.DefaultTransport = oldTransport })
	http.DefaultTransport = statusTestTransport(func(req *http.Request) (*http.Response, error) {
		body := `{"workflow_runs":[]}`
		p := req.URL.Path
		switch {
		case strings.Contains(p, "/actions/workflows/"):
			q := req.URL.Query()
			if q.Get("event") != "schedule" || q.Get("per_page") != "100" || (q.Get("created") != "") != incremental {
				t.Errorf("unexpected run query (incremental=%v): %s", incremental, req.URL.RawQuery)
			}
			if strings.HasSuffix(p, "/moegirl-daily.yaml/runs") {
				// Include manual runs despite the query to verify the local guard.
				if incremental {
					body = `{"workflow_runs":[{"id":3,"event":"workflow_dispatch","run_attempt":2,"name":"[moegirl] watch"}]}`
				} else {
					body = `{"workflow_runs":[
						{"id":3,"event":"workflow_dispatch","name":"[moegirl] watch","status":"completed","conclusion":"failure","run_started_at":"2026-12-23T00:00:00Z"},
						{"id":4,"event":"workflow_dispatch","name":"[moegirl] purge","status":"completed","conclusion":"failure"},
						{"id":2,"event":"schedule","run_attempt":2,"name":"[moegirl:daily] 00:50 watch","status":"completed","conclusion":"success","run_started_at":"2026-12-22T17:00:00Z","updated_at":"2026-12-22T17:01:00Z"},
						{"id":1,"event":"schedule","run_attempt":1,"name":"[moegirl:daily] 00:50 watch","status":"completed","conclusion":"failure","run_started_at":"2026-12-21T17:00:00Z"}
					]}`
				}
			}
			if !incremental && strings.HasSuffix(p, "/deploy-status.yaml/runs") {
				body = `{"workflow_runs":[
					{"id":6,"event":"workflow_dispatch","name":"[status] 02:01 Build & Deploy Status Page","run_started_at":"2026-12-23T00:00:00Z"},
					{"id":5,"event":"schedule","name":"[status] 02:01 Build & Deploy Status Page","run_started_at":"2026-12-22T18:03:00Z"}
				]}`
			}
		case strings.HasSuffix(p, "/actions/runs/2/jobs") && !incremental:
			body = `{"jobs":[{"id":22,"name":"watch","status":"completed","conclusion":"success","started_at":"2026-12-22T17:00:00Z","completed_at":"2026-12-22T17:01:00Z"}]}`
		default:
			t.Errorf("unexpected API request: %s", req.URL)
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body)), Header: make(http.Header)}, nil
	})

	buildAndRead := func() StatusFile {
		main()
		raw, err := os.ReadFile(output)
		if err != nil {
			t.Fatal(err)
		}
		var out StatusFile
		if err := json.Unmarshal(raw, &out); err != nil {
			t.Fatal(err)
		}
		return out
	}
	first := buildAndRead()
	if !first.ScheduledOnly || first.Mode != "full" {
		t.Fatalf("legacy snapshot was not rebuilt: %+v", first)
	}
	tasks := first.Sites["moegirl"].Tasks
	if len(tasks) != 1 || tasks["watch"].RunID != 2 || tasks["watch"].Status != "success" || tasks["watch"].Precision != "Job 精确" {
		t.Fatalf("expected scheduled rerun and no manual entries: %+v", tasks)
	}
	for _, delay := range first.GHADelayRecent {
		if delay.RunID == 6 {
			t.Fatal("manual status build counted as a delay")
		}
	}
	if len(first.GHADelayRecent) != 3 || first.GHADelay.RunID != 5 {
		t.Fatalf("expected scheduled task and status build delays: %+v", first.GHADelayRecent)
	}
	incremental = true
	second := buildAndRead()
	if !second.ScheduledOnly || second.Mode != "incremental" || second.Sites["moegirl"].Tasks["watch"] != tasks["watch"] || len(second.Sites["moegirl"].Tasks) != 1 {
		t.Fatalf("incremental build replaced scheduled result: %+v", second.Sites["moegirl"].Tasks)
	}
}
