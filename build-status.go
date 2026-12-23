package main

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

const (
	owner   = "lovelyCARDINAL"
	repo    = "WikiBots"
	apiBase = "https://api.github.com/repos/" + owner + "/" + repo
	rawBase = "https://raw.githubusercontent.com/" + owner + "/" + repo + "/main"
)

type SiteConfig struct {
	Key        string
	ReadmePath string
	Workflows  map[string]string
}

var sites = []SiteConfig{
	{
		Key:        "moegirl",
		ReadmePath: "tasks/moegirl/README.md",
		Workflows: map[string]string{
			"daily":   "moegirl-daily.yaml",
			"weekly":  "moegirl-scheduled.yaml",
			"monthly": "moegirl-scheduled.yaml",
		},
	},
	{
		Key:        "qiuwen",
		ReadmePath: "tasks/qiuwen/README.md",
		Workflows: map[string]string{
			"daily":   "qiuwen.yaml",
			"weekly":  "qiuwen.yaml",
			"monthly": "qiuwen.yaml",
		},
	},
	{
		Key:        "bwiki",
		ReadmePath: "tasks/bwiki/README.md",
		Workflows: map[string]string{
			"daily":   "bwiki.yaml",
			"weekly":  "bwiki.yaml",
			"monthly": "bwiki.yaml",
		},
	},
}

var taskAliases = map[string][]string{
	"invisible-character":         {"invisible-character", "invisible-character-zh"},
	"anchor-fix":                  {"anchor-fix", "anchor-fix-1", "anchor-fix-2", "anchor-fix-segment-1", "anchor-fix-segment-2", "continue-anchor-fix"},
	"nulledit-in-category":        {"nulledit-in-category", "nulledit-in-category-1", "nulledit-in-category-2", "nulledit-in-category-3"},
	"anchor-fix-archive":          {"anchor-fix-archive", "fix-archive-anchor"},
	"file-revision-delete":        {"file-revision-delete", "file-revision-deletion"},
	"update-override-category":    {"update-override-category", "internal-override-category"},
	"report-need-improve-welcome": {"report-need-improve-welcome", "welcome"},
	"language-conversion":         {"language-conversion", "language-conversion-report", "language-conversion-repair", "language-conversion-resume"},
	"navbox-fix-name":             {"navbox-fix-name", "navbox-fix-name-resume"},
	"valorant-userpage-delete":    {"valorant-userpage-delete", "userpage-delete"},
}

var stepAliases = map[string][]string{
	"anchor-fix":             {"Run anchor-fix", "Continue incremental anchor-fix from the saved checkpoint"},
	"nulledit-in-category":   {"Run nulledit-in-category", "Run category null edit segment"},
	"language-conversion":    {"Run language-conversion", "Publish language-conversion reports", "Repair NoteTA", "Resume NoteTA"},
	"report-language-tags":   {"Run report-language-tags", "Update language-tag report"},
	"update-navbox-wrappers": {"Run update-navbox-wrappers", "Update Navbox wrapper registry and index"},
}

var weekdayZh = map[string]string{
	"Monday":    "周一",
	"Tuesday":   "周二",
	"Wednesday": "周三",
	"Thursday":  "周四",
	"Friday":    "周五",
	"Saturday":  "周六",
	"Sunday":    "周日",
}

type TaskDef struct {
	Role      string   `json:"role"`
	ID        string   `json:"id"`
	Script    string   `json:"script"`
	Freq      string   `json:"freq"`
	Schedules []string `json:"schedules"`
}

type Catalog struct {
	Daily   []TaskDef `json:"daily"`
	Weekly  []TaskDef `json:"weekly"`
	Monthly []TaskDef `json:"monthly"`
}

type TaskStatus struct {
	Status    string `json:"status"`
	Timestamp string `json:"timestamp"`
	StartedAt string `json:"startedAt,omitempty"`
	URL       string `json:"url"`
	Precision string `json:"precision"`
	Detail    string `json:"detail"`
	RunID     int64  `json:"runId"`
}

