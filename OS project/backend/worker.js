const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.argv[2] || 4001;
const MASTER_URL = 'http://localhost:8080';
const WORKER_URL = `http://localhost:${PORT}`;

// ─── Data Directory Setup ───────────────────────────────────────
const DATA_DIR = path.join(__dirname, `../data/node_${PORT}`);
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const app = express();
app.use(cors());
app.use(express.json());

// Raw body parser for chunk uploads (binary data)
app.use('/file/chunk', express.raw({ type: 'application/octet-stream', limit: '50mb' }));

// ─── Utility: SHA-256 Checksum for Data Integrity ───────────────
function getChecksum(buffer) {
    return crypto.createHash('sha256').update(buffer).digest('hex');
}

// ─── Get list of stored chunks (for heartbeat reporting) ────────
function getStoredChunks() {
    try {
        return fs.readdirSync(DATA_DIR).filter(f => !f.endsWith('.hash'));
    } catch (e) {
        return [];
    }
}

// ─── Heartbeat: Report alive status + chunk inventory ───────────
setInterval(async () => {
    try {
        const chunkList = getStoredChunks();
        await fetch(`${MASTER_URL}/worker/heartbeat`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url: WORKER_URL, chunkList })
        });
    } catch (e) {
        console.error(`[Worker ${PORT}] Heartbeat failed: Master unreachable`);
    }
}, 3000);

// ─── Store a Chunk (with integrity checksum) ────────────────────
app.post('/file/chunk/:chunkId', (req, res) => {
    const chunkId = req.params.chunkId;
    const chunkData = req.body; // Raw buffer

    if (!chunkData || chunkData.length === 0) {
        console.error(`[Worker ${PORT}] Rejected empty chunk: ${chunkId}`);
        return res.status(400).json({ error: 'Empty payload received' });
    }

    try {
        const chunkPath = path.join(DATA_DIR, chunkId);
        fs.writeFileSync(chunkPath, chunkData);

        // Store SHA-256 checksum alongside chunk for integrity verification
        const checksum = getChecksum(chunkData);
        fs.writeFileSync(`${chunkPath}.hash`, checksum);

        console.log(`[Worker ${PORT}] Stored chunk "${chunkId}" (${chunkData.length} bytes, SHA-256: ${checksum.substring(0, 16)}...)`);
        res.json({ status: 'ok', chunkId, checksum, size: chunkData.length });
    } catch (e) {
        console.error(`[Worker ${PORT}] Failed to store chunk "${chunkId}":`, e.message);
        res.status(500).json({ error: 'Failed to write chunk to disk' });
    }
});

// ─── Retrieve a Chunk (with integrity verification) ─────────────
app.get('/file/chunk/:chunkId', (req, res) => {
    const chunkId = req.params.chunkId;
    const chunkPath = path.join(DATA_DIR, chunkId);

    if (!fs.existsSync(chunkPath)) {
        console.warn(`[Worker ${PORT}] Chunk not found: ${chunkId}`);
        return res.status(404).json({ error: 'Chunk not found on this node' });
    }

    try {
        const chunkData = fs.readFileSync(chunkPath);
        const storedHash = fs.existsSync(`${chunkPath}.hash`)
            ? fs.readFileSync(`${chunkPath}.hash`, 'utf8')
            : null;
        const currentHash = getChecksum(chunkData);

        // Data integrity check: compare stored hash with current hash
        if (storedHash && storedHash !== currentHash) {
            console.error(`[Worker ${PORT}] ⚠ CORRUPTION DETECTED on chunk "${chunkId}"!`);
            console.error(`  Expected: ${storedHash}`);
            console.error(`  Got:      ${currentHash}`);
            return res.status(500).json({
                error: 'Data corruption detected!',
                expected: storedHash,
                actual: currentHash
            });
        }

        console.log(`[Worker ${PORT}] Serving chunk "${chunkId}" (${chunkData.length} bytes, verified ✓)`);
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('X-Checksum', currentHash);
        res.send(chunkData);
    } catch (e) {
        console.error(`[Worker ${PORT}] Error reading chunk "${chunkId}":`, e.message);
        res.status(500).json({ error: 'Failed to read chunk from disk' });
    }
});

