package calc

import "testing"

func TestTriple(t *testing.T) {
	if Triple(2) != 6 {
		t.Fatalf("Triple(2) = %d, want 6", Triple(2))
	}
}
