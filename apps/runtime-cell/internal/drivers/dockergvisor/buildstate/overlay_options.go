package buildstate

// overlayOptions is the overlayfs mount data of a build view; volatile adds
// the kernel's volatile option (fsync and syncfs on the view are no-ops).
func overlayOptions(lower, upper, work string, volatile bool) string {
	opts := "lowerdir=" + lower + ",upperdir=" + upper + ",workdir=" + work
	if volatile {
		opts += ",volatile"
	}
	return opts
}
