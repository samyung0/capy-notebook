package imagecheck

import (
	"encoding/binary"
	"fmt"
	"strings"
	"testing"
)

func TestModelPictureEnvelope(t *testing.T) {
	wrap := func(payload string) []byte {
		data := binary.BigEndian.AppendUint32([]byte("image"+payload), uint32(len(payload)))
		return append(data, ModelFooter...)
	}
	atoms := func(n int) string {
		return fmt.Sprintf(`{"data":%q,"pose":[1,2,3,4,5,6,7,8]}`, strings.Repeat("ATOM  \n", n))
	}
	data := wrap(atoms(2000))
	still, model, ref, err := SplitPicture(data)
	if err != nil || string(still) != "image" || string(model) != atoms(2000) || ref != (ModelRef{}) {
		t.Fatal("failed model split", err)
	}
	for _, invalid := range [][]byte{[]byte(ModelFooter), wrap(atoms(2001)), wrap(`{"assetId":"x","drawingId":"d","sourceId":"s"}`), wrap(strings.Repeat(" ", MaxModel+1)), wrap(`{"pose":[0],"data":"ATOM  "}`)} {
		if _, _, _, err := SplitPicture(invalid); err != ErrModel {
			t.Fatalf("accepted invalid model of %d bytes", len(invalid))
		}
	}
}
