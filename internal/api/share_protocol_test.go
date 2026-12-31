package api

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"testing"
)

func shareTestMessage(t *testing.T, kind string, fields map[string]interface{}) []byte {
	t.Helper()
	msg := map[string]interface{}{"v": 1, "type": kind, "generation": 1}
	for k, v := range fields {
		msg[k] = v
	}
	data, err := json.Marshal(msg)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func shareTestSnapshot(t *testing.T, validator *shareProtocolValidator) {
	t.Helper()
	payload := []byte(`{"ui":null,"terminals":{}}`)
	for _, data := range [][]byte{
		shareTestMessage(t, "snapshot-begin", map[string]interface{}{"seq": 0, "chunks": 1, "bytes": len(payload)}),
		shareTestMessage(t, "snapshot-chunk", map[string]interface{}{"index": 0, "data": base64.StdEncoding.EncodeToString(payload)}),
		shareTestMessage(t, "snapshot-end", map[string]interface{}{"seq": 0}),
	} {
		if err := validator.accept(data); err != nil {
			t.Fatalf("valid snapshot %s: %v", data, err)
		}
	}
}

func TestShareProtocolRejectsInvalidMessages(t *testing.T) {
	tests := []struct {
		name string
		prep func(*shareProtocolValidator)
		data []byte
	}{
		{"delta before snapshot", nil, shareTestMessage(t, "delta", map[string]interface{}{"seq": 1, "changes": []interface{}{}})},
		{"oversize snapshot", nil, shareTestMessage(t, "snapshot-begin", map[string]interface{}{"seq": 0, "chunks": 342, "bytes": shareMaxSnapshotBytes + 1})},
		{"incorrect count", nil, shareTestMessage(t, "snapshot-begin", map[string]interface{}{"seq": 0, "chunks": 2, "bytes": 4})},
		{"missing field", nil, []byte(`{"v":1,"type":"snapshot-begin","generation":1,"chunks":1,"bytes":4}`)},
		{"unknown field", nil, []byte(`{"v":1,"type":"snapshot-begin","generation":1,"seq":0,"chunks":1,"bytes":4,"extra":true}`)},
		{"duplicate key", nil, []byte(`{"v":1,"type":"snapshot-begin","generation":1,"seq":0,"seq":0,"chunks":1,"bytes":4}`)},
		{"wrong generation", nil, []byte(`{"v":1,"type":"snapshot-begin","generation":2,"seq":0,"chunks":1,"bytes":4}`)},
		{"sequence gap", func(v *shareProtocolValidator) { shareTestSnapshot(t, v) }, shareTestMessage(t, "delta", map[string]interface{}{"seq": 2, "changes": []interface{}{map[string]string{"kind": "terminal-remove", "id": "a"}}})},
		{"oversize frame", nil, bytes.Repeat([]byte("a"), shareReadLimit+1)},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			validator := &shareProtocolValidator{generation: 1}
			if tt.prep != nil {
				tt.prep(validator)
			}
			if err := validator.accept(tt.data); err == nil {
				t.Fatalf("accepted invalid frame %s", tt.data)
			}
		})
	}
}

func TestShareProtocolChunkOrderAndContent(t *testing.T) {
	begin := shareTestMessage(t, "snapshot-begin", map[string]interface{}{"seq": 0, "chunks": 1, "bytes": 4})
	tests := []struct {
		name string
		data []byte
	}{
		{"wrong index", shareTestMessage(t, "snapshot-chunk", map[string]interface{}{"index": 1, "data": "YWJjZA=="})},
		{"invalid base64", shareTestMessage(t, "snapshot-chunk", map[string]interface{}{"index": 0, "data": "!!!!"})},
		{"wrong size", shareTestMessage(t, "snapshot-chunk", map[string]interface{}{"index": 0, "data": "YQ=="})},
		{"end before chunk", shareTestMessage(t, "snapshot-end", map[string]interface{}{"seq": 0})},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			v := &shareProtocolValidator{generation: 1}
			if err := v.accept(begin); err != nil {
				t.Fatal(err)
			}
			if err := v.accept(tt.data); err == nil {
				t.Fatalf("accepted %s", tt.data)
			}
		})
	}
	v := &shareProtocolValidator{generation: 1}
	shareTestSnapshot(t, v)
	terminal := []byte(fmt.Sprintf(`{"columns":80,"rows":24,"scrollOffset":0,"serialized":%q}`, string(bytes.Repeat([]byte{'a'}, shareChunkBytes))))
	count := (len(terminal) + shareChunkBytes - 1) / shareChunkBytes
	for i := 0; i < count; i++ {
		start := i * shareChunkBytes
		end := min(start+shareChunkBytes, len(terminal))
		change := map[string]interface{}{
			"kind": "terminal-part", "id": "session", "index": i, "chunks": count,
			"bytes": len(terminal), "data": base64.StdEncoding.EncodeToString(terminal[start:end]),
		}
		msg := shareTestMessage(t, "delta", map[string]interface{}{"seq": i + 1, "changes": []interface{}{change}})
		if err := v.accept(msg); err != nil {
			t.Fatalf("valid terminal chunk %d: %v", i, err)
		}
	}
	if v.part != nil || v.sequence != uint64(count) {
		t.Fatal("terminal assembly was not completed")
	}
}

func TestShareProtocolRejectsInterleavedChunks(t *testing.T) {
	v := &shareProtocolValidator{generation: 1}
	shareTestSnapshot(t, v)
	change := map[string]interface{}{"kind": "terminal-part", "id": "one", "index": 0, "chunks": 2,
		"bytes": shareChunkBytes + 1, "data": base64.StdEncoding.EncodeToString(make([]byte, shareChunkBytes))}
	if err := v.accept(shareTestMessage(t, "delta", map[string]interface{}{"seq": 1, "changes": []interface{}{change}})); err != nil {
		t.Fatal(err)
	}
	if err := v.accept(shareTestMessage(t, "delta", map[string]interface{}{"seq": 2, "changes": []interface{}{map[string]string{"kind": "terminal-remove", "id": "one"}}})); err == nil {
		t.Fatal("accepted interleaved removal")
	}
}

func TestShareProtocolRejectsInvalidAssembledPayload(t *testing.T) {
	tests := []struct {
		kind, id, payload string
	}{
		{"ui-part", "ui", `{"duplicate":1,"duplicate":2}`},
		{"ui-part", "ui", `[]`},
		{"terminal-part", "one", `{"columns":1,"rows":24,"scrollOffset":0,"serialized":""}`},
		{"terminal-part", "one", `{"columns":80,"rows":24,"scrollOffset":0,"serialized":"","extra":"x"}`},
	}
	for _, tt := range tests {
		t.Run(tt.payload, func(t *testing.T) {
			v := &shareProtocolValidator{generation: 1}
			shareTestSnapshot(t, v)
			payload := []byte(tt.payload)
			change := map[string]interface{}{"kind": tt.kind, "id": tt.id, "index": 0, "chunks": 1,
				"bytes": len(payload), "data": base64.StdEncoding.EncodeToString(payload)}
			if err := v.accept(shareTestMessage(t, "delta", map[string]interface{}{"seq": 1, "changes": []interface{}{change}})); err == nil {
				t.Fatal("accepted invalid assembled payload")
			}
		})
	}
}
