package skipped

import "testing"

func TestSkipped(t *testing.T) {
	t.Skip("skipped on purpose")
}
