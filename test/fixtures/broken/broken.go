package broken

// Broken calls an identifier that is not declared.
func Broken() int { return undefinedName() }
