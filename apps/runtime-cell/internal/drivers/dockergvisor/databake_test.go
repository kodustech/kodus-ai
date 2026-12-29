package dockergvisor

import (
	"context"
	"errors"
	"path/filepath"
	"testing"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/recipe"
)

const volumeCompose = `services:
  app:
    image: shop-app
  db:
    image: postgres:16
    volumes: [{ type: volume, source: pgdata, target: /var/lib/postgresql/data }]
volumes:
  pgdata: {}
`

func volumeRecipe(reset string) string {
	return unseededRecipe(reset + ", seed: { service: db, sql: db/seed.sql }")
}

func unseededRecipe(reset string) string {
	return "version: 1\nservices: { compose: { files: [docker-compose.yml], public: app } }\ndata: { reset: " + reset + " }\n"
}

// bakeRig is a cell whose environment was set up with recipeText and baked,
// ready to boot claims on the bake.
func bakeRig(t *testing.T, recipeText string) (*goldenRig, string) {
	t.Helper()
	r := newGoldenRig(t, volumeCompose, recipeText)
	r.ref = r.claim(t, "claim-setup", "", true)
	r.up(t)
	image := r.bake(t)
	return r, image
}

// claim makes a claim's machine on image; "" is no bake.
func (r *goldenRig) claim(t *testing.T, id, image string, setup bool) driver.MachineRef {
	t.Helper()
	ctx := context.Background()
	n, err := r.d.PrepareClaim(ctx, driver.ClaimNetworkSpec{CellID: "cell-1", OrgID: bakeOrg, ClaimID: id})
	if err != nil {
		t.Fatal(err)
	}
	s := spec()
	s.ClaimID, s.EnvironmentID, s.ClaimGroupID, s.Setup = id, bakeEnv, n.WorkloadGroupID, setup
	if image != "" {
		s.ImageID, s.ImageRef = image, image
	}
	ref, err := r.d.Create(ctx, s)
	if err != nil {
		t.Fatal(err)
	}
	return ref
}

func (r *goldenRig) bake(t *testing.T) string {
	t.Helper()
	if err := r.d.PinBakeSource(t.Context(), r.ref); err != nil {
		t.Fatal(err)
	}
	image, err := r.d.Bake(t.Context(), bakeSpec(r.ref))
	if err != nil {
		t.Fatal(err)
	}
	return image.ImageID
}

func (r *goldenRig) goldenDatabases() int {
	return len(r.docker.inputsWith(`CREATE DATABASE :"g"`))
}

// data.reset says how a round gives the data back; a first boot of either
// strategy starts from the setup's volumes, and so does the recreate a
// data-only reset falls back to.
func TestADataOnlyClaimStartsFromTheBakedVolumes(t *testing.T) {
	r, image := bakeRig(t, unseededRecipe("data-only"))
	if n := r.goldenDatabases(); n != 0 {
		t.Fatalf("the setup left %d golden databases in the volume it bakes", n)
	}
	r.ref = r.claim(t, "claim-pr", image, false)
	r.up(t)
	if _, data := r.dbData(t); data != "initdb" || r.docker.inits != 1 {
		t.Fatalf("the claim's database holds %q after %d initdb, want the setup's", data, r.docker.inits)
	}
	m := r.d.peek(r.ref.MachineID)
	if m.dataCopy == nil || !m.inPlaceReady || r.goldenDatabases() != 1 {
		t.Fatalf("the claim is not ready for data-only resets: copy %v in place %v", m.dataCopy, m.inPlaceReady)
	}
	r.write(t, "+round")
	r.reset(t)
	if _, data := r.dbData(t); data != "initdb" || r.docker.inits != 1 {
		t.Fatalf("after a recreate the database holds %q", data)
	}
}

// The rows a PR adds to its own seed reach the PR's side: a claim of a recipe
// with a data.seed never starts from the default branch's data.
func TestADataOnlyClaimRunsTheSeedOfItsOwnCheckout(t *testing.T) {
	r, image := bakeRig(t, volumeRecipe("data-only"))
	writeFile(t, filepath.Join(r.dir, "db", "seed.sql"), "INSERT INTO coupons VALUES (1);\n")
	r.ref = r.claim(t, "claim-pr", image, false)
	r.up(t)
	if n := len(r.docker.inputsWith("INSERT INTO coupons")); n != 1 {
		t.Fatalf("the PR's seed ran %d times, want once", n)
	}
	if n := len(r.docker.inputsWith("INSERT INTO orders")); n != 1 {
		t.Fatalf("the default branch's seed ran %d times, want the setup's only", n)
	}
}

