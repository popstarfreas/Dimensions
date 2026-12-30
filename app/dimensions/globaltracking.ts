import { TcpRttTracking } from './tcprtt/types.js';

interface GlobalTracking {
    // Names are reserved during login, even for clients that never enter a world.
    names: { [name: string]: boolean };
    // One entry per confirmed session. A null server denotes a transfer in progress.
    onlinePlayers: Map<string, { name: string; server: string | null }>;
    tcpRtt: TcpRttTracking;
}

export default GlobalTracking;
