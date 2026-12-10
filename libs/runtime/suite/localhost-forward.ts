/**
 * Where Kodus installs its localhost forwarder in a suite container it writes (`addLocalhostForward`). The engine's forward gate
 * asks whether this file is there before it believes a port that does not answer on 127.0.0.1: a suite service with its own way to
 * answer localhost (a recipe that forwards a few ports itself, with socat) never had Kodus's forwarder, and its other ports were
 * never meant to answer there.
 */
export const LOCALHOST_FORWARD_PATH = '/usr/local/bin/kodus-localhost-forward.cjs';
