package rewind

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func saveMotionFixture(t *testing.T, root, camera string, start time.Time, doc motionIndexDocument) string {
	t.Helper()
	dir := filepath.Join(root, start.UTC().Format(time.DateOnly), camera)
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(dir, strconv.FormatInt(start.UnixMilli(), 10)+".json")
	b, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(file, b, 0600); err != nil {
		t.Fatal(err)
	}
	return file
}

func TestMotionIndexScopedCrossDayAndNoSourceNetwork(t *testing.T) {
	root := t.TempDir()
	sliceStart := time.Date(2026, 7, 14, 23, 59, 58, 0, time.UTC)
	at := sliceStart.Add(time.Second).UnixMilli()
	end := sliceStart.Add(4 * time.Second).UnixMilli()
	doc := motionIndexDocument{Version: 1, Start: sliceStart.UnixMilli(), End: sliceStart.Add(5 * time.Second).UnixMilli(), Events: []motionIndexEvent{{At: at, End: &end}}}
	saveMotionFixture(t, root, "primary", sliceStart, doc)
	saveMotionFixture(t, root, "unused", sliceStart, doc)
	from, to := sliceStart.Add(2*time.Second), sliceStart.Add(time.Hour)
	events, examined, err := readMotionIndex(root, "primary", from, to)
	if err != nil || examined != 1 || len(events) != 1 || events[0].CameraID != "primary" || events[0].At.UnixMilli() != at || events[0].End.UnixMilli() != end {
		t.Fatalf("read: events=%+v examined=%d err=%v", events, examined, err)
	}
	if _, _, err := readMotionIndex(root, "../unused", from, to); err == nil {
		t.Fatal("traversal accepted")
	}
	for _, provider := range []string{"internal", "external"} {
		source := testSource{cameras: []Camera{{ID: "primary"}, {ID: "gap"}}}
		h := NewService(Config{MotionMode: provider, MotionIndexRoot: root}, source).Handler()
		cap := httptest.NewRecorder()
		h.ServeHTTP(cap, httptest.NewRequest(http.MethodGet, "/api/v1/capabilities?cameras=primary&date=2026-07-15", nil))
		if cap.Code != 200 || !strings.Contains(cap.Body.String(), `"motion":"available"`) || !strings.Contains(cap.Body.String(), `"motionSource":"`+provider+`"`) {
			t.Fatalf("provider=%s status=%d %s", provider, cap.Code, cap.Body.String())
		}
		noAnalysis := httptest.NewRecorder()
		h.ServeHTTP(noAnalysis, httptest.NewRequest(http.MethodGet, "/api/v1/events?camera=gap&from=2026-07-15T00:00:00Z&to=2026-07-15T01:00:00Z", nil))
		if noAnalysis.Code != 503 {
			t.Fatalf("missing analysis marked usable: %d", noAnalysis.Code)
		}
	}
}

func TestMotionIndexEmptyDifferentFromBadData(t *testing.T) {
	root := t.TempDir()
	start := time.Date(2026, 7, 15, 1, 0, 0, 0, time.UTC)
	doc := motionIndexDocument{Version: 1, Start: start.UnixMilli(), End: start.Add(time.Minute).UnixMilli(), Events: []motionIndexEvent{}}
	name := saveMotionFixture(t, root, "cam", start, doc)
	events, count, err := readMotionIndex(root, "cam", start, start.Add(time.Hour))
	if err != nil || count != 1 || events == nil || len(events) != 0 {
		t.Fatalf("verified empty invalid: %+v %d %v", events, count, err)
	}
	if err := os.WriteFile(name, []byte(`{"version":1,"events":[{}]}`), 0600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := readMotionIndex(root, "cam", start, start.Add(time.Hour)); err == nil {
		t.Fatal("invalid metadata treated as zero motion")
	}
}

func TestOfflineMotionConfigurationDefaultOff(t *testing.T) {
	t.Setenv("DEMO_MODE", "false")
	t.Setenv("SHINOBI_URL", "http://example.invalid")
	t.Setenv("SHINOBI_GROUP_KEY", "fixture")
	t.Setenv("SHINOBI_API_KEY", "fixture")
	t.Setenv("MOTION_MODE", "")
	t.Setenv("MOTION_INDEX_ROOT", "/example")
	c, err := LoadConfig()
	if err != nil || c.MotionMode != "off" || c.MotionIndexRoot != "" {
		t.Fatalf("unexpected default: %+v %v", c, err)
	}
	t.Setenv("MOTION_MODE", "external")
	c, err = LoadConfig()
	if err != nil || c.MotionIndexRoot != "/example" {
		t.Fatalf("unexpected mode: %+v %v", c, err)
	}
	t.Setenv("MOTION_INDEX_ROOT", "")
	if _, err := LoadConfig(); err == nil {
		t.Fatal("external index without a root accepted")
	}
}
