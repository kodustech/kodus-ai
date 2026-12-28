// Package commitsha is the one rule of what a full commit id is: 40 lowercase
// hex characters in a SHA-1 repository, 64 in a SHA-256 one, never a length in
// between (libs/runtime/contracts/commit-sha.ts on the hub's side).
package commitsha

// Lengths of a full commit id by the repository's object format.
const (
	sha1Len   = 40
	sha256Len = 64
)

// Valid reports whether s is a full commit id.
func Valid(s string) bool {
	if len(s) != sha1Len && len(s) != sha256Len {
		return false
	}
	for _, c := range s {
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') {
			return false
		}
	}
	return true
}

// IsSHA256 reports whether s is a full commit id of a SHA-256 repository.
func IsSHA256(s string) bool { return len(s) == sha256Len && Valid(s) }
