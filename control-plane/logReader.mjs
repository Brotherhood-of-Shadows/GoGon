// control-plane/logReader.mjs - specs/tasks/2026-12-public-dashboard.md
// Runs alone in the `logs` container (compose.public.yaml). Whoever holds the Docker socket controls the whole server, so the
// dashboard never gets it: this process does, offers two read-only answers, and is reachable only from the gogon container.
//   GET /containers                      [{ project, service, state, status }]
//   GET /containers/<project>/<service>  its last 500 lines and then new ones, one JSON object per line: { at, text }
import http from 'node:http';

const PROJECTS = new Set(['gogon', 'gateway']); // other projects on the server stay private
const TAIL = 500;
const MAX_LINE = 4000;
const LABEL = 'com.docker.compose';

/** Splits Docker's stream (frames of 8 header bytes and a payload, stdout and stderr mixed) into lines. */
export function lineSplitter(onLine) {
    let buffer = Buffer.alloc(0);
    const partial = new Map();
    return chunk => {
        buffer = Buffer.concat([buffer, chunk]);
        while (buffer.length >= 8 && buffer.length >= 8 + buffer.readUInt32BE(4)) {
            const end = 8 + buffer.readUInt32BE(4);
            const stream = buffer[0];
            let rest = Buffer.concat([partial.get(stream) ?? Buffer.alloc(0), buffer.subarray(8, end)]);
            buffer = buffer.subarray(end);
            for (let i = rest.indexOf(10); i >= 0; i = rest.indexOf(10)) {
                const line = rest.subarray(0, i).toString('utf8');
                rest = rest.subarray(i + 1);
                const space = line.indexOf(' '); // Docker puts the time first
                onLine({ at: line.slice(0, space), text: line.slice(space + 1, space + 1 + MAX_LINE) });
            }
            partial.set(stream, rest);
        }
    };
}

/** @param {string} socketPath Docker's socket. @returns {http.Server} Not listening yet. */
export function createLogReader(socketPath = '/var/run/docker.sock') {
    const docker = path => new Promise((resolve, reject) => {
        http.get({ socketPath, path }, res => {
            if (res.statusCode === 200) return resolve(res);
            res.resume();
            reject(new Error(`Docker answered ${res.statusCode}`));
        }).on('error', reject);
    });
    async function containers() {
        const filters = encodeURIComponent(JSON.stringify({ label: [`${LABEL}.oneoff=False`] }));
        const chunks = await (await docker(`/containers/json?all=1&filters=${filters}`)).toArray();
        return JSON.parse(Buffer.concat(chunks).toString('utf8'))
            .map(c => ({ id: c.Id, project: c.Labels[`${LABEL}.project`], service: c.Labels[`${LABEL}.service`], state: c.State, status: c.Status }))
            .filter(c => PROJECTS.has(c.project));
    }

    return http.createServer(async (req, res) => {
        try {
            const [, root, project, service, ...more] = req.url.split('/');
            if (req.method !== 'GET' || root !== 'containers' || more.length) { res.writeHead(404).end(); return; }
            const list = await containers();
            if (project === undefined) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(list.map(({ id, ...shown }) => shown)));
                return;
            }
            const found = list.find(c => c.project === project && c.service === service);
            if (!found) { res.writeHead(404).end(); return; }
            const logs = await docker(`/containers/${found.id}/logs?follow=1&stdout=1&stderr=1&timestamps=1&tail=${TAIL}`);
            res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
            // An empty line now and then: a quiet container must not look like a dead connection.
            const heartbeat = setInterval(() => res.write('\n'), 15_000);
            const stop = () => { clearInterval(heartbeat); logs.destroy(); res.end(); };
            res.on('close', stop);
            logs.on('data', lineSplitter(line => res.write(`${JSON.stringify(line)}\n`)));
            logs.on('end', stop);
            logs.on('error', stop);
        } catch (error) {
            console.error('[Logs]', error.message);
            if (res.headersSent) res.end(); else res.writeHead(502).end();
        }
    });
}

if (process.argv[1] === import.meta.filename) {
    createLogReader().listen(8080, '0.0.0.0', () => console.log('[Logs] Reader ready'));
}
