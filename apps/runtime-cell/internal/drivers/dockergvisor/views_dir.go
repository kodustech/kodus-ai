package dockergvisor

// useViewsDir reports whether a build's view of an environment's state goes to the views dir (the kernel's overlay)
// instead of the mounter the state root picked. A reflink clone always wins: BuildKit inside an overlay view cannot
// stack its own overlayfs snapshots on it (an upper layer cannot sit on overlayfs), falls back to its native
// snapshotter, which is a worker of its own, and misses every layer the seed wrote under runc-overlayfs. On agent37
// (2026-12-04) the PR side built cold that way: 19 GB under runc-native beside the template's 20 GB runc-overlayfs
// state. The views dir is for a state root that cannot reflink.
func useViewsDir(viewsDir, picked string) bool {
	return viewsDir != "" && picked != "clone"
}
