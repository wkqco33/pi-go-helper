package calc

import "example.com/probe/pkg/util"

// Triple returns three times n.
func Triple(n int) int { return util.Add(n, util.Add(n, n)) }
