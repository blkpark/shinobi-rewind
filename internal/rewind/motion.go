package rewind

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"regexp"
	"sort"
	"strconv"
	"time"
)

const motionIndexMaxBytes = 128 * 1024
const motionIndexMaxEvents = 4096

var motionIndexFile = regexp.MustCompile(`^([0-9]{13})\.json$`)

type motionIndexEvent struct {
	At  int64  `json:"atMs"`
	End *int64 `json:"endMs,omitempty"`
}

type motionIndexDocument struct {
	Version int                `json:"version"`
	Start   int64              `json:"startMs"`
	End     int64              `json:"endMs"`
	Events  []motionIndexEvent `json:"events"`
}

// Read the same bounded, camera-scoped index contract from either local CPU
// results or an operator-managed external worker. Never request a remote URL.
func readMotionIndex(rootPath, camera string, from, to time.Time) ([]Event, int, error) {
	results := make([]Event, 0)
	if !compactCamera.MatchString(camera) {
		return results, 0, fmt.Errorf("invalid camera")
	}
	root, err := os.OpenRoot(rootPath)
	if err != nil {
		return nil, 0, err
	}
	defer root.Close()
	utcEarly := from.Add(-2 * time.Hour).UTC()
	day := time.Date(utcEarly.Year(), utcEarly.Month(), utcEarly.Day(), 0, 0, 0, 0, time.UTC)
	fromMS, toMS := from.UnixMilli(), to.UnixMilli()
	count := 0
	seen := make(map[int64]struct{})
	for ; !day.After(to.UTC()); day = day.AddDate(0, 0, 1) {
		prefix := path.Join(day.Format(time.DateOnly), camera)
		dirMeta, err := root.Lstat(prefix)
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil || !dirMeta.IsDir() {
			return nil, count, fmt.Errorf("invalid motion index directory")
		}
		dir, err := root.Open(prefix)
		if err != nil {
			return nil, count, err
		}
		entries, reading := dir.ReadDir(1025)
		dir.Close()
		if reading != nil && !errors.Is(reading, io.EOF) {
			return nil, count, reading
		}
		if len(entries) > 1024 {
			return nil, count, fmt.Errorf("motion index entry limit exceeded")
		}
		for _, entry := range entries {
			m := motionIndexFile.FindStringSubmatch(entry.Name())
			if m == nil || !entry.Type().IsRegular() {
				continue
			}
			stamp, _ := strconv.ParseInt(m[1], 10, 64)
			if stamp >= toMS || stamp+7200000 <= fromMS || time.UnixMilli(stamp).UTC().Format(time.DateOnly) != day.Format(time.DateOnly) {
				continue
			}
			doc, err := loadMotionDoc(root, path.Join(prefix, entry.Name()), stamp)
			if err != nil {
				// Do not represent malformed or unreadable analysis as zero motion.
				return nil, count, err
			}
			if doc.End <= fromMS {
				continue
			}
			count++
			for _, event := range doc.Events {
				if event.At >= toMS || (event.At < fromMS && (event.End == nil || *event.End <= fromMS)) {
					continue
				}
				if _, exists := seen[event.At]; exists {
					continue
				}
				seen[event.At] = struct{}{}
				next := Event{CameraID: camera, ID: "motion-index." + strconv.FormatInt(event.At, 10), At: time.UnixMilli(event.At).UTC()}
				if event.End != nil {
					end := time.UnixMilli(*event.End).UTC()
					next.End = &end
				}
				results = append(results, next)
				if len(results) > motionIndexMaxEvents {
					return nil, count, fmt.Errorf("motion index event limit exceeded")
				}
			}
		}
	}
	sort.Slice(results, func(i, j int) bool { return results[i].At.Before(results[j].At) })
	return results, count, nil
}

func loadMotionDoc(root *os.Root, name string, stamp int64) (motionIndexDocument, error) {
	var doc motionIndexDocument
	before, err := root.Lstat(name)
	if err != nil || !before.Mode().IsRegular() || before.Size() < 1 || before.Size() > motionIndexMaxBytes {
		return doc, fmt.Errorf("invalid motion index file")
	}
	f, err := root.Open(name)
	if err != nil {
		return doc, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !os.SameFile(before, info) || !info.Mode().IsRegular() {
		return doc, fmt.Errorf("motion index file changed")
	}
	dec := json.NewDecoder(io.LimitReader(f, motionIndexMaxBytes+1))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&doc); err != nil {
		return doc, fmt.Errorf("invalid motion index JSON")
	}
	var extra any
	if !errors.Is(dec.Decode(&extra), io.EOF) || doc.Version != 1 || doc.Start != stamp || doc.End-doc.Start < 1000 || doc.End-doc.Start > 7200000 || doc.Events == nil || len(doc.Events) > motionIndexMaxEvents {
		return doc, fmt.Errorf("invalid analyzed clip")
	}
	for _, event := range doc.Events {
		if event.At < doc.Start || event.At >= doc.End || (event.End != nil && (*event.End <= event.At || *event.End > doc.End)) {
			return doc, fmt.Errorf("invalid motion range")
		}
	}
	return doc, nil
}
