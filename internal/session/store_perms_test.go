package session

import (
	"os"
	"path/filepath"
	"testing"
)

func TestFileStoreUsesOwnerOnlyPermissions(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state", "sessions.json")
	store, err := NewFileStore(path)
	if err != nil {
		t.Fatalf("NewFileStore: %v", err)
	}
	if err := store.Record(Metadata{ID: "s1"}); err != nil {
		t.Fatalf("Record: %v", err)
	}

	dirInfo, err := os.Stat(filepath.Dir(path))
	if err != nil {
		t.Fatalf("stat dir: %v", err)
	}
	if got := dirInfo.Mode().Perm(); got != 0o700 {
		t.Errorf("session dir mode = %o, want 700", got)
	}
	fileInfo, err := os.Stat(path)
	if err != nil {
		t.Fatalf("stat file: %v", err)
	}
	if got := fileInfo.Mode().Perm(); got != 0o600 {
		t.Errorf("session file mode = %o, want 600", got)
	}
}