type SiteData struct {
	Catalog Catalog               `json:"catalog"`
	Tasks   map[string]TaskStatus `json:"tasks"`
}

type GHADelay struct {
	RunID        int64  `json:"runId"`
	Workflow     string `json:"workflow"`
	RunName      string `json:"runName"`
	PlannedAt    string `json:"plannedAt"`
	StartedAt    string `json:"startedAt"`
	DelaySeconds int64  `json:"delaySeconds"`
	URL          string `json:"url"`
}

type StatusFile struct {
	ScheduledOnly  bool                `json:"scheduledOnly"`
	GeneratedAt    string              `json:"generatedAt"`
	BuildStartedAt string              `json:"buildStartedAt"`
	Mode           string              `json:"mode"`
	LookbackHours  *int                `json:"lookbackHours"`
	GHADelay       *GHADelay           `json:"ghaDelay,omitempty"`
	GHADelayRecent []GHADelay          `json:"ghaDelayRecent,omitempty"`
	Sites          map[string]SiteData `json:"sites"`
}

type WorkflowRun struct {
	ID           int64  `json:"id"`
	Name         string `json:"name"`
	DisplayTitle string `json:"display_title"`
	Event        string `json:"event"`
	Status       string `json:"status"`
	Conclusion   string `json:"conclusion"`
	HTMLURL      string `json:"html_url"`
	CreatedAt    string `json:"created_at"`
	UpdatedAt    string `json:"updated_at"`
	RunStartedAt string `json:"run_started_at"`
}

type WorkflowRunsResp struct {
	WorkflowRuns []WorkflowRun `json:"workflow_runs"`
}

type JobStep struct {
	Name        string `json:"name"`
	Status      string `json:"status"`
	Conclusion  string `json:"conclusion"`
	StartedAt   string `json:"started_at"`
	CompletedAt string `json:"completed_at"`
}

type WorkflowJob struct {
	ID          int64     `json:"id"`
	Name        string    `json:"name"`
	Status      string    `json:"status"`
	Conclusion  string    `json:"conclusion"`
	HTMLURL     string    `json:"html_url"`
	StartedAt   string    `json:"started_at"`
	CompletedAt string    `json:"completed_at"`
	Steps       []JobStep `json:"steps"`
}

type CheckAnnotation struct {
	Message string `json:"message"`
}

type WorkflowJobsResp struct {
	Jobs []WorkflowJob `json:"jobs"`
}

var (
	reTaskLink     = regexp.MustCompile(`([🟢🔴🔵🟣⚪])?\s*\[([^\]]+)\]\(([^)]+)\)`)
	reTableSep     = regexp.MustCompile(`^\|\s*-+`)
	reMonthlyTime  = regexp.MustCompile(`^\d{2}:\d{2}$`)
	reMonthlyProse = regexp.MustCompile(`scheduled at (\d{2}:\d{2})`)
	reAnd          = regexp.MustCompile(`(?i)\s+and\s+`)
	reRunPrefix    = regexp.MustCompile(`(?i)^\[(?:moegirl|bwiki|qiuwen)(?::[^\]]+)?\]\s*`)
	reSchedPrefix  = regexp.MustCompile(`(?i)^Scheduled:\s*`)
	reTimePrefix   = regexp.MustCompile(`^\d{2}:\d{2}\s*`)
	reRunCronTime  = regexp.MustCompile(`\b(\d{2}):(\d{2})\b`)
	reTimeoutMsg   = regexp.MustCompile(`(?i)exceeded the maximum execution time|timed out|timeout`)
)

func extractTasksFromCell(cell string) []TaskDef {
	matches := reTaskLink.FindAllStringSubmatch(cell, -1)
	out := make([]TaskDef, 0, len(matches))
	for _, m := range matches {
		script := strings.TrimSpace(m[3])
		// 跳过指向 #weekly-schedule / #monthly-schedule 的锚点链接
		if strings.HasPrefix(script, "#") {
			continue
		}
		out = append(out, TaskDef{
			Role:   m[1],
			ID:     strings.TrimSpace(m[2]),
			Script: script,
		})
	}
	return out
}

