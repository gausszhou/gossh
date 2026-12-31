package api

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"unicode/utf8"
)

const (
	shareMaxSnapshotBytes = 8 << 20
	shareChunkBytes       = 24 << 10
	shareMaxSafeInteger   = 1<<53 - 1
)

var errShareProtocol = errors.New("invalid share protocol")

type shareEnvelope struct {
	Version    int    `json:"v"`
	Type       string `json:"type"`
	Generation uint64 `json:"generation"`
}

type shareAssembly struct {
	kind   string
	id     string
	chunks int
	size   int
	next   int
	data   []byte
}

type shareProtocolValidator struct {
	generation  uint64
	initialized bool
	sequence    uint64
	snapshot    *shareAssembly
	part        *shareAssembly
}

// shareDecodeExact 拒绝缺失字段、未知字段、重复字段及尾随 JSON。
func shareDecodeExact(data []byte, dst interface{}, fields ...string) error {
	if !utf8.Valid(data) {
		return errShareProtocol
	}
	scan := json.NewDecoder(bytes.NewReader(data))
	if err := shareScanValue(scan, 0); err != nil {
		return errShareProtocol
	}
	if _, err := scan.Token(); err != io.EOF {
		return errShareProtocol
	}
	var keys map[string]json.RawMessage
	if err := json.Unmarshal(data, &keys); err != nil || len(keys) != len(fields) {
		return errShareProtocol
	}
	for _, field := range fields {
		raw, ok := keys[field]
		if !ok || (field != "ui" && bytes.Equal(bytes.TrimSpace(raw), []byte("null"))) {
			return errShareProtocol
		}
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return errShareProtocol
	}
	return nil
}

// 限制嵌套并拒绝 JSON 对象中的重复键，避免不同端对同一消息解释不一致。
func shareScanValue(dec *json.Decoder, depth int) error {
	if depth > 64 {
		return errShareProtocol
	}
	token, err := dec.Token()
	if err != nil {
		return err
	}
	delim, ok := token.(json.Delim)
	if !ok {
		return nil
	}
	switch delim {
	case '{':
		keys := make(map[string]struct{})
		for dec.More() {
			key, err := dec.Token()
			if err != nil {
				return err
			}
			name, ok := key.(string)
			if !ok {
				return errShareProtocol
			}
			if _, exists := keys[name]; exists {
				return errShareProtocol
			}
			keys[name] = struct{}{}
			if err := shareScanValue(dec, depth+1); err != nil {
				return err
			}
		}
		token, err = dec.Token()
		if err != nil || token != json.Delim('}') {
			return errShareProtocol
		}
	case '[':
		for dec.More() {
			if err := shareScanValue(dec, depth+1); err != nil {
				return err
			}
		}
		token, err = dec.Token()
		if err != nil || token != json.Delim(']') {
			return errShareProtocol
		}
	default:
		return errShareProtocol
	}
	return nil
}

func newShareAssembly(kind, id string, chunks, size int) (*shareAssembly, error) {
	if size < 1 || size > shareMaxSnapshotBytes || chunks != (size+shareChunkBytes-1)/shareChunkBytes {
		return nil, errShareProtocol
	}
	return &shareAssembly{kind: kind, id: id, chunks: chunks, size: size}, nil
}

func (a *shareAssembly) append(index int, data string) error {
	if index != a.next || index >= a.chunks || len(data) > base64.StdEncoding.EncodedLen(shareChunkBytes) {
		return errShareProtocol
	}
	part, err := base64.StdEncoding.Strict().DecodeString(data)
	expected := min(shareChunkBytes, a.size-len(a.data))
	if err != nil || len(part) != expected {
		return errShareProtocol
	}
	a.data = append(a.data, part...)
	a.next++
	return nil
}

func shareTerminalValid(data []byte) bool {
	var term struct {
		Columns      int    `json:"columns"`
		Rows         int    `json:"rows"`
		ScrollOffset int    `json:"scrollOffset"`
		Serialized   string `json:"serialized"`
	}
	return shareDecodeExact(data, &term, "columns", "rows", "scrollOffset", "serialized") == nil &&
		term.Columns >= 2 && term.Columns <= 1000 && term.Rows >= 2 && term.Rows <= 1000 &&
		term.ScrollOffset >= 0 && term.ScrollOffset <= 1000
}

