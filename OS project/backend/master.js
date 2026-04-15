const express = require('express');

const cors = require('cors');
const path = require('path');

const app = express();
app.use(cors());
app.use(express.static(path.join(__dirname, '../frontend')));
app.use(express.json());

// ─── Configuration ───────────────────────────────────────────────
const REPLICATION_FACTOR = 2;       // Number of copies per chunk
const HEARTBEAT_TIMEOUT  = 10000;   // 10s before marking worker dead
const HEARTBEAT_CHECK_MS = 3000;    // Check heartbeats every 3s
const REPLICATION_CHECK_MS = 15000; // Periodic replication scan every 15s

// ─── In-Memory State ─────────────────────────────────────────────
const workers = {};
// { 'http://localhost:4001': { lastHeartbeat: timestamp, isAlive: true, chunks: Set, diskInfo: {} } }

const fileMap = {};
// { 'filename.txt': { size: 1024, uploadedAt: timestamp, chunks: [ { chunkId, workers: ['url1','url2'] } ] } }

const eventLog = []; // System event log for the dashboard
function logEvent(type, message) {
    const entry = { timestamp: Date.now(), type, message };
    eventLog.push(entry);
    if (eventLog.length > 200) eventLog.shift(); // Keep last 200 events
    console.log(`[Master] [${type.toUpperCase()}] ${message}`);
}

// ─── Utility: Fisher-Yates Shuffle (unbiased) ───────────────────
function shuffleArray(arr) {
    const a = [...arr];
    for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
}

// ─── Worker Registration & Heartbeat ─────────────────────────────

app.post('/worker/register', (req, res) => {
    const { url } = req.body;
    if (!url) return res.status(400).json({ error: 'Missing worker URL' });

    workers[url] = {
        lastHeartbeat: Date.now(),
        isAlive: true,
        chunks: new Set(),
        registeredAt: Date.now()
    };
    logEvent('info', `Worker registered: ${url}`);
    res.json({ status: 'ok' });
});

app.post('/worker/heartbeat', (req, res) => {
    const { url, chunkList } = req.body;
    if (!url) return res.status(400).json({ error: 'Missing worker URL' });

    if (!workers[url]) {
        workers[url] = {
            lastHeartbeat: Date.now(),
            isAlive: true,
            chunks: new Set(chunkList || []),
            registeredAt: Date.now()
        };
        logEvent('info', `Worker auto-registered via heartbeat: ${url}`);
    } else {
        workers[url].lastHeartbeat = Date.now();
        if (chunkList) {
            workers[url].chunks = new Set(chunkList);
        }
        if (!workers[url].isAlive) {
            logEvent('recovery', `Worker recovered: ${url}`);
            workers[url].isAlive = true;
        }
    }
    res.json({ status: 'ok' });
});

// ─── File Allocation (Upload Planning) ──────────────────────────

app.post('/file/allocate', (req, res) => {
    const { filename, chunkCount, fileSize } = req.body;

    if (!filename || !chunkCount) {
        return res.status(400).json({ error: 'Missing filename or chunkCount' });
    }

    const activeWorkers = Object.keys(workers).filter(w => workers[w].isAlive);
    if (activeWorkers.length === 0) {
        logEvent('error', `Upload failed for "${filename}": No active workers`);
        return res.status(503).json({ error: 'No active workers available. Please wait for workers to come online.' });
    }

    const fileAllocation = [];
    for (let i = 0; i < chunkCount; i++) {
        const chunkId = `${filename}_chunk_${i}`;
        // Use Fisher-Yates for unbiased worker selection
        const shuffled = shuffleArray(activeWorkers);
        const selectedWorkers = shuffled.slice(0, Math.min(REPLICATION_FACTOR, shuffled.length));
        fileAllocation.push({ chunkId, workers: selectedWorkers });
    }

    fileMap[filename] = {
        size: fileSize || 0,
        uploadedAt: Date.now(),
        chunkCount,
        chunks: fileAllocation
    };

    logEvent('upload', `Allocated ${chunkCount} chunk(s) for "${filename}" (${formatBytes(fileSize || 0)})`);
    res.json(fileMap[filename]);
});

// ─── File Location (Download Planning) ──────────────────────────

app.get('/file/location/:filename', (req, res) => {
    const { filename } = req.params;
    if (!fileMap[filename]) {
        return res.status(404).json({ error: 'File not found in the distributed file system' });
    }

    // Return only alive workers for each chunk
    const result = {
        ...fileMap[filename],
        chunks: fileMap[filename].chunks.map(chunk => ({
            chunkId: chunk.chunkId,
            workers: chunk.workers.filter(w => workers[w] && workers[w].isAlive)
        }))
    };

    // Check for data loss
    const lostChunks = result.chunks.filter(c => c.workers.length === 0);
    if (lostChunks.length > 0) {
        logEvent('critical', `File "${filename}" has ${lostChunks.length} lost chunk(s)!`);
    }

    res.json(result);
});

// ─── File Deletion ──────────────────────────────────────────────

app.delete('/file/:filename', async (req, res) => {
    const { filename } = req.params;
    if (!fileMap[filename]) {
        return res.status(404).json({ error: 'File not found' });
    }

    const chunks = fileMap[filename].chunks;
    let deleteErrors = 0;

    // Tell each worker to delete its chunks
    for (const chunk of chunks) {
        for (const workerUrl of chunk.workers) {
            if (workers[workerUrl] && workers[workerUrl].isAlive) {
                try {
                    const response = await fetch(`${workerUrl}/file/chunk/${chunk.chunkId}`, {
                        method: 'DELETE'
                    });
                    if (!response.ok) deleteErrors++;
                } catch (e) {
                    deleteErrors++;
                }
            }
        }
    }

    delete fileMap[filename];
    logEvent('delete', `Deleted file "${filename}" (${deleteErrors} chunk delete errors)`);
    res.json({ status: 'ok', errors: deleteErrors });
});