func parseReadme(md string) Catalog {
	dailyOrder := make([]string, 0)
	dailyMap := make(map[string]*TaskDef)
	weeklyOrder := make([]string, 0)
	weeklyMap := make(map[string]*TaskDef)
	monthly := make([]TaskDef, 0)

	section := ""
	var weeklyTimes []string
	monthlyTime := "22:20"

	for _, line := range strings.Split(md, "\n") {
		line = strings.TrimRight(line, "\r")
		if strings.HasPrefix(line, "## ") {
			title := strings.TrimSpace(line[3:])
			switch {
			case strings.HasPrefix(title, "Daily"):
				section = "daily"
			case strings.HasPrefix(title, "Weekly"):
				section = "weekly"
			case strings.HasPrefix(title, "Monthly"):
				section = "monthly"
			default:
				section = ""
			}
			continue
		}
		if section == "monthly" && !strings.HasPrefix(line, "|") {
			if m := reMonthlyProse.FindStringSubmatch(line); len(m) == 2 {
				monthlyTime = m[1]
			}
		}
		if !strings.HasPrefix(line, "|") || reTableSep.MatchString(line) {
			continue
		}
		parts := strings.Split(line, "|")
		if len(parts) < 3 {
			continue
		}
		cells := make([]string, 0, len(parts)-2)
		for _, c := range parts[1 : len(parts)-1] {
			cells = append(cells, strings.TrimSpace(c))
		}
		if len(cells) == 0 {
			continue
		}

		switch section {
		case "daily":
			if cells[0] == "Time" || len(cells) < 2 {
				continue
			}
			slot := cells[0]
			for _, t := range extractTasksFromCell(cells[1]) {
				item, ok := dailyMap[t.ID]
				if !ok {
					copyT := t
					copyT.Freq = "daily"
					copyT.Schedules = []string{}
					dailyMap[t.ID] = &copyT
					dailyOrder = append(dailyOrder, t.ID)
					item = dailyMap[t.ID]
				}
				item.Schedules = append(item.Schedules, slot)
			}
		case "weekly":
			if cells[0] == "Day" {
				weeklyTimes = cells[1:]
				continue
			}
			dayZh := cells[0]
			if mapped, ok := weekdayZh[cells[0]]; ok {
				dayZh = mapped
			}
			for i := 1; i < len(cells); i++ {
				slot := ""
				if i-1 < len(weeklyTimes) {
					slot = weeklyTimes[i-1]
				}
				sched := strings.TrimSpace(dayZh + " " + slot)
				for _, t := range extractTasksFromCell(cells[i]) {
					item, ok := weeklyMap[t.ID]
					if !ok {
						copyT := t
						copyT.Freq = "weekly"
						copyT.Schedules = []string{}
						weeklyMap[t.ID] = &copyT
						weeklyOrder = append(weeklyOrder, t.ID)
						item = weeklyMap[t.ID]
					}
					item.Schedules = append(item.Schedules, sched)
				}
			}
		case "monthly":
			if strings.HasPrefix(cells[0], "First run") || strings.HasPrefix(cells[0], "Days of") {
				if len(cells) == 2 && reMonthlyTime.MatchString(cells[1]) {
					monthlyTime = cells[1]
				}
				continue
			}
			if len(cells) >= 3 {
				sched := fmt.Sprintf("每月 %s、%s 日 %s", cells[0], cells[1], monthlyTime)
				for _, t := range extractTasksFromCell(cells[2]) {
					t.Freq = "monthly"
					t.Schedules = []string{sched}
					monthly = append(monthly, t)
				}
			} else if len(cells) == 2 {
				days := reAnd.ReplaceAllString(cells[0], "、")
				sched := fmt.Sprintf("每月 %s 日 %s", days, monthlyTime)
				for _, t := range extractTasksFromCell(cells[1]) {
					t.Freq = "monthly"
					t.Schedules = []string{sched}
					monthly = append(monthly, t)
				}
			}
		}
	}

	daily := make([]TaskDef, 0, len(dailyOrder))
	for _, id := range dailyOrder {
		daily = append(daily, *dailyMap[id])
	}
	weekly := make([]TaskDef, 0, len(weeklyOrder))
	for _, id := range weeklyOrder {
		weekly = append(weekly, *weeklyMap[id])
	}
	return Catalog{Daily: daily, Weekly: weekly, Monthly: monthly}
}

