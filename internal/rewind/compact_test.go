package rewind

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestCompactTimelineSummaryAndRange(t *testing.T) {
	day, e := parseKSTDate("2025-01-02")
	if e != nil {
		t.Fatal(e)
	}
	camera := "DEMO-A"
	root := t.TempDir()
	mk := func(at time.Time, data []byte) string {
		t.Helper()
		file := fmt.Sprintf("%d-60000-%x.mp4", at.UnixMilli(), sha256.Sum256(data))
		rel := compactPath(camera, file, at)
		p := filepath.Join(root, rel)
		if e := os.MkdirAll(filepath.Dir(p), 0700); e != nil {
			t.Fatal(e)
		}
		if e := os.WriteFile(p, data, 0600); e != nil {
			t.Fatal(e)
		}
		seg, ok := parseCompact(camera, file)
		if !ok {
			t.Fatal("failed to parse test file")
		}
		return seg.ID
	}
	available := mk(day.Add(-30*time.Second), []byte("0123456789"))
	covered := mk(day.Add(time.Hour), []byte("preferred original"))
	nowRaw := Segment{ID: "original", CameraID: camera, Start: day.Add(time.Hour), End: day.Add(time.Hour + time.Minute), State: "recorded"}
	source := compactFixture{testSource: testSource{cameras: []Camera{{ID: camera}}}, items: []Segment{nowRaw}}
	srv := httptest.NewServer(NewService(Config{CompactArchiveRoot: root}, source).Handler())
	defer srv.Close()
	get := func(route string) *http.Response {
		t.Helper()
		res, e := srv.Client().Get(srv.URL + route)
		if e != nil {
			t.Fatal(e)
		}
		return res
	}
	res := get("/api/v1/timeline?date=2025-01-02&camera=" + camera)
	var timeline Timeline
	if res.StatusCode != 200 || json.NewDecoder(res.Body).Decode(&timeline) != nil {
		t.Fatal("timeline unavailable")
	}
	res.Body.Close()
	if len(timeline.Segments) != 2 || timeline.Segments[0].ID != available || !timeline.Segments[0].Compact || timeline.Segments[1].ID == covered || timeline.Segments[1].ID != nowRaw.ID {
		t.Fatalf("bad timeline: %+v", timeline)
	}
	res = get("/api/v1/recording-summary?from=2025-01-02&to=2025-01-02&cameras=" + camera)
	var summary RecordingSummary
	if res.StatusCode != 200 || json.NewDecoder(res.Body).Decode(&summary) != nil {
		t.Fatal("summary unavailable")
	}
	res.Body.Close()
	if len(summary.Days) != 1 || summary.Days[0].Hours[0].Compact != 1 || summary.Days[0].Hours[0].Recorded != 0 || summary.Days[0].Hours[1].Recorded != 1 {
		t.Fatalf("bad compact summary")
	}
	req, _ := http.NewRequest("GET", srv.URL+"/api/v1/videos/"+available, nil)
	req.Header.Set("Range", "bytes=2-4")
	res, e = srv.Client().Do(req)
	if e != nil {
		t.Fatal(e)
	}
	content, _ := io.ReadAll(res.Body)
	res.Body.Close()
	if res.StatusCode != 206 || string(content) != "234" || res.Header.Get("Content-Type") != "video/mp4" {
		t.Fatal("compact range did not playback")
	}
	res = get("/api/v1/videos/compact.unknown." + available[len("compact."+camera+"."):])
	res.Body.Close()
	if res.StatusCode != 404 {
		t.Fatal("unexpected access for unknown camera")
	}
}

type compactFixture struct {
	testSource
	items []Segment
}

func (s compactFixture) Timeline(_ context.Context, _ time.Time, camera string) (Timeline, error) {
	return Timeline{CameraID: camera, Segments: s.items}, nil
}
func (s compactFixture) Recordings(_ context.Context, _, _ time.Time, _ string) ([]Segment, error) {
	return s.items, nil
}
