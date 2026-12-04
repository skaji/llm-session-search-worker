package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestSyncLock(t *testing.T) {
	if dir := os.Getenv("SYNC_LOCK_TEST_DIR"); dir != "" {
		lock, err := lockSync(dir)
		if err != nil {
			_, _ = os.Stderr.WriteString(err.Error())
			os.Exit(2)
		}
		_ = lock.Close()
		os.Exit(0)
	}

	dir := filepath.Join(t.TempDir(), "data")
	lock, err := lockSync(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = lock.Close() }()
	tryInProcess := func(dir string) ([]byte, error) {
		cmd := exec.Command(os.Args[0], "-test.run=^TestSyncLock$")
		cmd.Env = append(os.Environ(), "SYNC_LOCK_TEST_DIR="+dir)
		return cmd.CombinedOutput()
	}
	if output, err := tryInProcess(dir); err == nil || !strings.Contains(string(output), "another sync is running") {
		t.Fatalf("expected lock contention, got %q, %v", output, err)
	}
	if output, err := tryInProcess(filepath.Join(t.TempDir(), "other")); err != nil {
		t.Fatalf("different data directory: %s: %v", output, err)
	}
	args := os.Args
	os.Args = []string{"sync", "-data-dir", dir, "-dry-run"}
	err = run()
	os.Args = args
	if err == nil || !strings.Contains(err.Error(), "another sync is running") {
		t.Fatalf("dry run should respect the lock: %v", err)
	}
	if err := lock.Close(); err != nil {
		t.Fatal(err)
	}
	if output, err := tryInProcess(dir); err != nil {
		t.Fatalf("lock should be released: %s: %v", output, err)
	}
}
