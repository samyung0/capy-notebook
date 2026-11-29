package cmvfile

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"os"
	"testing"
)

// The fixtures are a 96×64, 10 fps circle drawn in 0.9 s, exported by
// cmv-manimgx in each form (--form drawn, --form video).
func film(t *testing.T, name string) []byte {
	t.Helper()
	data, err := os.ReadFile("testdata/" + name)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func check(data []byte) (Meta, error) {
	return Check(bytes.NewReader(data), int64(len(data)))
}

func TestCheckReadsBothForms(t *testing.T) {
	for _, form := range []string{"drawn", "video"} {
		m, err := check(film(t, form+".cmv"))
		if err != nil {
			t.Fatalf("%s: %v", form, err)
		}
		if m.Form != form || m.Width != 96 || m.Height != 64 || m.FPS != 10 || m.Frames != 9 {
			t.Fatalf("%s: header %+v", form, m)
		}
	}
}

// video-sound.cmv is the exporter's 7-slide demo as a video film: slides,
// captions and its AAC sound after the last chunk.
func TestCheckReadsAVideoFilmsSound(t *testing.T) {
	if _, err := check(film(t, "video-sound.cmv")); err != nil {
		t.Fatal(err)
	}
}

func TestCheckRefusesBrokenFilms(t *testing.T) {
	drawn := film(t, "drawn.cmv")
	video := film(t, "video.cmv")
	sound := film(t, "video-sound.cmv")
	soundBytes := func() int {
		var h struct {
			Sound struct{ Bytes int } `json:"sound"`
		}
		n := binary.LittleEndian.Uint32(sound[4:])
		if err := json.Unmarshal(sound[8:8+n], &h); err != nil {
			t.Fatal(err)
		}
		return h.Sound.Bytes
	}()
	headerEnd := 8 + int(binary.LittleEndian.Uint32(drawn[4:]))
	cases := map[string][]byte{
		"magic":     append([]byte("CMV1"), drawn[4:]...),
		"cut short": drawn[:len(drawn)-1],
		"trailing":  append(append([]byte{}, drawn...), 0),
		// 99 fps, past the 60 allowed (the same length, so the film still adds up)
		"fps":    bytes.Replace(drawn, []byte(`"fps":10.0`), []byte(`"fps":99.0`), 1),
		"header": append(append(append([]byte{}, drawn[:8]...), bytes.Repeat([]byte{' '}, headerEnd-8)...), drawn[headerEnd:]...),
		// the sound's first ADTS sync word broken
		"sound": func() []byte {
			out := append([]byte{}, sound...)
			out[len(out)-soundBytes] = 0
			return out
		}(),
		// a slide that ends before it starts
		"slide": bytes.Replace(sound, []byte(`"slides":[[0.0,`), []byte(`"slides":[[9e9,`), 1),
		// The video film's first unit is its keyframe; a non-IDR NAL type replaces it.
		"keyframe": func() []byte {
			out := append([]byte{}, video...)
			i := bytes.Index(out, []byte{0, 0, 1, 0x65})
			out[i+3] = 0x41
			return out
		}(),
	}
	for name, data := range cases {
		var bad *Invalid
		if _, err := check(data); !errors.As(err, &bad) {
			t.Errorf("%s: got %v, want *Invalid", name, err)
		}
	}
}

// The vectors Capy's reader also reads (src/features/films/live.test.ts):
// objects 1–9 exist and the film has 3 slides.
func TestCheckLiveVectors(t *testing.T) {
	var vectors []struct {
		Name    string          `json:"name"`
		OK      bool            `json:"ok"`
		Sliders json.RawMessage `json:"sliders"`
		Live    json.RawMessage `json:"live"`
	}
	if err := json.Unmarshal(film(t, "live-vectors.json"), &vectors); err != nil {
		t.Fatal(err)
	}
	objects := map[float64]bool{}
	for id := range 9 {
		objects[float64(id+1)] = true
	}
	for _, v := range vectors {
		err := checkLive(v.Sliders, v.Live, objects, 3)
		var bad *Invalid
		if v.OK && err != nil {
			t.Errorf("%s: %v", v.Name, err)
		} else if !v.OK && !errors.As(err, &bad) {
			t.Errorf("%s: got %v, want *Invalid", v.Name, err)
		}
	}
}

// A film whose header lists no objects has no live ones.
func TestCheckRefusesLiveObjectsWithoutObjects(t *testing.T) {
	video := film(t, "video.cmv")
	n := binary.LittleEndian.Uint32(video[4:])
	head := bytes.Replace(video[8:8+n], []byte(`"form":"video"`),
		[]byte(`"form":"video","live":[{"object":1,"kind":"point","map":[1,0,0,0,1,0],"at":[0,0]}]`), 1)
	data := binary.LittleEndian.AppendUint32(append([]byte{}, video[:4]...), uint32(len(head)))
	data = append(append(data, head...), video[8+n:]...)
	var bad *Invalid
	if _, err := check(data); !errors.As(err, &bad) || bad.Reason != "live object 0 names an object the film does not have" {
		t.Fatalf("got %v", err)
	}
}
