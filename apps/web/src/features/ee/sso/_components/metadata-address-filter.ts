import type { RequestFilteringAgentOptions } from "request-filtering-agent";

/** Link-local, where the cloud metadata services answer. */
const LINK_LOCAL_ADDRESSES = [
    "169.254.0.0/16",
    "::ffff:169.254.0.0/112",
    "fe80::/10",
    "fd00:ec2::254",
];

/**
 * What a request for an identity provider's metadata may connect to, judged
 * for every address it dials. On cloud only public addresses: the platform's
 * network is not the organization's. A self-hosted install keeps its identity
 * provider on its own network, so private addresses are reached there, and
 * only the link-local ones are refused.
 */
export const metadataAddressFilter = (
    selfHosted: boolean,
): RequestFilteringAgentOptions =>
    selfHosted
        ? {
              allowPrivateIPAddress: true,
              denyIPAddressList: LINK_LOCAL_ADDRESSES,
          }
        : {};
