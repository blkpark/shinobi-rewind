package rewind

import (
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

const compactPrefix = "compact."

var compactCamera = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
var compactFile = regexp.MustCompile(`^([0-9]{13})-([0-9]{1,7})-([0-9a-f]{64})\.mp4$`)

// Only the isolated, read-only compact archive root is visible to this reader.
// An atomic producer publishes <UTC day>/<camera>/<start ms>-<length ms>-<sha256>.mp4.
func parseCompact(camera, file string) (Segment, bool) {
	m := compactFile.FindStringSubmatch(file)
	if !compactCamera.MatchString(camera) || m == nil {
		return Segment{}, false
	}
	startMs, _ := strconv.ParseInt(m[1], 10, 64)
	length, _ := strconv.ParseInt(m[2], 10, 64)
	if length < 1000 || length > int64((2*time.Hour)/time.Millisecond) {
		return Segment{}, false
	}
	start := time.UnixMilli(startMs).UTC()
	noAudio := false
	return Segment{ID: compactPrefix + camera + "." + strings.TrimSuffix(file, ".mp4"), CameraID: camera, Start: start, End: start.Add(time.Duration(length) * time.Millisecond), State: "recorded", HasAudio: &noAudio, Compact: true}, true
}

func compactPath(camera, file string, start time.Time) string {
	return path.Join(start.UTC().Format(time.DateOnly), camera, file)
}

func (s *Service) compactSegments(camera string, from, to time.Time) ([]Segment, error) {
	if s.config.CompactArchiveRoot == "" || !compactCamera.MatchString(camera) {
		return nil, nil
	}
	root, err := os.OpenRoot(s.config.CompactArchiveRoot)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	fromUTC := from.Add(-2 * time.Hour).UTC()
	day := time.Date(fromUTC.Year(), fromUTC.Month(), fromUTC.Day(), 0, 0, 0, 0, time.UTC)
	var segments []Segment
	for ; day.Before(to); day = day.AddDate(0, 0, 1) {
		name := path.Join(day.Format(time.DateOnly), camera)
		dir, err := root.Open(name)
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil {
			return nil, err
		}
		entries, err := dir.ReadDir(1025)
		dir.Close()
		if err != nil && len(entries) == 0 && !errors.Is(err, fs.ErrNotExist) && !errors.Is(err, io.EOF) {
			return nil, err
		}
		if len(entries) > 1024 {
			return nil, fmt.Errorf("compact archive directory exceeds entry limit")
		}
		for _, entry := range entries {
			segment, ok := parseCompact(camera, entry.Name())
			if !ok || !entry.Type().IsRegular() || segment.Start.UTC().Format(time.DateOnly) != day.Format(time.DateOnly) || !segment.Start.Before(to) || !segment.End.After(from) {
				continue
			}
			info, err := entry.Info()
			if err != nil || !info.Mode().IsRegular() || info.Size() <= 0 {
				continue
			}
			segments = append(segments, segment)
		}
	}
	return segments, nil
}

func (s *Service) mergeCompact(camera string, from, to time.Time, originals []Segment) []Segment {
	compact, err := s.compactSegments(camera, from, to)
	if err != nil || len(compact) == 0 {
		return originals
	}
	out := append([]Segment(nil), originals...)
	for _, clip := range compact {
		covered := false
		for _, raw := range originals {
			if raw.State == "recorded" && !raw.Start.After(clip.Start) && !raw.End.Before(clip.End) {
				covered = true
				break
			}
		}
		if !covered {
			out = append(out, clip)
		}
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].Start.Equal(out[j].Start) {
			return !out[i].Compact && out[j].Compact
		}
		return out[i].Start.Before(out[j].Start)
	})
	return out
}

func (s *Service) compactVideo(w http.ResponseWriter, r *http.Request) {
	camera, stem, ok := strings.Cut(strings.TrimPrefix(r.PathValue("id"), compactPrefix), ".")
	file := stem + ".mp4"
	segment, valid := parseCompact(camera, file)
	if !ok || !valid || s.config.CompactArchiveRoot == "" || !s.allowedCamera(r.Context(), camera) {
		http.NotFound(w, r)
		return
	}
	root, err := os.OpenRoot(s.config.CompactArchiveRoot)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer root.Close()
	name := compactPath(camera, file, segment.Start)
	info, err := root.Lstat(name)
	if err != nil || !info.Mode().IsRegular() || info.Size() <= 0 {
		http.NotFound(w, r)
		return
	}
	f, err := root.Open(name)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer f.Close()
	opened, err := f.Stat()
	if err != nil || !os.SameFile(info, opened) || !opened.Mode().IsRegular() {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", "video/mp4")
	w.Header().Set("Cache-Control", "private, no-store")
	http.ServeContent(w, r, "recording.mp4", time.Time{}, f)
}