func httpGetBytes(client *http.Client, targetURL, token string, isAPI bool) ([]byte, error) {
	req, err := http.NewRequest(http.MethodGet, targetURL, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "WikiBots-Status-Builder-Go")
	if isAPI {
		req.Header.Set("Accept", "application/vnd.github+json")
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		msg := string(body)
		if len(msg) > 160 {
			msg = msg[:160]
		}
		return nil, fmt.Errorf("HTTP %d for %s: %s", resp.StatusCode, targetURL, msg)
	}
	return body, nil
}

func getAliases(taskID string) []string {
	if list, ok := taskAliases[taskID]; ok {
		return list
	}
	return []string{taskID}
}

func containsStr(list []string, target string) bool {
	for _, s := range list {
		if s == target {
			return true
		}
	}
	return false
}

func runTokens(runName string) []string {
	s := reRunPrefix.ReplaceAllString(runName, "")
	s = reSchedPrefix.ReplaceAllString(s, "")
	s = reTimePrefix.ReplaceAllString(s, "")
	parts := strings.Split(s, "/")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		p = strings.TrimSpace(p)
		if p != "" {
			out = append(out, p)
		}
	}
	return out
}

func runMatchesTask(run WorkflowRun, taskID string) bool {
	if run.Event != "schedule" {
		return false
	}
	aliases := getAliases(taskID)
	for _, tok := range runTokens(run.Name) {
		if containsStr(aliases, tok) {
			return true
		}
	}
	return false
}

func isQueuedStatus(s string) bool {
	return s == "queued" || s == "waiting" || s == "pending" || s == "requested"
}

func aggregateOutcomes(outcomes []string) string {
	for _, o := range outcomes {
		if o == "in_progress" {
			return "in_progress"
		}
	}
	for _, o := range outcomes {
		if isQueuedStatus(o) {
			return "queued"
		}
	}
	for _, o := range outcomes {
		if o == "timed_out" {
			return "timed_out"
		}
	}
	for _, o := range outcomes {
		if o == "failure" || o == "action_required" {
			return "failure"
		}
	}
	for _, o := range outcomes {
		if o == "cancelled" {
			return "cancelled"
		}
	}
	allSkipped := len(outcomes) > 0
	for _, o := range outcomes {
		if o != "skipped" {
			allSkipped = false
			break
		}
	}
	if allSkipped {
		return "skipped"
	}
	for _, o := range outcomes {
		if o == "success" {
			return "success"
		}
	}
	if len(outcomes) > 0 && outcomes[0] != "" {
		return outcomes[0]
	}
	return "unknown"
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if v != "" {
			return v
		}
	}
	return ""
}

type stepMatch struct {
	job  WorkflowJob
	step JobStep
}

func isJobTimedOut(client *http.Client, jobID int64, token string, cache map[int64]bool) bool {
	if jobID == 0 {
		return false
	}
	if v, ok := cache[jobID]; ok {
		return v
	}
	b, err := httpGetBytes(client, fmt.Sprintf("%s/check-runs/%d/annotations", apiBase, jobID), token, true)
	if err != nil {
		cache[jobID] = false
		return false
	}
	var anns []CheckAnnotation
	if err := json.Unmarshal(b, &anns); err != nil {
		cache[jobID] = false
		return false
	}
	timedOut := false
	for _, a := range anns {
		if reTimeoutMsg.MatchString(a.Message) {
			timedOut = true
			break
		}
	}
	cache[jobID] = timedOut
	return timedOut
}

