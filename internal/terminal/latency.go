package terminal

// HostLatency is a measured server-to-host round-trip latency (the second
// latency segment). OK is false when the measurement is currently unknown.
type HostLatency struct {
	MS int
	OK bool
}
