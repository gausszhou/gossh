//go:build !windows

package cmd

import (
	"os/exec"
	"syscall"
)

// setBackgroundProcAttr detaches the child into its own session so closing
// the terminal or sending SIGHUP to the parent's process group does not
// stop the server.
func setBackgroundProcAttr(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
}