func resolveFromJobs(client *http.Client, jobs []WorkflowJob, taskID string, runID int64, token string, timeoutCache map[int64]bool) *TaskStatus {
	aliases := getAliases(taskID)
	stepSet := make(map[string]bool)
	for _, a := range aliases {
		stepSet["Run "+a] = true
	}
	for _, s := range stepAliases[taskID] {
		stepSet[s] = true
	}

	var matchedSteps []stepMatch
	for _, job := range jobs {
		if job.Conclusion == "skipped" {
			continue
		}
		for _, step := range job.Steps {
			if stepSet[step.Name] {
				matchedSteps = append(matchedSteps, stepMatch{job: job, step: step})
			}
		}
	}

	if len(matchedSteps) > 0 {
		var active []stepMatch
		for _, m := range matchedSteps {
			if m.step.Conclusion != "skipped" {
				active = append(active, m)
			}
		}
		target := matchedSteps
		if len(active) > 0 {
			target = active
		}
		outcomes := make([]string, 0, len(target))
		var times, starts []string
		for _, m := range target {
			o := m.step.Status
			if m.step.Status == "completed" {
				o = m.step.Conclusion
			}
			if o == "cancelled" && isJobTimedOut(client, m.job.ID, token, timeoutCache) {
				o = "timed_out"
			}
			outcomes = append(outcomes, o)
			if ts := firstNonEmpty(m.step.CompletedAt, m.step.StartedAt, m.job.CompletedAt); ts != "" {
				times = append(times, ts)
			}
			if st := firstNonEmpty(m.step.StartedAt, m.job.StartedAt); st != "" {
				starts = append(starts, st)
			}
		}
		sort.Strings(times)
		sort.Strings(starts)
		lastTime, firstStart := "", ""
		if len(times) > 0 {
			lastTime = times[len(times)-1]
		}
		if len(starts) > 0 {
			firstStart = starts[0]
		}
		detail := fmt.Sprintf("%s → %s", target[0].job.Name, target[0].step.Name)
		if len(target) > 1 {
			detail = fmt.Sprintf("%d 个 Step", len(target))
		}
		return &TaskStatus{
			Status:    aggregateOutcomes(outcomes),
			Timestamp: lastTime,
			StartedAt: firstStart,
			URL:       target[len(target)-1].job.HTMLURL,
			Precision: "Step 精确",
			Detail:    detail,
			RunID:     runID,
		}
	}

	var matchedJobs []WorkflowJob
	for _, job := range jobs {
		if containsStr(aliases, job.Name) {
			matchedJobs = append(matchedJobs, job)
		}
	}
	if len(matchedJobs) > 0 {
		var nonSkipped []WorkflowJob
		for _, j := range matchedJobs {
			if j.Conclusion != "skipped" {
				nonSkipped = append(nonSkipped, j)
			}
		}
		target := matchedJobs
		if len(nonSkipped) > 0 {
			target = nonSkipped
		}
		outcomes := make([]string, 0, len(target))
		var times, starts []string
		for _, j := range target {
			o := j.Status
			if j.Status == "completed" {
				o = j.Conclusion
			}
			if o == "cancelled" && isJobTimedOut(client, j.ID, token, timeoutCache) {
				o = "timed_out"
			}
			outcomes = append(outcomes, o)
			if ts := firstNonEmpty(j.CompletedAt, j.StartedAt); ts != "" {
				times = append(times, ts)
			}
			if j.StartedAt != "" {
				starts = append(starts, j.StartedAt)
			}
		}
		sort.Strings(times)
		sort.Strings(starts)
		lastTime, firstStart := "", ""
		if len(times) > 0 {
			lastTime = times[len(times)-1]
		}
		if len(starts) > 0 {
			firstStart = starts[0]
		}
		detail := target[0].Name
		if len(target) > 1 {
			detail = fmt.Sprintf("%d 个分片", len(target))
		}
		return &TaskStatus{
			Status:    aggregateOutcomes(outcomes),
			Timestamp: lastTime,
			StartedAt: firstStart,
			URL:       target[0].HTMLURL,
			Precision: "Job 精确",
			Detail:    detail,
			RunID:     runID,
		}
	}

	return nil
}

