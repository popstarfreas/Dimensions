import { fork } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { AddressInfo, connect, createServer, Server, Socket } from 'node:net';
import { join } from 'node:path';
import { parse } from 'yaml';
import { ConnectRequestPacket } from 'terraria-packet';

describe('Dimensions socket worker', () => {
    async function listen(server: Server) {
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        return (server.address() as AddressInfo).port;
    }

    it('accepts an IPC socket, preserves the first packet and exits after the last client closes', async () => {
        const root = mkdtempSync(join(process.cwd(), 'build', 'test-worker-'));
        const cwd = join(root, 'build');
        const backend = createServer();
        const listener = createServer({ pauseOnConnect: true });
        const sockets: Socket[] = [];
        let worker: ReturnType<typeof fork> | undefined;
        try {
            mkdirSync(join(root, 'configuration'));
            mkdirSync(cwd);
            cpSync('build/index.js', join(cwd, 'index.js'));
            cpSync('build/dimensions', join(cwd, 'dimensions'), { recursive: true });
            const port = await listen(listener);
            const route = { name: 'test', serverIP: '127.0.0.1', serverPort: await listen(backend) };
            const config = parse(readFileSync('configuration/config.yaml.quickstart', 'utf8'));
            config.servers = [{ listenPort: port, routingServers: [route] }];
            config.options.log.outputToFile = false;
            config.options.hotReload = true;
            writeFileSync(join(root, 'configuration', 'config.yaml'), JSON.stringify(config));
            worker = fork(join(cwd, 'index.js'), ['--socket-worker', String(port)], {
                cwd, execArgv: [], silent: true
            });
            const signal = AbortSignal.timeout(12000);
            const [ready] = await once(worker, 'message', { signal });
            expect(ready).toEqual(jasmine.objectContaining({ type: 'ready', protocol: 1, port }));

            const accepted = once(listener, 'connection', { signal });
            const player = connect(port, '127.0.0.1');
            sockets.push(player);
            const greeting = ConnectRequestPacket.toBuffer({ version: 'Terraria329' });
            if (greeting.TAG !== 'Ok') throw new Error('Failed to encode first packet');
            player.write(greeting._0);
            const [socket] = await accepted;
            sockets.push(socket);
            const routed = once(backend, 'connection', { signal });
            const ack = once(worker, 'message', { signal });
            worker.send('socket', socket);
            expect((await ack)[0].type).toBe('accepted');
            const [upstream] = await routed;
            sockets.push(upstream);
            const [first] = await once(upstream, 'data', { signal });
            expect(first).toEqual(greeting._0);
            const exit = once(worker, 'exit', { signal });
            worker.send('drain');
            const received = once(upstream, 'data', { signal });
            player.write(greeting._0);
            expect((await received)[0]).toEqual(greeting._0);
            expect(worker.exitCode).toBeNull();
            player.end();
            expect((await exit)[0]).toBe(0);
        } finally {
            sockets.forEach(socket => socket.destroy());
            listener.close();
            backend.close();
            if (worker && worker.exitCode === null && !worker.signalCode) worker.kill();
            rmSync(root, { recursive: true, force: true, maxRetries: 3 });
        }
    }, 20000);
});