// ─── Delete a Chunk ─────────────────────────────────────────────
app.delete('/file/chunk/:chunkId', (req, res) => {
    const chunkId = req.params.chunkId;
    const chunkPath = path.join(DATA_DIR, chunkId);

    try {
        if (fs.existsSync(chunkPath)) fs.unlinkSync(chunkPath);
        if (fs.existsSync(`${chunkPath}.hash`)) fs.unlinkSync(`${chunkPath}.hash`);
        console.log(`[Worker ${PORT}] Deleted chunk "${chunkId}"`);
        res.json({ status: 'ok' });
    } catch (e) {
        console.error(`[Worker ${PORT}] Error deleting chunk "${chunkId}":`, e.message);
        res.status(500).json({ error: 'Failed to delete chunk' });
    }
});

// ─── Replicate Chunk from Another Worker (Fault Recovery) ───────
app.post('/replicate', async (req, res) => {
    const { chunkId, source } = req.body;

    if (!chunkId || !source) {
        return res.status(400).json({ error: 'Missing chunkId or source' });
    }

    try {
        console.log(`[Worker ${PORT}] Replicating "${chunkId}" from ${source}...`);

        const response = await fetch(`${source}/file/chunk/${chunkId}`);
        if (!response.ok) throw new Error(`Source returned ${response.status}`);

        const arrayBuffer = await response.arrayBuffer();
        const buffer = Buffer.from(arrayBuffer);

        const chunkPath = path.join(DATA_DIR, chunkId);
        fs.writeFileSync(chunkPath, buffer);

        const checksum = getChecksum(buffer);
        fs.writeFileSync(`${chunkPath}.hash`, checksum);

        // Verify the source checksum matches
        const sourceChecksum = response.headers.get('X-Checksum');
        if (sourceChecksum && sourceChecksum !== checksum) {
            console.error(`[Worker ${PORT}] ⚠ Replication integrity mismatch for "${chunkId}"!`);
            // Clean up corrupted replica
            fs.unlinkSync(chunkPath);
            fs.unlinkSync(`${chunkPath}.hash`);
            return res.status(500).json({ error: 'Replication integrity check failed' });
        }

        console.log(`[Worker ${PORT}] ✓ Replicated "${chunkId}" successfully (${buffer.length} bytes)`);
        res.json({ status: 'ok', checksum });
    } catch (e) {
        console.error(`[Worker ${PORT}] ✗ Replication failed for "${chunkId}":`, e.message);
        res.status(500).json({ error: e.message });
    }
});

// ─── List all chunks on this worker ─────────────────────────────
app.get('/chunks', (req, res) => {
    const chunks = getStoredChunks().map(chunkId => {
        const chunkPath = path.join(DATA_DIR, chunkId);
        const stats = fs.statSync(chunkPath);
        return {
            chunkId,
            size: stats.size,
            modifiedAt: stats.mtime
        };
    });
    res.json({ worker: WORKER_URL, chunks, totalChunks: chunks.length });
});

// ─── Worker Health Endpoint ─────────────────────────────────────
app.get('/health', (req, res) => {
    const chunks = getStoredChunks();
    const totalSize = chunks.reduce((acc, chunkId) => {
        try {
            return acc + fs.statSync(path.join(DATA_DIR, chunkId)).size;
        } catch { return acc; }
    }, 0);

    res.json({
        status: 'healthy',
        worker: WORKER_URL,
        port: PORT,
        uptime: process.uptime(),
        chunkCount: chunks.length,
        totalStorageUsed: totalSize
    });
});

// ─── Start Worker & Register with Master ────────────────────────
app.listen(PORT, async () => {
    console.log(`Worker node running on ${WORKER_URL}`);
    console.log(`Data directory: ${DATA_DIR}`);

    // Register with master
    try {
        await fetch(`${MASTER_URL}/worker/register`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url: WORKER_URL })
        });
        console.log(`[Worker ${PORT}] Registered with master at ${MASTER_URL}`);
    } catch (e) {
        console.warn(`[Worker ${PORT}] Could not register with master (will retry via heartbeat)`);
    }
});

// ─── Graceful Shutdown ──────────────────────────────────────────
process.on('SIGINT', () => {
    console.log(`[Worker ${PORT}] Shutting down gracefully...`);
    process.exit(0);
});

process.on('SIGTERM', () => {
    console.log(`[Worker ${PORT}] Terminated.`);
    process.exit(0);
});