func shareObjectValid(data []byte) bool {
	if !utf8.Valid(data) {
		return false
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	if shareScanValue(dec, 0) != nil {
		return false
	}
	if _, err := dec.Token(); err != io.EOF {
		return false
	}
	var object map[string]json.RawMessage
	return json.Unmarshal(data, &object) == nil && object != nil
}

func shareSnapshotValid(data []byte) bool {
	var snapshot struct {
		UI        json.RawMessage            `json:"ui"`
		Terminals map[string]json.RawMessage `json:"terminals"`
	}
	if shareDecodeExact(data, &snapshot, "ui", "terminals") != nil || snapshot.Terminals == nil || len(snapshot.Terminals) > 1000 {
		return false
	}
	if string(snapshot.UI) != "null" && !shareObjectValid(snapshot.UI) {
		return false
	}
	for id, term := range snapshot.Terminals {
		if id == "" || len(id) > 128 || !shareTerminalValid(term) {
			return false
		}
	}
	return true
}

// accept 只在目标观看连接的 generation 匹配且已 ready 时调用。
func (v *shareProtocolValidator) accept(data []byte) error {
	if len(data) == 0 || len(data) > shareReadLimit {
		return errShareProtocol
	}
	var env shareEnvelope
	if json.Unmarshal(data, &env) != nil || env.Version != 1 ||
		env.Generation != v.generation || env.Generation == 0 || env.Generation > shareMaxSafeInteger {
		return errShareProtocol
	}
	switch env.Type {
	case "snapshot-begin":
		var msg struct {
			shareEnvelope
			Seq    uint64 `json:"seq"`
			Chunks int    `json:"chunks"`
			Bytes  int    `json:"bytes"`
		}
		if v.initialized || v.snapshot != nil || shareDecodeExact(data, &msg, "v", "type", "generation", "seq", "chunks", "bytes") != nil || msg.Seq != 0 {
			return errShareProtocol
		}
		a, err := newShareAssembly("snapshot", "", msg.Chunks, msg.Bytes)
		if err != nil {
			return err
		}
		v.snapshot = a
	case "snapshot-chunk":
		var msg struct {
			shareEnvelope
			Index int    `json:"index"`
			Data  string `json:"data"`
		}
		if v.snapshot == nil || shareDecodeExact(data, &msg, "v", "type", "generation", "index", "data") != nil {
			return errShareProtocol
		}
		return v.snapshot.append(msg.Index, msg.Data)
	case "snapshot-end":
		var msg struct {
			shareEnvelope
			Seq uint64 `json:"seq"`
		}
		if v.snapshot == nil || shareDecodeExact(data, &msg, "v", "type", "generation", "seq") != nil || msg.Seq != 0 ||
			v.snapshot.next != v.snapshot.chunks || !shareSnapshotValid(v.snapshot.data) {
			return errShareProtocol
		}
		v.snapshot = nil
		v.initialized = true
	case "delta":
		var msg struct {
			shareEnvelope
			Seq     uint64            `json:"seq"`
			Changes []json.RawMessage `json:"changes"`
		}
		if !v.initialized || v.snapshot != nil || shareDecodeExact(data, &msg, "v", "type", "generation", "seq", "changes") != nil ||
			msg.Seq != v.sequence+1 || msg.Seq > shareMaxSafeInteger || len(msg.Changes) != 1 {
			return errShareProtocol
		}
		if err := v.change(msg.Changes[0]); err != nil {
			return err
		}
		v.sequence = msg.Seq
	default:
		return errShareProtocol
	}
	return nil
}

func (v *shareProtocolValidator) change(data []byte) error {
	var kind struct {
		Kind string `json:"kind"`
	}
	if json.Unmarshal(data, &kind) != nil {
		return errShareProtocol
	}
	if kind.Kind == "terminal-remove" {
		var change struct {
			Kind string `json:"kind"`
			ID   string `json:"id"`
		}
		if v.part != nil || shareDecodeExact(data, &change, "kind", "id") != nil || change.ID == "" || len(change.ID) > 128 {
			return errShareProtocol
		}
		return nil
	}
	if kind.Kind != "terminal-part" && kind.Kind != "ui-part" {
		return errShareProtocol
	}
	var change struct {
		Kind   string `json:"kind"`
		ID     string `json:"id"`
		Index  int    `json:"index"`
		Chunks int    `json:"chunks"`
		Bytes  int    `json:"bytes"`
		Data   string `json:"data"`
	}
	if shareDecodeExact(data, &change, "kind", "id", "index", "chunks", "bytes", "data") != nil ||
		change.ID == "" || len(change.ID) > 128 || (change.Kind == "ui-part" && change.ID != "ui") {
		return errShareProtocol
	}
	if v.part == nil {
		a, err := newShareAssembly(change.Kind, change.ID, change.Chunks, change.Bytes)
		if err != nil {
			return err
		}
		v.part = a
	}
	a := v.part
	if a.kind != change.Kind || a.id != change.ID || a.chunks != change.Chunks || a.size != change.Bytes {
		return errShareProtocol
	}
	if err := a.append(change.Index, change.Data); err != nil {
		return err
	}
	if a.next == a.chunks {
		valid := shareTerminalValid(a.data)
		if a.kind == "ui-part" {
			valid = shareObjectValid(a.data)
		}
		if !valid {
			return fmt.Errorf("%w: invalid assembled payload", errShareProtocol)
		}
		v.part = nil
	}
	return nil
}
