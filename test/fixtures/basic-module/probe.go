package probe

import "example.com/probe/pkg/util"

// Sum adds two numbers through the util package.
func Sum(a, b int) int { return util.Add(a, b) }
