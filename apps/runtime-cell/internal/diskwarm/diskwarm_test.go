package diskwarm

import (
	"bytes"
	"context"
	"errors"
	"reflect"
	"strings"
	"testing"
)

const mib = 1 << 20

// What the boot read first is read back first, each phase in disk order and
// joined into runs no longer than one read takes.
func TestRangesJoinWhatWasReadIntoRuns(t *testing.T) {
	var r recorded
	r.add(10*mib+4096, 4096) // one page: its whole block
	r.add(10*mib, Block)     // the same block again
	r.add(5*mib, 2*mib)      // two reads' worth
	r.add(5*mib+2*mib+Block, 512)
	want := []Range{{40, 8}, {48, 8}, {57, 1}, {80, 1}}
	if got := r.ranges(); !reflect.DeepEqual(got, want) {
		t.Fatalf("ranges %v, want %v", got, want)
	}
	// A gap of one block nobody read is read with its neighbors.
	var gap recorded
	gap.add(0, Block)
	gap.add(2*Block, Block)
	if got := gap.ranges(); !reflect.DeepEqual(got, []Range{{0, 3}}) {
		t.Fatalf("a gap of one block: %v", got)
	}
	var phases recorded
	for i := range int64(phase) {
		phases.add((1000+i)*Block, Block)
	}
	phases.add(0, Block)
	if got := phases.ranges(); got[0].Start != 1000 || got[len(got)-1] != (Range{0, 1}) {
		t.Fatalf("the last block read is not the last read back: first %v, last %v", got[0], got[len(got)-1])
	}
}

func TestAListIsReadBackAsWritten(t *testing.T) {
	const size = 100 << 30
	in := []Range{{40, 8}, {3, 1}, {700000, 5}}
	var b bytes.Buffer
	if err := encode(&b, size, in); err != nil {
		t.Fatal(err)
	}
	list := b.String()
	if got, err := decode(strings.NewReader(list), size); err != nil || !reflect.DeepEqual(got, in) {
		t.Fatalf("%v, %v", got, err)
	}
	if _, err := decode(strings.NewReader(list), size+1); !errors.Is(err, errOtherDisk) {
		t.Fatalf("a list of another disk: %v", err)
	}
	for _, bad := range []string{"", "x\n", header + " 1\n", header + " 107374182400\n1\n", header + " 107374182400\n-1 1\n", header + " 107374182400\n1 9\n", header + " 107374182400\n999999999 1\n"} {
		if got, err := decode(strings.NewReader(bad), size); err == nil {
			t.Fatalf("%q was taken: %v", bad, got)
		}
	}
}

// Whatever a build reads, the app's boot keeps its half of the list.
func TestABuildLeavesRoomForTheApp(t *testing.T) {
	r := recorded{limit: buildBlocks}
	r.add(0, (buildBlocks+100)*Block)
	if len(r.order) != buildBlocks {
		t.Fatalf("a build took %d blocks, want at most %d", len(r.order), buildBlocks)
	}
	r.limit = maxBlocks
	r.add(100<<30, Block)
	if len(r.order) != buildBlocks+1 {
		t.Fatal("the app's read found no room")
	}
}

// A build that ends while its list is read leaves the list to the next build;
// read whole, it is not read again.
func TestAReadCutShortIsDoneByTheNextBuild(t *testing.T) {
	var o wholeOnce
	reads := 0
	short, end := context.WithCancel(context.Background())
	o.do(short, func() { reads++; end() })
	o.do(short, func() { t.Error("read for a build that is over") })
	for range 3 {
		o.do(context.Background(), func() { reads++ })
	}
	if reads != 2 {
		t.Fatalf("%d reads, want the one cut short and a whole one", reads)
	}
}