// ─── System Status & Health ─────────────────────────────────────

app.get('/system/status', (req, res) => {
    const workerStatus = {};
    for (const [url, info] of Object.entries(workers)) {
        workerStatus[url] = {
            isAlive: info.isAlive,
            lastHeartbeat: info.lastHeartbeat,
            registeredAt: info.registeredAt,
            chunkCount: info.chunks ? info.chunks.size : 0,
            timeSinceHeartbeat: Date.now() - info.lastHeartbeat
        };
    }

    const totalFiles = Object.keys(fileMap).length;
    const totalChunks = Object.values(fileMap).reduce((acc, f) => acc + f.chunks.length, 0);
    const totalReplicas = Object.values(fileMap).reduce((acc, f) =>
        acc + f.chunks.reduce((a, c) => a + c.workers.filter(w => workers[w] && workers[w].isAlive).length, 0), 0
    );
    const activeWorkerCount = Object.values(workers).filter(w => w.isAlive).length;
    const totalWorkerCount = Object.keys(workers).length;

    // Calculate replication health
    let healthyChunks = 0, underReplicated = 0, lostChunks = 0;
    for (const file of Object.values(fileMap)) {
        for (const chunk of file.chunks) {
            const aliveReplicas = chunk.workers.filter(w => workers[w] && workers[w].isAlive).length;
            if (aliveReplicas >= REPLICATION_FACTOR) healthyChunks++;
            else if (aliveReplicas > 0) underReplicated++;
            else lostChunks++;
        }
    }

    res.json({
        workers: workerStatus,
        fileMap,
        metrics: {
            totalFiles,
            totalChunks,
            totalReplicas,
            activeWorkers: activeWorkerCount,
            totalWorkers: totalWorkerCount,
            replicationFactor: REPLICATION_FACTOR,
            healthyChunks,
            underReplicated,
            lostChunks
        },
        recentEvents: eventLog.slice(-50)
    });
});

// ─── Event Log Endpoint ─────────────────────────────────────────

app.get('/system/events', (req, res) => {
    const limit = parseInt(req.query.limit) || 50;
    res.json(eventLog.slice(-limit));
});

// ─── Heartbeat Monitor (Fault Detection) ────────────────────────

setInterval(() => {
    const now = Date.now();
    for (const [url, state] of Object.entries(workers)) {
        if (state.isAlive && (now - state.lastHeartbeat > HEARTBEAT_TIMEOUT)) {
            logEvent('failure', `Worker FAILED: ${url} (no heartbeat for ${Math.round((now - state.lastHeartbeat) / 1000)}s)`);
            state.isAlive = false;
            // Trigger immediate replication check
            triggerReplicationMonitor();
        }
    }
}, HEARTBEAT_CHECK_MS);

// ─── Periodic Replication Monitor (Ensures Data Availability) ───

setInterval(() => {
    triggerReplicationMonitor();
}, REPLICATION_CHECK_MS);

async function triggerReplicationMonitor() {
    const activeWorkers = Object.keys(workers).filter(w => workers[w].isAlive);
    if (activeWorkers.length === 0) return;

    for (const [filename, fileData] of Object.entries(fileMap)) {
        for (const chunk of fileData.chunks) {
            const activeReplicas = chunk.workers.filter(w => workers[w] && workers[w].isAlive);

            if (activeReplicas.length < REPLICATION_FACTOR && activeReplicas.length > 0) {
                // Under-replicated: find a new worker and replicate
                const candidateTargets = activeWorkers.filter(w => !chunk.workers.includes(w));

                if (candidateTargets.length > 0) {
                    const sourceWorker = activeReplicas[0];
                    const targetWorker = candidateTargets[0];

                    logEvent('replication', `Chunk "${chunk.chunkId}" under-replicated (${activeReplicas.length}/${REPLICATION_FACTOR}). Replicating from ${sourceWorker} → ${targetWorker}`);

                    try {
                        const response = await fetch(`${targetWorker}/replicate`, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({
                                chunkId: chunk.chunkId,
                                source: sourceWorker
                            })
                        });

                        if (response.ok) {
                            chunk.workers.push(targetWorker);
                            logEvent('replication', `Successfully replicated "${chunk.chunkId}" to ${targetWorker}`);
                        } else {
                            logEvent('error', `Replication rejected by ${targetWorker} for "${chunk.chunkId}"`);
                        }
                    } catch (e) {
                        logEvent('error', `Replication failed for "${chunk.chunkId}": ${e.message}`);
                    }
                } else {
                    logEvent('warning', `No available target workers to replicate "${chunk.chunkId}"`);
                }
            } else if (activeReplicas.length === 0) {
                logEvent('critical', `DATA LOSS: Chunk "${chunk.chunkId}" has NO surviving replicas!`);
            }
        }
    }
}

// ─── Helper ─────────────────────────────────────────────────────

function formatBytes(bytes) {
    if (bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}

// ─── Start Server ───────────────────────────────────────────────

const PORT = 8080;
app.listen(PORT, () => {
    logEvent('info', `Master node started on http://localhost:${PORT}`);
    console.log(`Master node running on http://localhost:${PORT}`);
});
