package cmd

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/spf13/cobra"

	"github.com/gausszhou/gossh/internal/utils"
)

// backgroundChildEnv marks the re-executed child of `serve --background`.
// The parent strips --background before exec, so the child normally sees
// the flag unset; the env guard also prevents an accidental recursion when
// the flag appears in an inherited argv.
const backgroundChildEnv = "GOSSH_BACKGROUND_CHILD"

// startBackgroundServe re-executes this binary without --background, in a
// new session, with stdin from /dev/null and stdout/stderr appended to the
// configured log file. The parent waits briefly so an immediate bind/config
// failure is reported instead of exiting successfully.
func startBackgroundServe(cmd *cobra.Command) error {
	logFlag, _ := cmd.Flags().GetString("log-file")
	logPath := ""
	if logFlag != "" {
		logPath = utils.Expand(logFlag)
	}

	if logPath == "" {
		tokenFile, _ := cmd.Flags().GetString("token-file")
		if tokenFile == "" {
			return fmt.Errorf("--background with an empty --log-file and --token-file would hide the generated access token; set one of them")
		}
	}

	var out *os.File
	var err error
	if logPath == "" {
		out, err = os.OpenFile(os.DevNull, os.O_WRONLY, 0)
	} else {
		if mkErr := os.MkdirAll(filepath.Dir(logPath), 0o700); mkErr != nil {
			return fmt.Errorf("failed to create log directory for `%s`: %w", logPath, mkErr)
		}
		out, err = os.OpenFile(logPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	}
	if err != nil {
		return fmt.Errorf("failed to open background log: %w", err)
	}
	defer out.Close()
	// Apply to files created by an older, more permissive release.
	if logPath != "" {
		if chErr := out.Chmod(0o600); chErr != nil {
			return fmt.Errorf("failed to secure background log `%s`: %w", logPath, chErr)
		}
	}

	stdin, err := os.Open(os.DevNull)
	if err != nil {
		return fmt.Errorf("failed to open /dev/null: %w", err)
	}
	defer stdin.Close()

	exe, err := os.Executable()
	if err != nil {
		return fmt.Errorf("failed to locate the gossh binary: %w", err)
	}
	child := exec.Command(exe, stripBackgroundArgs(os.Args[1:])...)
	child.Env = append(os.Environ(), backgroundChildEnv+"=1")
	child.Stdin = stdin
	child.Stdout = out
	child.Stderr = out
	setBackgroundProcAttr(child)

	if err := child.Start(); err != nil {
		return fmt.Errorf("failed to start background server: %w", err)
	}

	// Catch a child that dies immediately (port in use, bad config). After
	// the grace period the child is detached and the parent returns.
	waited := make(chan error, 1)
	go func() { waited <- child.Wait() }()
	select {
	case waitErr := <-waited:
		if waitErr == nil {
			return fmt.Errorf("background server exited immediately")
		}
		return fmt.Errorf("background server exited immediately: %w (see %s)", waitErr, backgroundLogLabel(logPath))
	case <-time.After(500 * time.Millisecond):
	}

	fmt.Printf("GoSSH server started in background (pid %d)\n", child.Process.Pid)
	fmt.Printf("Stop: kill %d\n", child.Process.Pid)
	fmt.Printf("Log: %s\n", backgroundLogLabel(logPath))
	return nil
}

func backgroundLogLabel(path string) string {
	if path == "" {
		return "(disabled; --log-file was empty)"
	}
	return path
}

// stripBackgroundArgs removes the flag that only the parent understands.
// Both "--background" and "--background=<bool>" forms are accepted by
// cobra; the child must see neither.
func stripBackgroundArgs(args []string) []string {
	out := make([]string, 0, len(args))
	for _, arg := range args {
		if arg == "--background" || strings.HasPrefix(arg, "--background=") {
			continue
		}
		out = append(out, arg)
	}
	return out
}