// A template made before data-only kept data holds none: its claims go on
// starting empty and seeding. A snapshot recipe on such a bake is refused.
func TestADataOnlyClaimOnABakeWithNoDataSeedsAsBefore(t *testing.T) {
	r, image := bakeRig(t, volumeRecipe("recreate"))
	seeds := len(r.docker.inputsWith("INSERT INTO orders"))
	writeFile(t, filepath.Join(r.dir, recipe.Path), volumeRecipe("data-only"))
	r.ref = r.claim(t, "claim-pr", image, false)
	r.up(t)
	if n := len(r.docker.inputsWith("INSERT INTO orders")); n != seeds+1 {
		t.Fatalf("the claim's seed ran %d times, want once", n-seeds)
	}
	writeFile(t, filepath.Join(r.dir, recipe.Path), volumeRecipe("snapshot"))
	r.ref = r.claim(t, "claim-snapshot", image, false)
	if _, err := r.d.Up(t.Context(), driver.UpRequest{Ref: r.ref, Compose: r.file, ProjectDir: r.dir}); err == nil {
		t.Fatal("a snapshot recipe booted on a bake with no data")
	}
}

// adopted is a machine the pool filled from the bake, taken by a claim.
func (r *goldenRig) adopted(t *testing.T, image string) driver.MachineRef {
	t.Helper()
	s := spec()
	p, err := r.d.PoolCreate(t.Context(), driver.PoolSpec{
		CellID: s.CellID, OrgID: s.OrgID, EnvironmentID: bakeEnv, ImageID: image, Size: s.Size, KMSKeyRef: s.KMSKeyRef,
		ExpiresAt: s.ExpiresAt, HardExpiresAt: s.HardExpiresAt,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := r.d.Adopt(t.Context(), p, "claim-adopted"); err != nil {
		t.Fatal(err)
	}
	return p.Workload
}

// A PR that gives the recipe a seed seeds an empty database, not the default
// branch's rows the pool had copied. With recreate the golden copy starts the
// database first: the pool's volume is gone by then.
func TestAnAdoptedMachineDropsTheBakesDataWhenThePRAddsASeed(t *testing.T) {
	for _, reset := range []string{"data-only", "recreate"} {
		t.Run(reset, func(t *testing.T) {
			r, image := bakeRig(t, unseededRecipe("data-only"))
			r.ref = r.adopted(t, image)
			inits := r.docker.inits
			writeFile(t, filepath.Join(r.dir, recipe.Path), volumeRecipe(reset))
			r.up(t)
			if n := len(r.docker.inputsWith("INSERT INTO orders")); n != 1 || r.docker.inits != inits+1 {
				t.Fatalf("the PR's seed ran %d times over %d new databases, want once over one", n, r.docker.inits-inits)
			}
		})
	}
}

// The pool copies the bake's volumes before a claim adopts the machine: they
// hold the seed, which ran a second time over them.
func TestAnAdoptedMachineDoesNotSeedTheBakesDataAgain(t *testing.T) {
	for reset, seeds := range map[string]int{unseededRecipe("data-only"): 0, volumeRecipe("snapshot"): 1} {
		t.Run(reset, func(t *testing.T) {
			r, image := bakeRig(t, reset)
			r.ref = r.adopted(t, image)
			// A first Up that fails leaves the volumes as the pool filled them: the retry does not seed them either.
			r.docker.upErr = map[string]error{r.ref.MachineID: errors.New("app: exited (1)")}
			if _, err := r.d.Up(t.Context(), driver.UpRequest{Ref: r.ref, Compose: r.file, ProjectDir: r.dir}); err == nil {
				t.Fatal("the first Up did not fail")
			}
			r.docker.upErr = nil
			r.up(t)
			if n := len(r.docker.inputsWith("INSERT INTO orders")); n != seeds {
				t.Fatalf("the seed ran %d times, want the setup's %d only", n, seeds)
			}
		})
	}
}
