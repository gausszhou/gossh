package cmd

import (
	"reflect"
	"testing"
)

func TestStripBackgroundArgs(t *testing.T) {
	cases := []struct {
		name string
		in   []string
		want []string
	}{
		{"long flag", []string{"serve", "--background", "--port", "0"}, []string{"serve", "--port", "0"}},
		{"equals form", []string{"serve", "--background=true", "--port", "0"}, []string{"serve", "--port", "0"}},
		{"other flags untouched", []string{"serve", "--log-file", "x"}, []string{"serve", "--log-file", "x"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := stripBackgroundArgs(tc.in); !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("stripBackgroundArgs(%v) = %v, want %v", tc.in, got, tc.want)
			}
		})
	}
}
