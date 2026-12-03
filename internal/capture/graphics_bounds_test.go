package capture

import (
	"bytes"
	"compress/zlib"
	"encoding/base64"
	"encoding/binary"
	"hash/crc32"
	"image/color"
	"strings"
	"testing"
)

func hugeHeaderPNG(t *testing.T) []byte {
	t.Helper()
	raw := testPNGBytes(t, 1, 1, color.RGBA{A: 255})
	// Patch the IHDR width/height and repair its CRC so DecodeConfig itself
	// succeeds; only the dimension guard may reject the image.
	binary.BigEndian.PutUint32(raw[16:20], 1_000_000)
	binary.BigEndian.PutUint32(raw[20:24], 1_000_000)
	binary.BigEndian.PutUint32(raw[29:33], crc32.ChecksumIEEE(raw[12:29]))
	return raw
}

func TestDecodeImageRejectsHugeDeclaredDimensions(t *testing.T) {
	if _, err := decodeImage(hugeHeaderPNG(t)); err == nil {
		t.Fatal("decodeImage accepted a 1000000x1000000 header")
	}
}

func TestKittyHugeHeaderThroughEmulator(t *testing.T) {
	e := NewEmulator(20, 10)
	write(t, e, kittyAPC("a=T,f=100,m=0", base64.StdEncoding.EncodeToString(hugeHeaderPNG(t))))
	if got := len(e.Images()); got != 0 {
		t.Fatalf("images = %d, want 0 for a 1000000x1000000 PNG header", got)
	}
}

func TestKittyTransmissionCap(t *testing.T) {
	e := NewEmulator(20, 10)
	chunk := strings.Repeat("A", 1<<20) // 1 MiB of valid base64 per chunk
	for i := 0; i < 17; i++ {
		params := "m=1"
		if i == 0 {
			params = "a=T,f=100,m=1"
		}
		write(t, e, kittyAPC(params, chunk))
	}
	if got := len(e.kittyPending.data); got > maxKittyTransmission {
		t.Fatalf("kittyPending.data = %d bytes, cap is %d", got, maxKittyTransmission)
	}
	if got := len(e.Images()); got != 0 {
		t.Fatalf("images = %d, want 0 after an over-budget transmission", got)
	}
}

func TestKittyZlibDecodedCap(t *testing.T) {
	var compressed bytes.Buffer
	zw := zlib.NewWriter(&compressed)
	if _, err := zw.Write(make([]byte, maxDecodedBytes+1)); err != nil {
		t.Fatal(err)
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	payload := base64.StdEncoding.EncodeToString(compressed.Bytes())

	e := NewEmulator(20, 10)
	write(t, e, kittyAPC("a=T,o=z,f=24,s=1,v=1,m=0", payload))
	if got := len(e.Images()); got != 0 {
		t.Fatalf("images = %d, want 0 for an over-budget zlib payload", got)
	}
}

func TestSixelRasterRejectsHugeDimensions(t *testing.T) {
	e := NewEmulator(20, 10)
	write(t, e, "\x1bPq\"1;1;100000;100000~\x1b\\")
	if got := len(e.Images()); got != 0 {
		t.Fatalf("images = %d, want 0 for an oversized sixel raster", got)
	}
}

func TestRetainedImagesBudget(t *testing.T) {
	e := NewEmulator(20, 10)
	raw := base64.StdEncoding.EncodeToString(testPNGBytes(t, 1, 1, color.RGBA{R: 255, A: 255}))
	for i := 0; i < maxRetainedImages+10; i++ {
		write(t, e, kittyAPC("a=T,f=100,m=0", raw))
	}
	if got := len(e.Images()); got > maxRetainedImages {
		t.Fatalf("retained images = %d, cap is %d", got, maxRetainedImages)
	}
}

func TestParseSixelRaster(t *testing.T) {
	cases := []struct {
		in   string
		w, h int
		ok   bool
	}{
		{`"1;1;100;50~`, 100, 50, true},
		{`"1;1;100;50#`, 100, 50, true},
		{`"1;1;0;0~`, 0, 0, true},
		{`"1;1;100~`, 0, 0, false},
		{`#0;2;0;0;0`, 0, 0, false},
	}
	for _, c := range cases {
		w, h, ok := parseSixelRaster([]byte(c.in))
		if w != c.w || h != c.h || ok != c.ok {
			t.Errorf("parseSixelRaster(%q) = (%d,%d,%v), want (%d,%d,%v)", c.in, w, h, ok, c.w, c.h, c.ok)
		}
	}
}
