const { spawn } = require('child_process');
const path = require('path');

console.log('╔══════════════════════════════════════════════════════════╗');
console.log('║   Distributed File System — Starting Cluster            ║');
console.log('║   Master: http://localhost:8080                         ║');
console.log('║   Workers: 4001, 4002, 4003                            ║');
console.log('╚══════════════════════════════════════════════════════════╝');
console.log('');

const processes = [];

// Start master first
const master = spawn('node', [path.join(__dirname, 'backend', 'master.js')], {
    stdio: 'inherit',
    env: { ...process.env }
});
processes.push({ name: 'Master', proc: master });

// Start workers after a short delay to ensure master is ready
setTimeout(() => {
    const workerPorts = [4001, 4002, 4003];
    for (const port of workerPorts) {
        const worker = spawn('node', [path.join(__dirname, 'backend', 'worker.js'), String(port)], {
            stdio: 'inherit',
            env: { ...process.env }
        });
        processes.push({ name: `Worker:${port}`, proc: worker });
    }
    console.log('\n[Cluster] All nodes launched. Open http://localhost:8080 in your browser.');
    console.log('[Cluster] Press Ctrl+C to stop all nodes.\n');
}, 1000);

// Graceful shutdown: kill all child processes
function shutdown() {
    console.log('\n[Cluster] Shutting down all nodes...');
    for (const { name, proc } of processes) {
        try {
            proc.kill('SIGINT');
            console.log(`[Cluster] Stopped ${name}`);
        } catch (e) {
            // Already dead
        }
    }
    setTimeout(() => process.exit(0), 500);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// Restart crashed processes
for (const entry of processes) {
    entry.proc.on('exit', (code) => {
        if (code !== 0 && code !== null) {
            console.error(`[Cluster] ${entry.name} crashed with code ${code}`);
        }
    });
}
