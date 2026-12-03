package api

import (
	"os"
	"path/filepath"
	"testing"
)

func TestTitleStoreUsesOwnerOnlyPermissions(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state", "title.json")
	store := NewTitleStore(path)
	if err := store.Set("prod"); err != nil {
		t.Fatalf("Set: %v", err)
	}

	dirInfo, err := os.Stat(filepath.Dir(path))
	if err != nil {
		t.Fatalf("stat dir: %v", err)
	}
	if got := dirInfo.Mode().Perm(); got != 0o700 {
		t.Errorf("title dir mode = %o, want 700", got)
	}
	fileInfo, err := os.Stat(path)
	if err != nil {
		t.Fatalf("stat file: %v", err)
	}
	if got := fileInfo.Mode().Perm(); got != 0o600 {
		t.Errorf("title file mode = %o, want 600", got)
	}
}
