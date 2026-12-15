package failing

import "testing"

func TestAdd(t *testing.T) {
	if got := Add(1, 2); got != 4 {
		t.Fatalf("Add(1, 2) = %d, want 4", got)
	}
}
