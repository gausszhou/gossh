package cmd

import (
	"log"
	"os"
	"path/filepath"
	"testing"
)

func assertPerm(t *testing.T, path string, want os.FileMode) {
	t.Helper()
	info, err := os.Stat(path)
	if err != nil {
		t.Fatalf("stat %s: %v", path, err)
	}
	if got := info.Mode().Perm(); got != want {
		t.Fatalf("%s mode = %04o, want %04o", path, got, want)
	}
}

func TestSetupLogFilePermissions(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)

	old := log.Writer()
	t.Cleanup(func() { log.SetOutput(old) })

	logPath := filepath.Join(home, ".gossh", "logs", "gossh.log")
	if err := setupLogFile(logPath); err != nil {
		t.Fatalf("setupLogFile: %v", err)
	}

	assertPerm(t, filepath.Join(home, ".gossh"), 0o700)
	assertPerm(t, filepath.Join(home, ".gossh", "logs"), 0o700)
	assertPerm(t, logPath, 0o600)
}

func TestSetupLogFileTightensExisting(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)

	old := log.Writer()
	t.Cleanup(func() { log.SetOutput(old) })

	dir := filepath.Join(home, ".gossh", "logs")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(filepath.Join(home, ".gossh"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	logPath := filepath.Join(dir, "gossh.log")
	if err := os.WriteFile(logPath, []byte("old\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(logPath, 0o644); err != nil {
		t.Fatal(err)
	}

	if err := setupLogFile(logPath); err != nil {
		t.Fatalf("setupLogFile: %v", err)
	}

	assertPerm(t, filepath.Join(home, ".gossh"), 0o700)
	assertPerm(t, dir, 0o700)
	assertPerm(t, logPath, 0o600)
}
