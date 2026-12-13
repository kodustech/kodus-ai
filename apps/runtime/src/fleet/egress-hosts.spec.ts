import { parseHostPool } from '@libs/runtime/fleet/pool';
import { KODUS_EGRESS_DENY_CASES, RECOMMENDED_EGRESS } from '@libs/runtime/protocol/egress-catalog';

import { egressHostsOf, recommendedHosts } from './egress-hosts';

describe("a fleet host's claim hosts for agent37's network policy", () => {
    // Behavior: the recommended list is the same one the cell applies, and goes only while the org keeps it on.
    it('adds the recommended list while the org keeps it on, and only the approvals when it is off', () => {
        expect(recommendedHosts()).toHaveLength(RECOMMENDED_EGRESS.length);
        expect(egressHostsOf(['api.acme.example'], true)).toEqual(expect.arrayContaining(['api.acme.example', 'registry.npmjs.org']));
        expect(egressHostsOf(['api.acme.example'], false)).toEqual(['api.acme.example']);
    });

    // Behavior: an approval the Kodus deny list names never reaches agent37's list.
    it('leaves out a host the Kodus deny list names', () => {
        const denied = KODUS_EGRESS_DENY_CASES.denied[0];
        expect(egressHostsOf([denied, 'api.acme.example'], false)).toEqual(['api.acme.example']);
    });

    // Behavior: the pool refuses an entry agent37 would refuse, at apply, not at the first host.
    it("a class's network entries are domains, *.domains, IPv4 addresses or IPv4 CIDR ranges, 1 to 100 of them", () => {
        const classWith = (allow: string[]) => () =>
            parseHostPool({ kind: 'HostPool', name: 'p', scope: 'kodus', provider: 'agent37', lifecycle: 'perRun', hostClass: { kind: 'HostClass', name: 'c', provider: 'agent37', agent37: { network: { allow } } } });
        expect(classWith(['github.com', '*.on.agent37.dev', '192.0.2.10', '198.51.100.0/24'])).not.toThrow();
        for (const bad of [[], ['2001:db8::1'], ['https://github.com'], ['github.com:443'], ['GitHub.com'], ['github.com/x']]) expect(classWith(bad)).toThrow();
    });

    // Behavior: each host once, lowercased, sorted.
    it('lists each host once, lowercased and sorted', () => {
        expect(egressHostsOf(['B.example', 'a.example', 'b.example'], false)).toEqual(['a.example', 'b.example']);
    });
});