func parseTS(s string) int64 {
	if s == "" {
		return 0
	}
	t, err := time.Parse(time.RFC3339, s)
	if err != nil {
		return 0
	}
	return t.UnixNano()
}

func computeRecentGHADelays(runsByWorkflow map[string][]WorkflowRun, existing []GHADelay, limit int) []GHADelay {
	cst := time.FixedZone("Asia/Shanghai", 8*3600)
	byID := make(map[int64]GHADelay)
	for _, item := range existing {
		if item.RunID != 0 {
			byID[item.RunID] = item
		}
	}

	for wf, runs := range runsByWorkflow {
		for _, r := range runs {
			if r.Event != "schedule" {
				continue
			}
			startStr := firstNonEmpty(r.RunStartedAt, r.CreatedAt)
			actualStart, err := time.Parse(time.RFC3339, startStr)
			if err != nil {
				continue
			}
			runName := firstNonEmpty(r.DisplayTitle, r.Name)
			m := reRunCronTime.FindStringSubmatch(runName)
			if len(m) != 3 {
				continue
			}
			hh, _ := strconv.Atoi(m[1])
			mm, _ := strconv.Atoi(m[2])
			actualCST := actualStart.In(cst)
			planned := time.Date(actualCST.Year(), actualCST.Month(), actualCST.Day(), hh, mm, 0, 0, cst)
			if planned.Sub(actualCST) > time.Minute {
				planned = planned.Add(-24 * time.Hour)
			}
			delaySec := int64(actualStart.Sub(planned).Seconds())
			if delaySec < 0 {
				delaySec = 0
			}
			byID[r.ID] = GHADelay{
				RunID:        r.ID,
				Workflow:     wf,
				RunName:      runName,
				PlannedAt:    planned.UTC().Format(time.RFC3339),
				StartedAt:    actualStart.UTC().Format(time.RFC3339),
				DelaySeconds: delaySec,
				URL:          r.HTMLURL,
			}
		}
	}

	list := make([]GHADelay, 0, len(byID))
	for _, item := range byID {
		list = append(list, item)
	}
	sort.Slice(list, func(i, j int) bool {
		return parseTS(list[i].StartedAt) > parseTS(list[j].StartedAt)
	})
	if len(list) > limit {
		list = list[:limit]
	}
	return list
}

func loadReadme(client *http.Client, relPath string) (string, error) {
	if root := os.Getenv("REPO_ROOT"); root != "" {
		localPath := filepath.Join(root, relPath)
		if b, err := os.ReadFile(localPath); err == nil {
			return string(b), nil
		}
	}
	b, err := httpGetBytes(client, rawBase+"/"+relPath, "", false)
	if err != nil {
		return "", err
	}
	return string(b), nil
}

func workflowRunQuery(page int, sinceISO string) string {
	query := url.Values{
		"event":    {"schedule"},
		"per_page": {"100"},
		"page":     {strconv.Itoa(page)},
	}
	if sinceISO != "" {
		query.Set("created", ">="+sinceISO)
	}
	return query.Encode()
}

