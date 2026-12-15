package probe

import "testing"

func TestSum(t *testing.T) {
	if Sum(1, 2) != 3 {
		t.Fatalf("Sum(1, 2) = %d, want 3", Sum(1, 2))
	}
}
