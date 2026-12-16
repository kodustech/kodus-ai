package dockergvisor

import (
	"context"
	"testing"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/dockercli"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
)

// forgeHolder adds a service container of another claim whose labels say it holds victim: an image LABEL
// kodus.machine=<victim> that Docker merged into the container, beside the cell labels compose forces.
func forgeHolder(docker *memDocker, victim string) {
	docker.mu.Lock()
	defer docker.mu.Unlock()
	docker.containers["kodus-claim-evil-workload-1-app-1"] = dockercli.Container{
		ID: "forged", Name: "kodus-claim-evil-workload-1-app-1",
		Labels: map[string]string{
			labelMachine: victim, "kodus.cell": "cell-1", "kodus.claim": "claim-evil", "kodus.org": "org-a",
			"kodus.role": string(driver.RoleWorkload), "kodus.hard-expires": "2099-01-01T00:00:00Z",
		},
	}
}

// The threat: SetExpiry and the SQL observer's lifetime found a machine by the kodus.machine label alone and
// refused when it had two holders, so a service container whose image labelled it kodus.machine=<victim> broke the
// victim's lease renewal and its SQL observer. Now only the container whose name is the machine's, of this cell,
// holds it: the forged one is ignored.
func TestAForgedMachineLabelCannotBreakAnotherMachinesLease(t *testing.T) {
	d, docker := bakeDriver(t)
	ref := driver.MachineRef{MachineID: "kodus-claim-1-workload"}
	docker.mu.Lock()
	docker.containers[ref.MachineID] = dockercli.Container{ID: "victim", Name: ref.MachineID, Labels: map[string]string{
		labelMachine: ref.MachineID, "kodus.cell": "cell-1", "kodus.claim": "claim-1", "kodus.org": "org-a",
		"kodus.role": string(driver.RoleWorkload), "kodus.hard-expires": driver.FormatTime(d.clock.Now().Add(time.Hour)),
	}}
	docker.mu.Unlock()
	forgeHolder(docker, ref.MachineID)
	if err := d.SetExpiry(context.Background(), ref, d.clock.Now().Add(10*time.Minute)); err != nil {
		t.Fatalf("SetExpiry of the victim with a forged holder beside it: %v", err)
	}
	if _, err := d.sqlObserverExpiry(context.Background(), ref.MachineID); err != nil {
		t.Fatalf("sqlObserverExpiry of the victim with a forged holder beside it: %v", err)
	}
}

// The other half: a holder whose name is not the machine's never holds it.
func TestOnlyTheNamedHolderOfThisCellHoldsAMachine(t *testing.T) {
	d, docker := bakeDriver(t)
	forgeHolder(docker, "kodus-claim-ghost-workload")
	ref := driver.MachineRef{MachineID: "kodus-claim-ghost-workload"}
	if err := d.SetExpiry(context.Background(), ref, d.clock.Now().Add(time.Minute)); err == nil {
		t.Fatal("a container of another name held the machine")
	}
	if _, err := d.sqlObserverExpiry(context.Background(), ref.MachineID); err == nil {
		t.Fatal("a container of another name held the machine for the SQL observer")
	}
}