func main() {
	buildStartedAt := time.Now().UTC()
	outputPath := os.Getenv("STATUS_OUTPUT")
	if outputPath == "" {
		outputPath = "status.json"
	}
	lookbackHours := 36
	if v := os.Getenv("LOOKBACK_HOURS"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			lookbackHours = n
		}
	}
	forceFull := os.Getenv("FORCE_FULL") == "1"
	token := strings.TrimSpace(firstNonEmpty(os.Getenv("GITHUB_TOKEN"), os.Getenv("GH_TOKEN")))

	var existing *StatusFile
	if !forceFull {
		if b, err := os.ReadFile(outputPath); err == nil {
			var prev StatusFile
			// A legacy snapshot may contain manual runs with no event provenance.
			// Rebuild once instead of preserving those results indefinitely.
			if json.Unmarshal(b, &prev) == nil && prev.ScheduledOnly && prev.GeneratedAt != "" && prev.Sites != nil {
				existing = &prev
			}
		}
	}

	isIncremental := existing != nil
	sinceISO := buildStartedAt.Add(-time.Duration(lookbackHours) * time.Hour).Format("2006-01-02T15:04:05Z")
	if isIncremental {
		fmt.Printf("Mode: incremental (since %s)\n", sinceISO)
	} else {
		fmt.Println("Mode: full initialization (paginated)")
	}

	client := &http.Client{Timeout: 30 * time.Second}

	catalogs := make(map[string]Catalog)
	// The status workflow contributes delay samples, not wiki task or job rows.
	workflowSet := map[string]bool{"deploy-status.yaml": true}
	for _, cfg := range sites {
		md, err := loadReadme(client, cfg.ReadmePath)
		if err != nil {
			fmt.Fprintf(os.Stderr, "Error loading %s: %v\n", cfg.ReadmePath, err)
			os.Exit(1)
		}
		catalogs[cfg.Key] = parseReadme(md)
		for _, wf := range cfg.Workflows {
			workflowSet[wf] = true
		}
	}

	runsByWorkflow := make(map[string][]WorkflowRun)
	maxPages := 10
	if isIncremental {
		maxPages = 2
	}
	for wf := range workflowSet {
		var allRuns []WorkflowRun
		for page := 1; page <= maxPages; page++ {
			since := ""
			if isIncremental {
				since = sinceISO
			}
			query := workflowRunQuery(page, since)
			b, err := httpGetBytes(client, fmt.Sprintf("%s/actions/workflows/%s/runs?%s", apiBase, wf, query), token, true)
			if err != nil {
				fmt.Fprintf(os.Stderr, "Error fetching runs for %s: %v\n", wf, err)
				os.Exit(1)
			}
			var resp WorkflowRunsResp
			if err := json.Unmarshal(b, &resp); err != nil {
				fmt.Fprintf(os.Stderr, "Error decoding runs for %s: %v\n", wf, err)
				os.Exit(1)
			}
			for _, run := range resp.WorkflowRuns {
				if run.Event == "schedule" {
					allRuns = append(allRuns, run)
				}
			}
			if len(resp.WorkflowRuns) < 100 {
				break
			}
		}
		runsByWorkflow[wf] = allRuns
		fmt.Printf("Fetched runs -> %s: %d\n", wf, len(allRuns))
	}

	type matchItem struct {
		siteKey string
		taskID  string
		latest  WorkflowRun
	}
	var matches []matchItem
	runsNeedJobs := make(map[int64]bool)

	for _, cfg := range sites {
		cat := catalogs[cfg.Key]
		freqTasks := map[string][]TaskDef{
			"daily":   cat.Daily,
			"weekly":  cat.Weekly,
			"monthly": cat.Monthly,
		}
		for freq, list := range freqTasks {
			runs := runsByWorkflow[cfg.Workflows[freq]]
			for _, task := range list {
				for _, r := range runs {
					if runMatchesTask(r, task.ID) {
						matches = append(matches, matchItem{siteKey: cfg.Key, taskID: task.ID, latest: r})
						runsNeedJobs[r.ID] = true
						break
					}
				}
			}
		}
	}

	jobsByRunID := make(map[int64][]WorkflowJob)
	for runID := range runsNeedJobs {
		b, err := httpGetBytes(client, fmt.Sprintf("%s/actions/runs/%d/jobs", apiBase, runID), token, true)
		if err != nil {
			fmt.Fprintf(os.Stderr, "Error fetching jobs for run %d: %v\n", runID, err)
			os.Exit(1)
		}
		var resp WorkflowJobsResp
		if err := json.Unmarshal(b, &resp); err != nil {
			fmt.Fprintf(os.Stderr, "Error decoding jobs for run %d: %v\n", runID, err)
			os.Exit(1)
		}
		jobsByRunID[runID] = resp.Jobs
	}
	fmt.Printf("Fetched jobs for %d unique runs.\n", len(jobsByRunID))

	sitesOut := make(map[string]SiteData)
	for _, cfg := range sites {
		tasksMap := make(map[string]TaskStatus)
		if existing != nil {
			if prevSite, ok := existing.Sites[cfg.Key]; ok {
				for k, v := range prevSite.Tasks {
					tasksMap[k] = v
				}
			}
		}
		sitesOut[cfg.Key] = SiteData{
			Catalog: catalogs[cfg.Key],
			Tasks:   tasksMap,
		}
	}

	timeoutCache := make(map[int64]bool)
	for _, m := range matches {
		jobs := jobsByRunID[m.latest.ID]
		res := resolveFromJobs(client, jobs, m.taskID, m.latest.ID, token, timeoutCache)
		if res == nil {
			st := m.latest.Conclusion
			if m.latest.Status != "completed" {
				st = m.latest.Status
				if isQueuedStatus(st) {
					st = "queued"
				}
			}
			prec := "单任务 Run"
			if len(runTokens(m.latest.Name)) > 1 {
				prec = "Run 级"
			}
			res = &TaskStatus{
				Status:    st,
				Timestamp: firstNonEmpty(m.latest.UpdatedAt, m.latest.RunStartedAt, m.latest.CreatedAt),
				StartedAt: firstNonEmpty(m.latest.RunStartedAt, m.latest.CreatedAt),
				URL:       m.latest.HTMLURL,
				Precision: prec,
				Detail:    m.latest.Name,
				RunID:     m.latest.ID,
			}
		}
		tasksMap := sitesOut[m.siteKey].Tasks
		prev, hasPrev := tasksMap[m.taskID]
		if !hasPrev || parseTS(res.Timestamp) >= parseTS(prev.Timestamp) {
			tasksMap[m.taskID] = *res
		}
	}

	var prevRecent []GHADelay
	if existing != nil {
		prevRecent = existing.GHADelayRecent
		if len(prevRecent) == 0 && existing.GHADelay != nil {
			prevRecent = []GHADelay{*existing.GHADelay}
		}
	}
	ghaDelayRecent := computeRecentGHADelays(runsByWorkflow, prevRecent, 3)
	var ghaDelay *GHADelay
	if len(ghaDelayRecent) > 0 {
		first := ghaDelayRecent[0]
		ghaDelay = &first
	}

	var lbPtr *int
	mode := "full"
	if isIncremental {
		mode = "incremental"
		lbPtr = &lookbackHours
	}

	out := StatusFile{
		ScheduledOnly:  true,
		GeneratedAt:    time.Now().UTC().Format(time.RFC3339),
		BuildStartedAt: buildStartedAt.Format(time.RFC3339),
		Mode:           mode,
		LookbackHours:  lbPtr,
		GHADelay:       ghaDelay,
		GHADelayRecent: ghaDelayRecent,
		Sites:          sitesOut,
	}

	if dir := filepath.Dir(outputPath); dir != "." && dir != "" {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			fmt.Fprintf(os.Stderr, "Error creating output dir: %v\n", err)
			os.Exit(1)
		}
	}
	encoded, err := json.MarshalIndent(out, "", "  ")
	if err != nil {
		fmt.Fprintf(os.Stderr, "Error encoding JSON: %v\n", err)
		os.Exit(1)
	}
	encoded = append(encoded, '\n')
	if err := os.WriteFile(outputPath, encoded, 0o644); err != nil {
		fmt.Fprintf(os.Stderr, "Error writing %s: %v\n", outputPath, err)
		os.Exit(1)
	}

	for _, cfg := range sites {
		fmt.Printf("Site %s: %d tasks recorded.\n", cfg.Key, len(sitesOut[cfg.Key].Tasks))
	}
}
