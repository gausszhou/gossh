package api

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/gausszhou/gossh/internal/host"
	"github.com/gausszhou/gossh/internal/session"
)

// Browser image paste → file where the session runs → pasted path.
//
// The browser clipboard is not visible to programs running in a session:
// a TUI on a remote (or even local) host cannot read it, and PTY input is
// just a byte stream. Many TUI agents (opencode, for one) accept a pasted
// local file path and turn it into an attachment, so this endpoint stages
// the image where the program runs and the browser pastes that path.
const (
	// maxPastedImageBytes matches opencode's local attachment limit. The
	// browser reports larger images as an error instead of silently
	// truncating them.
	maxPastedImageBytes = 20 << 20
	// pastedImageRetention bounds the staging directory; pasted images are
	// normally read immediately by the TUI, but keep them for a while so
	// drafts/history that refer to the path can be restored.
	pastedImageRetention = 7 * 24 * time.Hour
	// pastedImageRemoteTimeout bounds the auxiliary SSH exec channel used
	// to write the file. The terminal session's own connection is reused.
	pastedImageRemoteTimeout = 60 * time.Second
)

// pastedImageExt maps the content types opencode can attach (and that a
// browser clipboard commonly holds) to their canonical extension. Only
// these types are written to disk.
var pastedImageExt = map[string]string{
	"image/png":  ".png",
	"image/jpeg": ".jpg",
	"image/gif":  ".gif",
	"image/webp": ".webp",
}

type pasteImageResponse struct {
	Path string `json:"path"`
}

func writePastedImageTooLarge(w http.ResponseWriter) {
	writeError(w, http.StatusRequestEntityTooLarge, "image is too large (20 MB max)")
}

// handlePasteImage implements POST /api/sessions/{id}/paste-image.
// Body is the raw image; the response is its absolute path where the
// session runs. The frontend then pastes that path into the PTY.
func (server *Server) handlePasteImage(w http.ResponseWriter, r *http.Request) {
	if !server.options.PermitWrite {
		writeError(w, http.StatusForbidden, "write is disabled (--permit-write=false)")
		return
	}

	sess, err := server.manager.Get(r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusNotFound, "session not found")
		return
	}
	if sess.State() == session.StateDestroyed {
		writeError(w, http.StatusConflict, "session is destroyed")
		return
	}
	if r.ContentLength > maxPastedImageBytes {
		writePastedImageTooLarge(w)
		return
	}

	data, err := io.ReadAll(io.LimitReader(r.Body, maxPastedImageBytes+1))
	if err != nil {
		writeError(w, http.StatusBadRequest, "failed to read image")
		return
	}
	if len(data) == 0 {
		writeError(w, http.StatusBadRequest, "empty image")
		return
	}
	if len(data) > maxPastedImageBytes {
		writePastedImageTooLarge(w)
		return
	}

	// Sniff the bytes instead of trusting the browser-supplied Content-Type:
	// the extension we hand to opencode must match the real content, and
	// the endpoint must not write arbitrary data into the session's environment.
	contentType := http.DetectContentType(data)
	ext, ok := pastedImageExt[contentType]
	if !ok {
		writeError(w, http.StatusUnsupportedMediaType, "unsupported image type")
		return
	}

	name, err := newPastedImageName(ext)
	if err != nil {
		log.Printf("Failed to generate pasted image name: %s", err)
		writeError(w, http.StatusInternalServerError, "failed to name image")
		return
	}

	var savedPath string
	if host.IsLocal(sess.Spec().HostID) {
		savedPath, err = savePastedImageLocal(name, data)
	} else {
		savedPath, err = savePastedImageRemote(sess, name, data)
	}
	if err != nil {
		log.Printf("Failed to save pasted image for session %s: %s", sess.ID(), err)
		writeError(w, http.StatusBadGateway, "failed to save image for the session")
		return
	}

	writeJSON(w, http.StatusOK, pasteImageResponse{Path: savedPath})
}

// newPastedImageName returns a collision-resistant name with no characters
// that need shell quoting. The "paste-" prefix is also what pruning looks
// for, so it must not change.
func newPastedImageName(ext string) (string, error) {
	var rnd [6]byte
	if _, err := rand.Read(rnd[:]); err != nil {
		return "", err
	}
	return "paste-" + time.Now().Format("20060102-150405") + "-" + hex.EncodeToString(rnd[:]) + ext, nil
}

// pastedImageDir is the per-user staging directory on the machine that runs
// the gossh server (the local server). It is separate from the inventory so
// clearing it can never lose user configuration.
func pastedImageDir() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".gossh", "pasted"), nil
}

func savePastedImageLocal(name string, data []byte) (string, error) {
	dir, err := pastedImageDir()
	if err != nil {
		return "", err
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	prunePastedImages(dir)
	full := filepath.Join(dir, name)
	f, err := os.OpenFile(full, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return "", err
	}
	if _, err := f.Write(data); err != nil {
		_ = f.Close()
		_ = os.Remove(full)
		return "", err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(full)
		return "", err
	}
	return full, nil
}

// prunePastedImages removes only files this endpoint created, by name and
// age. Best effort: a cleanup failure must not fail the paste.
func prunePastedImages(dir string) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	cutoff := time.Now().Add(-pastedImageRetention)
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasPrefix(entry.Name(), "paste-") {
			continue
		}
		info, err := entry.Info()
		if err != nil || !info.ModTime().Before(cutoff) {
			continue
		}
		_ = os.Remove(filepath.Join(dir, entry.Name()))
	}
}

// savePastedImageRemote stages the image on the SSH host through an extra
// exec channel on the session's existing connection. Writing files over
// exec avoids a new dependency on an SFTP subsystem (many hosts disable
// it) and needs only a POSIX shell, an extra exec channel, a writable
// $HOME and a find with -exec (see the README for the SSH limitations);
// file contents travel on stdin, never through a command line.
func savePastedImageRemote(sess *session.Session, name string, data []byte) (string, error) {
	client, err := sess.SSHClient()
	if err != nil {
		return "", err
	}
	sshSess, err := client.NewSession()
	if err != nil {
		return "", fmt.Errorf("open ssh session: %w", err)
	}
	defer sshSess.Close()

	var stdout, stderr bytes.Buffer
	sshSess.Stdin = bytes.NewReader(data)
	sshSess.Stdout = &stdout
	sshSess.Stderr = &stderr

	script := fmt.Sprintf(`d="${HOME:?}/.gossh/pasted"
umask 077
mkdir -p "$d" || exit 1
p="$d/%s"
cat > "$p" || exit 1
find "$d" -maxdepth 1 -type f -name "paste-*" -mmin +%d -exec rm -f {} + 2>/dev/null || true
printf "%%s" "$p"`, name, int(pastedImageRetention/time.Minute))
	// name is generated locally and contains no single quotes, so the
	// script is safe to single-quote for the user's login shell. Running it
	// under sh avoids depending on that shell's syntax.
	cmd := "sh -c '" + script + "'"

	done := make(chan error, 1)
	go func() { done <- sshSess.Run(cmd) }()
	select {
	case err = <-done:
	case <-time.After(pastedImageRemoteTimeout):
		_ = sshSess.Close()
		<-done
		err = errors.New("timed out writing image on the remote host")
	}
	if err != nil {
		if msg := strings.TrimSpace(stderr.String()); msg != "" {
			return "", fmt.Errorf("%s: %w", msg, err)
		}
		return "", err
	}
	path := strings.TrimSpace(stdout.String())
	if !strings.HasPrefix(path, "/") {
		return "", fmt.Errorf("remote host returned an unexpected path: %q", path)
	}
	return path, nil
}
